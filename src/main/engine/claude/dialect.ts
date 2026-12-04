import { defineDialectCatalog } from '../ir';

/**
 * Claude Code (`stream-json`) 顶层入站帧目录（唯一真值表）。
 */
export const CLAUDE_TOP_LEVEL_CATALOG = defineDialectCatalog({
  engine: 'claude',
  detailPrefix: 'type:',
  handled: {
    system: 'routes system subframes (init, status, compact, task_*, api_retry, turn_preempted, etc.)',
    command_lifecycle: 'reconciles queued/rejected/cancelled command lifecycle fate',
    active_goal: 'updates authoritative goal state from engine telemetry',
    workflow_agent: 'updates dynamic workflow agent member status',
    tool_progress: 'updates long-running tool execution progress heartbeat',
    tool_use_summary: 'attaches tool use summary telemetry to existing tool cards',
    stream_event: 'streams incremental text/thinking/input_json deltas',
    assistant: 'renders assistant message blocks and opens tool/subagent cards',
    user: 'correlates tool_result completions and monitor user events',
    control_cancel_request: 'cancels pending permission/question control requests',
    conversation_reset: 'resets turn/compaction/steer state on CLI /clear',
    control_request: 'handles can_use_tool and request_user_dialog prompts',
    control_response: 'reconciles steer cancel, mode change, interrupt, and init RPC responses',
    result: 'settles turn lifecycle, usage ledger, and cost totals',
  },
  // 官方 Claude Code stream-json 顶层遥测/心跳帧（核验自 claude-code/src/entrypoints/sdk/coreSchemas.ts 与 controlSchemas.ts）。
  ignored: {
    rate_limit_event: 'first-party subscription rate-limit status telemetry has no session card surface',
    auth_status: 'CLI authentication progress telemetry has no session card surface',
    keep_alive: 'transport keep-alive heartbeat frame',
    prompt_suggestion: 'predicted next user prompt telemetry has no card surface',
    streamlined_text: 'streamlined output mode text frame not used in standard stream-json',
    streamlined_tool_use_summary: 'streamlined output mode summary frame not used in standard stream-json',
  },
});

/**
 * Claude Code `system` 子类型目录（涵盖已消费控制/状态帧与刻意忽略遥测）。
 */
export const CLAUDE_SYSTEM_SUBTYPE_CATALOG = defineDialectCatalog({
  engine: 'claude',
  detailPrefix: 'system:',
  handled: {
    init: 'captures session_id, capabilities, tools, slash commands, and initial model',
    status: 'tracks requesting status and manual/auto compaction state',
    compact_boundary: 'opens/settles manual or auto compaction card and token post-watermark',
    compact_result: 'settles manual or auto compaction result card',
    task_started: 'registers main/background/workflow task card',
    task_progress: 'updates workflow member progress',
    task_notification: 'settles subagent or workflow background task completion',
    api_retry: 'tracks transient API retry attempts and surfaces threshold notice',
    api_error: 'tracks legacy API retry attempts and surfaces threshold notice',
    turn_preempted: 'marks turn preempted by rapid follow-up steer',
    notification: 'surfaces stop-hook failure warning when goal is active',
    command_lifecycle: 'forwards nested command lifecycle confirmation',
    active_goal: 'forwards nested active_goal telemetry',
  },
  ignored: {
    thinking_tokens: 'streaming thinking token estimate telemetry has no standalone card surface',
    background_tasks_changed: 'inventory summary superseded by task_started/task_notification',
    task_updated: 'task progress delta superseded by task_started/task_progress/task_notification',
    hook_started: 'internal hook lifecycle marker',
    hook_progress: 'internal hook execution telemetry',
    hook_response: 'internal hook completion telemetry',
    files_persisted: 'checkpoint file persistence telemetry has no card surface',
    session_state_changed: 'redundant session state telemetry',
    post_turn_summary: 'background post-turn summary metadata has no card surface',
    local_command_output: 'local slash-command output echo handled by result frame',
    elicitation_complete: 'MCP elicitation completion telemetry has no card surface',
    bridge_state: 'remote bridge state telemetry has no card surface',
  },
});

/**
 * Claude `control_request.request.subtype` 目录。
 */
export const CLAUDE_CONTROL_REQUEST_CATALOG = defineDialectCatalog({
  engine: 'claude',
  detailPrefix: 'control_request:',
  handled: {
    can_use_tool: 'enqueues interactive tool approval, AskUserQuestion, exit plan, or proposal gate',
    request_user_dialog: 'routes structured engine dialog prompts (e.g. goal_proposal)',
  },
});

/**
 * Claude `request_user_dialog.dialog_kind` 目录。
 */
