const BACKGROUND_START_RE = /Tool is running as a background task with task id:\s*([^\s]+)/i;
const TASK_SENDER_RE = /\bsender=([^\s]+\/task-\d+)\b/i;
const TASK_ID_RE = /Task id "([^"]+)" finished with result:/i;
const RESULT_PREFIX_RE = /^Task id "[^"]+" finished with result:\r?\n?/i;
const TRAILING_TAG_RE = /\s*<\/SYSTEM_MESSAGE>\s*$/i;
const EXIT_CODE_RE = /Command exited with code (\d+)/i;

export interface AntigravityTaskCompletion {
  taskId: string;
  text: string;
  output: string;
  exitCode?: number;
}

/** agy run_command 的后台回执只在正文里给出 task id，不能从 WaitMsBeforeAsync 猜测。 */
export function antigravityBackgroundTaskId(text: string): string | undefined {
  return BACKGROUND_START_RE.exec(text)?.[1];
}

/** `manage_task` / 后台命令完成通知：只认 SYSTEM_MESSAGE 里的 task-* 发送者与
 * `finished with result`，普通用户正文和子代理 send_message 不会命中。 */
export function parseAntigravityTaskCompletion(text: string): AntigravityTaskCompletion | undefined {
  if (!text.includes('<SYSTEM_MESSAGE>') || !text.includes('[Message]')) return undefined;
  const sender = TASK_SENDER_RE.exec(text)?.[1];
  const taskId = TASK_ID_RE.exec(text)?.[1];
  if (!sender || !taskId || sender !== taskId) return undefined;
  const content = (/\bcontent=([\s\S]*)$/.exec(text)?.[1] ?? '')
    .replace(TRAILING_TAG_RE, '')
    .trim();
  const output = content.replace(RESULT_PREFIX_RE, '').trim();
  const rawCode = EXIT_CODE_RE.exec(content)?.[1];
  return {
    taskId,
    text: content,
    output,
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
