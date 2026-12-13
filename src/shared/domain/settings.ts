/** 应用全局设置、MCP/Skill 注册扩展、桌面与远程配对设置类型。 */

import type { RaceAdoptStrategy, RaceMaxRepairRounds, RacePreJudgeMode } from '../race';
import type { STTSettings } from '../stt';
import type { SessionLinkSettings } from '../sessionLink';
import type { WebBrowserSettings } from '../webBrowser';
import type { XAgentSettings } from '../xagent';
import type { EngineId, PartialEngineMap, SubagentRole, McpEngineFlags, SkillTargetId, SkillEngineFlags, EngineDefaults } from './engine';
import type { ComposerLayout } from '../composerLayout';
import type { FsGuardRule, ShadowGitSettings } from './worktree';
import type { UsageGroupingSettings, PricingEntry } from './usage';
import type { BrowserUseSettings, ComputerUseMode, ControlGlowScope, PetMode, WindowBounds, AppLanguage, ThemeMode, FolderPickerStart } from './ui';
import type { PermissionMode } from './session';

/**
 * 硬件高负载提醒阈值（settings.deviceMonitor，设置页「通用」）。
 * 判定真源在 `@shared/deviceMetrics`（`deviceMonitorConfigFromUser` 派生回差带）。
 */
export interface DeviceMonitorSettings {
  /** CPU / 内存触发提醒的占用百分比（默认 90）。 */
  thresholdPercent: number;
  /** 任一项持续超阈值多久才提醒（秒，默认 15）。 */
  minDurationSec: number;
}

/** 统一扩展管理（skill / MCP）：应用内注册表为唯一事实源（SSOT），按会话
 *  创建时向各引擎投影注入；永不改写任何引擎 live 配置文件（codex.toml /
 *  opencode.json / ~/.claude.json 等保持只读政策）。 */

/** MCP server 传输方式判别联合 —— 杜绝「type=stdio 缺 command」到运行时才炸。 */
export type McpTransport =
  | { type: 'stdio'; command: string; args: string[]; env: Record<string, string> }
  | { type: 'sse'; url: string; headers: Record<string, string> }
  | { type: 'streamableHttp'; url: string; headers: Record<string, string> };

/** MCP tools/list 返回的工具摘要（连接测试成功后缓存到注册表条目）。
 *  inputSchema 原样保留（引擎注入与设置页展示共用）。 */
export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

/** MCP 连接测试结果（主进程直连 stdio/HTTP，不依赖任何引擎会话）。 */
export interface McpTestResult {
  ok: boolean;
  status: 'connected' | 'error' | 'disconnected' | 'timeout';
  /** 失败/超时的人类可读原因（不包含密钥与 env 值）。 */
  error?: string;
  /** 成功时 tools/list 的工具清单；失败为空数组。 */
  tools: McpToolInfo[];
  /** 测试耗时 ms。 */
  ms: number;
}

/** MCP 服务器注册表条目（settings.mcpServers）。连接规范与启用态分离：
 *  transport 是连接参数，engines 是「对哪些引擎启用」，启停不丢配置。 */
export interface McpServerEntry {
  id: string;
  name: string;
  transport: McpTransport;
  engines: McpEngineFlags;
  /** 内置条目标记（browser/computer 工具服务层收编）：仅数据与 UI 层 ——
   *  只读展示、不参与注册表投影计算（投影仍由 BrowserService/ComputerService
   *  原链路产生），browserUse/computerUse flag 是其启停的唯一事实源。
   *  持久化里的 builtin 条目不信任（migrate 剔除；读取时按 flag 现合成）。 */
  builtin?: 'browser' | 'computer';
  /** 工具级黑名单（字段先行；Phase 3 与工具清单缓存一起生效）。 */
  disabledTools?: string[];
  /** 最近一次连接测试状态（设置页测试按钮维护）。 */
  lastTestStatus?: McpTestResult['status'] | 'testing';
  /** 最近一次失败原因（人类可读，不含密钥/env 值）。 */
  lastTestError?: string;
  /** 最近一次测试完成时间（ms）。 */
  lastTestAt?: number;
  /** 最近一次成功测试缓存到的工具清单。 */
  tools?: McpToolInfo[];
}

