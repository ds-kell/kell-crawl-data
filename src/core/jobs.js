import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Store, readJson, writeJson } from "./store.js";
import { saveItem } from "./download.js";
import { detectSource } from "../sources/index.js";
import { Sessions } from "./session.js";

const MAX_LOG_LINES = 500;
export const MAX_PARALLEL = 8;
/** Dữ liệu bị bỏ được chuyển vào output/_da-xoa để còn lấy lại được. */
export const TRASH_DIR = "_da-xoa";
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
    originalTabs: intOption(o.originalTabs, 2, 1, 8),
    windowMode: ["tab", "site", "window"].includes(o.windowMode) ? o.windowMode : "site",
    includeTagged: Boolean(o.includeTagged),
    fresh: Boolean(o.fresh), // làm lại từ đầu, không dùng danh sách của các lần trước
  };
}

function closeStage(job, state) {
  const current = job.stages.find((s) => s.state === "current");
  if (current) current.state = state;
}

/** Các dòng cuối của file log, không đọc cả file. */
function tail(file, bytes = 64_000) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const { size } = fs.fstatSync(fd);
    const buffer = Buffer.alloc(Math.min(size, bytes));
    fs.readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    const lines = buffer.toString("utf8").trimEnd().split("\n");
    return size > bytes ? lines.slice(1) : lines;
  } catch {
    return []; // chưa có log
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export class JobManager {
  constructor({ outputDir, stateDir, onLog = null, autoOpen = true }) {
    this.outputDir = outputDir;
    this.stateDir = stateDir;
    this.onLog = onLog;
    this.autoOpen = autoOpen; // giao diện web tắt đi: cửa sổ chỉ mở khi người dùng bấm
    this.sessions = new Sessions({ stateDir });
    this.settingsFile = path.join(stateDir, "settings.json");
    this.parallel = intOption(readJson(this.settingsFile, {}).parallel, 3, 1, MAX_PARALLEL);
    this.stateFile = path.join(stateDir, "jobs.json");
    this.jobs = readJson(this.stateFile, []).map((job) =>
      ACTIVE.has(job.status) ? { ...job, status: "stopped", waitingFor: null } : job
    );
    this.runtime = new Map(); // id → { controller, log, release }
    this.running = new Map(); // id → promise của job đang chạy
  }

  /** Số link chạy cùng lúc; 1 là lần lượt. Đổi lúc nào cũng được. */
  setParallel(value) {
    this.parallel = intOption(value, this.parallel, 1, MAX_PARALLEL);
    writeJson(this.settingsFile, { parallel: this.parallel });
    this.pump();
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
    const live = this.runtime.get(id)?.log;
    if (live) return live;
    const job = this.get(id);
    return job ? tail(path.join(this.outputDir, job.source, job.collection, "crawl.log")) : [];
  }

  assertIdle(source, collection) {
    if (this.jobs.some((j) => ACTIVE.has(j.status) && j.source === source && j.collection === collection)) {
      throw new Error("Link này đang chạy hoặc đang chờ rồi");
    }
  }

  hasFiles({ source, collection }) {
    try {
      const { items = [] } = readJson(path.join(this.outputDir, source, collection, "items.json"), {});
      return items.some((i) => i.status === "done");
    } catch {
      return true; // items.json hỏng: không tự ý bỏ dữ liệu
    }
  }

  /** Chuyển toàn bộ dữ liệu và tiến độ của một bộ vào _da-xoa. */
  discard(source, collection) {
    this.assertIdle(source, collection);
    const dir = path.join(this.outputDir, source, collection);
    if (!fs.existsSync(dir)) return;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const target = path.join(this.outputDir, TRASH_DIR, `${source}__${collection}__${stamp}`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.renameSync(dir, target);
  }

  /** Các link thêm cùng một lần có chung createdAt để giao diện giữ đúng thứ tự dán. */
  create(url, options, createdAt = new Date().toISOString()) {
    const { source, url: normalized, collection } = detectSource(url);
    this.assertIdle(source.id, collection);
    if (options?.fresh) this.discard(source.id, collection);
    // Mỗi bộ dữ liệu chỉ có một dòng tiến trình: lượt mới thay lượt cũ
    this.jobs = this.jobs.filter((j) => {
      const old = j.source === source.id && j.collection === collection;
      if (old) this.runtime.delete(j.id);
      return !old;
    });
    const job = {
      id: randomUUID(),
      url: normalized,
      source: source.id,
      collection,
      options: normalizeOptions(options),
      createdAt,
    };
    this.jobs.unshift(job);
    this.enqueue(job);
    return job;
  }

  enqueue(job) {
    Object.assign(job, {
      status: "queued",
      step: "",
      stages: [], // { name, state: pending | current | done | failed | stopped }
      live: {}, // { seen, value, max }: số mục đã thấy và tiến độ của bước hiện tại
      stopping: false,
      startedAt: null,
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
    this.assertIdle(job.source, job.collection);
    this.enqueue(job);
    return job;
  }

  /** Chạy lại như chưa từng crawl link này. */
  fresh(id) {
    const job = this.get(id);
    if (!job) throw new Error("Job không tồn tại");
    this.discard(job.source, job.collection);
    job.options.fresh = true;
    this.enqueue(job);
    return job;
  }

  stop(id) {
    const job = this.get(id);
    if (!job || !ACTIVE.has(job.status)) return;
    if (job.status === "queued") {
      job.status = "stopped";
      this.persist();
    } else job.stopping = true;
    this.runtime.get(id)?.controller.abort(new Error("Đã dừng"));
  }

  /** Người dùng báo đã xong bước thủ công (đăng nhập, captcha...). */
  release(id) {
    this.runtime.get(id)?.release?.();
  }

  remove(id, { data = false } = {}) {
    const job = this.get(id);
    if (!job) return;
    if (ACTIVE.has(job.status)) throw new Error("Hãy dừng job trước khi xoá");
    // Chưa tải được file nào thì chỉ còn tiến độ dở dang: bỏ luôn để lần sau chạy mới hoàn toàn
    if (data || !this.hasFiles(job)) this.discard(job.source, job.collection);
    this.jobs = this.jobs.filter((j) => j.id !== id);
    this.runtime.delete(id);
    this.persist();
  }

  /** Lấy job cũ nhất đang chờ cho tới khi đủ số link chạy cùng lúc. */
  pump() {
    while (this.running.size < this.parallel) {
      const job = this.jobs.findLast((j) => j.status === "queued");
      if (!job) return;
      const task = this.run(job).finally(() => {
        this.running.delete(job.id);
        this.pump();
      });
      this.running.set(job.id, task);
    }
  }

  /** Dừng mọi job và đóng trình duyệt trước khi thoát. */
  async shutdown() {
    this.jobs.forEach((j) => this.stop(j.id));
    await Promise.allSettled(this.running.values());
    await this.sessions.closeAll();
  }

  async run(job) {
    const rt = this.runtime.get(job.id);
    const { signal } = rt.controller;
    job.status = "running";
    job.startedAt = new Date().toISOString();
    job.stages = [{ name: "Crawl và tải về", state: "current" }]; // nguồn nhiều giai đoạn sẽ khai báo lại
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
        progress: (values) => (job.live = { ...job.live, ...values }),
        withPage: (fn, pageSignal = signal) =>
          this.sessions.withPage(
            source,
            {
              visible: source.session?.required || job.options.showBrowser || job.options.login,
              mayOpen: this.autoOpen || !source.session?.required,
              windowMode: job.options.windowMode,
              url: job.url,
              signal: pageSignal,
            },
            fn
          ),
        /** Khai báo các giai đoạn; gọi stage(i) khi sang giai đoạn i, stage() khi xong giai đoạn cuối. */
        stages: (names) => (job.stages = names.map((name, i) => ({ name, state: i ? "pending" : "current" }))),
        stage: (next, { failed = false } = {}) => {
          closeStage(job, failed ? "failed" : "done");
          if (job.stages[next]) job.stages[next].state = "current";
          this.persist();
        },
        step: (s) => {
          job.step = s;
          job.live = { seen: job.live.seen };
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
      closeStage(job, job.status);
      job.step = "";
      job.live = { seen: job.live.seen };
      job.stopping = false;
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
