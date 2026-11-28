import type { EngineManifest } from './manifest';

export const KIMI_MANIFEST = {
  id: 'kimi',
  label: 'Kimi Code',
  shortLabel: 'Kimi Code',
  tier: 1,
  hintKey: 'engineHintKimi',
  pseudoWsKey: 'enginePseudoWsKimi',
  permissionEffectKey: 'settingEffectPermKimi',
  trustConsequenceKey: 'trustConsequenceKimi',
  mcpToolSupport: 'unsupported',
  planModeSupport: true,
  supportsAgentPreset: false,
  planStreamsAsText: false,
  planReviewCarriesNote: true,
  planReviewNoteStrategy: 'reject-with-note',
  systemPromptInjection: 'context-seed',
  permissionModes: ['default', 'auto', 'yolo'],
  permissionSwitchEffect: 'live-pending',
  modelSwitchEffect: 'hot',
  modelCatalogSource: 'kimi-catalog',
  effortStrategy: 'kimi-catalog',
  effortControl: 'compact-refresh',
  defaultEfforts: [],
  usesCatalogProvider: true,
  stripsModelPrefix: false,
  canonicalizesModelId: false,
  subagentCapability: { level: 'unified', scope: 'global', restartScope: 'server' },
  subagentModelSyntax: 'kimi-alias',
  sidechatIsolation: 'none',
  raceReadOnlyMode: { permissionMode: 'auto', planMode: false },
  fiveImageLimit: false,
  toolTerminalSemantics: 'snapshot',
  turnSettleQuietMs: 2000,
  usageRepairedOnWrite: false,
  unstartedGoalSupported: false,
  goalBlockedIsTerminal: false,
  magicKeywords: false,
  hidesApproxTokens: true,
  glyphScale: 0.911,
  defaultCliChannel: 'npm',
  documentChannel: 'kimiKap',
  overflowCompactSupported: false,
  cwdBoundResume: false,
  worktreeForkNativeCwdSafe: false,
  hydratesRemoteCatalog: false,
  hydratesThinkingFallback: true,
  slashPolicy: { narrowProjectGenericToGitRoot: true, topLevelFlatMdSkills: true, commandSeparator: '/' },
  cliPlanReading: (snap) => ({
    version: snap.kimi.version,
    installed: snap.kimi.version !== undefined || snap.kimi.kap?.installed === true ? true : undefined,
  }),
  availableInSnapshot: (snap) => snap.kimi?.exists ?? false,
  onboarding: {
    installCmd: 'npm i -g @moonshot-ai/kimi-code',
    loginCmd: 'kimi login',
    configHint: '~/.kimi-code',
    readStatus: (snap) => {
      const k = snap.kimi;
      const version = k?.version ?? k?.kap?.version;
      const installed = version !== undefined || k?.kap?.installed === true;
      const hasAuth = !!k?.exists && k.providers.some((p) => p.hasKey);
      if (hasAuth) return { status: 'ready', version };
      if (installed || k?.exists) return { status: 'needs-auth', version };
      return { status: 'missing', version };
    },
  },
} as const satisfies EngineManifest<'kimi'>;
