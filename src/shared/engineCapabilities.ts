/**
 * engineCapabilities — 引擎能力面的**三态穷举声明**（单一真源）。
 *
 * ## 为什么需要它
 *
 * 新引擎接入此前靠「AI 地毯式排查」：`EngineAdapter` 是统一接口，但「哪些可选方法
 * 实现了、哪些事件族会发射」没有一张可机读的表 —— 漏接不报错，而是静默退化成
 * 「引擎不支持」（本仓已有三次同类静默失效事故）。本文件把这件事改成
 * **能力面穷举声明 + 编译期穷举强制**：
 *
 *   · 每个引擎 × 每个能力面**必须**有格子（`satisfies Record<EngineId, …>`：
 *     新增 `EngineId` 而不填表 = typecheck 直接红，缺失面数等于面总数）；
 *   · 每格**必须**三态显式表态（native / emulated / unsupported），
 *     没有「不写就是默认」这一档。
 *
 * ## 严禁空实现（本文件存在的根本理由）
 *
 * 任何引擎不支持的能力**不得**写 no-op / 假成功 / 静默 `return`：
 * 空实现会把「协议写错」伪装成「引擎不支持」，让能力快照与存在性扫描全部失效。
 * 正确缺省形态是**显式表态**：
 *
 *   · `native`      —— 引擎协议原生支持。**必要条件**是可执行的锚点测试
 *                      （`anchor`：改坏实现必红）。探针原始帧证据是可选文档
 *                      （`evidence`），**不作为判定依据**（字符串证据编译期验不了
 *                      真伪，协议升级后会静默过期）。
 *   · `emulated`    —— 引擎不原生支持，但**客户端有真实降级路径**（如 fork 的
 *                      历史种子重放、steer 的 FIFO 排队投递）。必须给降级实现标识
 *                      `via` + **负锚点**（证明不产原生事件/方法）+ **降级路径行为
 *                      锚点**。门槛**高于** unsupported（方向是收窄不是放水）。
 *   · `unsupported` —— 显式不支持。必须给**机制级理由**（占位语会被 WEAK_REASON
 *                      拦截）+ 双端 UI 收敛方式（`ui`）。
 *
 * 红线二：「没测出来」**不得**写成 unsupported —— 协议写错与真不支持必须靠探针
 * 区分，写错成 unsupported 会永久掩盖缺陷。
 *
 * ## 运行时两层模型（与 SessionManager 的接缝）
 *
 *   · 本表表达**引擎级能力上限**（静态、编译期穷举）；
 *   · adapter **构造期版本门**（claude 旧 CLI 摘 goal）对快照做
 *     **向下修正**（实例实况 ⊆ 声明）。
 *   断言方向恒为「实例实况 ⊆ 声明」，且「声明 native 必有实现路径」。
 *
 * ## 与 parity 矩阵的关系
 *
 * parity 矩阵（`test/engineParity.matrix.ts`）是**源码探针真源**，覆盖注册/兜底
 * 两类散点面，与本表**互相独立**（严禁从本表生成矩阵 —— 期望与探针同源即门禁自证
 * 失效）。矩阵另有 `capability.matrix` / `capability.consumed` 两类 face 与本表
 * 对账：逐格状态一致性、以及「每个声明能力位必须有 ≥1 个消费点」。
 *
 * ## Phase 0 盘点结论（面数以此处为准，不手抄）
 *
 * 面粒度按形态二分：**命令型**（方法调用，`seam: 'adapter-method' | 'client-path'`）
 * 与**事件型**（事件族，`seam: 'event-family'`；其「缺席」语义 = 不发射该事件族）。
 * 引擎私有概念不撑公共面（走 adapter 内 custom 登记 + compat-audit）。
 * 各面的归一化数据结构 / 消费方 / 降级语义见 `CAPABILITY_FACE_META`。
 */

import type { EngineId } from './types';

// ---------------------------------------------------------------- 类型

/**
 * 能力声明表的**引擎键集** = `EngineId`（含 `omp`：RPC 协议的 oh-my-pi，适配器在
 * `src/main/engine/omp/`；其 `EngineId` 联合成员已由注册层并入）。
 *
 * 保留本别名是为下方两处 `satisfies` 引用（与 `EngineId` 等价）。键集仍是 `EngineId`，
 * 故每个成员**照旧必须逐面填格**（漏格 `Property 'x' is missing`），不许放松穷举。
 */
type CapabilityEngineId = EngineId;

/**
 * 引擎是否支持**会话级 agent preset 模式轴**（如 DSH 的 standard / minimal / ptc / cordis）。
 * 编译期按 `Record<EngineId, boolean>` 穷举，消费端严禁散写 `engine === 'dsh'`（契约 311 / 450）。
 */
export const AGENT_PRESET_ENGINES: Record<EngineId, boolean> = {
  kimi: false,
  codex: false,
  opencode: false,
  omp: false,
  antigravity: false,
  claude: false,
  dsh: true,
  pi: false,
};

export function engineSupportsAgentPreset(engine: string | undefined): boolean {
  return engine !== undefined && Boolean((AGENT_PRESET_ENGINES as Record<string, boolean>)[engine]);
}

/**
 * 工具卡终态帧结构语义声明（过渡态声明；阶段 3 完成全部引擎迁入统一 ToolCardController /
 * Canonical IR `'snapshot'` 语义后将收口为全引擎一致）：
 *   · `snapshot`    —— 终态 `tool.upsert` 必须保留开卡期的 `locations`/`content.diff`；
 *   · `fold-merged` —— 终态可仅带文本/局部状态，由 `messageFold` 的 `mergeToolContent` 保活。
 */
export type ToolTerminalSemantics = 'snapshot' | 'fold-merged';

export const TOOL_TERMINAL_SEMANTICS: Record<EngineId, ToolTerminalSemantics> = {
  kimi: 'snapshot',
  dsh: 'snapshot',
  omp: 'snapshot',
  codex: 'fold-merged',
  opencode: 'fold-merged',
  antigravity: 'fold-merged',
  claude: 'fold-merged',
  pi: 'fold-merged',
};

export function toolTerminalCarriesStructure(engine: EngineId): boolean {
  return TOOL_TERMINAL_SEMANTICS[engine] === 'snapshot';
}

/** 能力面的形态与接缝。 */
export type CapabilitySeam =
  /** 命令型：`EngineAdapter` 上的可选方法 / 属性（存在性可机械核对）。 */
  | 'adapter-method'
  /** 命令型：客户端旁路（SessionManager / spawn 配置），非 adapter 方法。 */
  | 'client-path'
  /** 事件型：`EngineEvent` 事件族（「缺席」= 不发射该族，无方法体可查）。 */
  | 'event-family'
  /**
   * 命令型：**必填方法的一个可选参数**是否被真正消费。
   *
   * 为什么需要第三类接缝：`answerPermission(requestId, optionId?, note?)` 是
   * `EngineAdapter` 的**必填**方法，故「方法存在性」对 `note` 这一参数毫无区分力 ——
   * 存在性判据会把只实现普通审批的引擎也误判成「支持自由文本」。
   * 与 `askUserForm` 把「必填方法的空实现」显式排除在外是同一条教训（见该面注释）。
   *
   * 本接缝**不进** `FACE_ADAPTER_MEMBER`（没有专属成员名可查），门禁改由
   * `test/engineCapabilityEmitParity.test.ts` 的源码消费点对账承担：声明 native 的
   * 引擎必须在适配器源码里**真的读**了 `note`，声明 unsupported 的必须没有。
   */
  | 'adapter-param';

/** 锚点：一条可执行、改坏必红的测试用例（文件 + 用例标题）。 */
export interface CapabilityAnchor {
  /** 相对仓库根的路径。 */
  file: string;
  /** `it(...)` / `describe(...)` 的标题（门禁按字面量核对存在性）。 */
  title: string;
}

/** 三态声明。 */
export type CapabilityDeclaration =
  /** 引擎协议原生支持（必须登记可执行锚点）。 */
  | {
      state: 'native';
      /** **必要条件**：改坏实现必红的锚点测试。 */
      anchor: CapabilityAnchor;
      /** 可选文档：探针原始帧证据的指针（不作为判定依据）。 */
      evidence?: string;
    }
  /** 引擎不原生支持，但客户端有真实降级路径（门槛高于 unsupported）。 */
  | {
      state: 'emulated';
      /** 降级实现标识（消费方可读的稳定标识，如 'SessionManager.forkSession→seed'）。 */
      via: string;
      /** **负锚点**：证明该引擎不产原生方法/事件（防「其实是 native 却被标 emulated」）。 */
      negativeAnchor: CapabilityAnchor;
      /** 降级路径的**行为锚点**：证明降级确实发生且结果可用。 */
      pathAnchor: CapabilityAnchor;
    }
  /** 显式不支持（必须给机制级理由 + 双端 UI 收敛方式）。 */
  | {
      state: 'unsupported';
      /** 机制级理由（≥16 字、非占位语；占位语被 WEAK_REASON 拦截）。 */
      reason: string;
      /** 双端 UI 收敛方式（入口怎么藏/禁用；编排层怎么跳过）。 */
      ui: string;
    };

/** 能力面 id。 */
export type CapabilityFaceId =
  // —— 命令型 ——
  | 'goal'
  | 'goalLiveEdit'
  | 'steer'
  | 'steerCancel'
  | 'fork'
  | 'compact'
  | 'swarm'
  | 'tower'
  | 'subagentRoles'
  | 'builtinAgentSwitches'
  | 'builtinAgentTakeovers'
  | 'nativeSlashCommand'
  | 'commandCatalog'
  | 'nativeSkillPrompt'
  | 'nativeInject'
  | 'nativeDocumentAttach'
  | 'modelDocDetection'
  | 'inFlightUsage'
  | 'contextWindowPush'
  | 'askUserForm'
  | 'askUserFreeText'
  | 'readOnlyAttestation'
  // —— 事件型 ——
  | 'planStream'
  | 'backgroundLedger'
  | 'turnEnvelope'
  | 'usageMetering'
  | 'goalState'
  | 'swarmState'
  | 'towerState'
  | 'subagentCards'
  | 'subagentCardFields'
  | 'thinkingTier'
  | 'steerAck'
  | 'contextLostSignal';

/** 面的建档三要素（Phase 0 产出：归一化结构 / 消费方 / 不支持时的降级语义）。 */
export interface CapabilityFaceMeta {
  seam: CapabilitySeam;
  /** 归一化数据结构：该面在客户端统一成什么（下游只认这个形状）。 */
  normalized: string;
  /** 消费方：桌面 / 移动端 / 编排层（主进程）。 */
  consumers: readonly string[];
  /** **不支持时的降级语义**（逐面写清：UI 藏入口 / 编排跳过 / 客户端模拟路径）。 */
  degradation: string;
  /** 关联的 `SessionCapabilities` 位（若有）—— 快照投影的机械依据。 */
  snapshotBit?: keyof CapabilitySnapshotBits;
}

/** 现有 `SessionCapabilities` 的八个布尔位（投影形态保持不变）。 */
export interface CapabilitySnapshotBits {
  goal: boolean;
  steer: boolean;
  /** 「引导中可撤回」：实例确有 `cancelSteer`（声明 native 时）。 */
  steerCancel: boolean;
  fork: boolean;
  compact: boolean;
  swarm: boolean;
  goalLiveEdit: boolean;
  tower: boolean;
}

// ---------------------------------------------------------------- 面总表

/**
 * 能力面总表（Phase 0 产出）。`Record<CapabilityFaceId, …>` 天然穷举：
 * 新增面而不建档 = typecheck 红。
 */
