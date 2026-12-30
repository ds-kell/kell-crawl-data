// Mỗi nguồn có một trình duyệt dùng chung. Người dùng tự mở/đóng cửa sổ; các job chỉ mượn,
// mỗi job một tab (hoặc cửa sổ riêng), nên nhiều job chạy song song được với cùng một lần đăng nhập.
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";
import { browserChannel } from "./browser.js";

const HOME_PAGE = "about:blank";
const siteOf = (url) => URL.parse(url)?.hostname.replace(/^(www|m|web|mbasic)\./, "") || "";

export class Sessions {
  constructor({ stateDir }) {
    this.stateDir = stateDir;
    this.entries = new Map(); // id nguồn → { visible, context, users, cdpUrl }
    this.pending = new Map(); // id nguồn → việc mở/đóng đang dở
  }

  /** Các lần mở/đóng cùng một nguồn phải nối đuôi nhau vì chung thư mục profile. */
  exclusive(id, fn) {
    const run = (this.pending.get(id) || Promise.resolve()).then(fn);
    const tail = run.catch(() => {}).then(() => {
      if (this.pending.get(id) === tail) this.pending.delete(id);
    });
    this.pending.set(id, tail);
    return run;
  }

  async launch(source, visible) {
    const profileDir = source.session?.profileDir || path.join(this.stateDir, "browser", source.id);
    fs.mkdirSync(profileDir, { recursive: true });
    const portFile = path.join(profileDir, "DevToolsActivePort");
    fs.rmSync(portFile, { force: true });
    let context;
    try {
      context = await chromium.launchPersistentContext(profileDir, {
        headless: !visible,
        channel: browserChannel() || undefined,
        viewport: visible ? null : { width: 1366, height: 900 },
        locale: "vi-VN",
        handleSIGINT: false,
        // Script Facebook chạy ở tiến trình riêng, nối vào trình duyệt này qua cổng nội bộ
        args: source.session?.args || [],
      });
    } catch (e) {
      if (/existing browser session|ProcessSingleton|profile.*in use/i.test(e.message)) {
        throw new Error("Trình duyệt của nguồn này đang mở từ lần chạy trước. Hãy đóng cửa sổ đó rồi mở lại.");
      }
      throw new Error(`Không mở được trình duyệt: ${e.message.split("\n")[0]}`);
    }
    const entry = { visible, context, users: 0, cdpUrl: null, sites: new Map() };
    if (fs.existsSync(portFile)) entry.cdpUrl = `http://127.0.0.1:${fs.readFileSync(portFile, "utf8").split("\n")[0]}`;
    this.entries.set(source.id, entry);
    context.on("close", () => {
      if (this.entries.get(source.id) === entry) this.entries.delete(source.id);
    });
    const watch = (page) => page.on("close", () => this.closeIfEmpty(entry));
    context.pages().forEach(watch);
    context.on("page", watch);
    return entry;
  }

  // Trên macOS, đóng hết cửa sổ thì trình duyệt vẫn chạy ngầm: coi như người dùng đã đóng.
  closeIfEmpty(entry) {
    setTimeout(() => {
      if (!entry.users && !entry.context.pages().length) entry.context.close().catch(() => {});
    }, 300).unref?.();
  }

  /** Người dùng bấm mở cửa sổ. */
  open(source, url) {
    return this.exclusive(source.id, async () => {
      let entry = this.entries.get(source.id);
      if (entry && !entry.visible) throw new Error("Đang có link chạy ngầm. Chờ xong hoặc dừng nó rồi mở cửa sổ.");
      const existing = entry?.context.pages()[0];
      if (existing) return existing.bringToFront();
      entry ??= await this.launch(source, true);
      const page = entry.context.pages()[0] || (await entry.context.newPage());
      // Trang tải chậm hay lỗi thì cửa sổ vẫn dùng được
      page.goto(source.session?.homeUrl || url || HOME_PAGE, { waitUntil: "commit" }).catch(() => {});
    });
  }

  close(source) {
    return this.exclusive(source.id, async () => {
      const entry = this.entries.get(source.id);
      if (!entry) return;
      if (entry.users) throw new Error("Đang có link dùng cửa sổ này. Hãy dừng nó trước.");
      await entry.context.close();
    });
  }

  async closeAll() {
    await Promise.allSettled([...this.entries.values()].map((e) => e.context.close()));
  }

