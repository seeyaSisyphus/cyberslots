# 4.19 提问级回退（Undo to prompt，Claude Code「Undo changes up to this point」同款）
- **入口**：用户提问气泡 hover 时左侧浮现「↺ 回退到此处」小按钮（气泡左侧悬浮，与复制提问按钮纵向堆叠、居下）；以下情形不显示：会话忙碌（running/awaiting/sending）、steer 插入消息、Sent as goal 提交、赛马角色会话（赛马流程状态机不允许历史被截断）
- **确认弹窗 UndoConfirmDialog**（点击按钮 → 先 `sessionUndoPreview` 拉预览再弹窗）：
  - 有文件变更：说明文案 + 文件行列表（A/M/D 色标 + 文件名 + 绿 `+N` 红 `-M`；被多会话跟踪的文件带黄色「N 会话」徽标警示回退会影响彼此）
  - 无文件变更：提示「确认后移除该提问及后续回复，并把提问放回输入框」
  - 无快照（旧会话历史 / cron 注入的提问）：降级提示「仅移除消息 + 回填」
  - 加载中 BrandSpinner；确认前 Esc/遮罩/× 可关闭；确认失败错误就地显示
  - **执行锁（2026-08-16，交互收口）**：确认后回退是「还原文件 → 截断消息 → 重置引擎」的连续事务，耗时可能较长；此前 busy 期间仍可取消/Esc/遮罩/×，弹窗消失但主进程继续执行，造成“已取消”的误判。现确认即进入**不可取消执行态**：按钮变「回退中…」+ 提示「正在回退文件与消息，此过程不可取消，完成后会自动关闭」；取消、×、遮罩、Esc 全部禁用/忽略；**成功自动关闭，失败留在弹窗内显示错误并解锁**可手动关闭
- **快照机制（逐提问还原点，ChangeTracker `marks`）**：每次 prompt 发送前（AI 未动手，race-free）用 ShadowGit `add -A + write-tree` 拍一张 tree hash，按**用户消息 id** 记入台账（`userData/changes/<id>.json` 的 `marks[]`，100 条滚动淘汰，轻量非全文、**跨重启可用**）；快照与引擎启动并行，不拖慢首条消息投递；与 §4.7 的会话级基线（审查变更）相互独立；pure-chat（无 cwd）不拍快照恒走降级路径。IPC：`SessionPromptRequest.userMessageId` + `sessionUndoPreview` / `sessionUndo` 两通道。2026-08-17 起台账的「无事件归因」受资格门约束（见 §4.7）：纯只读会话不会把窗口内并发改动记入 `touched`，因此 `undoPreview` 的待回退清单也不会再冒出这类误挂文件
- **确认后执行链（SessionManager.undoToMessage，运行中拒绝）**：
  1. 文件还原：回退集 = `diffStat(mark.hash)` ∩（touched ∪ accepted）——只还原本会话动过的文件（**已接受文件同样纳入**），用户手改 / 构建副作用 / 其他会话写入不被动；未归属差异数经 `preview.unattributed` 提示；对目标文件 `git checkout <mark.hash>`（不在快照 = 删除）；该时点及之后的 marks / turns 一并作废
  2. 消息截断：先把完整消息列表**全量备份**到 `userData/messages/<id>.undo-bak.json`（数据安全底线，保留最近一次），再截断到该提问之前落盘；renderer 侧同步截断 + `persistNow` 立即落盘（掐掉 400ms 防抖窗口内旧列表回写风险）
  3. 引擎上下文重置：引擎侧历史无法截断（codex/kimi/omp 无 rollback API，opencode 原生 revert 需 app↔引擎消息 id 映射、现不存在）→ 统一关闭引擎进程、清 `engineSessionId`、截断后历史经 `serializeHistory` 写 `contextSeed`，下次发送自动新建引擎会话续接，**三引擎行为一致**
   4. 被移除的提问文本经 store `composerDrafts`（nonce 驱动、消费即清）回填输入框并聚焦，用户自行修改后重新发送；**文件/选区魔法贴原位还原（2026-08-16 设计遗漏收口）**——回填不再先 strip 标记再往末尾插胶囊，而是用 `splitChipMarkers` 解析 msg.text 为 segment 序列、`ChipInput.setSegments` 按原位置重建，确保「胶囊在正文前」的提问回退后仍胶囊在前（详见 §4.4）
   5. **图片附件缩略图恢复（2026-08-12，DesignQAM 收口）**：回填仅带回磁盘路径、无 File 对象 → `restorePaths` 同步建 `{path,name,isImage}` 附件（缩略图瞬时以图标占位），随后对每个图片路径异步调 `window.cyberslots.attachmentDataUrl(path)`（主进程 `inlineImageDataUrl` 读盘转 data URL）回填 `preview`——缩略图从占位图标恢复为真实图片，可正常灯箱放大；此前只恢复了路径、`ImageThumb` 因无 `preview` 退化为空白图标，与「把提问放回输入框」的忠实还原语义相悖（漏了图片预览加载链路）
- 实现：主进程 `changeTracker.ts`（markPrompt/undoPreview/undoRevert）+ `SessionManager.ts`（undoToMessage）；渲染层 `UndoConfirmDialog.tsx` + MessageItem `UserBubble` + chatStore `undoToMessage/composerDrafts` + Composer 回填 effect；i18n `undo*` 词条（zh+en）

> [← 返回总览](../index.md)
