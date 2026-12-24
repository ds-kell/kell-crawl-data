// Phân loại dữ liệu theo nội dung thật: magic bytes → Content-Type → đuôi file.
import path from "node:path";

export const CATEGORIES = {
  images: "Ảnh",
  videos: "Video",
  audio: "Âm thanh",
  documents: "Tài liệu",
  data: "Dữ liệu bảng",
  text: "Văn bản",
  archives: "File nén",
  other: "Khác",
};

const EXTENSIONS = {
  images: "jpg jpeg png gif webp avif bmp svg ico tif tiff heic jxl",
  videos: "mp4 webm mov mkv avi m4v mpg mpeg ts flv ogv",
  audio: "mp3 m4a aac wav ogg oga opus flac",
  documents: "pdf doc docx ppt pptx odt odp rtf epub mobi",
  data: "json jsonl csv tsv xls xlsx ods xml yaml yml parquet sqlite db",
  text: "txt md srt vtt log",
  archives: "zip rar 7z tar gz tgz bz2 xz cbz cbr",
};

const EXT_TO_CATEGORY = new Map(
  Object.entries(EXTENSIONS).flatMap(([cat, list]) => list.split(" ").map((e) => [e, cat]))
);

const MIME_TO_EXT = {
  "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp",
  "image/avif": "avif", "image/bmp": "bmp", "image/svg+xml": "svg", "image/x-icon": "ico",
  "image/vnd.microsoft.icon": "ico", "image/tiff": "tiff", "image/heic": "heic",
  "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov", "video/x-matroska": "mkv",
  "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/aac": "aac", "audio/wav": "wav",
  "audio/x-wav": "wav", "audio/ogg": "ogg", "audio/flac": "flac",
  "application/pdf": "pdf", "application/msword": "doc", "application/epub+zip": "epub",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.ms-excel": "xls", "application/vnd.ms-powerpoint": "ppt",
  "application/json": "json", "text/csv": "csv", "text/tab-separated-values": "tsv",
  "application/xml": "xml", "text/xml": "xml", "text/plain": "txt", "text/markdown": "md",
  "application/zip": "zip", "application/x-7z-compressed": "7z", "application/gzip": "gz",
  "application/vnd.rar": "rar", "application/x-rar-compressed": "rar",
};

export function extOf(name) {
  return path.extname(String(name || "")).slice(1).toLowerCase();
}

export function categoryOfExt(ext) {
  return EXT_TO_CATEGORY.get(String(ext).toLowerCase()) || null;
}

function sniff(buf) {
  if (!buf || buf.length < 4) return null;
  const ascii = (from, to) => buf.subarray(from, to).toString("latin1");
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpg";
  if (ascii(1, 4) === "PNG") return "png";
  if (ascii(0, 4) === "GIF8") return "gif";
  if (ascii(0, 4) === "RIFF") {
    return { "WEBP": "webp", "WAVE": "wav", "AVI ": "avi" }[ascii(8, 12)] || null;
  }
  if (ascii(4, 8) === "ftyp") {
    const brand = ascii(8, 12);
    if (/^avi[fs]/.test(brand)) return "avif";
    if (/^(heic|heix|mif1)/.test(brand)) return "heic";
    if (brand === "qt  ") return "mov";
    if (brand.startsWith("M4A")) return "m4a";
    return "mp4";
  }
  if (ascii(0, 5) === "%PDF-") return "pdf";
  if (ascii(0, 3) === "ID3") return "mp3";
  if (ascii(0, 4) === "fLaC") return "flac";
  if (ascii(0, 4) === "Rar!") return "rar";
  if (buf[0] === 0x37 && buf[1] === 0x7a && buf[2] === 0xbc && buf[3] === 0xaf) return "7z";
  return null; // zip bỏ qua có chủ ý: docx/xlsx/epub/cbz cũng là zip
}

export function looksLikeHtml(contentType, head) {
  if (/^(text\/html|application\/xhtml)/i.test(contentType || "")) return true;
  return /^\s*(<!doctype html|<html)/i.test(head?.subarray(0, 200).toString("latin1") || "");
}

/** @returns {{category: string, ext: string}} */
export function classify({ name = "", contentType = "", head = null } = {}) {
  const mime = contentType.split(";")[0].trim().toLowerCase();
  const nameExt = extOf(name);
  const sniffed = sniff(head);
  if (sniffed) {
    // Giữ đuôi gốc nếu cùng loại (jpeg/jpg, m4v/mp4...)
    const category = categoryOfExt(sniffed);
    const same = categoryOfExt(nameExt) === category;
    const alias = { jpeg: "jpg", m4v: "mp4" }[nameExt] || nameExt;
    return { category, ext: same && alias === sniffed ? nameExt : sniffed };
  }
  const mimeExt = MIME_TO_EXT[mime];
  // text/plain và zip quá chung chung: đuôi file cho biết rõ hơn
  const vague = !mimeExt || mime === "text/plain" || mime === "application/zip";
  if (vague && categoryOfExt(nameExt)) return { category: categoryOfExt(nameExt), ext: nameExt };
  if (mimeExt) return { category: categoryOfExt(mimeExt), ext: mimeExt };
  const major = { image: "images", video: "videos", audio: "audio", text: "text" }[mime.split("/")[0]];
  return { category: major || "other", ext: nameExt || (major === "text" ? "txt" : "bin") };
}
