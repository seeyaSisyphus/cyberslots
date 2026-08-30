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

---

## 4.97.3 涉及文件清单

- `mobile/src/pages/SessionPage.tsx`（头部四阶段分流 + 流尾指示器门控与 turnBusy 分层 + 切会话状态重置）
- `AGENTS.md`（移动端无硬线/无生硬嵌套框一体化规范沉淀第 8 条多阶段状态指示分层与互斥契约）

---

## 4.97.4 验证

1. **移动端 TypeScript 类型检查**：`npx tsc --noEmit -p mobile/tsconfig.json` 零错误通过。
2. **移动端 Vite 生产构建**：`npx vite build mobile` 顺利产出构建产物（`dist/`）。
