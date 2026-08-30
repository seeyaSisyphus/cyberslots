# 4.75 手机端会话流时序交错与执行态渲染收口（流式文本前缀对齐 mergeStreamEcho + getMessages 忙碌免收敛 + 主进程流缓冲段边界 \n\n 分隔 + 标题点击菜单 + Working 局限执行流 + 停止按钮像素级对齐 + 键盘避让方向感知动效）

> 2026-08-26 落地 · 用户实操手机端反馈八处问题：「进对话先出流式文本后插消息导致跳变」「Ran 12→16→19→28 工具调用在文本上方长、本应隔开的段落缝在一起」「流式文字是一大块无换行段落」「无滚动条却残留一键贴底钮」「执行中工具/思考默认全折叠」「右上角 ⋯ 图标冗余希望点标题弹出」「新建对话在品牌 logo 前先闪 Working…」「中止按钮黑色中心太小」「输入框弹出/收起缺少优雅动效」。根因涉及流式回显与已落盘交错结构错配、流通道段边界信号缺失、RPC 读取孤儿态误收敛、状态机边界缺失及移动端交互适配遗漏——统筹收口为手机端会话流与交互契约对齐。

## 一、背景与问题归类

用户在手机端（远程控制 PWA）实测会话详情页，连续反馈了七处体验断裂点：

1. **进会话跳变**：回合进行中点进会话，先展示流式累积正文，等网络拉取回消息后工具行与用户气泡才插入上方，页面突兀跳变。
2. **文字/工具时序串位**：模型在工具调用与正文段落间交替输出时，界面没有像桌面端那样交错呈现（`文本→工具→文本→工具`），而是所有工具组被钉在正文上方持续增长（`Ran 6 → 7 → 12 → 16 → 28`），本应被工具隔开的多段正文全缝成一整块。
3. **无滚动条却悬浮贴底钮**：历史较短或内容收缩不满一屏时，页面明明无处可滚，中间却常驻悬浮「↓ 一键贴底」按钮。
4. **执行中默认全折叠**：回合明明在跑，工具组却全显示为完成态折叠行（`Ran N commands`），没有像桌面那样展开进行中的活动窗（`ActivityWindow`）与思考块（`ThinkingBlock`）。
5. **头部 ⋯ 冗余与点按目标**：右上角 ⋯ 图标在窄屏下挤占空间，手机端习惯直接点击标题弹出操作菜单。
6. **Working… 抢跑闪烁**：新建会话或加载阶段，Working… 补位指示器抢在品牌拉霸 logo 出现前闪现，语义错位。
7. **中止按钮视觉失真**：中止圆钮中心黑色方块过小（视觉仅 ≈5.4px），与桌面端 10.8px 实心方块比例不符。
8. **流式文字大块粘连**：同回合内被多个工具或思考分隔的 text 碎段在手机端流式通道中被无缝拼接成一整块无换行文本，阅读断裂。
9. **键盘弹出/收起动画缺失**：移动端输入法弹出时缺乏平滑上顶过渡，收起时缺乏自然下落动效。
---

## 二、根因分析与设计决策

### ① 流式累积与已落盘交错结构的前缀对齐（`mergeStreamEcho`）
- **旧实现缺陷**：`SessionPage` 原展示列表构建将本回合已落盘的 `text` 消息**全部过滤掉**，再把 `streamBySession` 里整回合累积文本作为一个虚拟 `liveText` 钉在列表末尾。然而桌面端的真实时序是 `foldMessage` 在遇到新工具/思考时收尾上一段文本并落盘，后续文本作为新消息产生，落盘消息本就是交错的；手机端把落盘正文全杀掉后，所有落盘工具组就被排到了虚拟正文上方，导致工具计数在正文上方持续堆叠。
- **设计决策**：引入纯函数 `mergeStreamEcho(messages, stream, liveCreatedAt)` 进行**分段前缀对齐**：
  - 提取本回合已落盘的所有正文段（含 `planDoc`）；
  - 沿累积文本游标前移，消耗匹配的落盘段（兼容段间 `\n\n` 分隔）；
  - 若最后落盘段是截断前缀（落盘快照滞后于流式冲刷），将剩余尾部**原位并入最后落盘段**（`streaming: true`），气泡不重、段不裂；
  - 若剩余尾部以 `\n\n` 段分隔开头（新段产生），将剥离分隔后的尾部作为新 `live` 气泡追加在列表尾；
  - 若首段都无法匹配（如手机锁屏/后台跳过累积、VPN 丢块或尾窗截断等内容分叉），**落盘消息作为权威基准绝不隐藏、绝不挪位**；算法改从流尾部定位最后落盘段（带段边界与位置守卫，防止代码块子串误判）：其后内容若以 `\n\n` 开头则追加 live 气泡，否则原地续写并入最后落盘段，定位不到则静默等待下次 refetch（秒级）收口，彻底消除分叉导致的前置文字被整体挪到列表底端（工具反在文字上方）以及 refetch 比 drip 快瞬态下的短暂重影缺陷；
  - 同步给流式回显增加 `tailLoaded` 门控——首次拉取完成前不渲染流式文本，彻底消除进会话时的跳变。

