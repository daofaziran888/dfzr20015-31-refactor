import { describe, it, expect } from "vitest";
import fakeIndexedDB from "fake-indexeddb";
import { MemoryStorage } from "./helpers.js";
import {
  SubmissionService,
  judgeCommit,
  COMMIT_STATE,
} from "../../../public/desk/submission.js";
import {
  createJsonStorage,
  createDraftStore,
  createCommitStore,
  createObservationLog,
  DRAFT_KEY,
  COMMIT_KEY,
} from "../../../public/desk/store.js";

let dbSeq = 0;
function makeStack() {
  const mem = new MemoryStorage();
  const json = createJsonStorage(mem);
  const drafts = createDraftStore(json);
  const commits = createCommitStore(json);
  const log = createObservationLog({
    indexedDB: fakeIndexedDB,
    db: { name: `desk-test-${++dbSeq}` },
  });
  const make = (overrides = {}) =>
    new SubmissionService({ drafts, commits, log, ...overrides });
  return { mem, json, drafts, commits, log, make };
}

const sampleInput = {
  site: "南坡二号样点",
  note: "叶片出现黄褐色病斑",
  point: { lat: 30.12345, lon: 120.23456, accuracy: 5 },
};

describe("desk 共用提交状态判断 judgeCommit", () => {
  it("无检查点 → none", () => {
    const v = judgeCommit({});
    expect(v.state).toBe(COMMIT_STATE.NONE);
    expect(v.exportable).toBe(false);
  });

  it("检查点在、日志无凭据 → awaiting-official（仍待提交）", () => {
    const cp = { credential: "obs-x", draftId: "d1", row: { site: "点A" } };
    const v = judgeCommit({ checkpoint: cp, record: null });
    expect(v.state).toBe(COMMIT_STATE.AWAITING_OFFICIAL);
    expect(v.pending).toBe(true);
    expect(v.exportable).toBe(false);
    expect(v.shortLabel).toBe("仍待提交");
    expect(v.explanation).toContain("obs-x");
  });

  it("检查点在、凭据核对到正式记录 → committed-stuck（已可导出）", () => {
    const cp = { credential: "obs-x", draftId: "d1", row: { site: "点A" } };
    const record = { id: "d1", credential: "obs-x", site: "点A" };
    const v = judgeCommit({ checkpoint: cp, record });
    expect(v.state).toBe(COMMIT_STATE.COMMITTED_STUCK);
    expect(v.exportable).toBe(true);
    expect(v.pending).toBe(false);
    expect(v.shortLabel).toBe("已可导出");
    expect(v.explanation).toContain("可以导出");
  });

  it("旧记录没有 credential 时可用 draftId/id 对照", () => {
    const cp = { credential: "legacy-id", draftId: "legacy-id", row: {} };
    const v = judgeCommit({ checkpoint: cp, record: { id: "legacy-id" } });
    expect(v.state).toBe(COMMIT_STATE.COMMITTED_STUCK);
  });
});

