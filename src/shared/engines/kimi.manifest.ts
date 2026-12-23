import type { KimiConfigProvider, KimiConfigSnapshot } from '../types';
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
  modelVisibilitySpec: { field: 'kimiHiddenModels', deltaField: 'kimiHiddenModelsDelta' },
  subagentCapability: { level: 'unified', scope: 'global', restartScope: 'server' },
  subagentModelSyntax: 'kimi-alias',
  readOnlySpec: { enforcement: 'approval-veto', guarantee: 'best-effort', requiresTurnGuard: true, disclosures: ['upstream-policy-prelock'] },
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
    installed: kimiInstalled(snap.kimi) ? true : undefined,
  }),
  availableInSnapshot: (snap) => snap.kimi?.exists ?? false,
  onboarding: {
    installCmd: 'npm i -g @moonshot-ai/kimi-code',
    loginCmd: 'kimi login',
    configHint: '~/.kimi-code',
    readStatus: (snap) => {
      const k = snap.kimi;
      const version = k?.version ?? k?.kap?.version;
      if (kimiSnapshotAuthed(k)) return { status: 'ready', version };
      if (kimiInstalled(k) || k?.exists) return { status: 'needs-auth', version };
      return { status: 'missing', version };
    },
  },
} as const satisfies EngineManifest<'kimi'>;

/**
 * Kimi provider 的认证形态 —— **单一真源谓词**：首启引导（上面的 `readStatus`）与设置页
 * Kimi 卡片共用，严禁任何一端再手写第二份「有没有凭据」的判据（契约 311 / 334 同源精神）。
 *
 *  - `conflict`：上游判为配置冲突（api_key / api_key_env / oauth 互斥，或 env 子表键与 oauth 同设），
 *    引擎解析模型时即抛 CONFIG_INVALID —— 不算就绪。
 *  - `key`：密钥形态（内联 / `api_key_env` / `[providers.<id>.env]` 子表惯用键）。
 *  - `auth`：非密钥形态（OAuth 引用 / 云厂商环境凭据链）。
 *  - `none`：没有任何生效凭据。
 *
 * 字段全部可选（兼容只填 `hasKey` 的既有快照与夹具），缺省一律按「未配置」保守处理。
 * 解析口径与生效顺序见 `src/main/config/engineConfigs.ts` 的 `readKimiConfigCore`。
 */
export type KimiProviderAuthKind = 'none' | 'conflict' | 'key' | 'auth';

export function kimiProviderAuthKind(p: KimiConfigProvider): KimiProviderAuthKind {
  if (p.conflict === true) return 'conflict';
  if (p.hasKey || p.hasEnvKey === true || p.hasEnvTableKey === true) return 'key';
  if (p.hasOAuth === true || p.hasAmbientAuth === true) return 'auth';
  return 'none';
}

export function kimiProviderAuthed(p: KimiConfigProvider): boolean {
  const kind = kimiProviderAuthKind(p);
  return kind === 'key' || kind === 'auth';
}

/** 整个 Kimi 快照是否已认证：任一 provider 生效凭据、或模型级凭据。两者都写在 `config.toml` 里，
 *  故以 `exists` 为前提 —— 与 `availableInSnapshot`（同样是 `exists`）同源，引导说 ready 时引擎一定可选。
 *  刻意不含 `KIMI_MODEL_*` 零配置环境模型：那条路径还要求模型目录（设置页 / 定时任务）一并认识它，
 *  属独立改动，不在本判断里半支持。 */
export function kimiSnapshotAuthed(k: KimiConfigSnapshot | undefined): boolean {
  if (!k?.exists) return false;
  return k.hasModelAuth === true || k.providers.some(kimiProviderAuthed);
}

/** CLI 已安装（版本可读，或 npm 全局包入口存在）—— `cliPlanReading` 与 `readStatus` 共用，避免两份表达式漂移。 */
function kimiInstalled(k: KimiConfigSnapshot | undefined): boolean {
  return (k?.version ?? k?.kap?.version) !== undefined || k?.kap?.installed === true;
}

/** KAP 目录通道是否可用（npm 全局 KAP 包已安装，或已有活的 `kimi web` 实例）。
 *  单一真源：facade 与 IPC 都不得再把普通 PATH CLI 的 `version` 当作 KAP 可用。 */
export function kimiKapCatalogAvailable(kap: KimiConfigSnapshot['kap'] | undefined): boolean {
  return kap?.installed === true || kap?.running === true;
}
