import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Store, readJson, writeJson } from "./store.js";
import { saveItem } from "./download.js";
import { detectSource } from "../sources/index.js";

const MAX_LOG_LINES = 500;
const ACTIVE = new Set(["queued", "running", "waiting"]);

function intOption(value, fallback, min, max) {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) && value !== "" && value != null ? Math.min(max, Math.max(min, n)) : fallback;
}

export function normalizeOptions(o = {}) {
  return {
    concurrency: intOption(o.concurrency, 4, 1, 16),
    limit: intOption(o.limit, 0, 0, 1_000_000), // 0 = không giới hạn
    maxPages: intOption(o.maxPages, 1, 1, 10_000),
    minImageSize: intOption(o.minImageSize, 150, 0, 10_000),
    linkFilter: String(o.linkFilter || "").trim().slice(0, 200),
    saveText: o.saveText !== false,
    showBrowser: Boolean(o.showBrowser),
    login: Boolean(o.login),
    originals: o.originals !== false,
    includeTagged: Boolean(o.includeTagged),
  };
}

export class JobManager {
  constructor({ outputDir, stateDir, onLog = null }) {
    this.outputDir = outputDir;
    this.stateDir = stateDir;
    this.onLog = onLog;
    this.stateFile = path.join(stateDir, "jobs.json");
    this.jobs = readJson(this.stateFile, []).map((job) =>
      ACTIVE.has(job.status) ? { ...job, status: "stopped", waitingFor: null } : job
    );
    this.runtime = new Map(); // id → { controller, log, release }
    this.running = null;
  }

  persist() {
    writeJson(this.stateFile, this.jobs);
  }

  get(id) {
    return this.jobs.find((j) => j.id === id);
  }

