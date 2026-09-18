# 4.253 定时任务绑定对话选择器双向管理与整体替换语义体系（2026-09-18）

## 业务背景与设计意图

用户在使用定时任务（自动任务）的「执行目标 → 绑定对话」选择器（桌面端 `SessionPickerModal` 与移动端 `SessionPickerSheet`）时，遇到了管理交互上的单向瓶颈：
1. **已绑定会话置灰锁定无法取消**：
   此前选择器弹窗被单向构想为“添加新对话”工具 —— 已经绑定在该任务上的会话在列表中被强制打勾置灰（`disabled` 且 `cursor-not-allowed`），用户在弹窗内无法取消勾选已绑定的对话。如果用户需要剔除某个历史绑定的会话，必须先关闭弹窗，回到外层编辑表单，在窄小的目标列表中逐项寻找并点击条目右侧的 `✕` 按钮移除。
2. **组头三态全选与已绑定行割裂**：
   在按项目或聊天分组的组头全选状态机中，已绑定会话被排除在组头计数与全选/反选操作之外。即便当前项目下的所有会话实际都已被勾选，组头复选框依然可能显示为空白或短横状态，用户点击组头全选也无法对已绑定行生效，严重破坏了组头复选框的状态真实性与批量控制心智。
3. **桌面端「全选本分支」快捷按钮存在死角**：
   桌面端针对树形层级提供的「全选本分支」快捷操作同样排除了已绑定行，无法实现真正意义上的整树/整分支批量替换或收拢。
4. **底部确认按钮文案与状态机缺乏差量感知**：
   底部确认按钮固定写死为「添加 N 个对话」，只有当用户勾选了“新的”对话时才亮起可用。在未勾选新对话但用户希望调整现有选择时，按钮无法正确表达用户动作，更无法感知“减少”或“增删并存”的混合变更。

经研判，此问题属于**功能设计遗漏与双向管理收口**：原本设计仅规划了单向「追加对话」的数据流，遗漏了选择器作为完整双向管理界面的核心心智（双向选择、全量全选、增删差量感知与整体替换）。

---

## 核心设计与落地方案

### 1. 已绑定行解禁与自由双向勾选（`SessionPickerModal.tsx` & `SessionPickerSheet.tsx`）

- **解除 disabled 禁用约束**：彻底废除对已绑定会话的置灰锁定逻辑，移除 `cursor-not-allowed` 与交互阻断；
- **全等交互心智**：已绑定会话在打开弹窗时照常默认打勾，用户可以任意点击取消勾选或重新勾选，列表项左侧复选框在所有会话之间具备完全均等的可交互性与选中态指示（严格恪守契约 149 去彩色行底规范）。

### 2. 组头三态全选与分支全选全量可见行覆盖

- **组头三态状态机重构**：
  - 组头已选数与总数计数展示 `checkedInGroup / visibleTotal`，真实反映当前组内已勾选会话数量（包含已绑定会话）；
  - 组头三态判定：组内可见有效会话全部勾选时为 `Check` 全选态；勾选数介于 0 到总数之间时为 `Minus` 部分选态；全未勾选时为空白态；
  - 组头全选/反选动作：在全选态下点击将组内**全部可见会话**（含已绑定会话）一次性取消勾选；在部分选或空白态下点击将组内**全部可见会话**一次性全选。
- **桌面端分支全选快捷操作同构覆盖**：
  - 桌面端树形导轨行的「全选本分支」快捷按钮将当前分支及其全部子孙会话（含已绑定节点）全量纳入计算与勾选，实现分支级双向操作闭环。

### 3. 底部确认按钮差量感知文案与状态机

选择器实时比对打开时的初始已选集合（`preselected`）与用户当前的实时勾选集合（`checked`）：
$$\text{新增集合 } A = \text{checked} \setminus \text{preselected}$$
$$\text{移除集合 } R = \text{preselected} \setminus \text{checked}$$

底部确认按钮根据两者的差量动态切换文案与可用状态：
1. **纯新增**（$|A| > 0, |R| = 0$）：展示「添加 {n} 个对话 / Add {n} chat(s)」；
2. **纯移除**（$|A| = 0, |R| > 0$）：展示「移除 {n} 个对话 / Remove {n} chat(s)」；
3. **增删混合**（$|A| > 0, |R| > 0$）：展示「更新（+{a} · −{r}）/ Update (+{a} · −{r})」；
4. **无任何改动**（$|A| = 0, |R| = 0$）：展示「确定 / Confirm」，并将按钮置灰禁用（`disabled`）。

### 4. 调用方整体替换语义契约（`ScheduledView.tsx` & `CronSheet.tsx`）