describe("desk 常态保存（与旧版行为一致）", () => {
  it("保存后：正式记录带提交凭据、草稿清空、导出为兼容数组", async () => {
    const stack = makeStack();
    const wb = stack.make();
    const result = await wb.submitObservation(sampleInput);

    expect(result.ok).toBe(true);
    expect(result.partial).toBe(false);
    expect(result.resumed).toBe(false);
    expect(result.credential).toMatch(/^obs-/);

    const rows = await stack.log.all();
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row.id).toEqual(expect.any(String));
    expect(row.site).toBe(sampleInput.site);
    expect(row.note).toBe(sampleInput.note);
    expect(row.point).toEqual(sampleInput.point);
    expect(typeof row.created).toBe("string");
    expect(row.credential).toBe(result.credential);

    const draft = JSON.parse(stack.mem.getItem(DRAFT_KEY));
    expect(draft.site).toBe("");
    expect(draft.note).toBe("");
    expect(draft.id).not.toBe(row.id);
    expect(stack.mem.getItem(COMMIT_KEY)).toBeNull();

    const judged = await wb.judgeCredential(result.credential);
    expect(judged.record?.credential).toBe(result.credential);
    expect(judged.recovering).toBe(false);

    const exported = await wb.exportLog();
    expect(Array.isArray(exported.rows)).toBe(true);
    expect(exported.filename).toBe("field-notebook.json");
    expect(exported.rows).toHaveLength(1);
    expect(exported.rows[0].site).toBe(sampleInput.site);
    expect(exported.excluded).toEqual([]);
  });

  it("点位或笔记为空时给出旧版校验文案且不落任何记录", async () => {
    const stack = makeStack();
    const wb = stack.make();
    await expect(
      wb.submitObservation({ site: "  ", note: "x" }),
    ).rejects.toThrow("请填写点位和笔记");
    await expect(
      wb.submitObservation({ site: "s", note: "   " }),
    ).rejects.toThrow("请填写点位和笔记");
    expect(await stack.log.all()).toHaveLength(0);
    expect(stack.mem.getItem(COMMIT_KEY)).toBeNull();
  });

  it("旧版日志行与旧草稿形状保持可读、可导出", async () => {
    const stack = makeStack();
    await stack.log.put({
      id: "legacy-1",
      site: "旧地块",
      note: "旧笔记",
      point: null,
      created: "2026-01-02T03:04:05.000Z",
    });
    stack.mem.setItem(
      DRAFT_KEY,
      JSON.stringify({ id: "legacy-draft", point: null, site: "恢复的旧草稿", note: "继续写" }),
    );

    const wb = stack.make();
    expect(wb.draft.site).toBe("恢复的旧草稿");
    expect(wb.draft.note).toBe("继续写");

    const rows = await wb.log.all();
    expect(rows[0]).toMatchObject({
      id: "legacy-1",
      site: "旧地块",
      note: "旧笔记",
      created: "2026-01-02T03:04:05.000Z",
    });

    const exported = await wb.exportLog();
    expect(exported.rows[0]).toHaveProperty("id", "legacy-1");
    expect(exported.rows[0]).not.toHaveProperty("credential");

    const judged = await wb.judgeCredential("legacy-1");
    expect(judged.record.id).toBe("legacy-1");
  });

  it("连续两次保存生成不同凭据与两条日志，按创建时间倒序", async () => {
    const stack = makeStack();
    let clock = 1_700_000_000_000;
    const wb = stack.make({ now: () => new Date((clock += 1000)).toISOString() });
    const r1 = await wb.submitObservation({ site: "点位一", note: "笔记一" });
    const r2 = await wb.submitObservation({ site: "点位二", note: "笔记二" });
    expect(r1.credential).not.toBe(r2.credential);

    const rows = await stack.log.all();
    expect(rows).toHaveLength(2);
    expect(rows[0].site).toBe("点位二");
    expect(rows[1].site).toBe("点位一");
  });
});

