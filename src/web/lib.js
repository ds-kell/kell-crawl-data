// Tiện ích dùng chung của giao diện.
export const $ = (id) => document.getElementById(id);
// Tạo phần tử bằng textContent: dữ liệu crawl về không bao giờ được hiểu là HTML.
export const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c != null && c !== false));
  return node;
};

export async function api(path, { method = "GET", body } = {}) {
  const res = await fetch(`/api/${path}`, {
    method,
    headers: method === "POST" ? { "Content-Type": "application/json" } : {},
    body: method === "POST" ? JSON.stringify(body || {}) : undefined,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

export const size = (n) => {
  for (const unit of ["B", "KB", "MB"]) {
    if (n < 1024) return `${Math.round(n)} ${unit}`;
    n /= 1024;
  }
  return `${n.toFixed(1)} GB`;
};
let sayTimer;
export const say = (text, ms = 8000) => {
  clearTimeout(sayTimer);
  $("message").textContent = text;
  if (text && ms) sayTimer = setTimeout(() => say(""), ms);
};
export const attempt = async (fn, report = say) => {
  try {
    await fn();
  } catch (e) {
    report(e.message);
  }
};

export const button = (textContent, onclick, props = {}) =>
  el("button", { type: "button", textContent, onclick: () => attempt(onclick), ...props });

/** Hộp thoại xác nhận. Trả về null nếu huỷ, hoặc { checked } nếu đồng ý. */
export function confirmBox({ title, text, check, ok }) {
  const box = $("ask");
  $("ask-title").textContent = title;
  $("ask-text").textContent = text || "";
  $("ask-check-label").hidden = !check;
  $("ask-check-text").textContent = check || "";
  $("ask-check").checked = false;
  $("ask-ok").textContent = ok;
  box.returnValue = "";
  box.showModal();
  return new Promise((resolve) => {
    box.onclose = () => resolve(box.returnValue === "ok" ? { checked: $("ask-check").checked } : null);
  });
}
