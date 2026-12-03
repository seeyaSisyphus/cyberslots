# 4.113 手机端审批与计划评审全链路体验升级 · 流内等待行交互待办卡片化 · Plan 评审抽屉卡专属排版 · 消息流计划卡文末一键实施 · planImplemented 防重置灰与全端状态机同构

> 2026-08-29 落地 · 手机端（PWA `mobile/`）审批流与 Plan 计划评审全链路交互升级：**① 流内等待审批行交互待办卡片化**（`PermissionWaitRow` 从单薄纯文字行升级为带琥珀微光与精致边框的待办卡片，左侧挂琥珀 `BrandSpinner` 脉冲动效，保留双层中性墨流光，副标题清晰呈现具体请求描述，右侧配置「去审批 →」胶囊按钮一键呼起审批抽屉）；**② 计划审批抽屉卡专属 Markdown 排版**（`ApprovalCard` 区分 Plan 评审场景，头部展示 💡 计划评审标签 + 会话标题 + 复制按钮，正文采用与桌面端同构的 Markdown 渲染，支持代码高亮与表格排版；金色宽幅主操作大按钮「批准并执行 / 按此计划实施」与次级线框按钮主次分明）；**③ 消息流内计划卡文末一键实施**（`PlanDocCard` 桌面同构展示 💡 Plan 头部与复制，文末提供「按此计划实施」胶囊入口，读完无需翻找即可即时执行）；**④ planImplemented 防重置灰与全端状态机同构**（双端协议扩展 `planImplemented` 与 `planExitRequestId`，未实施可点、执行中 busy 置灰防重、已实施变更为 Check 勾选「已实施」并永久置灰禁点；点击实施立即乐观置灰本端卡片，服务端 RPC `session.markPlanImplemented` 写盘持久化并广播全端对账）。功能设计遗漏与移动端全链路交互体验收口（与 §4.78、§4.82、§4.87 同源）。

---

## 背景与用户反馈

用户在手机端（`mobile/`）实际操作智能体审批流程以及 Plan 模式计划实施时，反馈了多项交互体验断裂与设计不一致问题：
1. **流内等待行单薄缺乏交互引导**：在长消息流中，当 AI 请求用户审批权限时，流内仅展示一行单薄的文字 `Waiting for approval...`，在深色底上极易被误当成普通的正在运行日志滚动掠过，用户往往不知道需要去哪里点开审批；
2. **计划评审审批抽屉排版混乱**：当模型发起 Plan 计划评审（`plan_review` / `plan_exit`）时，审批抽屉卡直接将几十行包含代码块、列表和表格的 Markdown 原始文本塞进单行纯文本展示区，无法分层阅读；且主操作（批准并开始执行代码）与次级操作（拒绝或仅批准计划）样式一致，缺乏主次层级引导；
3. **消息流内 Plan 计划卡缺少执行闭环**：收到模型产出的计划正文卡后，用户通读完毕却必须手动向上滑动寻找权限通知或重新输入「按此计划实施」文字，交互链路脱节；
4. **实施按钮缺少防重置灰与状态持久化**：用户提请「plan如果实施过了，plan卡里的实施按钮就要置灰不能多次点击了。桌面端有这个逻辑，移动端也同步过来」——此前移动端缺少与桌面端同构的 `planImplemented` 状态追踪，在网络在途或重进会话后实施按钮依然保持可点状态，极易造成重复发送指令与重复扣费。

属「手机端审批与计划评审流只按普通权限等待规划、未按『流内待办卡片化引导 + 专属 Markdown 评审卡 + 消息流文末即时实施 + planImplemented 防重持久化双向对齐』规划」的功能设计遗漏与全链路体验收口。

---

## 落地细节

### ① 流内等待审批行升级为交互待办卡片（`mobile/src/components/TurnParts.tsx`）

将原本单薄的纯文字行重塑为视觉识别度极高的待办交互卡片：