### ② `SessionManager.getMessages` 执行中免孤儿态收敛
- **旧实现缺陷**：`SessionManager.getMessages` 在每次同步读文件时都无条件调用 `reconcilePersistedMessages`，将 `in_progress/pending` 工具改判为 `canceled` 并剥掉 `streaming` 标记，甚至将收敛结果回写磁盘。手机端回合进行中通过 RPC `session.getMessages` 拉取数据时，拿到的工具全部变成了终态 `canceled`，导致 `ActivityGroup` 的 `active` 判定恒为 false，活动窗永远无法唤起，只能渲染为完成态折叠摘要。
- **设计决策**：在 `getMessages` 读盘后判断会话忙碌态（`this.isSessionBusy(sessionId)`：`running` / `awaiting` / `starting`），**会话在跑时直接返回原始落盘数据**（渲染层本就维持着实时状态，无需清洗），只有在会话空闲/退出后读取才做孤儿态收敛与回写。与渲染层 hydrate 的 `alive` 判定同口径。

### ③ 无滚动空间时的贴底态自动收敛
- **旧实现缺陷**：切会话滚动位置恢复逻辑对「此前离底」的缓存直接执行 `setAtBottom(false)` 并按比例设置 `scrollTop`。当新会话内容不满一屏时（`maxScroll <= 0`），设置 `scrollTop` 不会触发任何浏览器滚动事件，导致 `atBottom` 状态永远得不到纠正，一键贴底按钮永久残留。
- **设计决策**：
  - 恢复路径前置判断 `el.scrollHeight - el.clientHeight > 0`，不满一屏直接判定为贴底态；
  - `ResizeObserver` 增加补正分支：当内容因折叠收起或初次渲染收缩至不满一屏时，自动复位 `stickToBottomRef.current = true` 与 `setAtBottom(true)`。
  - 桌面端 `ChatView.tsx` 同步接入同款 RO 补正，消除潜在隐患。

### ④ 标题点击呼出菜单与 ⋯ 图标精简
- **设计决策**：移除右上角 ⋯ 按钮，将标题 `<span>` 改为 `<button>`，`flex-1` 撑满中栏提供舒适的大触控区；`titleMenuStyle` 从「贴 ⋯ 钮右缘」改为「贴标题下方、左缘与标题左缘对齐（右向不足时钳入屏内）」，点哪里菜单落在哪里，符合移动端主流交互范式。

### ⑤ `Working…` 指示器收紧至真实回合执行流
- **设计决策**：原判断条件 `busy && !hasVisibleActivity` 过于宽泛（包含了引擎冷启动 `starting` 与主进程投递在途 `dispatching`），且未做 `tailLoaded` 门控。将其收紧为：
  `turnBusy && tailLoaded && items.length > 0 && !hasVisibleActivity(shown)`
  - 启动中与加载中由头部胶囊、加载 spinner 及品牌 hero 承载，Working… 严格只在已有消息的回合执行流间隙作为补位出现。

### ⑥ 中止按钮图标像素级对齐桌面
- **设计决策**：移动端 `Ic stop` 原自绘路径 `rect 10×10` @24 viewBox（视觉占比仅 42%）替换为 lucide `Square` 原路径（`<rect width="18" height="18" x="3" y="3" rx="2" fill="currentColor"/>`），与桌面端 `<Square size={13} fill="currentColor"/>` 保持 83% 视觉占比，中心方块大小完全一致。

### ⑦ 移动端键盘避让垫高与方向感知动效
- **设计决策**：SessionPage 根容器底部接入 `useKeyboardInset()` 垫高元素（`height: kbInset`，`shrink-0` 防挤压），配合消息区 `flex-1` 随视口收缩。配置方向感知缓动：
  - 弹出：`160ms cubic-bezier(0.22, 0.61, 0.36, 1)`（ease-out 减速入位）；
  - 收起：`140ms cubic-bezier(0.55, 0.06, 0.68, 0.19)`（ease-in 加速下落，重力感）；
  - Android `interactive-widget=resizes-content` 下 inset 恒 0 保持系统锁步零开销。


