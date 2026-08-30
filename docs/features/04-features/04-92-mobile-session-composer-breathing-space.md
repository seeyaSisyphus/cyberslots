# 4.92 手机端消息流与输入框 12px 呼吸间距收口

## 4.92.1 用户诉求与设计背景

用户在移动端 PWA（`mobile/`）进行实际对话与长消息阅读时反馈：
1. 「最后一条回答底下和输入框顶部距离稍稍加大一点点，就一点？」
2. 「ai输出过程中最底下也和输入框上面距离加大一点点，留一点呼吸空间」
3. 「12px可以了」

### 根因分析（黄金判据：功能设计收口与视觉体验规范收敛）
此前移动端会话详情页（`mobile/src/pages/SessionPage.tsx`）的布局参数采用极小紧凑配置：
- 消息滚动容器（`.session-scroll`）底部内边距仅为 `pb-1`（4px）；
- 输入卡片外层容器顶部内边距仅为 `pt-0.5`（2px）；
- 回合结束统计栏（`TurnStats`）自身带有 `-my-1`（即 `-4px` 垂直 margin）用于收紧与上方文本气泡的间隙。

这导致在滚到底部时：
- 回合结束状态下，底部的复制/信息/Token 统计栏到输入框卡片顶部边缘的实际物理距离仅为 `4px - 4px + 2px = 2px`，两张卡片边缘几乎相撞贴紧；
- 在 AI 流式输出过程（打字机文本流式增长、工具视窗活动、`Working…` 旋转指示器）中，动态滚动的末行文字与指示器直接贴在输入框上边缘，缺乏视觉缓冲区，产生强烈的局促压迫感。

本轮改动将移动端消息流与输入框的间距收口为统一、精致的 **12px 标准呼吸间距**。

---

## 4.92.2 落地细节

### 1. 消息滚动区底部内边距升级（`mobile/src/pages/SessionPage.tsx`）
将滚动容器的底部内边距由 `pb-1`（4px）调整为 `pb-3`（12px）：
```tsx
<div ref={listRef} onScroll={onListScroll} className="session-scroll h-full overflow-y-auto overflow-x-hidden px-4 pt-2.5 pb-3">
```

### 2. 输入框外层容器顶部间距微调（`mobile/src/pages/SessionPage.tsx`）
将输入框容器的顶部内边距由 `pt-0.5`（2px）调整为 `pt-1`（4px）：
```tsx
<div className="shrink-0 px-3.5 pb-1 pt-1">
```

### 3. 12px 呼吸间距综合表现
- **回合结束态（`TurnStats`）**：`-4px`（TurnStats 负 margin）+ `12px`（滚动区 pb-3）+ `4px`（输入区 pt-1）= **12px** 净间距；
- **AI 输出过程与普通消息气泡**：`12px`（滚动区 pb-3）+ `4px`（输入区 pt-1）= **16px** 缓冲留白；
- **贴底跟随与输入自适应**：输入框多行自适应撑高或 `ResizeObserver` 贴底滚动时，末尾始终平滑保持该呼吸空间，且不会遮挡悬浮的 `BackToBottom`（`bottom-2`）按钮。

---

## 4.92.3 涉及文件清单

- `mobile/src/pages/SessionPage.tsx`（滚动容器 `pb-3` + 输入框容器 `pt-1`）
- `AGENTS.md`（移动端无硬线/无生硬嵌套框一体化规范沉淀第 6 条间距契约）

---

## 4.92.4 验证

1. **移动端 Vite 构建**：`cd mobile && npm run build` 生产打包与 TypeScript 检查零错误。
2. **全应用类型检查**：`npm run typecheck`（node + web 双配置）全绿通过。
3. **移动端单测套件**：`npx vitest run mobile` 16 个测试文件、67 个用例全部 PASS。
