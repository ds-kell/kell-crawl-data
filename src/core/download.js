import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { classify, looksLikeHtml } from "./classify.js";
import { nameFromUrl, safeName, shortHash } from "./names.js";

export const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

class HttpError extends Error {
  constructor(status) {
    super(`HTTP ${status}`);
    this.retryable = status === 408 || status === 429 || status >= 500;
  }
}

function baseName(item) {
  const name = safeName(item.name || nameFromUrl(item.url)) || shortHash(item.key);
  const ext = path.extname(name);
  return (/^\.[a-z0-9]{1,5}$/i.test(ext) ? name.slice(0, -ext.length) : name) || shortHash(item.key);
}

async function fetchOnce(url, item, store, signal, idleMs) {
  // Timeout tính theo thời gian không có dữ liệu, để file lớn không bị ngắt giữa chừng.
  const idle = new AbortController();
  let timer;
  const touch = () => {
    clearTimeout(timer);
    timer = setTimeout(() => idle.abort(new Error("Hết thời gian chờ dữ liệu")), idleMs);
  };
  const part = path.join(store.dir, `.${randomUUID()}.part`);
  let handle;
  touch();
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": USER_AGENT, Accept: "*/*", ...item.headers },
      signal: AbortSignal.any([signal, idle.signal]),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new HttpError(res.status);
    }
    fs.mkdirSync(store.dir, { recursive: true });
    handle = await fs.promises.open(part, "w");
    const head = [];
    let bytes = 0;
    for await (const chunk of res.body ?? []) {
      touch();
      if (bytes < 512) head.push(Buffer.from(chunk));
      bytes += chunk.length;
      await handle.writeFile(chunk);
    }
    await handle.close();
    handle = null;
    if (!bytes) throw new Error("File rỗng");

    const contentType = res.headers.get("content-type") || "";
    const headBuf = Buffer.concat(head);
    if (looksLikeHtml(contentType, headBuf)) {
      throw Object.assign(new Error("Server trả về trang HTML thay vì file"), { retryable: false });
    }
    const { category, ext } = classify({
      name: nameFromUrl(item.url) || item.name,
      contentType,
      head: headBuf,
    });
    const file = store.reserve(category, baseName(item), ext, item.key);
    const target = path.join(store.dir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.renameSync(part, target);
    return { file, category, bytes, contentType };
  } finally {
    clearTimeout(timer);
    await handle?.close().catch(() => {});
    fs.rmSync(part, { force: true });
  }
}

/** Lưu một item (tải url hoặc ghi text) vào đúng thư mục loại. */
export async function saveItem(item, store, { signal, retries = 3, idleMs = 30_000, retryDelay = 1500 }) {
  if (item.text != null) {
    const file = store.reserve("text", baseName(item), "txt", item.key);
    const target = path.join(store.dir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, item.text, "utf8");
    return { file, category: "text", bytes: Buffer.byteLength(item.text) };
  }
  // fallbackUrls: các biến thể URL thử tiếp khi URL chính bị từ chối
  const urls = [item.url, ...(item.fallbackUrls || [])];
  let lastError;
  for (const url of urls) {
    for (let attempt = 1; attempt <= retries; attempt++) {
      signal.throwIfAborted();
      try {
        return await fetchOnce(url, item, store, signal, idleMs);
      } catch (e) {
        signal.throwIfAborted();
        lastError = e;
        if (e.retryable === false) break;
        if (attempt < retries) await sleep(retryDelay * attempt, undefined, { signal });
      }
    }
  }
  const cause = lastError?.cause?.code;
  throw cause ? new Error(`${lastError.message} (${cause})`) : lastError;
}
