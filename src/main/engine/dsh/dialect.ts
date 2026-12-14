import { defineDialectCatalog } from '../ir';

/**
 * DSH (`deepseek-harness`) 会话流 `event.type` 目录（唯一真值表，替代 dshNormalize 中的 KNOWN_IGNORED_SESSION_EVENTS）。
 */
export const DSH_SESSION_EVENT_CATALOG = defineDialectCatalog({
  engine: 'dsh',
  detailPrefix: 'event:',
  handled: {
    'turn/start': 'opens turn boundary and records turn counter',
    'turn/end': 'settles turn lifecycle, stopReason, and usage rollup',
    'assistant/message': 'emits finalized/snapshot assistant message blocks',
    'user/message': 'correlates steer confirmation, goal round, or subagent settlement notice',
    'agent/inbox/spliced': 'tracks queue item insertion/cancellation for steer withdrawal',
    'subagent/catalog': 'attaches dispatched subagent card and child stream subscription',
    'tool/call': 'opens tool execution card',
    'tool/result': 'settles tool execution card and image drop audit',
    'request/context': 'updates model selection and context window size',
    'goal/change': 'updates or clears authoritative active goal',
    'llm/retry': 'opens/updates transient retry notice banner',
    'todo/write': 'replaces active turn/session todo plan list',
    'plan/mode': 'synchronizes engine-reported plan mode flag',
    'compaction/start': 'opens auto or manual compaction card',
    'compaction/end': 'settles auto or manual compaction card',
    'tool-workflow/run-start': 'opens dynamic workflow run card',
    'tool-workflow/agent-start': 'registers workflow member card',
    'tool-workflow/agent-end': 'settles workflow member card outcome',
    'tool-workflow/run-end': 'settles workflow run card',
  },
  ignored: {
    'step/start': 'internal step delimiter superseded by turn/start and streaming chunks',
    'step/end': 'internal step delimiter superseded by usage chunks and turn/end',
    'assistant/attempt': 'internal attempt metadata superseded by assistant-stream/assistant/message',
    'system/message': 'internal system prompt injection has no UI card surface',
    'llm/retry-started': 'superseded by structured llm/retry event',
    'request/header': 'internal HTTP request metadata telemetry',
    'session/end-seed': 'internal seed closure marker',
    'command/run': 'slash command execution handled synchronously by RPC',
    'command/done': 'slash command completion handled synchronously by RPC',
    'permission/preset': 'permission preset echo superseded by RPC assertPermissionPreset',
    'sandbox/mode': 'sandbox mode telemetry has no UI card toggle',
    'approval/policy': 'policy telemetry superseded by fixed client approval UI',
    'approval/asked': 'superseded by $events waterfall approval/request',
    'approval/decided': 'superseded by waterfall resolution',
    'session/title': 'session title sync telemetry has no adapter override',
    'session/title-llm-request': 'title generation internal telemetry',
    'model/selection': 'superseded by request/context model sync',
    'agent-preset/selected': 'preset is immutable after session creation (contract 268)',
    'tool/ptc-dispatch-start': 'internal PTC tool dispatch marker',
    'tool/ptc-dispatch': 'internal PTC tool dispatch telemetry',
    'compaction/summary': 'compaction full prose summary omitted from card stream',
    'compaction/prune': 'compaction binary/image prune telemetry',
    'deliverables/presented': 'native deliverable telemetry has no session card surface',
    'developer/message': 'internal developer prompt injection',
    'feedback/message-delete': 'feedback telemetry has no session card surface',
    'feedback/message-put': 'feedback telemetry has no session card surface',
    'feedback/record': 'feedback telemetry has no session card surface',
    'hook/invoked': 'internal hook telemetry',
    'hook/result': 'internal hook telemetry',
    'image/offload': 'internal image storage offload marker',
    'job/registered': 'internal background job marker covered by subagent settlement',
    'job/settled': 'internal background job settlement telemetry',
    'schedule/change': 'internal schedule mutation telemetry',
    'session-log-deepseek/delivery-accepted': 'provider delivery ack telemetry',
    'subagent/descriptor': 'internal subagent descriptor metadata',
    'subagent/model-selection-policy': 'internal subagent routing policy metadata',
    'team/member': 'internal agent-team telemetry',
    'team/message/delivered': 'internal agent-team telemetry',
    'team/message/queued': 'internal agent-team telemetry',
    'team/mode': 'internal agent-team telemetry',
    'team/task': 'internal agent-team telemetry',
    'web/deepseek-search-llm-request': 'search sub-call telemetry',
    'working-directory/change': 'workspace change telemetry',
    'workspace-root/change': 'workspace root change telemetry',
    'workspace/changes': 'workspace diff summary telemetry',
    'action-cards/decision': 'client action-card dismissal telemetry',
  },
});