describe("desk 中断点 A：正式存储前后？——正式记录还没写时锁屏", () => {
  it("重开后恢复页面判定“仍待提交”，原草稿内容保留，继续后凭同一凭据只写一条", async () => {
    const stack = makeStack();
    // 模拟正式存储阶段失败/中断：put 不写入即抛错。
    const interruptedLog = {
      ...stack.log,
      put: async () => {
        throw new Error("手机锁屏：正式记录尚未写入");
      },
    };
    const wb1 = stack.make({ log: interruptedLog });

    await expect(wb1.submitObservation(sampleInput)).rejects.toThrow(
      "正式记录尚未写入",
    );

    // 恢复锚点（提交凭据检查点）已经落盘。
    const cp = JSON.parse(stack.mem.getItem(COMMIT_KEY));
    expect(cp.credential).toMatch(/^obs-/);
    expect(cp.row.site).toBe(sampleInput.site);
    expect(cp.row.note).toBe(sampleInput.note);
    expect(cp.row.point).toEqual(sampleInput.point);
    expect(await stack.log.all()).toHaveLength(0);

    // —— 模拟重启：同一 localStorage / IndexedDB，新建服务实例 ——
    const wb2 = stack.make();
    const report = await wb2.inspectRecovery();
    expect(report.items).toHaveLength(1);
    const item = report.items[0];
    expect(item.verdict.state).toBe(COMMIT_STATE.AWAITING_OFFICIAL);
    expect(item.verdict.shortLabel).toBe("仍待提交");
    expect(item.verdict.explanation).toContain(cp.credential);
    expect(item.verdict.explanation).toContain("同一凭据");

    const restored = await wb2.restoreOnOpen();
    expect(restored.pending).toHaveLength(1);
    expect(wb2.draft.site).toBe(sampleInput.site);
    expect(wb2.draft.note).toBe(sampleInput.note);
    expect(wb2.draft.point).toEqual(sampleInput.point);
    expect(wb2.draft.commitCredential).toBe(cp.credential);

    // 用户在恢复卡片上点“继续保存这笔观察”（与主保存同一处理）。
    const resumed = await wb2.submitObservation({
      site: sampleInput.site,
      note: sampleInput.note,
      point: sampleInput.point,
    });
    expect(resumed.resumed).toBe(true);
    expect(resumed.credential).toBe(cp.credential);
    expect(resumed.partial).toBe(false);

    const rows = await stack.log.all();
    expect(rows).toHaveLength(1);
    expect(rows[0].credential).toBe(cp.credential);
    expect(rows[0].id).toBe(cp.draftId);

    expect(stack.mem.getItem(COMMIT_KEY)).toBeNull();
    const freshDraft = JSON.parse(stack.mem.getItem(DRAFT_KEY));
    expect(freshDraft.site).toBe("");
    expect(freshDraft.note).toBe("");

    const exported = await wb2.exportLog();
    expect(exported.rows).toHaveLength(1);
    expect(exported.rows[0].credential).toBe(cp.credential);
    expect(exported.excluded).toEqual([]);
  });
});

