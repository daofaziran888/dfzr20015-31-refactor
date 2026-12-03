/**
 * 手机工作台 · 本机读写边界
 *
 * 职责收拢：
 * - 草稿恢复沿用旧版 localStorage 键 `field-notebook-draft`（形状兼容，仅新增可选字段）；
 * - 观察日志沿用旧版 IndexedDB 库 `field-notebook-v1` / store `observations`，
 *   旧记录字段（id/site/note/point/created）原样可读、可导出；
 * - 本次重构新增的“提交凭据检查点”和“补采交接”各自独立键，不改动旧键语义。
 *
 * 所有存储都可以通过构造参数注入，便于用 fake-indexeddb / 内存存储做中断与重开测试。
 */

export const DRAFT_KEY = "field-notebook-draft";
export const COMMIT_KEY = "field-notebook-commit-v1";
export const HANDOVER_KEY = "field-notebook-handover-v1";

export const DB_NAME = "field-notebook-v1";
export const DB_VERSION = 1;
export const OBSERVATIONS_STORE = "observations";

/** 生成带前缀的稳定标识；优先使用平台 UUID，旧 WebView 下回退到随机串。 */
export function newId(prefix = "") {
  const uuid =
    globalThis.crypto?.randomUUID?.() ??
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}${Math.random()
      .toString(36)
      .slice(2, 6)}`;
  return prefix ? `${prefix}${uuid}` : uuid;
}

/** 观察提交凭据：同一次保存从草稿检查点到正式日志都携带它。 */
export function newCredential() {
  return `obs-${newId()}`;
}

export function newApplicationId() {
  return `HAND-${newId()}`;
}

export function newReceiptId() {
  return `RCP-${newId()}`;
}

export function nowIso() {
  return new Date().toISOString();
}

/** 凭据在界面上的短展示，完整凭据始终放在 data-credential / <code> 里供核对。 */
export function shortCredential(credential, head = 14, tail = 6) {
  if (!credential) return "";
  if (credential.length <= head + tail + 1) return credential;
  return `${credential.slice(0, head)}…${credential.slice(-tail)}`;
}

/** JSON 字符串 localStorage 适配器；backend 可注入内存实现。 */
export function createJsonStorage(backend) {
  const storage = backend ?? globalThis.localStorage ?? null;
  return {
    backend: storage,
    get(key, fallback = null) {
      if (!storage) return fallback;
      const raw = storage.getItem(key);
      if (raw === null || raw === undefined || raw === "") return fallback;
      try {
        return JSON.parse(raw);
      } catch {
        return fallback;
      }
    },
    set(key, value) {
      if (!storage) throw new Error("本机存储不可用");
      storage.setItem(key, JSON.stringify(value));
    },
    remove(key) {
      storage?.removeItem?.(key);
    },
  };
}

/**
 * 编辑草稿边界（旧版 `field-notebook-draft`）。
 * 旧数据形状 `{ id, point, site, note }` 继续可用；
 * 提交中的草稿可能额外带 `commitCredential` 关联本次提交凭据。
 */
export function createDraftStore(storage = createJsonStorage()) {
  return {
    key: DRAFT_KEY,
    load() {
      const raw = storage.get(DRAFT_KEY, null);
      const draft = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
      if (typeof draft.id !== "string" || !draft.id) draft.id = newId();
      if (draft.point === undefined) draft.point = null;
      return draft;
    },
    save(draft) {
      storage.set(DRAFT_KEY, draft);
      return draft;
    },
    fresh() {
      return { id: newId(), point: null, site: "", note: "" };
    },
    /** 清空当前编辑草稿并换一个全新空草稿（保存成功后的“清空草稿”边界）。 */
    reset() {
      const draft = this.fresh();
      storage.set(DRAFT_KEY, draft);
      return draft;
    },
    remove() {
      storage.remove(DRAFT_KEY);
    },
  };
}

/**
 * 在途提交检查点：保存意图落盘后、正式记录写入前后的恢复锚点。
 * 同一时刻表单只处理一笔观察，因此是单槽；检查点内含完整行载荷。
 */
export function createCommitStore(storage = createJsonStorage()) {
  return {
    key: COMMIT_KEY,
    load() {
      const cp = storage.get(COMMIT_KEY, null);
      if (!cp || typeof cp !== "object" || !cp.credential || !cp.row) return null;
      return cp;
    },
    save(checkpoint) {
      storage.set(COMMIT_KEY, checkpoint);
      return checkpoint;
    },
    clear() {
      storage.remove(COMMIT_KEY);
    },
  };
}

/** 补采交接申请与回执的本地文档存储。 */
export function createHandoverStore(storage = createJsonStorage()) {
  return {
    key: HANDOVER_KEY,
    load() {
      const doc = storage.get(HANDOVER_KEY, null);
      if (!doc || typeof doc !== "object") return { applications: [], receipts: [] };
      return {
        applications: Array.isArray(doc.applications) ? doc.applications : [],
        receipts: Array.isArray(doc.receipts) ? doc.receipts : [],
      };
    },
    save(doc) {
      storage.set(HANDOVER_KEY, doc);
      return doc;
    },
  };
}

/** 打开旧版观察日志库（库名/版本/store 名均不变）。 */
export function openObservationDB(indexedDBImpl, options = {}) {
  const impl = indexedDBImpl ?? globalThis.indexedDB;
  const name = options.name ?? DB_NAME;
  const version = options.version ?? DB_VERSION;
  return new Promise((resolve, reject) => {
    if (!impl) {
      reject(new Error("此设备不支持 IndexedDB，本机日志不可用"));
      return;
    }
    const request = impl.open(name, version);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(OBSERVATIONS_STORE)) {
        db.createObjectStore(OBSERVATIONS_STORE, { keyPath: "id" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("本机日志打开失败"));
  });
}

function sortByCreatedDesc(rows) {
  return rows.sort((a, b) =>
    String(b.created ?? "").localeCompare(String(a.created ?? "")),
  );
}

/**
 * 本机观察日志仓库（IndexedDB observations store）。
 * 读写职责全部收拢于此；上层只面对带凭据的观察行。
 */
export function createObservationLog(options = {}) {
  const indexedDBImpl = options.indexedDB ?? globalThis.indexedDB;
  const dbOptions = options.db ?? {};
  let dbPromise = null;
  const db = () => {
    if (!dbPromise) dbPromise = openObservationDB(indexedDBImpl, dbOptions);
    return dbPromise;
  };

  return {
    /** 全部正式记录，按创建时间倒序（与旧版一致）。 */
    async all() {
      const database = await db();
      return new Promise((resolve, reject) => {
        const tx = database.transaction(OBSERVATIONS_STORE, "readonly");
        const request = tx.objectStore(OBSERVATIONS_STORE).getAll();
        request.onsuccess = () =>
          resolve(sortByCreatedDesc([...(request.result || [])]));
        request.onerror = () => reject(request.error || new Error("读取本机日志失败"));
        tx.onerror = () => reject(tx.error || new Error("读取本机日志失败"));
      });
    },

    async get(id) {
      return new Promise((resolve, reject) => {
        db().then((database) => {
          const tx = database.transaction(OBSERVATIONS_STORE, "readonly");
          const request = tx.objectStore(OBSERVATIONS_STORE).get(id);
          request.onsuccess = () => resolve(request.result || null);
          request.onerror = () => reject(request.error);
        });
      });
    },

    /** 正式写入一条观察（put，按主键 id 幂等）；事务完成才算正式存储成功。 */
    async put(row) {
      await new Promise((resolve, reject) => {
        db().then((database) => {
          const tx = database.transaction(OBSERVATIONS_STORE, "readwrite");
          tx.objectStore(OBSERVATIONS_STORE).put(row);
          tx.oncomplete = () => resolve(row);
          tx.onabort = () => reject(tx.error || new Error("正式记录写入中断"));
          tx.onerror = () => reject(tx.error || new Error("正式记录写入失败"));
        });
      });
      return row;
    },

    /**
     * 按观察提交凭据核对正式记录。
     * 新记录以 `credential` 为准；旧记录没有凭据时回退用主键 id 对照。
     */
    async findByCredential(credential) {
      if (!credential) return null;
      const rows = await this.all();
      return (
        rows.find((row) => row.credential === credential) ||
        rows.find((row) => row.id === credential) ||
        null
      );
    },
  };
}
