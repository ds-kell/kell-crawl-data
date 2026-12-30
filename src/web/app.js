import { $, el, api, attempt, button, say, size } from "./lib.js";
import { refreshJobs, setupJobs } from "./jobs.js";

const { categories, sources } = await api("sources");
const labelOf = (id) => sources.find((s) => s.id === id)?.label || id;
const fileUrl = (source, collection, file) =>
  "/files/" + [source, collection, ...file.split("/")].map(encodeURIComponent).join("/");
const sayForm = (text) => ($("form-message").textContent = text);
// ── Form ────────────────────────────────────────────────────────────────────
const readUrls = () => $("urls").value.split(/\s+/).filter(Boolean);
let detectTimer;
let detectRun = 0;
let shownSource = sources[0].id;
let found = []; // kết quả nhận diện các link đang dán
let counts = {}; // nguồn → số link đã dán

// Ô tuỳ chọn chỉ phụ thuộc vào nguồn đang xem, không phụ thuộc ô link còn chữ hay không.
function renderOptions() {
  const { options } = sources.find((s) => s.id === shownSource);
  for (const tab of $("source-tabs").children) {
    const { id } = tab.dataset;
    tab.setAttribute("aria-pressed", String(id === shownSource));
    tab.textContent = counts[id] ? `${labelOf(id)} (${counts[id]} link)` : labelOf(id);
  }
  for (const field of document.querySelectorAll("[data-opt]")) {
    field.hidden = !options.includes(field.dataset.opt);
    // Ô ẩn có giá trị sai sẽ làm trình duyệt chặn nút gửi mà không báo gì
    field.querySelector("input").disabled = field.hidden;
  }
  renderSession();
}

// ── Cửa sổ trình duyệt ──────────────────────────────────────────────────────
let sessions = await api("sessions");
let opening = false;

function renderSession() {
  const s = sessions.find((x) => x.id === shownSource);
  const ready = s.open && s.loggedIn !== false;
  $("session-state").textContent = !s.open
    ? "Chưa mở cửa sổ"
    : { true: "Đã đăng nhập, sẵn sàng crawl", false: "Đang mở, chưa đăng nhập" }[s.loggedIn] || "Đang mở";
  $("session-state").className = `status ${ready ? "done" : s.open ? "waiting" : "off"}`;
  $("session-note").textContent = s.open && s.users
    ? `Đang crawl ${s.users} link trong trình duyệt này. Đừng đóng cửa sổ.`
    : !s.open
    ? s.required
      ? "Bắt buộc. Phiên đăng nhập cũ được giữ lại, thường không phải đăng nhập lần nữa."
      : "Không bắt buộc, không mở thì tool chạy ngầm. Mở khi trang cần đăng nhập hoặc bạn muốn nhìn tool chạy."
    : s.loggedIn === false
      ? "Đăng nhập trong cửa sổ vừa mở. Trạng thái ở đây sẽ tự đổi khi xong."
      : s.loggedIn
        ? "Tool chưa chạy gì. Bấm Bắt đầu crawl khi bạn muốn."
        : "Tool chưa chạy gì. Đăng nhập nếu cần, rồi bấm Bắt đầu crawl.";
  $("session-open").textContent = opening ? "Đang mở…" : s.open ? "Đưa cửa sổ lên trước" : "Mở cửa sổ";
  $("session-open").disabled = opening;
  $("session-close").hidden = !s.open;
  $("session-close").disabled = s.users > 0;
}
async function refreshSessions() {
  sessions = await api("sessions");
  renderSession();
  return sessions;
}
async function openWindow(source, url) {
  await api(`sessions/${source}/open`, { method: "POST", body: { url } });
  await refreshSessions();
}
setupJobs({ openWindow });
$("session-open").onclick = () =>
  attempt(async () => {
    const url = found.find((f) => f.source === shownSource)?.url;
    opening = true;
    renderSession();
    try {
      await openWindow(shownSource, url);
      sayForm("");
    } finally {
      opening = false;
      await refreshSessions();
    }
  }, sayForm);
$("session-close").onclick = () =>
  attempt(async () => {
    await api(`sessions/${shownSource}/close`, { method: "POST" });
    await refreshSessions();
  }, sayForm);

