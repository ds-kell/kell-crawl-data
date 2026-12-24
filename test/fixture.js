// Trang web giả lập để test không cần mạng.
import http from "node:http";
import zlib from "node:zlib";

const crcTable = Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type), data]);
  let c = 0xffffffff;
  for (const b of body) c = crcTable[(c ^ b) & 255] ^ (c >>> 8);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE((c ^ 0xffffffff) >>> 0, body.length + 4);
  return out;
}
export function png(size, shade = 120) {
  const head = Buffer.alloc(13);
  head.writeUInt32BE(size, 0);
  head.writeUInt32BE(size, 4);
  head[8] = 8; // 8-bit grayscale
  const raw = Buffer.alloc((size + 1) * size, shade);
  for (let y = 0; y < size; y++) raw[y * (size + 1)] = 0;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", head), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0)),
  ]);
}

export async function startSite() {
  const hits = {};
  const html = (body, head = "") => ["text/html; charset=utf-8", `<!doctype html><title>Trang thử</title>${head}<main>${body}</main>`];
  const routes = {
    "/page": () => html(
      `<p>Nội dung tiếng Việt</p>
       <img src="/img/big.png" alt="Ảnh lớn"><img src="/img/tiny.png">
       <img src="/img/small.png" srcset="/img/small.png 200w, /img/wide.png 800w">
       <audio src="/a/song.mp3"></audio>
       <a href="/f/report.pdf">Báo cáo</a><a href="/f/table.csv">Bảng</a><a href="/f/pack.zip">Gói</a>
       <a href="/f/missing.pdf">Hỏng</a><a href="/post/1">Bài 1</a><a href="/other">Khác</a>`,
      '<link rel="next" href="/page2">'),
    "/page2": () => html('<p>Trang hai</p><img src="/img/two.png">'),
    "/post/1": () => html('<p>Bài một</p><img src="/img/post.png">'),
    "/img/big.png": () => ["image/png", png(300)],
    "/img/tiny.png": () => ["image/png", png(20)],
    "/img/small.png": () => ["image/png", png(200)],
    "/img/wide.png": () => ["application/octet-stream", png(400)], // sai Content-Type có chủ ý
    "/img/two.png": () => ["image/png", png(310)],
    "/img/post.png": () => ["image/png", png(320)],
    "/a/song.mp3": () => ["audio/mpeg", Buffer.from("ID3 demo audio")],
    "/f/report.pdf": () => ["application/pdf", Buffer.from("%PDF-1.4 demo")],
    "/f/table.csv": () => ["text/plain", Buffer.from("a,b\n1,2\n")],
    "/f/pack.zip": () => ["application/zip", Buffer.from("PK\x03\x04demo")],
    "/fake.jpg": () => html("Hãy đăng nhập"),
  };
  for (let n = 1; n <= 4; n++) {
    routes[`/g/${n}`] = () => html(`<img id="img" src="/gimg/${n}.png"><a id="next" href="/g/${Math.min(4, n + 1)}">Next</a>`);
    routes[`/gimg/${n}.png`] = () => ["image/png", png(160 + n)];
  }
  let flaky = 0;
  const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, "http://x");
    hits[pathname] = (hits[pathname] || 0) + 1;
    if (pathname === "/flaky.png" && flaky++ < 1) {
      res.writeHead(503);
      return res.end();
    }
    const route = pathname === "/flaky.png" ? routes["/img/big.png"] : routes[pathname];
    if (!route) {
      res.writeHead(404);
      return res.end("not found");
    }
    const [type, body] = route();
    res.writeHead(200, { "Content-Type": type });
    res.end(body);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    hits,
    close: () => new Promise((r) => (server.closeAllConnections(), server.close(r))),
  };
}
