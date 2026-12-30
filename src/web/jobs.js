// Bảng tiến trình. Mỗi job giữ nguyên các phần tử của nó, mỗi giây chỉ sửa chữ và số thay đổi,
// nên nút đang bấm dở, vị trí cuộn log và chữ đang bôi đen không bị mất.
import { $, el, api, attempt, button, confirmBox, size } from "./lib.js";

const STATUS = { queued: "Đang chờ", running: "Đang chạy", waiting: "Chờ bạn", done: "Hoàn tất", failed: "Lỗi", stopped: "Đã dừng" };
const ACTIVE = ["queued", "running", "waiting"];
const FILTERS = [
  ["all", "Tất cả", () => true],
  ["active", "Đang chạy", (j) => ACTIVE.includes(j.status)],
  ["done", "Hoàn tất", (j) => j.status === "done"],
  ["problem", "Lỗi và đã dừng", (j) => j.status === "failed" || j.status === "stopped"],
];
const number = new Intl.NumberFormat("vi-VN");
const rows = new Map(); // id → dòng của bảng
let jobs = [];
let sessions = [];
let filter = "all";
let openWindow;

const isActive = (job) => ACTIVE.includes(job.status);
const setText = (node, text) => {
  if (node.textContent !== String(text)) node.textContent = text;
};

function duration(job) {
  if (!job.startedAt) return "";
  const seconds = Math.max(0, Math.round(((job.finishedAt ? Date.parse(job.finishedAt) : Date.now()) - Date.parse(job.startedAt)) / 1000));
  const two = (n) => String(n).padStart(2, "0");
  const [h, m, s] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
  return h ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
}

async function call(job, action) {
  await api(`jobs/${job.id}/${action}`, { method: "POST" });
  await refreshJobs();
}

// ── Xoá và chạy mới ─────────────────────────────────────────────────────────
/** Mô tả dữ liệu đã tải của các job, hoặc "" nếu chưa có file nào. */
async function savedData(list) {
  const sets = (await api("library")).filter((s) => list.some((j) => j.source === s.source && j.collection === s.collection));
  const files = sets.flatMap((s) => Object.values(s.counts)).reduce((a, b) => a + b, 0);
  return files ? `${number.format(files)} file (${size(sets.reduce((sum, s) => sum + s.bytes, 0))})` : "";
}

async function removeJobs(list, title) {
  const saved = await savedData(list);
  const answer = await confirmBox({
    title,
    text: saved ? "File đã tải vẫn được giữ trong Thư viện, trừ khi bạn bật ô dưới đây. Link chưa tải được file nào thì xoá luôn tiến độ."
      : "Chưa có file nào được tải. Tiến độ cũng bị xoá, lần sau dán lại link sẽ chạy mới từ đầu.",
    check: saved && `Bỏ luôn ${saved} đã tải, chuyển vào output/_da-xoa`,
    ok: "Xoá",
  });
  if (!answer) return;
  for (const job of list) await api(`jobs/${job.id}${answer.checked ? "?data=1" : ""}`, { method: "DELETE" });
  await refreshJobs();
}

async function runFresh(job) {
  const saved = await savedData([job]);
  const answer = await confirmBox({
    title: `Chạy mới ${job.collection} từ đầu?`,
    text: `Tool sẽ quên tiến độ cũ và crawl lại như chưa từng chạy.${saved ? ` ${saved} đã tải được chuyển vào output/_da-xoa.` : ""}`,
    ok: "Chạy mới",
  });
  if (answer) await call(job, "fresh");
}