### ⑧ 主进程流缓冲段边界检测与 `\n\n` 自动注入（`StreamBuffer`）
- **旧实现缺陷**：桌面端 `foldMessage` 依赖「尾部消息是否处于 streaming 态」在遇到思考/新工具事件时自动收尾上一段正文，后续输出开启新段独立落盘；而主进程 `remoteService.noteStreamDelta` 原设计将同回合所有 `text.delta` 粗粒度直接拼接到同一个流缓冲中下发 `session.stream`，导致手机端收到的增量流把被思考和工具隔开的多段正文无缝缝接成一块大文本，缺失段落感。
- **设计决策**：在 `src/main/remote/remoteService.ts` 重构流缓冲：
  - 定义 `StreamBuffer` 接口，包含 `sawDivider: boolean`、`produced: boolean` 与 `toolIds: Set<string>`；
  - 在 `thinking.delta`、新 `tool.upsert`（未见过的 `toolCallId`，过滤 Kimi 等引擎同 ID 状态刷新）、`permission.request` 到达时，通过 `noteStreamDivider` / `noteToolDivider` 标记段边界；
  - 边界判据严格基于 `produced`（本回合是否产出过正文）而非 `chunks` 长度，避免 600ms 批冲刷后 `chunks` 为空但边界事件到达导致的边界漏判；
  - 当 `sawDivider` 为真且下一批 `text.delta` 到达时，自动在文本前注入 `\n\n`（Markdown 段落分隔符），手机端天然分段排版；换回合或回合开头事件自动复位，不带多余空行；
  - `noteStreamDelta` 移除了丢弃裸 ``` 围栏 delta 的逻辑，使 `session.stream` 累积流与渲染层 `foldMessage` 落盘消息保持**逐字节严格一致**，消除了系统性内容分叉源（空代码块的渲染顾虑由渲染层 `buildStream` 与 `MdFenceScope`/`MdCodeBlock` 统一兜底）。

## 三、代码落地清单

| 文件 | 改动性质 | 核心改动说明 |
|---|---|---|
| `mobile/src/components/turnFold.ts` | 新增纯函数 | 新增 `mergeStreamEcho` 前缀对齐算法与 `StreamEchoMerge` 接口；支持落盘原位保留、截断续写并入、新段追加、以及落盘永不移位/尾部精准定位的分叉高可用退避 |
| `mobile/src/components/turnFold.streamEcho.test.ts` | 新增单测 | 覆盖 17 大场景：空流、快照领先、续写并入、新段追加、无落盘正文、冲刷滞后、分叉退避落盘原位保留、开头丢块、末段定位、分叉续写、子串守卫、planDoc 参与对齐、端到端交错渲染及真实前置中文段序错位回归防御 |
| `mobile/src/components/TurnParts.tsx` | 图标修正 | `Ic stop` 换用 lucide Square 18×18 原路径，视觉占比从 42% 提至 83% |
| `mobile/src/pages/SessionPage.tsx` | 核心交互与渲染 | 1. 列表构建全量接入 `mergeStreamEcho` 消除朴素过滤，落盘段原位保留、流尾巴精准续写追加；`items` 消费 `shown` 单一渲染管线<br>2. 恢复路径与 RO 增加无滚动空间贴底补正<br>3. 移除 ⋯ 按钮，标题改为触发菜单按钮，重算左对齐定位<br>4. Working… 收紧为 `turnBusy` + `tailLoaded` + `items.length > 0`<br>5. 底部接入 `useKeyboardInset` 垫高与方向感知动效 |
| `src/main/engine/SessionManager.ts` | 后端读取修复 | `getMessages` 在 `this.isSessionBusy(sessionId)` 时跳过 `reconcilePersistedMessages`，保护实时进行态 |
| `src/renderer/src/components/ChatView.tsx` | 桌面端对齐 | ResizeObserver 增加内容不满一屏时的贴底态自动收敛分支 |
| `src/main/remote/remoteService.ts` | 主进程流通道增强 | 重构 `StreamBuffer`；新增 `noteStreamDivider` 与 `noteToolDivider`，在思考、新工具行与审批卡边界自动向 `session.stream` 增量注入 `\n\n`；移除围栏 delta 丢弃以保证流与落盘逐字节一致 |
| `src/main/remote/remoteService.streamDivider.test.ts` | 新增单测 | 覆盖思考/工具/审批边界注入、同 ID 刷新免切、换回合复位、冲刷空窗边界时序、围栏 delta 原样保留 4 项场景 |

---

## 四、验证结果

1. **类型检查与构建**：
   - `npm run typecheck`（主工程 Node + Web 双配置）零报错；
   - `mobile/` 下 `npm run build`（`tsc --noEmit` + `vite build`）顺利输出产物。
2. **算法单元测试**：
   - `npx vitest run mobile/src/components/turnFold.streamEcho.test.ts` 17/17 全部通过。
3. **流缓冲段边界单测**：
   - `npx vitest run src/main/remote/remoteService.streamDivider.test.ts` 4/4 全部通过。
4. **视觉与几何探针**：
   - 使用构建产物 CSS 与真实定位数学在 390×844 视口下验证短标题、长标题截断、菜单弹出左对齐及执行中状态，无溢出与错位。

> [← 返回总览](../index.md)
