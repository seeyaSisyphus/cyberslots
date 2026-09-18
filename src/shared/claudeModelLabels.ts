/** Claude Code 别名显示单一真源；只用于展示，不参与模型路由。 */
export const CLAUDE_MODELS = [
  { value: 'default', label: 'Default（跟随登录）' },
  { value: 'sonnet', label: 'Claude Sonnet' },
  { value: 'opus', label: 'Claude Opus' },
  { value: 'haiku', label: 'Claude Haiku' },
  { value: 'fable', label: 'Claude Fable' },
];

const CLAUDE_ALIAS_SHORT: Record<string, string> = {
  default: 'Default',
  sonnet: 'Sonnet',
  opus: 'Opus',
  haiku: 'Haiku',
  fable: 'Fable',
  custom: 'Custom',
};

/** 网关映射展示为「自定义名（别名）」；无映射时不猜测实际模型版本。
 *  `short`（输入框触发胶囊等宽度敏感位）：有映射时只显示自定义名，省略
 *  「（别名）」后缀；选择器列表等空间充裕位保持完整形态。 */
export function claudeModelLabel(
  alias: string,
  custom: string | undefined,
  lang: 'zh' | 'en',
  opts?: { short?: boolean },
): string {
  if (custom) return opts?.short ? custom : `${custom}（${CLAUDE_ALIAS_SHORT[alias] ?? alias}）`;
  if (alias === 'default') return lang === 'en' ? 'Default (follows login)' : 'Default（跟随登录）';
  return CLAUDE_MODELS.find((m) => m.value === alias)?.label ?? alias;
}

export const CLAUDE_LABELS: Record<string, string> = {
  ...Object.fromEntries(CLAUDE_MODELS.map((m) => [m.value, m.label])),
  default: 'Default（默认）',
  custom: 'Custom',
};
