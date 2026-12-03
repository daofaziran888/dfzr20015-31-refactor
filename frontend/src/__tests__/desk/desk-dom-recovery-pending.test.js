import { describe, it, expect, beforeAll } from "vitest";
import {
  loadDeskDom,
  useFakeIndexedDB,
  waitFor,
} from "./helpers.js";

// 中断点 A：正式记录还没写时手机锁屏。重开页面后恢复卡片 + 原草稿回填 + 继续按钮。
describe("desk 恢复页面 · 正式存储前中断", () => {
  const credential = "obs-dom-pending-0001";

  beforeAll(async () => {
    loadDeskDom();
    useFakeIndexedDB();

    const row = {
      id: "dom-draft-pending-1",
      site: "恢复前中断点",
      note: "正式存储前锁屏，笔记内容必须保留",
      point: { lat: 31.12345, lon: 121.23456, accuracy: 8 },
      created: new Date().toISOString(),
      credential,
    };
    // 只落提交检查点与旧草稿，IndexDB 中没有正式记录。
    globalThis.localStorage.setItem(
      "field-notebook-commit-v1",
      JSON.stringify({
        credential,
        draftId: row.id,
        row,
        startedAt: row.created,
        stage: "checkpoint",
      }),
    );
    globalThis.localStorage.setItem(
      "field-notebook-draft",
      JSON.stringify({
        id: row.id,
        site: row.site,
        note: row.note,
        point: row.point,
        commitCredential: credential,
        savedAt: row.created,
      }),
    );

    await import("../../../public/desk/main.js");
    await waitFor(
      () => !document.getElementById("recovery-section").hidden,
      { timeout: 4000 },
    );
  });

  it("恢复页解释“仍待提交”、回填原草稿，点继续后凭同一凭据完成且不重复", async () => {
    const section = document.getElementById("recovery-section");
    const card = section.querySelector(".recovery-card");
    expect(card.dataset.state).toBe("awaiting-official");
    expect(card.textContent).toContain("仍待提交");
    expect(card.textContent).toContain(credential);
    expect(card.textContent).toContain("同一凭据");

    // 原草稿内容回到表单。
    expect(document.getElementById("site").value).toBe("恢复前中断点");
    expect(document.getElementById("note").value).toBe(
      "正式存储前锁屏，笔记内容必须保留",
    );
    expect(document.getElementById("location").textContent).toContain("31.12345");

    // 点击恢复卡片上的“继续保存这笔观察”。
    card.querySelector('[data-action="resume-submit"]').click();

    await waitFor(() => document.querySelectorAll("#items article").length === 1, {
      timeout: 5000,
    });
    await waitFor(() => document.getElementById("recovery-section").hidden === true, {
      timeout: 5000,
    });

    const article = document.querySelector("#items article");
    expect(article.textContent).toContain("恢复前中断点");
    expect(article.querySelector(".credential-code").textContent).toBe(credential);

    // 提交凭据回执显示核对一致。
    const receipt = document.getElementById("commit-receipt");
    await waitFor(() => receipt.textContent.includes("凭据核对一致"), { timeout: 4000 });

    // 存储边界状态：检查点清除、草稿换新、日志仅一条且凭据相同。
    expect(globalThis.localStorage.getItem("field-notebook-commit-v1")).toBeNull();
    const freshDraft = JSON.parse(
      globalThis.localStorage.getItem("field-notebook-draft"),
    );
    expect(freshDraft.site).toBe("");
    expect(freshDraft.commitCredential).toBeUndefined();

    const desk = globalThis.fieldDesk;
    const rows = await desk.workbench.log.all();
    expect(rows).toHaveLength(1);
    expect(rows[0].credential).toBe(credential);
    expect(desk.workbench.notices).toHaveLength(0);
  });
});