// ── Dòng của bảng ───────────────────────────────────────────────────────────
function createRow(id) {
  const job = () => jobs.find((j) => j.id === id);
  const row = {
    link: el("a"),
    source: el("small"),
    status: el("span"),
    stages: el("ol", { className: "stages" }),
    text: el("span"),
    error: el("span", { className: "bad" }),
    bar: el("progress"),
    numbers: ["Đã thấy", "Mới tải", "Có sẵn", "Lỗi", "Thời gian"].map((label) => {
      const td = el("td", { className: "num" });
      td.dataset.label = label;
      return td;
    }),
    go: button("Tiếp tục", () => call(job(), "continue"), { className: "main" }),
    stop: button("Dừng", () => call(job(), "stop")),
    resume: button("", () => call(job(), "resume")),
    fresh: button("Chạy mới", () => runFresh(job()), { title: "Quên tiến độ cũ và crawl lại từ đầu" }),
    remove: button("Xoá", () => removeJobs([job()], `Xoá ${job().collection} khỏi danh sách?`)),
    more: button("Xem log", async () => {
      row.detail.hidden = !row.detail.hidden;
      row.more.textContent = row.detail.hidden ? "Xem log" : "Ẩn log";
      row.more.setAttribute("aria-expanded", String(!row.detail.hidden));
      await refreshLog(id, row);
    }),
    url: el("a", { target: "_blank", rel: "noreferrer noopener" }),
    log: el("pre", { tabIndex: 0 }),
  };
  row.more.setAttribute("aria-expanded", "false");
  row.log.setAttribute("aria-label", "Log");
  row.detail = el("tr", { className: "detail", hidden: true }, el("td", { colSpan: 10 }, el("p", {}, row.url), row.log));
  row.body = el(
    "tbody",
    {},
    el(
      "tr",
      {},
      el("td", { className: "name" }, row.link, row.source),
      el("td", {}, row.status),
      el("td", {}, row.stages),
      el("td", { className: "grow" }, row.text, row.error, row.bar),
      ...row.numbers,
      el("td", {}, el("div", { className: "actions" }, row.go, row.stop, row.resume, row.fresh, row.remove, row.more))
    ),
    row.detail
  );
  return row;
}

function progressText(job, value, max) {
  if (job.waitingFor) return job.waitingFor;
  if (job.stopping) return "Đang dừng…";
  if (job.status === "queued") return "Chờ đến lượt";
  if (job.status === "done") return job.stats.failed ? "Xong, còn file lỗi. Bấm Chạy lại để thử lại." : "Xong";
  if (job.status === "stopped") return "Bấm Chạy tiếp để làm nốt phần còn lại.";
  if (job.status !== "running") return "";
  const step = job.step || "Đang chuẩn bị";
  return max ? `${step}: ${number.format(value)}/${number.format(max)} (${Math.floor((value / max) * 100)}%)` : step;
}

const STAGE = { pending: "Chưa tới", current: "Đang làm", done: "Đã xong", failed: "Lỗi", stopped: "Đã dừng" };

/** Bản server cũ đang chạy dở chưa gửi stages: suy ra từ chữ "Bước 2/3". */
function stagesOf(job) {
  if (job.stages) return job.stages;
  const now = Number(/^Bước (\d)\/3/.exec(job.step)?.[1]);
  if (!now) return [];
  return ["Quét danh sách", "Lấy ảnh gốc", "Tải về"].map((name, i) => ({ name, state: i + 1 < now ? "done" : i + 1 === now ? "current" : "pending" }));
}

function updateStages(list, stages) {
  const key = JSON.stringify(stages);
  if (list.dataset.key === key) return;
  list.dataset.key = key;
  list.replaceChildren(
    ...stages.map(({ name, state }) => el("li", { className: state, title: STAGE[state] }, name, el("span", { className: "sr", textContent: `: ${STAGE[state]}` })))
  );
}

function updateRow(row, job) {
  const active = isActive(job);
  const s = job.stats;
  const live = job.live || {};
  const max = job.status === "running" ? live.max : 0;
  const value = Math.min(max || 0, live.value ?? s.done + s.skipped + s.failed);

  setText(row.link, job.collection);
  row.link.href = `#library/${encodeURIComponent(job.source)}/${encodeURIComponent(job.collection)}`;
  row.link.title = "Xem các file đã tải";
  setText(row.source, job.label);
  setText(row.status, STATUS[job.status]);
  row.status.className = `status ${job.status}`;
  updateStages(row.stages, stagesOf(job));
  setText(row.text, progressText(job, value, max));
  setText(row.error, job.error || "");

  row.bar.hidden = !["running", "waiting", "done"].includes(job.status);
  row.bar.className = job.status;
  row.bar.ariaLabel = `Tiến độ ${job.collection}`;
  if (job.status === "done") {
    row.bar.max = row.bar.value = 1;
  } else if (max) {
    row.bar.max = max;
    row.bar.value = value;
  } else row.bar.removeAttribute("value"); // chưa biết tổng số

  const values = [Math.max(live.seen || 0, s.found), s.done, s.skipped, s.failed].map((n) => number.format(n));
  [...values, duration(job)].forEach((text, i) => setText(row.numbers[i], text));
  row.numbers[3].classList.toggle("bad", s.failed > 0);

  row.go.hidden = job.status !== "waiting";
  row.stop.hidden = !active;
  row.stop.disabled = Boolean(job.stopping);
  setText(row.resume, job.status === "done" ? "Chạy lại" : "Chạy tiếp");
  for (const b of [row.resume, row.fresh, row.remove]) b.hidden = active;
  setText(row.url, job.url);
  row.url.href = job.url;
}

