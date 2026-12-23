/** 引擎标识、能力开关、子代理、切换预检、目录快照与 CLI 版本类型。 */

import { engineManifest, mapEngineManifests } from '../engines';

// `omp` =「Oh My Pi」（协议壳 `omp --mode rpc-ui`），是 oh-my-pi 唯一的接入形态。
// id 永久稳定（进会话元数据/设置/赛马角色/远端协议）。2026-10-21 由 `omp-rpc` 正名而来
// —— 旧值只作为**存量数据/旧客户端**的兼容别名存在（`LEGACY_ENGINE_ID_OMP_RPC`），
// 新代码一律不再产出。
export type EngineId = 'kimi' | 'codex' | 'opencode' | 'omp' | 'antigravity' | 'claude' | 'dsh' | 'pi';

export type EngineMap<T> = Record<EngineId, T>;

export type PartialEngineMap<T> = Partial<Record<EngineId, T>>;

/** 引擎运行态进程归属：区分随会话子进程同死的本地子进程与跨会话共享服务端（opencode）。 */
export type EngineProcessOwnership = 'local-child' | 'shared-server';

export const ENGINE_PROCESS_OWNERSHIP = {
  kimi: 'local-child',
  codex: 'local-child',
  opencode: 'shared-server',
  omp: 'local-child',
  antigravity: 'local-child',
  claude: 'local-child',
  dsh: 'local-child',
  pi: 'local-child',
} as const satisfies Record<EngineId, EngineProcessOwnership>;

/** Codex multi-agent 运行时版本（resolveCodexMultiAgentVersion 的三态结果）。 */
export type CodexMultiAgentVersion = 'v2' | 'v1' | 'off';

/** 自定义子代理角色定义（跨引擎通用；prompt 对 kimi 等无定义层的引擎忽略）。 */
export interface SubagentRole {
  /** agent 键名；claude Task subagent_type / codex agent role 等。 */
  slug: string;
  displayName: string;
  icon?: string;
  /** 何时使用 —— 会进入主模型工具目录（Claude AgentDefinition.description）。 */
  description: string;
  prompt: string;
  /** 工具白名单；空/缺省 = 继承父线程全部工具。 */
  tools?: string[];
  /** 'inherit' 或引擎模型值域内的别名/ID。 */
  model: string;
}

/** 合并会话覆盖后的最终下发形态。model=undefined 表示 inherit。 */
export interface ResolvedSubagentDef {
  slug: string;
  description: string;
  prompt?: string;
  tools?: string[];
  model?: string;
}

/** 子代理配置的「生效进度」投影（主进程 → 渲染层）。
 *  codex/omp（spawn 级配置）改动后要挂起引擎进程才会生效：空闲即挂起（静默），
 *  在执行中则排队等收尾。渲染层据此显示一行状态，不做状态机、不给用户选择。
 *  hotApply 引擎（claude 回合边界自会下发）不入此通道；全局作用域引擎（opencode/kimi）等该引擎全部空闲后重启共享 server。 */
export interface SubagentApplyStatus {
  engine: EngineId;
  /** 仍在执行中、挂起后尚未让配置生效的会话数。0 = 已生效。 */
  pending: number;
  /** 共享 server 引擎「写不进对方进程」/「清不掉残留」时：
   *  pending 已清零但**并未应用**，渲染层据此改提示、且绝不弹「已生效」。 */
  degraded?: boolean;
  /** 降级成因（两端据此给不同文案，绝不笼统说「未应用」）：
   *  - external：kimi 复用了用户自跑的 web 实例，配置根本写不进去；
   *  - residual：用户改回「跟随引擎默认」，但引擎侧残留的 [secondary_model] 删不掉
   *    （POST /config 是 merge 语义），子代理仍绑定残留模型 —— 显示≠实际的现场。 */
  degradedReason?: 'external' | 'residual';
  /** 最近一次下发的证据档（ack = 引擎回执 / assumed = 未回执或被拒，只算已投递）：
   *  两端据此区分「确认生效」与「按投递处理」，绝不把投递当生效。 */
  evidence?: 'ack' | 'assumed';
  /** 最近一次在途变更因回合前恢复为原值而撤回（引擎未发生重启切换）：
   *  pending 归零时不得误播「已应用/已重启」，但保留既有 evidence 语义。 */
  reverted?: boolean;
}

/** 子代理过程流的一段（子代理自己的「对话」，展开后按主对话同款管线渲染）。
 *  与 SubagentProgressEvent 的区别：这条带**内容负载**（思考/正文全文、工具入参、
 *  工具结果），能还原成 UnifiedMessage 子集喂 buildStream/foldFinishedTurns；
 *  SubagentProgressEvent 只是卡面进度行摘要（仍是 progress.line 的数据源）。
 *
 *  seq 单调递增：适配层每次 emit 带的是**增量**（同 seq 反复出现 = 同一段的
 *  累加/更新），渲染层 foldMessage 按 seq 合并去重 —— 避免每次全量重发整个
 *  转录（那是 O(n²) 的 IPC 与落盘开销）。 */
