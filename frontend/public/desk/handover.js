/**
 * 田间巡检补采交接（手机工作台本机日志 → 田间巡检）。
 *
 * 规则（与需求逐条对应）：
 * - 只能把「已确认的现场观察」交给补采；移交时绑定观察提交凭据，旧记录无凭据则回填；
 * - 恢复中（提交凭据尚未在正式日志核对到）的观察不可领用；
 * - 同一次申请重放（相同 requestId，或同一观察仍有活跃交接）只留一个待补采事项；
 * - 巡检员领取后、尚未出发时，观察者可独立撤销；撤销生成撤销回执，原领取人可见；
 * - 撤销后观察仍在本机日志、仍可导出；交给另一个复采人 = 一项全新申请。
 */

import {
  createHandoverStore,
  newApplicationId,
  newReceiptId,
  nowIso,
} from "./store.js";

export const HANDOVER_STATUS = Object.freeze({
  PENDING: "pending", // 待补采（已申请，巡检员未领取）
  CLAIMED: "claimed", // 已领取·待出发
  IN_PROGRESS: "in_progress", // 已核对凭据并出发补采
  COMPLETED: "completed", // 补采完成
  REVOKED: "revoked", // 观察者撤销交接
});

export const HANDOVER_STATUS_LABEL = Object.freeze({
  [HANDOVER_STATUS.PENDING]: "待补采",
  [HANDOVER_STATUS.CLAIMED]: "已领取·待出发",
  [HANDOVER_STATUS.IN_PROGRESS]: "补采中·凭据已核对",
  [HANDOVER_STATUS.COMPLETED]: "补采完成",
  [HANDOVER_STATUS.REVOKED]: "已撤销",
});

/** 仍可能被领取/出发/撤销的活跃申请状态；终态（撤销/完成）不参与去重。 */
const ACTIVE_STATES = [
  HANDOVER_STATUS.PENDING,
  HANDOVER_STATUS.CLAIMED,
  HANDOVER_STATUS.IN_PROGRESS,
];

function notFoundApplication(id) {
  const err = new Error(`未找到补采申请：${id}`);
  err.code = "handover-not-found";
  return err;
}

/**
 * 补采交接服务。
 * @param {object} deps
 * @param {import('./store.js').createHandoverStore} [deps.store] 交接文档存储
 * @param {{findByCredential: Function}} deps.log 观察日志仓库
 * @param {{judgeCredential: Function}} [deps.recovery] 共用提交状态判断（SubmissionService）
 * @param {Function} [deps.now]
 */
export class HandoverService {
  constructor({ store, log, recovery, now } = {}) {
    this.store = store ?? createHandoverStore();
    this.log = log;
    this.recovery = recovery ?? null;
    this.now = now ?? nowIso;
  }

  document() {
    return this.store.load();
  }

  listApplications() {
    return this.document().applications;
  }

  listReceipts() {
    return this.document().receipts;
  }

  getApplication(id) {
    return this.listApplications().find((app) => app.id === id) ?? null;
  }

  getReceipt(id) {
    return this.listReceipts().find((r) => r.id === id) ?? null;
  }

  _save(doc) {
    this.store.save(doc);
    return doc;
  }

  /**
   * 解析一笔已确认观察的规范提交凭据，并对旧记录做凭据回填（只增字段、兼容旧导出）。
   * 恢复中的观察在这里被共用判断拦下。
   */
  async _resolveConfirmedCredential(credential) {
    const ref = String(credential ?? "").trim();
    if (!ref) {
      const err = new Error("缺少观察提交凭据，不能办理补采交接");
      err.code = "credential-required";
      throw err;
    }

    let record = null;
    let verdict = null;
    if (this.recovery?.judgeCredential) {
      const judged = await this.recovery.judgeCredential(ref);
      record = judged.record;
      verdict = judged.verdict;
      if (judged.recovering) {
        const err = new Error(
          `观察 ${ref} 仍在保存恢复中（${verdict?.shortLabel ?? "尚未提交完成"}），恢复中的观察不可领用`,
        );
        err.code = "observation-recovering";
        throw err;
      }
    } else if (this.log?.findByCredential) {
      record = await this.log.findByCredential(ref);
    }

    if (!record) {
      const err = new Error(
        `观察提交凭据 ${ref} 未在本机日志核对到已确认正式记录，不能移交田间巡检补采`,
      );
      err.code = "credential-not-found";
      throw err;
    }

    // 旧版日志行没有 credential 字段：以主键作为凭据并回填，保证后续核对一致。
    let canonical = record.credential || record.id;
    if (!record.credential) {
      record.credential = canonical;
      try {
        await this.log.put(record);
      } catch {
        // 回填失败不阻断：仍可用 id 作为凭据完成本次流程
      }
    }
    return { credential: canonical, record, verdict };
  }