export const CAPABILITY_FACE_META: Record<CapabilityFaceId, CapabilityFaceMeta> = {
  goal: {
    seam: 'adapter-method',
    normalized: 'GoalInfo（objective/status/tokensUsed/timeUsedSeconds/rounds）经 goal.update 推送；提交走 setGoal，控制走 controlGoal(clear|pause|resume)',
    consumers: ['桌面 Composer（goal 开关/GoalBar）', '移动端 SessionPage/GoalStatusPill', '编排层（SessionManager.setGoal / rpcHandler.sessionGoalSet）'],
    degradation: '引擎无原生 goal：双端隐藏 goal 入口，提交退回普通 prompt 回合（不静默吞、不假成功）',
    snapshotBit: 'goal',
  },
  goalLiveEdit: {
    seam: 'adapter-method',
    normalized: 'supportsLiveGoalEdit 布尔位（busy 时 setGoal 立即生效、不打断在跑回合）',
    consumers: ['桌面 Composer（busy 时 goal 编辑入口）', '移动端 GoalStatusPill', '编排层 rpcHandler.sessionGoalSet（liveEdit 时 busy 放行）'],
    degradation: '无该能力：busy 时隐藏编辑入口，goal 提交退回 FIFO 队列（回合结束后派发）',
    snapshotBit: 'goalLiveEdit',
  },
  steer: {
    seam: 'adapter-method',
    normalized: 'steer(text, attachments, messageId) → boolean；可确认引擎另发 steer.confirmed 事件',
    consumers: ['桌面 Composer（引导中态/steerQueued）', '移动端 SessionPage（steerCapable 门控）', '编排层 SessionManager.steer/steerInner'],
    degradation: '无原生 steer：客户端降级为 FIFO 排队投递（回显在回合结束后派发），UI 如实提示「已在队首」',
    snapshotBit: 'steer',
  },
  steerCancel: {
    // 与 `steer` **正交的第二问**：steer 问「能不能往在途回合注入」，本面问
    // 「注入被受理后、引擎真正消费前，能不能按 messageId 把它撤回」。
    // 只有「可确认消费」的引擎才谈得上撤回窗口：claude（command_lifecycle /
    // cancel_async_message）、opencode（inbox DELETE）、dsh（updateQueue remove）。
    // 其余引擎的 steer 受理即不可撤销（或根本没有原生 steer 通道），标 unsupported。
    seam: 'adapter-method',
    normalized:
      'cancelSteer(messageId) → SteerCancelResult（cancelled/consumed/unsupported/unknown）；成功路径发 steer.cancelled（reason:user|engine）',
    consumers: [
      '桌面 Composer（引导中行的撤回图标 / 撤回失败提示）',
      '渲染层 chatStore.cancelSteer（清 steering、保留队列项在原位置）',
      '编排层 SessionManager.cancelSteer（清 SteerEchoTracker 登记并 forward）',
    ],
    degradation:
      '无撤回通道：引导中行只显示引导中态（spinner），不显示撤回图标；用户只能在回合结束后编辑/删除该排队项（不伪造撤回成功）',
    snapshotBit: 'steerCancel',
  },
  fork: {
    seam: 'adapter-method',
    normalized: 'fork() → { engineSessionId } | null；null = CLI 拒绝，调用方回落',
    consumers: ['桌面 sidechat（chatStore.openSidechat）', '移动端分支入口', '编排层 SessionManager.forkSession'],
    degradation: '无原生 fork（含 adapter.fork 返回 null）：客户端降级为**历史种子重放**（serializeHistory 注入新会话），分支仍可用、只是引擎侧非真分支',
    snapshotBit: 'fork',
  },
  compact: {
    seam: 'adapter-method',
    normalized: 'compact() 触发压缩；进度/结果经 background 回合与 usage.update 回流',
    consumers: ['桌面 Composer（ContextRing / CtxFullDialog）', '移动端 SessionToolbar', '编排层 SessionManager.compact / chatStore.compactSession'],
    degradation: '无原生 compact：双端隐藏/禁用压缩入口（不再发必败 IPC）',
    snapshotBit: 'compact',
  },
  swarm: {
    seam: 'adapter-method',
    normalized: 'setSwarm(active) 下发；引擎回声经 swarm.update',
    consumers: ['桌面 Composer（⚡ Swarm 开关）', '编排层 chatStore.setSwarm'],
    degradation: '无原生 swarm：不渲染该控件（委派交由模型自主决策），不写假开关',
    snapshotBit: 'swarm',
  },
  tower: {
    seam: 'adapter-method',
    normalized: 'setTower(active, base?) 下发；引擎回声经 tower.update；看板数据经只读快照通道（tower:snapshot → TowerSnapshot）',
    consumers: ['桌面 Composer（🗼 塔 开关）', '桌面 TowerRail / 移动端 TowerPill（看板）', '编排层 chatStore.setTower'],
    degradation: '无原生塔：不渲染开关与行条（多 Agent 编排交由引擎自身能力模型处理），不写假开关、不伪造看板',
    snapshotBit: 'tower',
  },
  subagentRoles: {
    seam: 'adapter-method',
    normalized: 'ResolvedSubagentDef[]（slug/displayName/icon/model/prompt）经 setSubagentModels 或 spawn 配置下发',
    consumers: ['桌面 SettingsView（逐角色编辑器）', '移动端设置页', '编排层 SessionManager.refreshSubagentRoles'],
    degradation: '无逐角色面：走该引擎的统一档（kimi secondary_model）或 spawn 级配置；设置页不渲染逐角色编辑器',
  },
  builtinAgentSwitches: {
    seam: 'adapter-method',
    normalized: 'string[] | undefined（引擎内置代理的进程级开关键集）经 setBuiltinAgentSwitches 下发',
    consumers: ['桌面 SettingsView（内置代理开关）', '编排层 SessionManager.refreshBuiltinAgentSwitches'],
    degradation: '无该面：设置页不渲染该区，开关值不下发（不写假开关）',
  },
  builtinAgentTakeovers: {
    seam: 'adapter-method',
    normalized: 'string[] | undefined（把本应用角色顶到引擎原生 agent 名上注册的键集）',
    consumers: ['桌面 SettingsView', '编排层 SessionManager.refreshBuiltinAgentTakeovers'],
    degradation: '无该面：设置页不渲染该区；角色按各自 slug 注册（不冒充原生名）',
  },
  nativeSlashCommand: {
    seam: 'adapter-method',
    normalized: 'command(name, args, attachments, path, isSkill, effort) 原生命令回合',
    consumers: ['桌面 Composer 斜杠路由', '移动端斜杠面板', '编排层 SessionManager.prompt 发送侧路由'],
    degradation: '无原生命令端点：路由层退回「读命令模板文本展开」成普通 prompt',
  },
  commandCatalog: {
    // 命令面的**第二问**（与 `nativeSlashCommand` 正交，两者不可互相代替）：
    //   · `nativeSlashCommand` 问「能不能把命令**派发**进引擎」（`adapter.command` 方法存在性）；
    //   · 本面问「能不能**读到引擎的命令目录**」——判据必须是探针（本端确实去读了注册表/
    //     目录，且读到的结果归一成同一形状），不是引擎名分支（契约 311），且「无此能力」
    //     的结论必须以探针区分「协议没有」与「本端没读」（契约 282）。
    // 三态按「本端有没有**主动拉取**目录」判（实现标识 = 适配器内的目录读取方法
    // `refreshCommands`）：
    //   · native      —— 引擎协议有**命令注册表拉取端点**（拉回来的就是注册表清单）、
    //                     本端已接线（dsh `commands/list`、opencode `GET /api/command`）；
    //   · emulated    —— 目录**可用**但不经过「命令注册表拉取端点」：服务端**推送**
    //                     （claude `init.slash_commands`），
    //                     或本端从**非命令注册表**的清单合成（kimi 会话技能端点
    //                     `GET /sessions/{id}/skills` + 本端补 compact 内置项 —— 拉的是
    //                     技能清单，不是命令注册表，故不因「同为本端主动拉取」判 native）
    //                     ——与 `kimi.subagentRoles` 同款：emulated 的实现标识落
    //                     client-path，故 `via` 里写清通道；
    //   · unsupported —— 本端没有可读路径（斜杠/技能面只有「按名注入」或引擎自解析），
    //                     菜单只出本端文件型条目。
    // ⚠ 分档不按成员名：native 的判据是「注册表拉取端点已接线」，不是「恰好有叫
    // `refreshCommands` 的方法」—— 将来某引擎用别的方法名拉注册表，照样是 native
    // （此时审计侧的 `FACE_ADAPTER_MEMBER` 需同步指向该方法）；反之，拉的是技能/其它
    // 清单（如 kimi）不得因方法存在就升 native，应保持 emulated + client-path via。
    // ⚠ emulated 方向同样按成员名判 —— 判据是「`present(FACE_ADAPTER_MEMBER[face])`
    // 是否为真」，故此处的**映射名必须与适配器里的真实方法名逐字一致**。方法改名而映射
    // 漏改时（**未撞名**时，撞名例外见本段末）`present()` 为 false，后果不对称：**native
    // 侧误报** `DECLARED_NATIVE_WITHOUT_IMPL`（声明 native 却「查无此方法」；该告警对
    // 版本门引擎 claude 豁免，本面当前 native 引擎 dsh/opencode 不在门内），
    // 而**本面（emulated 侧）漏报** —— emulated 分支只在 `present() === true` 时才 push
    // `EMULATED_WITH_IMPL`（见 `checkCapabilityConsistency` 的 emulated 分支），恒假的
    // 存在性判定换不来任何告警；仅当错留的映射名**撞上该 emulated 适配器已有的其它方法**
    // 时，才会误报 `EMULATED_WITH_IMPL`（审计以为「声明 emulated 但有原生实现，该标
    // native」）。故改名时映射与真实方法名必须同步，两个方向都要核对。
    // ⚠ 消费方读法：`native`/`emulated` 都表示「双端菜单能拿到引擎侧命令」（用户可见事实
    // 一致），`unsupported` 才表示「不期待引擎注册表项」。不得把本面当成「有没有斜杠命令」
    // 的唯一判据 —— 本端文件型命令（prompts/commands/skills 扫描）与本地展开与它无关。
    seam: 'adapter-method',
    normalized:
      '引擎命令目录（注册表命令清单）→ commands.update（SlashCommandInfo[]）→ 编排层 SessionManager.runtimeSnaps.commands → 双端斜杠菜单与发送侧路由',
    consumers: [
      '主进程 slashService.routeSlashPrompt（注册表命中的能力面闸口：目录不可读就不认注册表项）',
      '编排层 SessionManager（runtimeSnaps.commands 喂发送侧路由）',
      '桌面 Composer 斜杠菜单 / 移动端斜杠面板（经 slashList 同源投影）',
    ],
    degradation:
      '无可读目录：菜单只出本端文件型条目（prompts/commands/skills 扫描），不期待引擎注册表项；发送侧路由不查注册表 —— 未命中即原样透传，既不把已注册命令误当普通文本发出，也不误吞用户文本',
  },
  nativeSkillPrompt: {
    seam: 'adapter-method',
    normalized: 'promptSkill(name, path, args) 原生技能注入回合（引擎直读 SKILL.md）',
    consumers: ['桌面 Composer 技能触发', '编排层 SessionManager.prompt 技能路由'],
    degradation: '无原生技能注入：路由层退回「读技能文件全文 + base dir 提示」文本展开',
  },
  nativeInject: {
    seam: 'adapter-method',
    normalized: 'nativeInjectTransport() → unknown（不透明句柄，交 NativeCodec.inject 消费）',
    consumers: ['编排层 SessionManager.startRuntimeInner（nativeHandoverPending 时）', 'codec 层'],
    degradation: '无协议级注入面：回落文本种子重放（historySeed），并记 compat-audit rejected-method',
  },
  nativeDocumentAttach: {
    seam: 'adapter-method',
    normalized: 'ReadonlySet<string>（小写含点扩展名：可作原生文档附件直发的类型）',
    consumers: ['编排层 SessionManager（文档决策链）/ documentPolicy', '桌面 SettingsDocuments 覆盖开关'],
    degradation: '未声明：全部文档扩展名走「本地文本提取 + 注入」（不静默丢附件）',
  },
  modelDocDetection: {
    seam: 'adapter-method',
    normalized: 'modelDocumentExtensions() → ReadonlySet<string> | undefined（当前模型的文档输入能力自动识别）',
    consumers: ['编排层 documentPolicy（原生发送 vs 提取的判据）'],
    degradation: '返回 undefined = 无可靠元数据：按「信任原生发送」的保守口径处理，不阻断发送',
  },
  inFlightUsage: {
    seam: 'adapter-method',
    normalized: 'InFlightUsageSnapshot（inputTokens 含 cached 子集 / outputTokens / cachedInputTokens / apiCalls / contextUsed / byModel）',
    consumers: ['编排层 SessionManager.trackUsageCheckpoint（中断/后台收尾终账兜底）'],
    degradation: '无中途累计：返回 null，收尾终账退回「已完成回合的账」（不编造在途数字）',
  },
  contextWindowPush: {
    seam: 'adapter-method',
    normalized: 'setContextWindow(size) 下发**当前模型**的窗口 tokens',
    consumers: ['编排层 SessionManager.startRuntimeInner（冷启动窗口下发 / 自愈补发）'],
    degradation: '无该接缝：窗口只从引擎自报帧学（反代剥字段时可能恒缺 → 压缩卡片缺百分比，不报错）',
  },
  askUserForm: {
    // **事件族**（不是 adapter 方法）：本面问的是「引擎会不会向用户提问」= 会不会发
    // `permission.request`。`answerPermission` 只是回执通道，且是 EngineAdapter 的
    // **必填**方法 —— 按方法存在性判定会把只有普通审批的引擎误判成「支持提问」。
    // 这正是「接口存在性回答不了对不对」的实例。
    seam: 'event-family',
    normalized: 'permission.request（含 ask 表单形态）→ answerPermission(requestId, optionId?, note?)',
    consumers: ['桌面 ChatView 提问卡', '移动端提问卡', '编排层 SessionManager.answerPermission'],
    degradation: '不发射该族：引擎自行决定，客户端不渲染提问卡',
  },
  askUserFreeText: {
    // **与 askUserForm 正交的第二问**：前者问「引擎会不会向用户提问」，本面问
    // 「提问卡上用户不选预设、直接敲自由文本时，这条回答能不能原样喂回引擎」。
    // 两者独立：dsh / kimi / agy 的 ACP 表单与自由文本回喂都有原生路径。
    //
    // 为什么必须单独立面：桌面 `PermissionSheet` 的提问卡底部有一个「自定义回答」
    // 输入行，它在**引擎不支持**时走的是「取消提问 + 原文排进发送队列」的降级 ——
    // 这是一条**有损**路径（用户以为答了，实际是取消 + 下一回合另起一问）。此前该
    // 判定是渲染层一处硬编码引擎白名单（kimi/claude/codex/opencode），dsh 接入
    // 时漏项 → 用户在 dsh 会话敲自定义回答被降级成「已跳过」，而 dsh 适配器
    // (`DshAdapter.answerQuestionStep`) 其实**完整消费** `custom` 字段。
    // 漏项无人拦得住，正是因为这条语义**没有建档**（2026-10-01 实测事故）。
    seam: 'adapter-param',
    normalized:
      'answerPermission(requestId, optionId?, note?) 的 note 参数被消费：note 非空时作为「自由文本答案」随作答回喂引擎（kimi kind:other / codex answers[] / claude answers{} / opencode form value / dsh custom），且 permission.resolved 带 note 供双端定格为 Other: 原文。**note 独占答案**：note 与 optionId 同时非空时，五家适配器一律以 note 为准、丢弃 optionId（kimi `noteText ? other : …`、claude `noteText ?? …`、opencode `noteText ?? …`、codex `noteText ? [noteText] : …`、dsh `selected: noteText ? [] : …`）—— 这是跨引擎既有统一语义（「Other: 原文」即覆盖所选），本面如实登记，不引入分叉',
    consumers: [
      '桌面 PermissionSheet.tsx（QuestionCard 的自定义回答输入行：原生通道 vs 取消+入队降级）',
      '移动端 ApprovalCard.tsx（提问卡自定义回答行：**无引擎门控**，一律把 note 透传给 approval.respond）',
    ],
    degradation:
      '不消费 note：桌面提问卡**仍出**自定义回答输入行，提交走**有损降级** —— 取消当前提问（模型收到 dismiss）+ 原文排进本会话发送队列、回合结束后由 store 自动派发（用户以为答了，实际是取消 + 下一回合另起一问）；移动端不受影响（无门控，照常透传 note，引擎忽略）',
  },

  readOnlyAttestation: {
    seam: 'adapter-method',
    normalized: 'assertReadOnlyEnforced() → { enforcement, active, toolMode?, detail? }；未确认/断言失败即阻断 prompt（fail-closed）',
    consumers: ['主进程 sessionAccessGuard（attestReadOnlySession）', '远程/双端只读徽标（SessionReadOnlyPolicyView）'],
    degradation: '缺少断言或断言失败：只读 sidechat 保持 fail-closed 阻断 prompt，绝不回落可写',
  },
  planStream: {
    seam: 'event-family',
    normalized: 'plan.update（PlanEntry[]，可带 sessionLevel）/ plan.document（计划全文，可带 questionRequestId）',
    consumers: ['桌面 ChatView 计划卡', '移动端计划卡', '编排层 SessionManager（计划文档通道/计划落账）'],
    degradation: '不发射该族：UI 不出现计划卡；计划以普通正文流产出（planStreamsAsText 兜底口径）',
    // 判据 = 「**任一**原生计划通道存在」（plan.update **或** plan.document），
    // 不要求两者齐全 —— dsh 只有 plan.update（todo/write 归一，无 ExitPlanMode 式
    // 计划全文）却与 kimi/claude/codex 同为 native，即此口径的既有实例。
  },
  backgroundLedger: {
    seam: 'event-family',
    normalized: 'background.status（change: started|terminated|timeout|reset；alive/pending/title）',
    consumers: ['桌面 后台徽章', '移动端 后台徽章', '编排层 SessionManager（延迟完成语义/队列补发判定）'],
    degradation: '不发射该族：后台计数恒 0（UI 不显示后台态），完成语义不延迟（回合边界即结束）',
  },
  turnEnvelope: {
    seam: 'event-family',
    normalized:
      "引擎自起回合归一为 turn.started{turnId} + session.status{status:'running'}；收尾为 turn.ended{stopReason:'background', backgroundKind?:'task'|'compact'|'goal-idle', backgroundPending?:boolean}（backgroundPending 缺省等价 false；goal 活跃续跑可缺省 backgroundKind）",
    consumers: [
      '渲染层 busy / 输入框 placeholder / ActivityIndicator / Heartbeat / 本轮计时',
      '桌面看板泳道与移动端会话状态、输入区投影',
      '主进程 SessionManager.turnOpen（活跃回合与变更基线）及 deferredCompletion（backgroundPending 延迟完成 / taskComplete）',
    ],
    degradation: '不发射该族：引擎无自起回合，UI 不出现续跑忙态，完成语义不延迟（回合边界即结束）',
  },
  usageMetering: {
    seam: 'event-family',
    normalized: 'usage.update（used/size/costUsd/origin）',
    consumers: ['桌面 ContextRing', '移动端 占用环', '编排层 chatStore（上下文占用展示）'],
    degradation: '不发射该族：占用环无数据（不显示）',
  },
  goalState: {
    seam: 'event-family',
    normalized: 'goal.update（GoalInfo | null）',
    consumers: ['桌面 GoalBar', '移动端 GoalStatusPill', '编排层 SessionManager（goal 完成通知/续跑）'],
    degradation: '不发射该族：GoalBar 不出现（goal 面必为 unsupported，两者同源）',
  },
  swarmState: {
    seam: 'event-family',
    normalized: 'swarm.update（active）',
    consumers: ['桌面 Composer ⚡ 开关回声'],
    degradation: '不发射该族：开关无回声（swarm 面必为 unsupported，两者同源）',
  },
  towerState: {
    seam: 'event-family',
    normalized: 'tower.update（active）',
    consumers: ['桌面 TowerRail / 移动端 TowerPill 开关回声', '编排层 chatStore（行条可见性 + 快照重读触发）'],
    degradation: '不发射该族：开关无回声（tower 面必为 unsupported，两者同源）',
  },
  subagentCards: {
    seam: 'event-family',
    normalized: 'subagents.update（applied/key/degraded）/ subagents.conflict（env/active）+ tool.upsert 的子代理卡',
    consumers: ['桌面 子代理设置生效提示/任务卡', '移动端 任务卡', '编排层 SessionManager（子代理应用对账）'],
    degradation: '不发射该族：无子代理卡与生效提示（子代理面为 unsupported 时同源）',
  },
  // 本面是 `subagentCards` 的**字段级细化**（不是替换）：`subagentCards` 问「会不会出卡」，
  // 本面问「卡上的字段映射是否逐格表态并钉死」。二者引擎集合**完全重合**（七家都产卡：
  // 面级全 native，字段级逐格三态见 `SUBAGENT_CARD_FIELDS`）—— 面级声明**零新增信息量**，
  // 本面的全部价值在字段表（9 字段 × 8 引擎逐格三态）+ 字段级 conformance 断言。
  // 刻意不拆成 9 个面：这些字段同生共死（同一 `buildToolContent` 产出、同一张卡承载、
  // 同一批消费点），拆开只会产生「只支持 agentType 不支持 model」这类无操作意义的组合。
  subagentCardFields: {
    seam: 'event-family',
    normalized:
      'tool.upsert 子代理卡的字段映射（逐字段三态见 SUBAGENT_CARD_FIELDS）：taskPrompt(+Truncated/Missing) / progress.transcript / content.text（结果落点）/ subagent.stats / background / bgTracking / subagent.agentType / subagent.model(+modelSource) / subagent.name',
    consumers: [
      '桌面 MessageItem.tsx（taskExecBadge/modelBadge/modelDrift/roleBadge/statsMissing/nameBadge）',
      '移动端 TurnParts.tsx（同判据，共用 @shared/taskExecBadge）',
      '远端投影 settingsProjection.ts（字段逐项透传）',
      '子代理执行过程大窗（桌面 SubagentTranscript / 移动端 SubagentTranscript 的 header 名字徽标）',
    ],
    degradation:
      '字段合法缺席：stats 缺 → 卡内如实说明「用量不可得」（statsMissing）；taskPrompt 缺 → 中性占位（taskPromptMissing）；无终态通道 → bgTracking=detached 中性微标；引擎侧截断 → taskPromptTruncated 旗标如实标注；name 缺 → 不渲染名字徽标（旧引擎/历史卡）',
  },
  thinkingTier: {
    seam: 'event-family',
    normalized: 'thinking.update（current/available/model）',
    consumers: ['桌面 Composer 思考档选择器', '移动端 档位选择器'],
    degradation: '不发射该族：档位选择器隐藏（无档位面），下发值域退回静态表/快照',
  },
  steerAck: {
    seam: 'event-family',
    normalized: 'steer.confirmed（turnId/messageId：引擎真正消费该 steer 时）',
    consumers: ['编排层 SessionManager（延迟 user.echo 到真正消费）', '桌面/移动端 引导回显时序'],
    degradation: '不发射该族：受理后挂起，在工具终态与下段新输出之间（无新输出则 turn_end 后）回显；不伪造确认',
  },
  contextLostSignal: {
    seam: 'event-family',
    normalized: 'session.contextLost（reason/transcript：引擎侧上下文丢失）',
    consumers: ['编排层 SessionManager（上下文丢失判定/降级提示）', '桌面/移动端 错误提示'],
    degradation: '不发射该族：上下文丢失只能从通用 error 推断（判据更弱，不误报）',
  },
};

// ---------------------------------------------------------------- 声明表

type Cap = CapabilityDeclaration;
type A = CapabilityAnchor;

/** native 构造（必须带锚点）。 */
const N = (file: string, title: string, evidence?: string): Cap =>
  evidence ? { state: 'native', anchor: { file, title }, evidence } : { state: 'native', anchor: { file, title } };
/** emulated 构造（via + 负锚点 + 降级路径锚点，三件套齐备）。 */
const E = (via: string, negativeAnchor: A, pathAnchor: A): Cap => ({ state: 'emulated', via, negativeAnchor, pathAnchor });
/** unsupported 构造（机制级理由 + 双端 UI 收敛）。 */
const U = (reason: string, ui: string): Cap => ({ state: 'unsupported', reason, ui });

/**
 * 三态声明全表 —— **编译期穷举**：`satisfies Record<EngineId, Record<CapabilityFaceId, Cap>>`
 * 保证「新增引擎不填表」与「新增面不表态」都在 typecheck 阶段直接红。
 *
 * ⚠ 本表**只**表达引擎级能力上限。adapter 构造期版本门（claude 旧 CLI 摘 goal）
 * 造成的实例级差异由快照投影层向下修正，**不**在此表分叉。
 */
