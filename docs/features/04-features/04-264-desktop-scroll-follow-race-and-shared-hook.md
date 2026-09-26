# 4.264 双端流式贴底跟随竞争收口 · `useStickToBottom` 桌面唯一实现

> 对应模块：`src/renderer/src/hooks/useStickToBottom.ts`、`src/renderer/src/components/ChatView.tsx`、`src/renderer/src/components/SideChatPanel.tsx`、`src/renderer/src/components/race/RaceLane.tsx`、`src/renderer/src/components/SubagentTranscript.tsx`、`mobile/src/components/StreamPane.tsx`
> 索引导航：[返回功能总表](../index.md) · [查看更新记录](../00-changelog.md)

---

## 一、问题背景与用户痛点

用户报障：

> 「桌面端流式输出时上滑，又被自动贴底了，有竞争」
> 「赛马环节过程上滑也有问题」

即：AI 正在输出时向上滚去看历史，视口立刻被拽回底部；越流越粘，几乎无法阅读上翻的内容。赛马泳道（`RaceLane`）与子代理过程流（`SubagentTranscript`）同病。

---

## 二、根因：不是「贴底逻辑写错」，而是多处副本共有的一个竞争

### 1. 失败链（必现，非偶发）

老实现的判定与执行分居两处，且**只有 onScroll 一个信息源**：

- **判定**：`stickToBottom` 只由 `onScroll` 的「距底 < 80px」读数维护；
- **执行**：`items` 变化或 `ResizeObserver` 内容高度变化时，只要 `stickToBottom` 为真就 `scrollTop = scrollHeight`。

于是流式输出期：

1. 用户滚轮上滑 → 输入事件交给**合成器线程**，滚动**先**在合成器生效；
2. 同一帧内容又长高了 → `ResizeObserver` 回调**先**到主线程，此刻主线程读到的 `scrollTop` 还没跟上用户这次滚动 → 读数仍是「距底 0px」；
3. 于是 `scrollTop = scrollHeight` 把用户刚滚出来的位置**抹掉**（钉回底部）；
4. 用户这次滚动的 `scroll` 事件**随后**才投递，读到的又是被抹平后的贴底位置 → `near=true` → 跟随状态被「确认」保留。

第 3 步是**破坏**、第 4 步是**伪装**：两者叠加后系统状态自洽，用户看到的却是「上滑无效」。

### 2. 判据：功能设计遗漏（收口）

移动端在 §4.182 已用「两级打断信号 + 回滚复挂门禁」解决**同一类**问题（AGENTS.md 契约 118），而桌面端从未落地该契约 —— 属「同一条交互契约只规划了移动端、桌面端漏规划」的设计遗漏，非纯代码 bug。且桌面端把同一份贴底逻辑**手写了 4 份**（`ChatView` / `SideChatPanel` / `RaceLane` / `SubagentTranscript`）+ 共享件 1 份（`useStickToBottom`，供 `BrowserPanel` / `ComputerPanel`），缺陷在每份里独立存在 —— 属「公共能力未收口」的同类遗漏。

---

## 三、核心架构：三道闸（缺一即复发）

`src/renderer/src/hooks/useStickToBottom.ts` 升级为**桌面唯一实现**，所有贴底面统一复用：

| 闸 | 机制 | 挡住什么 |
|---|---|---|
| **① 输入层立即打断** | `wheel` / 触摸拖动在**滚动生效之前**就置粘性打断（`interrupt`），方向只看输入设备自身位移、**不看 `scrollTop`**（后者会被钉底篡改） | 不给 `ResizeObserver` 抢在中间帧钉底的机会 |
| **② 位置归属校验** | `writeBottom` 前比对 `lastWritten`：视口已不在「我们上次留下的位置」就一律不写（`touchActive` 期间同样不写） | **纯位置事实，与事件投递时序无关** —— 事件早到晚到都不会误钉 |
| **③ 粘性打断 + 复挂门禁** | 打断置位后 `near=true` 的读数**不得**单凭自己恢复跟随；须「用户明确向下回滚（`downwardIntent`）且真实到底缘（`atEdge`）」或点击「回到底部」才复位 | 惯性残帧 / 程序化补偿伪装成贴底 |

### 关键设计决策