export const CLAUDE_USER_DIALOG_CATALOG = defineDialectCatalog({
  engine: 'claude',
  detailPrefix: 'control_request:dialog:',
  handled: ['goal_proposal'],
});

/**
 * Claude `result.terminal_reason` 已知枚举目录。
 */
export const CLAUDE_TERMINAL_REASON_CATALOG = defineDialectCatalog({
  engine: 'claude',
  detailPrefix: 'terminal_reason:',
  handled: [
    'completed',
    'aborted_streaming',
    'aborted_tools',
    'max_turns',
    'hook_stopped',
    'stop_hook_prevented',
    'tool_deferred',
    'tool_deferred_unavailable',
    'background_requested',
    'blocking_limit',
    'rapid_refill_breaker',
    'prompt_too_long',
    'image_error',
    'model_error',
    'api_error',
    'malformed_tool_use_exhausted',
    'budget_exhausted',
    'structured_output_retry_exhausted',
    'turn_setup_failed',
  ],
});

/**
 * `system/init.tools` 已知内置工具名目录（供表面漂移审计与 `KNOWN_CLAUDE_TOOLS` 单一真源导出）。
 */
export const CLAUDE_TOOL_CATALOG = defineDialectCatalog({
  engine: 'claude',
  detailPrefix: 'surface:init.tools:+',
  handled: [
    'Agent', 'Task', 'Bash', 'ExitPlanMode', 'Edit', 'Read', 'Write', 'Glob', 'Grep',
    'TaskStop', 'ToolSearch', 'DeferredToolPlaceholder', 'ListMcpResources', 'RefreshMcpTools', 'Mcp', 'NotebookEdit',
    'ReadMcpResourceDir', 'ReadMcpResource', 'ReportFindings', 'TodoWrite',
    'WebFetch', 'WebSearch', 'AskUserQuestion', 'SendFeedback', 'ClaudeDesign',
    'Projects', 'EnterPlanMode', 'TaskCreate', 'TaskGet', 'TaskUpdate', 'TaskList',
    'Workflow', 'CronCreate', 'CronDelete', 'CronList', 'ScheduleWakeup',
    'RemoteTrigger', 'ShowOnboardingRolePicker', 'OfferChromeSetup',
    'ReadNotifications', 'Monitor', 'ProposeSkills', 'propose_skills', 'ProposeGoal', 'Artifact',
    'PushNotification', 'EnterWorktree', 'ExitWorktree', 'SendUserMessage', 'Brief',
    'ListAgents', 'TeamCreate', 'TeamDelete', 'KillShell', 'KillBash', 'MultiEdit',
    'NotebookRead', 'ListPeers', 'SendMessage', 'Skill', 'WaitForMcpServers',
    'BashOutput', 'PowerShell', 'REPL', 'ListMcpResourcesTool', 'ReadMcpResourceTool',
    'ReadMcpResourceDirTool', 'WebBrowser',
    // 官方 Claude Code 内置工具（核验自 claude-code/src/tools/*/constants.ts）。
    'Config', 'LSP', 'Sleep', 'TaskOutput', 'StructuredOutput',
  ],
});

/**
 * `system/init.capabilities` 已知协议能力位目录（单一真源）。
 */
export const CLAUDE_CAPABILITY_CATALOG = defineDialectCatalog({
  engine: 'claude',
  detailPrefix: 'surface:init.capabilities:+',
  handled: [
    'interrupt_receipt_v1', 'interrupt_cancel_queued_v1', 'interrupt_send_now_v1',
    'msg_lifecycle_v1', 'request_marker_lists_v1', 'task_list_restore_v1',
    'task_list_restored_v1', 'mcp_read_resource_v1', 'mcp_tool_ui_meta_v1',
    'permission_exit_plan_mode_v2', 'register_repo_root_v1', 'transcript_v2',
    'session_envcap_v2', 'message_compose_v1', 'ui_surface_v1',
    'sdk_mcp_tools_list_changed', 'sdk_mcp_manifests',
    'interrupt_requeue_taken_v1', 'lifecycle_wakeup_source_v1', 'mcp_call_result_not_for_model_v1',
    'ask_user_question_unanswered_v1', 'mcp_call_check_permissions_v1', 'voice_call_talk_line_v1',
    'withdrawn_files_note_v2', 'ui_pane_widget_v1', 'reload_plugins_refuse_if_busy_v1',
    'get_usage_detached_v1', 'silent_resend_files_v1',
    // 2.1.330+ 新增（2.1.331 真机 init 实测）：MCP 调用软错误结果、工具撤回。均为可选成员
    // 门控位，只认协议面不加行为（契约 282：上游新增能力必须可见但不阻断）。
    'mcp_call_soft_error_result_v1', 'withdrawn_tools_v1',
  ],
});
