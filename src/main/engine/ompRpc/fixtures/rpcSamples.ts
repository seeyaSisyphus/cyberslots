/**
 * ompRpc（Oh My Pi RPC）单测夹具 —— 真机帧的**脱敏小样本**。
 *
 * 全部逐字取自 `.dev/omp-protocol-research/probes/raw/` 的探针原始帧（文件逐条标注在
 * 每个常量上方），只保留结构/字段名，剔除与本引擎无关的大正文与私有路径。**本模块是
 * 入库副本，与探针目录解耦 —— 测试代码不引用任何 `.dev` 路径**（契约：测试不得依赖
 * 脚手架目录；`.dev` 可能被清理）。
 *
 * 少数「构造」样本显式标注（真机未观测到该形态时，用于钉负例判据）——绝不冒充实测。
 */

/** 一帧 RPC JSON 对象。 */
export type RpcFrame = Record<string, unknown>;

// --------------------------------------------------------------------- 握手

/** `ready`：raw/harness/smoke.jsonl（亦见 raw/31/approval-select.jsonl）逐字。 */
export const READY_V2: RpcFrame = {
  type: 'ready',
  protocolVersion: 1,
  supportedProtocolVersions: [1, 2],
  maxFrameBytes: 1048576,
  maxReassembledFrameBytes: 67108864,
};

/** 构造负例：真机只观测到 `supportedProtocolVersions:[1,2]`；用于「不支持 v2 必须抛错」。 */
export const READY_NO_V2: RpcFrame = { ...READY_V2, supportedProtocolVersions: [1] };

/** negotiate 回执：raw/harness/smoke.jsonl 逐字（`data.protocolVersion===2` 是 v2 成立判据）。 */
export const negotiateAck = (id: string): RpcFrame => ({
  id,
  type: 'response',
  command: 'negotiate_protocol',
  success: true,
  data: { protocolVersion: 2 },
});

/** 构造负例：协商回执仍报 v1（v2 未成立）。 */
export const negotiateAckV1 = (id: string): RpcFrame => ({
  id,
  type: 'response',
  command: 'negotiate_protocol',
  success: true,
  data: { protocolVersion: 1 },
});

/** `set_event_filter` 回执（delta）：raw/21/tool-elide-v1.jsonl 逐字。 */
export const setEventFilterAck = (id: string): RpcFrame => ({
  id,
  type: 'response',
  command: 'set_event_filter',
  success: true,
  data: { events: null, messageUpdates: 'delta' },
});

/** 构造负例：`set_event_filter` 被拒（success:false）。 */
export const setEventFilterRejected = (id: string): RpcFrame => ({
  id,
  type: 'response',
  command: 'set_event_filter',
  success: false,
  error: 'unsupported',
});

// --------------------------------------------------------------- prompt 收口

/** prompt ack：raw/21/tool-elide-v1.jsonl 逐字（受理即回，成功位 true，无 data）。 */
export const promptAck = (id: string): RpcFrame => ({ id, type: 'response', command: 'prompt', success: true });

/** prompt 被拒的首个 response：raw/24/s4-abort-and-prompt.jsonl（p8）逐字。 */
export const promptRejectResponse = (id: string): RpcFrame => ({
  id,
  type: 'response',
  command: 'prompt',
  success: false,
  error: 'Agent is already processing. Use steer() or followUp() to queue messages, or wait for completion.',
});

/** 回合成功收据：raw/harness/smoke.jsonl（p7）逐字。 */
export const promptResultOk = (id: string): RpcFrame => ({
  type: 'prompt_result',
  id,
  agentInvoked: true,
  status: 'completed',
  sessionSettled: true,
});

/** 回合失败收据：raw/24/s4-abort-and-prompt.jsonl（p8）逐字（被拒 prompt 的终局信号）。 */
export const promptResultError = (id: string): RpcFrame => ({
  type: 'prompt_result',
  id,
  agentInvoked: false,
  status: 'error',
  sessionSettled: false,
  error: {
    message: 'Agent is already processing. Use steer() or followUp() to queue messages, or wait for completion.',
    retryable: false,
  },
});

// --------------------------------------------------------------------- 用量

/**
 * 逐消息 `message_end`：raw/21/messageupdates.jsonl 形态逐字
 * （`usage.cacheRead` **可大于** `input` —— omp 端点把缓存单列，故出口必须归一）。
 */
