/**
 * customAcpCatalog — 本机已安装 ACP v1 CLI 精选自动发现目录。
 *
 * 来源：官方 ACP Registry（agentclientprotocol.com/registry v1.0.0 快照）+ 同类项目
 * （paseo / orca / vicoa）多源交叉核对。
 *
 * 严格约束：
 *  1. 零 Node / Electron / React 依赖（双端 + 主进程共享）；
 *  2. 严禁包含 CyberSlots 已内置的 8 个引擎（claude / codex / kimi / opencode / omp / pi / dsh / antigravity）；
 *  3. 仅枚举本机可执行文件，不包含 `npx -y` / `uvx` 隐式联网拉包命令；
 *  4. `defaultEnv` 只允许非敏感安全开关（禁密钥、禁黑名单加载链变量）。
 */

import type { CustomAcpColorToken, CustomAcpPromptUsageMode } from './customAcp';

export interface CustomAcpCatalogPreset {
  readonly id: string;
  readonly label: string;
  readonly tier: 'popular' | 'registry';
  /** 按优先级排列的候选命令名（不含路径与扩展名）。 */
  readonly commands: readonly string[];
  /** 默认启动参数（数组直传，不经 shell 拼接）。 */
  readonly args: readonly string[];
  /** 非敏感默认环境变量（如禁用自动更新或固定本地模式）。 */
  readonly defaultEnv?: Readonly<Record<string, string>>;
  /** `PromptResponse.usage` 记账口径（仅已知累计型 CLI 如 Copilot 标 `'cumulative'`）。 */
  readonly promptUsageMode?: CustomAcpPromptUsageMode;
  /** 探针在 `session/new` 返回空模型目录时是否短暂等待晚到的 `config_option_update`。 */
  readonly lateCatalogWait?: boolean;
  readonly colorToken: CustomAcpColorToken;
  readonly homepageUrl?: string;
  /** 核对到的简短提示（例如版本/别名差异）。 */
  readonly note?: string;
  /**
   * 当候选入口位于 npm `node_modules` 包内时，限制合法包名白名单（小写精确匹配）；
   * 非 npm 原生二进制安装不受此限制，避免误杀官方独立二进制。
   */
  readonly expectedNpmPackages?: readonly string[];
  /** 已知同名但不支持当前预设 ACP 协议的冲突 npm 包名黑名单（命中时跳过该候选继续扫描）。 */
  readonly rejectedNpmPackages?: readonly string[];
  /** 已知仅作转发器的路径段（优先跳过并继续扫描后续真实 CLI，仅无替代项时回落展示）。 */
  readonly deprioritizedPathSegments?: readonly string[];
}

/** 启发式扫描（`*-acp` / `*-acp-server`）必须排除的内置引擎相关命令名。 */
export const BUILT_IN_ENGINE_EXCLUDED_COMMANDS: ReadonlySet<string> = new Set<string>([
  'claude',
  'claude-acp',
  'claude-agent-acp',
  'codex',
  'codex-acp',
  'kimi',
  'kimi-acp',
  'opencode',
  'opencode-acp',
  'omp',
  'omp-acp',
  'pi',
  'pi-acp',
  'dsh',
  'dsh-acp',
  'antigravity',
  'antigravity-acp',
  'agy',
  'agy-acp',
  'agy_acp_server',
]);

