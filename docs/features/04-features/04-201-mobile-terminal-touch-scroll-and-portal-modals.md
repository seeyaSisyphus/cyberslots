# 4.201 移动端远程终端触控原生滚动穿透与包含块遮罩 Portal 提升

## 1. 业务背景与用户诉求

CyberSlots 移动端（PWA / 移动浏览器）配备了全屏远程终端覆盖层（`TerminalOverlay.tsx`），作为桌面端 RightDock 内嵌终端的远程对等物，支持与桌面侧真 PTY（PowerShell / bash / zsh）实时双向通信，并支持一键只读切换查看桌面侧存量终端输出。

然而在真机触控与移动端交互测试中，用户反馈了数项严重影响使用的交互痛点：
1. **终端滚动极度卡顿，且向上滚动后「怎么都滚不回去」**：在终端有长输出（如日志排查、构建输出或目录列表）时，手指在屏幕上滑动手感极其生涩迟钝，滑动距离与终端实际滚动距离严重脱节；一旦向上翻看历史，向下反复滑动往往无法滚回最新输出底部，终端视口仿佛被卡死；
2. **右上角设计说明（ⓘ）与桌面终端切换菜单点击外部无法关闭**：点击右上角 ⓘ 或桌面终端切换按钮弹出浮层后，点击终端区域或屏幕空白处，浮层无动于衷完全无法关闭；
3. **点按终端区域意外弹起系统软键盘**：在浮层无法关闭的情况下，用户尝试反复点击屏幕试图关闭浮层，点击事件直接穿透至底层 xterm 的辅助 textarea，导致系统输入法键盘意外弹起并剧烈挤压页面高度，引发界面错乱。

---

## 2. 根因剖析（基于 Playwright CDP 移动端仿真探针实测）

经深入排查与探针诊断分析，确认上述问题并非普通的时序或单点代码 Bug，而是**移动端触屏交互与 xterm 内部 DOM 层级适配以及毛玻璃容器包含块特性的功能设计遗漏**：

### 2.1 xterm 5.5 DOM 层级与浏览器触控滚动认领机制错位（滚动卡顿与回滚受阻根因）

通过自动化移动仿真探针（`probes/_term-scroll/drive.cjs` 与 `diag*.cjs`）追踪 touch 事件流与 xterm 渲染机制，发现了核心物理冲突：
- **物理层级倒错**：xterm 5.5 内部结构中，用于文本渲染与选区高亮的 `.xterm-screen`（绝对定位 canvas 层）在 z 轴物理覆盖于原生滚动条容器 `.xterm-viewport` 之上；
- **手势认领失败**：用户手指触摸终端屏幕时，触摸事件首先命中了顶层的 `.xterm-screen`。移动端浏览器（如 Chromium / WebKit）的原生手势滚动引擎在接收到 touchstart/touchmove 时，规则是**只认领「事件命中目标最近的祖先滚动容器」**；但 `.xterm-viewport` 是 `.xterm-screen` 的**兄弟节点**而非祖先节点，浏览器手势系统判定命中目标无任何祖先滚动容器，因此拒绝启动原生手势滚动；
- **JS 兜底被浏览器截断饿死**：原生滚动不接管，滚动完全回退至 xterm 内置的 `touchmove` JS 兜底代码（手动计算位移并执行 `scrollTop += delta`）。然而移动端浏览器在首个 touchmove 发生后由于未能认领滚动链，后续连续的高频 touchmove 事件被浏览器手势判定机制大幅抑制或截断；
- **实测数据**：在 44,000px 缓冲区的终端中，探针仿真手指连续滑动 2,800px，终端原生滚动容器实际仅滚动了 232px，**事件投递率低至 8%**！这直接导致了手势滑动形同虚设，向上滚入历史后无法再次精准滚回底部。

### 2.2 backdrop-filter 触发 W3C Containing Block 限制（浮层点击外部无法关闭根因）

- 终端覆盖层的 Header 顶栏采用了现代化高通透毛玻璃设计（`backdrop-filter: blur(20px)` 与 `color-mix`）；
- 根据 W3C CSS Transforms / Filter Effects 规范，当元素的 `backdrop-filter` 不为 `none` 时，该元素会强制成为其所有 `position: fixed` 后代元素的**包含块（Containing Block）**；
- 设计说明卡（`showInfo`）与桌面终端切换菜单（`showDesk`）原先直接声明在 Header 内部，其遮罩挂载了 `fixed inset-0`；但受限于包含块，遮罩并未铺满全屏幕，而是被**严重塌缩在高度仅约 48px 的 Header 局部条带内**！
- 用户点击 Header 下方占全屏绝大部分面积的终端区域时，点击事件根本触碰不到遮罩，因此 `onClick={() => setShowInfo(false)}` 永远无法触发；相反，点击穿透命中下方的终端容器，触发了 `xterm-helper-textarea` 的焦点捕获，导致系统输入法键盘被误唤起。

