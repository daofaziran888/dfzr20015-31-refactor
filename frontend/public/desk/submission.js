/**
 * 观察提交边界：草稿恢复 + 本机日志读写的共用处理。
 *
 * 同一次手机保存用「观察提交凭据 credential」贯穿三个落点：
 *   1. localStorage 草稿键（旧键，表单内容 / 恢复内容）
 *   2. localStorage 提交检查点（COMMIT_KEY，写入正式存储前的恢复锚点）
 *   3. IndexedDB 正式观察记录（带同一 credential）
 *
 * 中断的两种位置都由同一个 judgeCommit() 判定：
 *   - 正式存储前中断：检查点在、凭据在日志里核对不到 → awaiting-official（仍待提交，续原草稿）
 *   - 正式存储后、清空草稿前中断：检查点在、凭据核对到正式记录 → committed-stuck（已可导出，收拢草稿）
 *
 * 恢复页面、导出日志、补采领用守卫全部调用 judgeCommit / SubmissionService，
 * 不允许任何一处另写一套状态判断。
 */

import {
  createCommitStore,
  createDraftStore,
  createObservationLog,
  newCredential,
  newId,
  nowIso,
} from "./store.js";

export const COMMIT_STATE = Object.freeze({
  NONE: "none",
  /** 正式记录还没写成功：仍待提交，重开后继续原草稿。 */
  AWAITING_OFFICIAL: "awaiting-official",
  /** 正式记录已成功，草稿/检查点尚未清空：已可导出，只需收拢。 */
  COMMITTED_STUCK: "committed-stuck",
  /** 本次会话内已完整完成。 */
  COMMITTED: "committed",
});

export const STATUS_LABEL = Object.freeze({
  [COMMIT_STATE.NONE]: "无在途提交",
  [COMMIT_STATE.AWAITING_OFFICIAL]: "仍待提交",
  [COMMIT_STATE.COMMITTED_STUCK]: "已可导出",
  [COMMIT_STATE.COMMITTED]: "已完成",
});

/**
 * 共用的观察提交状态判断（纯函数，可被 UI / 导出 / 交接复用与单测）。
 *
 * @param {{checkpoint?: object|null, record?: object|null}} input
 * @returns {{
 *   state: string, credential: string|null, record: object|null,
 *   exportable: boolean, pending: boolean, title: string, shortLabel: string,
 *   explanation: string, needsOfficialWrite: boolean, needsDraftCleanup: boolean,
 * }}
 */
export function judgeCommit({ checkpoint = null, record = null } = {}) {
  if (!checkpoint || typeof checkpoint !== "object" || !checkpoint.credential) {
    return {
      state: COMMIT_STATE.NONE,
      credential: null,
      record: null,
      exportable: false,
      pending: false,
      needsOfficialWrite: false,
      needsDraftCleanup: false,
      title: STATUS_LABEL[COMMIT_STATE.NONE],
      shortLabel: STATUS_LABEL[COMMIT_STATE.NONE],
      explanation: "",
    };
  }

  const credential = checkpoint.credential;
  const draftId = checkpoint.draftId ?? checkpoint.row?.id ?? null;
  const matched =
    !!record &&
    (record.credential === credential ||
      (draftId && record.id === draftId) ||
      record.id === credential);

  if (matched) {
    const site = record.site || checkpoint.row?.site || "";
    return {
      state: COMMIT_STATE.COMMITTED_STUCK,
      credential,
      record,
      exportable: true,
      pending: false,
      needsOfficialWrite: false,
      needsDraftCleanup: true,
      title: "正式记录已写入，可导出",
      shortLabel: STATUS_LABEL[COMMIT_STATE.COMMITTED_STUCK],
      explanation:
        `观察提交凭据 ${credential} 已在本机日志核对到正式记录${site ? `（点位：${site}）` : ""}。` +
        "这笔观察已经保存成功、可以导出；上次中断发生在正式存储之后、清空草稿之前，" +
        "恢复时只需收拢草稿，不会重复保存成新观察。",
    };
  }

  const site = checkpoint.row?.site || checkpoint.site || "";
  return {
    state: COMMIT_STATE.AWAITING_OFFICIAL,
    credential,
    record: null,
    exportable: false,
    pending: true,
    needsOfficialWrite: true,
    needsDraftCleanup: false,
    title: "正式记录尚未写入，仍待提交",
    shortLabel: STATUS_LABEL[COMMIT_STATE.AWAITING_OFFICIAL],
    explanation:
      `观察提交凭据 ${credential} 尚未在本机日志核对到正式记录${site ? `（点位：${site}）` : ""}。` +
      "上次中断发生在正式存储完成之前，原草稿内容已保留；继续处理会凭同一凭据写入同一条观察，不会产生重复记录。",
  };
}

