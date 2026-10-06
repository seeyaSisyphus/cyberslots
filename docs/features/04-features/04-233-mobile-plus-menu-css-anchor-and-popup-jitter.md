# 4.233 移动端会话页＋菜单 CSS 上下文锚定重构与弹层静止态几何防抖（2026-09-17）

## 1. 背景与用户反馈

用户在移动端 PWA（`mobile/src/pages/SessionPage.tsx`）输入区点击 ＋ 按钮展开「会话选项」菜单（包含相册图片、长文放大、发起/进入赛马、Plan 模式开关、Goal 模式开关等选项）时反馈：
* **弹出瞬间左右晃动**：点按 ＋ 按钮后，弹出的菜单卡片会在入场瞬间稍微往左或往右位移跳动一下（约 1~2px），随后才定格在稳定位置；
* **横向展开横扫感**：弹窗入场动效具有明显的横向拉伸闪烁感，缺乏稳定锚定在按钮上方自然升起的平滑质感。

经排查，该现象不仅存在于 ＋ 菜单，输入底栏的「切换引擎弹窗」、Plan 模式提示（`planTipMenu`）、Goal 模式提示（`goalTipMenu`）以及顶栏「标题 ⋯ 菜单」等测量式浮层均在不同程度上存在类似的横向微抖与进场横扫问题。该问题属于**移动端弹出菜单定位模型混用运行时按压瞬态测量与缺省居中缩放原点引发的功能设计遗漏与交互体验收口**。

---

## 2. 根因深度排查

经过对移动端渲染流水线、CSS 过渡与组件重渲染时序的逐帧断点与几何计算，定位到两大核心根因：

### 2.1 根因一：按压过渡态（`active:scale-90`）污染 `getBoundingClientRect()` 测量

移动端底部输入栏所有触发按钮（＋ 按钮、引擎图标按钮等）为了提供灵敏的微交互反馈，均挂载了 Tailwind 原生按压动效类：
```tsx
className="... transition active:bg-bg-hover active:scale-90"
```
当用户手指按下触发钮时，按钮在 150ms 的 CSS transition 内从 `scale(1)` 缩小至 `scale(0.90)`；松手后在 150ms 内平滑回弹恢复至 `scale(1)`。

旧实现中，＋ 菜单采用 JavaScript 运行时测量定位函数：
```ts
const morePopupStyle = (): CSSProperties => {
  const r = moreBtnRef.current?.getBoundingClientRect();
  if (!r) return {};
  ...
  return { position: 'fixed', bottom: window.innerHeight - r.top + 4, left: r.left, ... };
};
```
* **问题时序**：`getBoundingClientRect()` 返回的是元素**应用当前实时 CSS transform 后的视觉矩阵边界**。点击触发展开的第 0 帧，按钮正处于按压缩小或回弹的中间态（例如 `scale(0.96)`），测量出来的 `r.left` 比静止态偏大约 1.6px（实测 41.6px vs 静止态 40.0px）；
* **抖动突变**：菜单展开后，输入页面由于软键盘避让高度计算（`useKeyboardInset`）、流式正文输出推送或组件生命周期更新而触发二次渲染。此时按钮已完全恢复至 `scale(1)` 静止态，重新测量的 `r.left` 突变回落到 40.0px，导致卡片整体向左跳动 1.6px，肉眼感知为明显的「左右抖一下」。

### 2.2 根因二：`.pop-in` 动画默认原点居中引发卡片边缘横向横扫

所有弹出菜单均挂载了入场缩放动画 `.pop-in`：
```css
@keyframes pop-in {
  from { opacity: 0; transform: scale(0.96); }
  to { opacity: 1; transform: scale(1); }
}
```
未显式声明 `transform-origin` 时，浏览器默认以**卡片绝对正中心**（`center center`）作为缩放原点。对于一个宽度为 270px 的菜单卡片：
* 进场第 0 帧 `scale(0.96)` 时，卡片左右两侧各向内缩回 `270 * 0.04 / 2 = 5.4px`；
* 随着动画播放，左边缘从 `left + 5.4px` 快速向左平移至 `left`，右边缘向右平移；
* 由于用户视线集中在左下角的触发按钮与菜单左边缘，卡片左边缘先缩入再向左冲出的过程形成了强烈的「横向横扫」失衡感。

---

## 3. 核心设计与改造方案

针对上述两大根因，采取分层收敛策略：**同包含块组件升级为纯 CSS 上下文锚定（彻底淘汰 JS 测量）；跨层级浮层引入静止态几何补偿并显式定向锚定角原点**。

