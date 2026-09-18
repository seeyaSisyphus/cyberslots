# 4.248 移动端会话选项权限模式命名与桌面端同构收口（2026-09-18）

## 1. 背景与用户反馈

用户在手机端（`mobile/` PWA）操作会话页面的「＋」菜单（会话选项浮层）时，截图标注并反馈操作文案不一致问题：
> 「普通权限，这个名字和桌面不一致」

经排查确认，桌面端与移动端在权限模式（Permission Mode）的展示术语上存在历史遗留的多处漂移：
1. **桌面端标准术语**：在桌面端输入区权限菜单（`src/renderer/src/components/Composer.tsx`）及语言包（`src/renderer/src/i18n/domains/onboarding.ts`）中，权限模式三档标准文案为：
   * `default`：中文「手动审批」，英文「Manual approval」；
   * `auto`：中文「全自动」，英文「Auto」；
   * `yolo`：中文与英文统一为「YOLO」；
2. **移动端会话选项弹层硬编码**：移动端会话页面（`mobile/src/pages/SessionPage.tsx`）的会话选项弹层中，权限下拉控件（`MobileSelect`）使用了局部的行内三元硬编码：
   `label: { default: isZh ? '普通' : 'Manual', auto: isZh ? '自动' : 'Auto', yolo: 'YOLO' }[m] ?? m`，导致中文下将 `default` 模式显示为毫无审批心智的「普通」，`auto` 模式显示为简写的「自动」；
3. **移动端国际化词条漂移**：移动端现有国际化语言包（`mobile/src/i18n/zh.ts` 与 `en.ts`）中，`permAsk` 翻译为「询问模式 / Ask」，`permAuto` 翻译为「自动模式 / Auto」；这导致全局设置页（`mobile/src/pages/SettingsPage.tsx`）的默认权限模式选择器（Segmented）虽然使用了 `t('permAsk')` 和 `t('permAuto')`，但与桌面端既有标准术语「手动审批 / 全自动」脱节，且会话页与设置页彼此文案亦不一致。

本项变更属于**跨端交互术语漂移与权限概念未对齐引发的功能设计遗漏与双端同构收口**。

---

## 2. 核心改进

### 2.1 移动端 i18n 权限模式词条规范化（SSOT）
* **中文术语收拢（`mobile/src/i18n/zh.ts`）**：
  * 将 `permAsk` 词条由「询问模式」统一重塑为「手动审批」；
  * 将 `permAuto` 词条由「自动模式」统一重塑为「全自动」；
* **英文术语收拢（`mobile/src/i18n/en.ts`）**：
  * 将 `permAsk` 词条由「Ask」统一重塑为「Manual approval」；
  * `permAuto` 保持「Auto」；
* **全局设置与会话选项同源**：通过规范化基础词条，使得设置页（`SettingsPage.tsx`）的默认权限模式单选卡片与会话页直接继承统一的标准术语。

### 2.2 会话选项弹层接入 i18n 字典驱动
* **废除行内硬编码（`mobile/src/pages/SessionPage.tsx`）**：彻底移除 `isZh ? '普通' : 'Manual'` 等脆弱的行内三元分支，改由统一的国际化字典驱动：
  ```tsx
  label: { default: t('permAsk'), auto: t('permAuto'), yolo: 'YOLO' }[m] ?? m
  ```
* **底层协议与行为保真**：选择器选项传递的真实 `value` 恒定为 `'default' | 'auto' | 'yolo'`，用户切换模式时通过 `session.setMode` RPC 下发的载荷及后端引擎权限闸门行为完全保持不变，零业务断层与零副作用。

### 2.3 研发与设计契约固化（AGENTS.md 契约 194）
* 在根目录 `AGENTS.md` 沉淀第 194 条强制契约「移动端权限模式命名与桌面端同构契约（强制）」：
  * 明确要求移动端会话选项（＋ 菜单 / SessionPage）与全局设置（SettingsPage）中的权限模式命名必须严格与桌面端（Composer / onboarding）保持 100% 术语同构；
  * 中文统一为「手动审批（default）/ 全自动（auto）/ YOLO（yolo）」，英文统一为「Manual approval（default）/ Auto（auto）/ YOLO（yolo）」，严禁在移动端出现「普通 / 自动」或「询问模式 / 自动模式」等异化分支；
  * 文案统一由 i18n 字典 `permAsk` 与 `permAuto` 驱动。

---

## 3. 涉及文件清单

* `mobile/src/pages/SessionPage.tsx`：会话选项弹层权限标签废除硬编码，接入 `t('permAsk')` 与 `t('permAuto')`；
* `mobile/src/i18n/zh.ts`：将 `permAsk` 更新为「手动审批」，`permAuto` 更新为「全自动」；
* `mobile/src/i18n/en.ts`：将 `permAsk` 更新为「Manual approval」，`permAuto` 保持「Auto」；
* `mobile/src/pages/SessionPage.moreMenu.test.tsx`：扩充会话选项单元测试，验证中英文下权限模式展示文本及选择后发送原始权限值行为；
* `AGENTS.md`：沉淀第 194 条强制契约。

---

## 4. 验证与质量保证

1. **定向单元测试**：
   * 运行 `npx vitest run mobile/src/pages/SessionPage.moreMenu.test.tsx`：3 项测试全量通过（3/3 PASS），精确覆盖：
     * 会话选项弹层展开与锚定冻结验证；
     * 中英文环境下权限展示名称与桌面端一致（中文「手动审批 / 全自动 / YOLO」、英文「Manual approval / Auto / YOLO」）；
     * 点击切换后正确调用 `session.setMode` 并下发原始权限值（如 `mode: 'auto'`）。
2. **全量类型检查**：
   * `npm run typecheck`（Node + Web 双配置 + 482 个 hooks-guard 文件）零错误通过。

---

> [← 返回功能索引](../index.md)
