import { describe, it, expect } from "vitest";
import fakeIndexedDB from "fake-indexeddb";
import { MemoryStorage, expectSyncThrow } from "./helpers.js";
import { SubmissionService } from "../../../public/desk/submission.js";
import { HandoverService, HANDOVER_STATUS } from "../../../public/desk/handover.js";
import {
  createJsonStorage,
  createDraftStore,
  createCommitStore,
  createHandoverStore,
  createObservationLog,
} from "../../../public/desk/store.js";

let dbSeq = 0;
function makeHarness() {
  const mem = new MemoryStorage();
  const json = createJsonStorage(mem);
  const drafts = createDraftStore(json);
  const commits = createCommitStore(json);
  const handoverStore = createHandoverStore(json);
  const log = createObservationLog({
    indexedDB: fakeIndexedDB,
    db: { name: `desk-handover-${++dbSeq}` },
  });
  const recovery = new SubmissionService({ drafts, commits, log });
  const handovers = new HandoverService({ store: handoverStore, log, recovery });
  return { mem, json, drafts, commits, handoverStore, log, recovery, handovers };
}

async function seedConfirmed(h, site = "南坡样点", note = "已确认观察") {
  const result = await h.recovery.submitObservation({ site, note, point: null });
  return result;
}

describe("desk 补采交接：移交与幂等", () => {
  it("把已确认观察交给田间巡检，生成待补采申请并绑定提交凭据", async () => {
    const h = makeHarness();
    const saved = await seedConfirmed(h);

    const { application, created } = await h.handovers.createHandover({
      credential: saved.credential,
    });
    expect(created).toBe(true);
    expect(application.id).toMatch(/^HAND-/);
    expect(application.status).toBe(HANDOVER_STATUS.PENDING);
    expect(application.credential).toBe(saved.credential);
    expect(application.site).toBe("南坡样点");
    expect(application.claimer).toBeNull();
    expect(h.handovers.listApplications()).toHaveLength(1);
  });

  it("相同 requestId 重放只返回原申请，不新增待补采事项", async () => {
    const h = makeHarness();
    const saved = await seedConfirmed(h);
    const first = await h.handovers.createHandover({
      credential: saved.credential,
      requestId: "req-001",
    });
    const replay = await h.handovers.createHandover({
      credential: saved.credential,
      requestId: "req-001",
    });
    expect(replay.replayed).toBe(true);
    expect(replay.application.id).toBe(first.application.id);
    expect(h.handovers.listApplications()).toHaveLength(1);
  });

  it("同一观察的活跃申请重复移交也去重（双击/重放），撤销后再交才是新申请", async () => {
    const h = makeHarness();
    const saved = await seedConfirmed(h);

    const a = await h.handovers.createHandover({ credential: saved.credential });
    const b = await h.handovers.createHandover({ credential: saved.credential });
    expect(b.deduplicated).toBe(true);
    expect(b.application.id).toBe(a.application.id);
    expect(h.handovers.listApplications()).toHaveLength(1);

    // 领取并撤销，终态后再交给另一个复采人 → 新申请。
    h.handovers.claim(a.application.id, { claimer: "王巡检" });
    h.handovers.revoke(a.application.id, { reason: "天气原因", by: "观察者" });

    const c = await h.handovers.createHandover({ credential: saved.credential });
    expect(c.created).toBe(true);
    expect(c.application.id).not.toBe(a.application.id);
    expect(c.application.status).toBe(HANDOVER_STATUS.PENDING);
    const apps = h.handovers.listApplications();
    expect(apps).toHaveLength(2);
    expect(apps.some((x) => x.status === HANDOVER_STATUS.REVOKED)).toBe(true);
    expect(apps.some((x) => x.status === HANDOVER_STATUS.PENDING)).toBe(true);
  });

  it("恢复中的观察（凭据未核对到正式记录）不可领用", async () => {
    const h = makeHarness();
    h.commits.save({
      credential: "obs-recovering",
      draftId: "d-rec",
      row: { id: "d-rec", site: "恢复点", note: "在途", point: null },
      startedAt: new Date().toISOString(),
      stage: "checkpoint",
    });
    await expect(
      h.handovers.createHandover({ credential: "obs-recovering" }),
    ).rejects.toMatchObject({ code: "observation-recovering" });
    expect(h.handovers.listApplications()).toHaveLength(0);

    // 完全不存在的凭据同样拒绝。
    await expect(
      h.handovers.createHandover({ credential: "obs-never-existed" }),
    ).rejects.toMatchObject({ code: "credential-not-found" });
  });

  it("旧版无凭据日志行移交时回填凭据，后续核对以回填凭据为准", async () => {
    const h = makeHarness();
    await h.log.put({
      id: "old-row-9",
      site: "老记录点",
      note: "旧字段",
      point: null,
      created: "2026-02-01T00:00:00.000Z",
    });
    const { application } = await h.handovers.createHandover({
      credential: "old-row-9",
    });
    expect(application.credential).toBe("old-row-9");
    const backfilled = await h.log.get("old-row-9");
    expect(backfilled.credential).toBe("old-row-9");

    h.handovers.claim(application.id, { claimer: "李复采" });
    const start = await h.handovers.startSupplementary(application.id, {
      credential: "old-row-9",
    });
    expect(start.verified).toBe(true);
    expect(start.application.status).toBe(HANDOVER_STATUS.IN_PROGRESS);
  });
});