export const ENGINE_CAPABILITIES = {
  // ---------------------------------------------------------------- kimi（KAP）
  kimi: {
    readOnlyAttestation: N('src/main/engine/readOnlyCanary.test.ts', "Kimi：独立会话锁 manual + plan_mode:false；审批秒拒；初始化滞后回声不误报、断言后漂移阻断"),
    goal: N('test/conformance/capability.anchors.test.ts', 'kimi.goal：setGoal 写 profile agent_config.goal_objective 并归一为 goal.update'),
    goalLiveEdit: N('test/conformance/capability.anchors.test.ts', 'kimi.goalLiveEdit：supportsLiveGoalEdit 为真，busy 时走 goal_control:edit 原地改写不打断在跑回合'),
    steer: N('test/conformance/capability.anchors.test.ts', 'kimi.steer：活跃回合内注入 prompts:steer（返回 true）'),
    steerCancel: U(
      'KAP 的 steer 只有注入面，协议没有按消息 id 撤销已受理输入的端点或事件，受理后即无法撤回',
      '引导中行不显示撤回图标（只显示 spinner）；回合结束后可编辑/删除该排队项',
    ),
    fork: N('test/conformance/capability.anchors.test.ts', 'kimi.fork：POST /sessions/{id}:fork 取新会话 id'),
    compact: N('test/conformance/capability.anchors.test.ts', 'kimi.compact：POST /sessions/{id}:compact（一等 API）'),
    swarm: N('test/conformance/capability.anchors.test.ts', 'kimi.swarm：setSwarm 写 agent_config.swarm_mode 并回声 swarm.update'),
    tower: N('test/conformance/capability.anchors.test.ts', 'kimi.tower：setTower 写 agent_config.tower_mode/tower_base 并回声 tower.update'),
    // kimi 是 **unified 单档**（引擎级 secondary_model），不是逐角色 adapter 方法：
    // 角色模型经 `KapServerHost.setSecondaryModelProvider` 写 server 配置（client-path）。
    // 故标 emulated（客户端有真实下发路径，但非 adapter.setSubagentModels 接缝）。
    subagentRoles: E(
      'SessionManager 构造 KapServerHost 时注入 setSecondaryModelProvider → [secondary_model] 写 server 配置（unified 档，非逐角色）',
      { file: 'test/conformance/capability.anchors.test.ts', title: 'kimi 负锚点：不实现 setSubagentModels（统一档经 KapServerHost 下发）' },
      { file: 'src/main/engine/SessionManager.subagentApply.test.ts', title: 'kimi 统一子代理模型（host 级）：requestSubagentApply 触发空闲换代重启' },
    ),
    builtinAgentSwitches: U(
      'kimi 无编译期内置代理（子代理走统一 secondary_model 档），不存在「引擎硬编码、本端改不动」的具名代理',
      '设置页不渲染内置代理开关区',
    ),
    builtinAgentTakeovers: U(
      'kimi 无原生 agent 名注册面（无逐角色定义层），不存在可被顶替的内置代理名',
      '设置页不渲染同名接管区；角色按各自 slug 走统一档下发',
    ),
    nativeSlashCommand: U(
      'kimi 无专用命令端点：斜杠命令由引擎自行解析（NATIVE_SLASH_ENGINES 名单），不走 command() 通道',
      '斜杠路由按「引擎自解析」处理，不调 command()',
    ),
    // 命令目录：ACP 无「命令注册表」读取端点（kimi 的 ACP 面只有按需注入的 skill 回合），
    // 但**会话技能端点**（`GET /sessions/{id}/skills`）给出的技能清单 + 本端合成的 compact
    // 内置项构成同一份目录（归一形状一致），故 emulated（实现标识落 client-path，见 via）。
    commandCatalog: E(
      'KimiKapAdapter.refreshSkills：会话技能端点（GET /sessions/{id}/skills）+ 本端合成 compact 内置项 → commands.update（ACP 无命令注册表读取端点）',
      { file: 'src/main/engine/engineCapabilityAudit.test.ts', title: '★ kimi 负锚点：不实现 refreshCommands（目录由会话技能端点 + 本端合成）' },
      { file: 'src/main/engine/engineCapabilityAudit.test.ts', title: '★ kimi 命令目录路径：会话技能端点 → commands.update（含 compact 内置项）' },
    ),
    nativeSkillPrompt: U(
      'kimi 无原生技能注入面（协议无 skill 输入项），技能只能读文件全文文本展开',
      '技能路由退回文本展开路径',
    ),
    nativeInject: U(
      'kimi 无协议级历史注入面（KAP 无 replay 类端点），交接只能走文本种子重放',
      '交接回落 historySeed 文本重放',
    ),
    nativeDocumentAttach: N('test/conformance/capability.anchors.test.ts', 'kimi.nativeDocumentAttach：nativeDocumentExtensions 声明原生可直发的扩展名集合'),
    modelDocDetection: U(
      'KAP 无「当前模型文档输入能力」元数据端点，无法自动识别（只有本地扩展名集合）',
      '按「信任原生发送」的保守口径处理，不阻断发送',
    ),
    inFlightUsage: N('test/conformance/capability.anchors.test.ts', 'kimi.inFlightUsage：逐步 usage 累计进在途快照（三桶折叠）'),
    contextWindowPush: U(
      'kimi 的窗口来自 providers 快照（引擎自报），无 setContextWindow 接缝可下发主进程值',
      '窗口只从引擎自报帧学；冷启动期占用环可能暂缺（自愈）',
    ),
    askUserForm: N('test/conformance/capability.anchors.test.ts', 'kimi.askUserForm：审批请求出 permission.request 卡'),
    askUserFreeText: N('test/conformance/capability.anchors.test.ts', 'kimi.askUserFreeText：note 原文以 kind:other 回喂引擎'),
    planStream: N('test/conformance/capability.anchors.test.ts', 'kimi.planStream：无人值守 plan_review 投 plan.document（计划全文）'),
    backgroundLedger: N('test/conformance/capability.anchors.test.ts', 'kimi.backgroundLedger：background.task.started 广播计数快照'),
    turnEnvelope: N('test/conformance/capability.anchors.test.ts', 'kimi.turnEnvelope：空闲 turn.started 自起 bgTurn，turn.ended 以 background/goal-idle 收尾'),
    usageMetering: N('test/conformance/capability.anchors.test.ts', 'kimi.usageMetering：agent.status.updated 的 contextTokens 归一为 usage.update'),
    goalState: N('test/conformance/capability.anchors.test.ts', 'kimi.goalState：引擎 goal 快照归一为 goal.update'),
    swarmState: N('test/conformance/capability.anchors.test.ts', 'kimi.swarmState：引擎自发退出 swarm 经回声同步为 swarm.update'),
    towerState: N('test/conformance/capability.anchors.test.ts', 'kimi.towerState：引擎自发退出塔经回声同步为 tower.update'),
    // kimi 不产 `subagents.update`（那是「角色配置已应用」的回执族），但产**子代理卡**
    // （tool.upsert）。本面语义 = 子代理可见卡片，故按卡锚点声明 native。
    subagentCards: N('test/conformance/capability.anchors.test.ts', 'kimi.subagentCards：子代理活动出任务卡（tool.upsert）'),
    // 字段级细化（逐字段三态见 SUBAGENT_CARD_FIELDS）：kimi 产 taskPrompt/transcript/
    // resultText/agentType/model/stats（step/terminal 用量 + 补种后去重工具数），无 bgTracking
    //（缺省即 live，无需标注）。
    subagentCardFields: N('test/conformance/capability.subagentCard.test.ts', 'kimi.subagentCardFields：卡字段映射逐格钉死'),
    // 经源码核实：kimi 无 `thinking.update` 发射点；档位经 profile `agent_config.thinking`
    // 下发、值域由 providers 快照静态给出。故本面 = unsupported（**不发射该事件族**）。
    thinkingTier: U(
      'KAP 无 thinking 配置选项事件面（档位经 profile agent_config.thinking 下发、值域由 providers 快照静态给出），源码无 thinking.update 发射点',
      '档位选择器用静态/快照值域，不等待事件回声',
    ),
    steerAck: N(
      'test/conformance/capability.anchors.test.ts',
      'kimi.steerAck：transcript user_message 命中 prompt_id 时发 steer.confirmed',
      '主 agent transcript 的 item.ended(user_message) 以 prompt_ids 精确确认；placement=steer 与 opener 分别覆盖同回合与切回合消费',
    ),
    contextLostSignal: U(
      'KAP 无上下文丢失专用事件；会话丢失走通用 error 通道（reason 无结构）',
      '上下文丢失提示由通用 error 卡承载，不显示专用 contextLost 文案',
    ),
  },

  // ---------------------------------------------------------------- codex（app-server）
  codex: {
    readOnlyAttestation: N('src/main/engine/readOnlyCanary.test.ts', "Codex：read-only 沙箱 + never 审批 + multi_agent=false；L2 command/file/permissions 秒拒且无卡"),
    goal: N('test/conformance/capability.anchors.test.ts', 'codex.goal：thread/goal/set 建目标并归一为 goal.update'),
    goalLiveEdit: N('test/conformance/capability.anchors.test.ts', 'codex.goalLiveEdit：supportsLiveGoalEdit 为真（线程级元数据，busy 不打断）'),
    steer: N('test/conformance/capability.anchors.test.ts', 'codex.steer：活跃回合内 turn/steer 注入（返回 true）'),
    steerCancel: U(
      'codex app-server 的 turn/steer 无按 client_user_message_id 撤销的 RPC，受理后的 pending input 只能等 drain 或回合中断',
      '引导中行不显示撤回图标（只显示 spinner）；撤回入口仅对 steerCancel=true 的会话渲染',
    ),
    fork: E(
      'SessionManager.fork：codex 走**惰性分叉** —— 父进程只采集源线程 id 与回合锚点（CodexAdapter.forkSource），thread/fork 由分支自己的进程首启执行（writer 归属；见该处注释），非 adapter.fork 通道',
      { file: 'test/conformance/capability.anchors.test.ts', title: 'codex 负锚点：不实现 adapter.fork（走惰性分叉通道）' },
      { file: 'src/main/engine/codex/CodexAdapter.lazyFork.test.ts', title: '★ 首启执行 thread/fork：带 lastTurnId 锚点与 excludeTurns，回填新线程 id' },
    ),
    compact: N('test/conformance/capability.anchors.test.ts', 'codex.compact：thread/compact/start 起压缩'),
    swarm: U(
      'codex 无原生 swarm 模式开关（多代理由 collab 工具按需 spawn，非会话级模式位）',
      '桌面不渲染 ⚡ Swarm 控件（委派交由模型自主决策）',
    ),
    tower: U(
      'codex 无原生塔模式：多 Agent 编排由 collab 工具按需 spawn，不存在会话级「控制塔 + mission + worktree」协议位',
      '桌面不渲染 🗼 塔 控件与塔行条（编排交由引擎自身能力模型处理）',
    ),
    subagentRoles: N('test/conformance/capability.anchors.test.ts', 'codex.subagentRoles：setSubagentModels 记账并广播待生效'),
    builtinAgentSwitches: U(
      'codex 的内置角色模型经 agents.* 配置逐角色覆盖，无「进程级 env 开关」这一面',
      '设置页不渲染内置代理开关区',
    ),
    builtinAgentTakeovers: U(
      'codex 的内置角色经 agents.* 逐角色可覆盖，不存在「引擎硬编码、本端改不动」需顶替的具名代理',
      '设置页不渲染同名接管区',
    ),
    nativeSlashCommand: U(
      'codex 的原生命中走 promptSkill()（turn/start 的 skill 输入项），不走 command() 通道',
      '斜杠路由按「专用端点」处理，不调 command()',
    ),
    // 命令目录：本端**没有**目录读取路径，也没有 commands.update 发射点（负探针见
    // engineCapabilityAudit.test.ts），故 unsupported。契约 282 的如实口径：这条负探针
    // 证明的是「本端没读」（本端未接线目录读取），**不是**「协议没有」—— 本单元的探针
    // 没有枚举 codex app-server 的完整方法清单，故不得写成「app-server 无此端点」。
    // 若将来枚举到目录端点而本端未接：把本格升为 native/emulated 并补锚点。
    commandCatalog: U(
      '本端未接线命令目录读取（无读取方法、无 commands.update 发射点）：斜杠命令由 CLI 自解析，技能经 promptSkill 按名注入；codex app-server 是否暴露目录查询端点未经探针核实',
      '菜单只出本端 prompts/commands 扫描项；发送侧路由不查引擎注册表（未命中即原样透传）',
    ),
    nativeSkillPrompt: N('test/conformance/capability.anchors.test.ts', 'codex.nativeSkillPrompt：promptSkill 走 turn/start 的 skill 输入项'),
    nativeInject: U(
      'codex 无协议级历史注入面（app-server 无 replay 类端点），交接只能走文本种子重放',
      '交接回落 historySeed 文本重放',
    ),
    nativeDocumentAttach: U(
      'codex 未声明 nativeDocumentExtensions（源码注释明写原生文档 part 未声明），文档只能本地提取后注入',
      '全部文档扩展名走「本地文本提取 + 注入」，设置页覆盖开关对它不可达',
    ),
    modelDocDetection: N('test/conformance/capability.anchors.test.ts', 'codex.modelDocDetection：modelDocumentExtensions 按模型元数据给文档能力'),
    inFlightUsage: N('test/conformance/capability.anchors.test.ts', 'codex.inFlightUsage：在途快照与收尾同口径'),
    contextWindowPush: U(
      'codex 的窗口由引擎目录/快照自报，无 setContextWindow 接缝可下发主进程值',
      '窗口只从引擎自报学；冷启动期占用环可能暂缺（自愈）',
    ),
    askUserForm: N('test/conformance/capability.anchors.test.ts', 'codex.askUserForm：request_user_input 逐问出 permission.request'),
    askUserFreeText: N('test/conformance/capability.anchors.test.ts', 'codex.askUserFreeText：note 原文注入 answers 数组'),
    planStream: N('test/conformance/capability.anchors.test.ts', 'codex.planStream：item/completed 的 plan item 投 plan.document'),
    backgroundLedger: N('test/conformance/capability.anchors.test.ts', 'codex.backgroundLedger：spawn_agent 按接收线程广播 started'),
    turnEnvelope: N('test/conformance/capability.anchors.test.ts', 'codex.turnEnvelope：父线程 turn/started 自起 background 回合并完整收尾'),
    usageMetering: N('test/conformance/capability.anchors.test.ts', 'codex.usageMetering：tokenUsage 重放帧归一为 usage.update'),
    goalState: N('test/conformance/capability.anchors.test.ts', 'codex.goalState：thread/goal/updated 归一为 goal.update'),
    swarmState: U(
      'codex 无会话级 swarm 模式位，不存在 swarm.update 事件源',
      '不渲染 swarm 回声控件（与 swarm 面同为 unsupported）',
    ),
    towerState: U(
      'codex 无会话级塔模式位，不存在 tower.update 事件源',
      '不渲染塔回声控件（与 tower 面同为 unsupported）',
    ),
    subagentCards: N('test/conformance/capability.anchors.test.ts', 'codex.subagentCards：子代理线程事件映射为任务卡'),
    // 字段级细化：codex 与 antigravity 对未自报阶段诚实标 inherited/configured，权威到达后升格 engine；
    // stats 产出累计 totalTokens（来自 thread/tokenUsage/updated；不造耗时与工具数）且不报 bgTracking。
    // **multi-agent v2 的取证通道**（2026-10-04 实证）：v2 的 `spawn_agent` 只写私有
    // analytics 通道不发公开 item、子线程 `thread/started` 不发给父连接、任务书走
    // `InterAgentCommunication` 且被 history 投影排除 —— 三项元数据在通知面上全不可得。
    // 适配器改走两条**正规协议面**：`thread/list { parentThreadId }` 取生效模型/角色/
    // rollout 路径（实验面，initialize 已开 experimentalApi），rollout 头部按
    // `Message Type: NEW_TASK` + `Task name ≡ agent_path` 信封认领任务书全文。
    // 任一环节不可用（旧版引擎 / 读盘失败）即静默回落 inherited + taskPromptMissing。
    subagentCardFields: N('test/conformance/capability.subagentCard.test.ts', 'codex.subagentCardFields：卡字段映射逐格钉死（含 modelSource 诚实性与 v2 thread/list 取证）'),
    // 经源码核实：codex 无 `thinking.update` 发射点；档位随 turn/start 的
    // collaborationMode.reasoning_effort 下发。故本面 = unsupported。
    thinkingTier: U(
      'codex 无档位值域事件（thinking.update）：档位随 turn/start 的 collaborationMode.reasoning_effort 下发，值域由本地静态表给出',
      '档位选择器用静态表值域（CODEX_EFFORTS），不等待事件回声',
    ),
    steerAck: N('test/conformance/capability.anchors.test.ts', 'codex.steerAck：pending input 被消费时发 steer.confirmed'),
    contextLostSignal: U(
      'codex app-server 无上下文丢失专用事件；会话冲突走通用 error/session 重建通道',
      '上下文丢失提示由通用 error 卡承载',
    ),
  },

  // ---------------------------------------------------------------- opencode
  opencode: {
    readOnlyAttestation: N('src/main/engine/readOnlyCanary.test.ts', "OpenCode：会话 permissions deny * + 纯读 allow；permission.asked 秒拒；422 fail-closed"),
    goal: U(
      'opencode 协议无 goal 概念（无目标驱动/续跑语义），无法原生建 goal',
      '桌面/移动端隐藏 goal 入口，goal 提交退回普通 prompt 回合',
    ),
    goalLiveEdit: U(
      'opencode 无 goal 面，故无「中途替换」语义',
      'busy 时无 goal 编辑入口可显隐（goal 面同为 unsupported）',
    ),
    // **v1→v2 后由 emulated 升为 native**：v2 把「排队/插话」做成了 prompt 的
    // **投递方式**（`delivery:"steer"|"queue"`）而不是两个端点 —— 真机实测（v2.0.20）：
    // 投递 +7.3s、`session.inbox.delivered` +22.0s、`turn.ended` +49.0s 且只一次，
    // 即该输入在**当前回合的步边界**被消费（同回合插话，不是排到下一轮）。
    steer: N('test/conformance/capability.anchors.test.ts', 'opencode.steer：prompt 带 delivery:"steer" 注入在途回合（200 + Inbox 回执 → true）'),
    steerCancel: N('src/main/engine/opencode/OpencodeAdapter.test.ts', 'cancelSteer：DELETE inbox 后由 session.inbox.cancelled 确认'),
    fork: N('test/conformance/capability.anchors.test.ts', 'opencode.fork：POST /api/session/{id}/fork 服务端复制历史'),
    compact: N('test/conformance/capability.anchors.test.ts', 'opencode.compact：POST /api/session/{id}/compact（v2 无参；v1 是 /summarize）'),
    swarm: U(
      'opencode 无会话级 swarm 模式开关（agent 由配置逐角色定义，无模式位）',
      '桌面不渲染 ⚡ Swarm 控件',
    ),
    tower: U(
      'opencode 无原生塔模式：子会话由 agent 配置逐角色定义，不存在「控制塔 + mission + worktree」协议位',
      '桌面不渲染 🗼 塔 控件与塔行条',
    ),
    subagentRoles: E(
      'SessionManager.buildAdapter：opencode 的角色模型经 spawn 级 OPENCODE_CONFIG_CONTENT 的 agent.<name>.model 下发（非 adapter 方法）',
      { file: 'test/conformance/capability.anchors.test.ts', title: 'opencode 负锚点：不实现 setSubagentModels（角色经 spawn 配置下发）' },
      { file: 'src/main/engine/SessionManager.subagentApply.test.ts', title: '共享 server 引擎（opencode）：全引擎空闲才重启，且只重启一次' },
    ),
    builtinAgentSwitches: U(
      'opencode 的内置角色经 OPENCODE_CONFIG_CONTENT 逐角色可覆盖，无进程级 env 开关面',
      '设置页不渲染内置代理开关区',
    ),
    builtinAgentTakeovers: U(
      'opencode 的内置角色经 agent.<name>.model 逐角色可覆盖，无硬编码不可改项需顶替',
      '设置页不渲染同名接管区',
    ),
    nativeSlashCommand: N('test/conformance/capability.anchors.test.ts', 'opencode.nativeSlashCommand：command 走 POST /api/session/{id}/command 端点'),
    commandCatalog: N(
      'src/main/engine/engineCapabilityAudit.test.ts',
      '★ opencode 命令目录探针：GET /api/command 拉取归一为 commands.update（改坏即红）',
      '服务端命令清单一等端点：`GET /api/command` → commands.update + 拦截表（OpencodeAdapter.refreshCommands；v2 起 rows 兼容裸数组与 {data:[]} 两形）。探针用例断言调用的**端点路径字面量** `/api/command`（不 import `OC_V2_ROUTES.commands`，避免常量与断言同源假绿；出处 opencodeProtocol.ts 的 v2 协议实测）。',
    ),
    nativeSkillPrompt: U(
      'opencode 无 skill 输入项（技能经 command 端点 + 模板展开），无独立 promptSkill 通道',
      '技能路由走 command() 模板展开路径',
    ),
    // **v2 原生实现**：v2 用 `POST /api/experimental/session/import` 交一份
    // `{info,messages}` 让服务端**建**会话（会话 id 由客户端给）。真机实证：
    // 导入后模型能复述历史暗号与工具结果（探针 `.dev/ocv2-probe/probe-import.mjs`）。
    nativeInject: N('test/conformance/capability.anchors.test.ts', 'opencode.nativeInject：nativeInjectTransport 提供 v2 结构化导入句柄（import/delete/readMessageIds）'),
    nativeDocumentAttach: N('test/conformance/capability.anchors.test.ts', 'opencode.nativeDocumentAttach：nativeDocumentExtensions 声明 .pdf 可直发'),
    modelDocDetection: N('test/conformance/capability.anchors.test.ts', 'opencode.modelDocDetection：modelDocumentExtensions 按模型目录给文档能力'),
    inFlightUsage: N('test/conformance/capability.anchors.test.ts', 'opencode.inFlightUsage：session.step.ended 逐步值进在途快照'),
    contextWindowPush: U(
      'opencode 的窗口由运行时目录/引擎自报，无 setContextWindow 接缝',
      '窗口只从引擎自报学；冷启动期占用环可能暂缺（自愈）',
    ),
    askUserForm: N(
      'test/conformance/capability.anchors.test.ts',
      'opencode.askUserForm：form.created 逐问出 permission.request 卡（题干取 description、载荷按 fields[].key）',
    ),
    askUserFreeText: N(
      'test/conformance/capability.anchors.test.ts',
      'opencode.askUserFreeText：note 原文按服务端字段 key（q0）提交 form reply',
      // 真机实证（v2.0.22，探针 `scripts/probe-opencode-form.mjs`）：`Form.Answer` 是
      // `Record<fields[].key, Value>`，键由**服务端**定（question 工具给 `q0/q1/…`）。
      // 此前适配器固定用保留键 `value` 提交 → 服务端 `validateAnswer` 回
      // 400 `Unknown form field: value`，选项与自由文本两条路同时失效（2026-10-01
      // 用户报告的「点选项没反应 / 输入内容发出去就没了」）。现按 `fields[].key` 组装。
      'native: note 原文作该字段的 string 值提交（question 工具声明 `custom:true`，任意字符串合法）',
    ),
    // **2.2.2 待办真源**：2.1.0+ 在 `experimental.todo` opt-in 后重新提供 `todowrite`
    // 工具；成功帧的 `metadata.todos` 归一为 `plan.update`（待办行条）。它**只**产
    // plan.update、不产 plan.document —— 计划模式的长文仍须由正文兜底提升（见
    // `@shared/messageFold` 的 `planStreamsAsText`）。工具面是否出现同时受 CLI 版本、
    // 用户显式 `todo:false` 与 managed 配置覆盖三重约束。
    planStream: N(
      'test/conformance/capability.anchors.test.ts',
      'opencode.planStream：todowrite 成功帧归一为 plan.update（待办行条）',
      '2.1.0+ opt-in；2.0.x / 用户显式 todo:false / managed 覆盖时工具不存在（零帧、无行条，不伪造）；' +
        '只产 plan.update（待办行条），不产 plan.document —— 计划模式正文仍经 planStreamsAsText 兜底提升',
    ),
    backgroundLedger: N('test/conformance/capability.anchors.test.ts', 'opencode.backgroundLedger：subagent input.background=true 广播 started'),
    turnEnvelope: N('test/conformance/capability.anchors.test.ts', 'opencode.turnEnvelope：session.execution.started 自起回合并以 background/task 收尾'),
    usageMetering: N('test/conformance/capability.anchors.test.ts', 'opencode.usageMetering：resume 水位补推发 usage.update'),
    goalState: U(
      'opencode 无 goal 概念，不存在 goal.update 事件源',
      'GoalBar 不出现（与 goal 面同为 unsupported）',
    ),
    swarmState: U(
      'opencode 无 swarm 模式位，不存在 swarm.update 事件源',
      '不渲染 swarm 回声控件',
    ),
    towerState: U(
      'opencode 无塔模式位，不存在 tower.update 事件源',
      '不渲染塔回声控件（与 tower 面同为 unsupported）',
    ),
    // opencode 不产 `subagents.update`（角色配置回执族），但产**子代理卡**（tool.upsert）。
    subagentCards: N('test/conformance/capability.anchors.test.ts', 'opencode.subagentCards：子会话转录还原为父卡条目'),
    // 字段级细化：opencode 产 taskPrompt/transcript/resultText/agentType/model（权威值，标 modelSource='engine'）与
    // stats（客户端累计 totalTokens）；无 bgTracking（缺省即 live）。
    subagentCardFields: N('test/conformance/capability.subagentCard.test.ts', 'opencode.subagentCardFields：卡字段映射逐格钉死（model 与 stats 均为 native）'),
    // 经源码核实：opencode 无 `thinking.update` 发射点；档位随请求体 `variant` 下发。
    thinkingTier: U(
      'opencode 无档位值域事件（thinking.update）：档位随请求体 variant 下发，值域由模型目录给出',
      '档位选择器用模型目录值域，不等待事件回声',
    ),
    // 引擎对**每条** inbox 条目都会在真正消费时发 `session.inbox.delivered`（带 inboxID）
    // —— 恰是 steer 的确认锚点。适配器按「我们投过的 inboxID」过滤后发 `steer.confirmed`，
    // 故 `steerConfirmable = true`：`SessionManager` 等真实消费确认；60s 仅审计，
    // 未确认项在 turn.ended 前按 steer.cancelled(reason:'engine') 结清，不补假回显。
    steerAck: N('test/conformance/capability.anchors.test.ts', 'opencode.steerAck：session.inbox.delivered 命中 inboxID → steer.confirmed'),
    contextLostSignal: U(
      'opencode SSE 无上下文丢失专用事件；会话丢失走通用 error/重建通道',
      '上下文丢失提示由通用 error 卡承载',
    ),
  },

  // ---------------------------------------------------------------- omp（RPC 协议的 oh-my-pi）
  //
  // oh-my-pi 的唯一接入形态（RPC 协议壳 `omp --mode rpc-ui`；旧 ACP 壳已移除）。
  // 事实底座 = `.dev/omp-protocol-research/32-RPC-DATA-SUPPORT-REPORT.md`（真机帧级支撑度：
  // 充足 10 / 部分 4 / 不足 1=审批）+ `src/main/engine/omp/` 实现。
  'omp': {
    readOnlyAttestation: N('src/main/engine/readOnlyCanary.test.ts', "OMP：--no-tools 读白名单 + always-ask；L2 审批在 upsert 前 Deny 秒拒；工具面断言"),
    goal: N(
      'test/conformance/capability.anchors.test.ts',
      'omp.goal：goal 命令建目标并归一为 goal.update',
      'RPC `goal` 命令（op: create/pause/resume/drop）+ `goal_updated` 事件（raw/26），并经 spawn 级 `--config` overlay 下发 `goal.continuationModes:["rpc"]` —— 不下发则建完 goal 引擎不动（raw/26/goal-a-default.jsonl 实测 create 后 0 次 agent_start）。',
    ),
    goalLiveEdit: N(
      'test/conformance/capability.anchors.test.ts',
      'omp.goalLiveEdit：supportsLiveGoalEdit 为真，busy 时 goal replace 原地改目标且不打断回合',
      'OMP 19.8.7+ 原生 `/goal set <objective>` 原地替换目标；在途回合必须带 `streamingBehavior:"steer"`，新 goal context 同轮下发且不中断回合',
    ),
    steer: N(
      'test/conformance/capability.anchors.test.ts',
      'omp.steer：steer 帧注入在途回合（受理即回返回 true）',
      '`{type:"steer", message, images?}` ack 1–8ms 受理即回（raw/24/s1、s6）；投递点在工具批边界，且在途可中断工具会被立刻切断（raw/23/control 实测）。',
    ),
    steerCancel: U(
      'omp RPC 19.8.11 虽有 remove_queued_message，但只按文本删除首个匹配项；steer 无 client id 回显，queue_update/get_state 仅给文本与 liveSteered 计数，消费期 messageId 也不能用于撤回，契约 446 下无法可靠按 messageId 撤回',
      '引导中行不显示撤回图标（只显示 spinner）；回合结束后可编辑/删除该排队项',
    ),
    fork: E(
      'SessionManager.forkSession：omp 不实现 adapter.fork，走历史种子重放（serializeHistory 注入新会话）',
      { file: 'test/conformance/capability.anchors.test.ts', title: 'omp 负锚点：不实现 adapter.fork（走历史种子重放降级）' },
      { file: 'src/main/engine/SessionManager.seedGate.test.ts', title: '★ fork（全量档）后首发 prompt：种子原样送达，不被 40k 地板砍' },
    ),
    compact: N(
      'test/conformance/capability.anchors.test.ts',
      'omp.compact：compact 命令 + auto_compaction_start/end 归一为压缩卡',
      '手动路径响应 data 5 键（**无 tokensAfter**）且**零事件审计**（raw/28/a-compaction 三跑 0 帧）；自动链 `auto_compaction_start{reason,action}` → `end{aborted,willRetry,result}`（raw/28/d-overflow-natural）。两条路径都收卡（契约 349 回执归一：失败绝不冒认成功）。',
    ),
    swarm: U(
      'omp 无会话级 swarm 模式开关（子代理由 task 工具按需派发，协议里没有并发/集群模式位）',
      '桌面不渲染 ⚡ Swarm 控件（委派交由模型自主决策）',
    ),
    tower: U(
      'omp 无原生塔模式：subagent 派发是按需工具调用，不存在「控制塔 + mission + worktree」的会话级协议位与磁盘协议',
      '桌面不渲染 🗼 塔 控件与塔行条',
    ),
    subagentRoles: E(
      'SessionManager.buildAdapter：omp 的角色模型经 spawn 级 config overlay（`task.agentModelOverrides`，`--config` 下发）生效，不是 adapter 方法',
      { file: 'test/conformance/capability.anchors.test.ts', title: 'omp 负锚点：不实现 setSubagentModels（角色经 spawn 级 config overlay 下发）' },
      { file: 'src/main/engine/SessionManager.subagentApply.test.ts', title: '空闲会话：立即挂起（改动即刻生效，下次发送读新配置）' },
    ),
    builtinAgentSwitches: U(
      'omp 的内置角色经 spawn 级 config overlay 逐角色可覆盖，协议里不存在进程级 env 开关面',
      '设置页不渲染内置代理开关区',
    ),
    builtinAgentTakeovers: U(
      'omp 的内置角色经 config overlay 逐角色可覆盖，不存在「引擎硬编码、本端改不动」需顶替的具名代理',
      '设置页不渲染同名接管区',
    ),
    nativeSlashCommand: U(
      'omp 的斜杠命令由引擎自解析（NATIVE_SLASH_ENGINES 名单），不走 command() 专用端点',
      '斜杠路由按「引擎自解析」处理，不调 command()',
    ),
    // 命令目录（本面）：RPC 有**注册表拉取端点** `get_available_commands`（pull 与推送
    // `available_commands_update` 实测逐字节一致，raw/2a/a-catalog-skill.jsonl），本端已接线
    // （`refreshCommands`）→ 判 native。这与 claude/kimi 的「只有服务端推送」不同：
    // 那三家靠推送合成（emulated + client-path via），本家有真拉取端点。
    commandCatalog: N(
      'test/conformance/capability.anchors.test.ts',
      'omp.commandCatalog：get_available_commands 拉取归一为 commands.update',
      '一等拉取端点：`get_available_commands`（48 条 pull≡push 逐字节一致，raw/2a）；推送帧 `available_commands_update` 同源归一 —— 双路都吃，且 pull 是 `commandsReady` 的闭合通道。',
    ),
    nativeSkillPrompt: U(
      'omp 无 skill 输入项（`/skill:<name>` 走普通 prompt、未知 skill 回落普通 prompt），无独立 promptSkill 通道',
      '技能路由退回「读技能文件全文 + base dir 提示」的文本展开路径',
    ),
    nativeInject: U(
      'omp 无协议级历史注入面（RPC 面没有 replay 类端点），交接只能走文本种子重放',
      '交接回落 historySeed 文本重放',
    ),
    nativeDocumentAttach: U(
      'omp 未声明 nativeDocumentExtensions（RPC 的 prompt 只有文本与图片 part，无原生文档 part），文档只能本地提取后注入',
      '全部文档扩展名走「本地文本提取 + 注入」，设置页覆盖开关对它不可达',
    ),
    modelDocDetection: U(
      'omp 无「当前模型文档输入能力」元数据面（ModelInfo 无文档模态字段），无法自动识别',
      '按「信任原生发送」的保守口径处理，不阻断发送',
    ),
    inFlightUsage: N(
      'test/conformance/capability.anchors.test.ts',
      'omp.inFlightUsage：在途快照先收子代理增量再返回',
      '逐消息 `usage` 是**逐 API 调用增量**（禁差分；raw/22 三样本之和逐位等于 stats.total），故中途累计可靠（旧 ACP 壳该面缺席）。',
    ),
    contextWindowPush: N('test/conformance/capability.anchors.test.ts', 'omp.contextWindowPush：setContextWindow 下发后 usage.update 带 size'),
    askUserForm: N(
      'test/conformance/capability.anchors.test.ts',
      'omp.askUserForm：rpc-ui ask 富帧出 permission.request 提问卡',
      '`--mode rpc-ui` 下 `set_ask_dialog{enabled:true}` 为 `ui.askDialog` 开启整单富帧 `extension_ui_request{method:"ask",questions[]}`（raw/25/ask-hosttools）。**`omp 19.1.0` 起 RPC 宿主无条件提供 `ui.formDialog`**，`ask` 工具因此改发整张 HTML `<form>`（`{method:"form",html}`，无 opt-in）：适配器按字段降维成逐问卡并一次性回 `{data:{字段:提交值}}`（`ompHtmlForm` 解析，口径对齐上游 `html-form/parse.ts`）。19.1.0 之前仍可能是逐字段回退 `{method:"select",options:[...,"Other (type your own)"]}` + `input`/`editor`（RPC 无 formDialog 时）。审批是同传输的另一形态 `{method:"select",options:["Approve","Deny"]}`（raw/25/approval），靠选项集合精确分流。',
    ),
    askUserFreeText: N(
      'test/snapshot/omp.replay.test.ts',
      'question-choice-free-text：原生提问自由文本端到端作答并完成回合',
      '富帧 `ask` 直接写入 `customInput`；`method:"form"`（19.1.0+）把自由文本作为该字段的提交值（单选=字符串、复选组=数组），宿主自备"Other"位（只有引擎 `other` 为真时才可给，凭空多给会让引擎 `parseFormChoice` 抛错）；回退 `select`（含 `Other (type your own)`）走两步接力：先回 `Other` 选项再自动回填紧随的 `input`/`editor` 帧（不出第二张卡），绝不把自由文本塞进 `select.value`；原生 `input`/`editor` 直接以 `note` 回 `value`。',
    ),
    planStream: N(
      'test/conformance/capability.anchors.test.ts',
      'omp.planStream：todo_reminder/todo_updated 归一为 plan.update（计划轴走 todo）',
      '19.6.1 及之前 RPC 不可达 plan（负验证三连：47 命令无 plan/goal、25 键无 plan 字段、`/plan` 落回普通 prompt，raw/26/todo-plan.jsonl）；19.8.3 起已接入原生 RPC plan 模式（`/plan on|off|<task>`、`get_state.planModeEnabled`、计划审批 `select` 带 `approval:true` 与 `planFilePath` 读取完整方案并投 `planReview:true` / 无人值守投 `plan.document`），同时保留 **todo 轴**（`todo_reminder{todos[]}` + `get_state.todoPhases` 恢复快照 + 19.8.7 起 `todo_updated{phases[]}` 工具外变更 → `plan.update`）。注：计划审批无 feedback/note 入参，`planReviewCarriesNote` 仍为 false；赛马只读角色仍保持 `planMode:false`（无人可点退出审批）。',
    ),
    backgroundLedger: N(
      'test/conformance/capability.anchors.test.ts',
      'omp.backgroundLedger：异步作业与 agent_end{awaitingAsyncWork} 广播 background.status started',
      'RPC 有**真终态事件**（`agent_end{isTerminal}` + `session_settled` 权威完结，raw/23/events）→ 用共享 `backgroundLedger` 登记/减记（**不是** ACP 那套回执文本嗅探）；减记源：`details.async.state!=="running"` / `agent_end{isTerminal}` / `session_settled` 一次清空，只向少计容错。',
    ),
    turnEnvelope: N('test/conformance/capability.anchors.test.ts', 'omp.turnEnvelope：空闲 agent_start 自起 host=false 回合并由 session_settled 收尾'),
    usageMetering: N(
      'test/conformance/capability.anchors.test.ts',
      'omp.usageMetering：contextUsage 拉取归一为 usage.update（活动窗口口径）',
      '`get_session_stats.contextUsage{tokens,contextWindow,percent}` 一拉即得（raw/22），口径是**活动窗口**（压缩即重置 49796→26901）→ 只喂上下文水位/占用环；历史累计台账仍由本程序自建，协议不提供 lifetime。',
    ),
    goalState: N('test/conformance/capability.anchors.test.ts', 'omp.goalState：goal_updated 归一为 goal.update（dropped 即清）'),
    swarmState: U(
      'omp 无会话级 swarm 模式位，协议里不存在 swarm.update 事件源',
      '不渲染 swarm 回声控件（与 swarm 面同为 unsupported）',
    ),
    towerState: U(
      'omp 无会话级塔模式位，协议里不存在 tower.update 事件源',
      '不渲染塔回声控件（与 tower 面同为 unsupported）',
    ),
    subagentCards: N('test/conformance/capability.anchors.test.ts', 'omp.subagentCards：task 工具调用开子代理卡（toolKind=task）'),
    subagentCardFields: N('test/conformance/capability.subagentCard.test.ts', 'omp.subagentCardFields：卡字段映射逐格钉死'),
    thinkingTier: N(
      'test/conformance/capability.anchors.test.ts',
      'omp.thinkingTier：thinking_level_changed/config_update 归一为 thinking.update',
      '`set_thinking_level` **无 data 回执**（raw/29/thinking：事件先于响应、非法值静默降级、xhigh→high clamp）→「生效」只认 `thinking_level_changed` / `config_update` 两个事件，绝不把「发出去」当「已生效」（红线 1 的 omp 思考档旧伤就出在这里）。',
    ),
    steerAck: E(
      'SessionManager.steerInner：omp 不打 steerConfirmable（RPC 的 steer 不回声任何 client id），受理后挂起，在工具终态与下段新输出之间（无输出则 turn_end 后）回显',
      { file: 'test/conformance/capability.anchors.test.ts', title: 'omp 负锚点：不产 steer.confirmed（不打 steerConfirmable）' },
      { file: 'src/main/engine/SessionManager.remoteQueue.test.ts', title: '主进程权威队列：steer 未命中队列项 → reject' },
    ),
    contextLostSignal: U(
      'omp 无上下文丢失专用事件（协议没有 session.contextLost 形态）；超窗只有 `errorId` 位掩码，而它只出现在实时 assistant 帧、事后拉取拿不到 → 判据比专用事件弱',
      '上下文丢失提示由通用 error 卡承载，不显示专用 contextLost 文案',
    ),
  },

  // ---------------------------------------------------------------- claude（CLI stream-json）
  claude: {
    readOnlyAttestation: N('src/main/engine/readOnlyCanary.test.ts', "Claude：--disallowedTools + 锁 default；L2 写/执行/ExitPlanMode 秒拒且无卡"),
    goal: N('test/conformance/capability.anchors.test.ts', 'claude.goal：setGoal 经 stdin 发 /goal 文本'),
    goalLiveEdit: U(
      'claude setGoal 等引擎静默（CLI 无「busy 时替换目标」语义），supportsLiveGoalEdit 缺省',
      'busy 时隐藏 goal 编辑入口；goal 提交退回 FIFO 队列',
    ),
    steer: N(
      'test/conformance/capability.anchors.test.ts',
      'claude.steer：带 uuid 的 user 消息写进 stream-json stdin 注入在途回合（返回 true）',
      '本机探针 scripts/probe-claude-steer.mjs（CLI 2.1.287）实测：工具执行中写入 → command_lifecycle{queued} → {started}（工具边界）→ 单条 result ⇒ 同回合插话。协议能力位 msg_lifecycle_v1 为必要条件（无命运帧则无法确认消费，steer() 直接返回 false 走 FIFO 降级）。',
    ),
    steerCancel: N('src/main/engine/claude/ClaudeAdapter.steer.test.ts', 'cancelSteer：cancel_async_message 按 uuid 撤回'),
    fork: E(
      'SessionManager.forkSession：claude 走 forkClaudeTranscript 复制转录 + --fork-session（引擎侧真分支，但非 adapter.fork 通道）',
      { file: 'test/conformance/capability.anchors.test.ts', title: 'claude 负锚点：不实现 adapter.fork（走转录复制通道）' },
      { file: 'src/main/engine/SessionManager.seedGate.test.ts', title: '★ fork（全量档）后首发 prompt：种子原样送达，不被 40k 地板砍' },
    ),
    compact: N('test/conformance/capability.anchors.test.ts', 'claude.compact：compact_boundary 回灌 usage.update（压缩后水位）'),
    swarm: U(
      'claude 无会话级 swarm 模式开关（Task 工具按需派发，无模式位）',
      '桌面不渲染 ⚡ Swarm 控件',
    ),
    tower: U(
      'claude 无原生塔模式：Agent/Workflow/Agent Teams 各有多 Agent 面，但没有「控制塔 + mission 协议 + 逐 mission worktree」这一整套（其 worktree 隔离是单次调用参数，不是会话级模式）',
      '桌面不渲染 🗼 塔 控件与塔行条（claude 的多 Agent 面各自已有专属可视化）',
    ),
    subagentRoles: N('test/conformance/capability.anchors.test.ts', 'claude.subagentRoles：setSubagentModels 记账并广播待生效'),
    builtinAgentSwitches: N('test/conformance/capability.anchors.test.ts', 'claude.builtinAgentSwitches：开关变更记账并广播待生效'),
    builtinAgentTakeovers: N('test/conformance/capability.anchors.test.ts', 'claude.builtinAgentTakeovers：同名接管记账并广播待生效'),
    nativeSlashCommand: U(
      'claude 的斜杠命令由 CLI 自解析（NATIVE_SLASH_ENGINES 名单），不走 command() 通道',
      '斜杠路由按「引擎自解析」处理，不调 command()',
    ),
    // 命令目录：CLI 无目录端点，目录随 `system/init` 的 `slash_commands`/`skills` **推送**
    //（每回合重发；另有本端内置缓存兜底），故 emulated（client-path）。
    commandCatalog: E(
      'ClaudeAdapter init：system/init 的 slash_commands/skills → commands.update（CLI 无目录端点；本端内置缓存兜底）',
      { file: 'src/main/engine/engineCapabilityAudit.test.ts', title: '★ claude 负锚点：不实现 refreshCommands（目录随 init 的 slash_commands 携带）' },
      { file: 'src/main/engine/engineCapabilityAudit.test.ts', title: '★ claude 命令目录路径：init.slash_commands → commands.update' },
    ),
    nativeSkillPrompt: U(
      'claude 无 skill 输入项（技能经斜杠自解析 + 文件展开），无独立 promptSkill 通道',
      '技能路由退回文本展开路径',
    ),
    nativeInject: U(
      'claude 无协议级历史注入面（CLI 无 replay 端点），交接只能走文本种子重放',
      '交接回落 historySeed 文本重放',
    ),
    nativeDocumentAttach: U(
      'claude 未声明 nativeDocumentExtensions（其源码注释亦明写原生文档 part 未声明），文档只能本地提取后注入',
      '全部文档扩展名走「本地文本提取 + 注入」，设置页覆盖开关对它不可达',
    ),
    modelDocDetection: U(
      'claude 无模型文档能力元数据面（CLI 不回传），无法自动识别',
      '按「信任原生发送」的保守口径处理，不阻断发送',
    ),
    inFlightUsage: N('test/conformance/capability.anchors.test.ts', 'claude.inFlightUsage：帧流已见 usage → 在途快照非空'),
    contextWindowPush: N('test/conformance/capability.anchors.test.ts', 'claude.contextWindowPush：setContextWindow 下发后 usage.update 带 size'),
    askUserForm: N('test/conformance/capability.anchors.test.ts', 'claude.askUserForm：AskUserQuestion 出 permission.request 提问卡'),
    askUserFreeText: N('test/conformance/capability.anchors.test.ts', 'claude.askUserFreeText：note 原文进 answers 映射'),
    planStream: N('test/conformance/capability.anchors.test.ts', 'claude.planStream：ExitPlanMode 计划文本投 plan.document'),
    backgroundLedger: N('test/conformance/capability.anchors.test.ts', 'claude.backgroundLedger：run_in_background 的 Bash 与 local_workflow 的 task_started 广播 started'),
    turnEnvelope: N('test/conformance/capability.anchors.test.ts', 'claude.turnEnvelope：空闲 system/init 认领注入回合并以 background/task 收尾'),
    usageMetering: N('test/conformance/capability.anchors.test.ts', 'claude.usageMetering：stream_event 的 usage 归一为 usage.update'),
    goalState: N('test/conformance/capability.anchors.test.ts', 'claude.goalState：goal 生命周期事件归一为 goal.update'),
    swarmState: U(
      'claude 无 swarm 模式位，不存在 swarm.update 事件源',
      '不渲染 swarm 回声控件',
    ),
    towerState: U(
      'claude 无塔模式位，不存在 tower.update 事件源',
      '不渲染塔回声控件（与 tower 面同为 unsupported）',
    ),
    subagentCards: N('test/conformance/capability.anchors.test.ts', 'claude.subagentCards：Task 工具调用开子代理卡'),
    // 字段级细化：claude 产结构化 `subagent.stats`（totalTokens/totalDurationMs/
    // totalToolUseCount，:2140/:3034/:3114）；不产 modelSource（模型恒为引擎自报
    // 权威值 resolvedModel，全文件无 modelSource 写入）与 bgTracking。
    subagentCardFields: N('test/conformance/capability.subagentCard.test.ts', 'claude.subagentCardFields：卡字段映射逐格钉死（含三键 stats）'),
    // 经源码核实：claude 无 `thinking.update` 发射点；档位走 spawn flag/`--effort`
    // 与 prompt 载荷。故本面 = unsupported。
    thinkingTier: U(
      'claude 无档位值域事件（thinking.update）：档位走 --effort 启动旗标与 prompt 载荷，值域由 CLI 自报解析',
      '档位选择器用 CLI 解析出的值域，不等待事件回声',
    ),
    steerAck: N(
      'test/conformance/capability.anchors.test.ts',
      'claude.steerAck：command_lifecycle{state:started} 命中本端 uuid → steer.confirmed',
      '命运帧语义（上游 schema 原文）：started = 该命令被回合消费（drains into a turn），正是「模型真的会看到」的锚点；cancelled/discarded/refused = 未进模型（如实撤销确认并记 compat 审计），completed 仅表示消费它的回合收尾（折进在飞回合时早于 result，故不作确认锚点、仅兜底清账）。',
    ),
    contextLostSignal: U(
      'claude 无上下文丢失专用事件；会话丢失走 resume 失败 + 通用 error 通道',
      '上下文丢失提示由通用 error 卡承载',
    ),
  },

  // ---------------------------------------------------------------- dsh
  dsh: {
    readOnlyAttestation: N('src/main/engine/readOnlyCanary.test.ts', "DSH：/permission read-only fail-closed；审批瀑布秒拒；配置被拒阻断启动"),
    goal: N('test/conformance/capability.anchors.test.ts', 'dsh.goal：goal/change 归一为 goal.update（相位直传）'),
    goalLiveEdit: U(
      'dsh 无「busy 时替换 goal」语义（goal 状态由服务端快照驱动，替换走 clear+set），supportsLiveGoalEdit 缺省',
      'busy 时隐藏 goal 编辑入口；goal 提交退回 FIFO 队列',
    ),
    steer: N('test/conformance/capability.anchors.test.ts', 'dsh.steer：无在途回合时返回 false（客户端走排队降级）'),
    steerCancel: N('src/main/engine/dsh/DshAdapter.cancelSteer.test.ts', 'cancelSteer：updateQueue remove 按 itemId 撤回'),
    fork: N('test/conformance/capability.anchors.test.ts', 'dsh.fork：无连接时返回 null（客户端走种子重放降级）'),
    compact: N(
      'test/conformance/capability.anchors.test.ts',
      'dsh.compact：经 commands/execute 发 /compact（standard/ptc/cordis 挂载 command-compact；minimal 未挂载 → 未注册降级文案）',
      '实测（隔离 DSH_HOME 起 dsh web + 带对照）：`commands/execute /compact` → `{"kind":"success","text":"No compactable history yet."}`（**真命令**；对照未注册命令只回 `{ok:true}` 无 result）。preset 挂载差异见 packages/bundle/web-app/presets/*.patch.yml。',
    ),
    swarm: U(
      'dsh 无 swarm 模式位：子代理派发由宿主的 spawn provider 决定，协议上没有可切换的并发/集群开关',
      '桌面不渲染 ⚡ Swarm 控件',
    ),
    tower: U(
      'dsh 无塔模式位：子代理派发由宿主 spawn provider 决定，协议上没有控制塔/mission/worktree 编排层',
      '桌面不渲染 🗼 塔 控件与塔行条',
    ),
    subagentRoles: U(
      'dsh 的子代理无逐角色模型定义面：`subagent` 工具只有 description/prompt 入参，角色（若有）由宿主的 spawn provider 决定且模型写在子会话的 descriptor 里，本端在父会话侧改不动',
      '设置页不渲染子代理角色区（无逐角色编辑器）',
    ),
    builtinAgentSwitches: U(
      'dsh 无编译期内置代理名：spawn provider 是宿主插件，不向本端暴露可切换的具名代理',
      '设置页不渲染内置代理开关区',
    ),
    builtinAgentTakeovers: U(
      'dsh 协议无 agent 定义面，无内置代理名可顶替',
      '设置页不渲染同名接管区',
    ),
    nativeSlashCommand: N(
      'src/main/engine/dsh/DshAdapter.command.test.ts',
      '★ dsh.command：引擎注册表命令经 commands/execute 下发（不是当文本发）',
      'dsh 无「引擎自解析斜杠文本」通道（0.1.2 起宿主 prompt 通道不再拦截斜杠），但**有**命令注册表面：`commands/list(agentId)` 列命令、`commands/execute(agentId, line, submittedAttachments)` 执行（packages/interaction/commands/lib/typert.remote-client.d.ts）。本端由适配器 `command()` 派发，命令来源 = commands.update 推送的注册表项。',
    ),
    // 命令目录（本面）：判据 = **探针**——`DshAdapter.refreshCommands()` 真的调 `commands/list`
    // 并把结果归一为 commands.update（锚点 = 打桩 wire 面的真实链路回归）；不是按引擎名分支。
    // 锚点落本单元自持的探针文件（自包含，不依赖场景回归文件），场景回归见 evidence。
    commandCatalog: N(
      'src/main/engine/engineCapabilityAudit.test.ts',
      '★ dsh 命令目录探针：commands/list 拉取归一为 commands.update（改坏即红）',
      '探针原始帧（U1 已接线）：会话就绪 / commands/change / eventsReset / 首订快照四处触发 `refreshCommands()` → Typert `commands/list(agentId)`；失败保留旧目录、畸形载荷不推空、epoch 作废迟到帧（场景回归见 `src/main/engine/dsh/DshAdapter.command.test.ts`）。',
    ),
    nativeSkillPrompt: U(
      'dsh 有技能注册表与 skill 工具（0.3.0-rc.3 起 CUA 还可提供内置 computer-use skill），但会话输入协议没有 skill 输入项或 promptSkill 通道',
      '技能路由退回文本展开路径',
    ),
    nativeInject: U(
      'dsh 无协议级历史注入面，交接只能走文本种子重放',
      '交接回落 historySeed 文本重放',
    ),
    nativeDocumentAttach: U(
      'dsh 未声明 nativeDocumentExtensions，文档只能本地提取后注入',
      '全部文档扩展名走「本地文本提取 + 注入」，设置页覆盖开关对它不可达',
    ),
    modelDocDetection: U(
      'dsh 无模型文档能力元数据面，无法自动识别',
      '按「信任原生发送」的保守口径处理，不阻断发送',
    ),
    inFlightUsage: N('test/conformance/capability.anchors.test.ts', 'dsh.inFlightUsage：多条 usage chunk 累计（三桶折叠）'),
    contextWindowPush: N('test/conformance/capability.anchors.test.ts', 'dsh.contextWindowPush：setContextWindow 可下发（方法存在）'),
    askUserForm: N('test/conformance/capability.anchors.test.ts', 'dsh.askUserForm：approvalRequested 归一为 permission.request'),
    askUserFreeText: N('test/conformance/capability.anchors.test.ts', 'dsh.askUserFreeText：note 原文以 custom 回喂引擎'),
    planStream: N(
      'test/conformance/capability.anchors.test.ts',
      'dsh.planStream：todo/write 归一为 plan.update（待办行条）',
      'todo/write 全量快照（tool-todo 插件，standard/ptc/cordis 挂载）→ plan.update；dsh 无 ExitPlanMode 式计划全文（「只有 plan.update」的 native 实例）',
    ),
    backgroundLedger: N(
      'test/conformance/capability.anchors.test.ts',
      'dsh.backgroundLedger：tool-workflow/run-start 广播 started（账本随 run 生命周期）',
      'dsh 的后台任务形态 = workflow run（run-start→run-end 全程入账）+ 可续跑/一次性后台子代理（subagent/catalog 或派发回执登记 started，subagent-settled / 作业完成公告结算）；前台子代理调用不入账',
    ),
    turnEnvelope: N('test/conformance/capability.anchors.test.ts', 'dsh.turnEnvelope：无宿主 prompt 的 turnStart 自起回合并完整收尾'),
    usageMetering: N('test/conformance/capability.anchors.test.ts', 'dsh.usageMetering：usage 事件归一为 usage.update'),
    goalState: N('test/conformance/capability.anchors.test.ts', 'dsh.goalState：goal 快照回放重建相位并归一为 goal.update'),
    swarmState: U(
      'dsh 无 swarm 模式位，不存在 swarm.update 事件源',
      '不渲染 swarm 回声控件',
    ),
    towerState: U(
      'dsh 无塔模式位，不存在 tower.update 事件源',
      '不渲染塔回声控件（与 tower 面同为 unsupported）',
    ),
    subagentCards: N('test/conformance/capability.anchors.test.ts', 'dsh.subagentCards：subagent 工具调用开子代理卡（toolKind=task）'),
    // dsh 的字段级映射：父流四项（任务书 / 结果落点 / 后台标 / 跟踪标）+ **结算后读
    // 子会话**补三项（过程 / 用量 / 模型，见 `SUBAGENT_CARD_FIELDS.dsh` 的逐格理由）。
    // 余下 `agentType` 如实 unsupported —— 不是「父流没有」而是**全链无此概念**。
    subagentCardFields: N('test/conformance/capability.subagentCard.test.ts', 'dsh.subagentCardFields：卡字段映射逐格钉死（父流四项 + 子会话补明细）'),
    thinkingTier: N(
      'test/conformance/capability.anchors.test.ts',
      'dsh.thinkingTier：modelSelection/model/selection + 目录值域归一为 thinking.update',
      '当前档来自 follow 快照 modelSelection 与实时 model/selection 的 reasoningEffort；值域来自 models/catalog 的 reasoning.efforts，二者在适配器归一为 thinking.update（不是把 thinking.delta 误当档位事件）',
    ),
    steerAck: N('test/conformance/capability.anchors.test.ts', 'dsh.steerAck：user/message 的 rpcId 回显发 steer.confirmed'),
    contextLostSignal: U(
      'dsh 无上下文丢失专用事件；会话冲突走 session/conflict 重建通道',
      '上下文丢失提示由通用 error 卡承载',
    ),
  },
  // ---------------------------------------------------------------- pi（1.6.0）
  // 官方协议事实（`/home/user/ai-agent/engines/pi` @ 58c0b02，docs/rpc*.md +
  // src/modes/rpc/rpc-types.ts）：无权限面、无 plan/todo、无子代理、无后台任务、
  // 无 goal/swarm/tower、无上下文丢失事件、无原生文档 part、无协议级历史注入。
  // 有：steer/follow_up、fork/clone、compact、get_commands（模板+技能+扩展命令）、
  // `/skill:<name>` 展开、图片附件、usage、扩展 UI 对话框、会话级 set_model /
  // set_thinking_level（默认不写全局）。
  pi: {
    readOnlyAttestation: N('src/main/engine/readOnlyCanary.test.ts', "Pi：读白名单 + 无 MCP/扩展；版本不可证回落全关工具；断言 toolMode 透出"),
    goal: U(
      'Pi 核心无 goal 概念：RPC 命令表（rpc-types.ts 的 RpcCommand）没有 goal 面，扩展也无法把 goal 变成引擎级元数据',
      '双端隐藏 goal 入口；提交退回普通 prompt 回合',
    ),
    goalLiveEdit: U(
      '无 goal 面即无中途替换语义（supportsLiveGoalEdit 缺省），不存在可替换的引擎级目标槽',
      'busy 时隐藏 goal 编辑入口；goal 提交退回 FIFO 队列',
    ),
    steer: N('test/conformance/capability.anchors.test.ts', 'pi.steer：在途回合 steer 命令按 disposition 判定受理'),
    steerCancel: U(
      'Pi 只有整队清空 clear_queue（返回全部 steering/followUp 文本），协议没有按消息 id 撤回单条已受理输入的端点',
      '引导中行只显示引导中态；撤回只能整队清空（由用户显式触发），不伪造单条撤回',
    ),
    fork: N(
      'test/conformance/capability.anchors.test.ts',
      'pi.fork：clone + switch_session 两步原生分叉（源进程不被切走）',
      '`clone` 会把**当前进程**切到新会话（rpc-mode.ts 的 rebindSession），故实现为 clone → get_state 取新路径 → switch_session 切回源；源会话进程不受影响。分支适配器以 `--session <新路径>` 续接。',
    ),
    compact: N('test/conformance/capability.anchors.test.ts', 'pi.compact：compact 命令 + background/compact 回合收尾'),
    swarm: U(
      'Pi 核心无 swarm 模式位：并发/集群由调用方进程模型决定，协议上没有可切换的引擎级开关',
      '桌面不渲染 ⚡ Swarm 控件',
    ),
    tower: U(
      'Pi 核心无塔/多 Agent 编排层：没有 mission/worktree/成员台账概念，也无对应 RPC',
      '不渲染塔开关与塔行条',
    ),
    subagentRoles: U(
      'Pi 核心无子代理工具、无 agent 定义面：模型无法派生子会话，故没有逐角色模型可下发',
      '设置页不渲染子代理角色区',
    ),
    builtinAgentSwitches: U(
      'Pi 没有编译期内置代理名（工具面是 read/bash/edit/write 等扁平工具），无内置代理开关可下发',
      '设置页不渲染内置代理开关区',
    ),
    builtinAgentTakeovers: U(
      'Pi 协议无 agent 定义面，无内置代理名可被本应用角色顶替',
      '设置页不渲染同名接管区',
    ),
    nativeSlashCommand: N(
      'test/conformance/capability.anchors.test.ts',
      'pi.nativeSlashCommand：/name 命令经 prompt 由引擎展开（不是当普通文本）',
      'prompt 在发送前展开 prompt 模板与 `/skill:` 技能命令（docs/rpc-commands.md#prompt 的 Input expansion）；扩展命令由引擎直接执行。未知 `/foo` 原样作为正文。**应用扫描项**（不在 Pi 自己目录里的命令）由路由层交给 `command()`（按 path 读模板代入 $ARGUMENTS），引擎自己的命令才透传 —— 见 `routeSlashPrompt` 的 native 分支。',
    ),
    commandCatalog: N(
      'test/conformance/capability.anchors.test.ts',
      'pi.commandCatalog：get_commands 拉取归一为 commands.update',
      '`get_commands` 返回 extension/prompt/skill 三类命令（name + description + sourceInfo），本端归一为 `SlashCommandInfo[]` 并经 `commands.update` 下发；首拉 settle 后 resolve `commandsReady`（契约 203）。',
    ),
    nativeSkillPrompt: N(
      'test/conformance/capability.anchors.test.ts',
      'pi.promptSkill：/skill:<name> 由引擎展开；目录缺席时读技能文件兜底',
      '技能经 `get_commands` 出现在目录里时以 `/skill:<name>` 发送（引擎展开）；不在目录里时如实降级为「读技能文件」文本（不静默发一条无效斜杠）。**应用扫描技能**（`.agents/skills` 等 Pi 自己未加载的项）由路由层先判应用扫描项并走本方法，不依赖引擎侧加载。',
    ),
    nativeInject: U(
      'Pi 无协议级历史注入端点（switch_session 只能打开已有会话文件，new_session 不带消息），交接只能走文本种子重放',
      '换引擎交接回落 historySeed 文本重放',
    ),
    nativeDocumentAttach: U(
      'Pi 的 prompt 只接受文本与图片块（RpcCommand.prompt 的 images: ImageContent[]），没有文档 part，故不声明原生文档扩展名',
      '全部文档扩展名走「本地文本提取 + 注入」，设置页覆盖开关对它不可达',
    ),
    modelDocDetection: U(
      'Pi 的 Model 元数据只有 input: ("text"|"image")[]，没有文档能力位，无法自动识别文档输入',
      '按「信任原生发送」的保守口径处理；文档实际走本地提取',
    ),
    inFlightUsage: N(
      'test/conformance/capability.anchors.test.ts',
      'pi.inFlightUsage：message_update 的累计 usage 差分进在途槽（message_end 清槽）',
      '`message_update.usage` 是当前 assistant 响应的累计 provider usage；本端按响应内差分进 inFlight，`message_end` 以权威 usage 入账并 clearInFlight —— 快照与结算行同源（turnUsage 累加器）。',
    ),
    contextWindowPush: N('test/conformance/capability.anchors.test.ts', 'pi.contextWindowPush：setContextWindow 可下发（方法存在）'),
    askUserForm: N(
      'test/conformance/capability.anchors.test.ts',
      'pi.askUserForm：extension_ui_request 的 select/confirm/input/editor 归一为 permission.request',
      '扩展 UI 是 1.4.0 的**原生协议通道**（rpc-extension-ui.md）：dialog 方法阻塞等 `extension_ui_response`，本端映射为提问卡；`notify` 映射为系统公告。核心本身不弹审批（无权限面），故这是「扩展提问」面而非「核心审批」面。',
    ),
    askUserFreeText: N(
      'test/conformance/capability.anchors.test.ts',
      'pi.askUserFreeText：note 原样作为 extension_ui_response.value 回喂',
      'select/input/editor 的应答是自由字符串（`{value}`），故 note 可原样回喂；confirm 的应答是布尔（`{confirmed}`），note 非空时按肯定词判定并在判不出时如实回 false（不假装消费了自由文本）。',
    ),
    planStream: U(
      'Pi 核心无计划模式/计划通道（RPC 命令表无 plan 面），计划只能以普通正文流产出',
      '计划以普通正文卡呈现（planStreamsAsText 兜底口径）',
    ),
    backgroundLedger: U(
      'Pi 核心无后台任务：run 结束后没有跨回合存活的工作，也不存在 background.status 事件源',
      '后台计数恒 0（UI 不显示后台态），回合边界即结束',
    ),
    turnEnvelope: N('test/conformance/capability.anchors.test.ts', 'pi.turnEnvelope：空闲 agent_start 自起回合并由 agent_settled 以 background/task 收尾'),
    usageMetering: N(
      'test/conformance/capability.anchors.test.ts',
      'pi.usageMetering：每条 assistant usage 三桶增量入账并推 usage.update',
      '`Usage` 三桶互斥（calculateCost 以 input+cacheRead+cacheWrite 为计费输入）；每条 assistant 消息的 usage 是该次调用的量（非会话累计），逐条 add 即回合总量。',
    ),
    goalState: U(
      'Pi 无 goal 状态机，不存在 goal.update 事件源（与 goal 面同为 unsupported）',
      'GoalBar 不出现',
    ),
    swarmState: U(
      'Pi 无 swarm 模式位，不存在 swarm.update 事件源',
      '不渲染 swarm 回声控件',
    ),
    towerState: U(
      'Pi 无塔模式位，不存在 tower.update 事件源',
      '不渲染塔回声控件',
    ),
    subagentCards: U(
      'Pi 核心无子代理工具与派发帧（工具面只有 read/bash/edit/write/grep/find/ls 等），不会产出子代理卡',
      '不渲染子代理任务卡；模型没有派生能力时 UI 不提供入口',
    ),
    subagentCardFields: U(
      'Pi 无子代理概念（无任务书/过程流/结果/用量/模型元数据面），9 个卡字段全部无来源',
      '不渲染子代理卡，故字段级 UI（statsMissing/modelBadge/bgTracking）均不可达',
    ),
    thinkingTier: N(
      'test/conformance/capability.anchors.test.ts',
      'pi.thinkingTier：get_available_thinking_levels + thinking_level_changed 归一为 thinking.update',
      '`get_available_thinking_levels` 返回当前模型支持的档（非 reasoning 模型只有 off；xhigh/max 需 thinkingLevelMap 显式映射）；`thinking_level_changed` 是权威回声。`set_thinking_level` 默认 session-only，不写用户全局设置（1.4.0 起如此，1.6.0 未变）。',
    ),
    steerAck: E(
      'SessionManager.steerInner：pi 不打 steerConfirmable（steer 不回声 per-message id，1.6.0 同；官方在 message_start **之前**就移出队列并发 queue_update，文本匹配必然晚一拍）→ 受理后挂起，在工具终态与下段新输出之间（无输出则 turn_end 后）回显',
      { file: 'test/conformance/capability.anchors.test.ts', title: 'pi 负锚点：不产 steer.confirmed（无 per-message id，且官方队列顺序使文本匹配不可用）' },
      { file: 'test/piSteerEcho.test.ts', title: 'pi 降级路径：工具终态后、下段输出前回显，不伪造确认也不重复派发' },
    ),
    contextLostSignal: U(
      'Pi 无上下文丢失专用事件；会话文件损坏/恢复失败走进程退出与 resume 降级通道',
      '上下文丢失提示由通用 error 卡承载',
    ),
  },

  // ---------------------------------------------------------------- antigravity（ACP；/usage 只读管理查询除外）
  antigravity: {
    readOnlyAttestation: N('src/main/engine/readOnlyCanary.test.ts', "Antigravity：禁免审 + --sandbox + ACP mode:plan 底层围栏；权限请求秒拒；mode 缺失 fail-closed"),
    goal: U(
      'agy ACP 没有 Goal 创建、控制与状态生命周期方法；按用户决策不再经 headless /goal 补齐（docs/features/04-features/04-340-antigravity-acp-boundary.md）',
      '双端隐藏 Goal 入口，等待官方 ACP 提供完整 Goal 能力后再接',
    ),
    goalLiveEdit: U(
      'agy ACP 无 Goal 面，因此也没有 busy 时替换目标的语义',
      '双端无 Goal 编辑入口（与 goal 面同为 unsupported）',
    ),
    steer: U(
      'ACP session/prompt 没有原生回合内逐条注入与确认帧语义；并发第二个 prompt 会混流，不能冒充 steer',
      '双端忙碌时直接队首插队并提示「已在队首，本轮结束后自动发送」',
    ),
    steerCancel: U(
      'agy ACP 无 steer 注入面；session/cancel 只能整回合中止，不能按 messageId 撤回',
      '引导中行不显示撤回图标；只能整回合停止',
    ),
    fork: N(
      'test/conformance/capability.anchors.test.ts',
      'antigravity.fork：ACP session/fork 返回分支 sessionId 并关闭父进程句柄；未广告时返回 null 回落种子',
    ),
    compact: U(
      'agy ACP 没有 compact 方法与压缩结果/水位回流契约；按用户决策不再经 headless /compact 补齐（docs/features/04-features/04-340-antigravity-acp-boundary.md）',
      '双端隐藏压缩入口，等待官方 ACP 提供完整压缩能力后再接',
    ),
    swarm: U(
      'agy ACP 没有会话级 swarm 模式位（initialize/session/new 无该配置项）；原生 /swarm 的 action=add 只投影 swarm-worker 子代理卡，没有 Roster/Posts 事件流',
      '桌面不渲染 ⚡ Swarm 控件与虚构 board；成员复用子代理卡',
    ),
    tower: U(
      'agy ACP 没有控制塔/mission/worktree 成员台账方法，无法投影塔状态',
      '不渲染塔开关与塔行条',
    ),
    subagentRoles: U(
      'agy ACP 的 session/new 没有逐角色模型定义面（只有 mcpServers/additionalDirectories），本端不写用户 agent 文件',
      '设置页不渲染逐角色模型编辑器',
    ),
    builtinAgentSwitches: U(
      'agy ACP 没有引擎内置代理的进程级开关注入面，本端不改 CLI 内置代理策略',
      '设置页不渲染内置代理开关区',
    ),
    builtinAgentTakeovers: U(
      'agy ACP 没有把本应用角色顶到引擎原生 agent 名上注册的通道，自定义 agent 只能经 CLI 自有文件管理',
      '设置页不渲染同名接管区',
    ),
    nativeSlashCommand: U(
      'agy 没有独立 command() 端点；斜杠原文只经 ACP session/prompt 透传，不在适配器内另接 headless 命令通道',
      '斜杠路由按引擎自解析处理，不调 command()',
    ),
    commandCatalog: E(
      'AntigravityAdapter.onSessionUpdate：available_commands_update → commands.update（ACP 无目录拉取端点）',
      { file: 'test/conformance/capability.anchors.test.ts', title: 'antigravity 负锚点：不实现 refreshCommands（目录随 available_commands_update 推送）' },
      { file: 'test/conformance/capability.anchors.test.ts', title: 'antigravity 命令目录路径：available_commands_update → commands.update' },
    ),
    nativeSkillPrompt: U(
      'agy ACP 的 prompt 只有 text/image/resource_link 内容块，没有独立 skill 输入项；技能走斜杠原文或文件展开',
      '技能路由退回读技能文件全文 + base dir 提示的文本展开路径',
    ),
    nativeInject: U(
      'agy ACP 的 session/load 只能打开已有会话，不能向其中写入合成历史；跨引擎交接不能伪装成原生注入',
      '换引擎交接回落 historySeed 文本重放',
    ),
    nativeDocumentAttach: N(
      'test/conformance/capability.anchors.test.ts',
      'antigravity.nativeDocumentAttach：agy >= 1.5.27 声明 .pdf 原生文档直发；旧版 CLI 未广告 audio 时返回空集',
    ),
    modelDocDetection: U(
      'agy ACP 的模型条目只有 modelId/name，没有文档模态元数据，无法自动识别',
      '按信任原生发送的保守口径处理（.pdf 在 agy >= 1.5.27 原生直发，设置页可按模型覆盖）；其余文档走本地提取',
    ),
    inFlightUsage: N(
      'test/conformance/capability.anchors.test.ts',
      'antigravity.inFlightUsage：usage_update._meta.antigravity.turnUsage 写入在途快照并与终账同口径',
    ),
    contextWindowPush: N('test/conformance/capability.anchors.test.ts', 'antigravity.contextWindowPush：setContextWindow 下发后 usage.update 带 size'),
    askUserForm: N('test/conformance/capability.anchors.test.ts', 'antigravity.askUserForm：ACP elicitation 逐问出 permission.request 卡'),
    askUserFreeText: N('test/conformance/capability.anchors.test.ts', 'antigravity.askUserFreeText：note 原文按表单字段回喂 elicitation content'),
    planStream: N('test/conformance/capability.anchors.test.ts', 'antigravity.planStream：ACP plan 与 ExitPlanMode 归一为 plan.update/plan.document'),
    backgroundLedger: N(
      'src/main/engine/antigravity/AntigravityAdapter.continuation.test.ts',
      'user_message_chunk 触发自起接续并清理后台账',
      'invoke_subagent 回执中的 conversationId 登记 alive，send_message 后 settle 并进入 pending；父 ACP 在子代理工作期间不被 idle-sweep 回收。',
    ),
    turnEnvelope: N('test/conformance/capability.anchors.test.ts', 'antigravity.turnEnvelope：prompt 结束后 agy 被后台任务唤醒的自起内容帧接管为合成回合，静默收尾 background/task'),
    usageMetering: N('test/conformance/capability.anchors.test.ts', 'antigravity.usageMetering：PromptResponse.usage 归一为 turn.ended 用量'),
    goalState: U(
      'agy ACP 没有 Goal 状态事件源；适配器不再经 headless 合成 goal.update（docs/features/04-features/04-340-antigravity-acp-boundary.md）',
      'GoalBar / GoalStatusPill 不出现（与 goal 面同为 unsupported）',
    ),
    swarmState: U(
      'agy ACP 没有 swarm 模式位，不存在 swarm.update 事件源',
      '不渲染 swarm 回声控件',
    ),
    towerState: U(
      'agy ACP 没有塔模式位，不存在 tower.update 事件源',
      '不渲染塔回声控件（与 tower 面同为 unsupported）',
    ),
    subagentCards: N('test/conformance/capability.anchors.test.ts', 'antigravity.subagentCards：invoke_subagent 开子代理任务卡'),
    subagentCardFields: N('test/conformance/capability.subagentCard.test.ts', 'antigravity.subagentCardFields：卡字段映射逐格钉死（任务书/结果/角色）'),
    thinkingTier: N('test/conformance/capability.anchors.test.ts', 'antigravity.thinkingTier：configOptions.thought_level 归一为 thinking.update'),
    steerAck: U(
      'ACP 没有 steer.confirmed 消费确认帧；也不存在可支持的回合内 steer 注入面',
      '不伪造确认；忙碌时按 steer=unsupported 走队首降级',
    ),
    contextLostSignal: U(
      'agy ACP 没有上下文丢失专用事件；会话丢失走 session/load 失败与 resumeDowngraded 通道',
      '上下文丢失提示由通用 error 卡承载',
    ),
  },

} satisfies Record<CapabilityEngineId, Record<CapabilityFaceId, CapabilityDeclaration>>;

