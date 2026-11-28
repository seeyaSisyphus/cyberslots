import type { EngineManifest } from './manifest';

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
  availableInSnapshot: (snap) => snap.codex?.exists ?? false,
  onboarding: {
    installCmd: 'npm i -g @openai/codex',
    loginCmd: 'codex login',
    configHint: '~/.codex',
    readStatus: (snap) => {
      const c = snap.codex;
      const version = c?.version;
      const hasAuth = !!c && (c.authMode !== 'none' || c.providers.length > 0);
      if (c?.exists && hasAuth) return { status: 'ready', version };
      if (c?.exists || version !== undefined || (!!c && c.authMode !== 'none')) {
        return { status: 'needs-auth', version };
      }
      return { status: 'missing', version };
    },
  },
} as const satisfies EngineManifest<'codex'>;