describe("desk 补采交接：领取 → 凭据核对出发", () => {
  it("领取记录领取人；重复领取同一人幂等；不同人不可抢占", async () => {
    const h = makeHarness();
    const saved = await seedConfirmed(h);
    const { application } = await h.handovers.createHandover({
      credential: saved.credential,
    });

    const claimed = h.handovers.claim(application.id, { claimer: "赵巡检" });
    expect(claimed.application.status).toBe(HANDOVER_STATUS.CLAIMED);
    expect(claimed.application.claimer.name).toBe("赵巡检");
    expect(claimed.application.claimedAt).toBeTruthy();

    const replay = h.handovers.claim(application.id, { claimer: "赵巡检" });
    expect(replay.replayed).toBe(true);

    expectSyncThrow(
      () => h.handovers.claim(application.id, { claimer: "钱巡检" }),
      { code: "already-claimed", message: "已由 赵巡检 领取" },
    );
  });

  it("默认领取人为田间巡检员", async () => {
    const h = makeHarness();
    const saved = await seedConfirmed(h);
    const { application } = await h.handovers.createHandover({
      credential: saved.credential,
    });
    const r = h.handovers.claim(application.id, { claimer: "  " });
    expect(r.application.claimer.name).toBe("田间巡检员");
  });

  it("开始补采必须核对凭据：空/错凭据拒绝且状态不变，正确凭据通过", async () => {
    const h = makeHarness();
    const saved = await seedConfirmed(h, "凭据核对点", "核对内容");
    const { application } = await h.handovers.createHandover({
      credential: saved.credential,
    });
    h.handovers.claim(application.id, { claimer: "孙巡检" });

    await expect(
      h.handovers.startSupplementary(application.id, { credential: "" }),
    ).rejects.toMatchObject({ code: "credential-required" });
    await expect(
      h.handovers.startSupplementary(application.id, { credential: "obs-wrong" }),
    ).rejects.toMatchObject({ code: "credential-mismatch" });
    expect(h.handovers.getApplication(application.id).status).toBe(
      HANDOVER_STATUS.CLAIMED,
    );

    const ok = await h.handovers.startSupplementary(application.id, {
      credential: saved.credential,
    });
    expect(ok.application.status).toBe(HANDOVER_STATUS.IN_PROGRESS);
    expect(ok.application.credentialChecked).toBe(true);
    expect(ok.application.verification.matched).toBe(true);
    expect(ok.application.verification.inspector).toBe("孙巡检");
    expect(ok.application.verifiedAt).toBeTruthy();

    // 已出发后重放开始不报错。
    const replay = await h.handovers.startSupplementary(application.id, {
      credential: saved.credential,
    });
    expect(replay.replayed).toBe(true);
  });

  it("未领取不能直接开始补采", async () => {
    const h = makeHarness();
    const saved = await seedConfirmed(h);
    const { application } = await h.handovers.createHandover({
      credential: saved.credential,
    });
    await expect(
      h.handovers.startSupplementary(application.id, { credential: saved.credential }),
    ).rejects.toThrow("先领取");
  });
});