```tsx
export function PermissionWaitRow({
  title,
  onOpen,
}: {
  title?: string;
  onOpen?: () => void;
}): JSX.Element {
  const t = useT();
  const summaryText = title?.trim() || t('permission');

  return (
    <div
      onClick={onOpen}
      className="my-1.5 flex items-center justify-between gap-2.5 rounded-xl border px-3 py-2.5 transition active:scale-[0.99] cursor-pointer"
      style={{
        borderColor: 'color-mix(in srgb, var(--warn) 35%, transparent)',
        background: 'color-mix(in srgb, var(--warn) 8%, var(--bg-panel))',
      }}
    >
      <div className="flex min-w-0 items-center gap-2.5">
        <div className="flex h-5 w-5 shrink-0 items-center justify-center text-warn">
          <BrandSpinner size={14} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-[12.5px] font-medium leading-tight">
            <span className="activity-text text-ink-soft" data-text={t('waitingForApproval')}>
              {t('waitingForApproval')}
            </span>
          </div>
          <div className="mt-0.5 truncate text-[11px] text-ink-soft opacity-85">
            {summaryText}
          </div>
        </div>
      </div>
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onOpen?.();
        }}
        className="flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-[11.5px] font-medium transition active:scale-95 shadow-xs"
        style={{
          background: 'var(--accent)',
          color: '#fff',
        }}
      >
        <span>{t('reviewApproval')}</span>
        <Ic name="arrowR" size={11} />
      </button>
    </div>
  );
}
```

- **视觉胶囊化**：采用 `rounded-xl border` 配合琥珀暖色微光底色（`color-mix(in srgb, var(--warn) 8%, var(--bg-panel))`），与普通消息流鲜明区分；
- **双层中性墨流光与状态指示**：左侧常驻 `BrandSpinner`（琥珀品牌脉冲），主标题采用 `.activity-text` 双层中性墨流光，副标题展示具体待批事项摘要；
- **右侧「去审批 →」快捷按钮**：配置明亮的金色胶囊按钮，全卡可点与按钮独立点击均直接呼起对应审批抽屉，大幅缩短操作动线。

---

### ② 计划审批抽屉卡专属 Markdown 排版（`mobile/src/components/ApprovalCard.tsx`）

针对 `plan_review` / `plan_exit` 等计划审批场景进行专属定制：

- **计划评审专属头部**：显示 💡 `计划评审`（`Plan Review`）徽标 + 会话标题 + 一键「复制」计划按钮；
- **Markdown 富文本渲染**：在 `max-h-60 overflow-y-auto` 视口中采用与桌面同构的 Markdown 引擎，支持语法高亮代码块、表格、待办清单与引用块排版；
- **大号主操作按钮与次级按钮分层**：
  - 主选项（「批准并执行」/「按此计划实施」）使用金色宽幅大按钮（`bg-accent text-white`，带 `Play` 图标），视觉权重居首；
  - 次级选项（「仅批准计划，不执行代码」或「拒绝」）在下方以低调线框按钮并排分列，有效防止触屏误触。

---

### ③ 消息流内计划卡（`PlanDocCard`）文末一键实施（`mobile/src/components/MessageBubble.tsx`）

在消息流中渲染纯文本计划内容时，识别 `msg.planDoc` 属性并升级为 `PlanDocCard`：

- **桌面同构头部**：💡 `Plan` 徽标、字数统计与一键复制功能；
- **文末一键执行入口**：卡片正文底部直接挂载「按此计划实施」胶囊按钮，用户读完长计划无需向上翻找即可原地触发执行流程。

---

### ④ `planImplemented` 实施状态机防重置灰与全端双向持久化

彻底消除多次点击实施导致的重复请求与状态回退问题：

1. **协议层字段扩充**（`src/shared/remote.ts` / `mobile/src/rpc/protocol.ts` / `src/main/remote/settingsProjection.ts`）：
   - `RemoteMessage` 的 `text` 消息扩展 `planImplemented?: boolean` 与 `planExitRequestId?: string`；
   - 主进程 `toRemoteMessages` 投影序列化将底层消息中的真实标记完整传给移动端；
2. **移动端实施状态机四态流转**（`mobile/src/components/MessageBubble.tsx`）：
   - **未实施态**：显示可点击的「按此计划实施」胶囊按钮（金色 Play 图标）；
   - **在途/执行中（`busy === true`）**：`disabled` 且 `opacity-40` 置灰，防止连续快速点击；
   - **已实施态（`msg.planImplemented === true`）**：按钮文字自动切换为「已实施」（`Implemented`），图标切换为绿色勾选（`Check`），`disabled` 且 `opacity-50` 永久置灰禁点；