// ---------------------------------------------------------------- 字段级并列表

/**
 * 子代理卡字段 id（`subagentCardFields` 面的**字段级细化**）。
 *
 * 为什么不拆成 7 个能力面：这 7 个字段**同生共死** —— 同一 `buildToolContent` 产出、
 * 同一张卡承载、同一批消费点（桌面 `MessageItem.tsx` / 移动端 `TurnParts.tsx`）。
 * 拆成 7 面会产生「只支持 `agentType` 不支持 `model`」这类无操作意义的组合，
 * 且面数会从 27 膨胀到 33，与本文件「面 = 事件族/接缝」的粒度约定相悖。
 *
 * `background` 与 `bgTracking` 是**两个独立 IR 字段**（`types.ts` 的
 * `ToolCallContent.background` 与 `.bgTracking`），取值互斥但语义不同：
 * 前者 = 「跨回合后台运行且本应用能收到终态」；后者 = 「本应用能否收到终态」。
 * 故各占一格（agy 正是「不产前者、产后者 detached」的实例）。
 */
export type SubagentCardFieldId =
  | 'taskPrompt'
  | 'transcript'
  | 'resultText'
  | 'stats'
  | 'background'
  | 'bgTracking'
  | 'agentType'
  | 'model'
  | 'name';

/** 全部字段 id（顺序稳定，供遍历/报告）。 */
export const SUBAGENT_CARD_FIELD_IDS: readonly SubagentCardFieldId[] = [
  'taskPrompt',
  'transcript',
  'resultText',
  'stats',
  'background',
  'bgTracking',
  'agentType',
  'model',
  'name',
];

