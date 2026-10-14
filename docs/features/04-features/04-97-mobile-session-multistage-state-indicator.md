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

### 5. 流尾 Working 准入判据收口与尾行残影重绘保护（2026-10-13 真机报障）

用户手机端截图报障「有时候中止回答，已停止下面会透出半截 working」。

**现场判据（先证伪「多渲染了一行」）**：逐像素扫截图 —— 该帧表头**没有「执行中」胶囊**（`--accent` 米金色像素 0 个 ⇒ `BrandSpinner` 未渲染），而 `busy ⊇ turnBusy`，故 `busy=false` ⇒ **Working 行当时不在 DOM 里**；残留像素只有 `Working…` 的**文字上半截**（x=86 正好是 `px-4 + 14px spinner + 6px gap` 之后的文字起点），**无 spinner 残影**，切断线正好是滚动视口底边。日志对账：会话 `45146e9d` 的 `已停止 · 26m 46s` ↔ `prompt turn completed ms=1606429`（14:29:33.610），截图在 14:29:42 那次 undo 之前。⇒ 陈旧栅格残留，不是状态/DOM 双写。

**① 判据收口（功能设计遗漏：门控只规划了会话状态一路）** —— 流尾指示器原判据只认 `turnBusy`（`session.status` 投影），而状态投影（推送乱序 / 断线丢帧 / 旧快照回包）会晚于消息流落地 ⇒ 本回合已被 `turn_end` 收口（统计行已显示「已停止」）时仍会再造一行虚假 `Working…`。落地：`src/shared/turnFold.ts` 新增 `hasInFlightTurn`（倒扫，`turn_end` 封口该 `turnId`，与 `hasVisibleActivity` 同规）与 `shouldShowWorkingTail`（准入 = 无可见进行态 ∧ 流尾确有未收尾回合；空流返回 `true`，由调用方前置门控决定），三处消费点同源（手机 `SessionPage` / `SideChatOverlay`、桌面 `MessageList`），`sending` / `enqueuing` 分支照旧不受该判据约束：

```ts
export function shouldShowWorkingTail<T extends StreamMsg>(messages: T[]): boolean {
  if (hasVisibleActivity(messages)) return false;
  if (messages.length === 0) return true;
  return hasInFlightTurn(messages);
}
```

**② 尾行残影重绘保护（陈旧栅格）** —— 被视口底边裁掉半行的尾行若只从 DOM 摘除而不重绘，移动端 Chromium / WebKit 会复用滚动内容栅格，把半截字形留在容器底缘。落地：`SessionPage` 新增 `repaintScrollStrip()`，在「尾行卸载」与「本回合被 `turn_end` 收口」两个时刻各强制滚动容器重建一次渲染面（写一帧 `opacity: 0.999`、`rAF` 下一帧复原，视觉零变化）；触发面只随静默窗口 / 回合收口切换发生（不随流式增量帧，契约 315 每拍成本红线不受影响），「回合是否收口」判据与准入同源（`hasInFlightTurn`）。

**③ 回归锚点** —— 新增 `mobile/src/pages/SessionPage.workingTail.test.tsx` 6 例（在途回合照常显示 `Working…`、`turn_end` 已落而状态仍 `running` 时不得挂 `Working…`（核心回归）、正常收尾同规、收尾后新回合恢复、流内已有可见进行态时静默、重绘保护挂上且自动复原）；`src/shared/turnFold.test.ts` 增 6 组判据用例（含空流语义与「只有 `turn_end` 的异常流」）。

---

## 4.97.3 涉及文件清单

- `mobile/src/pages/SessionPage.tsx`（头部四阶段分流 + 流尾指示器门控与 turnBusy 分层 + 切会话状态重置；2026-10-13 追加：`tailState` 准入判据 + `repaintScrollStrip` 残影重绘保护）
- `mobile/src/components/SideChatOverlay.tsx`（Sidechat 分支流尾指示器同源准入判据）
- `src/renderer/src/components/MessageList.tsx`（桌面 `ActivityIndicator` 同源准入判据）
- `src/shared/turnFold.ts`（`hasInFlightTurn` / `shouldShowWorkingTail` 双端唯一真源）
- `src/shared/turnFold.test.ts`、`mobile/src/pages/SessionPage.workingTail.test.tsx`（判据与重绘保护回归锚点）
- `scripts/check-reuse.mjs`（两个新符号登记进复用门禁）
- `docs/agents/mobile.md`（契约 8 补强 + 第 407 条「移动端流尾临时行的残影重绘保护契约」）

---

## 4.97.4 验证

1. **移动端 TypeScript 类型检查**：`npx tsc --noEmit -p mobile/tsconfig.json` 零错误通过。
2. **移动端 Vite 生产构建**：`npx vite build mobile` 顺利产出构建产物（`dist/`）。
3. **2026-10-13 追加面验证**：本改动面 `npm run typecheck`（node / web / mobile ＋ hooks-guard / check-reuse / ui-guard / agents-md / notes-guard）**exit 0**（`tsconfig.web.json` 与 `mobile/tsconfig.json` 单跑亦各 exit 0）；`npx vitest run mobile/src/pages/SessionPage.workingTail.test.tsx src/shared/turnFold.test.ts src/renderer/src/components/MessageList.thinkingFold.test.tsx` → **98 例全绿**（其中新增 6 + 6 例）；**契约 203 能红自检**：`shouldShowWorkingTail` 改成恒 `true` ⇒ 2 例转红；把 `SessionPage` 准入条件去掉 ⇒ 3 例转红，还原即绿。**待用户实测**：手机 PWA 重建产物（`npm run deploy:lan` 或 `npm run build:mobile` 后刷新）→ 跑一个回合 → 尾部出现 `Working…` 静默空窗 → 点停止，看「已停止」统计行下方是否还有半截 `working`（像素级重绘保护无法在本地真机复现，须以真机为准）。