  /**
   * 观察者把一笔已确认现场观察交给田间巡检补采。
   * 幂等：
   * - 相同 requestId 的重放返回原申请（replayed）；
   * - 同一凭据已有活跃申请时返回原申请（deduplicated），重放不会产生第二个待补采事项；
   * - 已撤销/已完成后再次交接 = 新申请。
   */
  async createHandover({ credential, requestId = null, observer = "观察者" } = {}) {
    const { credential: canonical, record } =
      await this._resolveConfirmedCredential(credential);

    const doc = this.document();

    if (requestId) {
      const replay = doc.applications.find((app) => app.requestId === requestId);
      if (replay) {
        return { application: replay, created: false, replayed: true };
      }
    }

    const active = doc.applications.find(
      (app) => app.credential === canonical && ACTIVE_STATES.includes(app.status),
    );
    if (active) {
      return { application: active, created: false, deduplicated: true };
    }

    const app = {
      id: newApplicationId(),
      requestId: requestId || null,
      credential: canonical,
      observationId: record.id,
      site: record.site || "",
      note: record.note || "",
      handedBy: observer,
      createdAt: this.now(),
      status: HANDOVER_STATUS.PENDING,
      claimer: null,
      claimedAt: null,
      startedAt: null,
      verifiedAt: null,
      credentialChecked: false,
      verification: null,
      completedAt: null,
      revokedAt: null,
      revokeReason: "",
      revokedBy: null,
      revocationReceiptId: null,
    };
    doc.applications.unshift(app);
    this._save(doc);
    return { application: app, created: true };
  }

  /** 巡检员领取待补采事项。同一领取人重放幂等；不同领取人不可抢占。 */
  claim(id, { claimer = "", claimerId = null } = {}) {
    const doc = this.document();
    const app = doc.applications.find((a) => a.id === id);
    if (!app) throw notFoundApplication(id);

    const name = String(claimer ?? "").trim() || "田间巡检员";

    if (app.status === HANDOVER_STATUS.REVOKED) {
      const err = new Error("该交接已被观察者撤销，不能领取");
      err.code = "handover-revoked";
      throw err;
    }
    if (app.status === HANDOVER_STATUS.COMPLETED) {
      return { application: app, replayed: true };
    }
    if (app.status === HANDOVER_STATUS.CLAIMED || app.status === HANDOVER_STATUS.IN_PROGRESS) {
      if (app.claimer?.name && app.claimer.name !== name) {
        const err = new Error(`该补采事项已由 ${app.claimer.name} 领取`);
        err.code = "already-claimed";
        throw err;
      }
      return { application: app, replayed: true };
    }
    if (app.status !== HANDOVER_STATUS.PENDING) {
      throw new Error(`当前状态（${HANDOVER_STATUS_LABEL[app.status]}）不能领取`);
    }

    app.status = HANDOVER_STATUS.CLAIMED;
    app.claimer = { name, id: claimerId || null };
    app.claimedAt = this.now();
    this._save(doc);
    return { application: app, created: true };
  }

  /**
   * 巡检员开始补采：必须核对观察提交凭据。
   * 输入凭据必须与申请绑定凭据一致，且该凭据能在本机日志核对到正式记录。
   * 核对失败不改变申请状态。
   */
  async startSupplementary(id, { credential = "" } = {}) {
    const doc = this.document();
    const app = doc.applications.find((a) => a.id === id);
    if (!app) throw notFoundApplication(id);

    if (app.status === HANDOVER_STATUS.REVOKED) {
      const err = new Error("该交接已撤销，不能开始补采");
      err.code = "handover-revoked";
      throw err;
    }
    if (app.status === HANDOVER_STATUS.IN_PROGRESS || app.status === HANDOVER_STATUS.COMPLETED) {
      return { application: app, replayed: true };
    }
    if (app.status !== HANDOVER_STATUS.CLAIMED) {
      throw new Error("请巡检员先领取该补采事项，再核对观察提交凭据出发");
    }

    const entered = String(credential ?? "").trim();
    if (!entered) {
      const err = new Error("请输入或扫描观察提交凭据，核对通过后才能开始补采");
      err.code = "credential-required";
      throw err;
    }

    const { record } = await this._resolveConfirmedCredential(app.credential);
    const matches =
      entered === app.credential ||
      (record && (entered === record.credential || entered === record.id));
    if (!matches) {
      const err = new Error(
        "观察提交凭据核对失败：输入凭据与本机日志中的已确认观察不一致，不能开始补采",
      );
      err.code = "credential-mismatch";
      throw err;
    }

    const at = this.now();
    app.status = HANDOVER_STATUS.IN_PROGRESS;
    app.startedAt = at;
    app.verifiedAt = at;
    app.credentialChecked = true;
    app.verification = {
      credential: app.credential,
      entered,
      matched: true,
      at,
      inspector: app.claimer?.name || "田间巡检员",
    };
    this._save(doc);
    return { application: app, verified: true };
  }