- **`atBottom`（按钮显隐 + 位置记忆）用 80px 的 `near` 口径，清粘性打断也必须用 `near`**。滚轮一格约 100px，下滚后停在距底 12~80px 是常态；若清除只在 12px 内，用户会卡进**「`canFollow()` 恒假（静默不跟随）但 `atBottom=true`（按钮也不显示）」的死区**，而内容在视口下方增高**不产生 scroll 事件**，该状态**无法自愈**。此坑由对抗审核发现，已补回归锚点（先红后绿）。
- **外部 `interrupt()` 不置 `upwardGesture`**：`upwardGesture` 语义是「手势进行中」，跳转是程序化动作、没有「手势结束」来复位它。若误置，靠 120ms 静止窗口复挂的通道会被永久废掉。该语义同样由对抗审核指出并已补锚点。
- **`resetKey` 必须取数据层稳定 id**：`SubagentTranscript` 原用渲染项 key，回合封闭时渲染项会被 fold 改名（`w-${turnId}`）→ resetKey 突变 → 强制钉底，把正在上翻的用户拽回。改用原始条目的 `seq`。
- **`items` 需稳定引用**：`ChatView` 的 `ui?.messages ?? []` 每次渲染都是新数组，会让 items effect 每渲染都跑；补模块级空数组常量（`RaceLane` 早有 `EMPTY_MESSAGES`）。

---

## 四、落地清单

- **`useStickToBottom.ts`**（唯一实现）：三闸 + `resetKey` 守卫窗口（`SWITCH_GUARD_MS=500`）+ 「内容不满一屏复位贴底」+ 可选 `restoreRatio` / `onPersist` 回调。
- **`ChatView.tsx`**：删掉私有 `switchGuard` / `onScroll` / `scrollToBottom` / 三段贴底 effect（约 90 行），改挂共享件；`TurnRail` 刻度条与 `QuestionPin` 吸顶胶囊的跳转接 `stick.interrupt`，消除「跳转后落点被在途推流拽回底部」的同源竞争。
- **`SideChatPanel.tsx` / `RaceLane.tsx` / `SubagentTranscript.tsx`**：三份私有贴底实现删除，改挂共享件（阈值统一 80px；此前各为 60/60/40）。
- **`TurnRail.tsx` / `QuestionPin.tsx`**：新增可选 `onBeforeJump` 回调，跳转前先打断跟随。
- **`mobile/src/components/StreamPane.tsx`**（赛马泳道 / 子代理过程流共用只读阅读区）：同缺陷同修，落同一套三闸（`interruptedRef` / `upwardRef` / `downwardRef` / `lastWrittenRef`），清粘性打断用 48px 的 `near` 口径。

---

## 五、验证

### 回归锚点

- `src/renderer/src/hooks/useStickToBottom.test.tsx` —— **13 例**（三道闸各自独立、复挂两通道、死区、触摸慢拖、外部 `interrupt` 语义、按钮、回调接线）。
- `mobile/src/components/StreamPane.test.tsx` —— **8 例**（新增 2 例竞争场景）。

### 可失败性自检（反例验证，非假绿）

- 退回旧行为（`/tmp` 临时副本替换后跑测）→ **7/11 例转红**，含三道闸各自的门禁；
- 单独禁掉闸 1（wheel 分支）→ **5 例转红**；
- 单独注入「外部 `interrupt()` 置 `upwardGesture=true`」→ 专设锚点精确报红（`expected false to be true`）；
- 单独把清粘性打断退回 `atEdge` 口径 → 死区锚点报红（`expected 1750 to be 2200`）。

### 全量

- 桌面 `src/renderer/src/{hooks,components}` + 手机端 `mobile/src/components`：**198 文件 / 1300 例全绿**。
- `npm run typecheck:web` 零错误（含 `hooks-guard` / `check-reuse` / `ui-guard`）。

### 待实测

真机流式输出期的**滚轮与触控板**两通道未实测（jsdom 无合成器时序，无法在单测内复现该竞态）。最小复现：流式中滚轮上滑观察是否被拽回；再下滚停在距底约 50px，确认跟随仍活着（内容继续输出时应继续贴底）。

---

## 六、已知窄边界（如实记录，本次未改）

`scrollToBottom` 的**平滑滚动途中**（`behavior: 'smooth'` 异步进行）位置归属校验会拒绝非强制写入；若此刻到达 >80px 的新内容，落点会停在旧底、跟随掉线一次（再滚一下自愈）。此行为**与修复前同形**（非本次引入的回归），修它需引入「平滑滚动进行中」的时间窗判定，复杂度与收益不划算，留作已知取舍。