function checkpointFromDraft(draft) {
  if (!draft || !draft.commitCredential) return null;
  return {
    credential: draft.commitCredential,
    draftId: draft.id,
    row: {
      id: draft.id,
      site: draft.site || "",
      note: draft.note || "",
      point: draft.point ?? null,
    },
    startedAt: draft.savedAt || null,
    stage: "draft-marker",
  };
}

function validationError(message) {
  const err = new Error(message);
  err.code = "validation";
  return err;
}

/**
 * 手机工作台观察提交服务。
 * 组合草稿库、提交检查点库与观察日志；存储全部可注入（重开 = 用同一批存储新建实例）。
 */
export class SubmissionService {
  constructor({ drafts, commits, log, now } = {}) {
    this.drafts = drafts ?? createDraftStore();
    this.commits = commits ?? createCommitStore();
    this.log = log ?? createObservationLog();
    this.now = now ?? nowIso;
    /** 当前表单编辑中的草稿（与旧版 main.js 的 draft 变量同责）。 */
    this.draft = this.drafts.load();
    /** 本次打开窗口内已经处理过的恢复结果通知（供恢复页面持续展示）。 */
    this.notices = [];
    /** 启动恢复检查的最新报告。 */
    this.recoveryReport = { items: [] };
    /** 正在进行的提交，防止同一次保存重入。 */
    this._saving = false;
  }

  get saving() {
    return this._saving;
  }

  /** 表单输入时即时落草稿（保持旧版 input 自动保存行为）。 */
  editDraft(patch = {}) {
    if (patch.site !== undefined) this.draft.site = patch.site;
    if (patch.note !== undefined) this.draft.note = patch.note;
    if (patch.point !== undefined) this.draft.point = patch.point;
    this.drafts.save(this.draft);
    return this.draft;
  }

  /** 定位成功后写入坐标并落草稿。 */
  setLocation(point) {
    this.draft.point = point;
    this.drafts.save(this.draft);
    return this.draft;
  }

  /**
   * 只读恢复检查：找出所有未完成提交锚点（检查点槽 + 旧草稿上的凭据标记），
   * 逐个用凭据去本机日志核对，返回共用判定结果。不做任何写入。
   */
  async inspectRecovery() {
    const anchors = [];
    const checkpoint = this.commits.load();
    if (checkpoint) anchors.push({ source: "commit-checkpoint", checkpoint });

    const draft = this.drafts.load();
    const draftCheckpoint = checkpointFromDraft(draft);
    if (
      draftCheckpoint &&
      (!checkpoint || checkpoint.credential !== draftCheckpoint.credential)
    ) {
      anchors.push({ source: "draft-marker", checkpoint: draftCheckpoint });
    }

    const items = [];
    for (const anchor of anchors) {
      const record = await this.log.findByCredential(anchor.checkpoint.credential);
      const verdict = judgeCommit({ checkpoint: anchor.checkpoint, record });
      items.push({ ...anchor, verdict });
    }
    this.recoveryReport = { items };
    return this.recoveryReport;
  }

  /** 供补采交接复用：按凭据给出同一份状态判断。 */
  async judgeCredential(credential) {
    const record = await this.log.findByCredential(credential);
    const checkpoint = this.commits.load();
    const cp = checkpoint && checkpoint.credential === credential ? checkpoint : null;
    const verdict = judgeCommit({ checkpoint: cp, record });
    return { credential, record, verdict, recovering: verdict.pending };
  }

  /**
   * 启动恢复：
   * - 正式记录已确认但草稿未清空的，幂等收拢（清检查点 + 换全新草稿），留恢复通知；
   * - 正式记录未写成的，把原草稿内容灌回当前编辑草稿，等待“继续保存”。
   * 返回恢复报告（收拢后剩余的待提交项 + 本次窗口通知）。
   */
  async restoreOnOpen() {
    const report = await this.inspectRecovery();

    for (const item of report.items) {
      if (item.verdict.state === COMMIT_STATE.COMMITTED_STUCK) {
        try {
          await this.finalizeCommitted(item.verdict.credential, { silent: true });
        } catch {
          // 收拢失败保留卡片，用户仍可手动点“收拢草稿”
        }
      }
    }

    const pending = (await this.inspectRecovery()).items.find((i) => i.verdict.pending);
    if (pending) {
      const cp = pending.checkpoint;
      this.draft = {
        id: cp.draftId ?? cp.row?.id ?? newId(),
        site: cp.row?.site ?? "",
        note: cp.row?.note ?? "",
        point: cp.row?.point ?? null,
        commitCredential: cp.credential,
      };
      try {
        this.drafts.save(this.draft);
      } catch {
        /* 表单仍保留内存内容 */
      }
    }

    return {
      pending: (await this.inspectRecovery()).items.filter((i) => i.verdict.pending),
      notices: [...this.notices],
    };
  }

