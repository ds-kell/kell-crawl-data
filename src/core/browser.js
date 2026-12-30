import path from "node:path";
import fs from "node:fs";
import { chromium } from "playwright";

/** Chromium của Playwright nếu đã cài, nếu không thì Chrome/Edge có sẵn trên máy. */
export function browserChannel() {
  if (process.env.BROWSER_CHANNEL) return process.env.BROWSER_CHANNEL;
  if (fs.existsSync(chromium.executablePath())) return "";
  const roots = [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA];
  const has = (rel) => roots.some((r) => r && fs.existsSync(path.join(r, rel)));
  if (has("Google/Chrome/Application/chrome.exe") ||
      fs.existsSync("/Applications/Google Chrome.app") ||
      fs.existsSync("/opt/google/chrome/chrome")) return "chrome";
  if (has("Microsoft/Edge/Application/msedge.exe") ||
      fs.existsSync("/Applications/Microsoft Edge.app") ||
      fs.existsSync("/opt/microsoft/msedge/msedge")) return "msedge";
  throw new Error("Không tìm thấy trình duyệt. Cài Chrome hoặc chạy: npx playwright install chromium");
}

export async function cookieHeader(context, url) {
  const cookies = await context.cookies(url);
  return cookies.length ? { Cookie: cookies.map((c) => `${c.name}=${c.value}`).join("; ") } : {};
}
