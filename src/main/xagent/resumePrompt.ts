import type { XAgentTaskRecord } from '@shared/xagent';

export const XAGENT_RESUME_PROMPT = [
  'The host application restarted while this task was running.',
  'Resume from the persisted conversation and current workspace state; do not restart from scratch.',
  'Before repeating any tool call, file edit, command, network request, or other side effect, verify whether it already completed. Never repeat completed work or blindly retry an action whose outcome is uncertain.',
  'Continue the original task through completion and report the final result.',
].join('\n');

export function buildXAgentRetaskPrompt(prompt: string): string {
  return [
    'The parent agent assigned a new task in this existing session. This new objective supersedes the previous one; do not resume the previous objective unless it is needed for the new request.',
    'Inspect the current workspace before acting and avoid repeating side effects whose outcomes are already known.',
    '<new_task>',
    prompt,
    '</new_task>',
  ].join('\n\n');
}

export function buildXAgentRetaskHandoverPrompt(source: XAgentTaskRecord, prompt: string): string {
  const snapshot = source.recoverySnapshot?.trim() || source.resultSummary?.trim();
  return [
    'The original child session is unavailable. This is an explicit handover into a fresh child session for a new task, not a continuation of the previous objective.',
    'Inspect the current workspace before acting and avoid repeating side effects whose outcomes are already known.',
    '<new_task>',
    prompt,
    '</new_task>',
    snapshot ? `<previous_context>\n${snapshot}\n</previous_context>` : 'No reliable previous output snapshot is available.',
  ].join('\n\n');
}

export function buildXAgentHandoverPrompt(task: XAgentTaskRecord): string {
  const originalPrompt = task.initialPrompt?.trim() ?? '';
  const snapshot = task.recoverySnapshot?.trim() || task.resultSummary?.trim();
  return [
    'The host application restarted and the original child session is unavailable. This is an explicit handover into a fresh child session, not proof that every previous action completed.',
    'Inspect the current workspace before acting. Before repeating any tool call, file edit, command, network request, or other side effect, verify whether it already completed. Never repeat completed work or blindly retry an action whose outcome is uncertain.',
    '<original_task>',
    originalPrompt,
    '</original_task>',
    snapshot
      ? `<latest_partial_output>\n${snapshot}\n</latest_partial_output>\nThe output above may be incomplete; use it as evidence, not as a complete transcript.`
      : 'No reliable previous output snapshot is available. Reconstruct the current state from the workspace before continuing.',
    'Continue the original task through completion and report the final result.',
  ].join('\n\n');
}
