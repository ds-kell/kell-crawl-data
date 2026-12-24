// Nguồn chung: mở một trang bất kỳ, thu ảnh/video/âm thanh/tài liệu/dữ liệu và nội dung chữ.
import path from "node:path";
import { bridge } from "./gallery.js";
import { cookieHeader } from "../core/browser.js";
import { categoryOfExt, extOf } from "../core/classify.js";
import { shortHash, slug } from "../core/names.js";

const isFileUrl = (url) => Boolean(categoryOfExt(extOf(new URL(url).pathname)));
const clean = (url) => {
  const u = new URL(url);
  u.hash = "";
  return u.href;
};

// Chạy trong trang.
function extract(minImageSize) {
  const found = new Map();
  const abs = (v) => {
    try {
      const u = new URL(v, document.baseURI);
      return /^https?:$/.test(u.protocol) ? u.href : null;
    } catch {
      return null;
    }
  };
  const add = (raw, title = "") => {
    const url = raw && abs(raw);
    if (url && !found.has(url)) found.set(url, String(title || "").trim().slice(0, 200));
  };
  // Dấu phẩy trong URL không theo sau bởi khoảng trắng nên không bị tách nhầm
  const largest = (srcset) =>
    (srcset || "")
      .split(/,\s+/)
      .map((c) => c.trim().split(/\s+/))
      .filter((c) => c[0])
      .sort((a, b) => (parseFloat(b[1]) || 1) - (parseFloat(a[1]) || 1))[0]?.[0];

  for (const img of document.images) {
    const known = img.complete && img.naturalWidth > 0;
    if (known && Math.max(img.naturalWidth, img.naturalHeight) < minImageSize) continue;
    const lazy = img.dataset.original || img.dataset.src || img.dataset.lazySrc;
    add(largest(img.srcset || img.dataset.srcset) || lazy || img.currentSrc || img.src, img.alt);
  }
  for (const el of document.querySelectorAll("video, audio, video source, audio source")) {
    add(el.currentSrc || el.getAttribute("src"));
  }
  const links = [];
  for (const a of document.querySelectorAll("a[href]")) {
    const url = abs(a.getAttribute("href"));
    if (url) links.push({ url, title: a.textContent.trim().slice(0, 200) });
  }
  const next = document.querySelector('a[rel~="next"], link[rel~="next"]');
  return {
    title: document.title,
    text: (document.querySelector("article, main") || document.body)?.innerText || "",
    media: [...found].map(([url, title]) => ({ url, title })),
    links,
    next: next ? abs(next.getAttribute("href")) : null,
  };
}

async function scrollThrough(page) {
  // Cuộn để kích hoạt lazy-load, có giới hạn cho trang cuộn vô tận
  for (let i = 0; i < 40; i++) {
    const atEnd = await page.evaluate(() => {
      window.scrollBy(0, window.innerHeight * 0.9);
      return window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 2;
    });
    await page.waitForTimeout(250);
    if (atEnd) break;
  }
}

export const web = {
  id: "web",
  label: "Trang web",
  options: ["maxPages", "linkFilter", "minImageSize", "saveText", "limit", "showBrowser", "login"],

  match(url) {
    const name = slug(`${url.hostname.replace(/^www\./, "")}${url.pathname}`);
    const collection = url.search ? `${name}_${shortHash(url.search)}` : name;
    return { url: clean(url), collection };
  },

  async *crawl(ctx) {
    const { options, signal, log } = ctx;
    if (isFileUrl(ctx.url)) {
      yield { key: ctx.url, url: ctx.url, headers: {} };
      return;
    }
    const session = {
      profileDir: path.join(ctx.stateDir, "browser", "web"),
      headless: !(options.showBrowser || options.login),
      signal,
    };
    yield* bridge(session, async (context, page, emit) => {
      const origin = new URL(ctx.url).origin;
      const filter = options.linkFilter.toLowerCase();
      const pages = [ctx.url];
      const queued = new Set(pages);
      const enqueue = (url) => {
        if (new URL(url).origin !== origin || queued.has(url)) return;
        queued.add(url);
        pages.push(url);
      };

      for (let i = 0; i < pages.length && i < options.maxPages; i++) {
        const url = pages[i];
        ctx.step(`Trang ${i + 1}: ${url}`);
        let res;
        try {
          res = await page.goto(url, { waitUntil: "load", timeout: 45_000 });
        } catch (e) {
          if (signal.aborted) throw e;
          if (/Download is starting/i.test(e.message)) {
            await emit({ key: url, url, headers: await cookieHeader(context, url) });
            continue;
          }
          // Trang tải quá lâu vẫn có thể đã có nội dung; các lỗi khác thì bỏ trang này
          if (!/Timeout/i.test(e.message)) {
            if (i === 0) throw e;
            log(`✗ Không mở được ${url}: ${e.message.split("\n")[0]}`);
            continue;
          }
        }
        if (i === 0 && options.login) {
          await ctx.waitForUser("Hãy đăng nhập trong cửa sổ trình duyệt, xong bấm Tiếp tục");
          res = await page.goto(url, { waitUntil: "load", timeout: 45_000 });
        }
        if (res && res.status() >= 400) {
          if (i === 0) throw new Error(`Trang trả về HTTP ${res.status()}`);
          log(`✗ HTTP ${res.status()}: ${url}`);
          continue;
        }
        await page.waitForTimeout(500);
        await scrollThrough(page);

        const data = await page.evaluate(extract, options.minImageSize);
        const files = data.links.filter((l) => isFileUrl(l.url));
        log(`Tìm thấy ${data.media.length} media, ${files.length} link file`);

        if (options.saveText && data.text.trim()) {
          await emit({
            key: `text:${url}`,
            version: shortHash(data.text),
            name: `${slug(data.title || "page", 70)}_${shortHash(url)}.txt`,
            title: data.title,
            pageUrl: url,
            text: `${data.title}\n${url}\n\n${data.text.trim()}\n`,
          });
        }
        for (const { url: raw, title } of [...data.media, ...files]) {
          const fileUrl = clean(raw);
          await emit({
            key: fileUrl,
            url: fileUrl,
            title,
            pageUrl: url,
            headers: { Referer: url, ...(await cookieHeader(context, fileUrl)) },
          });
        }

        if (data.next) enqueue(clean(data.next));
        if (filter) {
          for (const { url: link } of data.links) {
            if (!isFileUrl(link) && link.toLowerCase().includes(filter)) enqueue(clean(link));
          }
        }
      }
    });
  },
};