describe("desk 补采交接：观察者撤销与回执", () => {
  it("已领取未出发时观察者可独立撤销，生成原领取人可见回执，观察仍可导出", async () => {
    const h = makeHarness();
    const saved = await seedConfirmed(h, "撤销测试点", "撤销后仍导出");
    const { application } = await h.handovers.createHandover({
      credential: saved.credential,
    });
    h.handovers.claim(application.id, { claimer: "周巡检" });

    const revoke = h.handovers.revoke(application.id, {
      reason: "降雨无法下田",
      by: "观察者小林",
    });
    expect(revoke.receipt.id).toMatch(/^RCP-/);
    expect(revoke.application.status).toBe(HANDOVER_STATUS.REVOKED);
    expect(revoke.application.revocationReceiptId).toBe(revoke.receipt.id);
    expect(revoke.receipt.claimerName).toBe("周巡检");
    expect(revoke.receipt.credential).toBe(saved.credential);
    expect(revoke.receipt.message).toContain("撤销回执");
    expect(revoke.receipt.message).toContain("周巡检");
    expect(revoke.receipt.message).toContain("可正常导出");

    // 回执持久化且可按领取人查到。
    expect(h.handovers.listReceipts()).toHaveLength(1);
    const zhouReceipts = h.handovers.receiptsForClaimer("周巡检");
    expect(zhouReceipts).toHaveLength(1);
    expect(h.handovers.receiptsForClaimer("外人")).toHaveLength(0);

    // 撤销幂等：重放返回同一回执。
    const replay = h.handovers.revoke(application.id);
    expect(replay.replayed).toBe(true);
    expect(replay.receipt.id).toBe(revoke.receipt.id);
    expect(h.handovers.listReceipts()).toHaveLength(1);

    // 已确认观察原样保留在本机日志，导出仍包含它。
    const rows = await h.log.all();
    expect(rows).toHaveLength(1);
    expect(rows[0].credential).toBe(saved.credential);
    const exported = await h.recovery.exportLog();
    expect(exported.rows).toHaveLength(1);
    expect(exported.rows[0].site).toBe("撤销测试点");

    // 已撤销申请不能再领取/开始。
    expectSyncThrow(
      () => h.handovers.claim(application.id, { claimer: "周巡检" }),
      { message: "已被观察者撤销" },
    );
    await expect(
      h.handovers.startSupplementary(application.id, { credential: saved.credential }),
    ).rejects.toThrow("已撤销");
  });

  it("待补采（未领取）不能撤销；已出发不能撤销", async () => {
    const h = makeHarness();
    const saved = await seedConfirmed(h);
    const { application: pending } = await h.handovers.createHandover({
      credential: saved.credential,
    });
    expect(() => h.handovers.revoke(pending.id)).toThrow("尚未被领取");

    h.handovers.claim(pending.id, { claimer: "吴巡检" });
    await h.handovers.startSupplementary(pending.id, { credential: saved.credential });
    expect(() => h.handovers.revoke(pending.id)).toThrow("已核对凭据并出发");
  });

  it("撤销后交给另一个复采人形成新申请；两次交接各有回执，原领取人各自可见", async () => {
    const h = makeHarness();
    const saved = await seedConfirmed(h, "复采交接点", "同一观察两人");

    const first = await h.handovers.createHandover({ credential: saved.credential });
    h.handovers.claim(first.application.id, { claimer: "原领取人甲" });
    const rev1 = h.handovers.revoke(first.application.id, { by: "观察者" });

    const second = await h.handovers.createHandover({ credential: saved.credential });
    expect(second.created).toBe(true);
    expect(second.application.id).not.toBe(first.application.id);
    h.handovers.claim(second.application.id, { claimer: "复采人乙" });
    const start = await h.handovers.startSupplementary(second.application.id, {
      credential: saved.credential,
    });
    expect(start.application.status).toBe(HANDOVER_STATUS.IN_PROGRESS);
    h.handovers.complete(second.application.id);
    expect(h.handovers.getApplication(second.application.id).status).toBe(
      HANDOVER_STATUS.COMPLETED,
    );

    // 甲的撤销回执仍在，且只属于第一次交接。
    const jia = h.handovers.receiptsForClaimer("原领取人甲");
    expect(jia).toHaveLength(1);
    expect(jia[0].applicationId).toBe(first.application.id);
    expect(rev1.receipt.id).toBe(jia[0].id);

    // 第二次交接没有撤销回执（已完成）。
    expect(h.handovers.listReceipts()).toHaveLength(1);
    const apps = h.handovers.listApplications();
    expect(apps.map((a) => a.status).sort()).toEqual(
      [HANDOVER_STATUS.REVOKED, HANDOVER_STATUS.COMPLETED].sort(),
    );

    // 观察始终只有一条正式记录且可导出。
    expect(await h.log.all()).toHaveLength(1);
    const exported = await h.recovery.exportLog();
    expect(exported.rows).toHaveLength(1);
  });
});