---

## 3. 核心落地细节

针对上述移动端触控与布局机制缺陷，我们在 `mobile/src/styles/index.css` 与 `mobile/src/components/TerminalOverlay.tsx` 中实施了架构级修复：

### 3.1 xterm 屏幕层 pointer-events: none 穿透与原生手势接管（`mobile/src/styles/index.css`）

彻底废除脆弱且易被饿死的 xterm JS `touchmove` 兜底方案，将滚动控制权完全交还给浏览器原生手势引擎：

```css
/* 手机端 xterm 触摸滚动：.xterm-screen 浮在原生滚动容器 .xterm-viewport 之上，
   触摸命中永远落在 screen 上，浏览器手势滚动只能认领「最近的祖先滚动容器」——
   viewport 是兄弟节点够不着，手势被不可滚动的根吃掉，xterm 自带的
   touchmove 兜底（scrollTop+=delta）每段滑动只收到零星事件，表现为又卡又「滚不回去」。
   屏层 pointer-events:none 后触摸直达 viewport：原生手势滚动接管（1:1 跟踪 +
   平台惯性 fling），scroll 事件驱动 xterm 渲染同步，与桌面 wheel 路径同源。
   代价：screen 上的鼠标选择/链接点击在手机上不可用（手机终端靠点按唤起键盘，
   无划词选区通道；选区由桌面端 TermView 独占），完全符合移动端交互定位。
   点按聚焦由 TerminalOverlay 宿主 onClick 补偿（只读视图不聚焦）。 */
.mobile-term-host .xterm-screen {
  pointer-events: none;
}
```

- **穿透直达**：触摸事件直接穿透 canvas 层，命中底层的原生滚动容器 `.xterm-viewport`；
- **原生接管**：浏览器原生滚动引擎无缝认领手势，实现 1:1 绝对像素跟手跟踪与平台原生惯性甩动（fling）；
- **渲染同步**：原生滚动容器产生的 `scroll` 事件直接触发 xterm 的 `Viewport._handleScroll` 调度，与桌面端鼠标滚轮（wheel）及滚动条拖拽走完全相同的视口更新管道。

### 3.2 宿主容器点按补偿聚焦唤起键盘（`mobile/src/components/TerminalOverlay.tsx`）

由于 `.xterm-screen` 设置了 `pointer-events: none`，原生 canvas 点击事件无法直接将焦点传递给 xterm 的隐藏输入框：

- 在宿主外层容器 `hostRef` 上绑定 `onClick` 事件处理：
  ```tsx
  <div
    ref={hostRef}
    className="mobile-term-host min-h-0 flex-1 px-1.5 py-1"
    style={{ background: 'var(--bg-input)' }}
    // screen 已 pointer-events:none（见 index.css），点按落到原生滚动容器上；
    // 在此补偿点按聚焦唤起键盘（只读视图不聚——输入结构性不可达）。
    onClick={() => {
      if (!readOnly) termRef.current?.focus();
    }}
  />
  ```
- **视图权限守卫**：当前视图为「只读的桌面终端」（`readOnly: true`）时严格阻断聚焦，防止用户在只读模式下误触弹起键盘。

### 3.3 二级浮层 createPortal 顶层提升与包含块逃逸（`mobile/src/components/TerminalOverlay.tsx`）

将所有二级浮层从带有 `backdrop-filter` 的 Header 内部移出，使用 `createPortal(..., document.body)` 提升到顶层渲染：

