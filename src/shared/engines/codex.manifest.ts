import type { CodexConfigProvider, CodexConfigSnapshot } from '../domain/engine';
import { isCodexAuthed } from '../engineAuth';
import type { EngineManifest } from './manifest';

/** 返回 Codex 当前生效（`activeProvider ?? 'openai'`）的自定义 provider 条目（未定义自定义项时为 undefined）。 */
export function codexActiveCustomProvider(
  c: Pick<CodexConfigSnapshot, 'activeProvider' | 'providers'> | undefined,
): CodexConfigProvider | undefined {
  if (!c) return undefined;
  const effectiveId = c.activeProvider ?? 'openai';
  return c.providers.find((p) => p.id === effectiveId && !p.isBuiltin);
}

/** Codex 当前生效 provider 是否满足认证就绪条件（单源，供 onboarding / engineConfigs / 设置卡共用）：
 *  - 命中自定义 provider：须该 provider `hasKey === true`（或上游明确要求 OpenAI 鉴权且已有 `authMode`），
 *    避免激活缺密钥自定义 provider 被上游 `requiresOpenaiAuth === false` 误放行；
 *  - 走内置 provider（`openai` / `ollama` 等）：有 `authMode !== 'none'` 或 `requiresOpenaiAuth === false` 即就绪；
 *  - 未激活的备用 `[model_providers.*]` 不计入已认证。 */
export function codexSnapshotAuthed(
  c: Pick<CodexConfigSnapshot, 'activeProvider' | 'providers' | 'authMode' | 'requiresOpenaiAuth'> | undefined,
): boolean {
  if (!c) return false;
  const activeCustom = codexActiveCustomProvider(c);
  if (activeCustom) {
    if (activeCustom.invalidReason) return false;
    const ready = activeCustom.ready ?? activeCustom.hasKey;
    return ready || (c.requiresOpenaiAuth !== false && isCodexAuthed(c.authMode));
  }
  return isCodexAuthed(c.authMode) || c.requiresOpenaiAuth === false;
}

export const CODEX_MANIFEST = {
  id: 'codex',
  label: 'Codex',
  shortLabel: 'Codex',
  tier: 1,
  hintKey: 'engineHintCodex',
  permissionEffectKey: 'settingEffectPermCodex',
  trustConsequenceKey: 'trustConsequenceCodex',
  mcpToolSupport: 'supported',
  planModeSupport: true,
  supportsAgentPreset: false,
  planStreamsAsText: false,
  planReviewCarriesNote: false,
  planReviewNoteStrategy: 'none',
  systemPromptInjection: 'developer',
  permissionModes: ['default', 'auto', 'yolo'],
  permissionSwitchEffect: 'next-turn',
  modelSwitchEffect: 'next-turn',
  modelCatalogSource: 'codex-config',
  effortStrategy: 'codex-config',
  effortControl: 'pill-follow-default',
  defaultEfforts: ['low', 'medium', 'high', 'xhigh'],
  stripsModelPrefix: false,
  canonicalizesModelId: false,
  modelVisibilitySpec: { field: 'codexHiddenModels', deltaField: 'codexHiddenModelsDelta' },
  subagentCapability: { level: 'per-role', scope: 'session', restartScope: 'session' },
  subagentModelCatalog: 'codex',
  subagentModelSyntax: 'default',
  builtinSubagentRoles: [
    { slug: 'default', displayName: 'Default', description: 'Codex 内置默认子代理。', prompt: '', model: 'inherit' },
    { slug: 'explorer', displayName: 'Explorer', icon: '🔍', description: 'Codex 内置只读代码库探索者。', prompt: '', model: 'inherit' },
    { slug: 'worker', displayName: 'Worker', icon: '🔧', description: 'Codex 内置执行工作员。', prompt: '', model: 'inherit' },
  ],
  readOnlySpec: { enforcement: 'os-sandbox', guarantee: 'hard', requiresTurnGuard: false },
  raceReadOnlyMode: { permissionMode: 'default', planMode: true },
  fiveImageLimit: false,
  toolTerminalSemantics: 'fold-merged',
  turnSettleQuietMs: 8000,
  usageRepairedOnWrite: false,
  unstartedGoalSupported: true,
  goalBlockedIsTerminal: false,
  magicKeywords: false,
  hidesApproxTokens: false,
  glyphScale: 0.786,
  defaultCliChannel: 'npm',
  overflowCompactSupported: false,
  cwdBoundResume: false,
  worktreeForkNativeCwdSafe: true,
  hydratesRemoteCatalog: true,
  hydratesThinkingFallback: true,
  slashPolicy: { allowedHiddenSkillDir: '.system', commandSeparator: '/' },
  cliPlanReading: (snap) => ({
    version: snap.codex.version,
    installed: snap.codex.version !== undefined ? true : undefined,
  }),
  availableInSnapshot: (snap) => snap.codex?.version !== undefined,
  onboarding: {
    installCmd: 'npm i -g @openai/codex',
    loginCmd: 'codex login',
    configHint: '~/.codex',
    readStatus: (snap) => {
      const c = snap.codex;
      const version = c?.version;
      if (c?.probeState === 'unknown') return { status: 'checking', version };
      // codexTrustWrite 会在未装 Codex CLI 时也创建 ~/.codex/config.toml，因此不能再用 exists
      // 作为安装判据；只要未探测到 CLI 版本（version === undefined），一律判 missing。
      if (version === undefined) return { status: 'missing', version };
      if (!codexSnapshotAuthed(c) && (c.authMode === 'unknown' || c.authProbeState === 'unknown')) {
        return { status: 'checking', version };
      }
      return { status: codexSnapshotAuthed(c) ? 'ready' : 'needs-auth', version };
    },
  },
} as const satisfies EngineManifest<'codex'>;