export interface SubagentTranscriptEntry {
  /** 单调递增序号，同一段的更新复用同一 seq。批量派发的一张卡内，各成员用互不重叠
   *  的 seq 段（适配器按成员序号分配 `seqBase`），合并侧只认 seq 唯一性。 */
  seq: number;
  /** `notice` = 子代理自身压缩/告警等系统行；`user` = 父代理跨波次续跑追问指令（均不并入相邻气泡）。 */
  kind: 'text' | 'think' | 'tool_call' | 'tool_result' | 'notice' | 'user';
  /** text/think = 正文全文（适配层每次发该条目**当前完整正文**，非 delta ——
   *  渲染层整体替换，丢帧不会永久损坏文本）；tool_call = **展示目标**（命令原文 /
   *  文件路径 / 搜索 pattern；缺省退到工具名，见 `subagentTranscript.titleOf`）。 */
  text?: string;
  /** tool_call 的入参 JSON 原文（截断见各适配层）。 */
  input?: string;
  /** tool_result 的结果正文。 */
  output?: string;
  /** tool_call/tool_result 的引擎侧调用 id —— 与 tool_result 配对成完整工具卡。 */
  toolCallId?: string;
  /** tool_call 的工具类别（映射 ToolCallContent.toolKind 的同一枚举口径）。 */
  toolKind?: string;
  /** tool_call 的**引擎原始工具名**（`bash` / `read` / `grep`…）。渲染层据它选动词与
   *  卡片形态；`text` 承载展示目标（命令 / 路径），两者不可互相顶替。
   *  旧数据无此字段时由 `text` 兜底（历史 omp 曾把二者混用）。 */
  toolName?: string;
  /** tool_call 的执行中增量输出标记：true 时即使已有 `output` 也仍是进行中；
   *  终态 `tool_result` 到达或转录关闭（`closed`）后按结果判 completed/failed。 */
  streaming?: boolean;
  /** `notice` 条目的严重级别（渲染层用于着色/图标；缺省 info）。 */
  noticeLevel?: 'info' | 'warning' | 'error';
  /** tool_call 的受影响文件路径（与 UnifiedMessage.locations 同口径）。 */
  locations?: string[];
  /** tool_call 的结构化文件 diff（供 EditCard 行数统计与内联 DiffView）。 */
  diff?: { path: string; oldText?: string; newText?: string };
  /** tool_call 的 unified diff patch 原文（供 EditCard PatchView 与多块编辑）。 */
  patch?: string;
  /** 文件变更性质（仅在引擎显式上报时写入，禁止兜底伪造 `'modify'`，契约 110）。 */
  changeKind?: 'add' | 'modify' | 'delete';
  /** 编辑新增/删除行数（仅在引擎显式上报时写入）。 */
  additions?: number;
  deletions?: number;
  ok?: boolean;
  ts: number;
}

/** 子代理任务卡的过程事件（主进程环形缓冲，随 progress 下发）。 */
export interface SubagentProgressEvent {
  kind: 'text' | 'think' | 'tool_call' | 'tool_result';
  title: string;
  detail?: string;
  ts: number;
}

/** Omp 运行时扩展 provider 名单 —— 命中表示引擎启动后才被发现、目录默认不展示；
 *  选到该 provider 的模型时引擎需 respawn 去 --no-extensions。详见 §4.17。 */
export const OMP_RUNTIME_PROVIDERS: readonly string[] = ['codebuddy'];

/** oh-my-pi 的基础思考档 —— 精细档由模型目录 thinking[] 扩展（值域随模型变化）。
 *  桌面 effort 解析、远端目录水合、手机端兜底共用此单一真源。 */
export const OMP_BASE_EFFORTS: string[] = ['off', 'auto'];

/** 引擎展示名 — 派生自 `@shared/engines` manifest（唯一真源）。 */
export const ENGINE_LABELS: EngineMap<string> = mapEngineManifests((m) => m.label);

/** 引擎短名（空间敏感位）— 派生自 `@shared/engines` manifest（唯一真源）。 */
export const ENGINE_SHORT_LABELS: EngineMap<string> = mapEngineManifests((m) => m.shortLabel);

/** 已退役的引擎 id：2026-10-21 引擎正名 `omp-rpc` → `omp`（oh-my-pi 只剩一条协议壳）。
 *  **只用于兼容存量数据与旧客户端载荷**（会话元数据/设置/定时任务/赛马/远端协议），
 *  新代码一律用 {@link EngineId} 产出。 */
export const LEGACY_ENGINE_ID_OMP_RPC = 'omp-rpc';

/** 退役的**持久化/协议键名**（JSON 字段，不是引擎 id —— 旧键是驼峰形态）：
 *  `omp-rpc` 时代的隐藏模型黑名单，仅用于兼容旧设置文件/旧手机端。 */
export const LEGACY_OMP_RPC_HIDDEN_MODELS_KEY = 'ompRpcHiddenModels';

/** 引擎 id 归一：退役 id → 当前 id；**其余原样返回**（不做白名单校验）。
 *  用于「后面还有校验/已知合法」的边界（如 RPC 入参的 `as EngineId` 位置），
 *  保证旧客户端载荷不会在深水区才炸。 */
export function coerceEngineId(value: string): EngineId {
  return (value === LEGACY_ENGINE_ID_OMP_RPC ? 'omp' : value) as EngineId;
}

/** 引擎 id 归一 + 校验（兼容边界唯一入口）：旧 id → 当前 id；非法值返回 undefined。
 *  存量文件由各自迁移处理（sessions/settings/cron/races）；此函数给**外部载荷**
 *  （旧手机端 PWA、手编 IPC/RPC 请求）兜底 —— 升级后旧键不得静默落空。 */
export function normalizeEngineId(value: unknown): EngineId | undefined {
  if (typeof value !== 'string') return undefined;
  const id = coerceEngineId(value);
  return Object.hasOwn(ENGINE_LABELS, id) ? id : undefined;
}

/** 是否为**当前仍在册**的引擎 id（旧 id 归一后判定；未知 / 已退役 id 为 false）。
 *  展示层用它过滤宿主投影的引擎列表：退役引擎的字形与展示名已同批删除，只剩
 *  「原始 id + 空白图标」两处幽灵。 */
export const isKnownEngineId = (value: unknown): boolean => normalizeEngineId(value) !== undefined;

/** 展示层引擎列表收敛：归一旧 id、丢弃未知（含已退役）id、保序去重。
 *
 *  为什么需要：手机 PWA 与桌面宿主是**两套独立部署物**（滚动升级）。旧宿主仍会在
 *  `engine.listAvailable` / `settings.engineOrder` 里投影已退役引擎 id；新客户端直接渲染
 *  只会画出「空白图标 + 原始 id」。桌面端 `useEngineOrder` 早已按已知集合收敛，本函数
 *  给手机端同一口径（契约 447 引擎退役收口）。**只收敛展示，不改 wire / 持久化原值。** */
