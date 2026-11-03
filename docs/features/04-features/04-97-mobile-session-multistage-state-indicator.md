# 4.97 手机端会话多阶段状态指示与流尾 Working 分层收口

## 4.97.1 用户诉求与设计背景

用户在移动端 PWA（`mobile/`）实际使用会话过程中连续反馈了多处状态与指示器体验问题：
1. **状态阶段模糊**：手机端点击发送或排队时，界面缺乏精准的在途阶段感知（无法直观区分是直发 RPC 在途还是排队 RPC 在途）；
2. **加载中与 Working 冲突共现**：进入新会话或切换会话时，尾部消息尚未拉取完成（`tailLoaded === false`）或处于空会话引导态时，流尾指示器（`Working…` / `派发中…`）与「正在加载…」或品牌拉霸引导卡片同时渲染在界面上，造成多重 loading 视觉混乱；
3. **引擎启动态虚假 Working**：会话处于 `session.status === 'starting'`（引擎冷启动中）时，头部胶囊已显示「启动中」，但左下角消息流尾同时冒出 `Working…` 呼吸指示器，误导用户以为回合已在真实执行。

### 根因分析（黄金判据：功能设计遗漏与状态机精准收口）
此前移动端会话状态感知与指示器逻辑存在三处设计粗粒度与边界遗漏：
- ① **在途阶段未细分**：此前发送与排队仅通过粗粒度 `sending` 混杂处理，未细化直发 `派发中` 与入队 `排队中` 的阶段语义，手机刚发出 RPC 时若桌面因网络或繁忙尚未开始调度，用户无法确知当前是在排队还是已在派发；
- ② **流尾指示器缺失首屏与空会话门控**：流尾指示器原判定仅检查 `!hasVisibleActivity(shown)`，未检查 `tailLoaded && items.length > 0` 门控条件，导致尾部消息异步拉取中或新会话品牌引导期间，流尾指示器抢跑闪烁；
- ③ **启动中（starting）与回合执行中（turnBusy）未分层**：流尾指示器回退条件使用了广义 `busy`（包含了 `session.status === 'starting'` 引擎冷启动态与 `dispatching`），导致引擎尚未就绪、无实际回合执行时，流尾即错误呈现 `Working…`；
- ④ **切会话瞬态残留**：在途发送状态（`sending` / `enqueuing`）未在会话切换 effect 中重置，存在跨会话瞬态残留风险。

属「手机端会话状态感知与流尾指示器只按全局粗粒度 `busy` 规划、漏掉了『RPC 发送/排队在途阶段精确分流 + 消息加载/空会话指示器互斥 + 引擎启动与回合执行分层展示』」的功能设计遗漏与状态机精准收口。

---

## 4.97.2 落地细节

### 1. 头部状态胶囊四阶段精确分流（`mobile/src/pages/SessionPage.tsx`）
头部胶囊文案根据真实会话与 RPC 阶段呈现：
```tsx
{busy && (
  <span className="flex shrink-0 items-center gap-1.5 text-[11px]" style={{ color: 'var(--ink-soft)' }}>
    <BrandSpinner size={12} /> {sending ? '派发中' : enqueuing ? '排队中' : engineStarting ? '启动中' : '执行中'}
  </span>
)}
```
- `sending`：直发 RPC 请求网络在途中 → 显「派发中」；
- `enqueuing`：排队 RPC 请求网络在途中 → 显「排队中」；
- `engineStarting`（`session.status === 'starting'`）：桌面端已接手但引擎进程冷启动中 → 显「启动中」；
- `session.status === 'running' || session.status === 'awaiting' || dispatching`：回合正式在跑 → 显「执行中」。