3. **双向持久化与广播对账**（`src/main/remote/rpcHandler.ts` / `mobile/src/pages/SessionPage.tsx`）：
   - 用户点击「按此计划实施」时：
     1. 本地状态乐观将当前卡片置为 `planImplemented: true`（按钮瞬间置灰）；
     2. 异步发起 RPC `session.markPlanImplemented` 驱动服务端修改 `messages.json` 磁盘数据；
     3. 服务端持久化后向移动端广播 `session.invalidate` 事件对账；
     4. 若有挂起的审批请求则激活审批，否则自动退出 plan 模式并发送「按此计划实施」投递给智能体。

---

## 涉及文件与模块

| 模块 | 核心文件 | 变更内容 |
|---|---|---|
| 移动端组件 | `mobile/src/components/TurnParts.tsx` | `PermissionWaitRow` 交互待办卡片化升级（微光底、BrandSpinner、流光、去审批按钮） |
| 移动端审批 | `mobile/src/components/ApprovalCard.tsx` | 计划评审专属 Markdown 排版、💡 头部、复制、大号金色实施主按钮与次级按钮分层 |
| 移动端消息 | `mobile/src/components/MessageBubble.tsx` | `PlanDocCard` 文末一键实施入口、`planImplemented` 已实施置灰禁点与 Check 状态机 |
| 移动端页面 | `mobile/src/pages/SessionPage.tsx` | `handleImplementPlan` 乐观标记、防重 RPC 调用与 Plan 模式退出协同 |
| 协议与投影 | `src/shared/remote.ts`<br>`mobile/src/rpc/protocol.ts`<br>`src/main/remote/settingsProjection.ts` | `RemoteMessage` 扩充 `planImplemented` 与 `planExitRequestId` 字段 |
| 服务端 RPC | `src/main/remote/rpcHandler.ts` | 新增 `session.markPlanImplemented` 持久化 RPC 与 `session.invalidate` 广播 |
| 国际化语言包 | `mobile/src/i18n/types.ts`<br>`mobile/src/i18n/zh.ts`<br>`mobile/src/i18n/en.ts` | 增加 `planReviewTitle`、`planImplement`、`planApprovedAndExecute`、`planImplementedState`、`reviewApproval` 等中英文字段 |
| 单测套件 | `src/main/stt/stt.test.ts`<br>`mobile/src/components/SessionCard.swipe.test.tsx` | STT 语音识别单测与会话列表滑动归档测试套件维护 |

---

## 研发与设计规范沉淀

在 `AGENTS.md` 移动端设计规范中新增第 25 条：

> **25. 移动端流内审批待办引导与计划评审全链路闭环**：流内等待审批行（`PermissionWaitRow`）严禁使用单薄易被忽略的纯文字行，必须采用微光底色胶囊卡片（`BrandSpinner` 脉冲 + 双层中性墨流光 + 副标题请求描述 + 右侧「去审批 →」快捷按钮）；计划评审抽屉卡（`ApprovalCard`）必须采用富文本 Markdown 排版（代码高亮与表格）并以金色宽幅主按钮（批准并执行）与次级线框按钮分层呈现；消息流内 Plan 计划卡（`PlanDocCard`）文末必须提供「按此计划实施」执行入口；计划实施（`markPlanImplemented`）必须与桌面端同构维护 `planImplemented` 状态机（未实施可点 -> 执行中 busy 置灰防重 -> 已实施 Check 勾选永久禁点），经 RPC 持久化与广播全端对账。

---

## 验证与测试结果

1. **类型安全检查**：
   - `npm run typecheck`（`typecheck:node` + `typecheck:web`）：零错误通过。
2. **移动端生产构建**：
   - `cd mobile && npm run build`：生产环境打包顺利通过。
3. **全量单测套件**：
   - `npm test -- --run`：132 个测试套件，1258 个测试用例全部 PASS。


### 后续演进（2026-09-11 贴底大抽屉升级与主次按钮收口）

2026-09-11 进一步收口计划评审弹窗体验：此前实现虽引入了 Markdown 排版，但仍受制于 float 居中小浮窗（四周留白）、固定 `max-h-60`（240px）高度封死、多层嵌套方盒以及 3 颗大按钮纵向堆叠占地。现已全面重构升级为 `85vh` 贴底通栏大抽屉（`Sheet dock`）、自适应弹性撑满、去嵌套框通铺、顶栏清洗底层工具名噪音、首行金色全宽主操作「批准并执行」+ 次行横向双列并排次级操作，详见专属模块文档 [04-139-mobile-plan-review-dock-sheet-and-actions-parity.md](04-139-mobile-plan-review-dock-sheet-and-actions-parity.md)。
### 后续演进（2026-10-28 审批结算与按钮顺序）