describe("desk 中断点 B：正式记录成功、清空草稿失败", () => {
  it("保存返回部分完成；重开判定“已可导出”，收拢后旧观察不会变成新草稿", async () => {
    const stack = makeStack();
    const failingDrafts = {
      ...stack.drafts,
      reset() {
        throw new Error("草稿清空写入失败");
      },
    };
    const wb1 = stack.make({ drafts: failingDrafts });

    const result = await wb1.submitObservation({
      site: "东坡沟样点",
      note: "分蘖整齐，叶色浓绿",
      point: null,
    });
    expect(result.ok).toBe(true);
    expect(result.partial).toBe(true);
    expect(result.state).toBe(COMMIT_STATE.COMMITTED_STUCK);
    expect(result.cleanupErrors[0].stage).toBe("draft-reset");

    const rowsAfterSave = await stack.log.all();
    expect(rowsAfterSave).toHaveLength(1);
    expect(rowsAfterSave[0].credential).toBe(result.credential);
    expect(stack.commits.load()?.credential).toBe(result.credential);

    // 旧草稿键仍是带凭据的完整内容（清空失败）。
    const stuckDraft = JSON.parse(stack.mem.getItem(DRAFT_KEY));
    expect(stuckDraft.site).toBe("东坡沟样点");
    expect(stuckDraft.commitCredential).toBe(result.credential);

    // —— 重启 ——
    const wb2 = stack.make();
    const report = await wb2.inspectRecovery();
    const item = report.items.find((i) => i.verdict.credential === result.credential);
    expect(item).toBeTruthy();
    expect(item.verdict.state).toBe(COMMIT_STATE.COMMITTED_STUCK);
    expect(item.verdict.shortLabel).toBe("已可导出");
    expect(item.verdict.exportable).toBe(true);
    expect(item.verdict.explanation).toContain("导出");

    // 导出日志识别这次窗口的提交结果：记录在导出内，并有凭据对照。
    const exported = await wb2.exportLog();
    expect(exported.rows).toHaveLength(1);
    expect(exported.rows[0].credential).toBe(result.credential);
    expect(exported.reconciledCommitted.map((r) => r.credential)).toContain(
      result.credential,
    );
    expect(exported.excluded).toEqual([]);

    // 启动恢复会幂等收拢，并留下本次窗口通知。
    const restored = await wb2.restoreOnOpen();
    expect(restored.notices.some((n) => n.credential === result.credential)).toBe(true);
    expect(wb2.notices[0].message).toContain("可导出");
    expect(stack.commits.load()).toBeNull();
    const freshDraft = JSON.parse(stack.mem.getItem(DRAFT_KEY));
    expect(freshDraft.site).toBe("");
    expect(freshDraft.commitCredential).toBeUndefined();

    // 日志里仍是同一条，没有因重开多出“新草稿”对应的记录。
    expect(await stack.log.all()).toHaveLength(1);

    // 收拢之后再保存一笔新观察 → 新凭据、第二条记录；旧凭据记录原样保留。
    const next = await wb2.submitObservation({ site: "东坡沟样点", note: "复查第二遍" });
    expect(next.credential).not.toBe(result.credential);
    const allRows = await stack.log.all();
    expect(allRows).toHaveLength(2);
    expect(allRows.some((r) => r.credential === result.credential)).toBe(true);
  });

  it("未手动收拢时直接点保存，会沿用同一凭据幂等补清，而不是另存新观察", async () => {
    const stack = makeStack();
    const wb1 = stack.make();
    const result = await wb1.submitObservation({ site: "卡住点", note: "内容", point: null });
    // 正常流程已清检查点；这里手工把“正式后、清空前”的现场重建出来。
    stack.commits.save({
      credential: result.credential,
      draftId: result.record.id,
      row: { ...result.record },
      startedAt: result.record.created,
      stage: "official-written",
      writtenAt: result.record.created,
    });
    stack.mem.setItem(
      DRAFT_KEY,
      JSON.stringify({
        id: result.record.id,
        site: "卡住点",
        note: "内容",
        point: null,
        commitCredential: result.credential,
        savedAt: result.record.created,
      }),
    );

    const wb2 = stack.make();
    const before = await stack.log.all();
    expect(before).toHaveLength(1);

    const again = await wb2.submitObservation({ site: "卡住点", note: "内容", point: null });
    expect(again.resumed).toBe(true);
    expect(again.credential).toBe(result.credential);
    const after = await stack.log.all();
    expect(after).toHaveLength(1); // 同主键 put 覆盖，不产生重复
    expect(after[0].credential).toBe(result.credential);
    expect(stack.mem.getItem(COMMIT_KEY)).toBeNull();
  });
});

describe("desk 导出凭据边界与重启对照", () => {
  it("导出依据凭据排除在途草稿；重启重新打开导出仍能对照；补写后转为可导出", async () => {
    const stack = makeStack();
    const wb = stack.make();
    const confirmed = await wb.submitObservation({ site: "已确认点", note: "可导出" });

    const pendingCredential = "obs-pending-crash-1";
    stack.commits.save({
      credential: pendingCredential,
      draftId: "d-pending",
      row: { id: "d-pending", site: "在途点", note: "没写完", point: null },
      startedAt: new Date().toISOString(),
      stage: "checkpoint",
    });

    const exported = await wb.exportLog();
    expect(exported.rows.map((r) => r.credential)).toEqual([confirmed.credential]);
    expect(
      exported.excluded.some((e) => e.credential === pendingCredential),
    ).toBe(true);

    // 重启后重新打开导出入口。
    const wb2 = stack.make();
    const afterRestart = await wb2.exportLog();
    expect(afterRestart.rows).toHaveLength(1);
    expect(
      afterRestart.excluded.some((e) => e.credential === pendingCredential),
    ).toBe(true);

    // 中断的那笔随后完成正式写入（恢复续写）。
    await stack.log.put({
      id: "d-pending",
      site: "在途点",
      note: "没写完",
      point: null,
      created: new Date().toISOString(),
      credential: pendingCredential,
    });
    const wb3 = stack.make();
    const reconciled = await wb3.exportLog();
    expect(reconciled.rows.some((r) => r.credential === pendingCredential)).toBe(true);
    expect(
      reconciled.reconciledCommitted.some((r) => r.credential === pendingCredential),
    ).toBe(true);
  });
});
