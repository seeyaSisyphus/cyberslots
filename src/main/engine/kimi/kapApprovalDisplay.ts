import type { PermissionOptionView } from '@shared/types';
import { cleanGoalObjective } from '@shared/goal';
import { L } from '../../i18n';

type Json = Record<string, unknown>;

function asRecord(value: unknown): Json | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : undefined;
}

export function planReviewChoices(raw: unknown): { options: PermissionOptionView[]; labels: Map<string, string> } | undefined {
  const display = asRecord(raw);
  if (!display || display.kind !== 'plan_review' || !Array.isArray(display.options)) return undefined;
  const options: PermissionOptionView[] = [];
  const labels = new Map<string, string>();
  display.options.forEach((entry, index) => {
    const option = asRecord(entry);
    const label = typeof option?.label === 'string' ? option.label : '';
    if (!label.trim()) return;
    const optionId = `plan:${index}`;
    labels.set(optionId, label);
    options.push({
      optionId,
      name: label,
      kind: 'allow_once',
      description: option?.description == null ? '' : String(option.description),
    });
  });
  return options.length > 0 ? { options, labels } : undefined;
}

export function recommendedPlanLabel(labels?: ReadonlyMap<string, string>): string | undefined {
  if (!labels) return undefined;
  const values = [...labels.values()];
  return values.find((label) => /\(Recommended\)\s*$/i.test(label)) ?? values[0];
}

export function displayBody(raw: unknown): string | undefined {
  if (raw == null || typeof raw !== 'object') return undefined;
  const display = raw as Json;
  const kind = String(display.kind ?? '');
  if (kind === 'plan_review') {
    const plan = String(display.plan ?? '');
    return plan || undefined;
  }
  if (kind === 'goal_start') {
    const objective = cleanGoalObjective(String(display.objective ?? ''));
    const criterion = display.completionCriterion == null ? '' : String(display.completionCriterion);
    const body = criterion ? `${objective}\n\n${L('完成判据：', 'Completion criterion: ')}${criterion}` : objective;
    return body || undefined;
  }
  if (kind === 'command') {
    const command = String(display.command ?? '');
    return command.length > 120 || command.includes('\n') ? command : undefined;
  }
  if (kind === 'diff' || (kind === 'file_io' && (display.before != null || display.after != null))) {
    const path = String(display.path ?? '');
    return `${L('将编辑文件：', 'Will edit file: ')}${path}`;
  }
  return undefined;
}
