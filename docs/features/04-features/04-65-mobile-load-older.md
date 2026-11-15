# 4.55 手机端「加载更早消息」（按完整回合取 + 点击/上滑双通道）

> 手机端默认只拉尾部 ≤ 100 条历史——长会话里用户往上滑只能看到底部一小截，再往上「看似无内容实则没渲染」。桌面 Composer 没有这个限制（一次性全量历史），但手机全量拉会拖慢首屏。属「分页只按固定 N 条规划、未按『不卡首屏 + 不卡分页回合边界』双约束规划」的功能设计补齐。

## 通道：点击 + 上滑双入口

顶部条件渲染 `{messages.length < total && <button>↑ 加载更早消息</button>}`：

- **首屏不满一屏时无滚动** → 点击是唯一入口
- **上滑到顶** → `onListScroll` 触发 `if (el.scrollTop < 80) void loadOlder()`

按钮在加载中切 `<BrandSpinner> 正在加载…`、禁用；非加载态只显「↑ 加载更早消息」——不显示剩余条数（原始记录数含思考/工具/统计行无用户语义；剩余问答轮数在不预载时算不出来）。

## 拉取算法：按完整回合取

桌面是「全量历史」、手机是「只拉尾部 —— 不做分页就会『滚到某处停住』」的矛盾。最坏情况是「拉了 200 条但批次首条落在某回合中间、Worked for 组缺头、用户看到残缺回合」。落地：

```ts
let offset = Math.max(0, total - messages.length - 200);
const probe = offset > 0; // 前端多取 1 条做回合边界探测
let fetched = probe
  ? await call('session.getMessages', { offset: offset - 1, limit: 201 })
  : await call('session.getMessages', { offset, limit: Math.min(200, total - messages.length) });
let boundary = probe ? fetched[0] : undefined;
let older = probe ? fetched.slice(1) : fetched;
let guard = 0;
while (probe && boundary && older[0] && boundary.turnId === older[0].turnId && guard < 4 && offset > 0) {
  // 回合被截断：向前再取 200 条，直到边界消息换 turnId
  const more = Math.min(200, offset);
  offset -= more;
  const r2 = await call('session.getMessages', { offset, limit: more });
  boundary = r2.items[0];
  older = [...r2.items, ...older];
  guard += 1;
}
```

三件事一起：

1. **基础量 50 → 200 条**：从「一次一拉 ≈ 1 个问答」升到「一次一拉 ≈ 3-5 个问答」
2. **回合边界探测**：多取 1 条做探针（`probe === offset > 0`），若探针与批次首条同 `turnId`（说明该回合被拦腰截断）→ 自动向前再取 200 条，循环直到探针换 turnId
3. **上限 4 次扩页**（最坏一次拉 ~1000 条），防极端长回合失控

## 视口锚定（2026-11-12 升级）

分页回包先过手势闸：手指在屏或离手惯性未停时，`waitForPrependIdle` 延后提交，避免主线程写 `scrollTop` 掐断原生滚动。停稳后由 `mobile/src/pages/prependAnchor.ts` 采集最多 6 个候选锚点（普通前插用内容坐标、gap 回填用视口坐标），`applyPrependCompensation` 取首个存活项同帧归位；边界回合折叠组改座导致首选锚点消失时自动顺延，不再退回单锚点或 `scrollHeight` 差猜测。程序化补偿同步滚动/触摸基线，防止紧随的 scroll 回声被误判为用户上滑。详见 §4.69「长对话按需加载边界与前插手势避让」。

## 配套性能改动

配合服务端 `getMessages` clamp 100 → 500（见 §4.59），手机端初始拉取也可一次到 400 条——大多数会话初次即拉全，无需翻页。

## 验证

- `tsc -p tsconfig.web.json` 通过；改动文件零类型错误
- 改动 = `mobile/src/pages/SessionPage.tsx`（`loadOlder` + `prependAnchorRef` + 顶部按钮 + `onListScroll` 上滑触发）
- 不动：服务端 `getMessages` 接口形态（limit clamp 改动见 §4.59）

## 赛马泳道抽屉同源接入按需加载（2026-11-15，功能设计遗漏补齐）

**用户诉求**：手机端赛马执行过程抽屉里报「**赛马选手怎么无法上滑查看之前的内容，这块组件不是复用的吗**」。