/** 文档附件处理模式：auto = 按引擎/模型能力自动判定；native = 强制走引擎
 *  原生附件通道；extract = 强制客户端本地提取文本后发送。 */
export type DocumentAttachmentMode = 'auto' | 'native' | 'extract';

/** 模型级文档附件覆盖：优先于自动识别与引擎通道默认值。 */
export interface DocumentModelOverride {
  engine: EngineId;
  /** 模型 slug 或通配模式（如 kimi-k3* / provider/model-*）。 */
  modelPattern: string;
  /** native = 强制不提取；extract = 强制本地提取。 */
  mode: 'native' | 'extract';
  /** 可选限定扩展名（小写、含点，如 ['.pdf','.docx']）；空 = 该引擎全部原生文档类型。 */
  extensions?: string[];
}

/** 文档附件处理配置。只有引擎协议层有原生文档通道的组合才需要这些开关：
 *  Kimi KAP（全部 Office/PDF 上传）与 opencode（PDF file part）。其余引擎
 *  当前只能发送路径，模型能力再强也会走本地文本提取。 */
export interface DocumentAttachmentSettings {
  /** Kimi KAP 通道默认策略（无模型级能力元数据，auto = 信任 KAP 原生上传）。 */
  kimiKap: DocumentAttachmentMode;
  /** opencode PDF 默认策略（auto = 有 catalog 能力元数据就自动判定，缺省信任原生）。 */
  opencodePdf: DocumentAttachmentMode;
  /** 模型级覆盖（按 engine + modelPattern 匹配，优先于上面两个默认值）。 */
  overrides: DocumentModelOverride[];
}

export type SkillProjectionMethod = 'symlink' | 'copy';

/** 单次投影的持久化记录 —— 清理以清单为准逐一校验后删除，不做全盘扫描猜测。 */
export interface SkillProjectionRecord {
  target: SkillTargetId;
  path: string;
  method: SkillProjectionMethod;
  /** 投影时刻的 contentHash（copy 模式漂移检测基准）。 */
  hash: string;
}

/** 托管 skill 注册表条目（settings.skills）：实体在 userData/skills/<name>/，
 *  启用 = 投影（symlink 优先、copy 回退）到目标目录；禁用 = 移除自己的投影。 */
export interface ManagedSkillEntry {
  id: string;
  name: string;
  description: string;
  engines: SkillEngineFlags;
  /** 托管目录内容 SHA-256（更新与漂移检测基准）。 */
  contentHash: string;
  installedAt: number;
  projections: SkillProjectionRecord[];
}

/** A named multi-folder workspace (sidebar top-level group). */
export interface WorkspaceInfo {
  id: string;
  name: string;
  /** Absolute folder paths; the first one is the engine cwd. */
  folders: string[];
  createdAt: number;
}

export interface NotificationSettings {
  /** Notify when a turn finishes while the window is unfocused. */
  taskComplete: boolean;
  /** Notify on permission / ask-user requests. */
  question: boolean;
  /** Notify on engine/provider errors. */
  error: boolean;
}

/** 429 速率限制（非硬额度上限）的自动重试策略：
 *  - 'delay'（默认）：推迟隔一会再试（优先遵循 Retry-After；缺省长冷却 60s 起，最多 3 次）；
 *  - 'never'：识别到 429 限流即停，不自动重试。 */
export type ErrorRetryRateLimitPolicy = 'delay' | 'never';

/** 回合级错误自动重试（客户端兜底）：引擎内部重试耗尽后，turn.ended(error)
 *  仍会以「继续」重试若干次。队列在重试耗尽后保持不动，绝不自动派发。 */
export interface ErrorRetrySettings {
  /** 总开关。 */
  enabled: boolean;
  /** 首错之后的额外重试次数。 */
  maxAttempts: number;
  /** 首次退避（ms）。 */
  initialDelayMs: number;
  /** 退避上限（ms）。 */
  maxDelayMs: number;
  /** 对称抖动比例（0–0.5）。 */
  jitterRatio: number;
  /** 429 速率限制策略（缺省按 'delay' 长冷却推迟重试）。 */
  rateLimitPolicy?: ErrorRetryRateLimitPolicy;
}

