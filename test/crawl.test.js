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