// （字段 id → 归一化形状的说明写在 `CAPABILITY_FACE_META.subagentCardFields.normalized`
//  与下方各格的理由里，不另立 `LABELS` 常量 —— 本仓纪律：无消费方的常量删除而非保留。）

/**
 * 逐引擎 × 逐字段三态声明（**编译期穷举**：`satisfies Record<EngineId, …>`）。
 *
 * 语义与面级三态一致（复用 `CapabilityDeclaration`，**刻意不加第四态** —— 那会牵连
 * `checkCapabilityConsistency` / `collectCapabilitySourceDrift` / `collectSilentStub` /
 * `engineCapabilityEmitParity` 四处 `state ===` 判断）：
 *
 *   · `native`      —— 该引擎**如实映射**该字段（含「协议确实不提供该数据」时如实不产，
 *                      但此时应标 `unsupported` —— 见下）。必要条件是可执行锚点。
 *   · `unsupported` —— 引擎协议**不提供该数据**，客户端如实不产。必须给机制级理由
 *                      （占位语被 `weakCapabilityReason` 拦）+ 双端 UI 收敛方式。
 *
 * ⚠ **本表的语义与面级表有一处关键差别**：这里的 `unsupported` **不是缺陷** ——
 * 字段的「不产」多数是**合法态**（有缺省语义或 UI 降级，如 `statsMissing` 文案、
 * `bgTracking` 缺省即 live），故它是「协议事实」而非「能力缺失」。这正是本表存在的
 * 意义：把「哪些字段本来就该没有」写死，防下个接入者把「协议写错」伪装成「引擎不支持」。
 *
 * ⚠ 本表**不进** `FACE_ADAPTER_MEMBER`（字段不是 adapter 方法），故快照投影与
 * 命令型面的存在性检查都不涉及它；它的门禁在 `test/engineCapabilities.test.ts`
 * 的字段级检查（理由质量 / ui 非空 / native 锚点存在性）与 conformance 包。
 */