### 2. 流尾指示器精确分层与首屏加载互斥门控（`mobile/src/pages/SessionPage.tsx`）
流尾指示器增加 `tailLoaded && items.length > 0` 严格门控，且回退条件收敛至 `turnBusy`：
```tsx
{/* 发送/排队 RPC 在途先显示「派发中 / 排队中」——手机刚发出时桌面不一定
    收到，此时显示 Working 会把「卡住/超时失败」误读成桌面已在跑；
    Working… 只在桌面侧出现 dispatching / running / awaiting 后显示；
    纯引擎启动由头部「启动中」承载，不重复显示。 */}
{tailLoaded && items.length > 0 && !hasVisibleActivity(shown) && (
  sending || enqueuing ? (
    <div className="flex items-center gap-1.5 text-[13px]">
      <BrandSpinner size={14} />
      <span className="activity-text font-medium" data-text={enqueuing ? '排队中…' : '派发中…'}>
        {enqueuing ? '排队中…' : '派发中…'}
      </span>
    </div>
  ) : turnBusy ? (
    <div className="flex items-center gap-1.5 text-[13px]">
      <BrandSpinner size={14} />
      <span className="activity-text font-medium" data-text="Working…">
        Working…
      </span>
    </div>
  ) : null
)}
```
- **加载态互斥**：`tailLoaded === false`（尾部消息加载中）只展示「正在加载…」占位；
- **空会话互斥**：`items.length === 0`（空会话）只展示 `BrandHero` 拉霸品牌仪式与引导文案，不渲染流尾指示器；
- **引擎启动分层**：`session.status === 'starting'` 仅由顶部胶囊显示「启动中」，流尾不满足 `turnBusy`（不含 starting），流尾左下角保持纯净、不重复冒出 `Working…`；
- **执行中兜底**：桌面侧正式进入 `dispatching`（主进程投递）或 `running` / `awaiting`（回合运行）且流内无其他可见活动块（`!hasVisibleActivity(shown)`）时，流尾平滑呈现 `BrandSpinner` + `Working…` 流光。

### 3. 切会话在途状态重置保护（`mobile/src/pages/SessionPage.tsx`）
在会话切换 `useEffect`（`[sessionId]`）中增加在途状态同步清理：
```tsx
setPending([]);
setSending(false);
setEnqueuing(false);
```
杜绝切会话后老会话残留的 `sending`/`enqueuing` 瞬态串至新会话。

### 4. 关键逻辑注释防缺陷复发（`mobile/src/pages/SessionPage.tsx`）
在 `turnBusy` 定义与流尾指示器渲染块补充背景与边界注释，明确说明桌面双轨心智与分层展示原则，防止后续重构丢失边界。

### 5. 流尾 Working 准入判据收口与尾行残影重绘保护（2026-10-13 真机报障；2026-10-27 复发更正）

用户手机端截图报障「有时候中止回答，已停止下面会透出半截 working」；2026-10-27 再次复报「怎么有时我收到中止，已停止文字下还透出 working 下半部文字」。

**现场判据（先证伪「多渲染了一行」）**：逐像素扫截图 —— 该帧表头**没有「执行中」胶囊**（`--accent` 米金色像素 0 个 ⇒ `BrandSpinner` 未渲染），而 `busy ⊇ turnBusy`，故 `busy=false` ⇒ **Working 行当时不在 DOM 里**；残留像素只有 `Working…` 的**文字上半截**（x=86 正好是 `px-4 + 14px spinner + 6px gap` 之后的文字起点），**无 spinner 残影**，切断线正好是滚动视口底边。日志对账：会话 `45146e9d` 的 `已停止 · 26m 46s` ↔ `prompt turn completed ms=1606429`（14:29:33.610），截图在 14:29:42 那次 undo 之前。⇒ 陈旧栅格残留，不是状态/DOM 双写。

**① 判据收口（功能设计遗漏：门控只规划了会话状态一路）** —— 流尾指示器原判据只认 `turnBusy`（`session.status` 投影），而状态投影（推送乱序 / 断线丢帧 / 旧快照回包）会晚于消息流落地 ⇒ 本回合已被 `turn_end` 收口（统计行已显示「已停止」）时仍会再造一行虚假 `Working…`。落地：`src/shared/turnFold.ts` 新增 `hasInFlightTurn`（倒扫，`turn_end` 封口该 `turnId`，与 `hasVisibleActivity` 同规）与 `shouldShowWorkingTail`（准入 = 无可见进行态 ∧ 流尾确有未收尾回合；空流返回 `true`，由调用方前置门控决定），三处消费点同源（手机 `SessionPage` / `SideChatOverlay`、桌面 `MessageList`），`sending` / `enqueuing` 分支照旧不受该判据约束。2026-10-27 补强：`hasInFlightTurn` 的倒扫还必须跳过 `kind === 'system'` 的会话公告——公告可在 `turn_end` 后到达，但不开启新回合；否则「已停止」后跟一条后台任务完成公告会把在途判据重新置真，`Working…` 再次出现。

