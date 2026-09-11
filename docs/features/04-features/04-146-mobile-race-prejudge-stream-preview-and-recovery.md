# 4.146 移动端赛马 AI 初审流式输出实时预览 · 锁屏与断连赛马列表保留及回前台补拉自愈 · 完赛冲线角色直播加载分流与失败重试

> 对应更新：2026-09-11 追加 · 归属模块：移动端 / 大模型赛马 / 远程控制与状态机 · 涉及端：移动端 PWA / 手机浏览器 / 桌面端主进程 · 模块编号：§4.146

## 一、背景与用户痛点

在 CyberSlots（赛博老虎机）移动端赛马（§4.20 / §4.144）的使用过程中，随着手机端全链路赛马能力的开放，深度用户在真实手机网络与操作场景中反馈了三处体验断层与状态死锁痛点：

1. **AI 初审评审过程完全黑盒无感知**：
   - 当赛马开启 AI 初审（`preJudgeMode` 为 `suggest` 或 `auto`）进入裁判阶段（`stage === 'judging'`）时，决策卡（`RaceDecisionCard.tsx`）展示「AI 初审评审中…」等待卡；
   - 桌面端早在 2026-08-12 就已补齐 3 行最大行高的滚动预览区播放 streaming 输出，而移动端由于早期远程通道未规划初审角色的消息订阅，界面仅有静态文案与 Spinner，用户无法得知初审模型是否在正常思考输出、还是已卡死；
   - 后端 `race.messages` RPC 甚至因为参数白名单硬编码排除了内部临时角色 `preJudge`，导致手机端主动拉取直接报错 `-32602 invalid_params: role`。
2. **手机锁屏或切后台再打开频繁误报「赛马不存在或尚未同步」**：
   - 移动端 PWA 挂起或锁屏后系统会休眠定时器并掐断 WebSocket 连接；
   - 用户重新解锁点亮屏幕时，由于网络处于重连震荡期，`refreshRaces` 发生错误；原 store 在 catch 块中无脑将列表置为空数组（`set({ races: [] })`），导致原本已加载的赛马数据被直接冲掉；
   - 赛马详情页（`RacePage.tsx`）内部未区分「正在与服务端同步中」与「数据同步完毕且真无此赛马」，直接根据 `races.find` 未命中判定为赛马不存在，频繁弹出误导性空态。
3. **赛马完赛后点击角色泳道查看直播输出误显示「等待中」**：
   - 赛马全流程完结（`stage === 'done'`）后，用户在详情页下方点击选手（A/B/C）、裁判或 Builder 泳道以查看阶段输出；
   - 服务端角色状态判定（`raceProjection.ts`）在 `done` 阶段存在产物判定盲区，导致完赛角色的冲线状态（`finished`）计算失真；
   - 移动端在消息未拉取完成前直接将空数组降级显示为「等待中」（`racePillWaiting`），且缺乏加载失败与重试引导，用户误以为选手或裁判仍在等待未开跑。

---

## 二、核心架构与分层落地

针对上述三项功能设计遗漏与状态机缺陷，进行了服务端 RPC 放行、投影层补齐、移动端流式预览渲染、离线恢复保护与直播加载状态机的全链路改造：

### 1. AI 初审评审流式正文实时预览（`RaceDecisionCard.tsx` + `rpcHandler.ts` + `raceProjection.ts`）

- **服务端 RPC 参数白名单放行（`src/main/remote/rpcHandler.ts`）**：
  - `race.messages` 接口放行 `role === 'preJudge'`，解除 `!(RACE_ROLES as readonly string[]).includes(role)` 对内部临时角色的阻断；
  - 允许手机端按会话 ID 定向拉取 `preJudge` 角色的消息历史流。
- **投影层补齐初审角色与实时视图（`src/main/remote/raceProjection.ts`）**：
  - 在 `toRemoteRaceGroup` 中增加对 `preJudge` 角色的显式投影逻辑；
  - 只要赛马配置了初审或拥有初审会话，即便 `preJudge` 不在常规 `RACE_ROLES` 遍历中，亦将其配置 `roles.preJudge` 与实时视图 `roleViews.preJudge`（含正文摘要 `activity`）完整推送至手机端。
- **移动端初审正文提取与贴底滚动预览（`mobile/src/components/RaceDecisionCard.tsx`）**：
  - 增加 `latestPreJudgeText` 纯函数：倒序扫描消息数组，提取最新一条非空 `text` 正文或 `thinking` 思考正文，与桌面端 `JudgePanel.AdoptStep` 口径保持一致；
  - 在 `race.preJudgeReviewing` 为 true 时，建立 2s 周期定时器调用 `loadRaceMessages(race.id, 'preJudge')` 增量拉取尾部窗口；
  - 在「AI 初审评审中」等待卡内渲染最大高度 48px（最多 3 行）、等宽字体 `text-[11px] leading-[16px]` 的滚动文本容器，并通过 `useRef` + `useEffect` 监听正文变化实现自动贴底滚动；
  - 消息尚未到达或旧桌面不支持时，平滑降级显示投影中的 `activity` 摘要，杜绝信息黑盒。

### 2. 锁屏与断连赛马列表保留及回前台补拉自愈（`remoteStore.ts` + `RacePage.tsx`）

