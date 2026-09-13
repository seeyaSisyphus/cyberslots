# 4.171 移动端首页 Tab 栏下方动态羽化渐变遮罩 · 消除卡片上滑硬切 · 上下 36px 对称羽化 · 顶端实色保真与 Tab 切换自愈

> 状态：✅ 已上线 · 2026-09-13
> 涉及模块：移动端首页（`mobile/src/pages/HomePage.tsx`）
> 影响范围：移动端首页全部 Tab（会话列表、待审批、定时任务、用量看板）向上滚动时的顶部视觉过渡、滚动位置记忆恢复与 Tab 切换自愈
> 对应测试：`mobile/src/pages/HomePage.tab.test.tsx`、全量移动端测试套件（44 文件 190 项 PASS）、移动端 PWA 编译打包成功（`npm --prefix mobile run build`）

---

## 1. 背景与设计遗漏排查

用户在手机端使用首页（`HomePage`）向上滑动会话列表浏览卡片时，截图反馈：
> “设置栏上面有羽化，顶部tab下面没有，是硬切的”

### 根因排查

1. **单向遮罩遗漏与容器硬裁切（Clip）**：
   - 移动端首页（`HomePage.tsx`）内容滚动列表容器 `listRef` 此前的 `maskImage` 仅声明了底部 36px 渐隐（`#000 calc(100% - 36px), transparent 100%`），而顶部起始点为固定 `#000 0%`（完全不透明）。
   - 顶部 Header（CyberSlots 大标题 + 刷新按钮 + Tab 分段底槽）属于 Flex 布局中的 `shrink-0` 文档流块级元素，内容列表容器紧贴其下方。
   - 当用户向上滚动列表时，会话卡片滑入 Tab 栏下沿时直接碰撞到 `overflow-y-auto` 容器的顶部几何边界，导致卡片顶部、引擎图标与标题文本上半截被硬生生横向削平（硬切），与底部设置栏上方优雅柔和的 36px 渐隐淡出形成刺眼的视觉断层。
2. **设计遗漏判定**：
   - 底部设置栏由于固定挂载 36px 遮罩实现了优雅羽化，但设计时遗漏了列表向上滑入顶部 Tab 栏下沿时的对称渐隐过渡，属于**移动端列表滚动遮罩单向遗漏与去硬线视觉规范收口**的功能设计遗漏。

---

## 2. 核心设计与实现架构

### ① 双向 36px 绝对对称羽化渐变遮罩

在 `HomePage.tsx` 内容滚动容器 `listRef` 上，根据滚动状态动态挂载双轨渐变遮罩（`WebkitMaskImage` / `maskImage`）：

```tsx
style={{
  WebkitMaskImage: hasScrolledTop
    ? 'linear-gradient(to bottom, transparent 0px, #000 36px, #000 calc(100% - 36px), transparent 100%)'
    : 'linear-gradient(to bottom, #000 calc(100% - 36px), transparent 100%)',
  maskImage: hasScrolledTop
    ? 'linear-gradient(to bottom, transparent 0px, #000 36px, #000 calc(100% - 36px), transparent 100%)'
    : 'linear-gradient(to bottom, #000 calc(100% - 36px), transparent 100%)',
}}
```

- **上下几何对称**：顶部 36px 渐隐（$0\text{px} \to 36\text{px}$）与底部 36px 渐隐（$\text{calc}(100\% - 36\text{px}) \to 100\%$）完全同宽呼应，视觉重心居中平衡；
- **视觉效果**：向上滑动的会话卡片、审批卡或定时任务卡在接近 Tab 栏底边时平滑透明淡出，彻底消灭水平横切线。

### ② 顶端无滚动实色保真（`hasScrolledTop` 门控）

- **初始态保真**：列表处于最顶端（`scrollTop <= 2`）时，顶部遮罩收回（保持 `#000 0%` 全不透明），确保首屏初始渲染或滚回顶部时首张卡片（圆角、头像、标题）100% 锐利清晰，绝不因常驻渐变发生发虚或褪色；
- **滚动动态激活**：仅当用户发生实质向上滚动（`scrollTop > 2`）时，才激活顶部透明渐变，过渡极其自然。

### ③ 滚动监听性能防护与状态自愈

- **滚动防重入更新**：在 `handleHomeScroll` 中监听 `e.currentTarget.scrollTop`，仅在跨越 2px 阈值瞬间（`scrolled !== hasScrolledTop`）触发 `setHasScrolledTop`，长距离滚动期间零多余 re-render；
- **Tab 切换即时重置**：手动切换 Tab（`switchTab`）按既定语义重置分区滚动位置至 0 时，同步执行 `setHasScrolledTop(false)`，新 Tab 首屏卡片当帧清晰呈现；
- **位置记忆恢复联动**：从次级页面（如会话详情、设置）返回首页或首次渲染恢复 `homeScrollByTab` 滚动位置时，在 `useLayoutEffect` 中同步执行 `setHasScrolledTop(saved > 2)`，首帧呈现正确的双向羽化状态，无闪跳。

---

## 3. 验证与回归

1. **单元测试覆盖**：
   - 扩充 `mobile/src/pages/HomePage.tab.test.tsx`，通过 React Props 读取与滚动事件触发断言：
     1. 初始未滚动状态（`scrollTop = 0`）仅存在底部羽化，顶部不含 `transparent 0px`；
     2. 模拟向上滚动（`scrollTop = 20`）动态激活顶部 36px 羽化渐变；
     3. 模拟滚回顶部（`scrollTop = 0`）自动恢复为仅底部羽化；
   - 运行 `npx vitest run mobile/src/pages/HomePage.tab.test.tsx` 2/2 项测试全部 PASS。
2. **全量回归**：
   - `npx vitest run mobile/`：全量 44 个测试套件（190 项单元测试）全部 PASS；
   - `npm run typecheck`：Node + Web 双配置及 React Hooks 静态守卫（193 个文件）零错误通过；
   - `npm --prefix mobile run build`：移动端 PWA 生产打包 100% 成功。