// ── Song song hay lần lượt ──────────────────────────────────────────────────
const modes = document.querySelectorAll("[name=mode]");
function renderQueue(parallel) {
  for (const m of modes) m.checked = (m.value === "parallel") === parallel > 1;
  if (parallel > 1) $("parallel").value = parallel;
  $("parallel-field").hidden = parallel < 2;
}
const saveQueue = () =>
  attempt(async () => {
    const wanted = $("queue").querySelector(":checked").value === "serial" ? 1 : Math.max(2, Number($("parallel").value) || 3);
    renderQueue((await api("settings", { method: "POST", body: { parallel: wanted } })).parallel);
  });
$("queue").addEventListener("change", saveQueue);
renderQueue((await api("settings")).parallel);

const savedMode = localStorage.getItem("windowMode");
for (const input of $("windows").querySelectorAll("input")) {
  if (input.value === savedMode) input.checked = true;
  input.onchange = () => localStorage.setItem("windowMode", input.value);
}

$("source-tabs").append(
  ...sources.map(({ id }) => {
    const tab = el("button", {
      type: "button",
      onclick: () => {
        shownSource = id;
        renderOptions();
      },
    });
    tab.dataset.id = id;
    return tab;
  })
);
renderOptions();

async function detect() {
  const run = ++detectRun;
  const urls = readUrls();
  const result = urls.length ? await api("detect", { method: "POST", body: { urls } }) : [];
  if (run !== detectRun) return;
  found = result;
  $("detected").replaceChildren(
    ...found.map((f) =>
      el("li", { className: f.error ? "bad" : "" }, f.error || el("b", { textContent: f.label }), !f.error && ` ${f.collection}${f.hasData ? " (đã có dữ liệu, sẽ chạy tiếp)" : ""}`)
    )
  );
  $("fresh-field").hidden = !found.some((f) => f.hasData);
  counts = {};
  for (const f of found) if (f.source) counts[f.source] = (counts[f.source] || 0) + 1;
  const valid = found.filter((f) => !f.error).length;
  const [first] = Object.keys(counts);
  if (first && !counts[shownSource]) shownSource = first;
  renderOptions();
  $("submit").textContent = valid > 1 ? `Bắt đầu crawl ${valid} link` : "Bắt đầu crawl";
}
$("urls").addEventListener("input", () => {
  sayForm("");
  clearTimeout(detectTimer);
  detectTimer = setTimeout(() => attempt(detect, sayForm), 250);
});

$("form").addEventListener("submit", (event) => {
  event.preventDefault();
  attempt(async () => {
    const urls = readUrls();
    if (!urls.length) {
      $("urls").focus();
      return sayForm("Hãy dán ít nhất một link.");
    }
    const options = {};
    for (const input of $("options").querySelectorAll("input")) {
      options[input.id] = input.type === "checkbox" ? input.checked : input.value;
    }
    options.fresh = !$("fresh-field").hidden && $("fresh").checked;
    options.windowMode = $("windows").querySelector(":checked").value;
    sayForm("");
    $("submit").disabled = true;
    try {
      const results = await api("jobs", { method: "POST", body: { urls, options } });
      const errors = results.filter((r) => r.error);
      const added = results.length - errors.length;
      sayForm(errors.map((r) => `${r.url}: ${r.error}`).join("\n"));
      $("urls").value = errors.map((r) => r.url).join("\n");
      clearTimeout(detectTimer);
      $("fresh").checked = false;
      await detect();
      if (errors.length) {
        if (added) say(`Đã bắt đầu ${added} link. Còn ${errors.length} link chưa chạy được, xem lý do ở cuối trang.`);
      } else location.hash = "jobs";
    } finally {
      $("submit").disabled = false;
    }
  }, sayForm);
});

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
  const name = view === "library" ? (collection ? "collection" : "library") : view === "jobs" ? "jobs" : "new";
  for (const id of ["new", "jobs", "library", "collection"]) $(`view-${id}`).hidden = id !== name;
  const tab = name === "collection" ? "library" : name;
  for (const id of ["new", "jobs", "library"]) $(`nav-${id}`).toggleAttribute("aria-current", id === tab);
  if (name === "library") await showLibrary();
  else if (name === "collection") await showCollection(source, collection);
  else await refresh();
}
const refresh = async () => refreshJobs(await refreshSessions());
window.addEventListener("hashchange", () => attempt(route));
await attempt(route);

let offline = false;
(async function poll() {
  try {
    if (!document.hidden) await refresh();
    if (offline) say("");
    offline = false;
  } catch {
    offline = true;
    say("Mất kết nối với Kell. Kiểm tra cửa sổ terminal đang chạy tool.", 0);
  }
  setTimeout(poll, 1000);
})();