**判据与根因**：属**功能设计遗漏** —— 泳道抽屉复用了主对话的**渲染**出口（`StreamItems` / `buildRenderItems`，契约 95），却没复用**数据**管线。主对话早在 §4.55 就有「尾窗首屏 + 点击/上滑按需加载 + 前插零跳变」，而泳道的取数入口把 `race.messages` 写死成 `{ tail: true, limit: 120 }` 并丢弃返回的 `total`，2s 轮询还整组覆盖 `raceMessages`。长回合里每段思考、每次工具调用、每段正文各算一条消息，很容易越过 120 条 —— 顶部历史被永久切掉，且抽屉里没有任何入口补回来（桌面 `RaceLane` 走 `hydrateSession` 拉全量持久化消息，所以只有手机端有这个缺陷）。这是「同一交互族只规划了主对话一条入口」的遗漏，非实现 bug。

**落地细节**：

1. **赛马窗口状态机（`mobile/src/store/raceMessageWindow.ts`，新增）** —— 新增 `raceMessageWindows`（key = `raceId:role`，与既有 `raceMessages` 同步写，老调用方零改动）。`loadRaceMessagesAction` 在**同一次角色会话**下用 `mergeTailWindow` 融合尾窗刷新，已向上翻开的前缀在 2s 轮询期间原地保留；角色重跑/调参换了会话（`raceWindowSessionId` 比对 `raceId:role:sessionId`）则 `windowFromTail` 重建，不与旧会话历史混拼；`bumpRaceWindowEpoch()` 在断连/unpair 推进代次，拦截在途 `race.messages` 回写已清空的 store。
2. **向上翻页（同一模块）** —— `loadOlderRaceMessagesAction`：先回填窗口内部缺口（`gap`）、再按 `offset` 拉紧邻上方一页；页大小走 `adaptivePageLimit('race:key', 80)` 且封顶 `OLDER_PAGE_MAX_WITH_ANCHOR`；回包用 `olderPageAnchorId` 做锚点校验（与主对话共用同一实现 `fetchOlderPageWith`），合入走 `applyOlderSlice` 原子提交（`applied` / `satisfied` / `failed` 三态，`satisfied` 幂等不重复插入）。
3. **抽屉接线（`mobile/src/components/RaceLaneSheet.tsx`）** —— 消费 `raceMessageWindows` 并校验窗口与 `raceMessages` 同源（`winValid`）：非运行态的旧缓存不露出分页入口（契约 339 口径不变，就绪后恢复）；`handleLoadOlder` 经 `StreamPanePrependHandle.capture/waitForIdle` 过手势闸（拖拽/惯性期不前插、不写 `scrollTop`）；轮询突发产生缺口时自动回填一次并去重（`autoGapTriedRef`），失败不死循环。
4. **共享阅读区与 RPC** —— `StreamPane` 的顶部「↑ 加载更早消息 / 正在加载更早历史…」入口、近顶自动预取、**内容不满一屏时继续上划也能触发**、失败指数退避且手动点击绕过冷却、前插多候选锚点同帧归位，均为 §4.55 同源实现（泳道与子代理转录共用该阅读区）；`remoteRpc` 新增 `fetchOlderRacePage`（与 `fetchOlderPage` 共用锚点校验）与 `loadRaceTailWindow`（tail 120）。

**验证**：定向 `npx vitest run` **9 文件 / 135 例全绿**（`remoteStore.raceFire` 21 · `StreamPane.pagination` 5 · `StreamPane` 9 · `RaceLaneSheet` 26 · `RacePage` 41 · `SubagentTranscript` 20 · `RaceDecisionCard` 4 · `rpcHandler.raceMessages` 3 · `i18nParity` 6；新增「长回合 >120 条点击加载更早并保留前缀」「窗口缺口自动回填不死循环」「非运行态旧缓存不露分页入口」「offset + 锚点分页」「尾窗轮询不丢已展开前缀」等用例）；`typecheck:node` / `typecheck:mobile` / `typecheck:tests` 与 `tsc -p tsconfig.web.json` 通过；`hooks-guard` / `airspace-guard` / `check-reuse` / `ui-guard` / `arch-budget-guard` / `notes-guard` / `check-deps` / `check-engine-literals` / `contract-verify` / `test-policy-guard` / `rpc-wire-parity-guard` / `ipc-surface-parity-guard` 通过，`oxlint` 改动文件 0 违规；按契约 417 **未跑全量**。**待用户实测**：手机端点开任一超过 120 条过程的赛马角色抽屉，上滑到顶（或内容不满一屏时继续上划）应出现「↑ 加载更早消息」，点击/上划后回到最早的过程且阅读位置不跳；选手仍在跑时停在历史处等过 2s 轮询，已加载的历史不被顶掉。

**行为口诀**：**「泳道不只共用渲染，也要共用分页；轮询只追尾巴，不掀已翻开的顶」**。
> [← 返回总览](../index.md)