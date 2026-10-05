/**
 * mdFence 事故固件（形态 C：工具调用回执围栏，唯一真源，双端渲染测试共用同一输入）。
 *
 * 事故现场：会话 `5f90ee34-2765-4c47-8c4a-7044c576eb04`（手机端「移动端赛马对话排序异常」），
 * 用户报障原文「手机端那句继续的结果样式渲染有问题，非正常态」。
 *
 * 引擎把「想发起工具调用」的念头序列化成正文吐出：围栏 ``` 粘着
 * `call:default_api:edit{…}` 回执头（合法语言标识不含冒号与花括号，该签名与一切真代码块
 * 正交）。本机全语料普查（2026-09-30，57k 条 kind:'text'）：命中回执行 19 条，
 * 其中 17 条为单行裸 dump（仅开栏、无收尾 —— 渲染为空块，刻意不动）；真出事的是这两条：
 *
 *  ① 配平形态（`MD_FENCE_ECHO_BALANCED_TEXT`，4 行 / 1763 字符）：
 *     ```call:default_api:edit{…}      ← 开栏粘回执头
 *     PUT 764.=764:                    ← 块体（diff 回显）
 *     +> 最后更新：…}           ← 粘尾闭栏（闭栏粘在 JSON 收尾大括号后）
 *     ```                              ← 独立闭栏（双写）
 *     缺陷形态：渲染成标题为 `call` 的代码卡（用户截图）。
 *
 *  ② 未配平形态（`MD_FENCE_ECHO_UNPAIRED_TEXT`，20 行 / 2941 字符）：开栏 + 块体 +
 *     末行粘尾闭栏、无独立闭栏 → `analyzeFences` 归入 unpaired（CommonMark 不认粘尾闭栏）。
 *     缺陷形态：整段块体（19 行）被吞进代码块。
 *
 * 期望输出（`MD_FENCE_ECHO_*_EXPECTED`）由源文本**机械推导**（摘围栏标记、块体归位
 * 正文、保留回执头与全部行内容），非由实现生成 —— 实现漂移即断言失败。
 *
 * 红线（写死）：本固件只允许被 `stripToolCallEchoFences` 归一为 EXPECTED；
 * 严禁手工编辑、严禁格式化 —— 双端渲染测试共用同一输入并断言同一输出。
 */

/** ① 配平形态原文（4 行 / 1763 字符，逐字节）。 */
export const MD_FENCE_ECHO_BALANCED_TEXT: string = [
  "```call:default_api:edit{i:Updating last update line in docs/features/index.md,input:[docs/features/index.md#5962]",
  "PUT 764.=764:",
  "+> 最后更新：2026-09-30（**移动端赛马宿主「进行中优先/最近更新」排序识别（契约 250 补齐）** —— 详见 [04-features/04-20-model-racing.md](04-features/04-20-model-racing.md) 与 [00-changelog.md](00-changelog.md) 同日条目；**用量趋势图横轴时间智能瘦身与基轴同心微圆点刻度（契约 280）** —— 详见 [04-features/04-16-usage-stats.md](04-features/04-16-usage-stats.md) 与 [00-changelog.md](00-changelog.md) 同日条目；**桌面端模型提问与权限审批卡容器 px-6 内缩收敛 720px 与正文/TopRails 绝对同宽同轴对齐（契约 80）** —— 详见 [04-features/04-03-conversation.md](04-features/04-03-conversation.md) 与 [00-changelog.md](00-changelog.md) 同日条目；**移动端吸顶提问胶囊定位事务与后台历史续载并发拉扯根治 + 胶囊去闪烁（契约 279）** —— 详见 [04-features/04-289-mobile-scroll-question-pin-jump-concurrency.md](04-features/04-289-mobile-scroll-question-pin-jump-concurrency.md) 与 [00-changelog.md](00-changelog.md) 同日条目；**文本截断与行高下伸部 Descender 安全守卫 + 总控台赛马行状态槽位定宽对齐** —— 详见 [04-features/04-288-descender-clipping-guard-and-race-strip-alignment.md](04-features/04-288-descender-clipping-guard-and-race-strip-alignment.md) 与 [00-changelog.md](00-changelog.md) 同日条目；**顶部渐隐遮罩双端单一真源与「回到底部」胶囊唯一实现** —— 详见 [04-features/04-287-fade-mask-single-source-and-back-to-bottom-unification.md](04-features/04-287-fade-mask-single-source-and-back-to-bottom-unification.md) 与 [00-changelog.md](00-changelog.md) 同日条目；**赛马结果卡「人工放行后仍显示未交付」根治** —— 详见 [04-features/04-20-model-racing.md](04-features/04-20-model-racing.md) 与 [00-changelog.md](00-changelog.md) 同日条目；**模型正文误渲染代码块根治（契约 277）** —— 详见 [04-features/04-286-markdown-fence-prose-block-normalization-and-render-shell.md](04-features/04-286-markdown-fence-prose-block-normalization-and-render-shell.md) 与 [00-changelog.md](00-changelog.md) 同日条目）· 代码仓库 d:\\demo\\cyberslots}```",
  "```",
].join('\n');

