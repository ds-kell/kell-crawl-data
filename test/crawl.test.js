import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { JobManager } from "../src/core/jobs.js";
import { Store } from "../src/core/store.js";
import { saveItem } from "../src/core/download.js";
import { createServer } from "../src/server.js";
import { gallerySource } from "../src/sources/gallery.js";
import { sources } from "../src/sources/index.js";
import { startSite } from "./fixture.js";

let site, root, outputDir, manager;
before(async () => {
  site = await startSite();
  root = fs.mkdtempSync(path.join(os.tmpdir(), "kell-"));
  outputDir = path.join(root, "out");
  manager = new JobManager({ outputDir, stateDir: path.join(root, "state") });
  sources.unshift(gallerySource({ id: "demo", label: "Demo", match: "/g/\\d+$", item: "img#img", next: "a#next", waitMs: 0 }));
});
after(async () => {
  await site.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

async function finish(job) {
  while (!job.finishedAt) await new Promise((r) => setTimeout(r, 50));
  return job;
}
const tree = (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter((d) => d.isFile() && !/^(items\.json|crawl\.log)$/.test(d.name))
  .map((d) => path.relative(dir, path.join(d.parentPath, d.name)).replaceAll("\\", "/")).sort();

test("trang web: tải và chia đúng thư mục theo loại", async () => {
  const job = await finish(manager.create(`${site.base}/page`, {}));
  assert.equal(job.error, null);
  assert.equal(job.status, "done");
  const files = tree(path.join(outputDir, job.source, job.collection));
  const text = files.find((f) => f.startsWith("text/"));
  assert.deepEqual(files.filter((f) => f !== text), [
    "archives/pack.zip", "audio/song.mp3", "data/table.csv", "documents/report.pdf", "images/big.png", "images/wide.png",
  ]);
  assert.match(fs.readFileSync(path.join(outputDir, job.source, job.collection, text), "utf8"), /Nội dung tiếng Việt/);
  assert.equal(job.stats.failed, 1); // missing.pdf

  const before = site.hits["/f/report.pdf"];
  manager.resume(job.id);
  await finish(job);
  assert.equal(job.stats.done, 0);
  assert.equal(job.stats.skipped, 7);
  assert.equal(site.hits["/f/report.pdf"], before, "chạy lại không tải lại file đã có");
});

test("trang web: đi theo trang kế và bộ lọc link", async () => {
  const job = await finish(manager.create(`${site.base}/page?v=2`, { maxPages: 5, linkFilter: "/post/", saveText: false }));
  const files = tree(path.join(outputDir, job.source, job.collection));
  assert.ok(files.includes("images/two.png"));
  assert.ok(files.includes("images/post.png"));
  assert.ok(!files.some((f) => f.startsWith("text/")));
});

test("gallery: đi hết, giới hạn rồi chạy tiếp từ chỗ dừng", async () => {
  const job = await finish(manager.create(`${site.base}/g/1`, { limit: 2 }));
  assert.equal(job.status, "done");
  const dir = path.join(outputDir, job.source, job.collection);
  assert.equal(tree(dir).length, 2);
  job.options.limit = 0;
  manager.resume(job.id);
  await finish(job);
  assert.equal(job.error, null);
  assert.deepEqual(tree(dir), ["images/1.png", "images/2.png", "images/3.png", "images/4.png"]);
  assert.equal(job.stats.done, 2, "chỉ tải 2 ảnh còn thiếu");
});

test("bản chất lượng cao thay thế bản cũ, không để lại file thừa", async () => {
  let pass = 0;
  sources.unshift({
    id: "swap", label: "Swap", options: [],
    match: (u) => (u.pathname === "/swap" ? { url: u.href, collection: "s" } : null),
    async *crawl() {
      yield pass++
        ? { key: "x", version: "original", name: "pic", url: `${site.base}/f/report.pdf` }
        : { key: "x", version: "thumbnail", name: "pic", url: `${site.base}/img/big.png` };
    },
  });
  const job = await finish(manager.create(`${site.base}/swap`, {}));
  assert.deepEqual(tree(path.join(outputDir, "swap/s")), ["images/pic.png"]);
  manager.resume(job.id);
  await finish(job);
  assert.deepEqual(tree(path.join(outputDir, "swap/s")), ["documents/pic.pdf"]);
});

test("dừng job đang chạy", async () => {
  const job = manager.create(`${site.base}/page?v=3`, {});
  while (job.status !== "running") await new Promise((r) => setTimeout(r, 10));
  manager.stop(job.id);
  await finish(job);
  assert.equal(job.status, "stopped");
});

test("tải: thử lại khi 503, từ chối trang HTML giả làm ảnh", async () => {
  const store = new Store(outputDir, "t", "dl");
  const opts = { signal: new AbortController().signal, retryDelay: 1 };
  const ok = await saveItem({ key: "a", url: `${site.base}/flaky.png` }, store, opts);
  assert.equal(ok.file, "images/flaky.png");
  const dup = await saveItem({ key: "b", url: `${site.base}/img/big.png`, name: "FLAKY.png" }, store, opts);
  assert.equal(dup.file, "images/FLAKY-2.png");
  await assert.rejects(saveItem({ key: "c", url: `${site.base}/fake.jpg` }, store, opts), /HTML/);
  assert.ok(!fs.readdirSync(store.dir).some((f) => f.endsWith(".part")));
});

test("API: chặn origin lạ và đường dẫn ra ngoài", async () => {
  const server = createServer({ manager, outputDir });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const post = (headers) => fetch(`${base}/api/detect`, { method: "POST", body: '{"urls":[]}', headers });
    assert.equal((await post({ "Content-Type": "application/json" })).status, 200);
    assert.equal((await post({ "Content-Type": "application/json", Origin: "http://evil.test" })).status, 403);
    assert.equal((await post({ "Content-Type": "text/plain" })).status, 415);
    assert.equal((await fetch(`${base}/files/..%2Fstate%2Fjobs.json`)).status, 403);
    const library = await (await fetch(`${base}/api/library`)).json();
    const web = library.find((s) => s.source === "web" && s.url === `${site.base}/page`);
    assert.equal(web.counts.images, 2);
    const part = await fetch(`${base}/files/web/${web.collection}/audio/song.mp3`, { headers: { Range: "bytes=0-2" } });
    assert.equal(part.status, 206);
    assert.equal(await part.text(), "ID3");
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("nhiều link: lần lượt hoặc song song theo thiết lập", async () => {
  let now = 0;
  let peak = 0;
  sources.unshift({
    id: "slow", label: "Slow", options: [],
    match: (u) => (u.pathname.startsWith("/slow") ? { url: u.href, collection: u.pathname.slice(1) } : null),
    async *crawl() {
      peak = Math.max(peak, ++now);
      await new Promise((r) => setTimeout(r, 60));
      now--;
    },
  });
  const m = new JobManager({ outputDir, stateDir: path.join(root, "state-parallel") });
  for (const [parallel, expected] of [[1, 1], [2, 2], [3, 3]]) {
    peak = 0;
    m.setParallel(parallel);
    await Promise.all([1, 2, 3, 4].map((n) => finish(m.create(`${site.base}/slow${n}`, {}))));
    assert.equal(peak, expected);
  }
  assert.equal(new JobManager({ outputDir, stateDir: path.join(root, "state-parallel") }).parallel, 3, "nhớ thiết lập");
});

test("nguồn cần đăng nhập: không chạy khi người dùng chưa mở cửa sổ", async () => {
  let crawled = false;
  const source = {
    id: "gated", label: "Gated", options: [], session: { required: true, loginCookie: { url: site.base, name: "sid" } },
    match: (u) => (u.pathname === "/gated" ? { url: u.href, collection: "g" } : null),
    async *crawl(ctx) {
      await ctx.withPage(() => (crawled = true));
    },
  };
  sources.unshift(source);
  const m = new JobManager({ outputDir, stateDir: path.join(root, "state-gated"), autoOpen: false });
  const server = createServer({ manager: m, outputDir });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/jobs`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ urls: [`${site.base}/gated`] }),
    });
    assert.match((await res.json())[0].error, /mở cửa sổ/);
    assert.equal(m.jobs.length, 0);
    // Cửa sổ bị đóng sau khi đã xếp hàng: báo lỗi, không tự mở lại
    const job = await finish(m.create(`${site.base}/gated`, {}));
    assert.equal(job.status, "failed");
    assert.match(job.error, /đã đóng/);
    assert.equal(crawled, false);

    // Đăng nhập rồi thì sẵn sàng (trình duyệt giả, không mở cửa sổ thật)
    let cookies = [];
    m.sessions.entries.set("gated", { visible: true, users: 0, context: { cookies: async () => cookies } });
    assert.match(await m.sessions.notReady(source), /chưa đăng nhập/);
    cookies = [{ name: "sid", value: "1" }];
    assert.equal(await m.sessions.notReady(source), null);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("xoá tiến trình và chạy mới từ đầu", async () => {
  let runs = 0;
  let seenFresh;
  let release = () => {};
  sources.unshift({
    id: "again", label: "Again", options: [],
    match: (u) => (u.pathname === "/again" ? { url: u.href, collection: "x" } : null),
    async *crawl(ctx) {
      seenFresh = ctx.options.fresh;
      if (++runs === 4) await new Promise((r) => (release = r));
      ctx.progress({ seen: 5, max: 1 });
      yield { key: "pic", name: "pic", url: `${site.base}/img/big.png` };
    },
  });
  const out = path.join(root, "out-again");
  const dir = path.join(out, "again", "x");
  const trash = () => (fs.existsSync(path.join(out, "_da-xoa")) ? fs.readdirSync(path.join(out, "_da-xoa")) : []);
  const stateDir = path.join(root, "state-again");
  const m = new JobManager({ outputDir: out, stateDir });
  const url = `${site.base}/again`;

  const first = await finish(m.create(url, {}));
  assert.equal(first.stats.done, 1);
  assert.deepEqual(first.live, { seen: 5 }, "xong thì bỏ thanh tiến độ, giữ số đã thấy");

  // Dán lại cùng link: chạy tiếp, thay dòng cũ
  const second = await finish(m.create(url, {}));
  assert.equal(second.stats.skipped, 1);
  assert.equal(m.jobs.length, 1);
  assert.equal(seenFresh, false);

  // Chạy mới: tải lại từ đầu, dữ liệu cũ nằm trong _da-xoa
  m.fresh(second.id);
  await finish(second);
  assert.equal(second.stats.done, 1);
  assert.equal(second.stats.skipped, 0);
  assert.equal(seenFresh, true);
  assert.equal(trash().length, 1);
  assert.ok(fs.existsSync(path.join(out, "_da-xoa", trash()[0], "images/big.png")) || fs.existsSync(path.join(out, "_da-xoa", trash()[0], "images/pic.png")));

  // Đang chạy thì không cho xoá, cũng không cho chạy mới
  m.resume(second.id);
  while (runs < 4) await new Promise((r) => setTimeout(r, 5));
  assert.throws(() => m.remove(second.id, { data: true }), /dừng job/);
  assert.throws(() => m.fresh(second.id), /đang chạy/);
  assert.throws(() => m.create(url, { fresh: true }), /đang chạy/);
  assert.ok(fs.existsSync(dir));
  release();
  await finish(second);

  // Sau khi khởi động lại vẫn đọc được log cũ
  assert.match(new JobManager({ outputDir: out, stateDir }).logLines(second.id).at(-1), /Hoàn tất/);

  // Xoá khỏi danh sách: mặc định giữ file; thư viện không hiện _da-xoa
  m.remove(second.id);
  assert.equal(m.jobs.length, 0);
  assert.ok(fs.existsSync(dir));
  const third = await finish(m.create(url, {}));
  const server = createServer({ manager: m, outputDir: out });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const base = `http://127.0.0.1:${server.address().port}/api`;
    assert.deepEqual((await (await fetch(`${base}/library`)).json()).map((s) => s.source), ["again"]);
    assert.equal((await fetch(`${base}/jobs/${third.id}?data=1`, { method: "DELETE" })).status, 200);
    assert.ok(!fs.existsSync(dir));
    assert.equal(trash().length, 2);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("xoá link chưa tải được file nào thì xoá luôn tiến độ", async () => {
  sources.unshift({
    id: "broken", label: "Broken", options: [],
    match: (u) => (u.pathname === "/broken" ? { url: u.href, collection: "x" } : null),
    async *crawl() {
      throw new Error("hỏng");
    },
  });
  const m = new JobManager({ outputDir, stateDir: path.join(root, "state-broken") });
  const job = await finish(m.create(`${site.base}/broken`, {}));
  const dir = path.join(outputDir, "broken", "x");
  assert.equal(job.status, "failed");
  assert.ok(fs.existsSync(dir));
  m.remove(job.id);
  assert.ok(!fs.existsSync(dir));
});

test("ghi nhận từng giai đoạn, kể cả khi lỗi hoặc dừng giữa chừng", async () => {
  let mode;
  sources.unshift({
    id: "staged", label: "Staged", options: [],
    match: (u) => (u.pathname === "/staged" ? { url: u.href, collection: "x" } : null),
    async *crawl(ctx) {
      ctx.stages(["Quét", "Lấy", "Tải"]);
      if (mode === "scan-error") ctx.stage(1, { failed: true });
      else ctx.stage(1);
      if (mode === "fail") throw new Error("hỏng");
      if (mode === "stop") await new Promise((_, reject) => ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason)));
      ctx.stage(2);
    },
  });
  const m = new JobManager({ outputDir, stateDir: path.join(root, "state-staged") });
  const run = async (value) => {
    mode = value;
    const job = m.create(`${site.base}/staged`, {});
    if (value === "stop") {
      while (job.stages[1]?.state !== "current") await new Promise((r) => setTimeout(r, 5));
      m.stop(job.id);
    }
    await finish(job);
    return job.stages.map((s) => s.state);
  };
  assert.deepEqual(await run("ok"), ["done", "done", "done"]);
  assert.deepEqual(await run("fail"), ["done", "failed", "pending"]);
  assert.deepEqual(await run("stop"), ["done", "stopped", "pending"]);
  assert.deepEqual(await run("scan-error"), ["failed", "done", "done"], "bước quét lỗi thì không được đánh dấu xong");
});
