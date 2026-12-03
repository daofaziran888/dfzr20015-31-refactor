import { $, notify, action, list, onAction, downloadJson, coordinates } from "./client.js";
import { SubmissionService, judgeCommit, COMMIT_STATE } from "./submission.js";
import { HandoverService, HANDOVER_STATUS_LABEL } from "./handover.js";

// ---- 装配：真实浏览器存储；逻辑模块均可独立注入存储做中断/重开测试 ----
const workbench = new SubmissionService();
const handovers = new HandoverService({
  log: workbench.log,
  recovery: workbench,
});

// 供浏览器自动化 / 控制台核对：同一套服务实例就是页面的读写边界，
// judgeCommit 是恢复页面、导出日志、补采领用共用的提交状态判断。
globalThis.fieldDesk = {
  workbench,
  handovers,
  SubmissionService,
  HandoverService,
  judgeCommit,
  COMMIT_STATE,
  HANDOVER_STATUS_LABEL,
  refreshAll,
};

// ---- 表单与草稿（保持旧版填写 / 定位行为）----
$("site").value = workbench.draft.site || "";
$("note").value = workbench.draft.note || "";
$("location").textContent = coordinates(workbench.draft.point);

$("form").addEventListener("input", () => {
  workbench.editDraft({ site: $("site").value, note: $("note").value });
});
window.addEventListener("pagehide", () => {
  workbench.editDraft({ site: $("site").value, note: $("note").value });
});

action($("locate"), "click", async () => {
  if (!navigator.geolocation)
    throw new Error("此设备无法定位，可以手工填写点位");
  const activeDraft = workbench.draft;
  const pos = await new Promise((resolve, reject) =>
    navigator.geolocation.getCurrentPosition(resolve, reject, {
      timeout: 10000,
      enableHighAccuracy: true,
    }),
  );
  // 定位期间草稿已被新保存替换，则丢弃这次过期定位（与旧版守卫一致）。
  if (activeDraft !== workbench.draft) return;
  workbench.setLocation({
    lat: pos.coords.latitude,
    lon: pos.coords.longitude,
    accuracy: pos.coords.accuracy,
  });
  $("location").textContent = coordinates(workbench.draft.point);
  notify("定位已加入草稿");
});

// ---- 本机日志列表 ----
function renderLog(records) {
  list(
    records,
    (el, row) => {
      const title = document.createElement("strong");
      title.textContent = row.site;
      const text = document.createElement("p");
      text.textContent = row.note;
      const meta = document.createElement("small");
      meta.textContent = `${new Date(row.created).toLocaleString()} · ${coordinates(row.point)}`;

      const credential = row.credential || row.id;
      const credLine = document.createElement("small");
      credLine.className = "credential-line";
      credLine.append(document.createTextNode("观察提交凭据："));
      const code = document.createElement("code");
      code.className = "credential-code";
      code.textContent = credential;
      code.dataset.credential = credential;
      credLine.append(code);

      const actions = document.createElement("div");
      actions.className = "row-actions";
      const handBtn = document.createElement("button");
      handBtn.type = "button";
      handBtn.className = "secondary handover-btn";
      handBtn.dataset.action = "handover";
      handBtn.dataset.credential = credential;
      handBtn.textContent = "移交田间巡检补采";
      actions.append(handBtn);

      el.append(title, text, meta, credLine, actions);
    },
    "本机尚无观察记录。",
  );
}

async function refreshLog() {
  renderLog(await workbench.log.all());
}

// ---- 保存凭据回执（同次保存可凭凭据核对完成结果）----
async function showCommitReceipt(result) {
  const box = $("commit-receipt");
  box.hidden = false;
  box.replaceChildren();

  const badgeEl = document.createElement("b");
  badgeEl.textContent = result.partial ? "部分完成（正式记录已入日志）" : "保存完成";
  box.append(badgeEl, document.createTextNode("　观察提交凭据："));

  const code = document.createElement("code");
  code.className = "credential-code";
  code.textContent = result.credential;
  code.dataset.credential = result.credential;
  box.append(code);

  try {
    const judged = await workbench.judgeCredential(result.credential);
    const verified = !!judged.record;
    const check = document.createElement("span");
    check.className = "card-meta";
    check.textContent = verified
      ? "　凭据核对一致：正式记录已在本机日志，可导出、可办理补采。"
      : "　凭据尚未核对到正式记录，已进入恢复流程。";
    box.append(check);
  } catch {
    /* 回执展示不阻断主流程 */
  }
}

