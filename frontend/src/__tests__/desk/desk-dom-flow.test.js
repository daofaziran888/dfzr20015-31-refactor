import { describe, it, expect, beforeAll } from "vitest";
import {
  loadDeskDom,
  useFakeIndexedDB,
  stubDownloads,
  submitDeskForm,
  setInput,
  waitFor,
  flushMicrotasks,
} from "./helpers.js";

// 真实 index.html 标记 + 真实 main.js 装配，happy-dom 中跑完整点击流程。
describe("desk 页面 DOM 全流程", () => {
  beforeAll(async () => {
    loadDeskDom();
    useFakeIndexedDB();
    stubDownloads();
    await import("../../../public/desk/main.js");
    await waitFor(
      () => document.querySelector("#items")?.textContent?.includes("本机尚无观察记录"),
      { timeout: 4000 },
    );
  });

  it("正常填写→保存→日志与凭据回执→移交→领取→错凭据被拒→对凭据出发→完成", async () => {
    // 1) 填写并保存第一笔。
    setInput("site", "DOM 南坡样点");
    setInput("note", "DOM 自动化保存的观察笔记");
    submitDeskForm();

    await waitFor(() => document.querySelectorAll("#items article").length === 1, {
      timeout: 4000,
    });
    const firstArticle = document.querySelector("#items article");
    expect(firstArticle.textContent).toContain("DOM 南坡样点");
    expect(firstArticle.textContent).toContain("DOM 自动化保存的观察笔记");

    const credential = firstArticle.querySelector(".credential-code").textContent;
    expect(credential).toMatch(/^obs-/);

    const receipt = document.getElementById("commit-receipt");
    await waitFor(() => !receipt.hidden && receipt.textContent.includes("凭据核对一致"), {
      timeout: 4000,
    });

    // 2) 移交田间巡检补采。
    document.querySelector("#items .handover-btn").click();
    await waitFor(() => document.querySelectorAll("#handover-items .handover-card").length === 1, {
      timeout: 4000,
    });
    const card = () => document.querySelector("#handover-items .handover-card");
    await waitFor(() => card().dataset.status === "pending");
    expect(card().textContent).toContain("待补采");
    expect(card().querySelector(".credential-code").textContent).toBe(credential);

    // 3) 巡检员领取。
    card().querySelector('[data-role="claimer-name"]').value = "周巡检";
    card().querySelector('[data-action="handover-claim"]').click();
    await waitFor(() => card().dataset.status === "claimed", { timeout: 4000 });
    expect(card().textContent).toContain("周巡检");
    expect(card().textContent).toContain("已领取·待出发");

    // 4) 错误凭据核对被拒，状态停留 claimed。
    card().querySelector('[data-role="credential-check"]').value = "obs-not-the-right-one";
    card().querySelector('[data-action="handover-start"]').click();
    await waitFor(
      () => document.getElementById("status").textContent.includes("凭据核对失败"),
      { timeout: 4000 },
    );
    expect(document.getElementById("status").classList.contains("error")).toBe(true);
    await flushMicrotasks();
    expect(card().dataset.status).toBe("claimed");
    expect(card().querySelector('[data-action="handover-start"]')).toBeTruthy();

    // 5) 正确凭据核对通过并出发。
    card().querySelector('[data-role="credential-check"]').value = credential;
    card().querySelector('[data-action="handover-start"]').click();
    await waitFor(() => card().dataset.status === "in_progress", { timeout: 4000 });
    expect(card().textContent).toContain("凭据核对通过");

    // 6) 完成补采。
    card().querySelector('[data-action="handover-complete"]').click();
    await waitFor(() => card().dataset.status === "completed", { timeout: 4000 });
    expect(card().textContent).toContain("补采完成");
  });

  it("第二笔观察：领取后观察者撤销→回执对原领取人可见→再次移交形成新申请→导出两笔", async () => {
    // 7) 保存第二笔。
    setInput("site", "DOM 北沟样点");
    setInput("note", "第二笔用于撤销交接流程");
    submitDeskForm();
    await waitFor(() => document.querySelectorAll("#items article").length === 2, {
      timeout: 4000,
    });

    // 日志按时间倒序，第一条是最新的第二笔；移交它。
    const newestHandoverBtn = document.querySelector("#items article:first-child .handover-btn");
    expect(newestHandoverBtn.dataset.credential).not.toBe(
      document.querySelector("#items article:nth-child(2) .credential-code").textContent,
    );
    newestHandoverBtn.click();
    await waitFor(() => document.querySelectorAll("#handover-items .handover-card").length === 2, {
      timeout: 4000,
    });

    // 最新卡片（列表 unshift）是新的 pending 申请。
    const newestCard = () => document.querySelector("#handover-items .handover-card");
    await waitFor(() => newestCard().dataset.status === "pending");
    newestCard().querySelector('[data-role="claimer-name"]').value = "原领取人甲";
    newestCard().querySelector('[data-action="handover-claim"]').click();
    await waitFor(() => newestCard().dataset.status === "claimed", { timeout: 4000 });

    // 8) 观察者独立撤销。
    newestCard().querySelector('[data-role="revoke-reason"]').value = "临时降雨";
    newestCard().querySelector('[data-action="handover-revoke"]').click();
    await waitFor(() => newestCard().dataset.status === "revoked", { timeout: 4000 });
    await waitFor(() => newestCard().querySelector(".receipt-box"), { timeout: 4000 });
    expect(newestCard().textContent).toContain("撤销回执");
    expect(newestCard().textContent).toContain("原领取人甲");

    const receiptList = document.getElementById("receipt-items");
    await waitFor(() => receiptList.querySelectorAll("article").length === 1, { timeout: 4000 });
    expect(receiptList.textContent).toContain("撤销回执");
    expect(receiptList.textContent).toContain("原领取人甲");
    expect(receiptList.textContent).toContain("可正常导出");

    // 撤销后观察仍在日志（2 篇）。
    expect(document.querySelectorAll("#items article").length).toBe(2);

    // 9) 把同一观察交给另一个复采人 → 新申请卡片（共 3 张）。
    document.querySelector("#items article:first-child .handover-btn").click();
    await waitFor(() => document.querySelectorAll("#handover-items .handover-card").length === 3, {
      timeout: 4000,
    });
    const cards = document.querySelectorAll("#handover-items .handover-card");
    const ids = [...cards].map((c) => c.dataset.appId);
    expect(new Set(ids).size).toBe(3);
    const freshCard = document.querySelector("#handover-items .handover-card");
    expect(freshCard.dataset.status).toBe("pending");
    expect(freshCard.textContent).toContain("待补采");

    // 10) 导出：两笔正式观察都在。
    document.getElementById("export").click();
    await waitFor(() => document.getElementById("status").textContent.includes("已导出 2 笔"), {
      timeout: 4000,
    });
    expect(document.getElementById("status").textContent).toContain("field-notebook.json");

    // 页面暴露的同一服务实例状态与 UI 一致。
    const desk = globalThis.fieldDesk;
    expect(desk).toBeTruthy();
    expect(await desk.workbench.log.all()).toHaveLength(2);
    expect(desk.handovers.listApplications()).toHaveLength(3);
    expect(desk.handovers.listReceipts()).toHaveLength(1);
  });
});
