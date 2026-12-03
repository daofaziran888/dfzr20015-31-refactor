import { describe, it, expect, beforeAll } from "vitest";
import {
  loadDeskDom,
  useFakeIndexedDB,
  stubDownloads,
  waitFor,
} from "./helpers.js";
import { createObservationLog } from "../../../public/desk/store.js";

// 中断点 B：正式记录成功、清空草稿失败。重开后恢复页识别“已可导出”，
// 导出入口仍能对照这次保存结果；残留卡片的“收拢草稿”按钮也走共用处理。
describe("desk 恢复页面 · 正式存储后清空草稿前中断", () => {
  const credential = "obs-dom-committed-0001";
  const draftId = "dom-draft-committed-1";

  beforeAll(async () => {
    loadDeskDom();
    const indexedDB = useFakeIndexedDB();
    stubDownloads();

    // 先把正式记录写进 IndexedDB（与页面默认同一个 fake 库名）。
    const seedLog = createObservationLog({ indexedDB });
    await seedLog.put({
      id: draftId,
      site: "正式已写中断点",
      note: "日志里已有这条，草稿清空失败",
      point: { lat: 32.5, lon: 119.5, accuracy: 6 },
      created: new Date().toISOString(),
      credential,
    });

    // 检查点与带凭据的旧草稿都还在（清空草稿失败现场）。
    globalThis.localStorage.setItem(
      "field-notebook-commit-v1",
      JSON.stringify({
        credential,
        draftId,
        row: {
          id: draftId,
          site: "正式已写中断点",
          note: "日志里已有这条，草稿清空失败",
          point: { lat: 32.5, lon: 119.5, accuracy: 6 },
          created: new Date().toISOString(),
          credential,
        },
        startedAt: new Date().toISOString(),
        stage: "official-written",
      }),
    );
    globalThis.localStorage.setItem(
      "field-notebook-draft",
      JSON.stringify({
        id: draftId,
        site: "正式已写中断点",
        note: "日志里已有这条，草稿清空失败",
        point: { lat: 32.5, lon: 119.5, accuracy: 6 },
        commitCredential: credential,
      }),
    );

    await import("../../../public/desk/main.js");
    await waitFor(
      () => document.querySelectorAll("#items article").length === 1,
      { timeout: 5000 },
    );
  });

  it("重开即对照凭据：恢复页显示“已可导出”回执，日志可导出且不产生新草稿", async () => {
    const section = document.getElementById("recovery-section");
    await waitFor(() => !section.hidden, { timeout: 4000 });
    expect(section.textContent).toContain("已可导出");
    expect(section.textContent).toContain(credential);
    expect(section.textContent).toContain("可导出");

    // 日志列表已有正式记录，且带移交按钮。
    const article = document.querySelector("#items article");
    expect(article.textContent).toContain("正式已写中断点");
    expect(article.querySelector(".credential-code").textContent).toBe(credential);
    expect(article.querySelector(".handover-btn")).toBeTruthy();

    // 点导出：下载内容是兼容数组，且状态说明导出笔数。
    document.getElementById("export").click();
    await waitFor(() => document.getElementById("status").textContent.includes("已导出 1 笔"), {
      timeout: 4000,
    });

    const desk = globalThis.fieldDesk;
    const exported = await desk.workbench.exportLog();
    expect(exported.rows).toHaveLength(1);
    expect(exported.rows[0].credential).toBe(credential);

    // 启动恢复已自动收拢：检查点清除、草稿换新，但通知保留在恢复页。
    expect(globalThis.localStorage.getItem("field-notebook-commit-v1")).toBeNull();
    expect(document.getElementById("recovery-items").textContent).toContain(credential);
    expect(desk.workbench.notices.some((n) => n.credential === credential)).toBe(true);
  });

  it("残留的 committed-stuck 卡片点“核对凭据并收拢草稿”可完成收尾", async () => {
    const desk = globalThis.fieldDesk;
    const stuckCredential = "obs-dom-stuck-manual-1";
    const stuckId = "dom-draft-stuck-manual";
    await desk.workbench.log.put({
      id: stuckId,
      site: "手动收拢点",
      note: "模拟卡片仍在的现场",
      point: null,
      created: new Date().toISOString(),
      credential: stuckCredential,
    });
    desk.workbench.commits.save({
      credential: stuckCredential,
      draftId: stuckId,
      row: { id: stuckId, site: "手动收拢点", note: "模拟卡片仍在的现场", point: null },
      stage: "official-written",
    });

    await desk.refreshAll();
    const card = await waitFor(() => {
      const c = document.querySelector(
        `#recovery-items .recovery-card[data-credential="${stuckCredential}"]`,
      );
      return c && c.dataset.state === "committed-stuck" ? c : null;
    });
    expect(card.textContent).toContain("已可导出");

    card.querySelector('[data-action="finish-commit"]').click();
    await waitFor(
      () => document.getElementById("status").textContent.includes("凭据核对一致"),
      { timeout: 4000 },
    );
    await waitFor(() => desk.workbench.commits.load() === null, { timeout: 4000 });
    expect(desk.workbench.notices.some((n) => n.credential === stuckCredential)).toBe(true);

    // 日志共两条，均可导出。
    const exported = await desk.workbench.exportLog();
    expect(exported.rows.map((r) => r.credential).sort()).toEqual(
      [credential, stuckCredential].sort(),
    );
  });
});