// ---- 恢复页面 ----
function statusBadge(label, kind) {
  const span = document.createElement("span");
  span.className = `badge ${kind}`;
  span.textContent = label;
  return span;
}

function credentialCode(credential) {
  const code = document.createElement("code");
  code.className = "credential-code";
  code.textContent = credential;
  code.dataset.credential = credential;
  return code;
}

function renderRecoveryCard(item, kind) {
  const verdict = item.verdict;
  const checkpoint = item.checkpoint || {};
  const row = checkpoint.row || {};
  const card = document.createElement("article");
  card.className = `recovery-card ${kind === "pending" ? "pending" : "committed"}`;
  card.dataset.credential = verdict.credential || "";
  card.dataset.state = verdict.state;

  const head = document.createElement("div");
  head.className = "card-title";
  head.append(statusBadge(verdict.shortLabel, kind === "pending" ? "pending" : "ok"));
  const title = document.createElement("strong");
  title.textContent = `${kind === "pending" ? "正在写的观察" : "中断的保存"}：${row.site || "未命名点位"}`;
  head.append(title);

  const explanation = document.createElement("p");
  explanation.className = "card-meta";
  explanation.textContent = verdict.explanation;

  const content = document.createElement("p");
  content.textContent = row.note || "";

  const credLine = document.createElement("small");
  credLine.className = "credential-line";
  credLine.append(document.createTextNode("观察提交凭据："), credentialCode(verdict.credential || ""));

  const actions = document.createElement("div");
  actions.className = "card-actions";
  if (kind === "pending") {
    const resume = document.createElement("button");
    resume.type = "button";
    resume.dataset.action = "resume-submit";
    resume.textContent = "继续保存这笔观察";
    const recheck = document.createElement("button");
    recheck.type = "button";
    recheck.className = "secondary";
    recheck.dataset.action = "recheck-recovery";
    recheck.textContent = "重新核对凭据";
    actions.append(resume, recheck);
  } else {
    const finish = document.createElement("button");
    finish.type = "button";
    finish.dataset.action = "finish-commit";
    finish.textContent = "核对凭据并收拢草稿";
    const recheck = document.createElement("button");
    recheck.type = "button";
    recheck.className = "secondary";
    recheck.dataset.action = "recheck-recovery";
    recheck.textContent = "重新核对凭据";
    actions.append(finish, recheck);
  }

  card.append(head, explanation, content, credLine, actions);
  return card;
}

function renderNoticeCard(notice) {
  const card = document.createElement("article");
  card.className = "recovery-card committed";
  card.dataset.credential = notice.credential || "";
  card.dataset.state = COMMIT_STATE.COMMITTED;

  const head = document.createElement("div");
  head.className = "card-title";
  head.append(statusBadge("已可导出", "ok"));
  const title = document.createElement("strong");
  title.textContent = `本次打开已对照保存结果：${notice.site || "未命名点位"}`;
  head.append(title);

  const msg = document.createElement("p");
  msg.className = "card-meta";
  msg.textContent = notice.message;

  const credLine = document.createElement("small");
  credLine.className = "credential-line";
  credLine.append(document.createTextNode("观察提交凭据："), credentialCode(notice.credential || ""));

  const actions = document.createElement("div");
  actions.className = "card-actions";
  const viewLog = document.createElement("button");
  viewLog.type = "button";
  viewLog.className = "secondary";
  viewLog.dataset.action = "view-log";
  viewLog.textContent = "在本机日志中查看";
  const dismiss = document.createElement("button");
  dismiss.type = "button";
  dismiss.className = "secondary";
  dismiss.dataset.action = "dismiss-notice";
  dismiss.textContent = "知道了";
  actions.append(viewLog, dismiss);

  card.append(head, msg, credLine, actions);
  return card;
}