export const SUBAGENT_CARD_FIELDS = {
  // ---------------------------------------------------------------- kimi（KAP）
  kimi: {
    taskPrompt: N('test/conformance/capability.subagentCard.test.ts', 'kimi.subagentCardFields：卡字段映射逐格钉死'),
    transcript: N('test/conformance/capability.subagentCard.test.ts', 'kimi.subagentCardFields：卡字段映射逐格钉死'),
    resultText: N('test/conformance/capability.subagentCard.test.ts', 'kimi.subagentCardFields：卡字段映射逐格钉死'),
    stats: N('test/conformance/capability.subagentCard.test.ts', 'kimi.subagentCardFields：卡字段映射逐格钉死'),
    background: N('test/conformance/capability.subagentCard.test.ts', 'kimi.subagentCardFields：卡字段映射逐格钉死'),
    bgTracking: U(
      'KAP 有逐子代理终态事件（subagent.completed/failed），缺省即 live —— 无需显式标注，detached 仅无终态通道的引擎需要',
      '执行态微标按 background 渲染「后台」；不出现「不再跟踪」标',
    ),
    agentType: N('test/conformance/capability.subagentCard.test.ts', 'kimi.subagentCardFields：卡字段映射逐格钉死'),
    model: N('test/conformance/capability.subagentCard.test.ts', 'kimi.subagentCardFields：卡字段映射逐格钉死'),
    name: U(
      'KAP 的 subagent 只有 task_id / agent_id 寻址键，协议没有逐子代理展示名字段；ACP 的 agent_name 是角色类别，不是实例名',
      '卡面不渲染名字徽标（角色徽标仍按 agentType 显示）',
    ),
  },

  // ---------------------------------------------------------------- codex（app-server）
  codex: {
    taskPrompt: N('test/conformance/capability.subagentCard.test.ts', 'codex.subagentCardFields：卡字段映射逐格钉死（含 modelSource 诚实性与 v2 thread/list 取证）'),
    transcript: N('test/conformance/capability.subagentCard.test.ts', 'codex.subagentCardFields：卡字段映射逐格钉死（含 modelSource 诚实性与 v2 thread/list 取证）'),
    resultText: N('test/conformance/capability.subagentCard.test.ts', 'codex.subagentCardFields：卡字段映射逐格钉死（含 modelSource 诚实性与 v2 thread/list 取证）'),
    stats: N('test/conformance/capability.subagentCard.test.ts', 'codex.subagentCardFields：卡字段映射逐格钉死（含 modelSource 诚实性与 v2 thread/list 取证）'),
    background: N('test/conformance/capability.subagentCard.test.ts', 'codex.subagentCardFields：卡字段映射逐格钉死（含 modelSource 诚实性与 v2 thread/list 取证）'),
    bgTracking: U(
      'codex 有子线程 turn/completed 逐任务终态事件，缺省即 live —— 无需显式标注，detached 仅无终态通道的引擎需要',
      '执行态微标按 background 渲染「后台」；不出现「不再跟踪」标',
    ),
    agentType: N('test/conformance/capability.subagentCard.test.ts', 'codex.subagentCardFields：卡字段映射逐格钉死（含 modelSource 诚实性与 v2 thread/list 取证）'),
    model: N('test/conformance/capability.subagentCard.test.ts', 'codex.subagentCardFields：卡字段映射逐格钉死（含 modelSource 诚实性与 v2 thread/list 取证）'),
    name: U(
      'codex spawn_agent 的 thread id 是寻址键；agentNickname 只出现在 thread/started 通知里，不是派发卡入参，本端不把通知昵称当卡面身份',
      '卡面不渲染名字徽标（角色徽标仍按 agentRole 显示）',
    ),
  },

  // ---------------------------------------------------------------- opencode
  opencode: {
    taskPrompt: N('test/conformance/capability.subagentCard.test.ts', 'opencode.subagentCardFields：卡字段映射逐格钉死（model 与 stats 均为 native）'),
    transcript: N('test/conformance/capability.subagentCard.test.ts', 'opencode.subagentCardFields：卡字段映射逐格钉死（model 与 stats 均为 native）'),
    resultText: N('test/conformance/capability.subagentCard.test.ts', 'opencode.subagentCardFields：卡字段映射逐格钉死（model 与 stats 均为 native）'),
    stats: N('test/conformance/capability.subagentCard.test.ts', 'opencode.subagentCardFields：卡字段映射逐格钉死（model 与 stats 均为 native）'),
    background: N('test/conformance/capability.subagentCard.test.ts', 'opencode.subagentCardFields：卡字段映射逐格钉死（model 与 stats 均为 native）'),
    bgTracking: U(
      'opencode 有子会话 execution.* 逐任务终态信号（releaseChild 收敛点），缺省即 live —— detached 仅无终态通道的引擎需要',
      '执行态微标按 background 渲染「后台」；不出现「不再跟踪」标',
    ),
    agentType: N('test/conformance/capability.subagentCard.test.ts', 'opencode.subagentCardFields：卡字段映射逐格钉死（model 与 stats 均为 native）'),
    // **v1→v2 升级**：v2 的子代理跑在**真子会话**里并有自己的模型选择
    // （`session.model.selected` / `session.created` 的 `model`）—— 协议**权威**可映射到卡面，
    // 故由 unsupported 升为 native（modelSource='engine'）。
    model: N('test/conformance/capability.subagentCard.test.ts', 'opencode.subagentCardFields：卡字段映射逐格钉死（model 与 stats 均为 native）'),
    name: U(
      'opencode 的子代理以子会话 id 寻址，协议没有逐子代理展示名字段（session.created 不带实例名）',
      '卡面不渲染名字徽标',
    ),
  },

  // ---------------------------------------------------------------- omp（RPC 壳）
  //
  // 过程流：RPC 三档子代理帧（`subagent_lifecycle` / `subagent_progress` /
  // `subagent_event`）在 `set_subagent_subscription("events")` 之后（**默认 off，必须
  // 显式开**）给出完整过程流，故 transcript 为 **native**（`SubagentStream` 共享件接线）；
  // `stats` 同样为 native（`progress.tokens|durationMs|toolCount`，注意 tokens
  // **不含 cacheRead**，故卡面统计与回合入账（走子代理转写全桶）是**两条通道**，不可互替）。
  'omp': {
    taskPrompt: N('test/conformance/capability.subagentCard.test.ts', 'omp.subagentCardFields：卡字段映射逐格钉死'),
    transcript: N('test/conformance/capability.subagentCard.test.ts', 'omp.subagentCardFields：卡字段映射逐格钉死'),
    resultText: N('test/conformance/capability.subagentCard.test.ts', 'omp.subagentCardFields：卡字段映射逐格钉死'),
    stats: N('test/conformance/capability.subagentCard.test.ts', 'omp.subagentCardFields：卡字段映射逐格钉死'),
    background: N('test/conformance/capability.subagentCard.test.ts', 'omp.subagentCardFields：卡字段映射逐格钉死'),
    bgTracking: U(
      'omp 有逐子代理终态事件（subagent_lifecycle terminal + agent_end{isTerminal} + session_settled），缺省即 live —— detached 仅无终态通道的引擎需要',
      '执行态微标按 background 渲染「后台」；不出现「不再跟踪」标',
    ),
    agentType: N('test/conformance/capability.subagentCard.test.ts', 'omp.subagentCardFields：卡字段映射逐格钉死'),
    model: N('test/conformance/capability.subagentCard.test.ts', 'omp.subagentCardFields：卡字段映射逐格钉死'),
    name: U(
      'omp task 的 agent 名来自模型自选/工具入参，不是引擎权威字段；本端不把模型自选名当实例身份（同一名可重复）',
      '卡面不渲染名字徽标',
    ),
  },

  // ---------------------------------------------------------------- claude
  claude: {
    taskPrompt: N('test/conformance/capability.subagentCard.test.ts', 'claude.subagentCardFields：卡字段映射逐格钉死（含三键 stats）'),
    transcript: N('test/conformance/capability.subagentCard.test.ts', 'claude.subagentCardFields：卡字段映射逐格钉死（含三键 stats）'),
    resultText: N('test/conformance/capability.subagentCard.test.ts', 'claude.subagentCardFields：卡字段映射逐格钉死（含三键 stats）'),
    stats: N('test/conformance/capability.subagentCard.test.ts', 'claude.subagentCardFields：卡字段映射逐格钉死（含三键 stats）'),
    background: N('test/conformance/capability.subagentCard.test.ts', 'claude.subagentCardFields：卡字段映射逐格钉死（含三键 stats）'),
    bgTracking: U(
      'claude 有 task_notification + child-exit 的逐任务终态通道，缺省即 live —— detached 仅无终态通道的引擎需要',
      '执行态微标按 background 渲染「后台」；不出现「不再跟踪」标',
    ),
    agentType: N('test/conformance/capability.subagentCard.test.ts', 'claude.subagentCardFields：卡字段映射逐格钉死（含三键 stats）'),
    model: N('test/conformance/capability.subagentCard.test.ts', 'claude.subagentCardFields：卡字段映射逐格钉死（含三键 stats）'),
    name: U(
      'claude Task 的 subagent_type 是角色类别，不是实例名；ListAgents 的 pin.name/ref 属于 agent-team 工具，不随 Task 派发卡下发',
      '卡面不渲染名字徽标（角色徽标仍按 subagent_type 显示）',
    ),
  },

  // ---------------------------------------------------------------- dsh
  //
  // dsh 的子代理面是**父流可得性**决定的：跟随父会话的那一条 `session/follow` 流上，
  // 关于一个子代理只有三样东西 —— 创建事实（`subagent/catalog`）、派发回执
  // （`tool/result` 的 `started subagent <id>`）、结算通知
  // （`user/message` 的 `source.kind='subagent-settled'`）。
  // **子代理自己的过程/用量/模型只存在于子会话**（官方哲学：子代理 = 独立新对话，
  // 目录投影刻意只给 `{id,createdAt,mode,label}`，要看就 openChild）。上游不会为我们的
  // 卡片改这个哲学（用户 2026-09-30 裁定），故本适配器主动读子会话，**两条通道**：
  //   · **实时流（主）**：认领即挂 `session/follow` 的 subagent 地址（官方 openChild
  //     同款；可选 `assistantStream` 增量）—— 运行中的模型/过程/工具活动**未收卡即
  //     可见**（`SubagentStream` 共享件组装，防双显/断线补档归适配器）；
  //   · **结算兜底**：收卡后一次 `session/projections(childId)` 取权威
  //     `modelSelection.lastUsed` / `tokenUsage` / `turnOutline`（流未覆盖的卡才用
  //     turnOutline 补转录——它是**逐回合预览**口径，流式全文保真更高绝不反向覆盖）。
  // 余下只有**角色类别**一格 unsupported —— 那不是「父流没有」而是**全链无此概念**（见该格理由）。
  dsh: {
    taskPrompt: N('test/conformance/capability.subagentCard.test.ts', 'dsh.subagentCardFields：卡字段映射逐格钉死（父流四项 + 子会话补明细）'),
    transcript: N('test/conformance/capability.subagentCard.test.ts', 'dsh.subagentCardFields：卡字段映射逐格钉死（父流四项 + 子会话补明细）'),
    resultText: N('test/conformance/capability.subagentCard.test.ts', 'dsh.subagentCardFields：卡字段映射逐格钉死（父流四项 + 子会话补明细）'),
    stats: N('test/conformance/capability.subagentCard.test.ts', 'dsh.subagentCardFields：卡字段映射逐格钉死（父流四项 + 子会话补明细）'),
    background: N('test/conformance/capability.subagentCard.test.ts', 'dsh.subagentCardFields：卡字段映射逐格钉死（父流四项 + 子会话补明细）'),
    bgTracking: N('test/conformance/capability.subagentCard.test.ts', 'dsh.subagentCardFields：卡字段映射逐格钉死（父流四项 + 子会话补明细）'),
    agentType: U(
      'dsh **全链没有角色/类别概念**（不是「父流拿不到」）：subagent 工具无此类入参（只有 description/prompt/provider/model），父流 catalog 不带，子会话侧亦然 —— `subagent/descriptor` 及其 `subagent` 投影只承载 mode/label 与续跑组合，不含任何类别字段。不存在可映射的值，也不做任何推断代填',
      '卡面不渲染角色徽标（`subagentRoleBadge` 收到空值即不产标，无占位空间）',
    ),
    model: N('test/conformance/capability.subagentCard.test.ts', 'dsh.subagentCardFields：卡字段映射逐格钉死（父流四项 + 子会话补明细）'),
    // `subagent/catalog` v3（0.2.2-alpha.3 起）带同级唯一 `name`（`agent-1` /
    // `reviewer/checker`），是父流上唯一可得的实例身份；旧载荷（v0–v2）缺省。
    name: N('test/conformance/capability.subagentCard.test.ts', 'dsh.subagentCardFields：卡字段映射逐格钉死（父流四项 + 子会话补明细）'),
  },
  // ---------------------------------------------------------------- pi（无子代理面）
  // Pi 核心没有子代理工具（工具面是 read/bash/edit/write/grep/find/ls 等扁平工具），
  // 也不存在派发帧/子会话/逐代理用量 —— 9 个字段**全部无来源**。逐格写死是刻意的：
  // 防下个接入者把「协议写错」伪装成「引擎不支持」（本表的存在理由）。
  pi: {
    taskPrompt: U(
      'Pi 无子代理派发帧：模型没有 task/agent 工具，不存在任务书入参可捕获',
      '不渲染子代理卡，任务书区不可达',
    ),
    transcript: U(
      'Pi 无子会话概念（单进程单会话），没有子代理过程流可转录',
      '不渲染子代理卡，过程流区不可达',
    ),
    resultText: U(
      'Pi 无子代理结果帧；工具结果只属于主线程的工具卡（不是子代理结果落点）',
      '不渲染子代理卡，结果区不可达',
    ),
    stats: U(
      'Pi 无逐子代理用量通道：所有 token 都在主会话 assistant usage 里（本端按回合三桶入账）',
      '不渲染子代理卡，用量区不可达',
    ),
    background: U(
      'Pi 无跨回合后台工作（run 结束后无存活任务），不存在可标 background 的子代理',
      '不渲染子代理卡，后台徽标不可达',
    ),
    bgTracking: U(
      'Pi 没有后台子代理终态通道，也没有可跟踪的异步成员',
      '不渲染子代理卡，跟踪微标不可达',
    ),
    agentType: U(
      'Pi 无 agent/角色定义面（无 agent 类型枚举），不存在可映射的 agentType',
      '不渲染子代理卡，角色徽标不可达',
    ),
    model: U(
      'Pi 无子代理模型面：会话只有当前主模型（set_model 是会话级单槽），无逐代理模型可报',
      '不渲染子代理卡，模型徽标不可达',
    ),
    name: U(
      'Pi 无子代理面，不存在子代理实例名',
      '不渲染子代理卡，名字徽标不可达',
    ),
  },

  // ---------------------------------------------------------------- antigravity（ACP 子代理卡）
  antigravity: {
    taskPrompt: N(
      'test/conformance/capability.subagentCard.test.ts',
      'antigravity.subagentCardFields：卡字段映射逐格钉死（任务书/结果/角色）',
      'invoke_subagent 的真实派发入参经 captureTaskPrompt 归一，不用展示摘要代替任务书。',
    ),
    transcript: N(
      'test/conformance/capability.subagentCard.test.ts',
      'antigravity.subagentCardFields：子代理 brain transcript 尾随进 progress.transcript',
      'invoke_subagent 回执携带子 conversationId 后，适配器增量尾随该子代理 brain 目录的 transcript_full.jsonl（跳过 step 0 系统派发帧），经 SubagentStream 归一化出 think/tool_call/text，并挂出 sessionFile 供完整历史通道直读。',
    ),
    resultText: N(
      'test/conformance/capability.subagentCard.test.ts',
      'antigravity.subagentCardFields：卡字段映射逐格钉死（任务书/结果/角色）',
      '非回执的 tool_call_update content/rawOutput 才是子代理结果正文；Created the following subagent 回执只标 receipt，不冒充结果。',
    ),
    stats: N(
      'test/conformance/capability.subagentCard.test.ts',
      'antigravity.subagentCardFields：子代理 brain 转录 stats 聚合（tokens / 时长 / 工具数）',
      '子代理结算时由 AntigravitySubagentTranscriptTailer 从 transcript_full.jsonl 按 stepIndex 去重聚合 tokens / 生成时长 / 工具调用次数写入 subagent.stats；无本地转录时如实不虚构。',
    ),
    background: N(
      'test/conformance/capability.subagentCard.test.ts',
      'antigravity.subagentCardFields：异步 invoke_subagent 后台生命周期',
      'invoke_subagent 的 ACP completed 只代表派发回执；卡片保持 background + in_progress，子会话 SYSTEM_MESSAGE 到达后才收卡并覆盖真实结果。',
    ),
    bgTracking: N(
      'test/conformance/capability.subagentCard.test.ts',
      'antigravity.subagentCardFields：异步 invoke_subagent 后台生命周期',
      '可跟踪的 invoke_subagent 打 bgTracking=live；只有无终态通道的 swarm 或原生关联证据超时缺失时才打 detached，不再把空回执当作任务完成。',
    ),
    agentType: N(
      'test/conformance/capability.subagentCard.test.ts',
      'antigravity.subagentCardFields：卡字段映射逐格钉死（任务书/结果/角色）',
      'rawInput.subagent_type/type_name/role 是引擎自报角色类别，按优先级保真映射。',
    ),
    model: N(
      'test/conformance/capability.subagentCard.test.ts',
      'antigravity.subagentCardFields：模型继承/配置推断与子代理 brain 转录权威升格',
      '首步转录落盘前按 invoke_subagent 入参 Model 标 configured 或按父会话模型标 inherited（≈）；子代理 brain 转录 PLANNER_RESPONSE.model 落盘后升格为 engine 权威值（多模型聚合成 modelsUsed）。',
    ),
    name: U(
      'agy ACP 的 invoke_subagent 不带逐子代理实例名；type_name/role 是角色类别，不是实例名',
      '卡面不渲染名字徽标（角色徽标仍按 type_name/role 显示）',
    ),
  },

} satisfies Record<CapabilityEngineId, Record<SubagentCardFieldId, CapabilityDeclaration>>;