  /**
   * 收拢一笔已确认提交：再次核对凭据 → 清检查点 → 把指向该凭据的旧草稿换成全新空草稿。
   * 幂等：重复调用结果一致。
   */
  async finalizeCommitted(credential, { silent = false } = {}) {
    const record = await this.log.findByCredential(credential);
    if (!record) {
      const err = new Error("观察提交凭据核对失败：本机日志中没有这笔正式记录，不能收拢");
      err.code = "credential-mismatch";
      throw err;
    }

    const checkpoint = this.commits.load();
    if (checkpoint && checkpoint.credential === credential) {
      this.commits.clear();
    }

    const draft = this.drafts.load();
    const linked =
      draft.commitCredential === credential ||
      (checkpoint && draft.id === checkpoint.draftId && !!draft.site);
    if (linked) {
      this.draft = this.drafts.reset();
    } else if (this.draft.commitCredential === credential) {
      this.draft = this.drafts.reset();
    }

    const notice = {
      at: this.now(),
      credential,
      state: COMMIT_STATE.COMMITTED,
      site: record.site || "",
      shortLabel: STATUS_LABEL[COMMIT_STATE.COMMITTED_STUCK],
      message:
        `上次中断的保存已凭凭据 ${credential} 核对到正式记录（${record.site || "未命名点位"}），` +
        "这笔观察已可导出；草稿边界已收拢。",
    };
    if (!silent) this.notices.unshift(notice);
    else if (!this.notices.some((n) => n.credential === credential)) {
      this.notices.unshift(notice);
    }
    return { ok: true, credential, record, notice };
  }

