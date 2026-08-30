# 4.91 手机端会话操作弹窗精简与排版对齐（去除右侧次级小字 · 纯左对齐防折行 · 移除冗余标题 · 图标对称间距）

> 2026-08-29 落地 · 手机端会话操作菜单（`titleMenu`）视觉与交互体验收口：彻底移除选项右侧的次级小字（如「列表 / 编辑 / 删除」、「新建并绑定」）与箭头「›」，所有选项统一为纯左对齐排版（`flex w-full items-center`），消除窄屏卡片下主文本被右侧小字挤压导致的突兀换行与排版杂乱。功能设计遗漏收口（与 §4.50 手机端重命名、§4.76 菜单锚定弹出、§4.78 移动端 UI 品牌化同源）。

## 背景与根因

用户实操手机端会话操作菜单截图提请：
「手机端对话菜单里都不要右侧小字」。

### 根因分析

1. **次级小字挤占空间导致主文本被迫折行**：在手机端窄屏下，对话操作弹层宽度固定（`w-64`，256px）；原「查看本对话定时任务」右侧放置了「列表 / 编辑 / 删除」，「给本对话配置定时任务」右侧放置了「新建并绑定」，导致原本单行就能完整呈现的主文本被右侧次级小字强行挤压成两行（呈现为「查看本对话定时任 务」折行），卡片高度被撑大且视觉极不协调；
2. **样式结构参差**：部分选项使用 `justify-between` 携带右侧小字或箭头，部分选项使用普通 `items-center`，导致各选项交互与视觉重心不统一；
3. **移动端轻量 Popover 语义不符**：操作菜单项本身标题已足够明确，右侧冗余的次级功能罗列反而增加了信息噪音，违背了移动端「轻量聚焦、单行纯净」的设计契约。

属「移动端对话操作弹层只按桌面端多列信息流规划、未按『纯净单行无小字 + 纯左对齐防折行』规划」的功能设计遗漏与视觉体验收口。

## 落地细节（`mobile/src/pages/SessionPage.tsx`）

### ① 彻底移除右侧次级小字与箭头提示

1. 移除「⏰ 查看本对话定时任务」右侧的 `<span className="text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>列表 / 编辑 / 删除</span>`；
2. 移除「➕ 给本对话配置定时任务」右侧的 `<span className="text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>新建并绑定</span>`；
3. 移除「📊 本对话累计用量」右侧的 `<span className="text-[11px]" style={{ color: 'var(--ink-faint)' }}>›</span>` 箭头。

### ② 统一纯左对齐单行按钮结构

将弹层内的全部操作项统一为一致的类名与布局契约：
```tsx
className="flex w-full items-center rounded-xl px-2.5 py-2 text-left text-[13px] transition active:bg-bg-hover active:scale-[0.98]"
```
- 移除所有 `justify-between` 属性，主文本左对齐自然排开；
- 主文本单行舒展，彻底杜绝在小屏/窄卡片下的折行挤压问题；
- 点击态统一挂载 `active:scale-[0.98]` 与 `active:bg-bg-hover`，触控反馈平滑利落。


### ③ 补充置顶与锁定操作项（2026-08-29，跨端功能对齐，详见 §4.115）

在重命名之后依次追加：
1. **📌 置顶对话 / 取消置顶**：点击切换置顶状态，触发 RPC `session.setPinned`；
2. **🔒 锁定对话 / 解锁对话**：点击切换锁定状态，触发 RPC `session.setLocked`；
两项均遵循纯左对齐无右侧小字规范，并与桌面端 ChatView 标题菜单选项完全同构。
### ④ 规范沉淀至 `AGENTS.md`

在根目录 `AGENTS.md`「移动端无硬线/无生硬嵌套框一体化规范（强制）」中同步补充菜单单行规则：
> 操作菜单项禁止在右侧堆叠次级小字或冗余箭头，保持单行纯左对齐，防止窄屏下主文本被挤压折行。

## 验证

1. **构建与类型检查**：
   - 移动端编译 `npm --prefix mobile run build`（包含 `tsc --noEmit -p tsconfig.json` 与 Vite production build）零错误通过；
   - 根项目 `npm run typecheck`（node + web 双配置）零错误通过。
2. **测试套件运行**：
   - `npx vitest run mobile` 16 个测试套件（67 个用例）全部 PASS；
   - 全局 `npm test` 134 个测试文件（1275 个测试）全绿。
3. **UI 与排版实测**：
   - 移动端打开会话操作菜单，所有选项均在一行内完整展示，无任何折行与次级小字干扰；
   - 弹层内部排版干净整洁，触控点击交互正常。

## 改动文件

- `mobile/src/pages/SessionPage.tsx`（`titleMenu` 移除右侧次级小字与箭头、统一 `flex items-center` 纯左对齐排版）
- `AGENTS.md`（移动端无硬线一体化规范沉淀菜单纯净单行规则）
- `docs/features/04-features/04-91-mobile-session-title-menu-polish.md`（本模块功能详解文档）
- `docs/features/index.md`（总指引顶部追加条目并更新最后更新行）
- `docs/features/00-changelog.md`（变更记录顶部追加平行条目并更新最后更新行）

> [← 返回总览](../index.md)
