import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { TRASH_DIR } from "./core/jobs.js";
import { sources, detectSource } from "./sources/index.js";
import { CATEGORIES, extOf } from "./core/classify.js";
import { readJson, summarize } from "./core/store.js";

const WEB_DIR = fileURLToPath(new URL("./web/", import.meta.url));
const TYPES = {
  html: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8",
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp",
  avif: "image/avif", svg: "image/svg+xml", bmp: "image/bmp", ico: "image/x-icon",
  mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime", mp3: "audio/mpeg", m4a: "audio/mp4",
  wav: "audio/wav", ogg: "audio/ogg", flac: "audio/flac", pdf: "application/pdf",
  txt: "text/plain; charset=utf-8", md: "text/plain; charset=utf-8", csv: "text/plain; charset=utf-8",
  json: "application/json; charset=utf-8",
};

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** Ghép đường dẫn, từ chối mọi thứ nằm ngoài root. */
export function inside(root, ...parts) {
  const base = path.resolve(root);
  const full = path.resolve(base, ...parts);
  if (full !== base && !full.startsWith(base + path.sep)) throw new ApiError(403, "Đường dẫn không hợp lệ");
  return full;
}

async function readBody(req) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    if ((size += c.length) > 1_000_000) throw new ApiError(413, "Dữ liệu gửi lên quá lớn");
    chunks.push(c);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw new ApiError(400, "JSON không hợp lệ");
  }
}

async function sendFile(req, res, file, headers = {}) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    throw new ApiError(404, "Không tìm thấy file");
  }
  if (!stat.isFile()) throw new ApiError(404, "Không tìm thấy file");
  const base = {
    "Content-Type": TYPES[extOf(file)] || "application/octet-stream",
    "Accept-Ranges": "bytes",
    "X-Content-Type-Options": "nosniff",
    ...headers,
  };
  let start = 0;
  let end = stat.size - 1;
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || "");
  const partial = Boolean(range && (range[1] || range[2]));
  if (partial) {
    if (range[1]) {
      start = Number(range[1]);
      if (range[2]) end = Math.min(end, Number(range[2]));
    } else start = Math.max(0, stat.size - Number(range[2]));
    if (start > end) {
      res.writeHead(416, { "Content-Range": `bytes */${stat.size}` });
      return res.end();
    }
    base["Content-Range"] = `bytes ${start}-${end}/${stat.size}`;
  }
  res.writeHead(partial ? 206 : 200, { ...base, "Content-Length": Math.max(0, end - start + 1) });
  if (req.method === "HEAD" || stat.size === 0) return res.end();
  await pipeline(fs.createReadStream(file, { start, end }), res).catch(() => res.destroy());
}

