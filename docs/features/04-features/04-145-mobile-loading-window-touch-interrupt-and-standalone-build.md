# 4.145 移动端首屏加载窗口触控打断机制与构建自包含化

> 对应 Commit：`6ee0342`（首屏加载窗口触控打断机制）、`18a8285`（触控仿真探针依赖与延迟注入）、`e9c3de9`（移动端构建依赖自包含化与兼容性修复）  
> 核心模块：`mobile/src/pages/SessionPage.tsx`、`mobile/package.json`、`mobile/src/pages/SessionPage.photo.test.tsx`、`probes/_mobile-scroll/`  
> 索引导航：[返回功能总表](../index.md) · [查看更新记录](../00-changelog.md)

---

## 一、问题背景与用户痛点

用户在手机端（PWA / 手机 Web 浏览器）进入较长会话或在弱网重连场景下使用时，反馈了一个严重的触控交互痛点：

> 「打开长对话或者切对话的时候，页面还在 Loading，我手指就已经在往上滑想看前面的消息了。但只要内容一刷出来，屏幕就瞬间被强行拉到最底部，我刚才滑的全白滑了，体验非常不爽！」

在移动端真实使用场景中，用户进入会话时往往存在 200ms ~ 1500ms 的网络与数据拉取延迟（会话元数据 `session.list`、首屏消息窗口 `session.getMessages`）。在此期间，页面渲染的是整页居中的品牌拉霸加载动效（`BrandHero`）。直觉上，用户在加载期间提前向上滑动意图阅读历史消息或打断默认的贴底行为，完全属于合理且高频的用户交互意图。

然而，此前系统在内容加载完毕并上屏后，不仅未能保留用户的上滑位置，反而触发连续多路钉底逻辑，强行将视口拽回最底部，导致用户产生强烈的视口失控感与操作挫败感。

---

## 二、根因分析：功能设计遗漏与环境依赖隐患

### 1. 滚动容器未挂载期的触控手势跟踪盲区（功能设计遗漏）

在移动端会话页（`mobile/src/pages/SessionPage.tsx`）的流式与滚动状态机中，此前已经规划了「上滑打断贴底跟随」机制（`applyUpwardInterrupt`）：
- 当用户在已有消息列表中向上滑动时，通过 `onTouchStart` 记录起点，在 `onTouchMove` 中累计纵向位移（`touchDyAccum > 8px`），触发打断后置上 `upwardGestureRef`（当前手势进行中）与 `userInterruptRef`（粘性打断）标志；
- 首屏提交、滚动恢复定时器与 `ResizeObserver` 追高逻辑会检查 `userInterruptRef`，若用户已打断则保留视口位置。

**设计遗漏的关键点在于**：
`onTouchStart` 原实现中包含如下守卫：
```ts
const onTouchStart = (e: TouchEvent): void => {
  const el = listRef.current;
  const t = e.touches[0];
  if (!t || !el || !el.contains(e.target as Node)) {
    // 容器不存在或不在容器内，直接重置清空状态并 bail
    start = null;
    ...
    return;
  }
  ...
};
```
当会话列表尚未加载（`!listLoaded`）或会话数据尚未就绪（`!session`）时，页面处于早期条件返回状态（Early Return），此时消息列表容器 `.session-scroll` **根本尚未挂载**（`listRef.current === null`）。

用户在整页 Loading 态期间落下的手指，在 `onTouchStart` 中因 `!el` 直接被 bail 并清空状态。随后的 `onTouchMove` 因缺失 `start` 坐标根本无法计算位移，导致整个上滑手势对打断机制**完全隐形**！

当网络回包、组件重新挂载消息列表时：
1. 首屏消息提交逻辑（`loadTailWindow`）查验 `userInterruptRef`，因从未触发打断，判定为「用户未打断」→ 执行强制贴底（`scrollTop = scrollHeight`）；
2. 500ms 滚动恢复定时器再次执行贴底校准；
3. `ResizeObserver` 监听到内容尺寸增长，持续触发追高贴底。

用户在加载期间的滑动意图被彻底抹杀，造成视口被死死拽回底部的现象（自动化探针实测：全程手势零记录、手势期间最大离底仅 7px，内容落地即被钉死在 0px）。

### 2. 移动端独立工程依赖向上逃逸隐患

在独立 Git Worktree 检出环境下排查复现时发现，`mobile/package.json` 的 `devDependencies` 从未声明 `vitest`、`jsdom` 与 `@types/node`。此前之所以在主工程能够运行 `npm run build:mobile`，是因为 Node.js 模块解析机制从 `mobile/node_modules` 向上回溯查找到根目录的 `node_modules`。

当在干净的独立检出目录只安装 mobile 依赖时，`npm run build`（执行 `tsc --noEmit`）立即报错崩溃。此外，`SessionPage.photo.test.tsx` 中使用了 ES2024 的 `Promise.withResolvers` API，超出了 mobile tsconfig 的 `lib: ["ES2022"]` 边界，属于潜在的环境兼容性隐患。

---

## 三、核心架构设计与落地细节

### 1. 加载窗口期触控手势无缝捕获契约（`SessionPage.tsx`）

在 `mobile/src/pages/SessionPage.tsx` 的全局触控监听中，针对列表尚未挂载的场景补齐首屏生命周期分支：