/** ① 配平形态期望输出（1754 字符）：摘围栏、留回执头、独立闭栏行清空。 */
export const MD_FENCE_ECHO_BALANCED_EXPECTED: string = [
  "call:default_api:edit{i:Updating last update line in docs/features/index.md,input:[docs/features/index.md#5962]",
  "PUT 764.=764:",
  "+> 最后更新：2026-09-30（**移动端赛马宿主「进行中优先/最近更新」排序识别（契约 250 补齐）** —— 详见 [04-features/04-20-model-racing.md](04-features/04-20-model-racing.md) 与 [00-changelog.md](00-changelog.md) 同日条目；**用量趋势图横轴时间智能瘦身与基轴同心微圆点刻度（契约 280）** —— 详见 [04-features/04-16-usage-stats.md](04-features/04-16-usage-stats.md) 与 [00-changelog.md](00-changelog.md) 同日条目；**桌面端模型提问与权限审批卡容器 px-6 内缩收敛 720px 与正文/TopRails 绝对同宽同轴对齐（契约 80）** —— 详见 [04-features/04-03-conversation.md](04-features/04-03-conversation.md) 与 [00-changelog.md](00-changelog.md) 同日条目；**移动端吸顶提问胶囊定位事务与后台历史续载并发拉扯根治 + 胶囊去闪烁（契约 279）** —— 详见 [04-features/04-289-mobile-scroll-question-pin-jump-concurrency.md](04-features/04-289-mobile-scroll-question-pin-jump-concurrency.md) 与 [00-changelog.md](00-changelog.md) 同日条目；**文本截断与行高下伸部 Descender 安全守卫 + 总控台赛马行状态槽位定宽对齐** —— 详见 [04-features/04-288-descender-clipping-guard-and-race-strip-alignment.md](04-features/04-288-descender-clipping-guard-and-race-strip-alignment.md) 与 [00-changelog.md](00-changelog.md) 同日条目；**顶部渐隐遮罩双端单一真源与「回到底部」胶囊唯一实现** —— 详见 [04-features/04-287-fade-mask-single-source-and-back-to-bottom-unification.md](04-features/04-287-fade-mask-single-source-and-back-to-bottom-unification.md) 与 [00-changelog.md](00-changelog.md) 同日条目；**赛马结果卡「人工放行后仍显示未交付」根治** —— 详见 [04-features/04-20-model-racing.md](04-features/04-20-model-racing.md) 与 [00-changelog.md](00-changelog.md) 同日条目；**模型正文误渲染代码块根治（契约 277）** —— 详见 [04-features/04-286-markdown-fence-prose-block-normalization-and-render-shell.md](04-features/04-286-markdown-fence-prose-block-normalization-and-render-shell.md) 与 [00-changelog.md](00-changelog.md) 同日条目）· 代码仓库 d:\\demo\\cyberslots}",
  "",
].join('\n');