/** 渲染层暂存的回合自动重试视图（turn.retry.* 事件驱动，纯内存）。 */
export interface TurnRetryViewState {
  retryId: string;
  /** 触发重试链的失败回合。 */
  turnId: number;
  attempt: number;
  maxAttempts: number;
  phase: 'waiting' | 'running' | 'exhausted';
  nextAt?: number;
  message: string;
  reason?: 'rate-limit' | 'transient';
  canRetryNow?: boolean;
}

/** 赛马单角色默认（设置页配置，发起面板预填）：空串表示跟随引擎设置默认 → 目录默认 → 可选最高档。 */
export interface RaceRoleDefaultSetting {
  engine: EngineId;
  modelId: string;
  effort?: string;
  agentPreset?: string;
}

export interface RaceSettings {
  enableRacerC: boolean;
  defaultPreJudgeMode: RacePreJudgeMode;
  defaultDesignateStrategy?: RaceAdoptStrategy;
  defaultMaxRepairRounds?: RaceMaxRepairRounds;
  roles: Record<string, RaceRoleDefaultSetting>;
  worktreeIsolation: boolean;
  diffReview: boolean;
  raceReport: boolean;
  snapshotReplay: boolean;
  diffArena: boolean;
  roleLibrary: boolean;
  resumeTimeline: boolean;
}

/** 会话标题生成方式：program = 截取首条消息前 24 字；ai = 调用
 *  OpenAI 兼容接口生成短标题（失败自动回退截取式）。 */
export interface TitleGenSettings {
  mode: 'program' | 'ai';
  /** OpenAI 兼容 API base，如 https://api.openai.com/v1。 */
  baseUrl: string;
  /** 密钥随 settings 同步仅供设置页编辑；实际请求只在主进程发起。 */
  apiKey: string;
  /** 模型名，如 gpt-4o-mini。 */
  model: string;
}

