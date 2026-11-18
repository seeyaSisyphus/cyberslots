// ------------------------------------------------------------- settings
// 本程序只读取 CLI 自己的配置文件（~/.kimi-code、~/.codex），永不写入；
// key 绝不以明文跨进 renderer，只给 hasKey 标记。

import type { CodexMultiAgentVersion } from '../types';

export interface KimiConfigModel {
  alias: string;
  model: string;
  maxContextSize?: number;
  /** 思考深度面板值域（config.toml support_efforts 合成，对齐 kimi CLI
   *  buildThinkingOption：always_thinking 模型无 off 行；无档位声明或仅
   *  单值 = 无可选 → 缺省，控件隐藏）。 */
  efforts?: string[];
  /** 默认档（default_effort，overrides 优先）。 */
  defaultEffort?: string;
}

export interface KimiConfigProvider {
  id: string;
  /** kosong provider type：kimi / openai / openai_responses / anthropic … */
  type: string;
  baseUrl: string;
  hasKey: boolean;
  models: KimiConfigModel[];
}

/** kimi KAP 目录条目（`GET /api/v1/models` 的 `items[]`）。
 *
 *  **与 `KimiConfigModel` 的分工**：config.toml 是**用户别名表**（alias → 模型，
 *  别名可任意含空格/斜杠，只有用户声明过的模型才有条目）；本类型是**引擎权威
 *  目录**（引擎认识的全部模型，含 provider 默认项），`model` 是下发与计费键。
 *  两者按 id 各自命中：目录条目给「未在 config 里声明过」的模型补上展示名 /
 *  思考档位 / 上下文窗口；config 条目继续兜住用户自建别名。 */
export interface KimiCatalogModel {
  /** 下发/计费键（引擎 `modelCatalogItemSchema.model`）。**可能是 config.toml 的
   *  用户别名键**（`GLM 5.3` 这类可含空格、可无 `/` 前缀），故不能拿它的前缀当
   *  provider —— provider 只认下面的 `provider` 字段。 */
  model: string;
  /** 引擎权威 provider（`modelCatalogItemSchema.provider`，wire 上恒非空；旧 CLI
   *  未下发时缺省）。模型列表分组用它，手机端经 `models.providers` 消费。 */
  provider?: string;
  /** 引擎权威展示名；缺省 = 引擎未声明（消费端回落原始 id）。 */
  displayName?: string;
  maxContextSize?: number;
  /** 思考档位面板值域 —— 由 `@shared/kimiEfforts` 从引擎的
   *  `capabilities`/`support_efforts`/`default_effort` 合成，与 config.toml 侧
   *  同口径（含 `off` 行规则）；无档位面时缺省。 */
  efforts?: string[];
  /** 默认档（合成结果，恒在 efforts 值域内）。 */
  defaultEffort?: string;
  /** 退役迁移指引（引擎声明的替代模型与迁移说明）。**kimi-code 2.3.0 起正式下发**：
   *  字段存在即为引擎已支持；消费端按 2026-10-22 对接收口接线 UI（见 §4.26）。 */
  upgrade?: { model: string; migrationMarkdown: string; retirementAt?: string };
}

export interface KimiConfigSnapshot {
  home: string;
  configPath: string;
  exists: boolean;
  /** CLI 版本（npm 包 package.json 快路径，兜底 `kimi --version` 探测）。 */
  version?: string;
  defaultModel?: string;
  providers: KimiConfigProvider[];
  error?: string;
  /** KAP 通道（kimi web server）可用性探测：启动/设置页展示用。 */
  kap?: KapDetection;
}

/** KAP 通道静态探测结果（不 spawn，纯文件/注册表扫描）。 */
export interface KapDetection {
  /** kimi CLI 入口可定位（npm 全局安装）。 */
  installed: boolean;
  /** CLI 版本（package.json）。 */
  version?: string;
  /** 实例注册表里有活的 kimi web server（pid 存活）。 */
  running: boolean;
}

export interface CodexConfigProvider {
  id: string;
  name?: string;
  baseUrl: string;
  /** codex wire_api：responses（chat 已从 codex 移除，旧配置可能仍有） */
  wireApi: string;
  envKey?: string;
  /** env_key 在当前环境能解析到值。 */
  hasKey: boolean;
}

