# 4.229 桌面端输入框草稿胶囊与正文穿插顺序保真与批量选区事务化对账（2026-09-17 引入，2026-09-18 完善闭环对账）

## 1. 背景与用户反馈

用户在桌面端会话输入框（Composer / ChipInput）中进行长文提问编写时，常在文本不同段落间穿插引用多个工作区文件夹、文件或代码选区/页面批注胶囊（如「`先看这里 [src 目录胶囊] 再看文档 [docs 目录胶囊] 最后比对 [src 目录胶囊]`」）。用户反馈两项关键体验断层：
1. **切会话往返草稿穿插顺序错乱**：在会话 A 中编辑了穿插胶囊的正文后，切换到会话 B 查看历史，再切回会话 A 时，输入框中所有的胶囊被一股脑堆砌在最前面或最后面，胶囊与正文的穿插拓扑顺序被完全打乱，甚至正文之间的空格发生增减漂移；
2. **多选区批量补插偶发丢失**：在通过外部动作或快照恢复连续追加多颗新选区到输入框时，偶发出现部分选区从 store 列表中凭空消失的情况。

经排查，该问题属于**输入框未发送草稿存储模型过于简陋以及批量节点挂载期间缺乏事务性对账锁引发的功能设计遗漏与状态机缺陷**：
1. 此前 `chatStore` 仅维护平铺的纯文本草稿 `drafts: Record<string, string>`（剥离胶囊后的文本）与无序附件列表 `draftAttachments: Record<string, DraftAttachment[]>`。输入框组件（`Composer.tsx`）在卸载挂载时只能将所有非图片附件重新通过 `insertFileChip` 单独追加入 DOM，根本无法记录胶囊处于哪几个文字之间；
2. 在新选区到达时，`useEffect` 循环遍历新增项调用 `insertSelectionChip`。由于每颗芯片插入都会触发 ChipInput 的 `emitChange`，输入框立即向父级派发 `syncSelChips`。此时 DOM 处于「正在插入第 1 颗、尚未插入第 2 颗」的瞬态，`syncSelChips` 按当前不完整的 DOM 存活名单对账，直接将 store 中尚未挂载到 DOM 的后续新选区判定为已删除并执行了剪枝（pruning）。

---

## 2. 核心改进

### 2.1 有序草稿快照数据模型（`ChipDraftSnapshot`）
* **拓扑片段序列化**：在 `chipMarkers.ts` 定义 `ChipDraftSnapshot`：
  ```ts
  export interface ChipDraftSnapshot {
    text: string;
    segments: ChipSegment[];
  }
  ```
  `segments` 精确记录正文文本段与各类胶囊（`file` 含 `dir` 标记、`sel`、`ann`）在输入框中的有序排列；
* **原始空格与排版保真**：`ChipInput.tsx` 的序列化函数 `serialize` 增强三参数模式 `serialize(root, includeChipText, segments)`，在遍历 DOM 文本节点与胶囊元素时原样提取 `textContent` 填充 `segments`，彻底保留胶囊前后的连续空格与换行；
* **双向恢复能力**：`ChipInputHandle` 导出 `getDraftSnapshot()` 与 `setSegments(segments, preserveWhitespace)`，使得输入框能够从有序快照 1:1 完整重建 DOM 树结构。

### 2.2 纯内存会话草稿解耦（`chatStore.draftSegments`）
* **会话级字典持有**：在 `chatStore.ts` 状态机增加 `draftSegments: Record<string, ChipDraftSnapshot | undefined>`，生命周期与 `drafts` 严格同调；
* **会话流转与销毁全闭环**：在会话分叉（`fork`）、会话克隆以及会话删除（`deleteSession`）时，`draftSegments` 均同步对齐迁移或清理，重启自然释放，不污染磁盘持久化元数据。

### 2.3 Composer 卸载快照暂存与唯一定点恢复
* **输入期同步缓存**：由于 React 卸载（unmount）执行 cleanup 时 DOM 节点已被浏览器从 layout 树 detach，无法在 unmount effect 中通过 DOM 实时读取结构。通过 `onDraftSnapshot` 回调在用户打字与插入胶囊时同步更新 `draftSnapshotRef`，卸载时直接写入 `draftSegments[sessionId]`；
* **唯一定点恢复入口**：统一 `Composer.tsx` 挂载期的草稿恢复逻辑，优先查验 `draftSegments[sessionId]`。若快照文本与 `drafts[sessionId]` 匹配，直接调用 `setSegments(parts, true)` 恢复原汁原味的穿插顺序；若快照不存在或失效，优雅降级走旧版 `draftAttachments` 兼容路径。

### 2.4 选区批量插入事务化防误剪枝与最终对账收口
* **事务锁挂载（`restoringDraft`）**：在草稿恢复以及新选区到达批量执行循环插入时，显式置位 `restoringDraft.current = true`；
* **屏蔽中间瞬态对账**：`syncSelChips` 在 `restoringDraft.current === true` 时直接返回，阻断中间每颗芯片插入触发的 DOM 名单误删；
* **批处理收尾单次闭环对账**：在 `try ... finally` 块退出时复位事务锁，并按最终稳定的 DOM 存活名单执行一次全量比对，从 store 移除真正已被用户在输入框中删除或被新胶囊替换的旧选区，彻底消除剪枝竞态并杜绝替换后的旧选区残留。

---

## 3. 涉及文件清单

* `src/renderer/src/chipMarkers.ts`：`ChipSegment` 联合类型扩展 `dir?: boolean`，新增 `ChipDraftSnapshot` 接口导出。
* `src/renderer/src/components/ChipInput.tsx`：支持 `serialize` 提取 segments、导出 `getDraftSnapshot` 与 `onDraftSnapshot` 回调、`setSegments` 增强 `preserveWhitespace` 空白保留。
* `src/renderer/src/store/chatStore.ts`：新增 `draftSegments` 状态字段及其分叉克隆与会话删除联动。
* `src/renderer/src/components/Composer.tsx`：草稿快照同步缓存、定点有序恢复、选区批量插入事务锁与最终对账收敛。
* `src/renderer/src/components/Composer.draftChips.test.tsx`：新增端到端单元测试，断言切会话往返后胶囊与正文的穿插顺序毫厘不差、多选区批量补插不被逐颗剪枝。
* `AGENTS.md`：沉淀契约 170「桌面端输入框有序草稿快照与批量胶囊补插事务化对账契约（强制）」。

---

## 4. 验证与质量保证

1. **自动化单元测试**：
   * `src/renderer/src/components/Composer.draftChips.test.tsx` 3 项测试 100% 绿灯（3/3 PASS），精确覆盖「多目录胶囊与正文多段穿插切会话往返保真」、「快照恢复叠加双选区批量补插事务对账」与「选区胶囊被新胶囊替换的最终闭环对账」；
2. **静态架构与类型守卫**：
   * `npm run typecheck`（Node + Web 双配置）零错误通过。

---

> [← 返回总览](../index.md)
