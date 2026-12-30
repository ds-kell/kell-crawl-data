#!/usr/bin/env node
import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { JobManager, MAX_PARALLEL } from "../src/core/jobs.js";
import { createServer } from "../src/server.js";
import { sources } from "../src/sources/index.js";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const HELP = `kell: tải dữ liệu từ nhiều nguồn, tự phân loại theo loại file

  kell                     Mở giao diện web
  kell run <link...>       Chạy ngay trong terminal
  kell sources             Liệt kê nguồn hỗ trợ

Tuỳ chọn chung
  --output <thư mục>       Nơi lưu (mặc định: output/)
  --port <số>              Cổng giao diện web (mặc định: 4600)
  --no-open                Không tự mở trình duyệt

Tuỳ chọn cho "run"
  --fresh                  Làm lại từ đầu, dữ liệu cũ chuyển vào output/_da-xoa
  --limit <n>              Dừng sau n mục
  --parallel <n>           Số link chạy cùng lúc (mặc định 1, là lần lượt)
  --concurrency <n>        Số file tải song song (mặc định 4)
  --max-pages <n>          Trang web: số trang tối đa (mặc định 1)
  --link-filter <chữ>      Trang web: chỉ đi theo link chứa chữ này
  --min-image-size <px>    Trang web: bỏ ảnh nhỏ hơn (mặc định 150)
  --no-text                Trang web: không lưu nội dung chữ
  --show-browser           Hiện cửa sổ trình duyệt
  --login                  Dừng lại cho bạn đăng nhập trước khi crawl
  --no-originals           Facebook: không lấy ảnh gốc
  --include-tagged         Facebook: lấy cả ảnh được gắn thẻ`;

const str = { type: "string" };
const bool = { type: "boolean" };

async function main() {
  const { values: v, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { ...bool, short: "h" }, output: str, port: str, "no-open": bool, limit: str,
      concurrency: str, parallel: str, fresh: bool, "max-pages": str, "link-filter": str, "min-image-size": str, "no-text": bool,
      "show-browser": bool, login: bool, "no-originals": bool, "include-tagged": bool,
    },
  });
  const [command = "ui", ...urls] = positionals;
  if (v.help) return console.log(HELP);
  if (command === "sources") return sources.forEach((s) => console.log(`${s.id.padEnd(12)} ${s.label}`));

  const outputDir = path.resolve(v.output || process.env.KELL_OUTPUT || path.join(ROOT, "output"));
  const stateDir = path.join(ROOT, ".kell");

  if (command === "ui") {
    const manager = new JobManager({ outputDir, stateDir, autoOpen: false });
    const port = Number(v.port || process.env.PORT || 4600);
    const server = createServer({ manager, outputDir });
    server.on("error", (e) => {
      console.error(e.code === "EADDRINUSE" ? `Cổng ${port} đang được dùng. Thử: npm start -- --port ${port + 1}` : e.message);
      process.exit(1);
    });
    server.listen(port, "127.0.0.1", () => {
      const url = `http://localhost:${port}`;
      console.log(`Kell đang chạy: ${url}\nDữ liệu lưu ở: ${outputDir}\nNhấn Ctrl+C để tắt.`);
      if (!v["no-open"]) openUrl(url);
    });
    process.once("SIGINT", async () => {
      await manager.shutdown();
      process.exit(0);
    });
    return;
  }

  if (command !== "run" || !urls.length) {
    console.error(HELP);
    process.exitCode = 1;
    return;
  }

  // Trạng thái riêng để không đụng vào danh sách job của giao diện web
  const manager = new JobManager({ outputDir, stateDir, onLog: (_, line) => console.log(line) });
  manager.persist = () => {};
  manager.jobs = [];
  manager.parallel = Math.min(MAX_PARALLEL, Math.max(1, Math.trunc(Number(v.parallel)) || 1));
  const jobs = [];
  for (const url of urls) {
    try {
      jobs.push(
        manager.create(url, {
          limit: v.limit, concurrency: v.concurrency, maxPages: v["max-pages"],
          linkFilter: v["link-filter"], minImageSize: v["min-image-size"], saveText: !v["no-text"],
          showBrowser: v["show-browser"], login: v.login, originals: !v["no-originals"],
          includeTagged: v["include-tagged"], fresh: v.fresh,
        })
      );
    } catch (e) {
      console.error(e.message);
      process.exitCode = 1;
    }
  }
  const input = readline.createInterface({ input: process.stdin });
  input.on("line", () => jobs.forEach((j) => manager.release(j.id)));
  process.once("SIGINT", () => jobs.forEach((j) => manager.stop(j.id)));
  console.log("Khi được yêu cầu đăng nhập: làm trong cửa sổ trình duyệt rồi nhấn Enter ở đây.");
  while (jobs.some((j) => !j.finishedAt && j.status !== "stopped")) {
    await new Promise((r) => setTimeout(r, 200));
  }
  await manager.shutdown();
  input.close();
  process.stdin.unref?.();
  if (jobs.some((j) => j.status !== "done")) process.exitCode = 1;
}

function openUrl(url) {
  const [cmd, args] =
    process.platform === "win32" ? ["explorer.exe", [url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => {}).unref();
}

main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