export interface AppSettings {
  /** 明暗模式：浅色（米色护眼）/ 白色（纯白中性）/ 深色 / 跟随系统（只解析出浅色/深色）。 */
  themeMode: ThemeMode;
  language: AppLanguage;
  /** 点击窗口关闭按钮时的行为（Windows）：'tray' = 缩到系统托盘（默认）/
   *  'quit' = 直接退出。非 Windows 平台不生效（保持直接关闭）。 */
  closeBehavior: 'quit' | 'tray';
  /** 文件夹选择器形态：'builtin'（应用内置，支持多选与购物车）/ 'native'（操作系统原生）。默认 'builtin'。 */
  folderPickerMode?: 'builtin' | 'native';
  /** 文件夹选择器起始位置。平台默认（Windows 'roots' 盘符列表，其余 'home' 主目录 ~）
   *  由主进程 migrate 在缺字段/脏值时回填（src/main/config/settings.ts 单一真源）。
   *  桌面内置选择器起点、原生对话框无记忆时的兜底、手机端浏览桌面目录的起点共用同一值。 */
  folderPickerStart: FolderPickerStart;
  defaultPermissionMode: PermissionMode;
  /** 新建会话的初始计划模式开关（true = Plan，false = Agent）—— 与
   *  SessionMeta.planMode 同构，随会话落盘。无真 plan 的引擎（适配器
   *  仅记账），后续移除该引擎，此处不做特判。 */
  defaultPlanMode: boolean;
  sendKey: 'enter' | 'ctrl-enter';
  /** 并行定时任务的派发并发窗口（同时在途目标数，1–20，缺省 5）；绑定目标
   *  总数不设限（串行/并行均不限），性能由该窗口保护。 */
  cronParallelConcurrency?: number;
  notifications: NotificationSettings;
  /** 回合级错误自动重试（无人值守档默认）。 */
  errorRetry: ErrorRetrySettings;
  /** 会话标题生成设置。 */
  titleGen: TitleGenSettings;
  workspaces: WorkspaceInfo[];
  /** 赛马默认配置（各角色引擎/模型/思考档 + 第三选手开关）。 */
  race: RaceSettings;
  /** opencode 隐藏模型黑名单（slug = providerID/modelID）。默认全显示，
   *  只影响本程序内的选择器/赛马配置展示 — 不写 opencode 配置文件。 */
  opencodeHiddenModels: string[];
  /** omp（「Oh My Pi」）隐藏模型黑名单（slug = provider/modelID）。
   *  默认全显示，只影响本程序内的选择器/赛马配置展示 — 不写 ~/.omp。
   *
   *  **两态语义**：`[]` = 「一个都不隐藏」≠「未配置」（与相邻 `builtinAgentSwitches`
   *  的「空 = 不注入」三态字段刻意相反，见 `@shared/remote` 的 `mergeHiddenModelsDelta`）。 */
  ompHiddenModels: string[];
  /** Pi 隐藏模型黑名单（slug = provider/modelID）。默认全显示，
   *  只影响本程序内的选择器/赛马配置展示 — 不写 ~/.pi。 */
  piHiddenModels: string[];
  /** 引擎选择列表的展示顺序（新建会话、侧栏快捷创建、切换引擎、
   *  赛马角色下拉统一生效）。缺失/非法项由读取端剔除并补全到末尾。 */
  engineOrder: EngineId[];
  /** Claude 额外 MCP 服务器配置文件路径（→ claude --mcp-config）。空 = 不传；
   *  无论如何 claude 自身的 ~/.claude MCP 仍自动加载，此项仅叠加额外服务器。 */
  claudeMcpConfig?: string;
  /** 允许 Claude 在会话中提议可复用技能（ProposeSkills）。默认关闭。
   *  开启后只在 spawn Claude Code 时注入上游要求的受控环境变量（不写 ~/.claude）；
   *  用户显式设置的同名 env 优先，仅对新会话/应用重启生效。 */
  claudeSkillProposals?: boolean;
  /** 打开未信任项目/工作区时自动信任（默认关 = 弹确认框询问）：开启后
   *  卡口静默写入信任记录并同步各引擎原生状态（kimi/codex/claude），不再打断。 */
  workspaceAutoTrust: boolean;
  /** worktree 合流的 AI 指令模板覆盖（空/缺省 = 内置模板）：
   *  commit = 脏阻断「让 AI 提交」；conflictResolve = 冲突「让 AI 解决」。
   *  占位符：commit 支持 {path}；conflictResolve 支持 {path}/{branch}/{baseBranch}/{files}。 */
  worktreePrompts?: { commit?: string; conflictResolve?: string };
  /** Claude 自定义启动命令/路径（空 = 自动探测 npm/native/PATH）。
   *  可填完整路径（cli.js/.cmd/.exe）或 PATH 上的命令名（如 cc）；
   *  不支持 shell 别名（Set-Alias/alias 非可执行文件，spawn 无法解析）。 */
  claudeCliPath?: string;
  antigravityCliPath?: string;
  antigravityAutoSwitch?: boolean;
  antigravityWarmup?: import('../antigravityWarmup').AntigravityWarmupSettings;
  /** DSH CLI 路径覆盖（空 = 自动探测 PATH 上的 dsh / 源码树）。 */
  dshCliPath?: string;
  /** Pi CLI 显式路径覆盖（空 = 自动解析：npm 全局包 → PATH）。 */
  piCliPath?: string;
  /** DSH 源码树目录（从源码运行的开发形态）：目录下存在 apps/cli/src/bin.ts 时
   *  经 `node --import tsx/esm <dir>/apps/cli/src/bin.ts --profile web` 启动。
   *  空 = 不使用源码树。 */
  dshSourceDir?: string;
  /** 引擎 CLI 检查更新与升级使用的独立 npm registry（空串 = 跟随 npm 自身配置 / npmrc）。
   *  只接受 `http(s)://...`（剥尾斜杠）；非法输入收敛为 `''`。 */
  engineUpdateRegistry?: string;
  /** 回合活性看门狗（分钟，全引擎）：回合内连续 N 分钟零协议事件判僵死，
   *  先 interrupt/abort 唤回、唤不回杀进程（下次提问自动重开/续接，上下文不丢）。
   *  活跃长回合不触发（任何协议事件都重置计时）；0 = 关闭。默认 30。 */
  engineTurnTimeoutMin: number;
  /** 运行期 wire 采集（默认关）：开启后把最近 N 帧脱敏协议帧留在内存，随「导出会话日志」
   *  一并带走，用于现场诊断引擎升级问题。`CS_WIRE_RUNTIME=1` 也会强制开启（排障用）。 */
  engineWireRuntime?: boolean;
  /** 飞行记录仪开关（undefined = 观察期版本与开发构建默认开；false = 强制关闭；true = 强制开启）。 */
  flightRecorder?: boolean;
  /** Browser use 设置组（默认关）：受管 Chrome（独立 user-data-dir）+
   *  浏览器工具以 MCP server 形式喂给各引擎；UI 入口按 enabled 显隐。
   *  agentTabs / devtoolsReadPolicy 为 builtin 模式能力级开关。 */
  browserUse: BrowserUseSettings;
  /** Computer use 全局开关（默认关）：UIA 侧车 + SendInput 桌面操作 +
   *  桌面工具以 MCP server 形式喂给各引擎；写动作逐次审批、锁屏拒绝由该模块自带。 */
  computerUse: boolean;
  /** Computer use 操作模式：foreground = 激活窗口 + 真实键鼠注入（现状默认）；
   *  background = 不移动鼠标、不抢占焦点，经 UIA 模式与窗口消息投递动作。新会话生效。 */
  computerUseMode: ComputerUseMode;
  /** 屏幕边缘发光指示范围（默认 computer = 仅桌面控制时亮）：browser / computer use
   *  工具执行期间程序窗口四周的品牌色光晕，可按控制来源单独关闭。 */
  controlGlow: ControlGlowScope;
  /** 桌面萌宠显示模式（overlay 置顶覆盖 / desktop 仅桌面 / off 关闭）。 */
  pet: PetMode;
  /** 萌宠窗上次拖动/吸附的位置（绝对屏幕坐标；undefined = 用默认右下角）。 */
  petPos?: { x: number; y: number };
  /** 文档附件处理策略（能力判定 + 用户覆盖 + 失败负缓存）。 */
  documentAttachments: DocumentAttachmentSettings;
  /** 内置浏览器（WebContentsView dock + 页面批注）设置组（§11 设置页「浏览器」分类）。 */
  browser: WebBrowserSettings;
  /** 敏感目录权限控制表：命中规则的编辑/删除按 effect 处理（deny 直接拒绝 /
   *  approve 强制人工审批）。作用于面板写文件、computer use 文件/Shell 工具
   *  与引擎审批请求中可解析出目标路径的编辑/删除。 */
  fsGuard: FsGuardRule[];
  /** 影子 git 容量闸门：cwd 为盘根或工作树超阈值时拒用影子 git（变更回退
   *  底座失效、任务照跑，会话内公告告知），防整盘 cwd 把 userData 所在盘塞满。 */
  shadowGit: ShadowGitSettings;
  /** 硬件高负载提醒阈值（CPU/内存占用百分比 + 持续秒数）；设置页「通用」可调。 */
  deviceMonitor: DeviceMonitorSettings;
  /** 每引擎新会话默认（模型/思考深度）。空字段 = 跟随引擎自身配置默认；
   *  只影响新建会话 —— 历史对话继续使用会话里已选过的配置。 */
  engineDefaults?: PartialEngineMap<EngineDefaults>;
  /** 详细过程（CLI 风格）· 桌面：按引擎；true = 过程默认展开。缺省 = 标准折叠。
   *  语义见 `@shared/transcriptFold`（折叠默认值唯一真源）；这是显示偏好，
   *  历史会话也立即生效，故**不进** `engineDefaults`（那张卡只影响新会话）。 */
  verboseTranscript?: PartialEngineMap<boolean>;
  /** 详细过程（CLI 风格）· 手机端独立开关：按引擎。缺省 = 标准折叠。
   *  手机端单独编辑，与桌面互不覆盖；`undefined`（旧宿主）与 `{}` 语义不同：
   *  前者 = 桌面版本旧、不支持该功能，手机端据此隐藏整卡。 */
  mobileVerboseTranscript?: PartialEngineMap<boolean>;
  /** 子代理角色表（每引擎自定义 Task/SpawnAgent/task 角色）。 */
  subagentRoles: PartialEngineMap<SubagentRole[]>;
  /** kimi KAP 统一子代理模型（全局作用域；model='inherit' = 未启用）。 */
  kimiSubagentModel?: { model: string; force: boolean };
  /** 引擎内置代理的「引擎侧开关」启用集（键形如 `claude:Explore`，见
   *  `ENGINE_BUILTIN_AGENTS[*].escapeEnv`）：进程级 env 注入，只影响本应用启动的
   *  引擎进程，永不改写用户配置；空/缺省 = 一切照引擎原样。 */
  builtinAgentSwitches?: string[];
  /** 引擎内置代理的「同名接管」启用集（键形如 `claude:Explore`）：把来源角色的
   *  定义与模型顶到引擎原生 agent 名上注册（见 `ENGINE_BUILTIN_AGENTS[*].takeover`）。
   *  默认关闭；接管后引擎原护栏/隔离不再生效，代价在设置页逐条明示。 */
  builtinAgentTakeovers?: string[];

