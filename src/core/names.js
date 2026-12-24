import path from "node:path";
import { createHash } from "node:crypto";

const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;

export function safeName(value, max = 120) {
  let s = String(value || "")
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/\s+/g, " ")
    .trim();
  const ext = path.extname(s).slice(0, 12);
  if (s.length > max) s = s.slice(0, max - ext.length) + ext;
  s = s.replace(/^\.+/, "").replace(/[. ]+$/, "");
  if (RESERVED.test(s)) s = `_${s}`;
  return s;
}

export function slug(value, max = 80) {
  const s = String(value || "")
    .replace(/[^\p{L}\p{N}._-]+/gu, "_")
    .replace(/^[_.]+|[_.]+$/g, "")
    .slice(0, max)
    .replace(/[_.]+$/, "");
  return RESERVED.test(s) ? `_${s}` : s || "untitled";
}

export function nameFromUrl(raw) {
  try {
    const last = new URL(raw).pathname.split("/").filter(Boolean).pop() || "";
    try {
      return safeName(decodeURIComponent(last));
    } catch {
      return safeName(last);
    }
  } catch {
    return "";
  }
}

export const shortHash = (s) => createHash("sha1").update(String(s)).digest("hex").slice(0, 8);