/** ② 未配平形态原文（20 行 / 2941 字符，逐字节）。 */
export const MD_FENCE_ECHO_UNPAIRED_TEXT: string = [
  "```call:default_api:edit{i:Adding mobile race host sort section to 04-20-model-racing.md,input:[docs/features/04-features/04-20-model-racing.md#4109]",
  "PUT >173:",
  "+- **★ 移动端赛马宿主「进行中优先 / 最近更新」排序识别（2026-09-30，功能设计遗漏收口，契约 250 补齐）**：",
  "+  - **① 痛点与根因（功能设计遗漏收口）** —— 用户附截图反馈：桌面端「进行中优先」已能识别赛马对话排到最前，但手机端赛马的对话未按进行中优先筛选规则排到前面，中间还隔着几个完成的对话（实测样本：宿主会话「移动端滚动闪烁」自身最后更新为 09:48，名下赛马执行者跑到 11:25，但在移动端列表中沉于第 7 位）。根因在于移动端家族时间戳冒泡与状态排序的系统设计遗漏：",
  "+    1. **家族冒泡断链**：桌面端依靠 `linkRaceRoleFamilies` 启动期自愈将赛马角色会话（`raceId`）挂接至宿主 `parentId`（契约 250），全量会话宇宙中角色会话的最新活动时间可直接自底向上冒泡至宿主；但移动端受 `isRemoteVisible` 安全白名单限制，`session.list` 一律排除了角色会话，导致手机端家族宇宙内缺失了「角色会话 -> 宿主」这一关键血统边，宿主会话只能按自身旧 `updatedAt` 排序而严重沉底；",
  "+    2. **梯队接管缺位**：移动端「进行中优先」（`sortKey === 'status'`）排序此前纯粹依据会话自身 `statusRank(s.status)`，而赛马执行期间所有回合都发生于角色会话，宿主自身 `status` 通常为 `idle` 或 `closed`（归入最末第 3 梯队），未按名下活跃赛马的态势进行梯队接管。",
  "+  - **② 服务端 activeAt 投影扩展（`src/shared/remote.ts`、`mobile/src/rpc/protocol.ts`、`src/main/remote/raceProjection.ts`）** —— 在 `RemoteRaceGroup` 增加可选字段 `activeAt?: number`（角色会话最大 `updatedAt`）。`toRemoteRaceGroup` 遍历赛马名下各角色会话的 `SessionMeta` 动态聚合最大 `updatedAt` 并下发，无角色会话时安全缺省（不下发，客户端向后兼容回落 `updatedAt`）。",
  "+  - **③ 客户端家族后代节点内存合成（`mobile/src/components/sessionTree.tsx`）** —— 新增纯函数 `raceFamilyUniverse(universe, signals)`：为名下有赛马活动的每个宿主，在排序期内存合成一个挂在宿主 `parentId: hostId` 下的虚拟家族后代节点（`__race__${hostId}`，`updatedAt: activeAt`）。该节点仅在计算 `computeFamilyTimestamps` 时生效，不进展示集、不落盘、不篡改会话自身 `updatedAt`，与桌面端家族冒泡机制严格同口径。",
  "+  - **④ 赛马信号与状态排序梯队接管（`mobile/src/components/RaceStatusPill.tsx`、`mobile/src/components/sessionTree.tsx`）** —— 在 `RaceStatusPill.tsx` 抽象 `RaceSortSignal` 接口与 `raceHostSignals(races)` 纯函数，宿主提示复用 `mobileRaceHintForSession` 保证与卡片状态图标单一真源；`sortSessions` 扩充第 5 参数 `raceSignals`，其 `rankOf` 函数在宿主自身处于空闲梯队（`own < SESSION_STATUS_RANK.idle` 时以自身为准不越权）时，由赛马提示接管梯队：`hint === 'running'` 接管为 `running` 梯队（0），`hint === 'awaiting'` 接管为 `awaiting` 梯队（1），兼顾自身明确状态的权威性。",
  "+  - **⑤ 首页与搜索页同构接线（`mobile/src/pages/HomePage.tsx`、`mobile/src/components/SearchSheet.tsx`）** —— 首页列表传参 `raceSignals` 驱动排序；搜索抽屉空搜索「最近活跃」列表通过 `raceFamilyUniverse` 补齐家族边，消除跨页面排序口径漂移。",
  "+  - **⑥ 研发规范沉淀** —— 根目录 `AGENTS.md` 契约 22（会话展示时间与家族排序键解耦契约）补充移动端赛马角色家族冒泡合成与梯队接管强制约束。",
  "+  - **⑦ 验证** —— 新增与受影响测试 **4 个套件 39 项单测 100% 绿灯**：",
  "+    1. `src/main/remote/raceProjection.test.ts`：角色会话最大 `updatedAt` 聚合与缺省不下发断言；",
  "+    2. `mobile/src/components/RaceStatusPill.test.ts`：`raceHostSignals` 提示同口径与 `activeAt` 取最大值及缺省回落断言；",
  "+    3. `mobile/src/components/sessionTree.test.ts`：赛马合成家族节点冒泡把宿主顶起、空闲宿主进 running/awaiting 梯队、会话自身明确状态不被越权改写、合成节点不改写宿主真实 `updatedAt` 4 项断言；",
  "+    4. `mobile/src/pages/HomePage.raceSort.test.tsx`：端到端 DOM 顺序渲染断言（默认「最近更新」赛马在跑宿主排在已完成对话之前、「进行中优先」进 running 梯队居首胜过更旧的普通 running 对话、赛马已完成对照不误顶起）；",
  "+    5. 契约 203 可失败性反向自检已实测（变异 ① 关掉家族合成节点导致 3 项用例报错报红；变异 ② 关掉梯队接管导致 2 项用例报错报红；变异 ③ 投影去掉 `activeAt` 导致 1 项用例报错报红，还原后全部复绿）；",
  "+    6. 全量移动端测试 1105 项通过；`npm run scope:check` 验证本改动范围文件全部受控。",
  "+    **待用户实测**：手机端在存在正在运行的赛马时打开首页，验证默认「最近更新」与「进行中优先」排序下赛马宿主均浮动在列表前列。}```",
  "",
].join('\n');