  /** MCP 服务器注册表（统一扩展管理 SSOT）：buildAdapter 每会话投影注入，
   *  注册表变更对进行中会话不生效（UI 明示「新会话生效」，不做热重载）；
   *  永不改写引擎配置文件。 */
  mcpServers: McpServerEntry[];
  /** 托管 skill 注册表（userData/skills/<name> + projections 投影清单）。 */
  skills: ManagedSkillEntry[];
  /** 用户自定义模型费率覆盖（费用估算最高优先级来源，覆盖内置表与
   *  models.dev 在线条目；设置页「费率」编辑，空 = 无覆盖）。
   *  每条自带 currency 原币，未填 = usd。 */
  userPricing: PricingEntry[];
  /** 用户排除的内置/在线模型费率 key（设置页删除来源行）：被排除行不参与
   *  费率表与费用估算；若同一模型存在用户自定义覆盖，则覆盖优先并复活。 */
  pricingExcluded: string[];
  /** 用量汇总显示币种（费率表本身按各行原币展示；汇总费用按此换算）。 */
  displayCurrency: 'usd' | 'cny';
  /** 人民币汇率：1 USD = N CNY（CNY 原币模型折算 USD 与汇总显示共用，默认 7.2）。 */
  cnyRate: number;
  /** 用量统计按渠道自动合并模型（设置 → 费率；默认关）。
   *  开启后 `usageStats` / `sessionUsageCost` 的 byModel 行按 channel+family 合并；
   *  关闭时输出与历史逐字段一致（不写 unpriced/costPartial 新字段）。 */
  usageGrouping: UsageGroupingSettings;
  /** MCP 管理器 feature flag（默认开）：关闭 = 注册表条目不参与投影
   *  （browser/computer 内置链路与 claudeMcpConfig 遗留合并不受影响）。 */
  mcpManager: boolean;
  /** skill 管理器 feature flag（默认开）：关闭 = 不执行投影/清理写操作，
   *  已存在的投影保持原状（回滚路径：开 flag 后一键清理）。 */
  skillManager: boolean;
  /** [P1-1.1] Quick Open 全局检索（默认关）：Ctrl/Cmd+P 弹层，fuse.js 模糊匹配
   *  会话标题/文件名/agent 名/命令；索引超限时 100ms 防抖 + 后台预建。关 flag 即回退现有面板。 */
  quickOpen: boolean;
  /** Quick Open 检索索引上限（会话/条目数）；超过该值索引后台预建 + 100ms 防抖。 */
  quickOpenIndexLimit: number;
  /** [P1-1.2] AI Vault 会话历史库 + 续跑（默认关）：后台 lazy 扫描 codex/claude/kimi/
   *  opencode 会话 jsonl → 本地索引，新增历史会话可检索命中并可一键续接；
   *  启动不被扫描阻塞；索引可增量重建；模块独立、关闭即退化。 */
  aiVault: boolean;
  /** [P2-2.1] Budget Guard 成本预算熔断（默认关）：赛事/Mission 级 USD 上限，超阈值热切
   *  降档（强制 plan），估算 ±20% 标注；可关闭，不影响未设限会话。 */
  budgetGuard: boolean;
  /** [P2-2.2] CyberSlots CLI 最小集（默认关）：`race start` / `session new` / `mission list` /
   *  `cron run` 等最小子命令经收件箱驱动主程序；GUI 行为不变，CLI 为可选入口整体可关。 */
  cliEnabled: boolean;
  /** [P2-2.3] 外部触发 external-job-mappers（默认关）：webhook / 文件 watch / 自定义 HTTP
   *  触发已配置赛马/Mission；严格鉴权、默认 dry-run，关闭即断网降级。 */
  externalTriggers: boolean;
  /** [P2-2.4] 通知聚合 / 未读中心（默认关）：任务类通知 + 完成/提问聚合页，点击定位会话；
   *  可关闭聚合只保留桌面通知。 */
  notifyCenter: boolean;
  /** [P2-2.5] Agent 状态感知 / AI 合成标题增强（默认关）：引擎不可实时感知时展示稳定状态
   *  摘要与工作指示（各引擎薄封装）；不改变引擎侧行为。 */
  agentStatus: boolean;
  /** 新用户首启引导已完成标记（默认 false）：启动后按「未完成 && 无任何历史
   *  会话」判定弹出欢迎层（引擎就绪检查 + 能力速览），完成/跳过即置 true
   *  永不再自动弹 —— 老用户升级必有会话，天然免打扰。「关于」页可重放。 */
  onboardingCompleted?: boolean;
  /** 程序日志保留时长（天）：早于该时长的 main-/renderer- 分片在启动与
   *  设置变更时自动清理，避免占用过多磁盘空间。默认 14，范围 1–365。 */
  logRetentionDays: number;
  /** AI 回答中代码块自动折叠的行数阈值：代码超过该行数时默认折叠；0 = 不折叠。默认 20。 */
  codeCollapseThreshold: number;
  /** HTML 实时预览总开关（默认 true）：AI 输出 html 代码块时渲染为沙箱预览，
   *  隔离于应用源（不透明源 + CSP 白名单），可随时切回源码。
   *  违规点：预览文档只经 cs-preview:// 协议（桌面）或 sandbox srcdoc（移动）喂入，
   *  永不加 allow-same-origin，永远读不到宿主 localStorage / window.cyberslots。 */
  htmlPreviewEnabled: boolean;
  /** 预览默认允许外部资源（https 图片/脚本/样式/请求，默认 false）。
   *  仅放行 https:，http:/局域网地址永不放行；检测到外链时卡片另有一次性放行入口。 */
  htmlPreviewExternalResources: boolean;
  /** 手机端整段加载延迟阈值（ms）：RTT <= 该值时进入会话一次性全量加载；默认 200，范围 50-2000。 */
  fullLoadRttMs?: number;
  /** 右侧辅助面板全局默认宽度（px）：为未单独拖拽调宽的对话提供初始宽度
   *  （对话内左缘拖拽仅持久化到该对话，双击把手恢复此默认）。默认 800，范围 200–1140（渲染层再按窗口宽动态钳制）。 */
  panelDefaultWidth: number;
  /** 双端 Composer 动作位置偏好（设备 × 引擎稀疏；缺省 = 各平台默认位置）。
   *  `mobileActiveShortcuts` 为移动端设置级开关，与位置档案同存。 */
  composerLayout?: ComposerLayout;
  /** 打开文件预览/diff 时文件树收窄到的宽度（px）。默认 240，范围 180–320。 */
  treeMiniWidth: number;
  /** 远程控制（手机 PWA 经自建 relay 访问本机；docs/远程控制实施规格.md）。
   *  undefined = 从未启用。磁盘永不落明文 deviceToken / hostSecret：
   *  devices 只存 tokenHash，hostSecret 走 safeStorage 加密（hostSecretEncrypted）。 */
  remote?: RemoteSettings;
  /** 主窗口上次正常尺寸/位置（undefined = 首启用默认）。 */
  windowBounds?: WindowBounds;
  /** 全局界面缩放（Ctrl/Cmd +/-/0 调整；undefined = 100%）。 */
  zoomFactor?: number;
  /** 开机自启（仅打包后的 Windows/macOS/Linux 生效）。 */
  openAtLogin?: boolean;
  /** 系统右键菜单「通过 CyberSlots 打开」偏好状态（Windows 资源管理器 / Linux 文件管理器，
   *  真源分别是注册表与文件管理器动作文件；本字段只是用户意图，如实回显以实测状态为准）。 */
  contextMenuEnabled?: boolean;
  /** 语音转文字（STT / Voice Input）配置。 */
  stt?: STTSettings;
  /** 跨引擎子代理（cyberslots-agents MCP）开关、Auto-Return 与超时设置。 */
  xagent?: XAgentSettings;
  /** 对话间互读与委派（SessionLink / cyberslots-sessions MCP）开关与环路保护配额。 */
  sessionLink?: SessionLinkSettings;
}