export interface CodexConfigSnapshot {
  home: string;
  configPath: string;
  exists: boolean;
  /** CLI 版本（npm 包 package.json 快路径，兜底 `codex --version` 探测）。 */
  version?: string;
  model?: string;
  reasoningEffort?: string;
  /** 配置里的 model_provider（未设 = 内置 openai）。 */
  activeProvider?: string;
  authMode: 'chatgpt' | 'apikey' | 'none';
  providers: CodexConfigProvider[];
  /** model_catalog_json 里声明的模型目录（存在且可解析时）。 */
  catalogModels?: CodexCatalogModel[];
  /** config.toml [features] multi_agent_v2（缺省 false；true = 全局强制 v2）。 */
  multiAgentV2?: boolean;
  /** config.toml [features] multi_agent（Collab，v1 工具面；缺省 true）。 */
  multiAgent?: boolean;
  /** config.toml [agents] enabled（缺省 true；false = 多代理整体关闭）。 */
  agentsEnabled?: boolean;
  /** config.toml 的 model_catalog_json 原始引用（相对路径相对 home 解析；
   *  directExposureCatalog 补丁用）。 */
  catalogRef?: string;
  error?: string;
}

/** codex model_catalog_json 的单个模型条目（只留 UI 需要的字段；
 *  slug 即 codex `model` 参数值）。 */
export interface CodexCatalogModel {
  slug: string;
  displayName?: string;
  contextWindow?: number;
  /** 输入模态：text / image … */
  inputModalities?: string[];
  /** 支持的思考深度档位（按 catalog 声明顺序）。 */
  efforts?: string[];
  defaultEffort?: string;
  /** 模型目录声明的新会话 multi-agent 版本：v2/v1/off（catalog 原值
   *  v1/v2/disabled 归一化后存储）。 */
  multiAgentVersion?: CodexMultiAgentVersion;
}

/** opencode `GET /config/providers` 归一化后的单个模型条目。
 *  slug = `providerID/modelID`（选择器/会话 modelId 的统一格式）；
 *  efforts 来自 reasoning variants 键名（如 none/high）。 */
export interface OpencodeModelEntry {
  slug: string;
  providerID: string;
  /** provider 展示名（选择器分组标题）。 */
  providerName: string;
  modelID: string;
  displayName?: string;
  contextWindow?: number;
  inputModalities?: string[];
  outputModalities?: string[];
  efforts?: string[];
  defaultEffort?: string;
  /** 能力标记（选择器详情面板）。 */
  toolCall?: boolean;
  reasoning?: boolean;
  attachment?: boolean;
  /** 单价 $/1M tokens（0/0 = 免费模型）。 */
  costInput?: number;
  costOutput?: number;
}

/** opencode catalog 拉取结果（opencodeCatalogGet IPC 返回体）。 */
export interface OpencodeCatalog {
  models: OpencodeModelEntry[];
  /** providerID → 默认 modelID（server 侧声明）。 */
  defaults: Record<string, string>;
  /**
   * 目录是否已「就绪」（= 用户配置的 provider 已全部注册完）。
   *
   * 引擎的 provider 注册分两阶段（内置 models.dev 在 `pre`、用户 provider 在 `post`），
   * 故 `/api/model` 会先给残缺集（仅内置 provider）再给完整集。`false` = **本次没读全**
   * （不是「引擎没有」），消费端**不得**据此短路后续拉取（契约 173），
   * 也**不得**据此判定用户选的模型非法。
   *
   * `undefined` = 未知（旧数据/未走就绪判据的调用方）——按「可用」处理以保兼容。
   */
  settled?: boolean;
  error?: string;
}

/** opencode CLI 只读快照（静态探测，不启动 server）。 */
export interface OpencodeConfigSnapshot {
  installed: boolean;
  version?: string;
  cliPath?: string;
  /** 全局 opencode.json（~/.config/opencode）存在性 — 仅展示，永不写入。 */
  configPath?: string;
  configExists?: boolean;
  error?: string;
}

/** DSH (deepseek-harness) 模型目录条目 —— 由 host 级 `session/modelCatalog`
 *  Remote（0.1.5-rc.1；旧名 llm.models 已移除）归一化而来。slug =
 *  `provider/model`（cyberslots modelId 编码，opencode/omp 先例）；
 *  reasoningEffort 走 SessionMeta.effort 独立轴。 */