export function filterKnownEngineIds(ids: readonly unknown[]): EngineId[] {
  const out: EngineId[] = [];
  for (const raw of ids) {
    const id = normalizeEngineId(raw);
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

/** 引擎展示名（**别名安全**）：先把退役 id 归一为当前 id 再查表，未知 id 原样返回。
 *
 *  为什么需要：手机 PWA 与桌面宿主是**两套独立部署物**（滚动升级）。新手机端先上线、
 *  桌面宿主仍是旧版时，宿主仍会发 `omp-rpc`；直接 `ENGINE_LABELS[id]` 会落空成原始
 *  字符串（选引擎条显示 "omp-rpc"）、`EngineIcon` 也没有字形（图标消失）。这里只做
 *  **展示层**归一 —— wire 上的 id 仍用宿主给的原值，新建会话/切引擎不受影响。 */
export function engineDisplayLabel(id: string, opts?: { short?: boolean }): string {
  const key = coerceEngineId(id);
  return opts?.short ? ENGINE_SHORT_LABELS[key] ?? key : ENGINE_LABELS[key] ?? key;
}

/** 获取引擎展示名：opts.short 为 true 时取短名（DSH），默认取全称（DeepSeek Harness）。 */
export function engineLabel(id: EngineId, opts?: { short?: boolean }): string {
  return engineDisplayLabel(id, opts);
}

/** browser/computer 工具（每会话 MCP 注入）的引擎支持矩阵 —— 与主进程
 *  SessionManager.buildAdapter 的 logDegraded 分支保持同步：kimi 走唯一的 KAP
 *  通道，无注入面；opencode 与 dsh 均已接入共享宿主 MCP 网关与会话级路由。
 *  注意：此矩阵只管 cyberslots 自家工具的挂载——引擎自身配置文件
 * （mcp.json / ~/.codex / opencode.json / ~/.dsh）里的 MCP 由引擎自己加载，不受影响。 */
export type McpToolSupport = 'supported' | 'unsupported';

export const MCP_TOOL_SUPPORT: EngineMap<McpToolSupport> = mapEngineManifests((m) => m.mcpToolSupport);

/** 引擎是否支持 Plan 模式独立开关（派生自 `@shared/engines` manifest）。 */
export const PLAN_MODE_SUPPORT: EngineMap<boolean> = mapEngineManifests((m) => m.planModeSupport);

/**
 * 按会话实际形态判定 Plan 开关是否可用 —— dsh 下收看 preset，其余引擎恒用矩阵。
 * @param engine 会话引擎。
 * @param agentPreset dsh 会话的 agent preset。**必填**（可显式传 `undefined`）。
 */
export function planModeSupported(engine: EngineId, agentPreset: string | undefined): boolean {
  const m = engineManifest(engine);
  return m?.planModeWithPreset?.(agentPreset) ?? m?.planModeSupport ?? false;
}

/** 引擎是否**设有 Plan 轴**（引擎级轴可见性，不看会话 preset）。 */
export function planModeEngineSupported(engine: EngineId): boolean {
  const m = engineManifest(engine);
  return Boolean(m?.planModeWithPreset) || (m?.planModeSupport ?? false);
}

export interface ModelInfo {
  /** Alias used to select the model (config.toml alias / catalog id). */
  id: string;
  name: string;
  provider: string;
  engine: EngineId;
  maxContextSize?: number;
  /** Thinking/reasoning levels this model supports (empty = none). */
  thinkingLevels?: string[];
}

/** 切引擎的上下文交接模式（**统一策略：能无损则无损，装不下则 keep-prose**）。
 *  - full：全量重放（缺省，信息无损 —— IR 全量文本化后注入目标引擎）；
 *  - keep-prose：**唯一的有损档**（装不下时用）。正文与每条工具调用的标题行全留、
 *    子代理/任务卡结论**豁免切点永远保留**，只把**工具输出正文**按目标可用窗口从新往旧
 *    回填（切点由 serializeHistoryFitted 自动算出；丢的是早期「那一步的原文」，命令行、
 *    改了哪些文件、±行数都还在）。
 *
 *  2026-09-27 用户口径：各位置（切引擎 / 自动任务 / fork）策略一律如此；原先的
 *  `{ mode:'recent'; turns }`（只带最近 N 轮）**已删除** —— 它会整轮丢弃正文，与本口径冲突。 */
export type EngineSwitchHandover = { mode: 'full' } | { mode: 'keep-prose' };

/** 交接口径的**值域**（单一真源）：`EngineSwitchHandover`、会话切换回执
 *  （`EngineHandoverReceipt`）、cron 运行台账（`CronRunItem.handover`）与手机端协议
 *  镜像四处共用。分开各写一份的后果是加档只加一半 —— 台账收到 'keep-prose' 却按
 *  'full' 展示、手机端旧枚举把真档位当脏值丢掉，这类分叉在产物里只表现为「数字对不上」。
 *  **历史值 `'recent'`**：旧持久化台账里可能仍有（`cron-runs.json`），展示侧须有「旧档」
 *  兜底文案，不得让它落进 else 被报成 keep-prose。 */
export type EngineSwitchHandoverMode = 'full' | 'keep-prose';

/** 「正文全留、工具输出按预算回填」档的预检测算（EngineSwitchPlan.keepProseFit）。
 *  **与实际生成的种子同源**：预检与 fork 都调 fitHandoverHistoryForWindow（按内容密度推导
 *  字符预算并在渲染后复核 token 上限），所以框里显示的数字就是切完真正带过去的量 ——
 *  两处各算一次正是「预检说装得下、实际发不出去」的成因。 */
export interface EngineSwitchFit {
  /** 该档种子字符数。 */
  seedChars: number;
  /** 该档种子按内容密度估算的 token 数（供双端准确展示占比；老服务端缺席时 UI 回落 seedChars）。 */
  estTokens?: number;
  /** 该档实际使用的字符预算（窗口已知时按内容密度推导并受物理上限钳制；窗口未知时为 40k 声明地板）。
   *  UI 必须在窗口未知时披露「这是保守声明值，不是目标窗口容量」。 */
  budgetChars: number;
  /** 保留完整输出 / 只剩标题行（+ 改动标记）的工具调用条数。只数实际渲染的轮次。 */
  keptToolOutputs: number;
  droppedToolOutputs: number;
  /** 连正文都被整轮省略的轮数（这一档的定义是正文全留，故正常为 0；
   *  仅在正文本身超预算时才 > 0）。 */
  droppedTurns: number;
  /** 其中**子代理/任务卡**的输出（豁免切点、永远保留）张数 —— keptToolOutputs 的子集。
   *  单列是因为它是本档「信息密度最高的那部分一定在场」的凭据：用户据此判断这次
   *  交接有没有把「另一条会话的结论」带过去。 */
  keptSubagentOutputs: number;
  /** `keptToolOutputs` 中由 `content.diff` 合成紧凑 unified diff 的编辑卡条数（老主进程缺席时按 0）。 */
  compactedDiffOutputs?: number;
  /** 轮内尾部硬截断（正文自身超窗的极端情形）。 */
  truncated: boolean;
}

/** 切引擎调用选项（桌面 IPC 与 cron 共用）。handover 缺省 = full。 */
export interface EngineSwitchOptions {
  modelId?: string;
  effort?: string;
  /** 目标为 dsh 时的 agent preset（如 'standard'/'minimal'）。缺省 → 目标引擎
   *  配置默认（跨引擎）或源会话值（同引擎续聊）→ 再由 dsh 侧默认兜底。 */
  agentPreset?: string;
  handover?: EngineSwitchHandover;
}

/** 切引擎预检结果：纯测量，无任何副作用（不建会话、不建 worktree、不写盘）。
 *  双端据此决定「直接切 / 切后提示 / 先让用户决策」—— 测量与决策分离，
 *  保证「不替用户做有损选择」且拒绝永远发生在产生副作用之前。 */
export interface EngineSwitchPlan {
  /** 测量值：ok=装得下或可走原生交接；tight=文本种子装得下但占比偏高；
   *  over=装不下**可用窗口**（窗口扣除引擎开销预留，见 SEED_RESERVE_RATIO）；
   *  unknown=窗口未知且无原生交接。over 是否拦交互见
   *  `@shared/engineSwitch.fullHandoverBlocked`（仅在原生 > 模型窗口且目标引擎支持超窗压缩或存在更大可用模型时放行，行条兜底，
   *  契约 272），cron 仍按 over 降级/失败。 */
  tier: 'ok' | 'tight' | 'over' | 'unknown';
  /** 全量种子的字符数（未截断、未注入目标引擎）。 */
  seedChars: number;
  /** 上行 token 估算：统一按内容密度校准（文本档按全量文本种子、原生档按原生转录估算），
   *  恒为 token 口径（不再与 seedChars 混用语义）。 */
  estTokens: number;
  /** `tier === 'over'` 的具体触发闸门：
   *  · `window`：估算 token 超出目标可用窗口；
   *  · `single-prompt-limit`：字符数超出目标引擎单次投递上限（如 Antigravity 57.6k 或 1.2M 物理上限）。 */
  overReason?: 'window' | 'single-prompt-limit';
  /** 目标模型上下文窗口（token）；解析不到时缺省（契约：不猜值）。 */
  window?: number;
  /** 本次要交接的历史轮数（全量口径）。 */
  turns: number;
  /** 目标引擎在该会话将采用的模型 id（按引擎默认链解析后；用于文案与换模型建议）。 */
  targetModelId: string;
  /** estTokens / window（window 已知时）；供双端文案直接使用。 */
  ratio?: number;
  /** 目标引擎是否有可用的**原生交接** codec。true 时全量档不经过文本种子，
   *  `SEED_ABSOLUTE_MAX_CHARS` 的文本上限不适用；交互是否拦截见
   *  `fullHandoverBlocked`（仅原生估算 > 模型窗口且存在超窗自救出路时放行），cron 仍按 over 降级/失败。 */
  nativeCapable?: boolean;
  /** 目标引擎的 `/compact` 是否支持在活跃上下文已超模型窗口时分片压缩（来自 `EngineManifest.overflowCompactSupported`）。 */
  overflowCompactable?: boolean;
  /** 目标引擎可用模型目录与已学窗口中的最大上下文窗口（token）；存在 `maxModelWindow > estTokens` 模型时才可切后换模型自救。 */
  maxModelWindow?: number;
  /** 目标模型解析问题（只报**已确认**的成因，不猜值）：
   *  · not-in-catalog：目录已就绪且明确没有该模型 → 目标模型不可用，阻断切换；
   *  · window-not-declared：目录认得模型但没有声明窗口（可走 keep-prose 保守预算）；
   *  · catalog-unavailable：目录拉取失败/未就绪，无法确认（维持既有 unknown 语义）。 */
  targetModelIssue?: 'not-in-catalog' | 'window-not-declared' | 'catalog-unavailable';
  /** over 档的出路测算（keep-prose 档的真实取舍）。窗口已知时按可用窗口预算；
   *  窗口未知时按 `handoverSeedBudget(undefined)` 的 40k 声明地板预算，并由
   *  `budgetChars` + `window` 缺失双端如实披露「这不是目标窗口容量」。 */
  keepProseFit?: EngineSwitchFit;
}

/** MCP 条目可投影的引擎（opencode 经 OPENCODE_CONFIG_CONTENT mcp.servers + 会话权限投影；
 *  dsh 经薄 Cordis 插件 `csMcp/syncSession` 按 agent 作用域热挂载；kimi 仅 ACP 通道有注入面）。
 *  启用一律为 per-engine 显式布尔 —— 新引擎接入时存量条目默认不挂载，不静默扩权。 */
export type McpEngineId = 'codex' | 'kimi' | 'opencode' | 'omp' | 'antigravity' | 'claude' | 'dsh' | 'pi';

export type McpEngineFlags = Partial<Record<McpEngineId, boolean>>;

/** skill 投影目标：引擎目录 + generic 跨引擎便捷项（~/.agents/skills，
 *  codex/kimi/opencode 加载、claude 不加载）。omp 聚合引擎无本引擎目录、
 *  generic 通道经 omp 聚合推送待实测 —— 暂不开放（UI 置灰）。 */
export type SkillTargetId = 'codex' | 'kimi' | 'claude' | 'opencode' | 'generic';

export type SkillEngineFlags = Partial<Record<SkillTargetId, boolean>>;

// 本程序只读取 CLI 自己的配置文件（~/.kimi-code、~/.codex），永不写入；
// key 绝不以明文跨进 renderer，只给 hasKey 标记。

export interface KimiConfigModel {
  alias: string;
  model: string;
  maxContextSize?: number;
  /** 模型级脱敏公开端点 origin（按上游 `model.base_url ?? provider.base_url ?? 子表 endpoint` 优先级解析，仅保留 origin）。 */
  baseUrl?: string;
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
  /** 内联 api_key 已配置（非空白）；不传输密钥本体。 */
  hasKey: boolean;
  /** api_key_env 已声明且对应环境变量有非空白值；不传输变量名或密钥本体。 */
  hasEnvKey?: boolean;
  /** `[providers.<id>.env]` 子表里有该 provider type 的惯用凭据键且非空白，并且它确实是生效来源
   *  （未同时声明 api_key / api_key_env）；不传输键名或密钥本体。 */
  hasEnvTableKey?: boolean;
  /** 已声明 OAuth 引用（storage ∈ {file,keyring} + 非空 key）；只表示配置就绪，不传输引用或令牌本体。 */
  hasOAuth?: boolean;
  /** 走云厂商环境凭据链（bedrock 的 AWS 凭证链 / google-genai 的 Vertex ADC）且无其它声明来源；
   *  这类 provider 的配置面本就没有密钥字段。 */
  hasAmbientAuth?: boolean;
  /** 上游判为配置冲突（api_key / api_key_env / oauth 互斥，或 env 子表键与 oauth 同设）：
   *  引擎解析模型时即抛 CONFIG_INVALID，不算就绪。 */
  conflict?: boolean;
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
  probeState?: ProbeFreshnessState;
  /** CLI 版本（npm 包 package.json 快路径，兜底 `kimi --version` 探测）。 */
  version?: string;
  defaultModel?: string;
  providers: KimiConfigProvider[];
  /** 某个 `models.<alias>` 自带 api_key 或 oauth（上游模型级凭据优先于 provider）。 */
  hasModelAuth?: boolean;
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
  isBuiltin?: boolean;
  name?: string;
  baseUrl: string;
  /** codex wire_api：responses（chat 已从 codex 移除，旧配置可能仍有） */
  wireApi: string;
  envKey?: string;
  /** env_key 在当前环境能解析到值（或等价鉴权就绪，兼容既有消费点）。 */
  hasKey: boolean;
  /** 精确鉴权方式（替代粗粒度 hasKey）。 */
  authKind?: import('../codexProvider').CodexProviderAuthKind;
  /** 该 provider 凭据与形态是否满足启动要求。 */
  ready?: boolean;
  /** 若该表声明违反 Codex 0.148+ 配置约束（如覆写保留 id 或 wire_api="chat"），记录原因。 */
  invalidReason?: string;
  /** 从 `[profiles.*]` 关联提取的候选默认模型。 */
  profileModel?: string;
  /** 从 `[profiles.*]` 关联提取的默认思考档位。 */
  profileEffort?: string;
  /** 从 `[profiles.*]` 关联提取的独立 `model_catalog_json` 引用。 */
  profileCatalogRef?: string;
  /** 从 `[profiles.*]` 关联提取的全部候选模型列表（去重保序）。 */
  profileModels?: string[];
  /** 是否显式要求 OpenAI 账号鉴权。 */
  requiresOpenaiAuth?: boolean;
}

import {
  isClaudeAuthed,
  isCodexAuthed,
  type ClaudeAuthMethod,
  type CodexAuthMode,
  type ProbeFreshnessState,
} from '../engineAuth';
export { isClaudeAuthed, isCodexAuthed, type ClaudeAuthMethod, type CodexAuthMode, type ProbeFreshnessState };

export interface CodexConfigSnapshot {
  installed?: boolean;
  probeState?: ProbeFreshnessState;
  home: string;
  configPath: string;
  exists: boolean;
  /** CLI 版本（npm 包 package.json 快路径，兜底 `codex --version` 探测）。 */
  version?: string;
  model?: string;
  reasoningEffort?: string;
  /** 配置里的 model_provider（未设 = 内置 openai）。 */
  activeProvider?: string;
  authMode: CodexAuthMode;
  authProbeState?: ProbeFreshnessState;
  catalogProbeState?: ProbeFreshnessState;
  /** 运行时探针回报的 `requiresOpenaiAuth`（false 表示当前内置 provider 如 ollama 无需 OpenAI 鉴权）。 */
  requiresOpenaiAuth?: boolean;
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
  /** 用户是否在 config.toml 顶层显式声明了 `web_search`（显式声明时绝不覆盖）。 */
  explicitWebSearch?: boolean;
  /** 存在会导致 Codex 整份丢弃 `config.toml` 的非法 `[model_providers.*]` 声明时的摘要原因。 */
  providerConfigIssue?: string;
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
  /** 是否为引擎目录声明的默认模型（`codex app-server` `model/list` 的 `isDefault`）。 */
  isDefault?: boolean;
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
  /** 脱敏公开端点 origin（白名单提取 `settings.baseURL` 或 `opencode.json` `provider.*.options.baseURL`，仅保留 origin，绝不透传凭据或路径）。 */
  baseUrl?: string;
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
  /** opencode server 声明的全局默认模型 slug（来自 `/api/model/default`，对应 `opencode.json` 的 `model`）。 */
  defaultModel?: string;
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
  probeState?: ProbeFreshnessState;
  version?: string;
  cliPath?: string;
  /** 全局 opencode.json（~/.config/opencode）存在性 — 仅展示，永不写入。 */
  configPath?: string;
  configExists?: boolean;
  error?: string;
}

export interface OpencodeIntegrationConnectionView {
  type: 'credential' | 'env';
  /** Credential ID（type='credential'）或环境变量名（type='env'）；绝不含密钥值。 */
  id: string;
  label: string;
  method: 'key' | 'oauth' | 'external' | 'env';
  needsAuth?: {
    message: string;
    url?: string;
  };
}

export interface OpencodeIntegrationEntry {
  id: string;
  name: string;
  supportsOAuth?: boolean;
  /** 当前连接列表（index 0 为激活项，按 opencode v2 约定）。 */
  connections: OpencodeIntegrationConnectionView[];
}

export interface OpencodeIntegrationsSnapshot {
  integrations: OpencodeIntegrationEntry[];
  /** 检测到外部 CLI 改动过凭据但受管 serve 因有活跃会话尚未重启。 */
  credentialsStale?: boolean;
  /** 受管 opencode serve 尚未启动，暂未拉取集成列表（与「已启动但确实为空」区分）。 */
  serverStopped?: boolean;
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
  /** 目录声明的默认思考档（deepseek-official 组有声明，trae 代理组无）。 */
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
  /** preset 清单来源：`live` 表示来自 `agentPresets/list`，`fallback` 表示静态兜底（供失败合并区分真伪，避免弱态挡住新健康清单或兜底冲掉旧清单）。 */
  presetsSource?: 'live' | 'fallback';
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
  probeState?: ProbeFreshnessState;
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
  /** 该模型所属 provider 的脱敏公开 baseUrl（源自 `get_available_models`，已剥凭据与查询串）。 */
  baseUrl?: string;
  /** 该模型支持的思考档（已按 thinkingLevelMap 过滤）。 */
  efforts: string[];
  /** 本端默认档（用户口径「默认 max」，不可用时向下收敛）。 */
  defaultEffort?: string;
}

/** Pi CLI 只读快照（目录/凭据由 Pi 管理；`models` 为进程内缓存，无会话时为空）。 */
export interface PiConfigSnapshot {
  installed: boolean;
  probeState?: ProbeFreshnessState;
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
  /** 脱敏公开端点 origin（源自 `omp models --json` 或 `~/.omp/agent/models.yml`，仅保留 origin，绝不含凭据或路径）。 */
  baseUrl?: string;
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
  probeState?: ProbeFreshnessState;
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
  probeState?: ProbeFreshnessState;
  version?: string;
  cliPath?: string;
  /** 已登录（OAuth）或检测到 ANTHROPIC_API_KEY — 仅展示布尔态，绝不外泄凭据。 */
  loggedIn?: boolean;
  /** 认证方式：oauth（claude login）/ apikey（ANTHROPIC_API_KEY 环境变量）/ none / unknown（未探测或探测失败）。 */
  authMethod?: 'oauth' | 'apikey' | 'none' | 'unknown';
  authProbeState?: ProbeFreshnessState;
  /** 第三方网关自定义模型映射（settings.json env 的 ANTHROPIC_MODEL /
   *  ANTHROPIC_DEFAULT_*_MODEL(_NAME)、ANTHROPIC_CUSTOM_MODEL_OPTION
   *  （下发模型 id，NAME 仅作展示名优先）
   *  推导）：别名（default/sonnet/opus/haiku/fable/custom）→ 自定义模型显示名。 */
  modelLabels?: Record<string, string>;
  /** 非官方 `ANTHROPIC_BASE_URL` 脱敏地址（已剥 userinfo / query / fragment；官方 `api.anthropic.com` 或未配则省略）。 */
  customBaseUrl?: string;
  error?: string;
}

export type OmpModelFamily = 'claude' | 'gemini' | 'openai';

/**
 * omp 配额通道（分组/计费口径）：
 * - `claude` —— Claude & GPT 共享 3P 池（上游 scope `anthropic` / `openai` 两条 id
 *   值恒等，同属一个池；展示沿用既有 Claude 徽标）。
 * - `gemini` —— Gemini 主池（5h + 周，含 Gemini 4 Neon / Carbon / Argon / Hydrogen / Orchestrator / Flash）。
 */
export type OmpQuotaChannel = 'claude' | 'gemini';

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
  /** Antigravity 账号槽位号（供用法卡片显示刷新态或单槽重查）。 */
  slot?: number;
  /** 多账号池且主标题已被邮箱占用时下发（如「账号 1」/「Account 1」）；无邮箱或单账号平台省略。 */
  slotLabel?: string;
  label?: string;
  /** 账号 email；undefined = 接口未返回 */
  email?: string;
  windows: OmpQuotaWindow[];
  /** 额度后台查询中。 */
  pending?: boolean;
  /** 该槽当前正在串行后台刷新中（仅在 pool.refreshingSlots 显式包含该槽时置 true）。 */
  refreshing?: boolean;
  /** 该条额度的最近查询时刻（ms epoch）。 */
  queriedAt?: number;
  /** true = 超出实时新鲜窗口的 24h 内历史参考读数，UI 应标注采集时间而非当实时值。 */
  stale?: boolean;
}

/** omp via `omp usage --json` 查到的全部 Google 账号额度余量。 */
export interface OmpQuota {
  ok: boolean;
  error?: string;
  /** 每个 google-antigravity 账号一条，顺序与 CLI 输出一致。 */
  accounts: OmpAccountQuota[];
  queriedAt: number;
}

/** 引擎 CLI 相对「可升级」的状态。
 *  - `current` 已是最新；`ahead` 本机版本高于 registry latest（抢先/预发布通道，
 *    **绝不提示更新** —— 否则点完升级会得到「版本未变」的永久误报）；
 *  - `outdated` 落后且可升级；`not-installed` 快照确认本机未安装；
 *  - `delegated` 原生/PATH 安装且自带更新器没有 check-only 能力，或 check 失败/
 *    超时/不可解析 —— 不知道是否有新版，但用户可显式点击委托更新器检查并安装；
 *  - `unmanaged` 装在不归本程序管的位置（pnpm/nvm 等）或无法定位升级目标；
 *  - `unknown` 本机版本或安装状态无法确认；
 *  - `check-failed` 本机版本已探到，但 latest 查询失败（离线 / 认证失败等）。
 *
 *  注：本功能**不纳入 dsh**（尚未发布稳定版 + 常以源码树形态运行，见
 *  `engineCliUpdate` 的 ENGINE_CLI_SPECS 注释），故无「源码运行」态。 */
export type EngineCliVersionState =
  | 'current'
  | 'ahead'
  | 'outdated'
  | 'delegated'
  | 'not-installed'
  | 'unmanaged'
  | 'unknown'
  | 'check-failed';

/** 安装渠道（决定「升级」是否可点，以及行内徽标文案）。 */
export type EngineCliChannel =
  | 'npm'
  | 'npm-bun'
  /** npm 包，但装在非 npm 全局根（pnpm global / nvm 等）。 */
  | 'npm-external'
  /** 经 PATH 解析到的裸命令名，锚不到具体安装。 */
  | 'path'
  | 'native'
  | 'unknown';

/** 单个可回退的目标版本候选（主进程推导，渲染层只读展示）。 */
export interface EngineCliRollbackTarget {
  /** 目标版本号（精确版本号）。 */
  version: string;
  /** 来源：previous = 经本应用上次升级前的版本；tested = 最近实测基线版本。 */
  source: 'previous' | 'tested';
  /** 执行方式：npm 精确安装指定版本 / 本地 .bak 二进制瞬时恢复。 */
  method: 'npm' | 'backup';
  /** 将执行的命令或本地恢复摘要（仅展示；执行时主进程重新推导）。 */
  command: string;
  /** 本地备份绝对路径（仅 method==='backup' 时提供）。 */
  backupPath?: string;
}

/** 单引擎 CLI 版本信息（设置页「引擎版本」Section 的一行）。 */
export interface EngineCliVersionInfo {
  engine: EngineId;
  /** 本机当前版本（来自 engineConfigs 快照；undefined = 未探到/未安装）。 */
  current?: string;
  /** 最新/目标版本：npm 形态来自 registry，原生/PATH 形态来自引擎自带更新器
   *  （离线/查询失败/更新器无 check 能力为 undefined）。 */
  latest?: string;
  state: EngineCliVersionState;
  channel: EngineCliChannel;
  /** 锚定到的 npm 包名（@scope/name）。 */
  package?: string;
  /** 本次版本查询 / 升级实际使用的 npm registry URL（已剥尾斜杠；仅 npm 形态填充）。 */
  registry?: string;
  /** 锚定到的 npm prefix（node_modules 的父目录）—— 升级只动这一处。 */
  anchorRoot?: string;
  /** 触发锚定的那个绝对路径（展示用，让用户看清「升的是哪一份」）。 */
  anchorEntry?: string;
  /** 不可升级时的原因（i18n 文案，主进程已按当前语言生成）。 */
  reason?: string;
  /** 升级执行方式：npm 全局安装 / 引擎自带更新器（原生/PATH 安装）。 */
  updateMethod?: 'npm' | 'self';
  /** 将执行的升级命令（仅展示；执行时主进程重新解析）。 */
  updateCommand?: string;
  /** 该形态支持「可续传直连下载」（原生单 exe + 目标版本已知 + 官方 release
   *  提供 size/digest）。仅用于 UI 提示；真正走哪条通道由主进程按实测速度决定。 */
  resumable?: boolean;
  /** 目标版本是否在认证清单内（`@shared/engineCertification`）。
   *  undefined = 该引擎尚未建立认证体系，不展示认证标记。 */
  certified?: boolean;
  /** 最近实测基线版本（certified ∪ probation 最高版本，仅作弹窗参考与回退提示）。 */
  testedVersion?: string;
  /** 可用的回退目标列表（按优先级排序：previous 优先于 tested，去重；空/缺省 = 不可自动回退）。 */
  rollbackTargets?: EngineCliRollbackTarget[];
  /** 用户上次主动回退（或装后自动回滚）离开的版本：latest 仍等于该版时在升级弹窗中温和提醒。 */
  rolledBackFrom?: string;
}

/** 升级计划（确认弹窗展示用）。真正执行时主进程会重新解析一遍 ——
 *  **绝不信任渲染层回传的命令或包名**（防命令注入面扩大）。 */
export interface EngineCliUpdatePlan {
  engine: EngineId;
  /** 执行方式：npm 全局安装 / 引擎自带更新器。 */
  method: 'npm' | 'self';
  package?: string;
  from?: string;
  /** 目标版本；自带更新器没有 check 能力时为空（由更新器自行判断）。 */
  to?: string;
  /** npm `--prefix` 目标（= 锚定到的 npm 全局根）；self 形态为空。 */
  prefix?: string;
  /** 包根绝对路径（…/node_modules/<package>）；self 形态为空。 */
  packageRoot?: string;
  /** 将执行的命令（仅展示）。 */
  command: string;
  /** 目标版本是否已认证（false 时一键升级默认拒绝，需 `allowUncertified`）。 */
  certified?: boolean;
  /** 非空时显式传给 `npm install` 的 `--registry=<url>`（仅覆盖源；缺省 = 跟随 npmrc）。 */
  registry?: string;
}

/** 引擎 CLI 升级的阶段（主 → 渲染的进度推送用）。 */
export type EngineCliUpdatePhase =
  | 'preparing'
  | 'stopping'
  | 'downloading'
  | 'verifying'
  | 'installing'
  | 'done';

/**
 * 单次升级的实时进度。
 *
 * 字节/速度只在**能观测到**时出现：
 *   · 直连下载（`via: 'direct'`）—— 逐块精确；
 *   · 厂商自带更新器（`via: 'updater'`）—— 轮询它写盘的临时文件大小；
 *     omp 下载期间一行输出都没有，文件大小是唯一可信来源。
 *   · npm 安装（`via: 'npm'`）—— 轮询 npm 自己写的 debug 日志的**字节增长量**：
 *     非 TTY 下 npm 不打印进度条，但每条网络/解包活动都写进
 *     `<cache>/_logs/*-debug-0.log`，这是 npm 侧唯一可观测的活动真源。
 *     该字节数是**日志量**，不是下载量，UI 不画百分比（totalBytes 缺省）。
 * 观测不到时字段缺省，UI 走不确定态（不能编造百分比）。
 */
export interface EngineCliUpdateProgress {
  engine: EngineId;
  phase: EngineCliUpdatePhase;
  /** 操作方向：upgrade（缺省同 upgrade）或 rollback。 */
  action?: 'upgrade' | 'rollback';
  /** 下载通道：引擎自带更新器 / 本程序直连（可续传）/ npm 安装（日志量）。 */
  via?: 'updater' | 'direct' | 'npm';
  receivedBytes?: number;
  totalBytes?: number;
  bytesPerSec?: number;
  /** 预计剩余毫秒（速度样本不足时缺省）。 */
  etaMs?: number;
  /** 本次尝试开始时的续传起点（0 = 从零开始）。 */
  resumedFrom?: number;
  /** 本次升级开始时间（主进程用它标识代次；渲染层可据此忽略迟到的旧事件）。 */
  startedAt: number;
  updatedAt: number;
}

/** 引擎 CLI 升级结果（IPC 返回值）。
 *  `queued: true` = 该引擎当时有对话在跑，已**入队等空闲**（不是失败）。 */
export interface EngineCliUpdateResult {
  ok: boolean;
  engine: EngineId;
  /** 操作方向：upgrade（缺省同 upgrade）或 rollback。 */
  action?: 'upgrade' | 'rollback';
  from?: string;
  to?: string;
  /** 失败类别：busy 忙闸拒绝 / not-upgradable 位置不可升级 / not-outdated 已最新 /
   *  npm-failed npm 安装失败 / updater-failed 自带更新器失败 / updater-manual
   *  更新器要求手动升级 / version-unchanged 命令成功但版本未变（被别处遮蔽）/
   *  updater-timeout 更新器超时（含其自身硬上限）/ download-failed 直连下载失败 /
   *  cancelled 用户取消（已下载分片保留）。 */
  code?:
    | 'busy'
    | 'not-upgradable'
    | 'not-outdated'
    | 'npm-failed'
    | 'updater-failed'
    | 'updater-manual'
    | 'version-unchanged'
    | 'updater-timeout'
    | 'download-failed'
    | 'cancelled'
    | 'uncertified';
  /** 失败详情（npm/更新器输出末尾若干行，或主进程已本地化的原因）。 */
  message?: string;
  /** 已入队等空闲（引擎忙）。UI 显示「N 个对话结束后自动升级」并给取消入口。 */
  queued?: boolean;
  /** 入队时挡着的会话数。 */
  blockers?: number;
  /** 失败时仍可续传（分片已保留）：UI 给「继续下载」而不是只能重试。 */
  resumable?: boolean;
  /** 已落盘的续传字节数（失败时）。 */
  partialBytes?: number;
  /** 资产总字节数（失败时）。 */
  totalBytes?: number;
  /** 破坏性失败后已自动回滚到升级前的版本。 */
  rolledBack?: boolean;
  /** 自动回滚未能完成的原因（原失败 `code`/`message` 仍保留）。 */
  rollbackError?: string;
  /** 该引擎的本次操作结束时刻（主进程账本）。用于渲染层对「设置页关闭期间错过
   *  的终态」与当前请求做时序判定，新发起的操作会把它清掉。 */
  endedAt?: number;
}

/** 「引擎版本」Section 的整表快照。 */
export interface EngineCliVersionsSnapshot {
  versions: EngineCliVersionInfo[];
  /** 正在升级或回退中的引擎（并发保护 + 行内进度态）。 */
  updating: EngineId[];
  /** 正在回退中的引擎（`updating` 的子集，供 UI 区分「回退中」与「升级中」）。 */
  rollingBack?: EngineId[];
  /** 排队等空闲的引擎（引擎忙，回合收尾后自动执行）。 */
  queued: EngineId[];
  /** 排队等待回退中的引擎（`queued` 的子集，供重挂载/跨组件区分「排队回退」与「排队升级」）。 */
  queuedRollingBack?: EngineId[];
  /** 在途升级的最新进度。设置页重挂载时靠它恢复阶段/字节/速度/ETA 与取消入口，
   *  否则整页只剩一句「升级中」（实测用户报障：离开对话再回来完全看不到进度）。 */
  progress?: PartialEngineMap<EngineCliUpdateProgress>;
  /** 最近一次的升级/回退终态（含失败原因与是否已自动回滚），重挂载时补回失败卡。
   *  只保留最近一次；用户在该引擎上发起新操作即被清除。 */
  terminals?: PartialEngineMap<EngineCliUpdateResult>;
}

/** 引擎级新会话默认：模型 + 思考深度（本程序设置，不写各 CLI 配置文件）。 */
export interface EngineDefaults {
  modelId?: string;
  effort?: string;
  /** 引擎级系统提示词（追加语义；claude/omp 走 --append-system-prompt、
   *  codex 合并进 developer_instructions；kimi/opencode 无真注入面 → 降级
   *  首条用户消息拼接，恢复会话不重复）。 */
  systemPrompt?: string;
  /** dsh agent preset（standard/minimal/ptc/cordis…）。空 = 跟随 dsh 引擎默认。
   *  仅 dsh 消费；会话级可覆盖（SessionMeta.agentPreset）。 */
  agentPreset?: string;
}

