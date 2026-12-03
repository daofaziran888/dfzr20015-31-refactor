// 手机工作台 desk 模块测试共用工具：内存 localStorage + fake-indexeddb。
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import fakeIndexedDB from "fake-indexeddb";

export { fakeIndexedDB };

function resolveDeskHtmlPath() {
  const candidates = [
    path.resolve(process.cwd(), "public/desk/index.html"),
    path.resolve(process.cwd(), "frontend/public/desk/index.html"),
  ];
  return candidates.find((p) => existsSync(p));
}

const deskHtmlPath = resolveDeskHtmlPath();

/** 把真实 desk/index.html 的 body 标记装进 happy-dom（不执行其中 script）。 */
export function loadDeskDom() {
  const html = readFileSync(deskHtmlPath, "utf8");
  const body = html.match(/<body[^>]*>([\s\S]*?)<\/body>/)[1];
  const markup = body.replace(/<script[\s\S]*?<\/script>/g, "");
  document.body.innerHTML = markup;
  return document;
}

/** 让 desk 模块默认的 IndexedDB 指向 fake-indexeddb。 */
export function useFakeIndexedDB() {
  globalThis.indexedDB = fakeIndexedDB;
  return fakeIndexedDB;
}

export function stubDownloads() {
  URL.createObjectURL = () => "blob:mock-desk-export";
  URL.revokeObjectURL = () => {};
}

/** 派发表单 submit（与点击提交按钮等价，避免 happy-dom 尝试导航）。 */
export function submitDeskForm() {
  document
    .getElementById("form")
    .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
}

export function setInput(id, value) {
  const el = document.getElementById(id);
  el.value = value;
  return el;
}

export class MemoryStorage {
  constructor() {
    this.map = new Map();
  }
  get length() {
    return this.map.size;
  }
  key(index) {
    return [...this.map.keys()][index] ?? null;
  }
  getItem(key) {
    return this.map.has(key) ? this.map.get(key) : null;
  }
  setItem(key, value) {
    this.map.set(key, String(value));
  }
  removeItem(key) {
    this.map.delete(key);
  }
  clear() {
    this.map.clear();
  }
}

/**
 * 构造一套共享存储的工作台部件；`restart()` 用同一批存储新建实例，
 * 等价于关闭页面后重新打开（localStorage 与 IndexedDB 都还在）。
 */
export function createHarness() {
  const localStorage = new MemoryStorage();
  const indexedDB = fakeIndexedDB;

  // 延迟导入，确保测试环境先准备好。
  return { localStorage, indexedDB };
}

export async function flushMicrotasks(times = 5) {
  for (let i = 0; i < times; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

export function waitFor(predicate, { timeout = 2000, interval = 10 } = {}) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      try {
        const value = predicate();
        if (value) return resolve(value);
      } catch {
        /* 继续轮询 */
      }
      if (Date.now() - start > timeout) reject(new Error("waitFor 超时"));
      setTimeout(tick, interval);
    };
    tick();
  });
}

/** 断言同步方法抛错（claim/revoke/complete 是 localStorage 同步边界）。 */
export function expectSyncThrow(fn, { code, message } = {}) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeTruthy();
  if (code) expect(caught.code).toBe(code);
  if (message) expect(caught.message).toContain(message);
  return caught;
}
