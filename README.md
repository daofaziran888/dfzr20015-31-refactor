# 田间巡检记录助手

农技员在田间进行作物长势巡检、病虫害调查和农事记录，支持离线拍摄、GPS定位标记和恢复草稿，返回工作站后同步上传巡检成果。

界面使用 Vue 3 + Vite + TypeScript。业务数据由
`frontend/src/data/` 下的本地数据层提供：首次打开用示例数据播种，之后的登记、筛选与状态流转
结果都持久化在浏览器 `localStorage` 里，刷新或重开浏览器都还在。dev server 已关掉自动打开页面，
启动后按终端打印的地址手工打开。

## 目录结构

```text
.
├── frontend/                 Vue 3 + Vite + TypeScript 前端（唯一运行单元）
│   ├── src/views/WorkbenchView.vue|tsx  全部模块共享工作台
│   ├── src/domain/           每个模块独立数据计算与状态逻辑
│   ├── src/api/local-service.ts   本地数据服务：列表、筛选、动作流转、导出
│   ├── src/data/             模块元数据 / 示例数据 / localStorage 持久化
│   └── vite.config.ts        dev server 配置（open: false，无 /api 代理）
├── .gitignore
└── docker-compose.yml
```

## 启动

```bash
cd frontend
npm ci
npm run dev
```

前端默认监听 `http://127.0.0.1:5173/`，dev server 不会自动打开浏览器，需要自己访问。

生产构建：

```bash
cd frontend
npm run build
```

## 业务模块

| 模块 | 目录 | 业务对象 | 主要字段 |
| --- | --- | --- | --- |
| 地块档案 | `plot` | 地块 | 地块编号、种植作物、播种日期 |
| 田间巡检 | `inspection` | 巡检记录 | 巡检日期、作物阶段、长势评分 |
| 病虫害记录 | `pest` | 虫害记录 | 发现日期、病虫种类、发生程度 |
| 植保措施 | `treatment` | 防治记录 | 药剂名称、施药用量、施用日期 |
| 施肥管理 | `fertilizer` | 施肥记录 | 肥料名称、施肥方式、用量公斤 |
| 灌溉记录 | `irrigation` | 浇灌记录 | 灌溉方式、水量立方、灌溉日期 |
| 生长监测 | `growth` | 监测数据 | 株高厘米、叶片数量、果穗状态 |
| 播种记录 | `sowing` | 播种档案 | 种子品种、播种方式、播种密度 |
| 土壤检测 | `soil` | 检测报告 | 取样地点、pH值、有机质 |
| 收割测产 | `harvest` | 测产记录 | 地块编号、理论亩产、实际亩产 |
| 离线草稿 | `draft` | 草稿箱 | 草稿类型、创建时间、最后编辑 |
| 同步队列 | `sync_queue` | 待同步 | 记录类型、数据大小、创建时间 |
| 设备管理 | `equipment` | 设备档案 | 设备名称、设备型号、购置日期 |
| 任务派发 | `task_assign` | 巡检任务 | 任务内容、执行人员、截止日期 |
| GPS标点 | `marker` | 坐标标记 | 经度坐标、纬度坐标、标记描述 |
| 影像相册 | `photo_album` | 照片记录 | 拍摄时间、拍摄地点、影像描述 |
| 总结报告 | `report` | 巡检报告 | 报告周期、覆盖地块、问题汇总 |
| 离线缓存 | `offline_cache` | 缓存数据 | 数据模块、缓存时间、数据大小 |

## 约定

- 所有模块共享 `frontend/src/views/WorkbenchView.vue|tsx`，读写统一走
  `frontend/src/api/local-service.ts`。
- 字段、状态、动作与流转目标集中在 `frontend/src/data/modules.ts`；示例数据在
  `frontend/src/data/seed.ts`。
- 状态流转由 `local-service.ts` 统一落盘，模块级字段校验和动作规则在
  `frontend/src/domain/<模块>.ts`，共享页面不写业务判断。
- 想回到初始数据：清掉浏览器里 `field-patrol:entries` 这一项，或调用 `resetModule(模块)`。

## 工作台使用

移动入口 /desk/index.html（Vue 首页会自动跳转过去）。使用 HTTPS 或 localhost 首次在线打开。草稿存于 localStorage，确认的日志存于 IndexedDB（库 `field-notebook-v1` / store `observations`，与旧版一致）。支持定位、离线重开及 JSON 导出，数据按设备及站点保留。

### 手机工作台保存边界（public/desk/）

`public/desk/` 是不经过 Vue 打包的原生 ESM 页面，Service Worker 预缓存同目录模块：

| 文件 | 职责 |
| --- | --- |
| `store.js` | 本机读写边界：旧版草稿键 `field-notebook-draft`、提交检查点键 `field-notebook-commit-v1`、补采交接键 `field-notebook-handover-v1`，以及旧版 IndexedDB 观察日志仓库（字段 `id/site/note/point/created` 保持兼容） |
| `submission.js` | **共用的观察提交状态判断 `judgeCommit()`** 与 `SubmissionService`：凭据（`credential`）贯穿检查点与正式记录；保存按“检查点落盘 → IndexedDB 正式写入 → 清空草稿”的顺序，可在正式存储前后中断后凭凭据恢复/核对；`exportLog()` 按凭据排除在途草稿 |
| `handover.js` | 田间巡检补采交接：移交已确认观察、领取、开始前核对提交凭据、观察者撤销与撤销回执、requestId/活跃申请幂等、撤销后再交生成新申请 |
| `client.js` / `main.js` / `index.html` / `desk.css` / `sw.js` | DOM 辅助、页面装配与渲染、界面、样式、离线缓存 |

关键约定：

- 同一次保存生成一个观察提交凭据；保存后回执与日志行都展示完整凭据，可用 `window.fieldDesk.workbench.judgeCredential(credential)` 核对完成结果。
- 中断在正式存储**之前**：重开恢复页判定“仍待提交”，表单回填原草稿，点“继续保存这笔观察”沿用同一凭据写入，不产生重复记录。
- 中断在正式存储**之后、清空草稿之前**（或清空失败）：重开凭凭据在日志核对到正式记录，判定“已可导出”并自动收拢草稿；已入日志的观察不会再变成可另存的新草稿。
- 导出仍是观察记录 JSON 数组（`field-notebook.json`），旧字段不变，凭据等为追加字段；在途草稿按凭据排除。
- 补采申请状态：`待补采 → 已领取·待出发 → 补采中（凭据核对通过）→ 补采完成`；仅“已领取·待出发”可由观察者撤销，撤销生成原领取人可见的回执；恢复中的观察不可领用。
- 工作台逻辑测试：`cd frontend && npm test`（`src/__tests__/desk/` 覆盖提交中断、导出边界、交接幂等/撤销与真实 DOM 装配）。
