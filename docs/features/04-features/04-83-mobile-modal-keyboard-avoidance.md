# 4.83 手机端弹层系统输入法避让 · Viewport resizes-content 与 useKeyboardInset 双层互补补偿

## 1. 概述与背景

用户实操手机端截图反馈：在手机端会话详情页通过标题「⋯」菜单点击「✏️ 重命名对话」呼出编辑弹层时，系统输入法（IME）弹出后直接覆盖在弹层底部，导致弹层内的「取消 / 确定」主操作按钮及最长 80 字提示被软键盘完全遮挡，用户无法提交或取消重命名。

### 根因分析（功能设计遗漏）

本问题非纯代码逻辑 bug，属于**移动端软键盘交互与固定视口布局契约的功能设计遗漏**：

1. **固定视口与默认行为错配**：手机端 4 处贴底弹层（`Sheet.tsx` 悬浮卡片/贴底抽屉、`SessionToolbar.tsx` ModelSheet 模型搜索、`FolderBrowser.tsx` 目录浏览、`WorkspaceSheet.tsx` 工作区管理）均采用 `fixed inset-0 flex items-end` 锚定在**布局视口（layout viewport）**底部。
2. **Android Chromium 默认行为**：移动端 Chrome / PWA 在未显式声明视口交互模式时，默认采用 `interactive-widget=resizes-visual`——键盘弹出时仅收缩可视视口（visual viewport），而包含 `html, body, #root` 及 `fixed inset-0` 的布局视口保持全屏高度不变，导致贴底弹层停留在屏幕物理底部，被弹出的虚拟键盘遮挡下半部分。
3. **iOS Safari 行为差异**：iOS 同样不因键盘弹出而收缩布局视口，且在平移页面露出焦点元素时，如果弹层底部按钮在焦点输入框下方，按钮仍极易被键盘下边缘裁剪。

---

## 2. 架构设计：双层互补补偿体系

针对 Android 与 iOS 双端不同的视口规范，设计两层**正交互补、零多余叠加**的避让机制：

```
                    软键盘弹出（IME Focus）
                             │
            ┌────────────────┴────────────────┐
            ▼                                 ▼
   【Android Chromium / PWA】          【iOS Safari / 传统内核】
Viewport meta 声明生效               无法收缩布局视口，触发 visualViewport
`interactive-widget=resizes-content`             resize / scroll
            │                                 │
     布局视口物理收缩                      计算真实遮挡高度：
     innerHeight 同步缩小              inset = innerHeight - vv.height - offsetTop
            │                                 │
   fixed 贴底弹层与 Composer          动态设置卡片 marginBottom = inset
   天然落在键盘上方 (inset = 0)         抽屉同时收缩 maxHeight: calc(vh - inset)
            │                                 │
            └───────────────┬─────────────────┘
                            ▼
                  弹层与主操作按钮完整显露
```

### ① 第一层：Android Chromium 标准视口收缩（`mobile/index.html`）

在入口 `index.html` 的 `<meta name="viewport">` 声明中追加 `interactive-widget=resizes-content`：

```html
<meta
  name="viewport"
  content="width=device-width, initial-scale=1.0, viewport-fit=cover, user-scalable=no, interactive-widget=resizes-content"
/>
```

- **生效范围**：Android Chrome 108+、Chromium 内核 WebView、独立 PWA（standalone 模式）。
- **运行机制**：键盘弹出时，Initial Containing Block（ICB）与布局视口（`100%` 根高度）直接收缩至软键盘上方，所有 `fixed inset-0 items-end` 贴底弹层以及底栏聊天 Composer 自然上升，无需任何 JS 介入。
- **互斥特性**：在此模式下，`window.innerHeight` 随视口物理收缩，`window.innerHeight === visualViewport.height` 且 `visualViewport.offsetTop === 0`，第二层的 JS 计算结果恒为 `0`，两层完全解耦，绝无二次位移。

### ② 第二层：iOS 与传统内核的动态避让 Hook（`mobile/src/hooks/useKeyboardInset.ts`）

为 iOS Safari 等不支持 `resizes-content` 的平台提供基于 `visualViewport` 的精准动态高度补偿：

```ts
export function useKeyboardInset(): number {
  const [inset, setInset] = useState(0);
  useLayoutEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const update = (): void => {
      // 遮挡 = 布局视口高 − 可视视口高 − 可视视口顶部偏移（扣除浏览器已平移量）
      const next = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
      setInset((prev) => (prev === next ? prev : next));
    };
    update();
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
    return () => {
      vv.removeEventListener('resize', update);
      vv.removeEventListener('scroll', update);
    };
  }, []);
  return inset;
}
```