// ---------------------------------------------------------------- 子代理 stats 复合子键表

/** `TaskCardSettledStats` 的三个可独立演化子键（禁止合并成笼统 stats 一格）。 */
export type SubagentStatsFieldId = 'totalTokens' | 'totalDurationMs' | 'totalToolUseCount';

export const SUBAGENT_STATS_FIELD_IDS: readonly SubagentStatsFieldId[] = [
  'totalTokens',
  'totalDurationMs',
  'totalToolUseCount',
];

/** `declaration.state === 'unsupported'` 的三态归因（与 `protocol-absent` 反证门禁联动）。 */
export type UnsupportedCause = 'protocol-absent' | 'client-not-connected' | 'not-applicable';

export interface SubagentStatsMemberDeclaration {
  declaration: CapabilityDeclaration;
  /** 仅 `declaration.state === 'unsupported'` 时必填：区分协议真缺、本端暂未接、无此面。 */
  unsupportedCause?: UnsupportedCause;
  /** 对应的证据绑定 id（供 `engine-capability-evidence.mjs` 与审计追踪）。 */
  evidenceBinding: string;
}

/**
 * `SUBAGENT_CARD_FIELDS[*].stats` 的复合子键真源表：
 * 把 tokens / 时长 / 工具数拆开单独声明、单独绑定证据与未接入归因，
 * 避免父级 stats=native 掩盖某个子键「wire 已有但本端未接（deferred）」的事实。
 */
export const SUBAGENT_STATS_CAPABILITIES = {
  claude: {
    totalTokens: {
      declaration: N(
        'test/conformance/capability.subagentCard.test.ts',
        'claude：结构化报告的三键进 subagent.stats',
      ),
      evidenceBinding: 'claude.subagent.tool_use_result.totalTokens',
    },
    totalDurationMs: {
      declaration: N(
        'test/conformance/capability.subagentCard.test.ts',
        'claude：结构化报告的三键进 subagent.stats',
      ),
      evidenceBinding: 'claude.subagent.tool_use_result.totalDurationMs',
    },
    totalToolUseCount: {
      declaration: N(
        'test/conformance/capability.subagentCard.test.ts',
        'claude：结构化报告的三键进 subagent.stats',
      ),
      evidenceBinding: 'claude.subagent.tool_use_result.totalToolUseCount',
    },
  },
  omp: {
    totalTokens: {
      declaration: N(
        'test/conformance/capability.subagentCard.test.ts',
        'omp.subagentCardFields：卡字段映射逐格钉死',
      ),
      evidenceBinding: 'omp.subagent.progress.tokens',
    },
    totalDurationMs: {
      declaration: N(
        'test/conformance/capability.subagentCard.test.ts',
        'omp.subagentCardFields：卡字段映射逐格钉死',
      ),
      evidenceBinding: 'omp.subagent.progress.durationMs',
    },
    totalToolUseCount: {
      declaration: N(
        'test/conformance/capability.subagentCard.test.ts',
        'omp.subagentCardFields：卡字段映射逐格钉死',
      ),
      evidenceBinding: 'omp.subagent.progress.toolCount',
    },
  },
  antigravity: {
    totalTokens: {
      declaration: N(
        'test/conformance/capability.subagentCard.test.ts',
        'antigravity.subagentCardFields：子代理 brain 转录 stats 聚合（tokens / 时长 / 工具数）',
      ),
      evidenceBinding: 'antigravity.subagent.brain.tokens',
    },
    totalDurationMs: {
      declaration: N(
        'test/conformance/capability.subagentCard.test.ts',
        'antigravity.subagentCardFields：子代理 brain 转录 stats 聚合（tokens / 时长 / 工具数）',
      ),
      evidenceBinding: 'antigravity.subagent.brain.durationMs',
    },
    totalToolUseCount: {
      declaration: N(
        'test/conformance/capability.subagentCard.test.ts',
        'antigravity.subagentCardFields：子代理 brain 转录 stats 聚合（tokens / 时长 / 工具数）',
      ),
      evidenceBinding: 'antigravity.subagent.brain.toolCalls',
    },
  },
  kimi: {
    totalTokens: {
      declaration: N(
        'test/conformance/capability.subagentCard.test.ts',
        'kimi：子代理逐步/终态用量与去重工具数写入 subagent.stats',
      ),
      evidenceBinding: 'kimi.subagent.turn_usage',
    },
    totalDurationMs: {
      declaration: U(
        'KAP 子代理 turn.ended.turn.duration_ms 已在 wire 提供，本端暂未映射到 subagent.stats.totalDurationMs',
        'UI 由卡片耗时 durationMs 回退展示，不缺时长显示',
      ),
      unsupportedCause: 'client-not-connected',
      evidenceBinding: 'kimi.subagent.turn_duration_ms',
    },
    totalToolUseCount: {
      declaration: N(
        'test/conformance/capability.subagentCard.test.ts',
        'kimi：子代理逐步/终态用量与去重工具数写入 subagent.stats',
      ),
      evidenceBinding: 'kimi.subagent.tool_calls',
    },
  },
  codex: {
    totalTokens: {
      declaration: N(
        'test/conformance/capability.subagentCard.test.ts',
        'codex：子线程累计 tokenUsage 在 turn/completed 写入 subagent.stats.totalTokens（不造工具数）',
      ),
      evidenceBinding: 'codex.subagent.thread_token_usage',
    },
    totalDurationMs: {
      declaration: U(
        'codex 子线程 turn/completed.turn.durationMs 已在 wire 提供，本端暂未映射进 subagent.stats.totalDurationMs',
        'UI 由卡片耗时 durationMs 回退展示',
      ),
      unsupportedCause: 'client-not-connected',
      evidenceBinding: 'codex.subagent.turn_duration_ms',
    },
    totalToolUseCount: {
      declaration: U(
        'codex 无服务端汇总 totalToolUseCount 字段，但子线程流式 commandExecution 等工具事件可见，本端暂未累计子线程工具调用数',
        'UI 如实不展示工具次数',
      ),
      unsupportedCause: 'client-not-connected',
      evidenceBinding: 'codex.subagent.child_tool_items',
    },
  },
  opencode: {
    totalTokens: {
      declaration: N(
        'test/conformance/capability.subagentCard.test.ts',
        'opencode：子代理自身消耗进 subagent.stats.totalTokens（客户端累计，非引擎自报）',
      ),
      evidenceBinding: 'opencode.subagent.step_tokens',
    },
    totalDurationMs: {
      declaration: U(
        'opencode v2 子会话 SSE 未提供子代理汇总耗时字段，仅可走客户端卡片墙钟计时回退',
        'UI 由卡片 durationMs 回退展示',
      ),
      unsupportedCause: 'protocol-absent',
      evidenceBinding: 'opencode.subagent.duration_absent',
    },
    totalToolUseCount: {
      declaration: U(
        'opencode 子会话 SSE 已下发 session.tool.* 事件，本端暂未在子会话统计里累计去重工具调用次数',
        'UI 如实不展示工具次数',
      ),
      unsupportedCause: 'client-not-connected',
      evidenceBinding: 'opencode.subagent.child_tool_events',
    },
  },
  dsh: {
    totalTokens: {
      declaration: N(
        'test/conformance/capability.subagentCard.test.ts',
        'dsh：子会话 tokenUsage 与 sessionStats.toolCalls 映射进 subagent.stats（不臆造 totalDurationMs）',
      ),
      evidenceBinding: 'dsh.subagent.projections_token_usage',
    },
    totalDurationMs: {
      declaration: U(
        'dsh 子会话 session/projections 已有 subagentTiming.settledMs 与 sessionStats.llmMs/toolMs，语义与墙钟/生成耗时有别且本端暂未映射进 subagent.stats.totalDurationMs',
        'UI 由卡片耗时 durationMs 回退展示',
      ),
      unsupportedCause: 'client-not-connected',
      evidenceBinding: 'dsh.subagent.projections_timing',
    },
    totalToolUseCount: {
      declaration: N(
        'test/conformance/capability.subagentCard.test.ts',
        'dsh：子会话 tokenUsage 与 sessionStats.toolCalls 映射进 subagent.stats（不臆造 totalDurationMs）',
      ),
      evidenceBinding: 'dsh.subagent.projections_tool_calls',
    },
  },
  pi: {
    totalTokens: {
      declaration: U(
        'Pi 无子代理面，不存在逐子代理 token 用量通道',
        '不渲染子代理卡，用量区不可达',
      ),
      unsupportedCause: 'not-applicable',
      evidenceBinding: 'pi.subagent.not_applicable.totalTokens',
    },
    totalDurationMs: {
      declaration: U(
        'Pi 无子代理面，不存在逐子代理耗时统计通道',
        '不渲染子代理卡，用量区不可达',
      ),
      unsupportedCause: 'not-applicable',
      evidenceBinding: 'pi.subagent.not_applicable.totalDurationMs',
    },
    totalToolUseCount: {
      declaration: U(
        'Pi 无子代理面，不存在逐子代理工具调用统计通道',
        '不渲染子代理卡，用量区不可达',
      ),
      unsupportedCause: 'not-applicable',
      evidenceBinding: 'pi.subagent.not_applicable.totalToolUseCount',
    },
  },
} satisfies Record<CapabilityEngineId, Record<SubagentStatsFieldId, SubagentStatsMemberDeclaration>>;