async function refreshLog(id, row) {
  if (row.detail.hidden) return;
  const text = (await api(`jobs/${id}/log`)).join("\n") || "Chưa có log.";
  if (text === row.log.textContent) return;
  const atEnd = !row.log.textContent || row.log.scrollTop + row.log.clientHeight >= row.log.scrollHeight - 20;
  row.log.textContent = text;
  if (atEnd) row.log.scrollTop = row.log.scrollHeight;
}

// ── Cả bảng ─────────────────────────────────────────────────────────────────
function render() {
  for (const [id, row] of rows) {
    if (jobs.some((j) => j.id === id)) continue;
    row.body.remove();
    rows.delete(id);
  }
  const visible = FILTERS.find(([id]) => id === filter)[2];
  let previous = $("jobs").tHead;
  for (const job of jobs) {
    if (!rows.has(job.id)) rows.set(job.id, createRow(job.id));
    const row = rows.get(job.id);
    updateRow(row, job);
    row.body.hidden = !visible(job);
    if (previous.nextElementSibling !== row.body) previous.after(row.body);
    previous = row.body;
  }

  for (const [i, [id, label, test]] of FILTERS.entries()) {
    const tab = $("job-filters").children[i];
    setText(tab.firstChild, number.format(jobs.filter(test).length));
    setText(tab.lastChild, label);
    tab.setAttribute("aria-pressed", String(id === filter));
  }
  const active = jobs.filter(isActive).length;
  const shown = jobs.filter(visible).length;
  setText($("nav-jobs"), active ? `Tiến trình (${active})` : "Tiến trình");
  setText($("jobs-empty"), shown ? "" : jobs.length ? "Không có tiến trình nào ở mục này." : "Chưa có tiến trình nào. Vào Tạo mới để dán link và bắt đầu.");
  $("jobs-table").hidden = !shown;
  $("job-filters").hidden = !jobs.length;
  $("stop-all").hidden = !active;
  $("clear-old").hidden = jobs.length === active;
  renderWindowsNeeded();
}

/** Job lỗi hoặc đã dừng cần cửa sổ trình duyệt thì cho mở ngay tại đây. */
function renderWindowsNeeded() {
  const needed = sessions.filter(
    (s) => s.required && !(s.open && s.loggedIn !== false) && jobs.some((j) => j.source === s.id && ["failed", "stopped"].includes(j.status))
  );
  const key = JSON.stringify(needed.map((s) => [s.id, s.open]));
  const box = $("windows-needed");
  if (box.dataset.key === key) return;
  box.dataset.key = key;
  box.replaceChildren(
    ...needed.map((s) => {
      const label = jobs.find((j) => j.source === s.id).label;
      return el(
        "div",
        { className: "wait" },
        el("span", { textContent: s.open ? `${label} chưa đăng nhập. Đăng nhập trong cửa sổ trình duyệt để chạy tiếp.` : `Muốn chạy tiếp link ${label}, hãy mở cửa sổ trình duyệt trước.` }),
        button(s.open ? "Đưa cửa sổ lên trước" : "Mở cửa sổ", () => openWindow(s.id))
      );
    })
  );
}

export async function refreshJobs(latestSessions = sessions) {
  sessions = latestSessions;
  // Lượt mới nhất ở trên, trong mỗi lượt theo thứ tự đã dán
  jobs = (await api("jobs")).reverse().sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  render();
  if (!$("view-jobs").hidden) await Promise.all([...rows].map(([id, row]) => refreshLog(id, row)));
}

export function setupJobs(options) {
  openWindow = options.openWindow;
  $("job-filters").append(
    ...FILTERS.map(([id]) => {
      const tab = button("", () => {
        filter = id;
        render();
      });
      tab.className = id;
      tab.append(el("b"), el("span"));
      return tab;
    })
  );
  $("stop-all").onclick = () =>
    attempt(async () => {
      for (const job of jobs.filter(isActive)) await api(`jobs/${job.id}/stop`, { method: "POST" });
      await refreshJobs();
    });
  $("clear-old").onclick = () =>
    attempt(() => {
      const old = jobs.filter((j) => !isActive(j));
      return removeJobs(old, `Xoá ${old.length} tiến trình đã kết thúc?`);
    });
}