- **精确平移抵消**：当 iOS 浏览器为了露出焦点输入框而平移页面时，`visualViewport.offsetTop > 0`，计算式自动扣除 `offsetTop`，只补偿「剩余尚未露出的遮挡高度」，避免输入框被推得过高。
- **状态翻转**：采用 `useLayoutEffect` 同步计算，键盘弹出动画各帧平滑跟随。

### ③ 第三层：4 处贴底弹层接线与抽屉高度约束

将 `useKeyboardInset()` 注入移动端 4 处贴底弹层容器，并在卡片层通过 `marginBottom` 实现动态抬升：

1. **`Sheet.tsx`（共享弹层壳，覆盖重命名、权限审批、新建对话等）**：
   - 卡片增加 `marginBottom: kbInset || undefined`；
   - 贴底通栏抽屉（`dock` 模式）同时挂载 `maxHeight: dock && kbInset ? \`calc(82vh - ${kbInset}px)\` : undefined`，防止键盘抬起后长抽屉顶部冲出屏幕。
2. **`SessionToolbar.tsx`（`ModelSheet` 模型搜索弹层）**：
   - 挂载 `marginBottom: kbInset || undefined`；
   - 约束 `maxHeight: kbInset ? \`calc(70vh - ${kbInset}px)\` : undefined`。
3. **`FolderBrowser.tsx`（远程电脑文件夹选择抽屉）**：
   - 挂载 `marginBottom: kbInset || undefined`；
   - 约束 `maxHeight: kbInset ? \`calc(82vh - ${kbInset}px)\` : undefined`。
4. **`WorkspaceSheet.tsx`（会话级工作区管理抽屉）**：
   - 挂载 `marginBottom: kbInset || undefined`；
   - 约束 `maxHeight: kbInset ? \`calc(82vh - ${kbInset}px)\` : undefined`。

---

## 3. 涉及文件清单

| 文件 | 改动性质 | 说明 |
|---|---|---|
| `mobile/index.html` | 修改 | viewport meta 追加 `interactive-widget=resizes-content` |
| `mobile/src/hooks/useKeyboardInset.ts` | 新增 | `visualViewport` 键盘遮挡高度计算 Hook（支持 `offsetTop` 偏移扣除） |
| `mobile/src/components/Sheet.tsx` | 修改 | 接入 `useKeyboardInset`，卡片 `marginBottom` 抬升 + dock `maxHeight` 动态收敛 |
| `mobile/src/components/SessionToolbar.tsx` | 修改 | ModelSheet 接入 `useKeyboardInset` 与 `maxHeight: calc(70vh - inset)` |
| `mobile/src/components/FolderBrowser.tsx` | 修改 | FolderBrowser 抽屉接入 `useKeyboardInset` 与 `maxHeight: calc(82vh - inset)` |
| `mobile/src/components/WorkspaceSheet.tsx` | 修改 | WorkspaceSheet 抽屉接入 `useKeyboardInset` 与 `maxHeight: calc(82vh - inset)` |

---

## 4. 验证与实测几何数据

### ① 编译与构建

- `npm run build`（`tsc --noEmit -p tsconfig.json && vite build`）通过；
- 产物 `dist/index.html` 验证包含 `interactive-widget=resizes-content` 属性。

### ② 浏览器模拟键盘实测（探针测试）

在 390×844 手机视口下，通过伪造 `visualViewport` 模拟不同键盘弹出与滚动场景，实测卡片位置与按钮底部坐标（单位 px）：

| 场景 | 键盘高度 | 平移 offsetTop | 计算 inset | Float 卡片底 | 确定按钮底 | Dock 抽屉底 | Dock 最大高度 | 结论 |
|---|---|---|---|---|---|---|---|---|
| **常态基线** | 0 | 0 | 0 | 804 (`844 - 40`) | 788 | 844 (贴底) | 692.08 (`82vh`) | 正常贴底布局 |
| **键盘弹出 300px** | 300 | 0 | 300 | **504** (`844 - 40 - 300`) | **488** | 544 (贴键盘顶) | 392.08 (`82vh - 300`) | **按钮底 488 < 544 键盘顶，完全显露** ✓ |
| **键盘 300 + 页面平移 100** | 300 | 100 | 200 | 604 (`844 - 40 - 200`) | 588 | 644 (可视底) | 492.08 (`82vh - 200`) | 只补剩余遮挡，不重复平移 ✓ |
| **收起键盘还原** | 0 | 0 | 0 | 804 | 788 | 844 | 692.08 | 毫秒级无缝还原 ✓ |

---

> [← 返回总览](../index.md)