  log(job, message) {
    const line = `${new Date().toLocaleTimeString("vi-VN", { hour12: false })}  ${message}`;
    const lines = this.runtime.get(job.id)?.log;
    if (lines) {
      lines.push(line);
      if (lines.length > MAX_LOG_LINES) lines.shift();
    }
    fs.mkdirSync(this.outputDir, { recursive: true });
    const dir = path.join(this.outputDir, job.source, job.collection);
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, "crawl.log"), `${new Date().toISOString()}  ${message}\n`);
    this.onLog?.(job, line);
  }

  logLines(id) {
    return this.runtime.get(id)?.log || [];
  }

  create(url, options) {
    const { source, url: normalized, collection } = detectSource(url);
    const busy = this.jobs.find(
      (j) => ACTIVE.has(j.status) && j.source === source.id && j.collection === collection
    );
    if (busy) throw new Error("Link này đang chạy hoặc đang chờ rồi");
    const job = {
      id: randomUUID(),
      url: normalized,
      source: source.id,
      collection,
      options: normalizeOptions(options),
      createdAt: new Date().toISOString(),
    };
    this.jobs.unshift(job);
    this.enqueue(job);
    return job;
  }

  enqueue(job) {
    Object.assign(job, {
      status: "queued",
      step: "",
      error: null,
      waitingFor: null,
      stats: { found: 0, done: 0, skipped: 0, failed: 0 },
      finishedAt: null,
    });
    this.runtime.set(job.id, { controller: new AbortController(), log: [], release: null });
    this.persist();
    queueMicrotask(() => this.pump());
  }

  resume(id) {
    const job = this.get(id);
    if (!job || ACTIVE.has(job.status)) throw new Error("Job đang chạy hoặc không tồn tại");
    const twin = this.jobs.some(
      (j) => ACTIVE.has(j.status) && j.source === job.source && j.collection === job.collection
    );
    if (twin) throw new Error("Link này đang chạy hoặc đang chờ rồi");
    this.enqueue(job);
    return job;
  }

  stop(id) {
    const job = this.get(id);
    if (!job || !ACTIVE.has(job.status)) return;
    if (job.status === "queued") {
      job.status = "stopped";
      this.persist();
    }
    this.runtime.get(id)?.controller.abort(new Error("Đã dừng"));
  }

  /** Người dùng báo đã xong bước thủ công (đăng nhập, captcha...). */
  release(id) {
    this.runtime.get(id)?.release?.();
  }

  remove(id) {
    const job = this.get(id);
    if (job && ACTIVE.has(job.status)) throw new Error("Hãy dừng job trước khi xoá");
    this.jobs = this.jobs.filter((j) => j.id !== id);
    this.runtime.delete(id);
    this.persist();
  }

  /** Chạy lần lượt từng job vì mỗi nguồn dùng chung một session trình duyệt. */
  async pump() {
    if (this.running) return;
    const job = this.jobs.findLast((j) => j.status === "queued");
    if (!job) return;
    this.running = this.run(job);
    try {
      await this.running;
    } finally {
      this.running = null;
      queueMicrotask(() => this.pump());
    }
  }

  async run(job) {
    const rt = this.runtime.get(job.id);
    const { signal } = rt.controller;
    job.status = "running";
    this.persist();

    let store;
    const inFlight = new Set();
    try {
      const { source } = detectSource(job.url);
      store = new Store(this.outputDir, job.source, job.collection);
      store.meta.url = job.url;
      this.log(job, `Bắt đầu: ${job.url} (${source.label})`);

      const waitForUser = async (message, extraSignal) => {
        this.log(job, message);
        job.status = "waiting";
        job.waitingFor = message;
        const sig = extraSignal ? AbortSignal.any([signal, extraSignal]) : signal;
        try {
          await new Promise((resolve, reject) => {
            const abort = () => reject(sig.reason);
            if (sig.aborted) return abort();
            sig.addEventListener("abort", abort, { once: true });
            rt.release = resolve;
          });
        } finally {
          rt.release = null;
          job.waitingFor = null;
          job.status = "running";
        }
      };

      const ctx = {
        url: job.url,
        options: job.options,
        store,
        signal,
        stateDir: this.stateDir,
        workDir: path.join(store.dir, "_work"),
        log: (m) => this.log(job, m),
        step: (s) => {
          job.step = s;
          this.log(job, s);
        },
        waitForUser,
      };

      const seen = new Set();
      const queue = async (item) => {
        const { headers, fallbackUrls, text, ...record } = item;
        // Ghi "pending" trước để lần chạy tiếp biết mục nào bị ngắt giữa chừng.
        if (store.items.get(item.key)?.status !== "done") store.put({ ...record, status: "pending" });
        try {
          const oldFile = store.items.get(item.key)?.file;
          const saved = await saveItem(item, store, { signal });
          // Bản mới khác đuôi file (vd. thumbnail webp → ảnh gốc jpg): bỏ bản cũ
          if (oldFile && oldFile !== saved.file) fs.rmSync(path.join(store.dir, oldFile), { force: true });
          store.put({ ...record, ...saved, status: "done", error: undefined, savedAt: new Date().toISOString() });
          job.stats.done++;
          this.log(job, `✓ ${saved.file}`);
        } catch (e) {
          if (signal.aborted) return;
          job.stats.failed++;
          // Bản cũ đã tải được thì giữ nguyên, chỉ báo lỗi ở log.
          if (store.items.get(item.key)?.status !== "done") {
            store.put({ ...record, status: "failed", error: e.message });
          }
          this.log(job, `✗ ${item.url || item.name}: ${e.message}`);
        }
      };

      for await (const item of source.crawl(ctx)) {
        signal.throwIfAborted();
        if (seen.has(item.key)) continue;
        seen.add(item.key);
        job.stats.found++;
        if (store.isDone(item)) job.stats.skipped++;
        else {
          const task = queue(item).finally(() => inFlight.delete(task));
          inFlight.add(task);
          if (inFlight.size >= job.options.concurrency) await Promise.race(inFlight);
        }
        if (job.options.limit && job.stats.found >= job.options.limit) {
          this.log(job, `Đã đủ giới hạn ${job.options.limit} mục`);
          break;
        }
      }
      await Promise.all(inFlight);
      signal.throwIfAborted();
      job.status = "done";
    } catch (e) {
      await Promise.allSettled(inFlight);
      job.status = signal.aborted ? "stopped" : "failed";
      job.error = signal.aborted ? null : e.message.split("\n")[0];
    } finally {
      job.step = "";
      job.finishedAt = new Date().toISOString();
      const s = job.stats;
      try {
        store?.save();
        this.log(
          job,
          `${job.error ? `Lỗi: ${job.error}` : job.status === "done" ? "Hoàn tất" : "Đã dừng"}` +
            ` | mới ${s.done}, đã có ${s.skipped}, lỗi ${s.failed}`
        );
        this.persist();
      } catch (e) {
        job.status = "failed";
        job.error = `Không ghi được dữ liệu: ${e.message}`;
      }
    }
  }
}