function openFolder(dir) {
  const cmd = { win32: "explorer.exe", darwin: "open" }[process.platform] || "xdg-open";
  spawn(cmd, [dir], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
}

export function createServer({ manager, outputDir }) {
  const libraryCache = new Map(); // items.json → { mtime, items, meta }

  const loadCollection = (source, collection) => {
    const file = inside(outputDir, source, collection, "items.json");
    let mtime;
    try {
      mtime = fs.statSync(file).mtimeMs;
    } catch {
      throw new ApiError(404, "Không tìm thấy bộ dữ liệu");
    }
    let hit = libraryCache.get(file);
    if (hit?.mtime !== mtime) {
      hit = { mtime, ...readJson(file, { items: [], meta: {} }) };
      libraryCache.set(file, hit);
    }
    return hit;
  };

  const dirs = (dir) =>
    fs.existsSync(dir)
      ? fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
      : [];

  const sourceById = (id) => {
    const source = sources.find((s) => s.id === id);
    if (!source) throw new ApiError(404, "Không có nguồn này");
    return source;
  };
  const assertReady = async (source) => {
    const reason = await manager.sessions.notReady(source);
    if (reason) throw new ApiError(409, reason);
  };

  const jobView = (job) => ({ ...job, label: sources.find((s) => s.id === job.source)?.label || job.source });

  async function api(req, url) {
    const parts = url.pathname.split("/").slice(2).map(decodeURIComponent);
    const route = `${req.method} ${parts[0]}`;

    if (route === "GET sources") {
      return {
        categories: CATEGORIES,
        sources: sources.map(({ id, label, options, session }) => ({ id, label, options, windowRequired: Boolean(session?.required) })),
        outputDir,
      };
    }
    if (route === "POST detect") {
      const { urls } = await readBody(req);
      if (!Array.isArray(urls)) throw new ApiError(400, "Thiếu danh sách link");
      return urls.slice(0, 500).map((raw) => {
        try {
          const { source, collection } = detectSource(raw);
          const hasData = fs.existsSync(inside(outputDir, source.id, collection));
          return { url: raw, source: source.id, label: source.label, collection, hasData };
        } catch (e) {
          return { url: raw, error: e.message };
        }
      });
    }
    if (route === "GET jobs") {
      if (parts[2] === "log") return manager.logLines(parts[1]);
      return manager.jobs.map(jobView);
    }
    if (route === "POST jobs") {
      const body = await readBody(req);
      if (!parts[1]) {
        if (!Array.isArray(body.urls) || !body.urls.length) throw new ApiError(400, "Hãy nhập ít nhất một link");
        const results = [];
        const createdAt = new Date().toISOString();
        for (const raw of body.urls) {
          try {
            await assertReady(detectSource(raw).source);
            results.push({ url: raw, id: manager.create(raw, body.options, createdAt).id });
          } catch (e) {
            results.push({ url: raw, error: e.message });
          }
        }
        return results;
      }
      const action = { stop: "stop", resume: "resume", fresh: "fresh", continue: "release" }[parts[2]];
      if (!action || !manager.get(parts[1])) throw new ApiError(404, "Không tìm thấy job");
      if (action === "resume" || action === "fresh") await assertReady(sourceById(manager.get(parts[1]).source));
      manager[action](parts[1]);
      return { ok: true };
    }
    if (route === "GET sessions") {
      return Promise.all(sources.map((s) => manager.sessions.status(s)));
    }
    if (route === "POST sessions") {
      const source = sourceById(parts[1]);
      const { url: raw } = await readBody(req);
      if (parts[2] === "open") {
        const target = raw ? detectSource(raw) : null;
        await manager.sessions.open(source, target?.source === source ? target.url : null);
      } else if (parts[2] === "close") await manager.sessions.close(source);
      else throw new ApiError(404, "Không có API này");
      return manager.sessions.status(source);
    }
    if (route === "GET settings") return { parallel: manager.parallel };
    if (route === "POST settings") {
      manager.setParallel((await readBody(req)).parallel);
      return { parallel: manager.parallel };
    }
    if (route === "DELETE jobs") {
      manager.remove(parts[1], { data: url.searchParams.get("data") === "1" });
      return { ok: true };
    }
    if (route === "GET library") {
      if (!parts[1]) {
        return dirs(outputDir)
          .filter((source) => source !== TRASH_DIR)
          .flatMap((source) =>
            dirs(path.join(outputDir, source)).map((collection) => {
              try {
                const { items, meta } = loadCollection(source, collection);
                const cover = items.find((i) => i.status === "done" && i.category === "images");
                return { source, collection, url: meta.url, updatedAt: meta.updatedAt, cover: cover?.file, ...summarize(items) };
              } catch {
                return null;
              }
            })
          )
          .filter((set) => set && (set.failed || Object.keys(set.counts).length))
          .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
      }
      const { items } = loadCollection(parts[1], parts[2]);
      const category = url.searchParams.get("category");
      const offset = Math.max(0, Number(url.searchParams.get("offset")) || 0);
      const list = items.filter((i) =>
        category === "failed" ? i.status === "failed" : i.status === "done" && i.category === category
      );
      return { total: list.length, items: list.slice(offset, offset + 60) };
    }
    if (route === "POST open") {
      const { source, collection } = await readBody(req);
      const dir = inside(outputDir, String(source || ""), String(collection || ""));
      if (!fs.existsSync(dir)) throw new ApiError(404, "Thư mục chưa có dữ liệu");
      openFolder(dir);
      return { ok: true };
    }
    throw new ApiError(404, "Không có API này");
  }

  const server = http.createServer(async (req, res) => {
    try {
      // Chỉ nhận request từ chính trang này: chặn DNS rebinding và CSRF từ trang web khác.
      const host = req.headers.host || "";
      if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)) throw new ApiError(403, "Host không hợp lệ");
      const origin = req.headers.origin;
      if (origin && origin !== `http://${host}`) throw new ApiError(403, "Origin không hợp lệ");
      if (req.method === "POST" && !/^application\/json/.test(req.headers["content-type"] || "")) {
        throw new ApiError(415, "Cần gửi application/json");
      }

      const url = new URL(req.url, `http://${host}`);
      if (url.pathname.startsWith("/api/")) {
        const body = JSON.stringify(await api(req, url));
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        return res.end(body);
      }
      if (req.method !== "GET" && req.method !== "HEAD") throw new ApiError(405, "Không hỗ trợ");
      if (url.pathname.startsWith("/files/")) {
        const rel = url.pathname.slice(7).split("/").map(decodeURIComponent);
        // File tải về là dữ liệu lạ (SVG có thể chứa script): không cho chạy script trên origin này.
        return await sendFile(req, res, inside(outputDir, ...rel), {
          "Content-Security-Policy": "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox",
        });
      }
      const page = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
      await sendFile(req, res, inside(WEB_DIR, page), {
        "Cache-Control": "no-cache",
        "Content-Security-Policy": "default-src 'self'; frame-ancestors 'none'",
      });
    } catch (e) {
      if (res.headersSent) return res.destroy();
      const status = e.status || (e instanceof URIError ? 400 : 500);
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
  return server;
}
