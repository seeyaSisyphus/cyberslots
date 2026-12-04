import type { CodexConfigProvider, CodexConfigSnapshot } from '../domain/engine';
import type { EngineManifest } from './manifest';

/** 返回 Codex 当前生效（`activeProvider ?? 'openai'`）的自定义 provider 条目（未定义自定义项时为 undefined）。 */
export function codexActiveCustomProvider(
  c: Pick<CodexConfigSnapshot, 'activeProvider' | 'providers'> | undefined,
): CodexConfigProvider | undefined {
  if (!c) return undefined;
  const effectiveId = c.activeProvider ?? 'openai';
  return c.providers.find((p) => p.id === effectiveId);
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
    return activeCustom.hasKey || (c.requiresOpenaiAuth !== false && c.authMode !== 'none');
  }
  return c.authMode !== 'none' || c.requiresOpenaiAuth === false;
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
  subagentCapability: { level: 'per-role', scope: 'session', restartScope: 'session' },
  subagentModelCatalog: 'codex',
  subagentModelSyntax: 'default',
  builtinSubagentRoles: [
    { slug: 'default', displayName: 'Default', description: 'Codex 内置默认子代理。', prompt: '', model: 'inherit' },
    { slug: 'explorer', displayName: 'Explorer', icon: '🔍', description: 'Codex 内置只读代码库探索者。', prompt: '', model: 'inherit' },
    { slug: 'worker', displayName: 'Worker', icon: '🔧', description: 'Codex 内置执行工作员。', prompt: '', model: 'inherit' },
  ],
  sidechatIsolation: 'none',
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
  availableInSnapshot: (snap) => Boolean(snap.codex?.exists || snap.codex?.version !== undefined),
  onboarding: {
    installCmd: 'npm i -g @openai/codex',
    loginCmd: 'codex login',
    configHint: '~/.codex',
    readStatus: (snap) => {
      const c = snap.codex;
      const version = c?.version;
      const hasAuth = codexSnapshotAuthed(c);
      // 官方订阅用户运行 `codex login` 后往往只落盘 auth.json 或写入系统 Keyring，
      // 并不一定生成 config.toml；只要 CLI 已安装（或 config.toml 存在）且具备认证即可用。
      if ((c?.exists || version !== undefined) && hasAuth) return { status: 'ready', version };
      if (c?.exists || version !== undefined || hasAuth) {
        return { status: 'needs-auth', version };
      }
      return { status: 'missing', version };
    },
  },
} as const satisfies EngineManifest<'codex'>;
