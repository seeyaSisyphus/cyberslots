# 4.437 双端自动带入输入框统一改为追加，保留已有草稿

> 代码提交：`2ec864d15`（28 文件 / +572 −190）

## 判据

用户反馈：回退提问、Git 提交「带入对话标题」、Worktree 合流「带入对话标题」等所有「自动往输入框加内容」的入口，都会把输入框里已有的内容整段清掉。

判据：**自动带入的交互语义设计遗漏补齐（多入口各自 replace、未统一收口）**，不是新增协议能力。既有能力只负责「填一段内容」，却把「填」默认成了「替换」；修复统一为「现有内容在前、带入内容在后」的追加语义。

## 统一规则

- 新增 `@shared/text.appendDraftText(current, incoming, separator = '\n\n', options?: { dedupe?: boolean })`：空或纯空白 `incoming` 不改动草稿；当前草稿为空时直接采用带入内容；否则截掉当前草稿尾部空白后以分隔符追加（正文默认空行，单行提交标题用空格）。
- 桌面富文本（`useComposerMediaAndDrafts.restoreMessage`）不再 `setSegments` 整体替换：读 `getDraftSnapshot().segments` 后在末尾拼 `['\n\n', ...incoming]`，并按身份过滤已有胶囊（选区/批注/会话链接按 `id`，文件按 `path`），`missingSels` / `missingLinks` / `restorePaths` 同步查重；原有文件、选区、批注、会话链接胶囊与附件均保留。
- 附件/图片/文档/选区/会话链接的追加统一走 `appendUniqueDraftItems(current, incoming, identity)` 去重，现有项在前。
- 「带入对话标题」的 `appendDraftText(..., { dedupe: true })` 保证连点幂等，不会得到 `标题 标题`。
- 覆盖入口：桌面回退提问、队列编辑、Goal 编辑、Sidechat 回退；手机端回退及超时止损、队列编辑与补发失败恢复、Goal 编辑、Sidechat 发送失败恢复、计划批注失败恢复（含 `setFootInput`）；Git 提交与 Worktree 合流的「带入对话标题」。

## 关键文件

- 共享层：`src/shared/text.ts`（`appendDraftText`）、`src/shared/text.test.ts`
- 桌面：`src/renderer/src/components/composer/useComposerMediaAndDrafts.ts`、`src/renderer/src/components/SideChatPanel.tsx`、`src/renderer/src/components/Composer.tsx`、`src/renderer/src/components/git/GitCommitDialog.tsx`
- 手机：`mobile/src/pages/session/useSessionActions.ts`、`mobile/src/pages/session/sessionQueueActions.ts`、`mobile/src/pages/session/useSessionSendAndQueue.ts`、`mobile/src/hooks/useDocumentDrafts.ts`、`mobile/src/services/attachments.ts`、`mobile/src/components/SideChatOverlay.tsx`、`mobile/src/components/WorktreeMergeSheet.tsx`、`mobile/src/components/MessageBubble.tsx`、`mobile/src/components/ApprovalCard.tsx`、`mobile/src/components/usePlanAnnotation.ts`
- 回归锚点：`src/renderer/src/components/composer/useComposerMediaAndDrafts.test.tsx`、`src/renderer/src/components/git/GitCommitDialog.test.tsx`、`mobile/src/components/WorktreeMergeSheet.test.tsx`、`mobile/src/pages/SessionPage.undo.test.tsx`、`mobile/src/pages/SessionPage.queueAndUndoGuards.test.tsx`、`mobile/src/components/sessionLink/sessionLinkMobile.test.tsx`

## 验证（按契约 417 未跑全量）

定向 vitest 16 文件 **165 例**全绿；接缝包 59 文件 **580 例**通过（末尾 airspace 守卫被他会话 `RaceStatusPill.tsx` 阻断，与本改动无关）；桌面/移动端 tsc 通过；`npm run lint` 通过；`git diff --check` 通过；**待用户实测**：先在输入框写一段内容，再分别执行回退、队列编辑、Goal 编辑与「带入对话标题」，确认原内容在前、自动内容接在后且不重复。