### 3.1 ＋ 菜单重构为纯 CSS 上下文锚定（彻底淘汰 JS 测量）

＋ 按钮与 ＋ 菜单均隶属于输入框底部控件行，天然处于同一个 DOM 树上下文。通过 CSS 相对/绝对定位体系重构，彻底解决定位漂移：

1. **外包锚点容器**：在 ＋ 按钮外层包裹 `relative -ml-1` 容器，继承原先的布局间距与负边距补偿：
   ```tsx
   <div className="relative -ml-1">
     <button
       onClick={() => {
         haptics.impact('light');
         setShowMore(true);
       }}
       aria-label="会话选项"
       className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[16px] leading-none transition active:bg-bg-hover active:scale-90"
       style={{ color: isPlan || goalMode ? 'var(--accent)' : 'var(--ink-soft)' }}
     >
       ＋
     </button>
     {moreMenu.mounted && (
       <>
         <div className={`fixed inset-0 z-30 ${moreMenu.leaving ? 'overlay-out' : 'overlay-in'}`} onClick={() => setShowMore(false)} />
         <div
           className={`absolute bottom-full left-0 mb-1 z-40 ...`}
           style={{
             background: 'var(--bg)',
             pointerEvents: moreMenu.leaving ? 'none' : undefined,
             transformOrigin: 'bottom left',
           }}
         >
           {/* 菜单项列表 */}
         </div>
       </>
     )}
   </div>
   ```
2. **零布局读取与天然同步**：
   * 彻底删除 `moreBtnRef` 与 `morePopupStyle()` 运行时测量函数；
   * 卡片通过 `absolute bottom-full left-0 mb-1` 紧密锚定在 ＋ 按钮上方 4px（`mb-1`），左边缘与 ＋ 按钮左边缘恒定对齐；
   * 打开期间无需执行任何 JavaScript 测量，输入框因软键盘升降（`useKeyboardInset`）或长文换行产生位移时，弹层随容器在合成层天然同步平移，零延迟、零重排、零脱节。
3. **窄屏安全宽度夹紧**：
   * 宽度通过 Tailwind 任意值声明为：`w-[min(270px,calc(100vw-59px))]`；
   * 其中 59px 精准推导自：14px 输入框左内边距 + 1px 卡片边框 + 8px 控件行 px-2 + 32px 引擎按钮 + 4px ＋ 按钮左负边距补偿（14+1+8+32-4=51px 左侧占位）+ 8px 右侧呼吸间距；
   * 常态下保持 270px 标准黄金宽度，在视口宽 $< 330px$ 的极端窄屏设备上自适应收敛，确保卡片右侧绝对不溢出屏幕边界。

### 3.2 动态测量浮层接入 `anchorPoint()` 静止态几何补偿

对于必须突破局部层叠上下文、挂载在全局 `fixed` 层流的浮层（切换引擎弹窗、Plan 模式提示、Goal 模式提示、顶栏标题 ⋯ 菜单），新增纯纯函数 `anchorPoint()` 提取静止态布局盒几何：

```ts
/** 触发钮锚点：返回抵掉按钮自身按压回弹（active:scale-*）中间态的静止布局几何。
 *  getBoundingClientRect() 含元素自身 transform，按压过渡（150ms）期间每次采样都不同；
 *  弹层开启期间会话页会持续重渲染（流式输出 / 键盘避让），逐次采样会让弹层先偏 1~2px
 *  再回落——用户看到的「弹层稍微左右移动一下」。offsetWidth/Height 取布局盒（不含
 *  transform），据此把中心缩放偏差折回静止态，几何在整个开启期间恒定。 */
function anchorPoint(el: HTMLElement | null): { top: number; left: number; bottom: number; right: number } | null {
  if (!el) return null;
  const r = el.getBoundingClientRect();
  const dx = (el.offsetWidth - r.width) / 2;
  const dy = (el.offsetHeight - r.height) / 2;
  return {
    top: r.top - dy,
    left: r.left - dx,
    bottom: r.bottom + dy,
    right: r.right + dx,
  };
}
```

* **原理**：`el.offsetWidth` 与 `el.offsetHeight` 反映的是浏览器布局阶段计算的原始盒模型宽高，完全不受 CSS `transform: scale(...)` 影响。通过计算 `(offsetWidth - rect.width) / 2`，精准抵消掉当前帧由于 scale 产生的中心对称形变偏移量，还原出元素处于 `scale(1)` 静止态下的精确视口四界；
* **全面覆盖**：
  * `enginePopupStyle()`：以 `anchorPoint(engineBtnRef.current)` 定位；
  * `planPopupStyle()`：以 `anchorPoint(planBtnRef.current)` 定位；
  * `goalPopupStyle()`：以 `anchorPoint(goalBtnRef.current)` 定位；
  * `titleMenuStyle()`：以 `anchorPoint(titleBtnRef.current)` 定位；
  * 彻底消除了按钮回弹过渡期对后续重渲染几何测量的污染，实现全生命周期坐标 0 漂移。