function renderRecovery(view) {
  const section = $("recovery-section");
  const host = $("recovery-items");
  host.replaceChildren();

  const cards = [];
  for (const item of view.pending || []) cards.push(renderRecoveryCard(item, "pending"));
  for (const item of view.stuck || []) cards.push(renderRecoveryCard(item, "stuck"));
  for (const notice of view.notices || []) cards.push(renderNoticeCard(notice));

  section.hidden = cards.length === 0;
  host.replaceChildren(...cards);
}

async function refreshRecovery() {
  const report = await workbench.inspectRecovery();
  renderRecovery({
    pending: report.items.filter((i) => i.verdict.pending),
    stuck: report.items.filter((i) => i.verdict.state === COMMIT_STATE.COMMITTED_STUCK),
    notices: workbench.notices,
  });
}

// ---- 补采交接 ----
function renderHandoverCard(app) {
  const card = document.createElement("article");
  card.className = "handover-card";
  card.dataset.appId = app.id;
  card.dataset.status = app.status;

  const head = document.createElement("div");
  head.className = "card-title";
  const badgeKind =
    app.status === "revoked" ? "danger"
    : app.status === "in_progress" || app.status === "completed" ? "ok"
    : "pending";
  head.append(statusBadge(HANDOVER_STATUS_LABEL[app.status] || app.status, badgeKind));
  const title = document.createElement("strong");
  title.textContent = app.site || "未命名点位";
  head.append(title);

  const meta = document.createElement("p");
  meta.className = "card-meta";
  meta.textContent = `申请号 ${app.id} · 移交时间 ${new Date(app.createdAt).toLocaleString()}`;

  const credLine = document.createElement("small");
  credLine.className = "credential-line";
  credLine.append(document.createTextNode("观察提交凭据："), credentialCode(app.credential));

  const info = document.createElement("p");
  info.className = "card-meta";
  const infoParts = [];
  if (app.claimer?.name) infoParts.push(`领取人：${app.claimer.name}`);
  if (app.claimedAt) infoParts.push(`领取时间：${new Date(app.claimedAt).toLocaleString()}`);
  if (app.credentialChecked) infoParts.push(`凭据核对通过：${new Date(app.verifiedAt).toLocaleString()}`);
  if (app.status === "revoked") infoParts.push(`撤销时间：${new Date(app.revokedAt).toLocaleString()}`);
  info.textContent = infoParts.join(" · ");

  card.append(head, meta, credLine, info);

  const actions = document.createElement("div");
  actions.className = "card-actions";

  if (app.status === "pending") {
    const nameInput = document.createElement("input");
    nameInput.type = "text";
    nameInput.dataset.role = "claimer-name";
    nameInput.maxLength = 40;
    nameInput.placeholder = "巡检员姓名/工号（可选，默认田间巡检员）";
    const claimBtn = document.createElement("button");
    claimBtn.type = "button";
    claimBtn.dataset.action = "handover-claim";
    claimBtn.textContent = "巡检员领取";
    actions.append(nameInput, claimBtn);
  } else if (app.status === "claimed") {
    const credInput = document.createElement("input");
    credInput.type = "text";
    credInput.dataset.role = "credential-check";
    credInput.autocomplete = "off";
    credInput.placeholder = "核对观察提交凭据（粘贴或扫码录入）";
    const startBtn = document.createElement("button");
    startBtn.type = "button";
    startBtn.dataset.action = "handover-start";
    startBtn.textContent = "核对凭据并开始补采";
    const revokeBtn = document.createElement("button");
    revokeBtn.type = "button";
    revokeBtn.className = "danger";
    revokeBtn.dataset.action = "handover-revoke";
    revokeBtn.textContent = "观察者撤销交接";
    const reasonInput = document.createElement("input");
    reasonInput.type = "text";
    reasonInput.dataset.role = "revoke-reason";
    reasonInput.maxLength = 120;
    reasonInput.placeholder = "撤销原因（可选）";
    actions.append(credInput, startBtn, revokeBtn, reasonInput);
  } else if (app.status === "in_progress") {
    const completeBtn = document.createElement("button");
    completeBtn.type = "button";
    completeBtn.dataset.action = "handover-complete";
    completeBtn.textContent = "完成补采";
    actions.append(completeBtn);
  }

  card.append(actions);

  if (app.status === "revoked" && app.revocationReceiptId) {
    const receipt = handovers.getReceipt(app.revocationReceiptId);
    const box = document.createElement("div");
    box.className = "receipt-box";
    const rTitle = document.createElement("strong");
    rTitle.textContent = `撤销回执 ${app.revocationReceiptId}`;
    const rMsg = document.createElement("p");
    rMsg.textContent = receipt?.message || "交接已撤销，原领取人可见此回执。";
    const rMeta = document.createElement("small");
    rMeta.className = "card-meta";
    rMeta.textContent = receipt
      ? `原领取人：${receipt.claimerName} · ${new Date(receipt.at).toLocaleString()}`
      : "";
    box.append(rTitle, rMsg, rMeta);
    card.append(box);
  }

  return card;
}