  async status(source) {
    const entry = this.entries.get(source.id);
    let loggedIn = null; // null = không có cách kiểm tra
    if (source.session?.loginCookie) {
      const { url, name } = source.session.loginCookie;
      const cookies = entry ? await entry.context.cookies(url).catch(() => []) : [];
      loggedIn = cookies.some((c) => c.name === name && c.value);
    }
    return {
      id: source.id,
      open: Boolean(entry?.visible),
      users: entry?.users || 0,
      loggedIn,
      required: Boolean(source.session?.required),
    };
  }

  /** Lý do chưa thể crawl nguồn này, hoặc null nếu đã sẵn sàng. */
  async notReady(source) {
    const s = await this.status(source);
    if (!s.required) return null;
    if (!s.open) return `${source.label}: hãy mở cửa sổ trình duyệt trước`;
    if (s.loggedIn === false) return `${source.label}: chưa đăng nhập trong cửa sổ trình duyệt`;
    return null;
  }

  /**
   * Mượn trình duyệt cho một job: mở một trang, chạy fn rồi đóng lại.
   * windowMode: "tab" chung một cửa sổ, "site" cùng trang web thì chung cửa sổ, "window" mỗi job một cửa sổ.
   */
  async withPage(source, { visible = false, mayOpen = true, windowMode = "site", url, signal }, fn) {
    signal.throwIfAborted();
    const entry = await this.exclusive(source.id, async () => {
      let e = this.entries.get(source.id);
      // Người dùng đã đóng hết cửa sổ (macOS vẫn giữ trình duyệt chạy ngầm)
      if (e && !e.temporary && !e.context.pages().length) {
        if (!e.users) await e.context.close().catch(() => {});
        e = null;
      }
      if (!e) {
        if (!mayOpen) throw new Error("Cửa sổ trình duyệt đã đóng. Mở lại rồi bấm Chạy tiếp.");
        e = await this.launch(source, visible);
        e.temporary = true;
      }
      e.users++;
      return e;
    });
    let page;
    const close = () => page?.close().catch(() => {});
    try {
      page = await this.exclusive(source.id, () => this.newPage(entry, windowMode, siteOf(url)));
      signal.addEventListener("abort", close, { once: true });
      signal.throwIfAborted();
      return await fn(entry.context, page, entry);
    } finally {
      signal.removeEventListener("abort", close);
      await close();
      await this.exclusive(source.id, async () => {
        entry.users--;
        // Trình duyệt do job tự mở thì job cuối cùng đóng; của người dùng mở thì để yên
        if (!entry.users && entry.temporary) await entry.context.close().catch(() => {});
      });
      this.closeIfEmpty(entry);
    }
  }

  async newPage({ context, visible, sites }, windowMode, site) {
    const home = context.pages()[0];
    if (!visible || !home) return context.newPage();
    if (windowMode === "tab") return newTabBeside(home);

    let page;
    if (windowMode === "site") {
      const mate = [...(sites.get(site) || [])].find((p) => !p.isClosed()) || context.pages().find((p) => siteOf(p.url()) === site);
      if (mate) page = await newTabBeside(mate);
    }
    page ??= await this.newWindow(context, home);
    if (!sites.has(site)) sites.set(site, new Set());
    sites.get(site).add(page);
    page.once("close", () => sites.get(site).delete(page));
    return page;
  }

  async newWindow(context, anchor) {
    const cdp = await context.newCDPSession(anchor);
    try {
      const { targetId } = await cdp.send("Target.createTarget", { url: HOME_PAGE, newWindow: true });
      for (let i = 0; i < 100; i++) {
        for (const page of context.pages()) if ((await targetIdOf(page)) === targetId) return page;
        await new Promise((r) => setTimeout(r, 50));
      }
    } finally {
      await cdp.detach().catch(() => {});
    }
    throw new Error("Không mở được cửa sổ mới");
  }
}

/** Mở tab trong đúng cửa sổ đang chứa page; context.newPage() thì rơi vào cửa sổ dùng gần nhất. */
async function newTabBeside(page) {
  try {
    const [tab] = await Promise.all([
      page.waitForEvent("popup", { timeout: 3000 }),
      page.evaluate(() => {
        const w = window.open("about:blank");
        if (w) w.opener = null;
      }),
    ]);
    return tab;
  } catch {
    return page.context().newPage(); // trang chặn window.open hoặc vừa bị đóng
  }
}

export async function targetIdOf(page) {
  try {
    const cdp = await page.context().newCDPSession(page);
    const { targetInfo } = await cdp.send("Target.getTargetInfo");
    await cdp.detach();
    return targetInfo.targetId;
  } catch {
    return null; // trang vừa bị đóng
  }
}