- **整体替换（Replace All）**：选择器确认回调 `onConfirm(newSelectedIds)` 返回用户最终确认勾选的**全量 ID 集合**。外层编辑表单（桌面端 `ScheduledView.tsx` 与移动端 `CronSheet.tsx`）将其直接作为目标全集整体替换：
  ```ts
  // 改造前：单向并集合并（不可剔除）
  setTargetSessionIds(prev => new Set([...prev, ...addedIds]));

  // 改造后：全量整体替换（双向增删）
  setTargetSessionIds(newTargetIds);
  ```
- **空目标校验兜底保持**：若用户在选择器内取消了全部会话勾选并确认，目标集被清空，外层表单提交时既有的 `cronNeedTargets` 必填校验自然拦截，安全边界完备；
- **保留独立行内快捷移除**：编辑表单既有目标列表中每个条目右侧的 `✕` 独立移除按钮完整保留，满足小范围微调需求。

### 5. 入口按钮正名「选择对话」与图标升级

- **文案正名**：外层编辑表单目标列表下方的入口按钮文案由「添加对话 / Add chats」统一正名为「选择对话 / Select chats」，与选择器弹窗标题（`cronPickerTitle`）达成心智统一；
- **图标升级**：将原先表达单向追加的 `<Plus size={12} />`（加号）图标升级为表达多选管理的 `<ListChecks size={12} />`（桌面 12px / 移动端 13px），准确传递多选管理能力。

### 6. 双端国际化字典扩展

补齐中英文词条：
- 桌面端（`src/renderer/src/i18n/domains/scheduled.ts`）：
  - `cronAddChat`: "选择对话" / "Select chats"
  - `cronPickerConfirmRemove`: "移除 {n} 个对话" / "Remove {n} chat(s)"
  - `cronPickerConfirmMixed`: "更新（+{a} · −{r}）" / "Update (+{a} · −{r})"
  - `cronPickerConfirmDone`: "确定" / "Confirm"
- 移动端（`mobile/src/i18n/zh.ts` / `en.ts` / `types.ts`）：
  - 同构补齐对应多语言键值与类型定义。

---

## 涉及改动文件清单

- `src/renderer/src/components/cron/SessionPickerModal.tsx`（桌面端会话选择器解禁已绑定行、重构三态全选与分支全选、接入差量感知确认按钮）
- `mobile/src/components/cron/SessionPickerSheet.tsx`（移动端会话选择器解禁已绑定行、重构组头三态全选、接入差量感知确认按钮）
- `src/renderer/src/components/ScheduledView.tsx`（桌面端调用方接入整体替换语义、入口按钮更新为 ListChecks 与「选择对话」）
- `mobile/src/components/CronSheet.tsx`（移动端调用方接入整体替换语义、入口按钮更新为 ListChecks 与「选择对话」）
- `src/renderer/src/i18n/domains/scheduled.ts`（桌面端补充中英文差量确认文案并更新入口文案）
- `mobile/src/i18n/zh.ts` / `mobile/src/i18n/en.ts` / `mobile/src/i18n/types.ts`（移动端补充中英文差量确认文案及类型定义）
- `src/renderer/src/components/cron/SessionPickerModal.test.tsx`（扩充桌面端双向管理、取消勾选与全量替换测试用例）
- `mobile/src/components/cron/SessionPickerSheet.test.tsx`（更新移动端双向管理、组头全量三态全选与移除测试用例）
- `AGENTS.md`（强化固化契约 31 双向管理与整体替换语义）

---

## 研发与设计契约强化（`AGENTS.md` 契约 31）

在根目录 `AGENTS.md` 契约 31【会话选择器树形层级导轨与祖先穿透契约】中明确固化：
> **选择器为双向管理**：已绑定会话照常打勾且可取消勾选（不置灰锁定），确认回调返回勾选全集由父级整体替换目标集（非并集合并），编辑表单目标列表行内 X 移除通道保留。

---

## 自动化测试与全量回归保障

1. **桌面端单元测试**：
   - 运行 `npx vitest run src/renderer/src/components/cron/SessionPickerModal.test.tsx`：7/7 PASS 全绿（包含已绑定会话解禁、取消勾选、差量统计与整体替换断言）。
2. **移动端单元测试**：
   - 运行 `cd mobile && npx vitest run src/components/cron/ src/components/CronSheet`：7 个测试套件 18 项单测全部通过（包含组头全选三态覆盖已绑定行、取消勾选、移除按钮文案呈现、语音与多目标断言）。
3. **TypeScript 双配置编译守卫**：
   - 桌面端：`npm run typecheck`（node + web 双配置 + 517 个 hooks-guard 文件 + 908 个 check-reuse 符号检查）全部零错误零警告通过；
   - 移动端：`cd mobile && npx tsc --noEmit -p tsconfig.json` 零错误通过。