export const CUSTOM_ACP_CATALOG_PRESETS: readonly CustomAcpCatalogPreset[] = [
  // ── 第一梯队：多源交叉核对的高频独立 CLI ────────────────────────────────────
  {
    id: 'qoder-cli',
    label: 'Qoder CLI',
    tier: 'popular',
    commands: ['qoderclicn', 'qodercli'],
    args: ['--acp'],
    lateCatalogWait: true,
    colorToken: 'violet',
    homepageUrl: 'https://qoder.com',
  },
  {
    id: 'codebuddy',
    label: 'CodeBuddy Code',
    tier: 'popular',
    commands: ['codebuddy', 'cbc'],
    args: ['--acp'],
    colorToken: 'blue',
    homepageUrl: 'https://www.codebuddy.cn/cli/',
  },
  {
    id: 'qwen-code',
    label: 'Qwen Code',
    tier: 'popular',
    commands: ['qwen'],
    args: ['--acp'],
    colorToken: 'violet',
    homepageUrl: 'https://qwenlm.github.io/qwen-code-docs/en/users/overview',
  },
  {
    id: 'traecli',
    label: 'TRAE CLI',
    tier: 'popular',
    commands: ['traecli'],
    args: ['acp', 'serve'],
    colorToken: 'emerald',
    homepageUrl: 'https://docs.trae.cn/cli_get-started-with-trae-cli',
    note: 'Uses traecli (not trae-cli, which collides with unrelated trae-agent).',
  },
  {
    id: 'cursor',
    label: 'Cursor',
    tier: 'popular',
    commands: ['cursor-agent'],
    args: ['acp'],
    colorToken: 'slate',
    homepageUrl: 'https://cursor.com/docs/cli/acp',
  },
  {
    id: 'gemini',
    label: 'Gemini CLI',
    tier: 'popular',
    commands: ['gemini'],
    args: ['--acp'],
    defaultEnv: { NO_BROWSER: 'true' },
    colorToken: 'blue',
    homepageUrl: 'https://geminicli.com',
  },
  {
    id: 'cline',
    label: 'Cline',
    tier: 'popular',
    commands: ['cline'],
    args: ['--acp'],
    defaultEnv: { CLINE_SESSION_BACKEND_MODE: 'local' },
    colorToken: 'cyan',
    homepageUrl: 'https://cline.bot/cli',
    note: 'Sets CLINE_SESSION_BACKEND_MODE=local so tools keep this session environment.',
  },
  {
    id: 'auggie',
    label: 'Auggie CLI',
    tier: 'popular',
    commands: ['auggie'],
    args: ['--acp'],
    defaultEnv: { AUGMENT_DISABLE_AUTO_UPDATE: '1' },
    colorToken: 'orange',
    homepageUrl: 'https://www.augmentcode.com/',
  },
  {
    id: 'copilot',
    label: 'GitHub Copilot',
    tier: 'popular',
    commands: ['copilot'],
    args: ['--acp'],
    promptUsageMode: 'cumulative',
    deprioritizedPathSegments: ['copilot-shim'],
    colorToken: 'slate',
    homepageUrl: 'https://github.com/features/copilot/cli',
  },
  {
    id: 'devin',
    label: 'Devin CLI',
    tier: 'popular',
    commands: ['devin'],
    args: ['acp'],
    colorToken: 'emerald',
    homepageUrl: 'https://cli.devin.ai/docs',
  },
  {
    id: 'droid',
    label: 'Factory Droid',
    tier: 'popular',
    commands: ['droid'],
    args: ['exec', '--output-format', 'acp'],
    defaultEnv: {
      DROID_DISABLE_AUTO_UPDATE: 'true',
      FACTORY_DROID_AUTO_UPDATE_ENABLED: 'false',
    },
    colorToken: 'amber',
    homepageUrl: 'https://factory.ai/product/cli',
  },
  {
    id: 'goose',
    label: 'goose',
    tier: 'popular',
    commands: ['goose'],
    args: ['acp'],
    colorToken: 'slate',
    homepageUrl: 'https://block.github.io/goose/',
  },
  {
    id: 'grok',
    label: 'Grok Build',
    tier: 'popular',
    commands: ['grok'],
    args: ['agent', 'stdio'],
    expectedNpmPackages: ['@xai-official/grok'],
    rejectedNpmPackages: ['@vibe-kit/grok-cli'],
    colorToken: 'slate',
    homepageUrl: 'https://docs.x.ai/build/overview',
    note: 'Requires official xAI Grok Build (@xai-official/grok or native grok binary); third-party @vibe-kit/grok-cli does not implement agent stdio.',
  },
  {
    id: 'hermes',
    label: 'Hermes',
    tier: 'popular',
    commands: ['hermes'],
    args: ['acp'],
    colorToken: 'amber',
    homepageUrl: 'https://hermes-agent.nousresearch.com/docs/user-guide/features/acp',
  },
  {
    id: 'kilo',
    label: 'Kilo',
    tier: 'popular',
    commands: ['kilo'],
    args: ['acp'],
    defaultEnv: { KILO_ENABLE_QUESTION_TOOL: 'false' },
    colorToken: 'amber',
    homepageUrl: 'https://kilo.ai/docs/code-with-ai/platforms/cli',
  },
  {
    id: 'kiro',
    label: 'Kiro CLI',
    tier: 'popular',
    commands: ['kiro-cli'],
    args: ['acp'],
    defaultEnv: { KIRO_NO_AUTO_UPDATE: '1' },
    lateCatalogWait: true,
    colorToken: 'violet',
    homepageUrl: 'https://kiro.dev/docs/cli/acp/',
    note: 'Sets KIRO_NO_AUTO_UPDATE=1 to prevent background update noise over ACP stdio.',
  },
  {
    id: 'junie',
    label: 'Junie',
    tier: 'popular',
    commands: ['junie'],
    args: ['--acp=true'],
    colorToken: 'emerald',
    homepageUrl: 'https://junie.jetbrains.com/docs/junie-cli-acp.html',
  },
  {
    id: 'mimo',
    label: 'MiMo Code',
    tier: 'popular',
    commands: ['mimo'],
    args: ['acp'],
    defaultEnv: { MIMOCODE_ENABLE_QUESTION_TOOL: 'false' },
    colorToken: 'orange',
  },
  {
    id: 'mcode',
    label: 'MiniMax Code',
    tier: 'popular',
    commands: ['mcode'],
    args: ['acp'],
    colorToken: 'rose',
    homepageUrl: 'https://agent.minimax.io',
  },
  {
    id: 'muse',
    label: 'Muse Code',
    tier: 'popular',
    commands: ['muse-acp', 'muse-code-acp'],
    args: [],
    expectedNpmPackages: ['@brokkai/muse-acp', '@bex-co/muse-code-acp'],
    colorToken: 'blue',
    homepageUrl: 'https://github.com/1broseidon/muse-acp',
    note: 'Requires Meta Muse Code CLI (muse >= 1.4.25, signed in via muse login) plus an ACP adapter (muse-acp / @brokkai/muse-acp or @bex-co/muse-code-acp). Muse itself speaks MSP (muse serve) rather than ACP.',
  },

  // ── 第二梯队：官方 ACP Registry / paseo 其余原生与专用包装器 ────────────────
  {
    id: 'amp-acp',
    label: 'Amp',
    tier: 'registry',
    commands: ['amp-acp'],
    args: [],
    colorToken: 'orange',
    homepageUrl: 'https://github.com/tao12345666333/amp-acp',
  },
  {
    id: 'corust-agent',
    label: 'Corust Agent',
    tier: 'registry',
    commands: ['corust-agent-acp'],
    args: [],
    colorToken: 'orange',
    homepageUrl: 'https://github.com/Corust-ai/corust-agent-release/releases',
  },
  {
    id: 'mistral-vibe',
    label: 'Mistral Vibe',
    tier: 'registry',
    commands: ['vibe-acp'],
    args: [],
    colorToken: 'orange',
    homepageUrl: 'https://github.com/mistralai/mistral-vibe',
  },
  {
    id: 'sigit',
    label: 'siGit Code',
    tier: 'registry',
    commands: ['sigit'],
    args: [],
    colorToken: 'cyan',
    homepageUrl: 'https://github.com/getsigit/sigit',
  },
  {
    id: 'autohand',
    label: 'Autohand Code',
    tier: 'registry',
    commands: ['autohand-acp'],
    args: [],
    colorToken: 'blue',
    homepageUrl: 'https://www.autohand.ai/cli/',
  },
  {
    id: 'deepagents',
    label: 'DeepAgents',
    tier: 'registry',
    commands: ['deepagents-acp'],
    args: [],
    colorToken: 'emerald',
    homepageUrl: 'https://docs.langchain.com/oss/javascript/deepagents/overview',
  },
  {
    id: 'glm-acp-agent',
    label: 'GLM Agent',
    tier: 'registry',
    commands: ['glm-acp-agent'],
    args: [],
    colorToken: 'blue',
    homepageUrl: 'https://github.com/stefandevo/glm-acp-agent',
  },
  {
    id: 'crow-cli',
    label: 'crow-cli',
    tier: 'registry',
    commands: ['crow-cli'],
    args: ['acp'],
    colorToken: 'slate',
    homepageUrl: 'https://crow-ai.dev/',
  },
  {
    id: 'cortex-code',
    label: 'Cortex Code',
    tier: 'registry',
    commands: ['cortex'],
    args: ['acp', 'serve'],
    colorToken: 'cyan',
    homepageUrl: 'https://docs.snowflake.com/en/user-guide/cortex-code/cortex-code-cli',
  },
  {
    id: 'codewhale',
    label: 'CodeWhale',
    tier: 'registry',
    commands: ['codewhale'],
    args: ['serve', '--acp'],
    colorToken: 'blue',
    homepageUrl: 'https://codewhale.net/',
  },
  {
    id: 'harn',
    label: 'Harn',
    tier: 'registry',
    commands: ['harn'],
    args: ['serve', 'acp'],
    colorToken: 'slate',
  },
  {
    id: 'kimchi',
    label: 'Kimchi',
    tier: 'registry',
    commands: ['kimchi'],
    args: ['--mode', 'acp'],
    colorToken: 'rose',
  },
  {
    id: 'poolside',
    label: 'Poolside',
    tier: 'registry',
    commands: ['pool'],
    args: ['acp'],
    colorToken: 'cyan',
    homepageUrl: 'https://docs.poolside.ai/cli/pool',
  },
  {
    id: 'stakpak',
    label: 'Stakpak',
    tier: 'registry',
    commands: ['stakpak'],
    args: ['acp'],
    colorToken: 'emerald',
    homepageUrl: 'https://stakpak.dev/',
  },
  {
    id: 'vtcode',
    label: 'VT Code',
    tier: 'registry',
    commands: ['vtcode'],
    args: ['acp'],
    defaultEnv: {
      VT_ACP_ENABLED: '1',
      VT_ACP_ZED_ENABLED: '1',
    },
    colorToken: 'violet',
    homepageUrl: 'https://github.com/vinhnx/VTCode/blob/main/docs/guides/zed-acp.md',
  },
  {
    id: 'gjc',
    label: 'Gajae Code',
    tier: 'registry',
    commands: ['gjc'],
    args: ['acp'],
    defaultEnv: { GJC_ACP_PERMISSION_MODE: 'prompt' },
    colorToken: 'amber',
    homepageUrl: 'https://gajae-code.com',
  },
  {
    id: 'fx',
    label: 'fx',
    tier: 'registry',
    commands: ['fx'],
    args: ['acp'],
    colorToken: 'slate',
    homepageUrl: 'https://fx.sh/docs/getting-started/installation',
  },
  {
    id: 'hoplite',
    label: 'Hoplite',
    tier: 'registry',
    commands: ['hoplite'],
    args: ['acp'],
    colorToken: 'slate',
    homepageUrl: 'https://hoplite.sh/docs/cli#install',
  },
  {
    id: 'dimcode',
    label: 'DimCode',
    tier: 'registry',
    commands: ['dimcode'],
    args: ['acp'],
    colorToken: 'violet',
    homepageUrl: 'https://dimcode.dev/docs/acp.html',
  },
  {
    id: 'dirac',
    label: 'Dirac',
    tier: 'registry',
    commands: ['dirac'],
    args: ['--acp'],
    colorToken: 'emerald',
    homepageUrl: 'https://dirac.run',
  },
  {
    id: 'fast-agent',
    label: 'fast-agent',
    tier: 'registry',
    commands: ['fast-agent-acp'],
    args: ['-x'],
    colorToken: 'blue',
    homepageUrl: 'https://fast-agent.ai/acp/',
  },
  {
    id: 'minion-code',
    label: 'Minion Code',
    tier: 'registry',
    commands: ['minion-code'],
    args: ['acp'],
    colorToken: 'amber',
    homepageUrl: 'https://github.com/femto/minion-code',
  },
  {
    id: 'nova',
    label: 'Nova',
    tier: 'registry',
    commands: ['nova'],
    args: ['acp'],
    colorToken: 'violet',
    homepageUrl: 'https://www.compassap.ai/portfolio/nova.html',
  },
  {
    id: 'agoragentic-acp',
    label: 'Agoragentic',
    tier: 'registry',
    commands: ['agoragentic-mcp'],
    args: ['--acp'],
    colorToken: 'emerald',
    homepageUrl: 'https://agoragentic.com',
  },
];

/** 所有已知预设命令名（小写），供启发层去重。 */
export const KNOWN_CUSTOM_ACP_COMMANDS: ReadonlySet<string> = new Set<string>(
  CUSTOM_ACP_CATALOG_PRESETS.flatMap((preset) => preset.commands.map((cmd) => cmd.toLowerCase())),
);

export function findCatalogPresetById(id: string | undefined): CustomAcpCatalogPreset | undefined {
  if (!id) return undefined;
  return CUSTOM_ACP_CATALOG_PRESETS.find((preset) => preset.id === id);
}

/** 统一空安全解析 Custom ACP 的 `PromptResponse.usage` 记账口径。 */
export function resolveEffectivePromptUsageMode(
  profile: { readonly id?: string; readonly promptUsageMode?: CustomAcpPromptUsageMode } | undefined,
  explicitOverride?: CustomAcpPromptUsageMode,
  fallbackProfileId?: string,
): CustomAcpPromptUsageMode {
  const pid = profile?.id ?? fallbackProfileId;
  return (
    explicitOverride ??
    profile?.promptUsageMode ??
    (pid ? findCatalogPresetById(pid)?.promptUsageMode : undefined) ??
    'per-turn'
  );
}