```ts
const onTouchStart = (e: TouchEvent): void => {
  const el = listRef.current;
  const t = e.touches[0];
  // 列表未挂载（!listLoaded / !session 整页加载态早退，listRef=null）：仍记手势
  // 起点——否则加载窗口内的上滑对打断机制完全不可见，首屏钉底 + 恢复定时器 +
  // RO 会在内容落地后把视口拉回底部（entry 探针实测：全程手势零记录、钉死底部）。
  // 没有可滚列表时不挂 touchActive（没什么可抑制），只攒位移供 onTouchMove 判方向；
  // applyUpwardInterrupt 本身处理 !el（只置标志位），首屏钉底决策会查这些标志。
  if (t && !el) {
    start = { x: t.clientX, y: t.clientY };
    lastX = t.clientX;
    lastY = t.clientY;
    touchDyAccum = 0;
    touchEpochRef.current += 1;
    touchActiveRef.current = false;
    touchStartTopRef.current = null;
    touchStartNearBottomRef.current = false;
    return;
  }
  if (!t || !el || !el.contains(e.target as Node)) {
    // 列表已就绪但点击落在外部（如顶栏/底栏）时清空
    start = null;
    lastX = null;
    lastY = null;
    touchDyAccum = 0;
    touchEpochRef.current += 1;
    touchActiveRef.current = false;
    touchStartTopRef.current = null;
    touchStartNearBottomRef.current = false;
    return;
  }
  ...
};
```

**关键设计约束**：
- **记录起点与位移基准**：当 `t && !el` 时，精准捕获触点坐标 `start = { x: t.clientX, y: t.clientY }`，并重置累计位移计数器 `touchDyAccum = 0`；
- **不激活 `touchActive`**：由于此时不存在真实的滚动列表，无需抑制任何滚动容器的默认行为（`touchActiveRef.current = false`），仅作为纯手势意图感知；
- **打断状态机无缝衔接**：`applyUpwardInterrupt()` 本身已具备 `!el` 保护（在没有容器时仅更新 `userInterruptRef = true` 与 `upwardGestureRef = true`，不调用 `el.scrollTop`）；
- **首屏贴底智能避让**：当网络回包、列表真实挂载时，`loadTailWindow`、500ms 恢复定时器与 `ResizeObserver` 均会优先读取已置位的 `userInterruptRef`，从而放弃将视口强行设为 `scrollHeight`，使用户停留在窗口顶部，并自然浮现「回到底部」悬浮胶囊，提供优雅的回程通道。

---

### 2. 移动端独立 PWA 构建自包含化与标准收敛

针对独立工程构建问题，在 `mobile/package.json` 的 `devDependencies` 中显式补齐缺失的测试与环境依赖，版本与根工程保持绝对一致：
- `"vitest": "2.1.9"`
- `"jsdom": "29.1.1"`
- `"@types/node": "20.17.10"`

同时在 `mobile/src/pages/SessionPage.photo.test.tsx` 中，将超出 `ES2022` 标准的 `Promise.withResolvers` 改写为符合规范的通用 `new Promise` 构造器，坚守 `mobile/tsconfig.json` 的 `lib: ["ES2022", "DOM", "DOM.Iterable"]` 防线，防止业务代码误用未经 polyfill 的新内建 API：
```ts
function waitDelay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
```

---

### 3. 触控仿真探针基建与确定性延迟验证（`probes/_mobile-scroll/`）

为严格重现并自动化回归此类微秒级手势竞态问题，对 `probes/_mobile-scroll/` 进行了工程化升级：
1. **独立依赖声明**：补充 `package.json` 与 `package-lock.json`（集成 `playwright-core` 与 `ws`），支持脱离外层工程独立运行；
2. **确定性延迟注入**：在 `server.cjs`（Mock Relay 服务端）新增 `LIST_DELAY_MS` 环境变量，专门用于人为拉长 `session.list` 响应时间，精准构造 `listRef.current === null` 的整页 Loading 窗口；与既有的 `TAIL_DELAY_MS`（首屏消息延迟）构成正交测试矩阵。

---

## 四、研发与设计规范沉淀（AGENTS.md）

在根目录 `AGENTS.md`【移动端无硬线/无生硬嵌套框一体化规范（强制）】中沉淀第 72 条硬性契约：

> **72. 首屏加载窗口触控意图捕获契约（强制）**：在会话数据加载中或整页 Loading 期（`!listLoaded || !session`），滚动容器尚未挂载（`listRef.current === null`）时，触摸跟踪器（`onTouchStart`）仍必须精准记录手势起点坐标与累计位移；严禁因容器未就绪直接 bail 导致加载期上滑对打断机制不可见，确保首屏消息上屏、恢复定时器与 ResizeObserver 均能感知打断信号保持视口位置并露出「回到底部」按钮，杜绝内容落地瞬间强拽回底部。

---

## 五、自动化测试与双端验证

通过触屏仿真探针与自动化测试套件完成全矩阵验证：

1. **触屏手势矩阵回归（`node probes/_mobile-scroll/drive.cjs`）**：
   - **`entry`（加载窗口上滑场景，即原 Bug 场景）**：修复前手势被吞、离底位移 0px、被死钉在底部；修复后连续 3 次实测手势最大离底达 58,000+ px，3s 后持续保持用户滑动位置，判定 `✅ 保持用户位置`；
   - **`entry` + 延迟正交组合（`LIST_DELAY_MS=1200` / `TAIL_DELAY_MS=1200`）**：在极慢网络下用户上滑均稳定触发打断，100% 保持用户位置；
   - **`still` 对照组**：无手势操作下，AI 流式输出正常贴底跟随，钉底核心功能完好无损；
   - **`mid` / `fast` / `immediate` / `slow` 既有滚动场景**：全部保持预期行为，无任何回归劣化。
2. **独立构建与测试验证**：
   - 移动端独立编译：`npm --prefix mobile run build`（包含 `gen-icons` + `tsc --noEmit` + `vite build`）全链路通过；
   - 类型检查：`npx tsc --noEmit -p mobile/tsconfig.json` 对改动的业务代码零错误；
   - 单元测试：`cd mobile && npx vitest run` 68 个测试文件中有 67 个通过，278/279 项用例通过。
