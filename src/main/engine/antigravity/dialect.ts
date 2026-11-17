import {
  classifyInboundFrame,
  decodeResult,
  defineDialectCatalog,
  type TurnLifecycleKernel,
} from '../ir';

/**
 * Antigravity ACP `session/update.sessionUpdate` 入站帧目录（唯一真值表）。
 */
export const ANTIGRAVITY_SESSION_UPDATE_CATALOG = defineDialectCatalog({
  engine: 'antigravity',
  detailPrefix: 'session-update:',
  handled: {
    agent_message_chunk: 'streams assistant text chunk',
    agent_thought_chunk: 'streams reasoning chunk',
    user_message_chunk: 'routes injected system/subagent/task control messages',
    tool_call: 'opens tool call or subagent card',
    tool_call_update: 'patches or settles tool call or subagent card',
    plan: 'replaces full turn plan entry list',
    plan_update: 'updates turn plan entry list',
    plan_removed: 'clears active turn plan entry list',
    available_commands_update: 'updates slash command catalog',
    current_mode_update: 'reconciles current mode state',
    config_option_update: 'reconciles model, thinking effort, and permission mode options',
    usage_update: 'updates cumulative context token usage',
    session_info_update: 'updates engine-assigned session title',
  },
  ignored: {
    usage_info: 'auxiliary usage metadata covered by usage_update and PromptResponse',
  },
});

/**
 * Antigravity ACP 通知与服务端请求方法目录。
 */
export const ANTIGRAVITY_ACP_METHOD_CATALOG = defineDialectCatalog({
  engine: 'antigravity',
  detailPrefix: 'acp-method:',
  handled: {
    'session/update': 'routes ACP session/update notifications',
    'session/request_permission': 'enqueues tool approval prompt',
    'elicitation/create': 'handles structured elicitation form request',
  },
  ignored: {
    'session/cancel': 'outbound/echo cancellation notice',
  },
});

/**
 * Antigravity `PromptResponse.stopReason` 已知停止原因目录。
 */
export const ANTIGRAVITY_STOP_REASON_CATALOG = defineDialectCatalog({
  engine: 'antigravity',
  detailPrefix: 'stop-reason:',
  handled: ['end_turn', 'cancelled', 'max_tokens', 'max_turn_requests', 'refusal'],
});

/** 将未知 `session/update` 分类并经由 `TurnLifecycleKernel.applyDecodeResult` 统一记账。 */
export function emitAntigravityUnknownSessionUpdate(
  unknownKind: string | undefined,
  raw: unknown,
  kernel: Pick<TurnLifecycleKernel, 'applyDecodeResult'>,
): void {
  const cls = classifyInboundFrame(ANTIGRAVITY_SESSION_UPDATE_CATALOG, unknownKind, raw, {
    issueDetail: `session-update:${unknownKind ?? 'missing'}`,
  });
  kernel.applyDecodeResult(cls.result);
}

/** 将未知 `PromptResponse.stopReason` 经由 `TurnLifecycleKernel.applyDecodeResult` 统一记账。 */
export function emitAntigravityUnknownStopReason(
  stopReason: string,
  kernel: Pick<TurnLifecycleKernel, 'applyDecodeResult'>,
): void {
  kernel.applyDecodeResult(
    decodeResult([], [
      { kind: 'unknown', engine: 'antigravity', detail: 'unknown prompt stopReason', raw: stopReason },
    ]),
  );
}