手机端 OMP 原生审批（`Approve` / `Deny`）补上本地结算与动作排序，根除「点允许后卡片不消失、再点没反应」与「允许按钮在左」：

- **背景与根因**：用户附截图报「浏览器权限点允许后申请卡还在、点击也没反应，退出对话再进又点一次允许，再退出回去才不见；同一对话又弹浏览器权限申请，点允许后立刻又弹，一共三个；允许按钮应该在右边」。核对确认：① `approval.respond` 成功后没有本地结算，卡片继续留在 `remoteStore.approvals` 等主进程 `resolved` 推送 —— 推送丢失/延迟时卡片既在、又因已答/在途态不可再点；重进会话重新水合才消失。② 已答历史 permission 消息仍按「等待审批」渲染 `PermissionWaitRow`，把已回答的历史显示成待办。③ 非提问卡按协议返回顺序平铺选项，`Approve` 可能排在左侧，与「允许在右」的通用动作习惯相反。三连弹经消息库核对是三个不同 `requestId` 的原生审批（对应三次真实调用），不是同一张卡重复提交。
- **乐观结算（`mobile/src/components/ApprovalCard.tsx`）**：`respond()` 在 `client.call('approval.respond', …)` 成功后立即从 `useRemoteStore.approvals` 过滤掉当前 `sessionId + requestId`；失败路径不结算，卡片保留可重试。主进程后续 `resolved` 推送仍是幂等对账，不依赖它才能消失。
- **历史去 Waiting（`mobile/src/components/StreamItems.tsx`）**：`kind === 'permission'` 且 `answeredOptionId !== undefined` 的流项直接不渲染 `PermissionWaitRow`，已答记录不再出现「Waiting for approval」。
- **按钮顺序（同文件）**：非提问卡用稳定排序 `allow_once`(2) > `allow_always`(1) > 其余(0)，拒绝/取消类在左、允许类在右、`allow_once` 主操作最右；`KIND_MAIN` 主按钮样式不变，提问卡选项顺序不动。
- **验证**：`ApprovalCard.test.tsx` 新增「RPC 成功立即乐观移除」「RPC 失败保留供重试」「拒绝在左、允许在右」3 例，`StreamItems.memo.test.tsx` 新增已答 permission 不渲染 Waiting 锚点，两文件 **30 例全绿**；契约 203 反向破坏（移除乐观结算 / 恢复原顺序 / 移除历史 guard）均实际转红后恢复；`typecheck:mobile` / `typecheck:tests` 通过，定向 `oxlint` 0 警告 0 错误。**待用户实测**：手机端点「允许」后卡片立即消失；已答历史不再显示 Waiting；允许按钮位于右侧，拒绝在左。

### 后续演进（2026-12-03 待审批 / 提问卡「缺失自愈 + 点击对账」与拉取代次按域拆分）

用户报「手机端这个提问卡对话里点击也弹不出来选项，首页也没提示。桌面端正常」。日志显示宿主侧 `approval.list` 已返回数据（`17:00:07` / `17:00:08` 两次 `rpc ok`），问题全在客户端。

- **判据：功能设计遗漏（入口规划不全）+ 一条纯代码 bug** ——
  - 待审批 / 提问卡的三个可见面（首页横幅、会话页自动弹卡、流内记录卡）原先只吃「`approval.new` 推送 + 整轮 `refreshAll` 快照」两个来源，**没有规划「本地没有这张卡时向宿主对账」的入口**（只有首页横幅点按带 `reconcileApprovals`）；等待态（`SessionMeta.status === 'awaiting'`）既不在回前台对账判据里，也不在首页自愈判据里。推送在断线 / 后台窗口丢一次，就成了「桌面有卡、手机永远没有」。
  - `QuestionRecordCard` 只规划了卡头顶部一个热区，点问题正文与「等待回答」行无响应。
  - 纯代码 bug（不入功能列表，登记 `BP-REMOTE-007`）：`refreshAll` 与并发 `refreshSessions` 共用 `sessionListEpoch`，`session.markRead → refreshSessions` 抢先抬代次后，`resolveRefreshAllPatch` 丢弃整轮（含已拉回的 `approvals`）却仍返回 `ok: true`，把随后 60s 的导航刷新一并跳过，而 15s 审批对账又以 `approvals.length > 0` 为启动条件 —— `approvals` 恒空即永不启动。