### 3.3 显式锚定角 `transformOrigin` 消除入场扫动

为所有弹出层显式绑定与其物理锚点对应的 `transformOrigin`：
* **＋ 菜单**：`transformOrigin: 'bottom left'`（从左下角 ＋ 按钮处向右上自然展开）；
* **引擎选择卡**：`transformOrigin: 'bottom left'`（从左下角引擎图标处展开）；
* **Plan 模式 Tip**：`transformOrigin: 'bottom left'`；
* **Goal 模式 Tip**：`transformOrigin: 'bottom left'`；
* **标题 ⋯ 菜单**：`transformOrigin: 'top left'`（从顶栏右侧按钮左下沿自然下垂展开）。

卡片在 `.pop-in` 播放期间，锚定角始终与触发按钮牢牢固定，仅沿对向舒展，彻底根除居中缩放导致的边缘左右横扫。

### 3.4 主分支合并冲突消解与全链路触觉反馈并入

在将功能分支（`cs/0913-sci9`）与主分支（`main` 230c1c6）合流时，对 `mobile/src/pages/SessionPage.tsx` 的冲突进行了精细化解决：
* **结构保留**：保留重构后的 CSS 锚定 `relative + absolute` 结构与 `anchorPoint()` 体系，废除旧顶层 `morePopupStyle`；
* **能力并入**：完整将主分支新增的全链路触觉反馈规范（`haptics.impact('light')`）移植注入到新结构中（包含 ＋ 按钮本身以及相册、长文输入、未完成赛马、新赛马发令、完赛复盘、Plan 切换、Goal 切换共 7 个菜单项的点击处理器中）；
* 保证了视觉防抖架构升级与全应用触觉反馈体验闭环的双向兼容。

---

## 4. 涉及文件清单

* `mobile/src/pages/SessionPage.tsx`：
  - 引入 `anchorPoint()` 静态几何修正工具函数；
  - ＋ 菜单重构为 `relative -ml-1` 锚点容器 + `absolute bottom-full left-0 mb-1` 卡片定位；
  - 彻底删除 `moreBtnRef` 与 `morePopupStyle()`；
  - 引擎选择、标题菜单、Plan/Goal 提示全面接入 `anchorPoint()` 与定向 `transformOrigin`；
  - 并入 ＋ 菜单项全量 `haptics.impact('light')` 触觉反馈。
* `mobile/src/pages/SessionPage.moreMenu.test.tsx`：
  - 新增 ＋ 菜单锚点冻结与防抖专项回归测试套件。
* `docs/features/04-features/04-76-mobile-anchor-menu-popover.md`：
  - 补充 ＋ 菜单由 JavaScript 测量向纯 CSS 上下文锚定演进的说明与跨版本索引。
* `AGENTS.md`：
  - 细化契约 101 说明；
  - 沉淀第 175 条强制契约「移动端弹出菜单 CSS 上下文锚定与静止态几何及锚定角进场契约（强制）」。

---

## 5. 自动化测试与验证

### 5.1 专项回归测试覆盖（`SessionPage.moreMenu.test.tsx`）

新增端到端模拟用例，构建严格的按压中间态与回弹状态机验证：
1. **静止态坐标冻结验证**：模拟按压中间态 `scale(0.90)` 下触发打开，随后模拟按钮回弹至 `scale(1.0)` 并触发组件重渲染，断言弹层卡片相对于锚点容器的 `left` 与 `bottom` 严格保持 0 偏移；
2. **CSS 锚定结构验证**：断言 ＋ 菜单卡片挂载 `absolute bottom-full left-0` 与 `w-[min(270px,calc(100vw-59px))]` 样式类；
3. **锚定角进场原点验证**：断言 ＋ 菜单与各测量弹层内联样式中显式挂载了 `transformOrigin: 'bottom left'` 等锚定角声明。

### 5.2 全量工程守卫验证

* **TypeScript 类型检查**：`npx tsc --noEmit -p mobile/tsconfig.json` 零错误通过；
* **测试套件执行**：`mobile/` 下执行 `npx vitest run SessionPage.moreMenu.test.tsx` 全部 PASS；
* **生产构建验证**：`npx vite build` 15.85s 构建成功，产物正常输出无警告。

