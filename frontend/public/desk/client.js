export const $ = (id) => document.getElementById(id);
export function notify(message, error = false) {
  const status = $("status");
  if (!status) return;
  status.textContent = message;
  status.classList.toggle("error", error);
}
export async function api(path, data) {
  const response = await fetch(
    path,
    data === undefined
      ? {}
      : {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(data),
        },
  );
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(
      typeof body.detail === "string"
        ? body.detail
        : `请求失败（${response.status}）`,
    );
  }
  return response.json();
}
export function action(element, event, fn) {
  let busy = false;
  element.addEventListener(event, async (e) => {
    e.preventDefault();
    if (busy) return;
    busy = true;
    element.setAttribute("aria-busy", "true");
    try {
      await fn();
    } catch (err) {
      notify(err.message, true);
    } finally {
      busy = false;
      element.removeAttribute("aria-busy");
    }
  });
}
export function list(items, render, empty) {
  const nodes = items.map((item) => {
    const article = document.createElement("article");
    render(article, item);
    return article;
  });
  $("items").replaceChildren(...(nodes.length ? nodes : [empty]));
}

/**
 * 为动态渲染的容器绑定动作委托：点击 `selector` 命中的按钮时执行 handler。
 * 按钮在异步期间自动禁用，避免同一次申请/保存重放。
 */
export function onAction(container, selector, handler) {
  if (!container) return;
  container.addEventListener("click", async (event) => {
    const button = event.target.closest?.(selector);
    if (!button || !container.contains(button) || button.disabled) return;
    event.preventDefault();
    button.disabled = true;
    try {
      await handler(button, event);
    } catch (err) {
      notify(err?.message || "操作失败", true);
    } finally {
      button.disabled = false;
    }
  });
}

/** 触发浏览器下载（导出仍为旧版 field-notebook.json）。 */
export function downloadJson(filename, data) {
  const blob = new Blob([JSON.stringify(data, null, 2)], {
    type: "application/json",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export function coordinates(point) {
  return point
    ? `${point.lat.toFixed(5)}, ${point.lon.toFixed(5)}（±${Math.round(point.accuracy)} 米）`
    : "尚未定位";
}