- **拉取代次按域拆分**（`mobile/src/store/remoteStoreEvents.ts`、`mobile/src/store/remoteStore.ts`）—— `resolveRefreshAllPatch` 拆出 `refreshAllEpoch`（只被更新的 `refreshAll` 抬升）与 `sessionEpoch`（`refreshAll` / `refreshSessions` 共用）：整轮被更新的 `refreshAll` 取代时返回 `superseded: true` 让位；仅 `session.list` 被并发 `refreshSessions` 抢先时**只让位 `sessions`**，`approvals` / `notifications` / `crons` / `settings` 按各自 `remoteSyncGate` 车道落地。`session.list` 单路失败不再连坐其余四域；被取代轮次不写 `lastRefreshAllOkAt`、不重复扇出 `race.list` / `digests` / `subagent.getApplyStatus`；在途 `refreshAll` 计数阻止 `refreshAllOnNavigate` 叠发第二轮。
- **共享 hook 补齐三个自愈入口**（新增 `mobile/src/hooks/useSessionApproval.ts`，接入 `mobile/src/pages/SessionPage.tsx` 与 `mobile/src/components/SideChatOverlay.tsx`）——
  - 流内存在未作答 `ask_user` / `permission` 而本地 `approvals` 缺失时，250ms 后一次性 `reconcileApprovals()`（按缺失集合去重，不循环轮询；归档只读视角 `skipSelfHeal` 跳过）。
  - `openApprovalFor` 本地未命中不再静默 `return`：先调用 `approval.list` 对账 —— 追回即弹卡；确已处理则 toast `approvalGone` 并 `invalidateMessages(sessionId)` 刷新流内状态；RPC 失败（返回 `null`）保持沉默不误报。
  - 自动弹卡的 seen 集合改为 `sessionId|requestId` 键控（防跨会话 `requestId` 撞号）；卸载后迟到回包丢弃。
- **首页与回前台自愈**（`mobile/src/App.tsx`、`remoteStore.ts` 的 `onForeground`）—— 有会话 `status === 'awaiting'` 却找不到该会话的待审批卡时，250ms 后补一次 `reconcileApprovals()` 恢复首页提示横幅（按缺失集合去重）；`onForeground` 由「`approvals.length > 0` 才对账」扩为「有待审批 **或** 有会话处于 `awaiting` 即对账」。
- **流内提问卡全卡热区**（`mobile/src/components/TurnStats.tsx`）—— 未作答时点问题正文（检测到文本拖选则不弹卡，避免误触打断复制）与底部「等待回答」行（改为带右向微箭头的按钮 + `stopPropagation` 防双触发）均可弹出选项卡；已作答仍整卡禁点；`max-h-40` / `max-h-32` + `overflow-y-auto` + `.scroll-quiet` 限高滚动（契约 481）不变。
- **验证** —— 定向 `npx vitest run` **11 文件 / 106 例全绿**：新增 `mobile/src/pages/SessionPage.approvalRecovery.test.tsx`（点流内卡正文对账弹卡 / 缺失自愈 / 已失效 toast）、扩充 `mobile/src/store/remoteStore.approvalsReconcile.test.ts`（并发 `refreshSessions` 不丢 `approvals`、`session.list` 失败不连坐四域）与 `mobile/src/components/ApprovalCard.test.tsx`（全卡热区）；`npm run typecheck` 四段（node / web 含全链静态守卫 / mobile / tests）**exit 0**；涉改 11 文件 `oxlint` 0 警告 0 错误；按契约 417 **未跑全量**。**待用户实测**：桌面留一条未答提问 → 手机端回前台看首页横幅是否出现、进会话是否自动弹卡、点问题正文与「等待回答」行是否都能弹出选项并可作答。
- **行为口诀** —— **「一个域被抢先，就只让位那一个域 —— 代次不许跨域共用；卡片弹不出来先去问宿主，别再静默 return；卡片能看见的地方，就都该点得动」**。

---


> [← 返回功能索引](../index.md)
