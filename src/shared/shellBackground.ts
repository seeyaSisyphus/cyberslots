/**
 * shellBackground — 后台命令卡的回执清洗与状态归约（双端共用唯一真源，纯函数零平台依赖）。
 *
 * 解决的问题：
 *  1. 引擎在 run_command / Bash 转入后台时，常把协议回执模板（`Created At:` /
 *     `Tool is running as a background task with task id: <uuid>/task-N` /
 *     `Task Description: <完整多行命令重复>` / `Command running in background with ID: ...`）
 *     直接放进工具输出字段 `text`/`detail`，导致展开区把命令行复读三遍、占用大半屏；
 *  2. 双端 `ShellCard` 通过本模块统一提取结构化信息（短任务号 `shortTaskId`、
 *     日志路径 `logPath`、回落命令原文 `descriptionCommand`），剥除样板回执噪音，
 *     并在运行/派发阶段统一切换为双行任务卡布局。
 */

export interface ShellBackgroundReceiptInfo {
  /** 输入文本是否属于引擎后台派发回执样板（而非真实命令输出）。 */
  isReceipt: boolean;
  /** 提取到的完整后台任务 id（如 `<sessionUuid>/task-221` 或 `b1`）。 */
  taskId?: string;
  /** 供卡头展示的短任务标识（如 `task-221` / `b1`）。 */
  shortTaskId?: string;
  /** 从回执中提取的日志文件路径（已剥除 `file://` 前缀）。 */
  logPath?: string;
  /** 从 `Task Description:` 提取的命令原文（仅当消息缺少 `command` 时回落使用）。 */
  descriptionCommand?: string;
  /** 去除回执样板后剩余的真实输出；纯回执时为 `undefined`。 */
  outputText?: string;
}

export interface ShellBackgroundCardState {
  /** 是否处于可跟踪的后台运行中（`active && background === true && !fallbackSettled`）。 */
  isBgRunning: boolean;
  /** 是否带有无终态回执标记（`receipt === true`）。 */
  isDispatched: boolean;
  /** 是否按后台任务卡（双行卡头 + 状态摘要）呈现。 */
  isBgCard: boolean;
}

const ANTIGRAVITY_RECEIPT_HEAD_RE =
  /^(?:Created At:[^\r\n]*\r?\n)*Tool is running as a background task with task id:[ \t]*([^\s"'`]+)[ \t]*(?:\r?\n|$)([\s\S]*)$/i;
const ANTIGRAVITY_LOG_LINE_RE = /^Task logs are available at:[ \t]*(\S[^\r\n]*?)[ \t]*$/i;
const ANTIGRAVITY_DESC_PREFIX_RE = /^Task Description:[ \t]*/i;
const CLAUDE_BG_RECEIPT_RE =
  /^Command running in background(?:\s+with ID:[ \t]*([^\s.]+))?(?:\.\s*Output is being written to:[ \t]*([^\r\n]+?))?\.?\s*$/i;
const CLAUDE_NORMALIZED_RECEIPT_RE =
  /^(?:已在后台运行，完成后自动汇报…|Running in background — will report back on completion…)$/;

function stripFileScheme(raw: string): string {
  const trimmed = raw.trim();
  const winDrive = /^file:\/\/\/([A-Za-z]:\/[\s\S]*)$/i.exec(trimmed);
  if (winDrive) return winDrive[1]!;
  return trimmed.replace(/^file:\/\//i, '');
}

function toShortTaskId(taskId: string | undefined): string | undefined {
  if (!taskId) return undefined;
  const slash = taskId.lastIndexOf('/');
  const short = (slash >= 0 ? taskId.slice(slash + 1) : taskId).trim();
  return short || taskId;
}

function splitLeadingLogLine(lines: string[]): { logPath?: string; rest: string[] } {
  if (lines.length === 0) return { rest: lines };
  const head = ANTIGRAVITY_LOG_LINE_RE.exec(lines[0]!.trim());
  if (!head) return { rest: lines };
  return { logPath: stripFileScheme(head[1]!), rest: lines.slice(1) };
}

function splitTrailingLogLine(lines: string[]): { logPath?: string; rest: string[] } {
  if (lines.length === 0) return { rest: lines };
  const last = lines[lines.length - 1]!.trim();
  const tail = ANTIGRAVITY_LOG_LINE_RE.exec(last);
  if (!tail) return { rest: lines };
  return { logPath: stripFileScheme(tail[1]!), rest: lines.slice(0, -1) };
}

/**
 * 解析命令卡输出是否为引擎后台派发回执，并提取结构化元信息。
 * 正常命令输出（包括输出中恰好包含相关关键词的 grep 结果）原样透传，`isReceipt` 为 `false`。
 */
export function parseShellBackgroundReceipt(text: string | undefined): ShellBackgroundReceiptInfo {
  if (!text) return { isReceipt: false };
  const trimmed = text.trim();
  if (!trimmed) return { isReceipt: false };

  const agy = ANTIGRAVITY_RECEIPT_HEAD_RE.exec(trimmed);
  if (agy) {
    const taskId = agy[1]!.trim();
    const shortTaskId = toShortTaskId(taskId);
    let lines = (agy[2] ?? '').split(/\r?\n/);
    // 兼容末尾空行，保证日志行位于首行或末行都能准确剥离。
    while (lines.length > 0 && lines[lines.length - 1]!.trim() === '') lines.pop();
    while (lines.length > 0 && lines[0]!.trim() === '') lines.shift();

    const leadLog = splitLeadingLogLine(lines);
    lines = leadLog.rest;
    const tailLog = splitTrailingLogLine(lines);
    lines = tailLog.rest;
    const logPath = leadLog.logPath ?? tailLog.logPath;

    let descriptionCommand: string | undefined;
    const body = lines.join('\n').trim();
    if (body && ANTIGRAVITY_DESC_PREFIX_RE.test(body)) {
      const desc = body.replace(ANTIGRAVITY_DESC_PREFIX_RE, '').trim();
      if (desc) descriptionCommand = desc;
    }

    return {
      isReceipt: true,
      taskId,
      ...(shortTaskId ? { shortTaskId } : {}),
      ...(logPath ? { logPath } : {}),
      ...(descriptionCommand ? { descriptionCommand } : {}),
    };
  }

  const claude = CLAUDE_BG_RECEIPT_RE.exec(trimmed);
  if (claude) {
    const taskId = claude[1]?.trim() || undefined;
    const shortTaskId = toShortTaskId(taskId);
    const rawLog = claude[2]?.trim().replace(/\.$/, '').trim();
    const logPath = rawLog ? stripFileScheme(rawLog) : undefined;
    return {
      isReceipt: true,
      ...(taskId ? { taskId } : {}),
      ...(shortTaskId ? { shortTaskId } : {}),
      ...(logPath ? { logPath } : {}),
    };
  }

  if (CLAUDE_NORMALIZED_RECEIPT_RE.test(trimmed)) {
    return { isReceipt: true };
  }

  return { isReceipt: false, outputText: text };
}

/** 归约命令卡的后台展示状态（双端共用，与 `taskExecBadge` 的结束清标口径一致）。 */
export function resolveShellBackgroundState(input: {
  active: boolean;
  background?: boolean;
  receipt?: boolean;
  fallbackSettled?: boolean;
}): ShellBackgroundCardState {
  const isBgRunning = input.active && input.fallbackSettled !== true && input.background === true;
  const isDispatched = input.receipt === true;
  return {
    isBgRunning,
    isDispatched,
    isBgCard: ((input.active || input.fallbackSettled === true) && input.background === true) || isDispatched,
  };
}