  /** 补采完成（流程收尾，不影响撤销/导出规则）。 */
  complete(id) {
    const doc = this.document();
    const app = doc.applications.find((a) => a.id === id);
    if (!app) throw notFoundApplication(id);
    if (app.status === HANDOVER_STATUS.REVOKED) throw new Error("交接已撤销");
    if (app.status === HANDOVER_STATUS.COMPLETED) return { application: app, replayed: true };
    if (app.status !== HANDOVER_STATUS.IN_PROGRESS) {
      throw new Error("只有已核对凭据并出发的补采事项才能标记完成");
    }
    app.status = HANDOVER_STATUS.COMPLETED;
    app.completedAt = this.now();
    this._save(doc);
    return { application: app };
  }

  /**
   * 观察者独立撤销一次交接：仅「已领取但仍未出发」(claimed) 可撤销。
   * 生成撤销回执并持久化，原领取人可在交接卡片与回执列表看到；
   * 不触碰本机日志，已确认观察依旧可导出。
   * 重复撤销幂等返回同一张回执。
   */
  revoke(id, { reason = "", by = "观察者" } = {}) {
    const doc = this.document();
    const app = doc.applications.find((a) => a.id === id);
    if (!app) throw notFoundApplication(id);

    if (app.status === HANDOVER_STATUS.REVOKED) {
      const receipt = doc.receipts.find((r) => r.id === app.revocationReceiptId) || null;
      return { application: app, receipt, replayed: true };
    }
    if (app.status === HANDOVER_STATUS.IN_PROGRESS) {
      throw new Error("巡检员已核对凭据并出发补采，不能再撤销这次交接");
    }
    if (app.status === HANDOVER_STATUS.COMPLETED) {
      throw new Error("补采已完成，不能撤销交接");
    }
    if (app.status !== HANDOVER_STATUS.CLAIMED) {
      throw new Error("补采事项尚未被领取；只有已领取但仍未出发时才能撤销交接");
    }

    const at = this.now();
    const claimerName = app.claimer?.name || "田间巡检员";
    const receipt = {
      id: newReceiptId(),
      type: "handover-revocation",
      applicationId: app.id,
      credential: app.credential,
      observationId: app.observationId,
      site: app.site,
      claimerName,
      revokedBy: String(by || "观察者").trim() || "观察者",
      reason: String(reason ?? "").trim(),
      at,
      message:
        `撤销回执：${String(by || "观察者")}已撤销补采交接 ${app.id}` +
        `（观察提交凭据 ${app.credential}，点位 ${app.site || "未命名"}）。` +
        `原领取人 ${claimerName} 无需再出发补采；该已确认观察仍保留在本机日志，可正常导出。`,
    };

    app.status = HANDOVER_STATUS.REVOKED;
    app.revokedAt = at;
    app.revokeReason = receipt.reason;
    app.revokedBy = receipt.revokedBy;
    app.revocationReceiptId = receipt.id;

    doc.receipts.unshift(receipt);
    this._save(doc);
    return { application: app, receipt };
  }

  /** 原领取人视角的回执（按领取人姓名过滤；不传则返回全部）。 */
  receiptsForClaimer(claimerName) {
    const name = String(claimerName ?? "").trim();
    const receipts = this.listReceipts();
    if (!name) return receipts;
    return receipts.filter((r) => r.claimerName === name);
  }
}

/** 浏览器默认装配。 */
export function createHandoverService(deps = {}) {
  return new HandoverService(deps);
}
