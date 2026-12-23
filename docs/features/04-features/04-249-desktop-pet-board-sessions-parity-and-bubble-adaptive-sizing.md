# 4.249 桌面萌宠任务态势与总控台同源对齐及伴随气泡动态度量（2026-09-18）

## 业务背景与用户诉求

用户在桌面萌宠机器人（SlotBot）展示伴随气泡多任务抽屉时截图标注并反馈两项关键体验问题：
1. **视觉排版间距过紧**：“任务卡下边和弹框间距太近了，和整体不匹配”；
2. **数据源历史脏数据残留**：“然后第一条都是好久之前的赛马失败了，早都清理了吧？这里的数据可以从总控台取，和总控台的保持一致”。

经研判确认，此两项问题属于典型的**功能设计遗漏与多模块数据源同构收口**：
- **数据面遗漏**：萌宠此前在 `PetWindow.ts` 内自行遍历 `this.sessions.list()`，仅粗暴排除了 `s.archivedAt`，漏掉了全应用在总控台和侧栏中业已成熟的非用户会话过滤机制（未过滤寄生于宿主对话的赛马内部角色 `raceId`、未过滤阅后即焚的临时分支 `sidechat`、未折叠切引擎新分支接管的 `chained` 祖先会话），且未将冷启动状态（`starting`）与真实对话进行态（`running` / `dispatching`）解耦，导致早已在宿主界面清理或完成的历史赛马角色残留异常被作为最高优先级“报错中断”排在任务抽屉第一项；
- **几何与视口度量遗漏**：此前多任务抽屉在展开时，窗口高度由主进程通过生硬的经验公式 `30 + visibleCount * 44 + 24` 硬编码，忽略了每行任务标题/摘要换行、系统字体缩放（DPI/DPR）以及实际 DOM 行高差异；且 `#card.card-expanded` 底部内边距仅设为 `8px`，导致在 2~3 条任务时卡片被视口生硬切断，最下方任务卡下边缘紧贴甚至贴死卡片下边框，毫无呼吸感；滚动条亦未接入项目无箭头与防穿透规范。

---

## 核心设计与落地方案

### 1. 抽取看板与任务展示集共享纯逻辑（`src/shared/boardSessions.ts`）
确立全应用平铺式任务面板（总控台 Mission Control 与桌面萌宠 PetWindow）的单一真源规则：
- **折叠祖先纯函数升级（`collapseChainedAncestors`）**：切引擎分支（`chained: true`）沿 `parentId` 链将已被接管的祖先会话隐去，仅保留链上最新叶子，消除父子同标题重复卡；
- **总控台与萌宠共享会话展示集（`selectBoardSessions`）**：
  ```ts
  export function selectBoardSessions(sessions: SessionMeta[]): SessionMeta[] {
    return collapseChainedAncestors(sessions.filter((s) => !s.archived && !s.raceId && !s.sidechat));
  }
  ```
  一揽子排除归档会话（`archived` / `archivedAt`）、赛马内部角色（`raceId`）与临时分支（`sidechat`），确保内部衍生对话绝不污染顶层任务态势；
- **任务所属泳道权威映射（`boardSessionLane`）**：
  ```ts
  export function boardSessionLane(
    session: SessionMeta,
    dispatching = false,
  ): 'inbox' | 'interrupted' | 'running' | 'done' | null {
    if (session.status === 'awaiting' || session.status === 'error') return 'inbox';
    if (session.interrupted) return 'interrupted';
    if (session.status === 'running' || dispatching) return 'running';
    return session.completedAt != null ? 'done' : null;
  }
  ```
  严格贯彻【引擎生命周期与对话进行态解耦】契约：引擎启动中（`starting`）若无在途投递（`dispatching`）则返回 `null`，不进入任何进行态泳道；`inbox` 覆盖待审批与执行报错；`interrupted` 覆盖被打断。

### 2. 桌面萌宠任务收集与心境同步收拢（`src/main/pet/PetWindow.ts`）
- `getActiveTasks()` 与 `syncStatus()` 全量替换为调用 `selectBoardSessions` 与 `boardSessionLane`；
- 彻底过滤已完成会话与无效空对话，待审批（`awaiting`）与报错中断（`error` / `interrupted`）精准映射，执行中（`running`）严格绑定真实在途状态，与总控台「⚡ 执行中」及「📥 待处理」泳道数据达到 100% 同源对齐。

### 3. 伴随气泡动态度量与四周呼吸留白同构（`resources/slotbot/bubble.html` / `PetBubbleWindow.ts`）
- **气泡卡片四周呼吸内边距重构**：`#card.card-expanded` 统一声明 `padding: 10px;`（上下左右 10px 对称平衡），列表项 `.task-row` 设置 `flex-shrink: 0;` 确保在弹性容器内不发生纵向压缩变形；滚动条接入项目标准，显式隐藏上下箭头并声明 `overscroll-behavior: contain;`；
- **真实渲染高度自适应上报（Dynamic Measurement）**：抽屉展开时，页面彻底废除硬编码高度猜测，直接测量真实卡片容器物理高度 `card.offsetHeight + 16`（精准包含 `#bubble-container` 上下各 8px 阴影呼吸留白），经 `window.bubbleAPI.toggleExpand(true, height)` 异步通知主进程；
- **主进程原生窗口 Bounds 响应与收起复位**：`PetBubbleWindow.ts` 接收到前端真实测量的像素高度后，自动施加 `[BUBBLE_H, 320]` 安全区间夹紧，自适应平滑更新原生 `BrowserWindow` 的尺寸与指示尖角（`setArrow`）；用户点击收起按钮时，通知主进程精准复位 `80px` 默认高度；
- **同构几何对齐验证**：经无头 Chromium 与真实 Electron 原生窗口双重精确测量：
  - 展开 2 条任务时窗口高度自适应为 154px；
  - 展开 3 条任务时窗口高度自适应为 198px；
  - 展开 12 条任务时窗口高度在 250px 开启内部流畅滚动；
  - 列表项相对卡片外框的左侧、右侧与底部留白绝对恒定为 **11px**（残差 0px），卡片外框距窗口下边缘恒定留有 8px 柔和空间，彻底杜绝任务卡贴紧卡片外框或被挤压变形。

