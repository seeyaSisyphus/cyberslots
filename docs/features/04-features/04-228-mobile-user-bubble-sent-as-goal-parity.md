# 4.228 移动端用户提问 sent as goal 底部对齐与桌面同构（2026-09-17）

## 1. 背景与用户反馈

用户在移动端 PWA 使用 Goal 目标模式发送自治长跑任务后，对比桌面端界面提出明确收口反馈：
> 「桌面端 sent as goal 是在消息底下的，移动端应该同样位置」

经排查，此前移动端在实现 Goal 模式提交的乐观回显气泡（`UserMessageBubble`）时，直接在气泡内容内部顶端硬编码了一行英文小字：
```tsx
{msg.sentAsGoal && <div className="mb-0.5 text-[10px]" style={{ color: 'var(--ink-faint)' }}>Sent as goal</div>}
```
该实现存在三项明显与桌面端不一致的设计缺陷：
1. **视觉层级与空间倒错**：桌面端（`MessageItem.tsx`）将 `sentAsGoal` 作为元信息标注置于气泡卡片外层正下方右侧，而移动端误塞入气泡内容区内部最顶端，不仅侵占气泡首行、打破正文版面，且容易在长文本展开/折叠遮罩中产生视觉割裂；
2. **图标与品牌隐喻缺失**：桌面端配有 `<Target size={10} />` 准星图标以直观传递「目标模式」语义，移动端仅有纯文本；
3. **未接入多语言国际化**：移动端硬编码了英文字符串 `"Sent as goal"`，未跟随用户的系统语言（中文环境下无法展示「已作为 Goal 发送」）。

本项变更属于**跨端交互与视觉规范未对齐引发的功能设计遗漏与双端同构收口**。

---

## 2. 核心改进

### 2.1 气泡外层右下对齐与结构同构
* **移出气泡内部**：彻底移除气泡内部顶部的 `{msg.sentAsGoal && ...}` 行，将提问文本与图片预览恢复为纯净内容流；
* **外层容器同构（`max-w-[85%]`）**：将气泡外层包裹升级为 `<div className="max-w-[85%]">`，与桌面端 `<div className="max-w-[80%]">` 布局模型严格同构；
* **气泡底部右对齐**：将 `sentAsGoal` 移至气泡卡片外层正下方，声明 `mt-1 flex items-center justify-end gap-1 pr-1 text-[11px] text-ink-faint`；
* **手势判定区保真**：长按操作手势（`longPress`）依然精确绑定在气泡实体卡片自身，长按菜单弹出时 `targetRect` 精准锚定气泡本身，杜绝将下方的指示文字误算入气泡高度。

### 2.2 Target 图标与多语言字典补全
* **引入 Target 图标**：从 `lucide-react` 引入 `<Target size={10} />`，与桌面端图标和尺寸 100% 同构；
* **多语言词条补齐**：在 `mobile/src/i18n` 补齐 `sentAsGoal` 词条：
  * 中文（`zh.ts`）：`sentAsGoal: '已作为 Goal 发送'`；
  * 英文（`en.ts`）：`sentAsGoal: 'Sent as goal'`；
* **动态响应语言切换**：跟随 `useI18nStore` 的 `locale` 状态动态切换显示文本。

---

## 3. 涉及文件清单

* `mobile/src/components/MessageBubble.tsx`：引入 `Target` 图标，重构 `UserMessageBubble` 布局，将 `sentAsGoal` 移至气泡外层右下方并接入 `t('sentAsGoal')`。
* `mobile/src/i18n/types.ts`：定义 `sentAsGoal: string;` 类型字段。
* `mobile/src/i18n/zh.ts`：补充中文翻译 `'已作为 Goal 发送'`。
* `mobile/src/i18n/en.ts`：补充英文翻译 `'Sent as goal'`。
* `mobile/src/components/MessageBubble.sentAsGoal.test.tsx`：新增单元测试，断言 `sentAsGoal` 位于气泡外层下方、含 Target 图标、支持中英双语切换以及缺省时不渲染。
* `AGENTS.md`：沉淀契约 169 规范。

---

## 4. 验证与质量保证

1. **自动化单元测试**：
   * `mobile/src/components/MessageBubble.sentAsGoal.test.tsx` 2 项用例 100% 通过（2/2 PASS）；
   * 移动端全量 121 个测试套件 563 项用例全部通过（121/121 PASS）。
2. **静态类型与代码架构守卫**：
   * `npm run typecheck`（Node + Web 双配置 + 162 个 hooks-guard 静态守卫 + check-reuse 纯净性检查）零错误通过；
   * `npx tsc --noEmit -p mobile/tsconfig.json` 零错误通过。

---

> [← 返回总览](../index.md)
