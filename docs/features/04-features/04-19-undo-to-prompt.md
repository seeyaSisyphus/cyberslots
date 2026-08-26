# 4.19 提问级回退（Undo to prompt，Claude Code「Undo changes up to this point」同款）
- **入口**：用户提问气泡 hover 时左侧浮现「↺ 回退到此处」小按钮（气泡左侧悬浮，与复制提问按钮纵向堆叠、居下）；以下情形不显示：会话忙碌（running/awaiting/sending）、steer 插入消息、Sent as goal 提交、赛马角色会话（赛马流程状态机不允许历史被截断）
- **确认弹窗 UndoConfirmDialog**（点击按钮 → 先 `sessionUndoPreview` 拉预览再弹窗）：
  - 有文件变更：说明文案 + 文件行列表（A/M/D 色标 + 文件名 + 绿 `+N` 红 `-M`；被多会话跟踪的文件带黄色「N 会话」徽标警示回退会影响彼此）
  - 无文件变更：提示「确认后移除该提问及后续回复，并把提问放回输入框」
  - 无快照（旧会话历史 / cron 注入的提问）：降级提示「仅移除消息 + 回填」
  - 加载中 BrandSpinner；确认前 Esc/遮罩/× 可关闭；确认失败错误就地显示
  - **确认后非阻塞执行（2026-08-16 执行锁；2026-08-18 收口为非阻塞）**：确认前仍是模态确认弹窗；确认后回退是「还原文件 → 截断消息 → 重置引擎」的连续事务、不可取消，但**不再盖住整个程序**——弹窗立即切换为右下角进度角标，可关闭角标（关闭不等于取消事务），用户可切换到其他对话；目标会话由 `chatStore.undoing` + 主进程 `undoingSessions` 锁定（不可再次回退/直发，输入自动排队，回退完成后补发）。成功自动关闭，失败留在角标内展示错误；若用户已切走，错误以会话内系统消息显性化
- **快照机制（逐提问还原点，ChangeTracker `marks`）**：每次 prompt 发送前（AI 未动手，race-free）用 ShadowGit `add -A + write-tree` 拍一张 tree hash，按**用户消息 id** 记入台账（`userData/changes/<id>.json` 的 `marks[]`，100 条滚动淘汰，轻量非全文、**跨重启可用**）；快照与引擎启动并行，不拖慢首条消息投递；与 §4.7 的会话级基线（审查变更）相互独立；pure-chat（无 cwd）不拍快照恒走降级路径。IPC：`SessionPromptRequest.userMessageId` + `sessionUndoPreview` / `sessionUndo` 两通道。2026-08-17 起台账的「无事件归因」受资格门约束（见 §4.7）：纯只读会话不会把窗口内并发改动记入 `touched`，因此 `undoPreview` 的待回退清单也不会再冒出这类误挂文件
- **确认后执行链（SessionManager.undoToMessage，运行中拒绝）**：
  1. 文件还原：回退集 = `diffStat(mark.hash)` ∩（touched ∪ accepted）——只还原本会话动过的文件（**已接受文件同样纳入**），用户手改 / 构建副作用 / 其他会话写入不被动；未归属差异数经 `preview.unattributed` 提示；对目标文件 `git checkout <mark.hash>`（不在快照 = 删除）；该时点及之后的 marks / turns 一并作废
  2. 消息截断：先把完整消息列表**全量备份**到 `userData/messages/<id>.undo-bak.json`（数据安全底线，保留最近一次），再截断到该提问之前落盘；renderer 侧同步截断 + `persistNow` 立即落盘（掐掉 400ms 防抖窗口内旧列表回写风险）
  3. 引擎上下文重置：引擎侧历史无法截断（codex/kimi/omp 无 rollback API，opencode 原生 revert 需 app↔引擎消息 id 映射、现不存在）→ 统一关闭引擎进程、清 `engineSessionId`、截断后历史经 `serializeHistory` 写 `contextSeed`，下次发送自动新建引擎会话续接，**三引擎行为一致**
   4. 被移除的提问文本经 store `composerDrafts`（nonce 驱动、消费即清）回填输入框并聚焦，用户自行修改后重新发送；**文件/选区魔法贴原位还原（2026-08-16 设计遗漏收口）**——回填不再先 strip 标记再往末尾插胶囊，而是用 `splitChipMarkers` 解析 msg.text 为 segment 序列、`ChipInput.setSegments` 按原位置重建，确保「胶囊在正文前」的提问回退后仍胶囊在前（详见 §4.4）
   5. **图片附件缩略图恢复（2026-08-12，DesignQAM 收口）**：回填仅带回磁盘路径、无 File 对象 → `restorePaths` 同步建 `{path,name,isImage}` 附件（缩略图瞬时以图标占位），随后对每个图片路径异步调 `window.cyberslots.attachmentDataUrl(path)`（主进程 `inlineImageDataUrl` 读盘转 data URL）回填 `preview`——缩略图从占位图标恢复为真实图片，可正常灯箱放大；此前只恢复了路径、`ImageThumb` 因无 `preview` 退化为空白图标，与「把提问放回输入框」的忠实还原语义相悖（漏了图片预览加载链路）
- **回退事务零网络 + mark 竞态收口（2026-08-18，功能设计补齐/可靠性）**：用户反馈「定时任务提示与队列对话里回退一个提问，卡了十几分钟」。回退事务在 `close()` 后仍会同步 `transcribeHistoryImagesFor` —— 命中视觉 MCP 目标时逐张转写截断前历史里的图片，端点慢/挂起会把 undo 拖到数分钟以上；同场竞态还会让「发送被取消后立即回退」的提问在后台补记一个指向已删消息的孤儿 mark。现收口：**① undo 事务内不再做任何网络转写** —— `contextSeed` 立即用 `serializeHistory(truncated)` 生成（历史图片按路径文本降级），描述留给下一条 prompt 的 `buildHistoryImageNote`（已有发送截止线 + 进度 + 「跳过历史转写」）；**② mark 快照 best-effort** —— `markPrompt` 接受 abort / `isMessageAlive` 守卫，`SessionManager.markPromptBestEffort` 加 8s 独立超时，超时/停止/提问已被 undo 移除时丢弃迟到 mark；`undoToMessage` 先登记被移除提问 id 并清已有 mark。改动 = `src/main/engine/changeTracker.ts`（`markPrompt` 守卫）+ `SessionManager.ts`（`MARK_PROMPT_TIMEOUT_MS` / `retiredPromptMarks` / undo 种子零网络）+ `changeTracker.test.ts`（mark 正常写入 / 取消或已移除不写孤儿 mark 2 例）。验证：`changeTracker.test.ts` 6/6、`visionBridge.test.ts` 28/28 通过。
- 实现：主进程 `changeTracker.ts`（markPrompt/undoPreview/undoRevert）+ `SessionManager.ts`（undoToMessage）；渲染层 `UndoConfirmDialog.tsx` + MessageItem `UserBubble` + chatStore `undoToMessage/composerDrafts` + Composer 回填 effect；i18n `undo*` 词条（zh+en）
- **行尾内容口径（2026-08-25，详见 [04-51-shadow-git-diffstat-eol-content.md](04-51-shadow-git-diffstat-eol-content.md)）**：`diffStat()` 加 `--ignore-cr-at-eol` flag + M+0/0 滤除，本弹窗的待回退文件 `+/- N` 不再把 `git stash -u/pop` 这类纯行尾往返报成整文件翻红；同样适用于 §4.7 变更面板与 ChangeTracker 归因

> [← 返回总览](../index.md)
