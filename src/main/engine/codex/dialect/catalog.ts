import { defineDialectCatalog } from '../../ir';

/**
 * Codex app-server v2 入站通知目录（唯一真值表，替代分散的 KNOWN_IGNORED_NOTIFICATIONS 与双份开关表）。
 */
export const CODEX_NOTIFICATION_CATALOG = defineDialectCatalog({
  engine: 'codex',
  detailPrefix: 'notification:',
  handled: {
    'serverRequest/resolved': 'reconciles approval/question cards resolved externally',
    configWarning: 'surfaces deduplicated config warning banner notice',
    warning: 'surfaces deduplicated engine warning notice',
    deprecationNotice: 'surfaces deduplicated deprecation warning notice',
    'turn/started': 'records active codexTurnId or opens background turn',
    'item/agentMessage/delta': 'streams assistant text delta',
    'item/reasoning/summaryTextDelta': 'streams reasoning summary delta',
    'item/reasoning/textDelta': 'streams reasoning text delta',
    'item/started': 'tracks busy/tool holds and opens item card',
    'item/completed': 'releases busy/tool holds and settles item card',
    'turn/plan/updated': 'updates turn plan steps',
    'thread/tokenUsage/updated': 'tracks token usage breakdown and context occupancy',
    'thread/goal/updated': 'updates active goal state',
    'thread/goal/cleared': 'clears active goal state',
    'turn/completed': 'settles active or background turn lifecycle and usage',
    error: 'emits non-retrying provider error or retry warning notice',
    'thread/settings/updated': 'reconciles active thread model selection',
  },
  ignored: {
    'thread/started': 'main-thread startup notification has no UI surface (subagent thread/started handled separately)',
    'item/plan/delta': 'plan markdown deltas are superseded by turn/plan/updated and completed plan items',
    'mcpServer/startupStatus/updated': 'MCP server warmup status telemetry has no card surface',
    'thread/status/changed': 'internal app-server thread status telemetry; turn lifecycle drives session status',
    'account/rateLimits/updated': 'account rate-limit telemetry has no session card surface',
    'remoteControl/status/changed': 'internal remote-control sync notification',
    'item/reasoning/summaryPartAdded': 'structural reasoning delimiter superseded by summaryTextDelta',
    'item/commandExecution/outputDelta': 'streaming command stdout/stderr delta superseded by completed commandExecution item',
    'item/commandExecution/terminalInteraction': 'interactive terminal stdin echo telemetry',
    'item/fileChange/outputDelta': 'streaming file-change diff delta superseded by completed fileChange item',
    'skills/changed': 'catalog skill list telemetry handled out of band',
    'thread/readState/changed': 'read-state sync telemetry has no card surface',
    'thread/closed': 'thread closure ack covered by process exit and turn completion',
    'thread/queue/changed': 'internal queue depth telemetry has no card surface',
    'turn/diff/updated': 'turn-level diff summary telemetry covered by ChangeTracker',
    // 官方 ChatGPT / OpenAI 后端在 app-server v2 下发的账户、安全、自动命名与审核遥测通知
    // （核验自 codex-rs/app-server-protocol/src/protocol/common.rs ServerNotification）。
    'account/updated': 'account auth/plan state change telemetry has no session card surface',
    'account/login/completed': 'out-of-band login completion telemetry',
    'account/gatewayOAuth/changed': 'gateway OAuth handoff telemetry',
    'app/list/updated': 'ChatGPT app/connector inventory telemetry',
    'thread/name/updated': 'server-side thread auto-title telemetry (app manages titles separately)',
    'thread/compacted': 'deprecated compaction notification superseded by contextCompaction item',
    'thread/project/updated': 'thread project assignment telemetry',
    'thread/attachment/updated': 'thread attachment sync telemetry',
    'thread/prediction/updated': 'thread prediction telemetry',
    // codex 0.175.0 新增的线程采样文本流（ThreadSampleTextDeltaNotification）。
    // 本端不使用 thread sampling，无卡片面：主线程路径原本就会被「Delta 后缀兜底」
    // safe-ignore，显式登记让子线程路径与 census 分类同样落 ignored，不产生 unknown 漂移。
    'thread/sample/textDelta': 'thread sampling text delta stream (codex >=0.175.0); app does not use thread sampling, no card surface',
    'item/fileChange/patchUpdated': 'incremental file patch preview superseded by completed fileChange item',
    'item/mcpToolCall/progress': 'MCP tool call progress heartbeat superseded by item completion',
    'item/autoApprovalReview/started': 'guardian auto-approval review start telemetry',
    'item/autoApprovalReview/completed': 'guardian auto-approval review completion telemetry',
    'autoApprovalReview/strictReviewRequired': 'guardian strict-review escalation telemetry',
    'model/rerouted': 'first-party safety model reroute telemetry',
    'model/verification': 'first-party model verification telemetry',
    'model/safetyBuffering/updated': 'first-party safety buffering status telemetry',
    'modelProvider/authRecoveryStarted': 'provider auth recovery start telemetry',
    'modelProvider/authRecoveryCompleted': 'provider auth recovery completion telemetry',
    'turn/moderationMetadata': 'first-party moderation metadata telemetry',
    'hook/started': 'internal hook start telemetry',
    'hook/completed': 'internal hook completion telemetry',
    guardianWarning: 'guardian advisory warning telemetry',
    'mcpServer/oauthLogin/completed': 'MCP server OAuth completion telemetry',
    'windows/worldWritableWarning': 'Windows sandbox directory advisory telemetry',
    'windowsSandbox/setupCompleted': 'Windows sandbox setup completion telemetry',
  },
});

/** Subagent 线程上额外消费的通知（主线程刻意忽略、子线程需追踪 guardian/role）。 */
export const CODEX_SUBAGENT_EXTRA_HANDLED = new Set<string>(['thread/started']);

/**
 * Codex app-server v2 item.type 入站目录（唯一真值表，替代分散的 KNOWN_IGNORED_ITEMS）。
 */
export const CODEX_ITEM_CATALOG = defineDialectCatalog({
  engine: 'codex',
  detailPrefix: 'item:',
  handled: [
    'commandExecution',
    'fileChange',
    'mcpToolCall',
    'webSearch',
    'userMessage',
    'collabToolCall',
    'collabAgentToolCall',
    'subAgentActivity',
    'contextCompaction',
    'plan',
  ],
  ignored: {
    agentMessage: 'completed agentMessage item is already streamed via item/agentMessage/delta',
    reasoning: 'completed reasoning item is already streamed via item/reasoning/*Delta',
    imageView: 'image view item has no card surface',
    hookPrompt: 'internal hook injection item has no card surface',
    sleep: 'internal agent sleep marker has no card surface',
    functionCallOutput: 'covered by parent tool call completion',
    dynamicToolCall: 'internal dynamic tool marker has no card surface',
    enteredReviewMode: 'internal review mode transition marker',
    exitedReviewMode: 'internal review mode transition marker',
  },
});

/** Codex app-server v2 serverRequest 方法目录。 */
export const CODEX_SERVER_REQUEST_CATALOG = defineDialectCatalog({
  engine: 'codex',
  detailPrefix: 'serverRequest:',
  handled: {
    'item/commandExecution/requestApproval': 'enqueues command execution approval prompt',
    'item/fileChange/requestApproval': 'enqueues file write approval prompt',
    'item/permissions/requestApproval': 'enqueues additional permissions approval prompt',
    'item/tool/requestUserInput': 'starts multi-step user question flow',
  },
});