---

## 6. 测量式浮层逐帧跟手与触发钮点按不夺焦（2026-10-06，契约 353）

### 6.1 用户反馈

「键盘弹出后点击 plan 按钮，键盘就收起来了，关闭 plan 的弹框留在屏幕中央。」

### 6.2 根因（两个独立缺陷，各自都会造成上述现象）

- **① 点按夺焦**：Plan 触发钮是 `<button>`，真机按下会先把输入框失焦 ⇒ 软键盘当场收起，正在写的计划被拦腰打断。本仓已有两处同样场景的既有约定（`ModelVisibilitySheet` 搜索清空钮、`WorktreeMergeSheet` 提交标题清空钮），Plan/Goal 钮漏了。
- **② 浮层不跟手（本次主因）**：Plan/Goal 提示与引擎选择浮层的定位是在**渲染期**实测一次触发钮几何（§3.2 引入的 `anchorPoint()` 静止态折算）。但软键盘收起时，键盘避让垫高由 `KeyboardInsetSpacer` **自身的 state** 驱动 —— 会话页**一次都不会重渲染** —— 于是 `bottom` 冻在「键盘弹起时」算出的值，而输入区已随垫高缓动下沉：弹框就停在半空不动，观感即「留在屏幕中央」。契约 175 只规定了「用 `anchorPoint` 折掉按压回弹中间态」，未规定**采样时机**，是这次遗漏的设计面。

### 6.3 改法

- **新增 `mobile/src/hooks/useAnchoredPopup.ts`**：打开期间**逐帧重测并直接写 DOM**，不触发 React 重渲染 —— 会话页在流式期本就 ~25Hz 重渲染，键盘动画期间再叠一层整页重渲染会把「跟手」变成「卡顿」。值未变则不写，静止态每帧只有一次布局盒读取、零样式抖动；首帧在 `useLayoutEffect` 写入（先于绘制），杜绝「先跑顶再归位」的闪烁。
- **`mobile/src/pages/SessionPage.tsx`**：Plan / Goal / 引擎选择三个测量式浮层接入该 hook；抽出 `popupAboveAnchor()` 统一几何（内部仍是 `anchorPoint`，不引入受 `active:scale` 污染的矩形）；两个触发钮补 `onPointerDown` `preventDefault`。
- **契约 101「防跑顶」缺口顺带补齐**：`anchorPoint` 对未布局元素会返回 **NaN 几何**（其 `fix()` 只把偏差折成 0、不会让 NaN 变有限），算下去会写出 `bottom: NaNpx`。实测 CSSOM 会**静默丢弃**无效声明：`bottom` 保持上一次的值（浮层原地不动），而 `left` 被清空回落默认值 ⇒ 卡片掉回遮罩左上角，正是契约 101 点名的「跑顶」。故几何函数加有限性守卫，不可测量时**保持上一次位置**，绝不写空值。

### 6.4 涉及文件

- `mobile/src/hooks/useAnchoredPopup.ts`（新增）
- `mobile/src/pages/SessionPage.tsx`
- `mobile/src/pages/SessionPage.planTip.test.tsx`（新增）

### 6.5 自动化测试与验证

- **`SessionPage.planTip.test.tsx` 3 例**：①按下触发钮 `defaultPrevented` 为真；②浮层打开期间**零 React 重渲染**下移动锚点，浮层必须逐帧跟到新位置（并断言方向性：随输入区一起下沉，而非停在键盘弹起位置）；③锚点不可测量时保持原位、且**绝不写出含 `NaN` 的声明**（断言口径是「写出的值」而非「写后的样式」—— CSSOM 静默丢弃无效声明，只看样式读数是抓不住的）。
- **契约 203 可失败性自检（三处变异各自只打红对应用例）**：去掉 `onPointerDown` → 用例①红；退回渲染期一次性采样（事故原状）→ 用例②红（`expected '350px' to be '50px'`）；去掉 NaN 守卫 → 用例③红（写出 `[['bottom','NaNpx'], …]`）。
- **`npm run typecheck`**（Node / Web / Mobile 三配置）零错误；SessionPage 相关 55 个测试文件 **330 例通过**；`npm run scope:check` 通过。
- **待用户实测**：手机打开会话唤起键盘并输入 → 点加号右侧金色 Plan 图标，期望**键盘不收起**且浮层贴按钮上方；随后收起键盘，期望浮层**跟着输入区一起下沉**贴住按钮（而非停在屏幕中央）。

---

> [← 返回功能列表总指引](../index.md)