export interface DshModelEntry {
  slug: string;
  provider: string;
  model: string;
  displayName?: string;
  contextWindow?: number;
  /** 该模型可用思考档（DeepSeek adapter：off/low/high/max）。 */
  efforts?: string[];
  /** 目录声明的默认思考档（deepseek-official 组有声明，my-gateway 组无）。 */
  defaultEffort?: string;
}

/** DSH agent preset 下拉项（`agentPresets/list` 的呈现面）。 */
export interface DshAgentPresetEntry {
  /** preset id —— 即 `session/create` 的 `agentPreset` 可接受值。 */
  id: string;
  /** 引擎给的展示名。**只有用户/插件自建 preset 才有** —— dsh 内置四档
   *  （standard/ptc/minimal/cordis）在自己的 patch.yml 里不写 name，文案在 dsh
   *  客户端包内、不进 roster。展示名一律走 `@shared/dshPresets`（内置档按 id 查
   *  本程序字典，自建档用此值，未知 id 回落 id），**不要就地 `label ?? id`**。 */
  label?: string;
  /** 引擎给的描述（同 label 的可选面）。 */
  description?: string;
  /** 引擎侧标记的默认项（本程序不据此选值：默认走 settings.engineDefaults）。 */
  isDefault?: true;
}

/** DSH 模型目录拉取结果（dshCatalogGet IPC 返回体）。 */
export interface DshCatalog {
  models: DshModelEntry[];
  /** agent preset 清单（`agentPresets/list`）。与模型目录**各自降级**：preset
   *  拉不到时为空数组 + `presetsDegraded` 说明，模型目录照常可用。 */
  presets: DshAgentPresetEntry[];
  /** preset 拉取失败原因（非空 = 清单可能不全，UI 可提示）。 */
  presetsDegraded?: string;
  /** 引擎侧默认路由（ModelCatalog.default）—— 会话无显式选择时的兜底盘。 */
  defaultSelection?: { provider: string; model: string; reasoningEffort?: string };
  error?: string;
}

/** DSH CLI 只读快照（静态探测，不进会话）。只读既有会话与凭据；仅为跨引擎交接
 *  写入本会话自己的新会话文件（见 `src/main/engine/codec/dshCodec`）。 */
export interface DshConfigSnapshot {
  installed: boolean;
  version?: string;
  cliPath?: string;
  /** 解析到的 DSH_HOME（env DSH_HOME > ~/.dsh）— 仅展示。 */
  home?: string;
  error?: string;
}

/** Pi 模型目录条目（`getPiCatalog()` 只读投影；真源是活会话 `get_available_models`）。 */
export interface PiConfigModelView {
  /** `provider/modelId`（本端模型标识）。 */
  slug: string;
  provider: string;
  modelID: string;
  displayName?: string;
  contextWindow?: number;
  reasoning?: boolean;
  /** 该模型支持的思考档（已按 thinkingLevelMap 过滤）。 */
  efforts: string[];
  /** 本端默认档（用户口径「默认 max」，不可用时向下收敛）。 */
  defaultEffort?: string;
}

/** Pi CLI 只读快照（目录/凭据由 Pi 管理；`models` 为进程内缓存，无会话时为空）。 */
export interface PiConfigSnapshot {
  installed: boolean;
  version?: string;
  cliPath?: string;
  error?: string;
  models?: PiConfigModelView[];
  /** 目录缓存 revision（每次写入递增；配置快照据此对账，防旧快照清空新目录）。 */
  modelsRevision?: number;
}

/** omp (oh-my-pi) `omp models --json` 归一化后的单个模型条目。
 *  slug = `provider/modelID`（spawn --model 参数值）；ACP 面思考档只有
 *  off/auto（probe-omp-findings §3），精细档经 spawn --thinking 承载。 */
export interface OmpModelEntry {
  slug: string;
  provider: string;
  /** provider 展示名（选择器分组标题）。 */
  providerName?: string;
  modelID: string;
  displayName?: string;
  contextWindow?: number;
  /** 思考能力标记（reasoning 模型 → effort 选项给 off/auto）。 */
  reasoning?: boolean;
  /** 思考档位（目录 thinking[] 实报，如 minimal/low/medium/high 或 high/max）；
   *  带模型 spawn 后 ACP configOptions 会动态扩展出这些档。 */
  efforts?: string[];
  /** 订阅/套餐类 provider（coding plan）标记，选择器角标。 */
  subscription?: boolean;
  /** 单价 $/1M tokens（0/0 = 免费模型）。 */
  costInput?: number;
  costOutput?: number;
}