```tsx
{/* 两个浮层必须 portal 到 body：头部有 backdrop-filter 会形成 fixed 包含块，
    留在头部内会让 fixed inset-0 遮罩塌缩成头部一条，点击外部永远落不到遮罩上
    （实测：点终端区域穿透到 xterm 还把键盘误唤起）。portal 后 z-50 压过本层 z-40。 */}
{createPortal(
  <>
    {/* ⓘ 设计说明浮层（只读信息，允许点击外部关闭） */}
    {infoAnim.mounted && (
      <div
        className={`fixed inset-0 z-50 ${infoAnim.leaving ? 'overlay-out' : 'overlay-in'}`}
        style={infoAnim.leaving ? { pointerEvents: 'none' } : undefined}
        onClick={() => setShowInfo(false)}
      >
        <div
          className={`absolute right-3 top-14 w-72 rounded-2xl p-3.5 shadow-2xl ${infoAnim.leaving ? 'pop-out' : 'pop-in'}`}
          style={{ background: 'var(--bg)', border: '1px solid var(--line)', pointerEvents: infoAnim.leaving ? 'none' : undefined }}
          onClick={(e) => e.stopPropagation()}
        >
          {/* 说明卡内容 */}
        </div>
      </div>
    )}

    {/* 桌面终端切换浮层（只读查看） */}
    {deskAnim.mounted && (
      <div
        className={`fixed inset-0 z-50 ${deskAnim.leaving ? 'overlay-out' : 'overlay-in'}`}
        style={deskAnim.leaving ? { pointerEvents: 'none' } : undefined}
        onClick={() => setShowDesk(false)}
      >
        <div
          className={`absolute right-3 top-14 w-72 rounded-2xl p-3 shadow-2xl ${deskAnim.leaving ? 'pop-out' : 'pop-in'}`}
          style={{ background: 'var(--bg)', border: '1px solid var(--line)', pointerEvents: deskAnim.leaving ? 'none' : undefined }}
          onClick={(e) => e.stopPropagation()}
        >
          {/* 终端列表内容 */}
        </div>
      </div>
    )}
  </>,
  document.body,
)}
```

- **全屏遮罩覆盖**：Portal 到 body 后，`fixed inset-0` 真实覆盖 100% 视口；
- **层级提升**：浮层设为 `z-50`，绝对压制全屏终端覆盖层的 `z-40`；
- **阻断误触**：点击终端区域优先命中关闭遮罩，关闭浮层的同时自动 `stopPropagation`，杜绝点击穿透至终端唤起键盘。

---

## 4. 验证结果

### 4.1 自动化移动仿真探针回归测试（Playwright CDP）

在 `probes/_term-scroll/` 下编写了基于 Playwright CDP `Input.dispatchTouchEvent` 的全真移动环境测试探针（仿真 iPhone 12/13 视口 390x844、DPR=2、Touch Enabled）：

1. **滑动事件投递率测试（`drive.cjs`）**：
   - 注入 44,280px 超大输出缓冲区；
   - 原版（未修复）：手指向上/向下滑动 8 轮，touchmove 投递率仅约 8%，视口卡顿且无法平滑滚回；
   - 修复版（pointer-events 穿透）：原生滚动容器完美认领手势，滑动投递率提升至 **99%**，8 轮滑动稳定下滚至 41,496px，反向 8 轮滑动**100% 准确滚回底部（44,280px）**。
2. **浮层关闭与键盘防误触测试（`_focus-check.cjs` / `drive.cjs`）**：
   - 点开 ⓘ 设计说明浮层后，点击终端区域（卡片外）；
   - 修复前：浮层未关闭，页面焦点被意外置入 `xterm-helper-textarea`（触发输入法键盘）；
   - 修复后：浮层平滑播放 `pop-out` 动效并关闭，焦点维持空（`""`），未触发软键盘；
   - 浮层完全关闭后，主动点按终端区域，焦点正确命中 `xterm-helper-textarea`，保证需要输入时软键盘正常唤起。

### 4.2 静态类型检查与生产打包验证

- 运行 `npx tsc --noEmit -p mobile/tsconfig.json`：类型检查零错误；
- 运行 `npx vite build`（mobile）：前端产物成功构建打包（TerminalOverlay 独立 chunk 正常生成）。

---

## 5. 研发与设计规范沉淀

本功能涉及的移动端触控滚动穿透与包含块 Portal 提升经验已沉淀至根目录 `AGENTS.md`：
- **契约第 130 条**：明确规定移动端远程终端内部 xterm 容器必须对 `.xterm-screen` 声明 `pointer-events: none` 以保障原生滚动接管与惯性 fling；点按聚焦由宿主 onClick 补偿且仅限非只读视图；全屏覆盖层内的二级浮层严禁内嵌于带 `backdrop-filter` 的 Header 内部，必须通过 `createPortal(..., document.body)` 提升至顶层渲染以保证遮罩全屏有效与防穿透。

---

> [← 返回功能索引](../index.md)
