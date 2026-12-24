import test from "node:test";
import assert from "node:assert/strict";
import { classify } from "../src/core/classify.js";
import { safeName, slug } from "../src/core/names.js";
import { detectSource } from "../src/sources/index.js";
import { isExpired, withStp } from "../src/sources/facebook.js";
import { inside } from "../src/server.js";
import { png } from "./fixture.js";

test("phân loại theo nội dung, rồi Content-Type, rồi đuôi file", () => {
  assert.deepEqual(classify({ name: "a.jpg", contentType: "image/jpeg", head: png(5) }), { category: "images", ext: "png" });
  assert.deepEqual(classify({ name: "x", contentType: "application/pdf" }), { category: "documents", ext: "pdf" });
  assert.deepEqual(classify({ name: "t.csv", contentType: "text/plain" }), { category: "data", ext: "csv" });
  assert.deepEqual(classify({ name: "b.docx", contentType: "application/zip" }), { category: "documents", ext: "docx" });
  assert.deepEqual(classify({ name: "clip.MP4", contentType: "application/octet-stream" }), { category: "videos", ext: "mp4" });
  assert.deepEqual(classify({ name: "photo.jpeg", head: Buffer.from([0xff, 0xd8, 0xff, 0xe0]) }), { category: "images", ext: "jpeg" });
  assert.equal(classify({ name: "la", contentType: "application/x-la" }).category, "other");
});

test("tên file an toàn trên Windows", () => {
  assert.equal(safeName('a<b>:"c?.jpg'), "a_b___c_.jpg");
  assert.equal(safeName("CON.txt"), "_CON.txt");
  assert.equal(safeName("x".repeat(300) + ".png").length, 120);
  assert.equal(slug("../../etc"), "etc");
  assert.equal(slug(".."), "untitled");
});

test("nhận diện nguồn theo link", () => {
  const id = (u) => { const { source, collection } = detectSource(u); return `${source.id}/${collection}`; };
  assert.equal(id("https://www.facebook.com/genkosama/photos"), "facebook/genkosama");
  assert.equal(id("facebook.com/profile.php?id=123&sk=photos"), "facebook/id_123");
  assert.equal(id("https://e-hentai.org/s/abc/2583740-1"), "ehentai/2583740");
  assert.equal(id("https://e-hentai.org/g/2583740/abc/"), "ehentai/2583740");
  assert.equal(id("https://www.example.com/tin/1"), "web/example.com_tin_1");
  assert.equal(id("https://notfacebook.com/a"), "web/notfacebook.com_a");
  assert.throws(() => detectSource("https://facebook.com/photo.php?fbid=1"), /tab Ảnh/);
  assert.throws(() => detectSource("file:///c:/x"), /http/);
});

test("link CDN Facebook: hạn dùng và khôi phục stp", () => {
  const at = (s) => `https://x.fbcdn.net/a.jpg?oh=1&oe=${s.toString(16)}`;
  assert.equal(isExpired(at(1000), 2_000_000), true);
  assert.equal(isExpired(at(3000), 2_000_000), false);
  assert.equal(isExpired("https://x.fbcdn.net/a.jpg"), false);
  assert.deepEqual(withStp("https://x/a.jpg?oh=1"), ["https://x/a.jpg?stp=dst-jpg_tt6&oh=1"]);
  assert.deepEqual(withStp("https://x/a.jpg?stp=y&oh=1"), []);
});

test("không cho đọc file ngoài thư mục output", () => {
  assert.throws(() => inside("/data/out", "..", "secret"));
  assert.throws(() => inside("/data/out", "../out2/x"));
  assert.ok(inside("/data/out", "web", "a"));
});
