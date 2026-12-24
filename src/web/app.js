const $ = (id) => document.getElementById(id);
// Tạo phần tử bằng textContent: dữ liệu crawl về không bao giờ được hiểu là HTML.
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c != null && c !== false));
  return node;
};

async function api(path, { method = "GET", body } = {}) {
  const res = await fetch(`/api/${path}`, {
    method,
    headers: method === "POST" ? { "Content-Type": "application/json" } : {},
    body: method === "POST" ? JSON.stringify(body || {}) : undefined,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

const { categories, sources } = await api("sources");
const labelOf = (id) => sources.find((s) => s.id === id)?.label || id;
const fileUrl = (source, collection, file) =>
  "/files/" + [source, collection, ...file.split("/")].map(encodeURIComponent).join("/");
const size = (n) => {
  for (const unit of ["B", "KB", "MB"]) {
    if (n < 1024) return `${Math.round(n)} ${unit}`;
    n /= 1024;
  }
  return `${n.toFixed(1)} GB`;
};
const say = (text) => ($("message").textContent = text);
const attempt = async (fn) => {
  try {
    await fn();
  } catch (e) {
    say(e.message);
  }
};

// ── Form ────────────────────────────────────────────────────────────────────
const readUrls = () => $("urls").value.split(/\s+/).filter(Boolean);
let detectTimer;
let detectRun = 0;

async function detect() {
  const run = ++detectRun;
  const urls = readUrls();
  const found = urls.length ? await api("detect", { method: "POST", body: { urls } }) : [];
  if (run !== detectRun) return;
  $("detected").replaceChildren(
    ...found.map((f) => el("li", { textContent: f.error || `${f.label}: lưu vào ${f.source}/${f.collection}` }))
  );
  const used = new Set(found.flatMap((f) => sources.find((s) => s.id === f.source)?.options || []));
  for (const field of document.querySelectorAll("[data-opt]")) {
    field.hidden = used.size > 0 && !used.has(field.dataset.opt);
  }
}
$("urls").addEventListener("input", () => {
  clearTimeout(detectTimer);
  detectTimer = setTimeout(() => attempt(detect), 250);
});

$("form").addEventListener("submit", (event) => {
  event.preventDefault();
  attempt(async () => {
    const urls = readUrls();
    if (!urls.length) return say("Hãy dán ít nhất một link.");
    const options = {};
    for (const input of $("options").querySelectorAll("input")) {
      options[input.id] = input.type === "checkbox" ? input.checked : input.value;
    }
    $("submit").disabled = true;
    try {
      const results = await api("jobs", { method: "POST", body: { urls, options } });
      const errors = results.filter((r) => r.error);
      say(errors.map((r) => `${r.url}: ${r.error}`).join("\n"));
      $("urls").value = errors.map((r) => r.url).join("\n");
      await detect();
      location.hash = "jobs";
      await refreshJobs();
    } finally {
      $("submit").disabled = false;
    }
  });
});

// ── Công việc ───────────────────────────────────────────────────────────────
const STATUS = { queued: "Đang chờ", running: "Đang chạy", waiting: "Chờ bạn", done: "Hoàn tất", failed: "Lỗi", stopped: "Đã dừng" };
const openLogs = new Set();
let lastJobs = "";

const button = (textContent, onclick) => el("button", { type: "button", textContent, onclick: () => attempt(onclick) });
const act = (id, action) => async () => {
  await api(`jobs/${id}/${action}`, { method: "POST" });
  await refreshJobs();
};

function jobNode(job) {
  const active = ["queued", "running", "waiting"].includes(job.status);
  const s = job.stats;
  const log = el("pre", { id: `log-${job.id}`, hidden: !openLogs.has(job.id) });
  return el(
    "article",
    { className: "job" },
    el("h2", { textContent: `${job.label}: ${job.collection}` }),
    el("p", { className: "muted", textContent: job.url }),
    el("p", {}, el("b", { textContent: STATUS[job.status] }), job.step ? ` · ${job.step}` : ""),
    el("p", { textContent: `Mới tải ${s.done} · Đã có sẵn ${s.skipped} · Lỗi ${s.failed}` }),
    job.error && el("p", { className: "bad", textContent: job.error }),
    job.waitingFor &&
      el("div", { className: "wait" }, el("span", { textContent: job.waitingFor }), button("Tiếp tục", act(job.id, "continue"))),
    el(
      "div",
      { className: "actions" },
      active ? button("Dừng", act(job.id, "stop")) : button("Chạy lại", act(job.id, "resume")),
      button("Xem kết quả", () => (location.hash = `library/${encodeURIComponent(job.source)}/${encodeURIComponent(job.collection)}`)),
      button(openLogs.has(job.id) ? "Ẩn log" : "Xem log", async () => {
        openLogs.has(job.id) ? openLogs.delete(job.id) : openLogs.add(job.id);
        lastJobs = "";
        await refreshJobs();
      }),
      !active &&
        button("Bỏ khỏi danh sách", async () => {
          await api(`jobs/${job.id}`, { method: "DELETE" });
          await refreshJobs();
        })
    ),
    log
  );
}

async function refreshJobs() {
  const jobs = await api("jobs");
  const snapshot = JSON.stringify(jobs);
  if (snapshot !== lastJobs) {
    lastJobs = snapshot;
    // Vẽ lại làm mất focus và vị trí cuộn log, nên khôi phục sau khi vẽ
    const focused = document.activeElement?.closest?.("#jobs") ? [...$("jobs").querySelectorAll("button")].indexOf(document.activeElement) : -1;
    const logs = new Map([...$("jobs").querySelectorAll("pre")].map((p) => [p.id, [p.textContent, p.scrollTop]]));
    $("jobs").replaceChildren(
      ...(jobs.length ? jobs.map(jobNode) : [el("p", { className: "muted", textContent: "Chưa có công việc nào. Dán link ở trên để bắt đầu." })])
    );
    for (const [id, [text, top]] of logs) {
      const pre = $(id);
      if (pre) {
        pre.textContent = text;
        pre.scrollTop = top;
      }
    }
    if (focused >= 0) $("jobs").querySelectorAll("button")[focused]?.focus();
  }
  for (const id of openLogs) {
    const pre = $(`log-${id}`);
    if (!pre) continue;
    const text = (await api(`jobs/${id}/log`)).join("\n") || "Log của lần chạy trước nằm trong file crawl.log.";
    if (text === pre.textContent) continue;
    const atEnd = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 20;
    pre.textContent = text;
    if (atEnd) pre.scrollTop = pre.scrollHeight;
  }
}

// ── Thư viện ────────────────────────────────────────────────────────────────
const countText = (counts) =>
  Object.entries(categories).filter(([id]) => counts[id]).map(([id, label]) => `${counts[id]} ${label.toLowerCase()}`).join(", ");

async function showLibrary() {
  const sets = await api("library");
  const grid = el("div", { className: "grid" });
  for (const s of sets) {
    grid.append(
      el(
        "a",
        { className: "set", href: `#library/${encodeURIComponent(s.source)}/${encodeURIComponent(s.collection)}` },
        s.cover ? el("img", { src: fileUrl(s.source, s.collection, s.cover), alt: "", loading: "lazy" }) : el("div", { className: "none" }),
        el("b", { textContent: s.collection }),
        el("span", { className: "muted", textContent: `${labelOf(s.source)} · ${size(s.bytes)}` }),
        el("span", { className: "muted", textContent: countText(s.counts) || "Chưa có file" })
      )
    );
  }
  $("library").replaceChildren(sets.length ? grid : el("p", { className: "muted", textContent: "Chưa có dữ liệu nào được tải." }));
}

let current = null; // { source, collection, category, items, total }

async function showCollection(source, collection) {
  const set = (await api("library")).find((s) => s.source === source && s.collection === collection);
  $("col-title").textContent = `${labelOf(source)}: ${collection}`;
  $("col-tabs").replaceChildren();
  $("col-items").replaceChildren();
  $("col-more").hidden = true;
  const tabs = Object.entries(categories).filter(([id]) => set?.counts[id]).map(([id, label]) => [id, `${label} (${set.counts[id]})`]);
  if (set?.failed) tabs.push(["failed", `Lỗi (${set.failed})`]);
  current = { source, collection, items: [] };
  if (!tabs.length) return $("col-items").append(el("p", { className: "muted", textContent: "Chưa có file nào." }));
  const choose = async (id) => {
    current = { source, collection, category: id, items: [], total: 0 };
    for (const b of $("col-tabs").children) b.setAttribute("aria-pressed", String(b.dataset.id === id));
    $("col-items").replaceChildren(el("div", { className: id === "images" ? "shots" : "" }));
    await loadMore();
  };
  for (const [id, label] of tabs) {
    const b = button(label, () => choose(id));
    b.dataset.id = id;
    $("col-tabs").append(b);
  }
  await choose(tabs[0][0]);
}

async function loadMore() {
  const view = current;
  const path = [view.source, view.collection].map(encodeURIComponent).join("/");
  const { items, total } = await api(`library/${path}?category=${view.category}&offset=${view.items.length}`);
  if (view !== current) return;
  const box = $("col-items").firstElementChild;
  for (const item of items) {
    const index = view.items.push(item) - 1;
    box.append(itemNode(view, item, index));
  }
  $("col-more").hidden = !items.length || view.items.length >= total;
}

function itemNode(view, item, index) {
  if (view.category === "failed") {
    return el("div", { className: "row" }, el("span", { textContent: item.url || item.pageUrl || item.name }), el("span", { className: "bad", textContent: item.error }));
  }
  const src = fileUrl(view.source, view.collection, item.file);
  if (view.category === "images") {
    const b = button("", () => showImage(index));
    b.append(el("img", { src, alt: item.title || item.file, loading: "lazy" }));
    return b;
  }
  const media = { videos: "video", audio: "audio" }[view.category];
  return el(
    "div",
    { className: "row" },
    el("a", { href: src, target: "_blank", textContent: item.title || item.file.split("/").pop() }),
    el("span", { className: "muted", textContent: `${item.file} · ${size(item.bytes)}` }),
    media && el(media, { src, controls: true, preload: "none" })
  );
}

let shown = 0;
async function showImage(index) {
  if (index >= current.items.length - 1 && !$("col-more").hidden) await loadMore();
  const item = current.items[index];
  if (!item) return;
  shown = index;
  $("viewer-img").src = fileUrl(current.source, current.collection, item.file);
  $("viewer-img").alt = item.title || item.file;
  $("viewer-link").hidden = !/^https?:/.test(item.pageUrl || "");
  $("viewer-link").href = item.pageUrl || "";
  $("prev").disabled = index === 0;
  $("next").disabled = index === current.items.length - 1;
  if (!$("viewer").open) $("viewer").showModal();
}
$("prev").onclick = () => attempt(() => showImage(shown - 1));
$("next").onclick = () => attempt(() => showImage(shown + 1));
$("close").onclick = () => $("viewer").close();
$("viewer").addEventListener("keydown", (e) => {
  if (e.key === "ArrowLeft") $("prev").click();
  if (e.key === "ArrowRight") $("next").click();
});
$("col-more").onclick = () => attempt(loadMore);
$("col-open").onclick = () =>
  attempt(() => api("open", { method: "POST", body: { source: current.source, collection: current.collection } }));

// ── Điều hướng ──────────────────────────────────────────────────────────────
async function route() {
  const [view, source, collection] = location.hash.slice(1).split("/").map(decodeURIComponent);
  const name = view === "library" ? (collection ? "collection" : "library") : "jobs";
  for (const id of ["jobs", "library", "collection"]) $(`view-${id}`).hidden = id !== name;
  for (const id of ["jobs", "library"]) $(`nav-${id}`).toggleAttribute("aria-current", id === (name === "jobs" ? "jobs" : "library"));
  if (name === "library") await showLibrary();
  else if (name === "collection") await showCollection(source, collection);
  else await refreshJobs();
}
window.addEventListener("hashchange", () => attempt(route));
await attempt(route);

let offline = false;
(async function poll() {
  try {
    if (!$("view-jobs").hidden && !document.hidden) await refreshJobs();
    if (offline) say("");
    offline = false;
  } catch {
    offline = true;
    say("Mất kết nối với Kell. Kiểm tra cửa sổ terminal đang chạy tool.");
  }
  setTimeout(poll, 1000);
})();