function renderReceipts() {
  const host = $("receipt-items");
  host.replaceChildren();
  const receipts = handovers.listReceipts();
  if (!receipts.length) {
    const empty = document.createElement("p");
    empty.className = "hint";
    empty.textContent = "暂无撤销回执。";
    host.append(empty);
    return;
  }
  for (const receipt of receipts) {
    const art = document.createElement("article");
    const title = document.createElement("strong");
    title.textContent = `撤销回执 ${receipt.id}`;
    const meta = document.createElement("small");
    meta.className = "card-meta";
    meta.textContent =
      `${new Date(receipt.at).toLocaleString()} · 交接 ${receipt.applicationId} · 原领取人 ${receipt.claimerName}`;
    const msg = document.createElement("p");
    msg.textContent = receipt.message;
    const credLine = document.createElement("small");
    credLine.className = "credential-line";
    credLine.append(
      document.createTextNode("观察提交凭据："),
      credentialCode(receipt.credential),
    );
    art.append(title, meta, msg, credLine);
    host.append(art);
  }
}

function renderHandovers() {
  const host = $("handover-items");
  host.replaceChildren();
  const apps = handovers.listApplications();
  if (!apps.length) {
    const empty = document.createElement("p");
    empty.className = "hint";
    empty.textContent = "还没有补采交接。在「本机日志」的观察记录上点击「移交田间巡检补采」。";
    host.append(empty);
  } else {
    for (const app of apps) host.append(renderHandoverCard(app));
  }
  renderReceipts();
}

async function refreshAll() {
  await refreshLog();
  await refreshRecovery();
  renderHandovers();
}

// ---- 保存主流程（正常填写 / 定位 / 保存行为保持旧版）----
let formBusy = false;
async function submitForm() {
  if (formBusy || workbench.saving) return;
  formBusy = true;
  try {
    const result = await workbench.submitObservation({
      site: $("site").value,
      note: $("note").value,
      point: workbench.draft.point ?? null,
    });
    $("site").value = "";
    $("note").value = "";
    $("location").textContent = coordinates(null);
    await showCommitReceipt(result);
    await refreshAll();
    notify(result.message, result.partial === true);
  } catch (err) {
    notify(err.message, true);
  } finally {
    formBusy = false;
  }
}
action($("form"), "submit", submitForm);

// ---- 导出：数据边界按凭据排除在途草稿，下载格式与旧版一致 ----
action($("export"), "click", async () => {
  const result = await workbench.exportLog();
  downloadJson(result.filename, result.rows);
  await refreshRecovery();
  renderHandovers();
  const parts = [`已导出 ${result.rows.length} 笔本机观察（${result.filename}）`];
  if (result.excluded.length) {
    parts.push(`按观察提交凭据排除 ${result.excluded.length} 笔在途草稿`);
  }
  if (result.reconciledCommitted.length) {
    parts.push(`对照凭据确认 ${result.reconciledCommitted.length} 笔中断保存`);
  }
  notify(parts.join("；"));
});