/** 已配对设备的对外视图（设置页/状态推送；永不携带 tokenHash）。 */
export interface PairedDevicePublic {
  deviceId: string;
  deviceName: string;
  pairedAt: number;
  lastSeenAt: number;
}

/** settings.json 内持久化形态；tokenHash 永不外传，明文 token 永不落盘。 */
export interface RemoteDeviceRecord extends PairedDevicePublic {
  /** sha256(deviceToken) hex */
  tokenHash: string;
}

export type RemoteProviderOptionValue = string | number | boolean;

/** 单个远程传输通道的持久化设置条目（用于 settings.remote.providers 按通道 id 索引）。 */
export interface RemoteProviderSetting {
  enabled?: boolean;
  options?: Record<string, RemoteProviderOptionValue>;
}

/** 远程控制设置组（settings.remote）。 */
export interface RemoteSettings {
  enabled: boolean;
  /** 仅 wss://（生产）或 ws://（本机调试）；path 建议 /ws。 */
  relayUrl: string;
  /** 额外中继地址（多归 multi-homing）：桌面同时连接 relayUrl + 本列表全部地址；
   *  手机端经配对码/auth 响应获得候选列表，可手动切换（如家中局域网 relay / 外出 VPS relay）。 */
  relayExtraUrls?: string[];
  /** 可扩展传输通道配置映射（按通道 id 索引；新增通道写这里，无需再向顶层平铺字段）。 */
  providers?: Record<string, RemoteProviderSetting>;
  /** 兼容旧版：应用内置局域网中继开关（新写入与读取经 @shared/remote 的 isRemoteProviderEnabled 对齐）。 */
  lanRelayEnabled?: boolean;
  /** 兼容旧版：Tailscale Serve 免费加密通道开关（新写入与读取经 @shared/remote 的 isRemoteProviderEnabled 对齐）。 */
  tailscaleRelayEnabled?: boolean;
  /** 本机在 relay 侧的标识（首次启用 randomUUID()，非秘密；注册权在 hostSecret）。 */
  hostId: string;
  /** Electron safeStorage 加密后的 base64；解密失败 = 远程拒绝启用（fail closed）。 */
  hostSecretEncrypted: string;
  devices: RemoteDeviceRecord[];
  /** 设备信任窗口（小时）：距 lastSeenAt 超过该值后 device token 自动失效。 */
  deviceTrustHours: number;
  /** 手机端首选主题（dark 深色 | light 浅色纯白 | system 跟随系统；缺省 = dark）。 */
  mobileTheme?: 'dark' | 'light' | 'system';
  /** 手机端首选语言（zh 简体中文 | en English | auto 跟随系统/桌面；缺省 = zh）。 */
  mobileLanguage?: 'zh' | 'en' | 'auto';
  /** 手机画面观测的触控接管配置（口令只存 salt+hash；桌面设置页独占管理，远程
   *  settings.update 白名单不放行本组字段 —— 桌面是信任根）。 */
  screencastInput?: RemoteScreencastInputSettings;
}

/** 手机触控接管配置（settings.remote.screencastInput）。 */
export interface RemoteScreencastInputSettings {
  /** 触控接管总开关（缺省 true；false = 全源禁止 screencast.input）。 */
  enabled?: boolean;
  /** 口令盐（hex 16 字节）与 sha256(salt+pin) hex；二者同生同灭。 */
  pinSalt?: string;
  pinHash?: string;
  /** 放行有效期（分钟，固定窗口不滑动），5–480，缺省 30。 */
  ttlMin?: number;
  /** 日常浏览器（真实 profile）接管档位：off = 禁止；pin = 口令放行（缺省）。 */
  everyday?: 'off' | 'pin';
  /** 桌面键鼠接管档位：off = 禁止；pin = 口令放行（缺省）。 */
  computer?: 'off' | 'pin';
}