export const assistantMessageEnd = (
  usage: RpcFrame,
  over: RpcFrame = {},
): RpcFrame => ({
  type: 'message_end',
  message: {
    role: 'assistant',
    provider: 'wb',
    model: 'deepseek-v4.1-flash',
    stopReason: 'toolUse',
    usage,
    ...over,
  },
});

// --------------------------------------------------------------------- 审批

/** 审批 select（bash）：raw/21/usage-context.jsonl 逐字形态。 */
export const bashApprovalSelect = (id: string, command: string): RpcFrame => ({
  type: 'extension_ui_request',
  id,
  method: 'select',
  title: `Allow tool: bash\nCommand: ${command}`,
  options: ['Approve', 'Deny'],
});

/** 审批 select（write）：raw/25/approval.jsonl 逐字形态。 */
export const writeApprovalSelect = (id: string, path: string, content: string): RpcFrame => ({
  type: 'extension_ui_request',
  id,
  method: 'select',
  title: `Allow tool: write\nPath: ${path}\nContent:\n${content}`,
  options: ['Approve', 'Deny'],
});

/**
 * 审批 select（edit）：真机**未捕获** edit 审批（12 号探针只拿到 bash/write）——
 * 这是**构造**样本，`File:` 行形态取自 `approvalTitle.ts` 头注对 omp
 * `formatApprovalDetails`（edit/index.ts）的记录。
 */
export const editApprovalSelect = (id: string, files: string[]): RpcFrame => ({
  type: 'extension_ui_request',
  id,
  method: 'select',
  title: `Allow tool: edit\n${files.map((f) => `File: ${f}`).join('\n')}`,
  options: ['Approve', 'Deny'],
});

// ------------------------------------------------------------------- 子代理

/** 子代理 lifecycle：raw/23（`off.jsonl`）实测形态（`agent` = 引擎侧角色名）。 */
export const subagentLifecycle = (over: RpcFrame = {}): RpcFrame => ({
  type: 'subagent_lifecycle',
  payload: {
    id: 'SubOk',
    agent: 'task',
    parentToolCallId: 'call_1',
    detached: true,
    agentSource: 'bundled',
    status: 'started',
    sessionFile: '/tmp/omp-rpc-fixture/SubOk.jsonl',
    index: 0,
    ...over,
  },
});

/** 子代理 progress：raw/23 实测形态（任务书在 `assignment`；`progress.tokens` 不含 cacheRead）。 */
export const subagentProgress = (over: RpcFrame = {}): RpcFrame => ({
  type: 'subagent_progress',
  payload: {
    index: 0,
    agent: 'task',
    agentSource: 'bundled',
    task: 'Reply with SUB_OK',
    parentToolCallId: 'call_1',
    detached: true,
    assignment: 'Reply with SUB_OK',
    progress: {
      index: 0,
      id: 'SubOk',
      agent: 'task',
      agentSource: 'bundled',
      status: 'running',
      lastIntent: 'Thinking about the answer',
      recentTools: [],
      recentOutput: [],
      toolCount: 0,
      requests: 0,
      tokens: 5384,
      cost: 0,
      durationMs: 12,
      resolvedModel: 'wb/deepseek-v4.1-flash:max',
      resolvedModelIdentity: 'wb/deepseek-v4.1-flash',
      modelOverride: ['wb/deepseek-v4.1-flash:max'],
      ...over,
    },
    sessionFile: '/tmp/omp-rpc-fixture/SubOk.jsonl',
  },
});

/** 异步结果投递信封：raw/26（`<task-result>` 匹配键 = `id`）实测形态。 */
export const asyncResultEnvelope = (id: string, output: string, status = 'completed'): RpcFrame => ({
  type: 'message_end',
  message: {
    role: 'custom',
    customType: 'async-result',
    content:
      '<system-notice>\nBackground job ' +
      `${id} has completed.\n<task-result id="${id}" agent="task" status="${status}" duration="15.6s">\n` +
      `<meta lines="3" size="25B" />\n<output>\n${output}\n</output>\n</task-result>\n</system-notice>`,
    details: { jobs: [{ jobId: id, type: 'task', label: id, durationMs: 15626 }] },
  },
});