// ---- 恢复区动作委托 ----
onAction($("recovery-items"), "[data-action]", async (button) => {
  const actionName = button.dataset.action;
  const card = button.closest(".recovery-card");
  const credential = card?.dataset.credential || "";

  if (actionName === "resume-submit") {
    await submitForm();
    return;
  }
  if (actionName === "recheck-recovery") {
    await refreshRecovery();
    notify("已按观察提交凭据重新核对恢复状态");
    return;
  }
  if (actionName === "finish-commit") {
    const r = await workbench.finalizeCommitted(credential);
    notify(`凭据核对一致：${r.record.site || "该观察"}已可导出，草稿已收拢`);
    await refreshAll();
    return;
  }
  if (actionName === "view-log") {
    await refreshLog();
    $("items").scrollIntoView({ behavior: "smooth", block: "start" });
    return;
  }
  if (actionName === "dismiss-notice") {
    const idx = workbench.notices.findIndex((n) => n.credential === credential);
    if (idx >= 0) workbench.notices.splice(idx, 1);
    renderRecovery({
      pending: workbench.recoveryReport.items.filter((i) => i.verdict.pending),
      stuck: workbench.recoveryReport.items.filter(
        (i) => i.verdict.state === COMMIT_STATE.COMMITTED_STUCK,
      ),
      notices: workbench.notices,
    });
  }
});

// ---- 日志行：移交补采 ----
onAction($("items"), ".handover-btn", async (button) => {
  const credential = button.dataset.credential;
  const result = await handovers.createHandover({ credential });
  if (result.created) {
    notify(`已移交田间巡检补采：申请 ${result.application.id}（待补采）`);
  } else if (result.replayed) {
    notify(`同一次申请重放：仍只保留 ${result.application.id} 一个待补采事项`);
  } else {
    notify(
      `该观察已有活跃交接 ${result.application.id}（${
        HANDOVER_STATUS_LABEL[result.application.status]
      }），未重复创建`,
    );
  }
  renderHandovers();
});

// ---- 交接卡片动作 ----
onAction($("handover-items"), "[data-action]", async (button) => {
  const card = button.closest("[data-app-id]");
  const appId = card?.dataset.appId;
  const actionName = button.dataset.action;

  if (actionName === "handover-claim") {
    const claimer = card.querySelector('[data-role="claimer-name"]')?.value || "";
    const r = handovers.claim(appId, { claimer });
    notify(
      r.replayed
        ? "领取已记录（重放未重复生成）"
        : `巡检员 ${r.application.claimer.name} 已领取，事项状态：已领取·待出发`,
    );
  } else if (actionName === "handover-start") {
    const credential = card.querySelector('[data-role="credential-check"]')?.value || "";
    await handovers.startSupplementary(appId, { credential });
    notify("观察提交凭据核对通过，巡检员已开始补采");
  } else if (actionName === "handover-revoke") {
    const reason = card.querySelector('[data-role="revoke-reason"]')?.value || "";
    const r = handovers.revoke(appId, { reason });
    notify(`已独立撤销交接；撤销回执 ${r.receipt.id} 已生成，原领取人可在回执区查看`);
  } else if (actionName === "handover-complete") {
    handovers.complete(appId);
    notify("补采事项已完成");
  }
  renderHandovers();
});

action($("recovery-refresh"), "click", async () => {
  await refreshRecovery();
  notify("恢复状态已重新核对");
});
action($("handover-refresh"), "click", () => {
  renderHandovers();
  notify("交接列表已刷新");
});

// ---- 启动：先恢复核对，再渲染日志与交接 ----
async function boot() {
  const restored = await workbench.restoreOnOpen();
  // 恢复可能把原草稿内容灌回 workbench.draft；否则沿用旧版草稿恢复结果。
  $("site").value = workbench.draft.site || "";
  $("note").value = workbench.draft.note || "";
  $("location").textContent = coordinates(workbench.draft.point);

  const report = await workbench.inspectRecovery();
  renderRecovery({
    pending: report.items.filter((i) => i.verdict.pending),
    stuck: report.items.filter((i) => i.verdict.state === COMMIT_STATE.COMMITTED_STUCK),
    notices: workbench.notices.length ? workbench.notices : restored.notices,
  });
  await refreshLog();
  renderHandovers();

  if (restored.pending.length) {
    notify(`检测到 ${restored.pending.length} 笔保存中断且正式记录未写入，已恢复原草稿，可继续保存`);
  } else if (workbench.notices.length) {
    notify("已对照观察提交凭据确认上次中断的保存，记录可导出，草稿已收拢");
  }
}

boot().catch((err) => notify(err?.message || "工作台初始化失败", true));

if (navigator.serviceWorker?.register)
  navigator.serviceWorker
    .register("./sw.js")
    .catch(() => notify("离线启动未就绪，请联网重开一次", true));
