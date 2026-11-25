import { antigravityArg } from './antigravityAcp';
import { str } from './antigravityProtocol';

const BACKGROUND_START_RE = /^(?:Created At:[^\r\n]*\r?\n)*Tool is running as a background task with task id:[ \t]*([^\s"'`]+\/task-[A-Za-z0-9_-]+)[ \t]*(?=\r?\n|$)/i;
const TASK_SENDER_RE = /\bsender=([^\s]+\/task-\d+)\b/i;
const TASK_RESULT_RE = /Task id "([^"]+)" (finished|failed|was cancel(?:ed|led)) with result:/i;
const RESULT_PREFIX_RE = /^Task id "[^"]+" (?:finished|failed|was cancel(?:ed|led)) with result:\r?\n?/i;
const TRAILING_TAG_RE = /\s*<\/SYSTEM_MESSAGE>\s*$/i;
const EXIT_CODE_RE = /Command exited with code (\d+)/i;
const MANAGE_TASK_CANCEL_RE = /\bTask\s+"([^"\s]+\/task-[A-Za-z0-9_-]+)"\s+cancel(?:ed|led)\./i;
const MANAGE_TASK_ERROR_RE = /\b(?:error|failed|not found|invalid)\b/i;
const MANAGE_TASK_ID_RE = /^[^\s"'`]+\/task-[A-Za-z0-9_-]+$/;

export type AntigravityTaskOutcome = 'completed' | 'failed' | 'canceled';

export interface AntigravityTaskCompletion {
  taskId: string;
  text: string;
  output: string;
  exitCode?: number;
  canceled?: boolean;
  failed?: boolean;
}

/** 只从已完成 manage_task(kill) 的真实工具帧提取取消目标，失败回执与非 kill 动作一律放行。 */
export function extractAntigravityManageTaskKill(input: {
  toolName?: string;
  title?: string;
  rawInput?: Record<string, unknown>;
  status?: string;
  outputText?: string;
}): string | undefined {
  if (input.status !== 'completed') return undefined;
  const isManageTask = [input.toolName, input.title, str(input.rawInput?.name)].some((value) => {
    const normalized = value?.trim().toLowerCase();
    return normalized === 'manage_task' || normalized === 'run manage_task';
  });
  if (!isManageTask) return undefined;

  const output = input.outputText ?? '';
  const cancelMatch = MANAGE_TASK_CANCEL_RE.exec(output);
  const action = antigravityArg(input.rawInput, 'Action', 'action')?.trim().toLowerCase();
  if (action) {
    if (action !== 'kill') return undefined;
  } else if (!cancelMatch) {
    return undefined;
  }
  if (output && !cancelMatch && MANAGE_TASK_ERROR_RE.test(output)) return undefined;

  const taskId = antigravityArg(input.rawInput, 'TaskId', 'taskId', 'task_id')?.trim() || cancelMatch?.[1];
  if (!taskId || !MANAGE_TASK_ID_RE.test(taskId)) return undefined;
  return taskId;
}

/** agy run_command 的后台回执只在正文里给出 task id，不能从 WaitMsBeforeAsync 猜测。 */
export function antigravityBackgroundTaskId(text: string): string | undefined {
  return BACKGROUND_START_RE.exec(text)?.[1];
}

/** `manage_task` / 后台命令终态通知（完成、失败或被取消）：只认 SYSTEM_MESSAGE 里的 task-* 发送者与
 * `finished with result` / `failed with result` / `was canceled with result`，普通用户正文和子代理 send_message 不会命中。 */
export function parseAntigravityTaskCompletion(text: string): AntigravityTaskCompletion | undefined {
  if (!text.includes('<SYSTEM_MESSAGE>') || !text.includes('[Message]')) return undefined;
  const sender = TASK_SENDER_RE.exec(text)?.[1];
  const match = TASK_RESULT_RE.exec(text);
  const taskId = match?.[1];
  if (!sender || !taskId || sender !== taskId) return undefined;
  const verb = (match?.[2] ?? '').toLowerCase();
  const canceled = verb.startsWith('was ');
  const failed = verb === 'failed';
  const content = (/\bcontent=([\s\S]*)$/.exec(text)?.[1] ?? '')
    .replace(TRAILING_TAG_RE, '')
    .trim();
  const output = content.replace(RESULT_PREFIX_RE, '').trim();
  const rawCode = EXIT_CODE_RE.exec(content)?.[1];
  return {
    taskId,
    text: content,
    output,
    ...(canceled ? { canceled: true } : {}),
    ...(failed ? { failed: true } : {}),
    ...(rawCode === undefined ? {} : { exitCode: Number.parseInt(rawCode, 10) }),
  };
}


export interface AntigravityTaskWaitInput {
  taskId: string;
  text: string;
}

const TASK_WAIT_RE = /\bTask id "([^"]+)"[^\n]*(?:waiting for (?:user )?input|requires (?:user )?input|needs (?:user )?input|等待(?:用户)?输入)/i;