- **网络错误快照保留防御（`mobile/src/store/remoteStore.ts`）**：
  - 改造 `refreshRaces` 错误处理逻辑：网络断开（-32000）、超时或调用异常时，坚决**不再**执行 `set({ races: [] })` 清空操作，保留上一次成功同步的赛马列表；
  - 局部按 `sessionId` 刷新时，同样保留其它会话关联的赛马数据，避免局部刷新将全局列表冲刷为空。
- **全量刷新与回前台三重事件补拉联动（`remoteStore.ts`）**：
  - 将 `refreshRaces()` 纳入客户端全量刷新序列 `refreshAll()`；
  - 在 `ensureClientWiring` 中监听 `visibilitychange`（切回可见）、`pageshow`（页面唤醒）与 `online`（网络重连）三重系统生命周期事件；手机唤醒回前台瞬间，立即触发 `client.ensureForegroundConnection()` 并主动补发 `refreshRaces()`，消除挂起期间错失的推送。
- **状态机增加 `racesLoaded` 门控区分（`remoteStore.ts` / `RacePage.tsx`）**：
  - `remoteStore` 引入持久化无关的瞬态标志位 `racesLoaded: boolean`（初始为 false，首次成功接收或确认无接口支持后置为 true）；
  - `RacePage.tsx` 增加守卫：在 `!racesLoaded` 阶段，优先展示 22px `BrandSpinner` +「赛马同步中…」（`racePageLoading`）骨架指示，继续保持轮询等待；只有当 `racesLoaded === true` 且全局赛马列表仍查无此 `raceId` 时，才真正展示「赛马不存在或尚未同步」，彻底消灭锁屏唤醒期间的假报错。

### 3. 完赛冲线角色直播分流与失败重试（`raceProjection.ts` + `RacePage.tsx` + `i18n`）

- **服务端投影与端侧完赛冲线口径收口（`src/main/remote/raceProjection.ts` / `RacePage.tsx`）**：
  - 服务端 `raceProjection.ts` 明确冲线状态契约：`stage === 'done'` 完赛阶段下，只要该角色实际存在会话（`!!g.sessions[role]`），`roleActive` 统一步入冲线完成态，杜绝阶段产物判定在 done 阶段返回 false 造成手机端误算；
  - 移动端 `RacePage.tsx` 泳道状态计算同构兜底：`race.stage === 'done' && hasSession ? 'finished' : laneStatus(...)`，确保完赛后角色统一展示「已冲线 🏁」。
- **泳道直播 Sheet 三态解耦与重试机制（`RacePage.tsx`）**：
  - 泳道详情抽屉解耦引入 `laneLoading`（加载中）、`laneFailed`（加载失败）与 `laneReloadNonce`（重试计数器）状态机；
  - 用户点按泳道头像时，立即进入 `laneLoading` 态并展示 14px `BrandSpinner` +「直播内容加载中…」；
  - 若网络超时或 RPC 异常，`loadRaceMessages` 返回 false 并转入 `laneFailed` 态，直观展示红叹号「直播内容加载失败」（`raceLaneLoadFailed`）及「重试」轻量按钮；
  - 仅在加载成功且该角色确实无消息输出时，才展示「暂无内容」，彻底杜绝将未拉取或网络报错误报为「等待中」。

---

## 三、研发与设计规范沉淀（`AGENTS.md`）

在根目录 `AGENTS.md`【移动端无硬线/无生硬嵌套框一体化规范（强制）】中沉淀第 73 条契约：

> 73. **移动端赛马初审实时预览、断连状态保留与完赛冲线契约（强制）**：AI 初审评审等待卡（`RaceDecisionCard`）必须周期拉取 `preJudge` 角色会话最新流式正文/思考行并以紧凑滚动区展示，桌面投影与 RPC 校验严禁排除内部临时角色 `preJudge`；锁屏/断连期间 `refreshRaces` 失败必须保留上一次成功列表快照，回前台三通道（`visibilitychange/pageshow/online`）与全量刷新（`refreshAll`）必须即刻补拉，详情页以 `racesLoaded` 区分同步中与真不存在以杜绝误报；完赛态（`stage === 'done'`）跑过角色（`sessions[role]` 存在）必须统一冲线收尾，泳道抽屉拉取严格分流加载中、加载失败与无内容三态，严禁将网络错误或加载中误显为「等待中」。

---

## 四、自动化测试与验证

1. **服务端赛马投影测试（`src/main/remote/raceProjection.test.ts`，6/6 PASS）**：
   - 验证 `done` 完赛阶段下跑过角色按冲线完成显示，手机端泳道不误判为等待中；
   - 验证 `preJudge` 角色进入角色列表配置与实时视图 `roleViews` 投影。
2. **移动端状态管理数据流测试（`mobile/src/store/remoteStore.raceFire.test.ts`，12/12 PASS）**：
   - 验证 `refreshRaces` 成功时置 `racesLoaded: true`；
   - 验证 `refreshRaces` 发生网络异常时保留上一次赛马列表，不冲空白屏；
   - 验证 `loadRaceMessages` 失败时保留旧缓存并返回 `false` 触发失败重试状态。
3. **全量编译与工程验证**：
   - `npm run build:mobile` 移动端生产打包成功；
   - `npm run typecheck`（Node + Web 双配置）类型检查零错误；
   - 移动端全量 71 个测试套件（300 项单测）全部通过。

---

> [← 返回功能列表总指引](../index.md) · [查阅变更日志](../00-changelog.md)