/**
 * DSH `$events` emit 事件目录（唯一真值表，替代 KNOWN_IGNORED_EMITS）。
 */
export const DSH_EMIT_CATALOG = defineDialectCatalog({
  engine: 'dsh',
  detailPrefix: 'emit:',
  handled: {
    'llm/adapters-updated': 'triggers model catalog refresh signal',
    'llm/models-updated': 'triggers model catalog refresh signal',
    'settings/document-updated': 'triggers catalog/settings refresh signal',
    'commands/change': 'invalidates cached slash command list',
    'plugin-manager/changed': 'notifies sessions that host plugin topology changed',
    'api-session/error': 'surfaces background agent session error',
  },
  ignored: {
    'permission-presets/catalog-changed': 'client uses fixed permission option sets',
    'agent-preset/selected': 'preset is locked at session creation',
    'api-session/activity': 'global session list activity mirror not needed in adapter',
    'api-session/added': 'global session registry mirror not needed in adapter',
    'api-session/removed': 'global session registry mirror not needed in adapter',
    'api-session/status': 'global session status mirror covered by turn/follow events',
    'credentials/reference-updated': 'credential mirror managed on engine host',
    'cordis/request-run': 'internal cordis framework trace',
    'cordis/request-run-resolved': 'internal cordis framework trace',
    'cordis/dynamic-package': 'internal cordis framework trace',
    'cordis/dynamic-retract': 'internal cordis framework trace',
    'cordis/inspect-query': 'internal cordis framework trace',
    'cordis/inspect-query-resolved': 'internal cordis framework trace',
    'plugin-manager/install-log': 'plugin installer log telemetry',
    'plugin-manager/install-state': 'plugin installer progress telemetry',
    'credentials/record-updated': 'credential record telemetry',
    'goal/activation-changed': 'durable goal state tracked via goal/change',
    'plugin-manager/update-state': 'plugin updater telemetry',
    'plugin-market/changed': 'plugin marketplace catalog telemetry',
    'schedule/changed': 'scheduler telemetry',
    'deepseek-account/session-expired': 'host account login telemetry',
    'deepseek-account/model-sign-in-required': 'host account sign-in telemetry',
    'web/providers-changed': 'web provider list telemetry covered by llm/models-updated',
  },
});

/**
 * DSH `assistant-stream` chunk 目录（唯一真值表，替代 KNOWN_IGNORED_CHUNKS）。
 */
export const DSH_CHUNK_CATALOG = defineDialectCatalog({
  engine: 'dsh',
  detailPrefix: 'chunk:',
  handled: {
    'text-delta': 'streams incremental assistant text',
    'reasoning-delta': 'streams incremental reasoning text',
    usage: 'records real API call token usage',
  },
  ignored: {
    'block-start': 'stream block delimiter covered by text/reasoning/tool events',
    'tool-call-delta': 'streaming argument chunk superseded by tool/call event',
    'block-end': 'stream block delimiter',
    finish: 'stream finish chunk superseded by turn/end',
  },
});

/**
 * DSH `turn/end.reason` 目录。
 */
export const DSH_TURN_END_REASON_CATALOG = defineDialectCatalog({
  engine: 'dsh',
  detailPrefix: 'turn/end:',
  handled: ['completed', 'aborted', 'error', 'max-tokens', 'blocked', 'interrupted', 'forked'],
});

/**
 * DSH 流信封 / 瀑布权限卡目录（$events ready/snapshot/waterfall 与 assistant-stream start/end）。
 */
export const DSH_ENVELOPE_CATALOG = defineDialectCatalog({
  engine: 'dsh',
  detailPrefix: 'envelope:',
  handled: {
    ready: 'binds DSH mux clientId handshake',
    snapshot: 'delivers initial session state and projections',
    cancel: 'cancels active waterfall approval/question card',
    'approval/request': 'opens tool approval prompt from $events waterfall',
    'user-questions/request': 'opens interactive ask_user flow from $events waterfall',
    start: 'assistant-stream attempt start envelope',
    end: 'assistant-stream attempt end envelope',
    error: 'assistant-stream attempt error envelope',
  },
});