```ts
export function shouldShowWorkingTail<T extends StreamMsg>(messages: T[]): boolean {
  if (hasVisibleActivity(messages)) return false;
  if (messages.length === 0) return true;
  return hasInFlightTurn(messages);
}
```

**② 尾行残影重绘保护（陈旧栅格；2026-10-27 更正触发判据）** —— 被视口底边裁掉半行的尾行若只从 DOM 摘除而不重绘，移动端 Chromium / WebKit 会复用滚动内容栅格，把半截字形留在容器底缘。原实现只在 `prevTailOpenRef` / `prevShowWorkingRef` 上监听消息流判据，漏了 `turnBusy` 单独回落导致尾行卸载的路径。2026-10-27 更正为与 JSX 共用的真实尾行可见性 `tailVisible`（`tailLoaded && items.length > 0 && !hasVisibleActivity(shown) && (sending || enqueuing || (turnBusy && tailState.showWorking))`），以 `prevTailRef` 记录 `open` / `visible`：尾行可见性翻转为不可见或本回合被 `turn_end` 收口时各触发一次 `repaintScrollStrip()`。重绘仍只写一帧 `opacity: 0.999`、`rAF` 复原，触发面只随尾行可见性边沿切换，不随流式增量帧（契约 315）；2026-11-02 起不可见后先隐藏驻留 50ms 再卸载，重绘仍只在这一条边沿触发一次。

**③ 回归锚点（2026-10-27 强化；2026-11-02 扩到 9 例）** —— `mobile/src/pages/SessionPage.workingTail.test.tsx` 9 例：在途回合照常显示 `Working…`、`turn_end` 已落而状态仍 `running` 时不得挂 `Working…`（核心回归）、正常收尾同规、收尾后新回合恢复、流内已有可见进行态时静默、重绘保护挂上且自动复原；「`turn_end` 后只有会话公告 → 不重开」与「仅 `turnBusy` 回落、消息流判据未变也必须重绘」（该例同时锁定隐藏驻留 + 停动画 + 70ms 后卸载）；2026-11-02 新增「隐藏驻留尚未卸载时新回合到来 → 取消退出，`Working…` 不被迟到定时器误删」。重绘用例必须真实进入 `opacity: 0.999` 中间帧再复原——只断言最终复原会让「完全没重绘」假绿。`src/shared/turnFold.test.ts` 的判据组增公告前后三态断言（收口后公告不重开、进行中公告不干扰、新 `user` 正常重开），共 7 组。

**④ 尾行两拍离场（2026-11-02 收口，功能设计遗漏）** —— 原实现在 `tailVisible` 翻转为 false 的同一拍直接把尾行从 DOM 摘除，隐藏、星芒动画消失与卸载压在一帧，底缘表现为硬切。收口：`tailVisible` 驱动 `useEnterLeave(tailVisible, 50)`，离场先渲染**隐藏驻留行**（`hidden` + `display:none`，`data-tail-activity-exit` 标记），`BrandSpinner spinning={tailVisible}` 在离场时摘掉星芒动画类（停掉伪元素/动画再卸载），50ms 后才真正卸载。驻留窗内尾行重新可见时 hook 清掉定时器并复原，不会闪断或被迟到定时器误删。准入判据与文案不变，文案收敛为 `tailLabel` 单表达式（`排队中…` → `派发中…` → `Working…`）。契约 407 已同步补强。

---

## 4.97.3 涉及文件清单