/** omp 模型目录拉取结果（ompCatalogGet IPC 返回体）。
 *  无凭据时 models 为空（引擎默认兑底）— probe-omp-findings §4。 */
export interface OmpCatalog {
  models: OmpModelEntry[];
  error?: string;
}

/** omp CLI 只读快照（静态探测，不进会话）。永不写入 ~/.omp。 */
export interface OmpConfigSnapshot {
  installed: boolean;
  version?: string;
  cliPath?: string;
  /** ~/.omp/agent 存在性（已初始化/登录过的痕迹）— 仅展示。 */
  configPath?: string;
  configExists?: boolean;
  error?: string;
}

/** Claude Code CLI (`claude`) 只读快照（静态探测，不进会话）。永不写入 ~/.claude。
 *  认证真源是 CLI 自身（OAuth token / ANTHROPIC_API_KEY），本程序不管理凭据。 */
export interface ClaudeConfigSnapshot {
  installed: boolean;
  version?: string;
  cliPath?: string;
  /** 已登录（OAuth）或检测到 ANTHROPIC_API_KEY — 仅展示布尔态，绝不外泄凭据。 */
  loggedIn?: boolean;
  /** 认证方式：oauth（claude login）/ apikey（ANTHROPIC_API_KEY 环境变量）/ none。 */
  authMethod?: 'oauth' | 'apikey' | 'none';
  /** 第三方网关自定义模型映射（settings.json env 的 ANTHROPIC_MODEL /
   *  ANTHROPIC_DEFAULT_*_MODEL(_NAME)、ANTHROPIC_CUSTOM_MODEL_OPTION
   *  （下发模型 id，NAME 仅作展示名优先）
   *  推导）：别名（default/sonnet/opus/haiku/fable/custom）→ 自定义模型显示名。 */
  modelLabels?: Record<string, string>;
  error?: string;
}

export type OmpModelFamily = 'claude' | 'gemini' | 'openai';

/**
 * omp 配额通道（分组/计费口径）：
 * - `claude` —— Claude & GPT 共享 3P 池（上游 scope `anthropic` / `openai` 两条 id
 *   值恒等，同属一个池；展示沿用既有 Claude 徽标）。
 * - `gemini` —— Gemini 主池（5h + 周）。
 * - `gemini-argon` —— **Gemini 4 Argon 独立周桶**（`gemini-argon-wtu-weekly`）。
 *   实测：跑一次 `google-antigravity/gemini-4-argon-*` 只扣这条桶，主池纹丝不动，
 *   故必须与 `gemini` 分开展示，严禁并桶/去重。
 */
export type OmpQuotaChannel = 'claude' | 'gemini' | 'gemini-argon';

/** omp (_omp/usage) 返回的单个时间窗额度条目（Claude / Gemini 等）。 */
export interface OmpQuotaWindow {
  /** 模型系列：'claude' | 'gemini' | 'openai'（旧版桌面投影可能仍带 'openai'）。 */
  family?: OmpModelFamily;
  /** 配额通道 —— 分组/计费身份；与 `windowId` 一起构成去重键。
   *  `family` 只是旧客户端兼容用的模型系列标签（共享池的 openai 投影也标 claude）。 */
  channel?: OmpQuotaChannel;
  /** "5h" | "daily" | "weekly" | … (来自 limit.window.id) */
  windowId: string;
  /** 人类可读标签，如 "Daily" / "Weekly" */
  windowLabel: string;
  /** 剩余比例 0–1；undefined = 接口未返回 */
  remainingFraction: number | undefined;
  /** 重置时刻 (ms epoch)；undefined = 接口未给 */
  resetsAt: number | undefined;
  channelLabel?: string;
  status: string;
}

/** omp 单个账号的额度余量（含 Claude / Gemini 系列时间窗）。 */
export interface OmpAccountQuota {
  label?: string;
  /** 账号 email；undefined = 接口未返回 */
  email?: string;
  windows: OmpQuotaWindow[];
  /** 额度后台查询中。 */
  pending?: boolean;
}

/** omp via `omp usage --json` 查到的全部 Google 账号额度余量。 */
export interface OmpQuota {
  ok: boolean;
  error?: string;
  /** 每个 google-antigravity 账号一条，顺序与 CLI 输出一致。 */
  accounts: OmpAccountQuota[];
  queriedAt: number;
}