/** 后台任务等待输入：只接受同一 task-* 发送者的明确通知，不从命令文本猜测。 */
export function parseAntigravityTaskWaitInput(text: string): AntigravityTaskWaitInput | undefined {
  if (!text.includes('<SYSTEM_MESSAGE>') || !text.includes('[Message]')) return undefined;
  const sender = TASK_SENDER_RE.exec(text)?.[1];
  const taskId = TASK_WAIT_RE.exec(text)?.[1];
  if (!sender || !taskId || sender !== taskId) return undefined;
  const content = (/\bcontent=([\s\S]*)$/.exec(text)?.[1] ?? '')
    .replace(TRAILING_TAG_RE, '')
    .trim();
  return { taskId, text: content };
}

export function taskCompletionOutcome(task: AntigravityTaskCompletion): AntigravityTaskOutcome {
  if (task.canceled) return 'canceled';
  if (task.failed) return 'failed';
  return task.exitCode === 0 || task.exitCode === undefined ? 'completed' : 'failed';
}

export function shouldExpectBackgroundContinuation(
  turnActive: boolean,
  adoptOverAcp: boolean,
  task: AntigravityTaskCompletion,
): boolean {
  // 当前回合仍在跑且非 ACP 主动唤醒（转录在活跃回合内消费），或任务被取消（manage_task kill 后
  // 不会自起接续回合），均不得 bump pending（否则会滞留 30s TTL 阻塞等待队列）。
  return !turnActive && (adoptOverAcp || !task.canceled);
}

export function recordBoundedTaskId(set: Set<string>, taskId: string, max = 128): void {
  set.add(taskId);
  if (set.size > max) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
}

export function buildBackgroundCommandToolSettlement(input: {
  callId: string;
  title: string;
  command?: string;
  task: AntigravityTaskCompletion;
}): {
  status: AntigravityTaskOutcome;
  update: Record<string, unknown>;
  extraContent: { background: false; exitCode?: number };
} {
  const status = taskCompletionOutcome(input.task);
  return {
    status,
    update: {
      toolCallId: input.callId,
      kind: 'execute',
      title: input.title,
      status: input.task.canceled ? undefined : status,
      ...(input.command ? { rawInput: { CommandLine: input.command } } : {}),
      ...(input.task.output
        ? { content: [{ type: 'content', content: { type: 'text', text: input.task.output } }] }
        : {}),
    },
    extraContent: {
      background: false,
      ...(input.task.exitCode === undefined ? {} : { exitCode: input.task.exitCode }),
    },
  };
}

export interface OpenExecuteToolSummary<TStatus = string> {
  id: string;
  title: string;
  command?: string;
  status?: TStatus;
}

export function planTurnEndBackgroundTasks<TStatus>(input: {
  runningTaskIds: readonly string[];
  startedTaskIds: readonly string[];
  completions: readonly AntigravityTaskCompletion[];
  openTools: readonly OpenExecuteToolSummary<TStatus>[];
  hasTrackedTask: (taskId: string) => boolean;
  hasSettledTask: (taskId: string) => boolean;
}): {
  settleCompletions: AntigravityTaskCompletion[];
  settleOpenTools: Array<{ tool: OpenExecuteToolSummary<TStatus>; completion: AntigravityTaskCompletion }>;
  promoteOpenTools: Array<{ tool: OpenExecuteToolSummary<TStatus>; taskId?: string; ledgerKey: string }>;
} {
  const startedSet = new Set(input.startedTaskIds);
  const settleCompletions: AntigravityTaskCompletion[] = [];
  const inTurnCompletions = new Map<string, AntigravityTaskCompletion>();
  for (const completion of input.completions) {
    if (input.hasTrackedTask(completion.taskId) || !startedSet.has(completion.taskId)) {
      settleCompletions.push(completion);
    } else {
      inTurnCompletions.set(completion.taskId, completion);
    }
  }
  const notTrackedOrSettled = (taskId: string) =>
    !input.hasTrackedTask(taskId) && !input.hasSettledTask(taskId);
  const runningAvailable = input.runningTaskIds.filter(notTrackedOrSettled);
  const startedAvailable = input.startedTaskIds.filter(notTrackedOrSettled);
  // 若本回合既有转后台又在回合内完结/取消的命令，且 ACP 未闭卡导致 openTools 多于仍在跑的
  // runningTaskIds，在队列长度足以对齐时改用完整出场序逐一配对，直接收口已终结卡片。
  const availableTaskIds =
    input.openTools.length > runningAvailable.length &&
    inTurnCompletions.size > 0 &&
    startedAvailable.length >= input.openTools.length
      ? startedAvailable.slice(-input.openTools.length)
      : runningAvailable;

  const settleOpenTools: Array<{ tool: OpenExecuteToolSummary<TStatus>; completion: AntigravityTaskCompletion }> = [];
  const promoteOpenTools: Array<{ tool: OpenExecuteToolSummary<TStatus>; taskId?: string; ledgerKey: string }> = [];
  for (const tool of input.openTools) {
    const taskId = availableTaskIds.shift();
    const inTurnDone = taskId ? inTurnCompletions.get(taskId) : undefined;
    if (taskId && inTurnDone) {
      settleOpenTools.push({ tool, completion: inTurnDone });
      continue;
    }
    promoteOpenTools.push({
      tool,
      ...(taskId ? { taskId } : {}),
      ledgerKey: taskId ?? `call:${tool.id}`,
    });
  }
  return { settleCompletions, settleOpenTools, promoteOpenTools };
}