- `mobile/src/pages/SessionPage.tsx`（头部四阶段分流 + 流尾指示器门控与 turnBusy 分层 + 切会话状态重置；2026-10-13 追加：`tailState` 准入判据 + `repaintScrollStrip` 残影重绘保护；2026-10-27 更正：`tailVisible` 同时驱动渲染与重绘边沿；2026-11-02：`useEnterLeave(tailVisible, 50)` 两拍离场 + `tailLabel` 单表达式 + 离场停星芒动画）
- `mobile/src/components/SideChatOverlay.tsx`（Sidechat 分支流尾指示器同源准入判据）
- `src/renderer/src/components/MessageList.tsx`（桌面 `ActivityIndicator` 同源准入判据）
- `src/shared/turnFold.ts`（`hasInFlightTurn` / `shouldShowWorkingTail` 双端唯一真源；2026-10-27 公告不重开在途）
- `src/shared/turnFold.test.ts`、`mobile/src/pages/SessionPage.workingTail.test.tsx`（判据与重绘保护回归锚点；2026-11-02 扩到 9 例，含隐藏驻留 / 取消离场）
- `scripts/check-reuse.mjs`（两个新符号登记进复用门禁）
- `docs/agents/mobile.md`（契约 8 补强 + 第 407 条「移动端流尾临时行的残影重绘保护契约」）
- `docs/bug-patterns/index.md`（2026-10-27 登记 BP-UI-007）

---

## 4.97.4 验证

1. **移动端 TypeScript 类型检查**：`npx tsc --noEmit -p mobile/tsconfig.json` 零错误通过。
2. **移动端 Vite 生产构建**：`npx vite build mobile` 顺利产出构建产物（`dist/`）。
3. **2026-10-13 追加面验证**：本改动面 `npm run typecheck`（node / web / mobile ＋ hooks-guard / check-reuse / ui-guard / agents-md / notes-guard）**exit 0**（`tsconfig.web.json` 与 `mobile/tsconfig.json` 单跑亦各 exit 0）；`npx vitest run mobile/src/pages/SessionPage.workingTail.test.tsx src/shared/turnFold.test.ts src/renderer/src/components/MessageList.thinkingFold.test.tsx` → **98 例全绿**（其中新增 6 + 6 例）；**契约 203 能红自检**：`shouldShowWorkingTail` 改成恒 `true` ⇒ 2 例转红；把 `SessionPage` 准入条件去掉 ⇒ 3 例转红，还原即绿。**待用户实测**：手机 PWA 重建产物（`npm run deploy:lan` 或 `npm run build:mobile` 后刷新）→ 跑一个回合 → 尾部出现 `Working…` 静默空窗 → 点停止，看「已停止」统计行下方是否还有半截 `working`（像素级重绘保护无法在本地真机复现，须以真机为准）。
4. **2026-10-27 复发更正验证** —— `npx vitest run mobile/src/pages/SessionPage.workingTail.test.tsx src/shared/turnFold.test.ts --exclude '**/.tower/**'` → **139 例全绿**；契约 203 反向破坏（去掉 `indicatorGone` 与公告跳过）→ 3 处断言转红，恢复即绿；`npm run typecheck:mobile` / `npm run typecheck:tests` 通过。受控全量 13,275 通过 / 72 失败，失败清单不涉及本次四文件（其余为 `.dev` 探针、并发在途与平台基线），不能称全绿；完整 `npm run typecheck` 仍被并发会话 `RacePage.tsx` 行高门禁阻断，`scope:check` 仍有其他会话越界文件。**待用户实测**：更新 PWA 后重复「出现 `Working…` → 中止」，确认「已停止」下方无半截 `Working…`，正常执行中指示器仍在。
5. **2026-11-02 两拍离场验证** —— 定向 3 个锚点文件 **44 例全绿**（`src/renderer/src/components/MdHtmlPreview.test.tsx` 19 / `mobile/src/components/MdHtmlPreview.test.tsx` 16 / `mobile/src/pages/SessionPage.workingTail.test.tsx` 9）；尾行用例锁定「仅 `turnBusy` 回落 → 先隐藏驻留、停星芒动画，50ms 后卸载」与「驻留窗内新回合取消离场、不被迟到定时器误删」。按契约 417 **未跑全量**。**待用户实测**：手机端中止回合后底缘尾行先隐形再移除、无可感知硬切且不再透出半截 `Working…`；「停止 → 立刻再发」尾行不得被误删。