---

## 架构影响与文件清单

| 文件 | 变更性质 | 说明 |
|---|---|---|
| `src/shared/boardSessions.ts` | 新增/移动 | 集中抽取总控台与萌宠通用的会话展示集与状态分类（`selectBoardSessions`、`boardSessionLane`、`collapseChainedAncestors`） |
| `src/renderer/src/components/mission/MissionControl.tsx` | 重构优化 | 接入共享模块 `boardSessionLane` 与 `selectBoardSessions`，移除本地重复逻辑 |
| `src/renderer/src/components/mission/collapseChains.test.ts` | 测试扩充 | 增加共享展示集过滤赛马角色/分支/接管祖先/冷启动的完整单元测试 |
| `src/main/pet/PetWindow.ts` | 核心修正 | `getActiveTasks()` 与 `syncStatus()` 接入共享展示集与状态分类，同源对齐总控台 |
| `src/main/pet/PetBubbleWindow.ts` | 核心修正 | `handleToggleExpand` 升级为接收页面真实测量的高度动态计算窗口大小，收起复位 80px |
| `resources/slotbot/bubble.html` | 核心修正 | 卡片展开内边距统一 10px，列表 flex-shrink 防缩，展开按真实 `card.offsetHeight + 16` 上报 |
| `resources/slotbot/bubble-preload.cjs` | 接口对齐 | `toggleExpand(expanded, height)` 传递高度参数 |
| `AGENTS.md` | 规范沉淀 | 沉淀第 195 条强制契约「桌面萌宠任务态势与总控台展示集同源及伴随气泡内容自适应度量契约（强制）」 |

---

## 验证与测试保障

1. **共享逻辑与看板单元测试**：
   - 执行 `npm test -- src/renderer/src/components/mission/collapseChains.test.ts src/renderer/src/components/mission/MissionControl.runningOrder.test.ts`；
   - 6 个测试文件、54 项用例全量通过（PASS），确认赛马角色、临时分支、归档以及接管祖先被严格排除，冷启动假运行态被剔除。
2. **真实 Electron 窗口多任务展开与收起烟测**：
   - 创建真实无边框透明 `BrowserWindow` 加载 `resources/slotbot/bubble.html` 与真实 preload，断言原生窗口高度与内部卡片高度：
     - 2 条任务：原生高度 154px，卡片底部与左侧内距均为 11px；
     - 3 条任务：原生高度 198px，卡片底部与左侧内距均为 11px；
     - 12 条任务：原生高度 250px，卡片底部与左侧内距均为 11px，内部内滚生效；
     - 点击收起按钮：原生高度精准恢复 80px；
     - `PetWindow` 过滤断言：输入包含赛马内部角色、归档、临时分支、冷启动、运行中、投递中的全集，提取任务仅包含运行中与投递中真实任务。
3. **工程静态与构建安全**：
   - 执行 `npm run typecheck`（Node + Web 双配置 + hooks-guard 523 文件 + check-reuse 925 文件）：全部零警告零错误通过。

---

## 2026-12-23 补充：活跃 chained 父子不再折叠（契约 195 / 470 修订，代码提交 `17b3b841`）

- **口径演进**：上文 §1 的「切引擎祖先一律隐去、只留最新叶子」及后续「同链父子去重留一名代表」均已收敛为**仅对全部结束的历史链生效**（详见 [04-18-mission-control.md](04-18-mission-control.md) 2026-12-23 条目）。只要切引擎家族内仍有活跃成员，父子各自按 `sessionId` 保留，萌宠与总控台都不得把仍在运行的父会话折叠掉。
- **`PetWindow.boardActivityRows()` 实现**：先用 `isBoardCandidateSession`（排除 `archived` / `raceId` / `sidechat` / `derivedKind === 'xagent'`）过滤出候选会话（避免对已归档/内部会话调用 `isDispatching` 等活性查询），单次建立 `snapshotById` 与 `summaries` 索引；将 `activity.inFlight || activity.bgRunning || activity.raceActive` 的会话收入 `activeIds` 传给 `collapseChainedAncestors(candidates, { activeIds })`，再复用已算好的 `activity` / `hostRace` 快照经 `boardSessionLane` 分派任务与心境。
- **回归锚点**：`src/main/pet/PetWindow.race.test.ts` 新增 3 例（`dispatching` 父 + `running` 子同时入 `getActiveTasks()` 且心境 `running`；父挂 `awaitingDecision` 赛马 + 子运行中时父任务 `awaiting` 保留且不对归档会话查活性；父仅剩后台任务 + 子运行中时两者同时保留）。
