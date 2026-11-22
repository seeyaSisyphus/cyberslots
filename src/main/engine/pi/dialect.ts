import { defineDialectCatalog } from '../ir';

/**
 * Pi RPC 入站事件目录（`PiAdapter` 与 `piWireDecoder` 共用的唯一真值表）。
 */
export const PI_EVENT_CATALOG = defineDialectCatalog({
  engine: 'pi',
  detailPrefix: 'event:',
  handled: {
    agent_start: 'opens spontaneous continuation turn when needed',
    agent_end: 'surfaces willRetry notice when retrying run continues',
    agent_settled: 'settles active turn lifecycle (completed/cancelled/error/background)',
    turn_start: 'resumes retry pause and feeds turn watchdog',
    turn_end: 'backfills tool completions and triggers steer boundary',
    message_start: 'resets per-response streaming accumulators or marks user steer boundary',
    message_update: 'streams text/thinking deltas and in-flight usage snapshot',
    message_end: 'finalizes message text/error, usage accumulator, and cost',
    tool_execution_start: 'opens tool execution card',
    tool_execution_update: 'patches tool progress output',
    tool_execution_end: 'settles tool execution card',
    queue_update: 'reconciles steer/follow-up queue cancellation',
    thinking_level_changed: 'updates reported thinking level badge',
    compaction_start: 'pauses watchdog and surfaces compaction start notice',
    compaction_end: 'resumes watchdog, reconciles post-compaction usage/error/abort',
    auto_retry_start: 'opens auto-retry timer/watchdog suspension and banner',
    auto_retry_end: 'settles auto-retry recovery or exhaustion',
    summarization_retry_scheduled: 'surfaces deduplicated summarization retry notice',
    summarization_retry_attempt_start: 'feeds turn watchdog during summarization retry attempt',
    summarization_retry_finished: 'feeds turn watchdog after summarization retry completes',
    extension_error: 'audits extension error and surfaces non-blocking notice',
    // 帧类型级登记（语义分派真值在 `PI_UI_METHOD_CATALOG`）：`PiAdapter` 入站分发先用
    // `isPiExtensionUIRequest` 把它交给 `decodePiUiInbound`，**不会**进 `decodePiEventInbound`。
    // 这里仍须登记，因为升级体检的帧普查按「帧类型键」判未分类 —— 缺这一格会让 question
    // 系列夹具里的该帧永远被判 `unclassifiedFrames`，从而阻断任何一次晋级。
    extension_ui_request: 'dispatched through PI_UI_METHOD_CATALOG before event decoding',
  },
  ignored: {
    entry_appended: 'custom session entry append telemetry has no adapter card surface',
    session_info_changed: 'terminal session info telemetry has no adapter card surface',
    bash_execution_update: 'RPC bash update telemetry covered by tool execution cards',
  },
});

/**
 * 在纯无状态 wire 回放解码中不产生独立 CanonicalFrame 的遥测事件子集（用于保留 `safe-ignore` 诊断分级）。
 */
export const PI_STATELESS_NOOP_TELEMETRY = new Set<string>([
  'agent_start',
  'turn_start',
  'message_start',
  'message_end',
  'queue_update',
  'thinking_level_changed',
  'compaction_start',
  'compaction_end',
  'summarization_retry_scheduled',
  'summarization_retry_attempt_start',
  'summarization_retry_finished',
  'entry_appended',
  'session_info_changed',
  'bash_execution_update',
]);

/**
 * Pi `extension_ui_request.method` 目录。
 */
export const PI_UI_METHOD_CATALOG = defineDialectCatalog({
  engine: 'pi',
  detailPrefix: 'extension-ui:',
  handled: {
    select: 'opens option selection prompt card',
    confirm: 'opens yes/no confirmation prompt card',
    input: 'opens text input prompt card',
    editor: 'opens multi-line editor prompt card',
    notify: 'surfaces system notice frame',
  },
  ignored: {
    setStatus: 'TUI status display request has no Electron card surface',
    setWidget: 'TUI widget display request has no Electron card surface',
    setTitle: 'terminal window title request has no Electron card surface',
    set_editor_text: 'TUI editor buffer sync has no Electron card surface',
  },
});