/** ② 未配平形态期望输出（2935 字符）：摘开栏与粘尾闭栏。 */
export const MD_FENCE_ECHO_UNPAIRED_EXPECTED: string = [
  "call:default_api:edit{i:Adding mobile race host sort section to 04-20-model-racing.md,input:[docs/features/04-features/04-20-model-racing.md#4109]",
  "PUT >173:",
  "+- **★ 移动端赛马宿主「进行中优先 / 最近更新」排序识别（2026-09-30，功能设计遗漏收口，契约 250 补齐）**：",
  "+  - **① 痛点与根因（功能设计遗漏收口）** —— 用户附截图反馈：桌面端「进行中优先」已能识别赛马对话排到最前，但手机端赛马的对话未按进行中优先筛选规则排到前面，中间还隔着几个完成的对话（实测样本：宿主会话「移动端滚动闪烁」自身最后更新为 09:48，名下赛马执行者跑到 11:25，但在移动端列表中沉于第 7 位）。根因在于移动端家族时间戳冒泡与状态排序的系统设计遗漏：",
  "+    1. **家族冒泡断链**：桌面端依靠 `linkRaceRoleFamilies` 启动期自愈将赛马角色会话（`raceId`）挂接至宿主 `parentId`（契约 250），全量会话宇宙中角色会话的最新活动时间可直接自底向上冒泡至宿主；但移动端受 `isRemoteVisible` 安全白名单限制，`session.list` 一律排除了角色会话，导致手机端家族宇宙内缺失了「角色会话 -> 宿主」这一关键血统边，宿主会话只能按自身旧 `updatedAt` 排序而严重沉底；",
  "+    2. **梯队接管缺位**：移动端「进行中优先」（`sortKey === 'status'`）排序此前纯粹依据会话自身 `statusRank(s.status)`，而赛马执行期间所有回合都发生于角色会话，宿主自身 `status` 通常为 `idle` 或 `closed`（归入最末第 3 梯队），未按名下活跃赛马的态势进行梯队接管。",
  "+  - **② 服务端 activeAt 投影扩展（`src/shared/remote.ts`、`mobile/src/rpc/protocol.ts`、`src/main/remote/raceProjection.ts`）** —— 在 `RemoteRaceGroup` 增加可选字段 `activeAt?: number`（角色会话最大 `updatedAt`）。`toRemoteRaceGroup` 遍历赛马名下各角色会话的 `SessionMeta` 动态聚合最大 `updatedAt` 并下发，无角色会话时安全缺省（不下发，客户端向后兼容回落 `updatedAt`）。",
  "+  - **③ 客户端家族后代节点内存合成（`mobile/src/components/sessionTree.tsx`）** —— 新增纯函数 `raceFamilyUniverse(universe, signals)`：为名下有赛马活动的每个宿主，在排序期内存合成一个挂在宿主 `parentId: hostId` 下的虚拟家族后代节点（`__race__${hostId}`，`updatedAt: activeAt`）。该节点仅在计算 `computeFamilyTimestamps` 时生效，不进展示集、不落盘、不篡改会话自身 `updatedAt`，与桌面端家族冒泡机制严格同口径。",
  "+  - **④ 赛马信号与状态排序梯队接管（`mobile/src/components/RaceStatusPill.tsx`、`mobile/src/components/sessionTree.tsx`）** —— 在 `RaceStatusPill.tsx` 抽象 `RaceSortSignal` 接口与 `raceHostSignals(races)` 纯函数，宿主提示复用 `mobileRaceHintForSession` 保证与卡片状态图标单一真源；`sortSessions` 扩充第 5 参数 `raceSignals`，其 `rankOf` 函数在宿主自身处于空闲梯队（`own < SESSION_STATUS_RANK.idle` 时以自身为准不越权）时，由赛马提示接管梯队：`hint === 'running'` 接管为 `running` 梯队（0），`hint === 'awaiting'` 接管为 `awaiting` 梯队（1），兼顾自身明确状态的权威性。",
  "+  - **⑤ 首页与搜索页同构接线（`mobile/src/pages/HomePage.tsx`、`mobile/src/components/SearchSheet.tsx`）** —— 首页列表传参 `raceSignals` 驱动排序；搜索抽屉空搜索「最近活跃」列表通过 `raceFamilyUniverse` 补齐家族边，消除跨页面排序口径漂移。",
  "+  - **⑥ 研发规范沉淀** —— 根目录 `AGENTS.md` 契约 22（会话展示时间与家族排序键解耦契约）补充移动端赛马角色家族冒泡合成与梯队接管强制约束。",
  "+  - **⑦ 验证** —— 新增与受影响测试 **4 个套件 39 项单测 100% 绿灯**：",
  "+    1. `src/main/remote/raceProjection.test.ts`：角色会话最大 `updatedAt` 聚合与缺省不下发断言；",
  "+    2. `mobile/src/components/RaceStatusPill.test.ts`：`raceHostSignals` 提示同口径与 `activeAt` 取最大值及缺省回落断言；",
  "+    3. `mobile/src/components/sessionTree.test.ts`：赛马合成家族节点冒泡把宿主顶起、空闲宿主进 running/awaiting 梯队、会话自身明确状态不被越权改写、合成节点不改写宿主真实 `updatedAt` 4 项断言；",
  "+    4. `mobile/src/pages/HomePage.raceSort.test.tsx`：端到端 DOM 顺序渲染断言（默认「最近更新」赛马在跑宿主排在已完成对话之前、「进行中优先」进 running 梯队居首胜过更旧的普通 running 对话、赛马已完成对照不误顶起）；",
  "+    5. 契约 203 可失败性反向自检已实测（变异 ① 关掉家族合成节点导致 3 项用例报错报红；变异 ② 关掉梯队接管导致 2 项用例报错报红；变异 ③ 投影去掉 `activeAt` 导致 1 项用例报错报红，还原后全部复绿）；",
  "+    6. 全量移动端测试 1105 项通过；`npm run scope:check` 验证本改动范围文件全部受控。",
  "+    **待用户实测**：手机端在存在正在运行的赛马时打开首页，验证默认「最近更新」与「进行中优先」排序下赛马宿主均浮动在列表前列。}",
  "",
].join('\n');

/** 固件定位与指纹（篡改即测试失败：fingerprint 与字符数都被断言）。 */
export const MD_FENCE_ECHO_META = {
  balanced: {
    sessionId: '5f90ee34-2765-4c47-8c4a-7044c576eb04',
    messageId: '3981018a-6c83-4354-82f5-e6aca9422013',
    chars: 1763,
    lines: 4,
    fnv1a64: '4e80db7036c9319a',
    expectedChars: 1754,
    expectedFnv1a64: 'e54d142e7db52704',
  },
  unpaired: {
    sessionId: '5f90ee34-2765-4c47-8c4a-7044c576eb04',
    messageId: '42fe25f3-ee2c-4da4-837f-b7c26d1abba2',
    chars: 2941,
    lines: 20,
    fnv1a64: 'a409d1d37ae32605',
    expectedChars: 2935,
    expectedFnv1a64: '1cb90ff4bd259981',
  },
} as const;