// ---------------------------------------------------------------- 快照投影

/** 全部面 id（顺序稳定，供遍历/报告）。 */
export const CAPABILITY_FACE_IDS = Object.keys(CAPABILITY_FACE_META) as CapabilityFaceId[];

/** `SessionCapabilities` 的八个位 → 承载它的面。 */
export const SNAPSHOT_BIT_FACE: Record<keyof CapabilitySnapshotBits, CapabilityFaceId> = {
  goal: 'goal',
  steer: 'steer',
  steerCancel: 'steerCancel',
  fork: 'fork',
  compact: 'compact',
  swarm: 'swarm',
  goalLiveEdit: 'goalLiveEdit',
  tower: 'tower',
};

/**
 * 该引擎的提问卡是否支持**自由文本回答**（`answerPermission` 的 note 被消费）。
 *
 * 为什么需要这个具名谓词：渲染层 `PermissionSheet` 的提问卡底部有一个「自定义
 * 回答」输入行，它要么走原生通道（note 随作答喂回引擎），要么走**有损**降级
 *（取消当前提问 + 原文排进发送队列）。这条判定此前是渲染层就地硬编码的一串
 * `engine === '…'`，dsh 接入时漏项 → 用户在 dsh 会话敲自定义回答被降级成
 * 「已跳过」而 dsh 其实完整支持（2026-10-01 实测事故）。
 *
 * 与 `capabilityOf` / `subagentCapability` 同款：引擎级查表，未知引擎 = 不支持
 *（保守侧：宁可不出输入行，也不做「假装答了」的有损降级）。
 *
 * ⚠ 判据只认 `state === 'native'`：本面的**客户端降级路径恰恰就是那条有损路径**
 *（取消 + 入队），故 `emulated` 对调用方等价于「不支持」—— 一个被标 emulated 的
 * 引擎在这里返回 false 是**有意**的，不是漏写。若将来真有引擎想走 emulated，
 * 必须同时改这里并在 `ui` 里写清双端收敛方式。
 *
 * ⚠ 本面是**引擎级**声明（`adapter-param` 接缝，无实例实况可查），故不进
 * `SessionCapabilities` 快照 —— 后者是「实例实况 ⊆ 声明」的向下修正通道。
 */
export function engineSupportsAskUserFreeText(engine: string | undefined): boolean {
  return capabilityOf(engine, 'askUserFreeText')?.state === 'native';
}

const LEGACY_CHOICE_REQUIRES_OTHER_OR_SKIP: Partial<Record<EngineId, true>> = {
  omp: true,
};

/**
 * 卡片级自由文本门控（双端共用）：
 *   1. 请求显式声明 `allowFreeText` 时以其为唯一权威；
 *   2. 旧宿主版本 skew 未下发 `allowFreeText` 时：对 `omp` 这类带选项但不含
 *      `Other (type your own)` / `skip` 的单值选择/确认卡保守隐藏输入行；
 *   3. 其余回落引擎级 `engineSupportsAskUserFreeText`（无 engine 上下文时默认 true 兼容独立组件单测）。
 */
export function cardSupportsAskUserFreeText(input: {
  engine?: string;
  requestId: string;
  allowFreeText?: boolean;
  options?: ReadonlyArray<{ optionId: string }>;
}): boolean {
  if (input.allowFreeText === false) return false;
  if (input.allowFreeText === true) return true;
  const opts = input.options ?? [];
  if (
    input.engine &&
    LEGACY_CHOICE_REQUIRES_OTHER_OR_SKIP[input.engine as EngineId] &&
    opts.length > 0
  ) {
    const hasOther = opts.some((o) => /^Other \(type your own\)(?: \(\d+\))?$/.test(o.optionId));
    const hasSkip = opts.some((o) => o.optionId === 'skip');
    if (!hasOther && !hasSkip) return false;
  }
  if (input.engine && !input.requestId.startsWith('xagent:')) {
    return engineSupportsAskUserFreeText(input.engine);
  }
  return true;
}

export type SubagentTranscriptFileLayout = 'antigravity-brain' | 'omp-sibling';

const SUBAGENT_TRANSCRIPT_FILE_LAYOUT: Partial<Record<EngineId, SubagentTranscriptFileLayout>> = {
  antigravity: 'antigravity-brain',
  omp: 'omp-sibling',
};

/** 子代理卡本地直读转录文件的目录布局分类（非声明引擎返回 `undefined`）。 */
export function subagentTranscriptFileLayoutOf(
  engine: EngineId | undefined,
): SubagentTranscriptFileLayout | undefined {
  return engine ? SUBAGENT_TRANSCRIPT_FILE_LAYOUT[engine] : undefined;
}

/**
 * 该引擎是否支持**运行中编辑 Goal**（`goalLiveEdit` 面 `state === 'native'`）。
 *
 * 为什么需要具名谓词：Composer / 移动端 SessionPage / GoalStatusPill 等消费点在
 * **会话未启动或能力快照缺失**时需要静态兜底；此前每处各写一遍
 * `?? meta?.engine === 'codex'`（五处），新增 native 引擎时漏改一处就漂移。
 *
 * ⚠ 快照在时消费端必须优先用 `meta.capabilities.goalLiveEdit`（实例实况 ⊆ 声明），
 * 本谓词只作静态兜底。
 */
export function engineSupportsGoalLiveEdit(engine: string | undefined): boolean {
  return capabilityOf(engine, 'goalLiveEdit')?.state === 'native';
}

const UNSTARTED_GOAL_SUPPORTED: Record<EngineId, boolean> = {
  codex: true,
  kimi: false,
  opencode: false,
  omp: false,
  claude: false,
  dsh: false,
  pi: false,
  antigravity: false,
};

/** 未启动会话（尚无能力快照）是否默认支持 Goal（仅 codex 无条件支持；kimi 视通道而定）。 */
export function engineDefaultsToGoalSupported(engine: string | undefined): boolean {
  return Boolean(
    engine && Object.hasOwn(UNSTARTED_GOAL_SUPPORTED, engine) && UNSTARTED_GOAL_SUPPORTED[engine as EngineId],
  );
}

const GOAL_BLOCKED_IS_TERMINAL: Record<EngineId, boolean> = {
  claude: true,
  codex: false,
  kimi: false,
  opencode: false,
  dsh: false,
  omp: false,
  pi: false,
  antigravity: false,
};

/** blocked 态 Goal 是否属不可恢复终态（仅 Claude Stop hook 结构性失效无法经 resume 重启）。 */
export function engineGoalBlockedIsTerminal(engine: string | undefined): boolean {
  return Boolean(
    engine && Object.hasOwn(GOAL_BLOCKED_IS_TERMINAL, engine) && GOAL_BLOCKED_IS_TERMINAL[engine as EngineId],
  );
}

const MAGIC_KEYWORD_ENGINES: Record<EngineId, boolean> = {
  omp: true,
  codex: false,
  kimi: false,
  opencode: false,
  claude: false,
  dsh: false,
  pi: false,
  antigravity: false,
};

/** 正文魔法关键词（ultrathink/orchestrate/workflowz）提示开关（仅 omp 生效）。 */
export function engineSupportsMagicKeywords(engine: string | undefined): boolean {
  return Boolean(
    engine && Object.hasOwn(MAGIC_KEYWORD_ENGINES, engine) && MAGIC_KEYWORD_ENGINES[engine as EngineId],
  );
}

const ENGINE_HIDES_APPROX_TOKENS: Record<EngineId, boolean> = {
  kimi: true,
  codex: false,
  opencode: false,
  omp: false,
  claude: false,
  dsh: false,
  pi: false,
  antigravity: false,
};

/** 回合用量卡片是否展示 token 数（kimi ACP 降级会话的 approx 字符估算只留用时，不误导显示 token）。 */
export function shouldShowTurnTokens(engine: string | undefined, approx?: boolean): boolean {
  if (!approx) return true;
  return !(
    engine && Object.hasOwn(ENGINE_HIDES_APPROX_TOKENS, engine) && ENGINE_HIDES_APPROX_TOKENS[engine as EngineId]
  );
}

/**
 * 面 → `EngineAdapter` 上的实现标识（**adapter-method** 接缝才有）。
 * 快照投影用它做「实例实况 ⊆ 声明」的向下修正：方法缺失 → 该位必为 false。
 */
export const FACE_ADAPTER_MEMBER: Partial<Record<CapabilityFaceId, string>> = {
  goal: 'setGoal',
  goalLiveEdit: 'supportsLiveGoalEdit',
  steer: 'steer',
  steerCancel: 'cancelSteer',
  fork: 'fork',
  compact: 'compact',
  swarm: 'setSwarm',
  tower: 'setTower',
  subagentRoles: 'setSubagentModels',
  builtinAgentSwitches: 'setBuiltinAgentSwitches',
  builtinAgentTakeovers: 'setBuiltinAgentTakeovers',
  nativeSlashCommand: 'command',
  // 本面（命令目录读取）的实现标识是**适配器内部的目录读取方法**（不在 `EngineAdapter`
  // 接口上 —— 接口上没有「读目录」这一可选方法，且新增接口方法会牵连全部引擎适配器）。
  // 它仍完全满足本映射的用途：存在性可机械核对（审计 `has()` / 快照对账 / 源码漂移规则
  // 都按成员名核对），且「方法缺失 ⇒ 本端没读目录」正是本面要探的事实（契约 282）。
  // emulated 的引擎（claude/kimi）运行时走推送/合成路径（本面 meta.seam 仍为
  // adapter-method，用于成员存在性核对），**不得**有该方法 —— 负锚点即此举证。
  commandCatalog: 'refreshCommands',
  nativeSkillPrompt: 'promptSkill',
  nativeInject: 'nativeInjectTransport',
  nativeDocumentAttach: 'nativeDocumentExtensions',
  modelDocDetection: 'modelDocumentExtensions',
  inFlightUsage: 'snapshotInFlightUsage',
  contextWindowPush: 'setContextWindow',
  readOnlyAttestation: 'assertReadOnlyEnforced',
};

/** 取某引擎某面的声明（引擎未知时返回 undefined）。 */
export function capabilityOf(engine: string | undefined, face: CapabilityFaceId): CapabilityDeclaration | undefined {
  if (!engine) return undefined;
  const row = (ENGINE_CAPABILITIES as Record<string, Record<string, CapabilityDeclaration> | undefined>)[engine];
  return row?.[face];
}

/**
 * 快照投影：`SessionCapabilities` 的八个位。
 *
 * 语义 = **「声明可用」∧「实例实况」**：
 *   · 声明可用 = `state !== 'unsupported'`（native 或 emulated —— emulated 有客户端
 *     降级路径，故对用户而言「该能力可用」）；
 *   · 实例实况 = adapter 上确有对应方法/属性（`present` 回调）。
 *
 * 与换源前 `!!adapter.x` **逐字段相等**（对账见 `test/engineCapabilities.test.ts`）：
 * 唯一可能分叉的情形是「声明 unsupported 但实例有实现」——那是声明错误，
 * 由 `checkCapabilityConsistency` 的 `UNSUPPORTED_WITH_IMPL` 抓出。
 *
 * @param engine 引擎 id
 * @param present 实例实况回调：`member` 是否存在（如 `(m) => !!(adapter as never)[m]`）
 */
export function projectSessionCapabilities(
  engine: string | undefined,
  present: (member: string) => boolean,
): CapabilitySnapshotBits {
  const bit = (face: CapabilityFaceId): boolean => {
    const decl = capabilityOf(engine, face);
    if (!decl || decl.state === 'unsupported') return false;
    const member = FACE_ADAPTER_MEMBER[face];
    return member ? present(member) : true;
  };
  return {
    goal: bit('goal'),
    steer: bit('steer'),
    steerCancel: bit('steerCancel'),
    fork: bit('fork'),
    compact: bit('compact'),
    swarm: bit('swarm'),
    goalLiveEdit: bit('goalLiveEdit'),
    tower: bit('tower'),
  };
}

// ---------------------------------------------------------------- 一致性自检

export interface CapabilityViolation {
  engine: string;
  face: CapabilityFaceId;
  code: string;
  detail: string;
}

/** 占位语（与 parity 门禁同口径；`\b` 防误伤 `agent.<name>.model` 里的 "na"）。 */
const PLACEHOLDER_RE = /\b(TODO|FIXME|TBD|待定|暂不|待补|N\/A|NA)\b/i;

/** 理由必须够具体（≥16 字）且不是占位语。 */
export function weakCapabilityReason(reason: string): boolean {
  return reason.trim().length < 16 || PLACEHOLDER_RE.test(reason);
}

/**
 * 双向一致性自检（纯函数：typecheck 期由测试跑、开发期由自检跑、生产期只告警）。
 *
 * 规则：
 *   ① `DECLARED_NATIVE_WITHOUT_IMPL`：声明 native/emulated 但 adapter 无实现路径
 *      （adapter-method 接缝；emulated 接缝若为 client-path 不查）。
 *   ② `UNSUPPORTED_WITH_IMPL`：声明 unsupported 但实例有实现 —— 声明与实况矛盾
 *      （且会让快照位与旧推导分叉）。
 *   ③ `EMULATED_INCOMPLETE`：emulated 三件套缺 `via` / 负锚点 / 降级路径锚点。
 *   ④ `UNSUPPORTED_WEAK_REASON`：unsupported 理由过弱或含占位语。
 *   ⑤ `UNSUPPORTED_WITHOUT_UI`：unsupported 未给双端 UI 收敛方式。
 *   ⑥ `NATIVE_ANCHOR_MISSING`：native 的锚点测试文件/标题在仓库里找不到。
 *
 * @param present 实例实况（member 是否存在）；不传 = 跳过 ①②（纯声明自检）。
 * @param readSource 读源码（锚点存在性核对）；不传 = 跳过 ⑥。
 */
export function checkCapabilityConsistency(opts?: {
  engines?: readonly string[];
  present?: (engine: string, member: string) => boolean;
  readSource?: (rel: string) => string | undefined;
}): CapabilityViolation[] {
  const engines = opts?.engines ?? (Object.keys(ENGINE_CAPABILITIES) as string[]);
  const out: CapabilityViolation[] = [];
  for (const engine of engines) {
    for (const face of CAPABILITY_FACE_IDS) {
      const decl = capabilityOf(engine, face);
      if (!decl) {
        out.push({ engine, face, code: 'FACE_MISSING', detail: '该引擎在此面没有声明格子' });
        continue;
      }
      const meta = CAPABILITY_FACE_META[face];
      const member = FACE_ADAPTER_MEMBER[face];
      const impl = member && opts?.present ? opts.present(engine, member) : undefined;

      if (decl.state === 'native') {
        if (meta.seam === 'adapter-method' && impl === false) {
          out.push({ engine, face, code: 'DECLARED_NATIVE_WITHOUT_IMPL', detail: `声明 native 但 adapter 无 ${member} 实现` });
        }
        if (opts?.readSource && !anchorExists(decl.anchor, opts.readSource)) {
          out.push({ engine, face, code: 'NATIVE_ANCHOR_MISSING', detail: `锚点不存在：${decl.anchor.file} :: ${decl.anchor.title}` });
        }
      } else if (decl.state === 'emulated') {
        if (!decl.via.trim()) out.push({ engine, face, code: 'EMULATED_INCOMPLETE', detail: 'emulated 缺 via（降级实现标识）' });
        if (!decl.negativeAnchor?.file || !decl.negativeAnchor.title) {
          out.push({ engine, face, code: 'EMULATED_INCOMPLETE', detail: 'emulated 缺负锚点' });
        } else if (opts?.readSource && !anchorExists(decl.negativeAnchor, opts.readSource)) {
          out.push({ engine, face, code: 'EMULATED_ANCHOR_MISSING', detail: `负锚点不存在：${decl.negativeAnchor.file} :: ${decl.negativeAnchor.title}` });
        }
        if (!decl.pathAnchor?.file || !decl.pathAnchor.title) {
          out.push({ engine, face, code: 'EMULATED_INCOMPLETE', detail: 'emulated 缺降级路径行为锚点' });
        } else if (opts?.readSource && !anchorExists(decl.pathAnchor, opts.readSource)) {
          out.push({ engine, face, code: 'EMULATED_ANCHOR_MISSING', detail: `降级路径锚点不存在：${decl.pathAnchor.file} :: ${decl.pathAnchor.title}` });
        }
        // emulated 的 adapter-method 面**必须没有**原生实现（否则它就是 native）
        if (meta.seam === 'adapter-method' && impl === true) {
          out.push({ engine, face, code: 'EMULATED_WITH_IMPL', detail: `声明 emulated 但 adapter 有 ${member} 实现 —— 应标 native` });
        }
      } else {
        if (weakCapabilityReason(decl.reason)) {
          out.push({ engine, face, code: 'UNSUPPORTED_WEAK_REASON', detail: `unsupported 理由过弱或含占位语：「${decl.reason}」` });
        }
        if (!decl.ui?.trim()) {
          out.push({ engine, face, code: 'UNSUPPORTED_WITHOUT_UI', detail: 'unsupported 未给双端 UI 收敛方式' });
        }
        if (impl === true) {
          out.push({ engine, face, code: 'UNSUPPORTED_WITH_IMPL', detail: `声明 unsupported 但 adapter 有 ${member} 实现 —— 声明与实况矛盾` });
        }
      }
    }
  }
  return out;
}

/** 锚点存在性：文件里有该标题字面量，且**未被 skip/todo 跳过**。 */
export function anchorExists(anchor: CapabilityAnchor, readSource: (rel: string) => string | undefined): boolean {
  const src = readSource(anchor.file);
  if (!src) return false;
  const idx = src.indexOf(anchor.title);
  if (idx < 0) return false;
  // 往回找最近的 `it(` / `describe(` 前缀：带**条件跳过**的视为**不存在**
  //（登记了却永不跑 = 假锚点）。`.only` 不判红 —— 它照样执行。
  //
  // 必须覆盖的形态（对抗评审实测的绕过通道）：
  //   · `it.skip('x'` / `it.todo('x'` / `describe.todo("x"` —— 静态跳过；
  //   · `it.skipIf(!win)('x'` / `describe.runIf(cond)('x'` —— **条件跳过**。
  //     后者是漏洞：`.skip` 之后是 `If(` 而非 `(`，旧正则不命中 → 判为「存在且
  //     未跳过」。而 `it.skipIf(...)` / `describe.runIf(...)` 在本仓**已在用**
  //     （`src/main/remote/remoteFs.test.ts`、`_probeDeferBytes.test.ts`），
  //     即开发者会自然写出这条绕过路径。
  // 故判据放宽为「`.skip` / `.todo` / `.skipIf` / `.runIf` 之后到最近的 `(`」。
  // 窗口取 96 字符：`it.skipIf(!process.env.CI)('` 这类前缀较长。
  const before = src.slice(Math.max(0, idx - 96), idx);
  // 去掉空白，简化匹配（`it . skip (` 这类间距写法一并覆盖）。
  const compact = before.replace(/\s+/g, '');
  // 静态跳过：`it.skip('` / `it.todo("` / `describe.todo(` + 反引号。
  if (/\.(skip|todo)\(['"`]?$/.test(compact)) return false;
  // 条件跳过：`it.skipIf(!win)('` / `describe.runIf(cond)('` —— 两次调用串在
  // 一起，中间参数（可含括号，如 `a && b()`）用贪心 `.*` 吞掉，末尾要求 `)(`。
  if (/\.(skipIf|runIf)\(.*\)\(['"`]?$/.test(compact)) return false;
  return true;
}

/** 回合结束静默判定窗口（ms）：codex 内部回合间隔实测可达 3-4s，统一收口到 8s，其余引擎 2s。 */
export const ENGINE_TURN_SETTLE_QUIET_MS: Record<EngineId, number> = {
  claude: 2_000,
  codex: 8_000,
  kimi: 2_000,
  opencode: 2_000,
  omp: 2_000,
  pi: 2_000,
  antigravity: 2_000,
  dsh: 2_000,
};

export function engineTurnSettleQuietMs(engine: EngineId): number {
  return ENGINE_TURN_SETTLE_QUIET_MS[engine] ?? 2_000;
}