  /**
   * 保存一次现场观察（正常填写 → 定位 → 保存的主流程，行为与旧版一致）。
   *
   * 写入顺序对应可中断边界：
   *   A. 校验 + 生成凭据 + 落提交检查点（恢复锚点）
   *   B. 同步旧草稿键（表单内容，旧版恢复路径不变）
   *   C. IndexedDB 正式存储（事务完成 = 正式记录成功）
   *   D. 标记正式已写（ best-effort ）
   *   E. 清空草稿边界（换新空草稿、清检查点）
   *
   * 若存在未完成检查点（重开后继续处理），沿用同一凭据与同一行主键，绝不另造新草稿。
   * 清空阶段失败不抛成“保存失败”：正式记录已安全，返回 partial 结果交给恢复页面收拢。
   */
  async submitObservation(input = {}) {
    if (this._saving) {
      const err = new Error("正在保存，请稍候");
      err.code = "busy";
      throw err;
    }
    this._saving = true;
    try {
      const site = String(input.site ?? this.draft.site ?? "").trim();
      const note = String(input.note ?? this.draft.note ?? "").trim();
      const point = input.point !== undefined ? input.point : this.draft.point ?? null;
      if (!site || !note) throw validationError("请填写点位和笔记");

      const existing = this.commits.load();
      let checkpoint;
      let resumed = false;
      if (existing) {
        // 恢复中的同一次提交：继续原凭据；用表单最新内容刷新行载荷。
        resumed = true;
        checkpoint = existing;
        checkpoint.row = {
          ...(checkpoint.row || {}),
          id: checkpoint.draftId ?? checkpoint.row?.id ?? this.draft.id,
          site,
          note,
          point,
          created: checkpoint.row?.created ?? this.now(),
          credential: checkpoint.credential,
        };
        checkpoint.draftId = checkpoint.row.id;
        checkpoint.stage = "checkpoint";
        checkpoint.updatedAt = this.now();
      } else {
        const credential = newCredential();
        const row = {
          id: this.draft.id || newId(),
          site,
          note,
          point,
          created: this.now(),
          credential,
        };
        checkpoint = {
          credential,
          draftId: row.id,
          row,
          startedAt: this.now(),
          stage: "checkpoint",
        };
      }

      // A. 提交凭据检查点先落盘 —— 此后任何中断都能凭凭据核对。
      this.commits.save(checkpoint);

      // B. 旧草稿键同步为最终表单内容并关联凭据（input 自动保存之外的提交兜底）。
      this.draft.site = site;
      this.draft.note = note;
      this.draft.point = point;
      this.draft.commitCredential = checkpoint.credential;
      this.draft.savedAt = this.now();
      try {
        this.drafts.save(this.draft);
      } catch {
        /* 草稿键写入失败不阻断正式保存；检查点内含完整内容 */
      }

      // C. 正式存储（IndexedDB 事务完成才返回）。
      const row = checkpoint.row;
      await this.log.put(row);

      // D. 标记正式已写（失败无妨：恢复时以凭据核对日志为准）。
      checkpoint.stage = "official-written";
      checkpoint.writtenAt = this.now();
      try {
        this.commits.save(checkpoint);
      } catch {
        /* ignore */
      }

      // E. 清空草稿边界：先换新空草稿（用户可见的草稿箱），再清检查点。
      const cleanupErrors = [];
      try {
        this.draft = this.drafts.reset();
      } catch (err) {
        cleanupErrors.push({ stage: "draft-reset", message: err?.message || "草稿清空失败" });
      }
      if (cleanupErrors.length === 0) {
        try {
          this.commits.clear();
        } catch (err) {
          cleanupErrors.push({ stage: "commit-clear", message: err?.message || "提交检查点清理失败" });
        }
      }

      if (cleanupErrors.length > 0) {
        // 部分写入失败：正式记录成功、清空草稿失败。保留检查点供重开核对收拢。
        if (!this.commits.load()) {
          try {
            this.commits.save(checkpoint);
          } catch {
            /* 草稿键上的 commitCredential 标记仍是兜底锚点 */
          }
        }
        const verdict = judgeCommit({ checkpoint, record: row });
        return {
          ok: true,
          partial: true,
          resumed,
          state: COMMIT_STATE.COMMITTED_STUCK,
          credential: checkpoint.credential,
          record: row,
          verdict,
          cleanupErrors,
          message:
            `观察已保存到本机日志（提交凭据 ${checkpoint.credential}），` +
            "但草稿清空未完成；重开后会凭凭据核对并自动收拢，记录可正常导出。",
        };
      }

      return {
        ok: true,
        partial: false,
        resumed,
        state: COMMIT_STATE.COMMITTED,
        credential: row.credential,
        record: row,
        message: resumed ? "恢复的观察已按同一凭据补写完成" : "已保存在这台设备",
      };
    } finally {
      this._saving = false;
    }
  }

  /**
   * 导出日志的数据边界：
   * - 导出内容仍是旧版的观察数组（字段兼容，凭据等新字段为追加）；
   * - 依据提交凭据对照在途检查点，排除“正式提交尚未核对完成”的在途草稿；
   * - 重启后再次调用会重新做凭据对照，返回本次对照报告。
   */
  async exportLog() {
    const rows = await this.log.all();
    const report = await this.inspectRecovery();

    const pendingCredentials = new Set(
      report.items.filter((i) => i.verdict.pending).map((i) => i.verdict.credential),
    );
    const stuck = report.items.filter((i) => i.verdict.state === COMMIT_STATE.COMMITTED_STUCK);

    const excluded = [];
    const exported = rows.filter((row) => {
      if (row.credential && pendingCredentials.has(row.credential)) {
        excluded.push({
          credential: row.credential,
          site: row.site || "",
          reason: "在途草稿：正式提交尚未凭凭据核对完成，按凭据排除",
        });
        return false;
      }
      return true;
    });

    // 检查点指向的正式记录若不在日志快照里（极端竞态），同样不计入导出。
    for (const item of report.items) {
      if (item.verdict.pending) {
        excluded.push({
          credential: item.verdict.credential,
          site: item.checkpoint.row?.site || "",
          reason: "在途草稿：本机日志中尚无对应正式记录",
        });
      }
    }

    return {
      filename: "field-notebook.json",
      rows: exported,
      totalInLog: rows.length,
      excluded,
      reconciledCommitted: stuck.map((i) => ({
        credential: i.verdict.credential,
        site: i.verdict.record?.site || i.checkpoint.row?.site || "",
        exportable: true,
      })),
      recovery: report,
      exportedAt: this.now(),
    };
  }
}

/** 浏览器默认装配：真实 localStorage + IndexedDB。 */
export function createDeskSubmission() {
  return new SubmissionService();
}
