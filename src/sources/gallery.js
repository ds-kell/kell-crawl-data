// Nguồn dạng "xem từng ảnh rồi bấm Next", mô tả bằng một file JSON trong src/recipes/.
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { withBrowser, cookieHeader } from "../core/browser.js";
import { slug } from "../core/names.js";

const RECIPE_DIR = fileURLToPath(new URL("../recipes/", import.meta.url));

export function loadRecipes(dir = RECIPE_DIR) {
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => gallerySource(JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"))));
}

export function gallerySource(recipe) {
  for (const field of ["id", "label", "match", "item", "next"]) {
    if (!recipe[field]) throw new Error(`Recipe thiếu trường "${field}"`);
  }
  const pattern = new RegExp(recipe.match, "i");
  const waitMs = recipe.waitMs ?? 1000;

  return {
    id: slug(recipe.id),
    label: recipe.label,
    options: ["limit", "showBrowser", "login"],

    match(url) {
      const hit = pattern.exec(url.href);
      if (!hit) return null;
      const name = hit.slice(1).find(Boolean) || url.pathname;
      return { url: url.href, collection: slug(name) };
    },

    async *crawl(ctx) {
      const { store, options, signal, log } = ctx;
      const session = {
        profileDir: path.join(ctx.stateDir, "browser", slug(recipe.id)),
        headless: !(options.showBrowser || options.login),
        signal,
      };
      yield* bridge(session, async (context, page, emit) => {
        const open = async (url) => {
          for (let attempt = 1; ; attempt++) {
            try {
              await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 });
              await page.waitForTimeout(waitMs);
              return;
            } catch (e) {
              if (signal.aborted || attempt >= 4) throw e;
              log(`Mở trang lỗi, thử lại lần ${attempt}: ${e.message.split("\n")[0]}`);
              await page.waitForTimeout(3000 * attempt);
            }
          }
        };

        const read = async (url) => {
          for (let attempt = 1; attempt <= 4; attempt++) {
            const src = await page
              .locator(recipe.item)
              .first()
              .evaluate((el) => el.currentSrc || el.src || el.href, undefined, { timeout: 5000 })
              .catch(() => null);
            if (src) return src;
            log(`Chưa thấy ảnh, tải lại trang (${attempt}/4)`);
            await open(url);
          }
          return null;
        };

        const grab = async (url) => {
          const src = await read(url);
          if (!src) {
            store.put({ key: url, pageUrl: url, status: "failed", error: "Không tìm thấy ảnh" });
            return log(`✗ Không tìm thấy ảnh ở ${url}`);
          }
          await emit({
            key: url, // URL ảnh có thể đổi mỗi lần xem, URL trang thì không
            url: src,
            pageUrl: url,
            headers: { Referer: url, ...(await cookieHeader(context, src)) },
          });
        };

        if (options.login) {
          await open(ctx.url);
          await ctx.waitForUser("Hãy đăng nhập trong cửa sổ trình duyệt, xong bấm Tiếp tục");
        }

        const pending = [...store.items.values()].filter((i) => i.status !== "done");
        if (pending.length) ctx.step(`Lấy lại ${pending.length} ảnh lần trước chưa xong`);
        for (const item of pending) {
          await open(item.pageUrl);
          await grab(item.pageUrl);
        }

        ctx.step("Duyệt gallery");
        await open(store.meta.cursor || ctx.url);
        if (!store.meta.cursor && recipe.entry && ctx.url.includes(recipe.entry.when)) {
          const first = await page.locator(recipe.entry.selector).first().evaluate((a) => a.href);
          await open(first);
        }

        const visited = new Set();
        while (true) {
          const url = page.url();
          visited.add(url);
          await grab(url);
          store.meta.cursor = url;
          const next = await page
            .locator(recipe.next)
            .first()
            .evaluate((a) => a.href, undefined, { timeout: 5000 })
            .catch(() => null);
          if (!next || visited.has(next)) break;
          await open(next);
          if (visited.has(page.url())) break;
        }
      });
    },
  };
}

/**
 * Chạy fn trong trình duyệt và biến emit(item) thành async generator.
 * emit chờ tới khi item được nhận, nên việc duyệt không chạy vượt quá việc tải.
 */
export async function* bridge(session, fn) {
  const stop = new AbortController();
  const signal = AbortSignal.any([session.signal, stop.signal]);
  let slot = null;
  let finished = false;
  let failure = null;
  let wake = () => {};
  const emit = (item) =>
    new Promise((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);
      // Người nhận có thể dừng khi đang giữ item này, nên phải nghe cả tín hiệu dừng
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      slot = { item, resolve };
      wake();
    });

  const work = withBrowser({ ...session, signal }, (context, page) => fn(context, page, emit))
    .catch((e) => (failure = e))
    .finally(() => {
      finished = true;
      wake();
    });

  try {
    while (true) {
      if (!slot && !finished) await new Promise((r) => (wake = r));
      if (slot) {
        const { item, resolve } = slot;
        slot = null;
        yield item;
        resolve();
      } else if (finished) break;
    }
    if (failure) throw failure;
  } finally {
    // Người nhận dừng sớm (đủ giới hạn hoặc bị dừng): đóng trình duyệt
    stop.abort(new Error("Đã dừng"));
    await work;
  }
}
