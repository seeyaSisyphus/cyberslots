/**
 * 代码选区引用的显示工具（渲染层入口）。
 *
 * 「添加到对话」卡片只是句柄（handle）：界面上是 `{EXT} 文件名#L起-止`，
 * 背后真正发给模型的是 **点击那一刻的选区快照 + 出处**（绝对路径/
 * 行号范围/语言）。用快照而不是发送时重读磁盘：AI 随时可能改动
 * 文件，重读会让卡片行号与实际内容错位；带绝对路径则让模型
 * 能用工具继续读该文件获取更多上下文。
 *
 * **实现全部下沉 `@shared/selectionChips`**（单实现契约 24）：判定/标签/上限/
 * 信封序列化与剥离都在共享层 —— 手机端、主进程（历史收敛与种子重建）与
 * 渲染层必须逐字节同源，否则剥离判据会静默失配（用户气泡里冒出机器信封）。
 * 本模块只做 re-export，保持既有引用（Composer / MessageItem / 等）不动。
 */

export {
  MAX_SELECTION_CHARS,
  isAnnotationSelection,
  isCodeSelection,
   isTerminalSelection,
  isRaceArtifactSelection,
   selectionLineCount,
  selectionRangeLabel,
  serializeSelections,
  serializeAnnotationSelection,
  stripSelectionEnvelope,
} from '@shared/selectionChips';
