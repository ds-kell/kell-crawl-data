// Một collection = output/<source>/<collection>/, gồm items.json và các thư mục theo loại.
import fs from "node:fs";
import path from "node:path";

export function readJson(file, fallback) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return fallback;
    throw e;
  }
  return JSON.parse(text);
}

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), "utf8");
  fs.renameSync(tmp, file);
}

export class Store {
  constructor(outputDir, source, collection) {
    this.dir = path.join(outputDir, source, collection);
    this.file = path.join(this.dir, "items.json");
    // File hỏng sẽ ném lỗi thay vì bị ghi đè bằng danh sách rỗng.
    const saved = readJson(this.file, {});
    this.meta = { ...saved.meta, source, collection };
    this.items = new Map((saved.items || []).map((i) => [i.key, i]));
    this.names = new Set(
      [...this.items.values()].filter((i) => i.file).map((i) => i.file.toLowerCase())
    );
    this.timer = null;
  }

  isDone(item) {
    const old = this.items.get(item.key);
    return Boolean(
      old?.status === "done" &&
        old.version === item.version &&
        fs.existsSync(path.join(this.dir, old.file))
    );
  }

  /** Giữ chỗ tên file chưa ai dùng; trả về đường dẫn tương đối "images/abc.jpg". */
  reserve(category, base, ext, key) {
    const old = this.items.get(key)?.file;
    for (let n = 1; ; n++) {
      const rel = `${category}/${base}${n > 1 ? `-${n}` : ""}.${ext}`;
      const id = rel.toLowerCase();
      if (rel === old) return rel;
      if (this.names.has(id) || fs.existsSync(path.join(this.dir, rel))) continue;
      this.names.add(id);
      return rel;
    }
  }

  put(item) {
    const old = this.items.get(item.key);
    this.items.set(item.key, { ...old, ...item });
    this.timer ??= setTimeout(() => this.save(), 1000);
  }

  save() {
    clearTimeout(this.timer);
    this.timer = null;
    this.meta.updatedAt = new Date().toISOString();
    writeJson(this.file, { meta: this.meta, items: [...this.items.values()] });
  }
}

export function summarize(items) {
  const counts = {};
  let bytes = 0;
  let failed = 0;
  for (const i of items) {
    if (i.status === "done") {
      counts[i.category] = (counts[i.category] || 0) + 1;
      bytes += i.bytes || 0;
    } else if (i.status === "failed") failed++;
  }
  return { counts, bytes, failed };
}
