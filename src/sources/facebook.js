// Facebook: điều khiển crawl.js và fetch-originals.js của script5, rồi giao ảnh cho lõi tải.
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { browserChannel } from "../core/browser.js";
import { readJson, writeJson } from "../core/store.js";
import { safeName, slug } from "../core/names.js";

const SCRIPT_DIR = fileURLToPath(new URL("../../script5/", import.meta.url));

/** URL CDN của Facebook mang hạn dùng trong tham số oe (unix time, hệ 16). */
export function isExpired(rawUrl, now = Date.now()) {
  const oe = URL.parse(rawUrl)?.searchParams.get("oe");
  return Boolean(oe) && parseInt(oe, 16) * 1000 < now;
}

// Bản crawl cũ từng xoá mất stp làm hỏng chữ ký; thêm lại ở đầu query thì dùng được.
export function withStp(rawUrl) {
  return URL.parse(rawUrl)?.searchParams.has("stp") || !rawUrl.includes("?")
    ? []
    : [rawUrl.replace("?", "?stp=dst-jpg_tt6&")];
}

export function toItem(rec) {
  return {
    key: rec.id,
    url: rec.url,
    version: rec.is_original ? "original" : "thumbnail",
    name: `${String(rec.index ?? 0).padStart(5, "0")}_${safeName(rec.name)}`,
    title: rec.alt || "",
    pageUrl: rec.web_url || rec.profile_url,
    width: rec.original_width || rec.width,
    height: rec.original_height || rec.height,
    headers: { Referer: "https://www.facebook.com/" },
    fallbackUrls: withStp(rec.url),
  };
}

function killTree(child) {
  if (process.platform === "win32") {
    spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  } else child.kill("SIGTERM");
}

/** Chạy một script con; trả về dòng lỗi nghiêm trọng nếu có (script vẫn thoát mã 0). */
async function runScript(ctx, script, env) {
  ctx.signal.throwIfAborted();
  const child = spawn(process.execPath, [path.join(SCRIPT_DIR, script)], {
    env: { ...process.env, BROWSER_CHANNEL: browserChannel(), LOGIN_WAIT_MS: "1800000", ...env },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  child.stdin.on("error", () => {}); // script có thể thoát trước khi nhận Enter
  const ended = new AbortController();
  const onAbort = () => killTree(child);
  ctx.signal.addEventListener("abort", onAbort, { once: true });
  let problem = null;

  const onLine = (raw) => {
    const line = raw.replace(/^\[\d{4}-[^\]]+\]\s*/, "").trim();
    if (!line || /^[═─]+$/.test(line)) return;
    ctx.log(line);
    if (/\[ERROR\] (profile|main|fatal|auth)\b/.test(line)) problem = line.replace(/^.*?\[ERROR\] /, "");
    if (line.startsWith("[LOGIN] Xong thì nhấn Enter")) {
      ctx
        .waitForUser("Hãy đăng nhập Facebook trong cửa sổ trình duyệt, xong bấm Tiếp tục", ended.signal)
        .then(() => child.stdin.write("\n"))
        .catch(() => {});
    }
    // Script đã nghe stdin sẽ không tự thoát nếu stdin còn mở
    if (line.startsWith("✅ Xong!")) child.stdin.end();
  };
  readline.createInterface({ input: child.stdout }).on("line", onLine);
  readline.createInterface({ input: child.stderr }).on("line", onLine);

  try {
    const code = await new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    ctx.signal.throwIfAborted();
    if (code !== 0) throw new Error(problem || `${script} thoát với mã ${code}`);
    return problem;
  } finally {
    ended.abort(new Error("Script đã kết thúc"));
    ctx.signal.removeEventListener("abort", onAbort);
  }
}

export const facebook = {
  id: "facebook",
  label: "Facebook",
  options: ["originals", "includeTagged", "limit"],

  match(url) {
    if (!/(^|\.)facebook\.com$/i.test(url.hostname)) return null;
    const parts = url.pathname.split("/").filter(Boolean);
    const isProfile = url.pathname === "/profile.php" && url.searchParams.get("id");
    if (!isProfile && (!parts.length || /^(photo|photo\.php|permalink\.php|watch|reel|story\.php|profile\.php)$/i.test(parts[0]))) {
      throw new Error("Facebook: hãy dùng link trang cá nhân hoặc tab Ảnh, ví dụ facebook.com/ten/photos");
    }
    const name = isProfile
      ? `id_${url.searchParams.get("id")}`
      : parts.filter((p) => !/^photos(_by|_of)?$/i.test(p)).pop();
    return { url: url.href, collection: slug(name || "profile", 60) };
  },

  async *crawl(ctx) {
    const { options, store, workDir } = ctx;
    const listFile = path.join(workDir, "fb_user_images.json");
    const legacy = path.join(SCRIPT_DIR, "data", store.meta.collection, "fb_user_images.json");
    fs.mkdirSync(workDir, { recursive: true });
    if (!fs.existsSync(listFile) && fs.existsSync(legacy)) {
      fs.copyFileSync(legacy, listFile);
      ctx.log("Dùng lại danh sách ảnh đã crawl trong script5/data");
    }

    const shared = { PROFILE_DIR: path.join(SCRIPT_DIR, ".fb-profile"), HEADLESS: "0" };
    ctx.step("Bước 1/3: quét danh sách ảnh");
    const crawlProblem = await runScript(ctx, "crawl.js", {
      ...shared,
      SINGLE_PROFILE_RUN: "1",
      PHOTOS_URL: ctx.url,
      PROFILE_SLUG: store.meta.collection,
      OUTPUT_FILE: listFile,
      ERROR_FILE: path.join(workDir, "crawl_errors.json"),
      LOG_FILE: path.join(workDir, "crawl.log"),
      INCLUDE_TAGGED: options.includeTagged ? "1" : "0",
      FILL_WEB_URLS_ONLY: "0",
    });

    let originalsProblem = null;
    let records = readJson(listFile, []);
    if (options.originals && records.length) {
      ctx.step("Bước 2/3: lấy link ảnh gốc");
      // Ảnh chưa tải mà link đã hết hạn thì phải mở lại trang ảnh để lấy link mới
      let expired = 0;
      for (const rec of records) {
        if (rec.original_status === "success" && isExpired(rec.url) && !store.isDone(toItem(rec))) {
          rec.original_status = "expired";
          expired++;
        }
      }
      if (expired) {
        writeJson(listFile, records);
        ctx.log(`${expired} link đã hết hạn, sẽ lấy lại`);
      }
      originalsProblem = await runScript(ctx, "fetch-originals.js", {
        ...shared,
        SINGLE_FILE_RUN: "1",
        INPUT_FILE: listFile,
        ERROR_FILE: path.join(workDir, "originals_errors.json"),
        LOG_FILE: path.join(workDir, "originals.log"),
      });
      records = readJson(listFile, []);
    }

    ctx.step("Bước 3/3: tải ảnh");
    for (const rec of records) if (rec.url) yield toItem(rec);

    const problem = crawlProblem || originalsProblem;
    if (problem) throw new Error(problem);
    if (!records.length) throw new Error("Không tìm thấy ảnh nào. Kiểm tra link và đăng nhập Facebook.");
  },
};
