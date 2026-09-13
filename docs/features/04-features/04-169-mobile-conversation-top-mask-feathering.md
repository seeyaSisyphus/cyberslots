# 4.169 移动端会话流与侧聊对话顶部动态羽化渐变遮罩 · 消除滚出 Header 文本硬切 · 与首页同构 36px 平滑淡出 · 最顶端实色保真

> 状态：✅ 已上线 · 2026-09-13
> 涉及模块：移动端主会话页面（`mobile/src/pages/SessionPage.tsx`）、移动端分支侧聊覆盖层（`mobile/src/components/SideChatOverlay.tsx`）
> 影响范围：移动端对话消息流向上滚动时的顶部过渡、侧聊抽屉消息流向上滚动时的顶部过渡、首屏贴底与切换会话遮罩自愈
> 对应测试：`mobile/src/pages/SessionPage.topMask.test.tsx`、全量移动端页面测试（12 文件 32 项 PASS）、`npm run build:mobile` PWA 编译通过

---

## 1. 背景与设计遗漏排查

用户在手机端使用会话页面向上滑动浏览历史消息时反馈：
> “对话顶部是硬切，做成首页一样的羽化过渡”

### 根因排查

1. **容器边界硬切（Clip）导致半截文字被削平**：
   - 移动端会话页（`SessionPage.tsx`）与分支侧聊抽屉（`SideChatOverlay.tsx`）采用 Flex 垂直布局，顶部为 20px 高通透毛玻璃 Header（`shrink-0`），下方为消息滚动容器 `listRef`（`session-scroll h-full overflow-y-auto px-4 pt-2.5 pb-3`）。
   - 首页（`HomePage.tsx`）内容列表在向上滚动时挂载了 `hasScrolledTop` 驱动的顶部渐变遮罩，使滚向 Header 的条目能够在接触边缘前柔和透明淡出；
   - 而会话页面与侧聊抽屉的滚动容器未实现该设计，当正文消息、工具卡片或代码块向上滚动经过 Header 底边时，直接被 `overflow-y-auto` 的外层矩形边界裁剪（overflow clip），导致行内文字的上半截被生硬切除，视觉体验断层明显。

2. **设计遗漏判定**：
   - 首页已具备完整的顶部动态羽化渐变遮罩设计，但在对话主会话流与分支侧聊流中遗漏了该项视觉过渡契约，属于**跨页面同构设计与去硬线视觉规范收口**的功能设计遗漏。

---

## 2. 核心设计与实现架构

### ① 动态顶部 36px 线性渐变羽化遮罩

在 `SessionPage.tsx` 与 `SideChatOverlay.tsx` 的消息列表容器 `listRef` 上注入双轨渐变遮罩：

```tsx
style={{
  WebkitMaskImage: hasScrolledTop
    ? 'linear-gradient(to bottom, transparent 0px, #000 36px, #000 100%)'
    : undefined,
  maskImage: hasScrolledTop
    ? 'linear-gradient(to bottom, transparent 0px, #000 36px, #000 100%)'
    : undefined,
}}
```

- **渐变坡度**：从 $y = 0\text{px}$ 处的 `transparent`（透明度 0%）平滑 ramp 到 $y = 36\text{px}$ 处的 `#000`（不透明度 100%），覆盖约 1.5 行文本高度；
- **视觉效果**：正在滚出视口顶部的文字、标签与卡片在接近 Header 底部时自然渐隐，彻底消灭半截削平的硬切视觉缺陷。

### ② 最顶部与首屏实色保真

- **零遮罩回退**：当用户滚回列表最顶部或处于顶部无滚动状态（`scrollTop <= 2`）时，`hasScrolledTop` 为 `false`，遮罩属性直接回退为 `undefined`（React 自动移除对应内联样式）；
- **首屏保真**：第一条消息气泡、空会话拉霸仪式引导卡或历史消息加载指示器（`↑ 上滑或点击加载更早消息`）保持 100% 原生实色清晰渲染，不因遮罩产生虚化发暗。

### ③ 滚动监听防闭包陈旧与会话生命周期对账

- **函数式更新防抖**：在 `onListScroll` 顶部即刻提取 `el.scrollTop > 2`，采用 `setHasScrolledTop((prev) => (prev !== scrolled ? scrolled : prev))` 避免闭包捕获陈旧值，且相同状态下不产生多余 re-render；
- **程序化贴底与切会话自愈**：
  - 切会话时（`useEffect [sessionId, archivedView]`）原子重置 `setHasScrolledTop(false)`；
  - 首屏长会话恢复贴底（`el.scrollTop = el.scrollHeight`）以及「回到底部」平滑滚动（`scrollToBottom`）后，同步判顶并激活遮罩；
- **分层避让独立性**：遮罩直接挂载于可滚动的 `listRef` 容器，外层的同步状态胶囊（`syncVis`）与回到底部浮动悬浮按钮（`BackToBottom`）位于 `listRef` 兄弟层级，完全不受遮罩影响，保持全透明度和高层级清晰悬浮。

---

## 3. 验证与回归

1. **单元测试矩阵（`mobile/src/pages/SessionPage.topMask.test.tsx`）**：
   - `初始未滚动状态无顶部遮罩，向上滚动时动态激活 36px 羽化渐变，滚回顶部恢复清晰`：断言初始 `scrollTop = 0` 时 mask 为空，`scrollTop = 30` 时成功挂载 `transparent 0px ... 36px` 遮罩，滚回 `scrollTop = 0` 遮罩自动清空；
   - `切换到新会话时遮罩状态自动重置`：验证在会话 1 滚动后切换至新会话 2 时遮罩状态安全复位；
2. **测试全量回归**：
   - 运行 `npx vitest run mobile/src/pages/`，全量 12 个测试套件 32 项测试 100% 通过；
3. **工程编译构建**：
   - 运行 `npm run build:mobile`，PWA 客户端及静态资源 100% 编译成功；
   - 运行 `npm run typecheck`（Node + Web 双配置 + 213 个 Hooks 守卫）零错误。
