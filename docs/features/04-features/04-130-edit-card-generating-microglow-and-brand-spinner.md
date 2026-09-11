# 4.130 文件编辑卡片 EditCard 进行态去边缘重叠 · 轻柔微金呼吸描边 · 12px BrandSpinner 品牌脉冲同构

> 对应源码：`mobile/src/components/TurnParts.tsx`、`src/renderer/src/components/MessageItem.tsx`、`mobile/src/components/TurnParts.edit.test.tsx`

---

## 1. 背景与问题诊断

在多端（移动端 PWA / 手机浏览器与桌面客户端）的代码编辑工具流式交互中，当 Agent 执行 `edit` 工具修改或新建文件时，工具流内会渲染文件编辑小卡片（`EditCard`）。

此前在卡片处于执行态（`status === 'in_progress' || status === 'pending'`）时，界面暴露出较为严重的视觉重影与排版失衡问题：
1. **黄色线条双层同位重叠**：
   - 外层容器声明了 `border border-accent/35`（全包围的 1px 金色/黄色边框）；
   - 内层按钮卡面同时挂载了 `.card-sweep` CSS 类，其伪元素 `::after` 在 `bottom: 0` 处生成了一条从左到右滑动的 1px 亮黄色流光横线；
   - 导致在卡片底边同一物理轨道上，平直流光横线直接压在静态黄色边框线上滑动，形成突兀的重影线与“线条画歪”的错觉。
2. **大圆角生硬切割**：
   - 卡片外层容器带有 `rounded-xl`（移动端 12px）或 `rounded-lg`（桌面端 8px）圆角；
   - 平直水平的 `.card-sweep` 底边线滑至两端圆弧处被外层的 `overflow-hidden` 硬性截断，造成左右下角切角极度生硬。
3. **视觉元素过载与品牌动效缺失**：
   - 全框黄色实线 + 底边黄色跑线 + 右侧 `Generating…` 文字流光同时争夺视线，缺乏克制的高级质感；
   - 状态指示缺少项目统一的 `BrandSpinner`（三颗 AI 星芒错峰脉冲）品牌动效。

本项改动属于**功能设计遗漏与视觉体验收口**（消除双层线条同位竞争，采用方案 A 微光呼吸氛围与品牌脉冲）。

---

## 2. 核心改动与落地架构

### ① 物理层彻底剥离底边扫描线（`TurnParts.tsx` / `MessageItem.tsx`）
- 彻底从卡片内层按钮上移除 `card-sweep` 类；
- 不再在卡片边框上绘制任何单边 1px 扫光横线，从根源上杜绝了平直线条在底边重影重叠与两端圆弧切角生硬的问题。

### ② 柔焦微金描边与呼吸底衬氛围（`TurnParts.tsx` / `MessageItem.tsx`）
- 调整执行态边框厚度与浓度：由突兀刺眼的黄色硬实线 `border-accent/35` 弱化为极柔和低调的微金描边 `border-accent/25`；
- 赋予微弱外柔焦光晕与底衬支持：挂载 `bg-bg-panel shadow-[0_2px_12px_rgba(212,168,83,0.06)]`，在卡面周边形成自然扩散的轻柔能量呼吸场，呈现温润的“正在处理”状态。

### ③ 12px BrandSpinner 品牌动效融入（双端同构）
- 右侧状态指示区域由原来的单一行内文字重构为混排组件：
  ```tsx
  <span className="flex shrink-0 items-center gap-1.5 self-center">
    <BrandSpinner size={12} />
    <span className="activity-text text-[12px] font-medium" data-text="Generating…">
      Generating…
    </span>
  </span>
  ```
- 12px `BrandSpinner`（品牌三星芒 1.2s 错峰脉冲）与中性墨双层流光文字（`.activity-text`）在基线中心稳定并排对齐，既满足项目 AGENTS.md 中对行内 loading 指示必须使用 BrandSpinner 的硬性规范，又赋予界面高级克制的动态反馈。

---

## 3. 研发规范沉淀（`AGENTS.md`）

在 `AGENTS.md` 移动端设计规范与通用排版规范中巩固以下约束：
- **卡片进行态动效去边缘重叠与品牌星芒脉冲规范（强制）**：小卡片（如 `EditCard`）执行态严禁在外层已具边框时在内层边缘叠加相同色系 1px 扫描线（如 `card-sweep`），防止线条同位重影与圆角生硬切割；统一采用轻柔微金描边（`border-accent/25`）+ 柔焦底衬光晕（`shadow-[0_2px_12px_rgba(212,168,83,0.06)]`），进行态指示由 12px `BrandSpinner` 搭配中性墨流光（`.activity-text`）行内承载。

---

## 4. 验证与测试

1. **专属单元测试**：
   - `mobile/src/components/TurnParts.edit.test.tsx`：验证进行态 `EditCard` 正确渲染纯文件名、`Generating…` 文字，断言渲染了 `aria-label="loading"` 的 `BrandSpinner` SVG，断言 `.card-sweep` 类已彻底移除，断言边框类包含柔和微金描边 `border-accent/25`，7/7 PASS。
2. **双端类型检查与构建**：
   - 桌面端 `npm run typecheck`（Node + Web 双配置 + hooks-guard 静态守卫 194 个文件）零错误 100% 通过；
   - 移动端 `npx tsc --noEmit -p mobile/tsconfig.json` 零错误通过；
   - 移动端生产打包 `npm --prefix mobile run build` 成功完成。
