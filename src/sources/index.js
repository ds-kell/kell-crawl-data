// Danh sách nguồn. Nguồn đứng trước được ưu tiên; "web" luôn nằm cuối vì nhận mọi link.
//
// Một nguồn gồm: { id, label, session?, match(URL) → { url, collection } | null, async *crawl(ctx) }
// crawl() yield từng item: { key, url | text, name, pageUrl, headers?, version?, fallbackUrls? }
// session: { profileDir, homeUrl, loginCookie, required, args } mô tả trình duyệt của nguồn (core/session.js).
// Việc tải, thử lại, chống trùng và phân loại đã có lõi lo.
import { facebook } from "./facebook.js";
import { loadRecipes } from "./gallery.js";
import { web } from "./web.js";

export const sources = [facebook, ...loadRecipes(), web];

export function detectSource(raw) {
  let url;
  try {
    const text = String(raw).trim();
    url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    throw new Error(`Link không hợp lệ: ${raw}`);
  }
  if (!/^https?:$/.test(url.protocol)) throw new Error(`Chỉ hỗ trợ link http/https: ${raw}`);
  for (const source of sources) {
    const hit = source.match(url);
    if (hit) return { source, ...hit };
  }
}
