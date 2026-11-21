/**
 * xagentLogEvents — XAgent 诊断结构化事件单一真源（Main xlog 与 xagent-diagnostics 扫描器同源）。
 */

export const XAGENT_LOG_EVENTS = [
  'task.spawned',
  'task.rejected',
  'task.resumed',
  'task.retasked',
  'child.created',
  'child.resumed',
  'child.retained',
  'child.prompted',
  'child.settled',
  'child.projection_failed',
  'child.released',
  'approval.relayed',
  'approval.relay_inject_failed',
  'approval.resolved',
  'wait.started',
  'wait.settled',
  'wait.delivery_failed',
  'send.forwarded',
  'task.cancelled',
  'task.timed_out',
  'return.scheduled',
  'return.deferred',
  'return.dispatched',
  'return.dispatch_exhausted',
  'return.skipped',
  'peak.concurrency',
  'store.loaded',
  'store.corrupt',
] as const;

export type XAgentLogEvent = (typeof XAGENT_LOG_EVENTS)[number];

/** 隐私红线字段：严禁通过 xlog 写入任何正文、Prompt、工具参数、结果或聊天文本。 */
export const XAGENT_FORBIDDEN_LOG_KEYS = [
  'prompt',
  'result',
  'resultSummary',
  'text',
  'content',
  'body',
  'args',
  'attachments',
  'transcript',
  'messages',
  'diff',
  'payload',
] as const;
