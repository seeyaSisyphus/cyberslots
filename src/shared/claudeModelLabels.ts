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

import type { EngineId } from './types';

const ROLE_MODEL_LABEL_USES_CLAUDE_MAP: Record<EngineId, boolean> = {
  claude: true,
  codex: false,
  kimi: false,
  opencode: false,
  dsh: false,
  omp: false,
  pi: false,
  antigravity: false,
  qoder: false,
};

/** 判断指定引擎是否使用 Claude 模型别名槽位展示映射。 */
export function usesClaudeModelLabels(engine: string | undefined): boolean {
  return Boolean(
    engine && Object.hasOwn(ROLE_MODEL_LABEL_USES_CLAUDE_MAP, engine) && ROLE_MODEL_LABEL_USES_CLAUDE_MAP[engine as EngineId],
  );
}

/** 「引擎 · 模型」展示位的统一口径（赛马角色行 / 产物芯片 / 泳道头部 / 审计卡）：
 *  claude 的 modelId 存的是别名槽位（sonnet/opus/...），第三方网关经
 *  ANTHROPIC_DEFAULT_*_MODEL 转接时必须显示实际模型名而非裸别名；无映射时回落
 *  内置友好名（Claude Sonnet）。其余引擎的 modelId 已是可读 id，原样返回。
 *  展示专用 —— 绝不参与模型路由，下发值仍是别名。 */
export function engineRoleModelLabel(
  engine: string | undefined,
  modelId: string | undefined,
  claudeLabels: Record<string, string> | null | undefined,
  lang: 'zh' | 'en',
  opts?: { short?: boolean },
): string {
  if (!modelId) return '';
  if (usesClaudeModelLabels(engine)) {
    return claudeModelLabel(modelId, claudeLabels?.[modelId], lang, opts);
  }
  return modelId;
}
