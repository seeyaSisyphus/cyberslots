/**
 * engineParity.matrix — 「引擎 × 待登记面」的**单一真源矩阵**（新引擎接入门禁）。
 *
 * 为什么需要它：全仓有 30+ 个「按引擎登记」的位置，其中只有 6 处是编译期强制
 * （`Record<EngineId, …>` 全量必需）；其余是 `Partial` / `Set` / 手写数组 / `switch`
 * 的 `default` 兜底 —— **漏登记不报错**，而是静默落到别的引擎的语义上（实测：
 * 新引擎的上下文窗口会按 codex 目录算、思考档会按 codex 语义解析、赛马模型目录会
 * 落到 opencode 列表）。
 *
 * 本矩阵把「静默漏配」变成「**必须显式豁免并写理由**」：
 *   · 每格都必须有值（G0 双向比对：faces 键集与 ENGINE_PARITY 键集必须相等，
 *     且每行的引擎键集必须等于 EngineId 全集）—— 新增引擎不填这里，门禁直接红；
 *   · 想留空只能写 `waived` + **机制级理由**（G1 校验理由质量与可证伪证据）；
 *   · 已知的存量借款写 `legacy` + `fixTask`（对**基线引擎**只警告不失败）；
 *     **新引擎禁用 legacy** —— 不在 `LEGACY_BASELINE_ENGINES` 里的引擎出现 legacy 格
 *     即**硬违例** `LEGACY_NOT_FOR_NEW_ENGINE`（此前只有文档声称，无机制）。
 *
 * 判定口径与局限（诚实声明）：
 *   · 探针是**文本/AST 混合抽取**，不是完整类型分析。`binding` 类按「找到绑定名 →
 *     首个 `{`/`[` → 花括号配对 → 收键」抽取；`switch` 类按「找到判别式 → 配对 →
 *     收 `case 'x'`」抽取。**作用域化**是为了避免大文件里引擎名的无关出现造成假阳性
 *     （`chatStore.ts` 提到 `antigravity` 不代表它在 `contextWindowForModel` 里有 case）。
 *   · `switch` 的 `default` 兜底**无法**与「有意走默认」区分 —— 这正是 fallback 面
 *     的危险之处，故这些面额外要求：该引擎要么被具名，要么写 `waived` 说明「走默认
 *     即预期」，要么写 `legacy` 承认借款。
 */

import type { EngineId } from '../src/shared/types';

/** 面的类别：登记类（表/名单） vs 兜底类（switch/if 链的缺省分支）。 */
export type FaceKind = 'registry' | 'fallback';

/** 探针：怎么从源码里抽出「这个面提到了哪些引擎」。 */
export type SingleProbe =
  /** 对象字面量的键（`{ kimi: …, codex: … }`）。 */
  | { kind: 'binding-object'; file: string; binding: string }
  /** `new Set([...])` / 数组字面量里的项。 */
  | { kind: 'binding-array'; file: string; binding: string }
  /** anchor 之后**第一个** `switch (…)` 的 `case 'x':` 集合（锚点通常是所在函数名）。 */
  | { kind: 'switch-cases'; file: string; anchor: string }
  /** anchor 所在行 ±window 行内出现的引擎 id（用于 if/else 链等非 switch 的分派）。 */
  | { kind: 'regex-window'; file: string; anchor: string; window: number }
  | { kind: 'function-body'; file: string; anchor: string }
  /** 文件级存在性 —— **粗探针**：大文件里引擎名可能因无关理由出现（假阳性），
   *  门禁对它只报告不失败（见 test 的 WEAK_PROBE 语义）。 */
  | { kind: 'file-presence'; file: string; pattern: string };

export type Probe = SingleProbe | { kind: 'multi'; probes: SingleProbe[]; strictEngines?: string[] };

export interface Face {
  id: string;
  kind: FaceKind;
  /** 这一面漏了会怎样 —— 直接写**用户可见后果**，门禁失败信息会原样打印。 */
  consequence: string;
  probe: Probe;
  /** 接入阶段（供 skill 的阶段门使用）：P2 注册层 / P3 事件与兜底层。 */
  stage: 'P2' | 'P3';
}

export type Cell =
  /** 已显式登记：该引擎必须被这一面提到。 */
  | { kind: 'registered' }
  /** 刻意缺席：必须写**机制级**理由（≥16 字、非占位语）。 */
  | { kind: 'waived'; reason: string }
  /** 存量借款：已知走别的引擎语义，另开任务修。门禁只警告；**新引擎禁用**。 */
  | { kind: 'legacy'; fixTask: string };

export const ENGINE_PARITY_FACES: readonly Face[] = [
  // ---------------------------------------------------------------- 注册层（P2）
  {
    id: 'registry.engineLabels',
    kind: 'registry',
    consequence: '引擎在选择器/侧栏/公告里没有显示名（渲染层徽标与主进程公告共用此表）',
    probe: { kind: 'binding-object', file: 'src/shared/types.ts', binding: 'ENGINE_LABELS' },
    stage: 'P2',
  },
  {
    id: 'registry.mcpToolSupport',
    kind: 'registry',
    consequence: 'MCP 注入面矩阵缺项 → 内置浏览器/电脑控制/视觉菜单按错误的能力位显隐',
    probe: { kind: 'binding-object', file: 'src/shared/types.ts', binding: 'MCP_TOOL_SUPPORT' },
    stage: 'P2',
  },
  {
    id: 'registry.planModeSupport',
    kind: 'registry',
    consequence: 'Plan 轴支持位缺项 → 引擎不支持 Plan 却渲染切换入口，或反之',
    probe: { kind: 'binding-object', file: 'src/shared/types.ts', binding: 'PLAN_MODE_SUPPORT' },
    stage: 'P2',
  },
  {
    id: 'registry.mcpEngineId',
    kind: 'registry',
    consequence: 'McpEngineId 字面量联合缺项 → MCP 注册表无法投影到该引擎',
    probe: { kind: 'regex-window', file: 'src/shared/types.ts', anchor: 'export type McpEngineId', window: 4 },
    stage: 'P2',
  },
  {
    id: 'registry.engineGlyphs',
    kind: 'registry',
    consequence: '品牌字形缺项 → 引擎图标渲染空白',
    probe: { kind: 'binding-object', file: 'src/shared/engineGlyphs.ts', binding: 'ENGINE_GLYPH_PATHS' },
    stage: 'P2',
  },
  {
    id: 'registry.engineHintKeys',
    kind: 'registry',
    consequence: '新建会话页缺引擎提示文案（并在 i18n 跨域重键检查处抛错）',
    probe: { kind: 'binding-object', file: 'src/renderer/src/i18n.ts', binding: 'ENGINE_HINT_KEYS' },
    stage: 'P2',
  },
  {
    id: 'registry.enginePseudoWsKeys',
    kind: 'registry',
    consequence: '「伪工作区」提示文案缺项（有原生多根的引擎才需要）',
    probe: { kind: 'binding-object', file: 'src/renderer/src/i18n.ts', binding: 'ENGINE_PSEUDO_WS_KEYS' },
    stage: 'P2',
  },
  {
    id: 'registry.defaultEngineOrder',
    kind: 'registry',
    consequence: '★ 引擎从**整个 UI 消失**：useEngineOrder 会把不在名单里的引擎当脏值剔除，侧栏/新建页/设置页都找不到它',
    probe: { kind: 'binding-array', file: 'src/renderer/src/components/EngineIcon.tsx', binding: 'DEFAULT_ENGINE_ORDER' },
    stage: 'P2',
  },
  {
    id: 'registry.settingsEngineIds',
    kind: 'registry',
    consequence: '设置 sanitize 白名单缺项 → 该引擎的默认配置存不进 settings',
    probe: { kind: 'binding-array', file: 'src/main/config/settings.ts', binding: 'ENGINE_IDS' },
    stage: 'P2',
  },
  {
    id: 'registry.subagentCapabilities',
    kind: 'registry',
    consequence: '子代理能力表缺项 → 设置页无「子代理模型」入口，且 setSubagentModels 永不下发',
    probe: { kind: 'binding-object', file: 'src/shared/subagentCapabilities.ts', binding: 'SUBAGENT_CAPABILITIES' },
    stage: 'P2',
  },
  {
    id: 'registry.builtinSubagentRoles',
    kind: 'registry',
    consequence: '出厂子代理角色表缺项 → 该引擎读不到内置角色（只有自定义角色可用）',
    probe: { kind: 'binding-object', file: 'src/shared/subagentPresets.ts', binding: 'BUILTIN_SUBAGENT_ROLES' },
    stage: 'P2',
  },
  {
    id: 'registry.builtinRoleInherit',
    kind: 'registry',
    consequence: 'inherit 别名语义缺项 → 角色模型「跟随主模型」的判定落空或显示不实',
    probe: { kind: 'binding-object', file: 'src/shared/subagentPresets.ts', binding: 'BUILTIN_ROLE_INHERIT_PATTERN' },
    stage: 'P2',
  },
  {
    id: 'registry.engineBuiltinAgents',
    kind: 'registry',
    consequence: '★ 引擎编译期内置代理台账缺项 → 设置页/任务卡无从如实标注其模型解析（claude 内置 Explore 实测固定落 opus 槽位），面板显示的「跟随主模型」与引擎实际行为相反（静默谎言）',
    probe: { kind: 'binding-object', file: 'src/shared/subagentPresets.ts', binding: 'ENGINE_BUILTIN_AGENTS' },
    stage: 'P2',
  },
  {
    id: 'registry.cwdBound',
    kind: 'registry',
    consequence: '★ 服务端「会话 id ↔ cwd 焊死」的引擎漏登记 → 换目录（合流回源/迁移）后 resume 必败、会话永久卡死',
    probe: { kind: 'binding-array', file: 'src/main/engine/sessionCwdBinding.ts', binding: 'CWD_BOUND_SESSION_ENGINES' },
    stage: 'P2',
  },
  {
    id: 'registry.contextSeedSysPrompt',
    kind: 'registry',
    consequence: '★ 有真 system 注入面的引擎误入名单 → systemPrompt 双份重复注入（或反之：无注入面的引擎漏入 → 系统提示词静默丢失）',
    probe: { kind: 'binding-array', file: 'src/main/engine/systemPromptSeed.ts', binding: 'CONTEXT_SEED_SYSTEM_PROMPT_ENGINES' },
    stage: 'P2',
  },
  {
    id: 'registry.nativeSlash',
    kind: 'registry',
    consequence: '引擎自解析斜杠却漏登记 → 斜杠命令被客户端当普通文本展开，引擎原生命令失效',
    probe: { kind: 'binding-array', file: 'src/main/slash/slashService.ts', binding: 'NATIVE_SLASH_ENGINES' },
    stage: 'P2',
  },
  {
    id: 'registry.mcpEngineIds',
    kind: 'registry',
    consequence: 'MCP 可投影引擎名单缺项 → 注册表条目不会投影到该引擎',
    probe: { kind: 'binding-array', file: 'src/shared/extensionRegistry.ts', binding: 'MCP_ENGINE_IDS' },
    stage: 'P2',
  },
  {
    id: 'registry.docOverrideEngines',
    kind: 'registry',
    consequence: '文档附件「原生/提取」覆盖开关的引擎名单缺项 → 该引擎无法被单独覆盖',
    probe: { kind: 'binding-array', file: 'src/renderer/src/components/SettingsDocuments.tsx', binding: 'OVERRIDE_ENGINES' },
    stage: 'P2',
  },
  {
    id: 'registry.buildAdapter',
    kind: 'registry',
    consequence: '★ 没有构造分支 → 建会话时抛「未知引擎」，引擎完全不可用（这是全仓唯一强制分发点）',
    probe: { kind: 'function-body', file: 'src/main/engine/SessionManager.ts', anchor: 'private async buildAdapter' },
    stage: 'P2',
  },

  // ------------------------------------------------- 兜底层（P3，静默落到别家语义）
  {
    id: 'fallback.contextWindowForModel',
    kind: 'fallback',
    consequence: '★ 切模型后按 codex 目录查上下文窗口 → ContextRing 占比全错且无任何报错',
    probe: { kind: 'binding-object', file: 'src/renderer/src/store/modelContextWindow.ts', binding: 'readers' },
    stage: 'P3',
  },
  {
    id: 'fallback.thinkingTier',
    kind: 'fallback',
    consequence: '★ 思考档按 codex 语义解析 → 档位名与档数全错，用户点了档位行为不符',
    probe: {
      kind: 'multi',
      strictEngines: ['antigravity', 'qoder'],
      probes: [
        { kind: 'binding-object', file: 'src/renderer/src/components/antigravityEffort.ts', binding: 'ACP_EFFORT_ENGINES' },
        { kind: 'regex-window', file: 'src/renderer/src/effort.ts', anchor: 'acpEffortSelectionSupported(ctx.engine)', window: 12 },
        { kind: 'regex-window', file: 'src/renderer/src/components/Composer.tsx', anchor: 'const pick = (id: string)', window: 75 },
      ],
    },
    stage: 'P3',
  },
  {
    id: 'fallback.engineModelCatalog',
    kind: 'fallback',
    consequence: '★ 引擎模型目录 fallthrough 到 opencode → 选单里出现别的引擎的模型',
    // 探针跟**真源**走：2026-11-05 把枚举从 `race/modelCatalogs.ts` 提到
    // `@shared/engineModelCatalog`（桌面与主进程共用），锚点改为枚举函数本身。
    // readers 是唯一的枚举分派表；直接读键，不让相邻的默认模型/展示名分支顶包。
    probe: { kind: 'binding-object', file: 'src/shared/engineModelCatalog.ts', binding: 'readers' },
    stage: 'P3',
  },
  {
    id: 'fallback.settingEffectToast',
    kind: 'fallback',
    consequence: '设置生效提示显示 codex 的权限文案（误导用户以为改了别的引擎）',
    probe: { kind: 'regex-window', file: 'src/renderer/src/components/SettingEffectToast.tsx', anchor: 'settingEffectPermCodex', window: 25 },
    stage: 'P3',
  },
  {
    id: 'fallback.settingsSubagents',
    kind: 'fallback',
    consequence: '子代理设置页的模型源落到 omp 目录 → 列出别的引擎的模型',
    probe: { kind: 'regex-window', file: 'src/renderer/src/components/SettingsSubagents.tsx', anchor: 'modelOptions=', window: 12 },
    stage: 'P3',
  },
  {
    id: 'fallback.settingsViewSysPrompt',
    kind: 'fallback',
    consequence: '设置页错误声称该引擎有「真系统提示注入面」（实际只能进 contextSeed）',
    // 锚点跟着**真源**走：2026-09-20 把内联三元链提成导出的纯函数
    // `sysPromptHintKey`（为的是能单测「dsh 落哪一支」——门禁只能核「提到了谁」）。
    // 锚点不改就会被门禁正确判红（实测：4 家 FACE_UNREGISTERED）。
    probe: { kind: 'regex-window', file: 'src/renderer/src/components/SettingsView.tsx', anchor: 'export function sysPromptHintKey', window: 8 },
    stage: 'P3',
  },
  {
    id: 'fallback.raceReadOnlyMode',
    kind: 'fallback',
    consequence: '赛马只读角色默认进 plan 沙箱组 → 无 Plan 面的引擎会误配权限',
    probe: { kind: 'regex-window', file: 'src/shared/race.ts', anchor: 'readOnlyMode', window: 8 },
    stage: 'P3',
  },
  {
    id: 'fallback.engineDefaultEfforts',
    kind: 'fallback',
    consequence: '手机端默认思考档落到空数组 → 档位选择器隐藏',
    // 探针跟**真源**走：2026-11-05 主进程的 `defaultEffortsFor` 删掉，改由
    // `@shared/engineModelCatalog.engineDefaultEfforts` 统一（桌面与主进程共用）。
    // 窗口 8 只罩该函数体（pi/codex/claude/omp 四个显式分支 + return []）：
    // 原窗口 25 会罩到紧邻的 `availabilityFromSnap`（按引擎的可用性标志表，与本面无关），
    // 于是 agy 的豁免被判成「源码里提到了它」而红（实测 WAIVER_STALE 假阳性）。
    probe: { kind: 'regex-window', file: 'src/shared/engineModelCatalog.ts', anchor: 'export function engineDefaultEfforts', window: 8 },
    stage: 'P3',
  },
  {
    id: 'fallback.engineEffortsFor',
    kind: 'fallback',
    consequence: '手机端思考档水合返回 undefined → 档位值域无法回填',
    probe: { kind: 'binding-object', file: 'src/main/engine/engineEffortProviders.ts', binding: 'providers' },
    stage: 'P3',
  },
  {
    id: 'fallback.planStreamsAsText',
    kind: 'fallback',
    consequence: '★ 计划是否经正文流产出：缺省 true → 普通回复被提升成「计划卡」',
    probe: { kind: 'binding-object', file: 'src/shared/messageFold.ts', binding: 'PLAN_STREAMS_AS_TEXT' },
    stage: 'P3',
  },
  {
    id: 'fallback.trustConsequence',
    kind: 'fallback',
    consequence: '信任弹窗的引擎后果文案为空（动态拼 key + as MsgKey 断言绕过类型检查）',
    probe: { kind: 'binding-object', file: 'src/renderer/src/components/TrustDialog.tsx', binding: 'TRUST_CONSEQUENCE_KEY' },
    stage: 'P3',
  },

  // ------------------------------------------- 能力面（Phase 3 新增两类 face）
  // ⚠ 这两面**不从声明生成**（期望与探针同源即门禁自证失效）：矩阵只登记
  // 「该引擎在能力面上被提到了」，逐格真伪由 `engineCapability.rules.ts` 的规则核对
  // （锚点存在性 / 声明↔源码 / 消费点 / 静默 stub / legacy 棘轮）。
  {
    id: 'capability.matrix',
    kind: 'registry',
    consequence: '★ 该引擎在能力面总表（engineCapabilities）里没有逐面三态表态 → 新引擎接入时能力面靠猜，漏接静默退化成「不支持」',
    probe: { kind: 'binding-object', file: 'src/shared/engineCapabilities.ts', binding: 'ENGINE_CAPABILITIES' },
    stage: 'P2',
  },
  {
    id: 'capability.consumed',
    kind: 'registry',
    consequence: '★ 声明的能力位没有任何 UI/编排消费点 → 死字段（声明了没人用，形同虚设）',
    probe: { kind: 'file-presence', file: 'test/engineCapability.rules.ts', pattern: 'CAPABILITY_CONSUMER_FILES' },
    stage: 'P2',
  },
  {
    id: 'registry.turnSettleQuietMs',
    kind: 'registry',
    consequence: '回合结算静默等待表缺项 → 子代理回传 / 任务完结等待节拍退化或引擎间行为分叉',
    probe: { kind: 'binding-object', file: 'src/shared/engineCapabilities.ts', binding: 'ENGINE_TURN_SETTLE_QUIET_MS' },
    stage: 'P2',
  },
];

export type FaceId = (typeof ENGINE_PARITY_FACES)[number]['id'];

/** 全部引擎（与 `src/shared/types.ts` 的 `EngineId` 联合保持一致；含 `'omp'`）。 */
export const PARITY_ENGINES: readonly EngineId[] = [
  'kimi',
  'codex',
  'opencode',
  'omp',
  'claude',
  'dsh',
  'pi',
  'qoder',
  'antigravity',
];

/**
 * **存量引擎基线名单（冻结快照，2026-09-20）** —— 只有这些引擎允许登记 `legacy`
 * （存量借款）格。门禁据此把「新引擎靠 legacy 蒙混过关」判成**硬违例**
 * （`LEGACY_NOT_FOR_NEW_ENGINE`）：否则新引擎把 30 面全填 `legacy`（fixTask 凑够字数）
 * 就能零硬违例合入，而文档（本文件头 / SKILL.md / `AGENTS.md` 第 200 条）却写着
 * 「新引擎禁用」—— 声称与实现脱节（对抗评审 M3 实测的正是这条路）。
 *
 * ⚠ **刻意手写而非 `[...PARITY_ENGINES]`**：派生写法会让新引擎自动进入基线，
 * 机制当场失效。**新引擎不许往这里加**（`'omp'` 亦不在列 —— 它是本次新接入的
 * 引擎，必须零 `legacy` 格）；存量引擎还完借款后应把它从这里删掉。
 */
export const LEGACY_BASELINE_ENGINES: readonly EngineId[] = [
  'kimi',
  'codex',
  'opencode',
  'claude',
  'dsh',
];

/**
 * **legacy 格计数基线（棘轮）** —— 契约 205 棘轮纪律：借款只许还、不许添。
 * `collectLegacyRatchet` 断言全表 legacy 格**计数单调不升**；还清一笔就下调这里
 * （下调本身是进步，不设下限）。当前 0 格（antigravity 退役后存量借款已清零）。
 */
export const LEGACY_CELL_BASELINE = 0;

const R = { kind: 'registered' } as const;
const W = (reason: string): Cell => ({ kind: 'waived', reason });

/**
 * 全量矩阵。**两侧都是 Record 形状**（faces 键集 + 每行的引擎键集），
 * 由 G0 断言双向相等 —— 这是「新增引擎必须逐面表态」的强制点。
 */
export const ENGINE_PARITY: Record<FaceId, Record<EngineId, Cell>> = {
  'registry.engineLabels': { kimi: R, codex: R, opencode: R, 'omp': R, claude: R, dsh: R, pi: R, antigravity: R, qoder: R,
  },
  'registry.mcpToolSupport': { kimi: R, codex: R, opencode: R, 'omp': R, claude: R, dsh: R, pi: R, antigravity: R, qoder: R,
  },
  'registry.planModeSupport': { kimi: R, codex: R, opencode: R, 'omp': R, claude: R, dsh: R, pi: R, antigravity: R, qoder: R,
  },
  'registry.mcpEngineId': {
    kimi: R,
    codex: R,
    opencode: W('opencode 无 MCP 注入面（v2 的共享 server 仍无 per-session 注入通道；MCP 经 /api/mcp 端点由引擎自管），McpEngineId 刻意不含它'),
    'omp': R,
    claude: R,
    dsh: W('dsh 共享 server 无 per-session 注入面，启动即 logDegraded'),
    pi: R,
    antigravity: R, qoder: R,
  },
  'registry.engineGlyphs': {
    kimi: R,
    codex: R,
    opencode: R,
    'omp': R,
    claude: R,
    dsh: R,
    pi: W('pi 品牌 mark 走 PI_MARK_PATHS 官方三色多 path 分支（表按 Exclude 收窄，刻意不在单 path 表内），图标仍由 EngineIcon 渲染'),
    antigravity: W('Antigravity 官方拱线走 AGY_ARCH_PATH + AGY_STOPS 专用渐变描边分支（单 path 表按 Exclude 收窄），图标仍由双端 EngineIcon 渲染'),
    qoder: W('qoder 品牌 mark 走 QODER_MARK_PATH + QODER_MARK_STROKE_PATH 官方 favicon 两条 path 专用分支（单 path 表按 Exclude 收窄），图标仍由 EngineIcon 渲染'),
  },
  'registry.engineHintKeys': { kimi: R, codex: R, opencode: R, 'omp': R, claude: R, dsh: R, pi: R, antigravity: R, qoder: R,
  },
  'registry.enginePseudoWsKeys': {
    kimi: R,
    codex: W('codex 有多根硬放行（runtimeWorkspaceRoots），不需要「伪工作区」提示'),
    opencode: R,
    'omp': W('omp 有原生多根（--add-dir 进 workspace roots 与系统提示区块），不需要「伪工作区」提示'),
    claude: W('claude 有多根硬放行（--add-dir），不需要「伪工作区」提示'),
    dsh: R,
    pi: R,
    antigravity: W('agy ACP 的 session/new 与 initialize 均自报 additionalDirectories，属原生多根，不需要「伪工作区」提示'),
    qoder: W('qoder ACP 的 session/new 有 additionalDirectories（initialize 的 sessionCapabilities 自报），属原生多根，不需要「伪工作区」提示'),
  },
  'registry.engineBuiltinAgents': {
    kimi: W('kimi 无编译期内置角色：子代理走统一 secondary_model 档，不存在「引擎硬编码、本端改不动」的具名代理'),
    codex: W('codex 的内置角色模型可由本端逐角色覆盖（task.agentModelOverrides 之外的 agents.* 配置面），无不可改的内置代理'),
    opencode: W('同 codex：opencode 内置角色经 OPENCODE_CONFIG_CONTENT 的 agent.<name>.model 逐角色可覆盖，无硬编码不可改项'),
    'omp': W('omp 内置角色经 spawn 级 config overlay（task.agentModelOverrides）逐角色可覆盖，无「引擎硬编码、本端改不动」的具名代理可登记'),
    claude: R,
    dsh: W('dsh 无编译期内置代理名（spawn provider 是宿主插件，不向本端暴露具名代理），无内置代理可登记'),
    pi: W('Pi 无编译期内置代理名：工具面是 read/bash/edit/write/grep/find/ls 等扁平工具，没有「引擎硬编码、本端改不动」的具名代理可登记'),
    antigravity: W('agy ACP 不暴露 CLI 编译期内置代理台账；本端不登记不可改写的内置代理，自定义 agent 由 CLI 自有文件管理'),
    qoder: W('ACP 的 agents 字段是客户端自定义注册面，不暴露 CLI 编译期内置代理台账；本端不登记不可改写的内置代理'),
  },
  'registry.defaultEngineOrder': { kimi: R, codex: R, opencode: R, 'omp': R, claude: R, dsh: R, pi: R, antigravity: R, qoder: R,
  },
  'registry.settingsEngineIds': { kimi: R, codex: R, opencode: R, 'omp': R, claude: R, dsh: R, pi: R, antigravity: R, qoder: R,
  },
  'registry.subagentCapabilities': {
    kimi: R,
    codex: R,
    opencode: R,
    'omp': R,
    claude: R,
    dsh: W('dsh 的子代理是宿主级 spawn（无逐角色模型定义面）：其 `subagent` 工具只有 description/prompt 入参，`subagent/descriptor` 的 agentModel 在**子会话**里，本端不在父会话侧改写'),
    pi: W('Pi 核心无子代理工具与 agent 定义面：模型不能派生子会话，逐角色模型入口会造出永不下发/永不出卡的假入口'),
    antigravity: W('agy 有 invoke_subagent，但 ACP 的 session/new 没有逐角色模型定义面（只有 mcpServers/additionalDirectories），设置页不渲染逐角色编辑器'),
    qoder: W('qoder 有 Task 子代理，但 ACP 的 session/new 没有逐角色模型定义面（只有 mcpServers/additionalDirectories），设置页不渲染逐角色编辑器'),
  },
  'registry.builtinSubagentRoles': {
    kimi: W('kimi 无出厂角色表：其子代理走「统一模型」unified 档（引擎级 secondary_model），无逐角色语义'),
    codex: R,
    opencode: R,
    'omp': R,
    claude: W('claude 的内置角色由 CLI 自身提供，本端走 restoreClaudeSubagentPresets 恢复模板而不在此表'),
    dsh: W('同 subagentCapabilities：无逐角色定义面（子代理角色由宿主的 spawn provider 决定，本端不可配置）'),
    pi: W('Pi 无出厂子代理角色表（无子代理概念），不存在逐角色语义'),
    antigravity: W('agy 的内置代理由 CLI 自身提供，ACP 不暴露角色目录；本端无出厂角色表可登记（不写用户 agent 文件）'),
    qoder: W('qoder 的内置代理由 CLI 自身提供，ACP 不暴露角色目录；本端无出厂角色表可登记（与 claude 的 restore 模板路径不同）'),
  },
  'registry.builtinRoleInherit': {
    kimi: W('无出厂角色表，故无别名语义需要声明（同 builtinSubagentRoles）'),
    codex: W('codex 的 inherit 由角色 TOML 的 model 缺省表达，不在本别名表内（本表只登记需要「别名 → 真实模型」映射的引擎）'),
    opencode: W('opencode 的角色模型直接写进 OPENCODE_CONFIG_CONTENT 的 agent.<name>.model，不需要别名映射表'),
    'omp': R,
    claude: W('claude 的角色来自 CLI 内置 AgentDefinition，inherit 语义由 CLI 决定，本端不声明别名（内置代理的硬编码策略另见 registry.engineBuiltinAgents）'),
    dsh: W('dsh 的子代理无角色定义层：`subagent` 工具只有 description/prompt，descriptor 里的 agentModel 在子会话侧，不存在 inherit 别名语义'),
    pi: W('Pi 无子代理角色定义面，不存在 inherit 别名语义'),
    antigravity: W('无出厂角色表，故无「别名 → 真实模型」映射需要声明（同 builtinSubagentRoles）'),
    qoder: W('无出厂角色表，故无「别名 → 真实模型」映射需要声明（同 builtinSubagentRoles）'),
  },
  'registry.cwdBound': {
    kimi: W('kimi 的 engineSessionId 全局唯一，resume 与 cwd 无关（会话存储不按目录分项目）'),
    codex: W('codex thread 全局唯一，resume 与 cwd 无关'),
    opencode: R,
    'omp': R,
    claude: W('claude --resume 跨 project 目录全局查找（有零 API 探针实证）'),
    dsh: R,
    pi: R,
    // antigravity 已接：ACP session/load 的 sessionParams 携带 cwd，换目录后 resume 会把工具钉在
    // 旧 conversation 的 cwd —— 2026-11-10 起登记进 CWD_BOUND_SESSION_ENGINES（见 sessionCwdBinding.ts 文件头）。
    antigravity: R,
    qoder: R,
  },
  'registry.contextSeedSysPrompt': {
    kimi: R,
    codex: W('codex 有真注入面（-c developer_instructions），入名单会与真注入双份重复'),
    opencode: R,
    'omp': W('omp 有真注入面（--append-system-prompt），入名单会与真注入双份重复'),
    claude: W('claude 有真注入面（--append-system-prompt），同上'),
    dsh: R,
    pi: W('Pi 有真注入面（--append-system-prompt）：入名单会与真注入双份重复，故刻意不入（与 claude/omp 同口径）'),
    antigravity: W('agy 有真注入面（_meta.antigravity.systemPrompt.append，session/new/load/resume），入名单会与真注入双份重复'),
    qoder: R,
  },
  'registry.nativeSlash': {
    kimi: R,
    codex: W('codex 的原生命中走 command()/promptSkill() 专用端点（turn/start 的 skill 输入项），不属「斜杠原文透传」这条通道'),
    opencode: W('opencode 走原生 POST /api/session/{id}/command 端点（v2 路径），同样不属「斜杠原文透传」通道'),
    'omp': R,
    claude: R,
    dsh: W('dsh 不入 NATIVE_SLASH_ENGINES：它没有「引擎自解析斜杠原文」的通道（0.1.2 起宿主 prompt 通道不再拦截斜杠），命令改走**命令注册表** commands/list → commands/execute 派发'),
    pi: R,
    antigravity: R, qoder: R,
  },
  'registry.mcpEngineIds': {
    kimi: R,
    codex: R,
    opencode: W('opencode 共享 server 无 per-session 注入面（v2 同理），扩展注册表条目不会投影到它'),
    'omp': R,
    claude: R,
    dsh: W('dsh 共享 server 无 per-session 注入面，启动即 logDegraded'),
    pi: R,
    antigravity: R, qoder: R,
  },
  'registry.docOverrideEngines': {
    kimi: R,
    opencode: R,
    // **借款还清**：入选判据已核实并成文（写在 `SettingsDocuments.OVERRIDE_ENGINES` 上方）——
    // 只有声明了 `adapter.nativeDocumentExtensions` 的引擎才可能出现。依据是主进程决策链
    // `documentPolicy.resolveNativeDocumentExtensions` **遍历 `engineNativeExtensions`**：
    // 未声明者集合为空 → 循环体一次不进 → 用户覆盖（决策链第 2 步）永不被查询 → 死配置。
    // 当前声明者只有 kimi（5 种）与 opencode（仅 .pdf），故名单 = 这两家，**不是缺项**。
    codex: W('codex 未声明 nativeDocumentExtensions（其源码注释亦明写「原生文档 part 未声明」）→ 覆盖开关对它不可达，不入名单是正确态'),
    'omp': W('omp 未声明 nativeDocumentExtensions（prompt 只有文本与图片 part）→ 覆盖不可达（同 codex）'),
    claude: W('claude 未声明 nativeDocumentExtensions → 覆盖不可达（同 codex）'),
    dsh: W('dsh 未声明 nativeDocumentExtensions → 覆盖不可达（同 codex）'),
    pi: W('Pi 未声明 nativeDocumentExtensions（prompt 只收文本与图片块），文档覆盖开关对它不可达 —— 不入名单是正确态（与 codex 同判据）'),
    antigravity: W('agy 未声明 nativeDocumentExtensions（ACP prompt 只有 text/image/resource_link）→ 文档覆盖开关对它不可达，不入名单是正确态'),
    qoder: W('qoder 未声明 nativeDocumentExtensions（ACP prompt 只有 text/image/resource_link）→ 文档覆盖开关对它不可达，不入名单是正确态'),
  },
  'registry.buildAdapter': {
    kimi: R,
    codex: R,
    opencode: R,
    'omp': R,
    claude: R,
    dsh: R,
    pi: R,
    antigravity: R, qoder: R,
  },

  'fallback.contextWindowForModel': {
    kimi: R,
    codex: R,
    opencode: R,
    'omp': R,
    claude: R,
    dsh: R,
    pi: R,
    antigravity: R, qoder: R,
  },
  'fallback.thinkingTier': {
    kimi: R,
    codex: W('codex 即该 if 链的 else 分支（默认语义 = codex 的 EFFORTS 兜底，源码如此设计）'),
    opencode: R,
    // **本窗口显式具名**：Composer 的档位分派键是**派生布尔** `isOmp`
    //（`ModelPicker` 顶部按 `meta?.engine === 'omp'` 求出），窗口内的 `pick` 命中
    // `if (isOmp)` 分支并按模型目录 `ompEntryOf(id)` 解析档位值域 —— 已接，登记 R。
    'omp': R,
    claude: R,
    dsh: R,
    pi: R,
    antigravity: R, qoder: R,
  },
  'fallback.engineModelCatalog': {
    kimi: R,
    codex: R,
    // opencode 由具名常量 OPENCODE_ENGINE 表达；常量在文件顶部、落在探针窗口内，
    // 字面量探针可识别 → 登记为 registered（不再用 waived 掩盖）。
    opencode: R,
    'omp': R,
    claude: R,
    dsh: R,
    pi: R,
    antigravity: R, qoder: R,
  },
  'fallback.settingEffectToast': {
    kimi: R,
    codex: R,
    opencode: R,
    'omp': R,
    claude: R,
    // 已还清：dsh 显式具名走 settingEffectPermDsh（文案按 DshAdapter.setMode 的真语义写：
    // 热切权限预设 + auto/yolo 自动放行挂起审批），不再落 default 显示 codex 文案。
    dsh: R,
    pi: R,
    antigravity: R, qoder: R,
  },
  'fallback.settingsSubagents': {
    // **核实后撤诉**（原 fixTask 的前提不成立）：① kimi 走 unified 单卡
    // `KimiSubagentCard`（`SettingsView.tsx:3043`），根本不经过逐角色编辑器
    // `SubagentRolesCard`（同文件 `:3039-3042` 只对 claude/opencode/codex/omp 渲染）；
    // ② 该编辑器 `modelOptions` 的尾支是 `['inherit']`（**不是** omp 目录）——
    // 原借款描述两处都不实。
    kimi: W('kimi 无逐角色编辑器这一面：设置页对它渲染 KimiSubagentCard（unified 单卡），SubagentRolesCard 不可达'),
    codex: R,
    opencode: R,
    'omp': R,
    claude: R,
    dsh: W('无逐角色子代理模型能力，设置页不渲染该区'),
    pi: W('Pi 无子代理能力（见 subagentCapabilities）：设置页不渲染逐角色编辑器，不存在落到别家模型源的问题'),
    antigravity: W('agy 无逐角色子代理模型能力（ACP 无该面），设置页不渲染逐角色编辑器'),
    qoder: W('qoder 无逐角色子代理模型能力（ACP 无该面），设置页不渲染逐角色编辑器'),
  },
  'fallback.settingsViewSysPrompt': {
    // 窗口收到 8 行 = 只罩住 `sysPromptHintKey` 的函数体（claude/omp 走**尾支**，体里不具名）。
    // 原窗口 40 行 —— 对抗评审实测：那个宽度必然罩住无关的 `{engine === 'omp' && …}` JSX，
    // 于是把链里任何具名分支整段删掉，探针照样看得到该引擎名、门禁照样绿（假阴性）。
    kimi: R,
    codex: R,
    opencode: R,
    // 尾支 = `engineSystemPromptAppend`（「真追加」文案）。对这两家**成立**：与主进程真值
    // `CONTEXT_SEED_SYSTEM_PROMPT_ENGINES`（见 registry.contextSeedSysPrompt 的 W 行）一致 ——
    // omp 与 claude 都是 `--append-system-prompt`，确是真注入面。
    'omp': W('本引擎刻意不在这条分派链里 —— 尾支「真追加」文案对它成立（omp 走 --append-system-prompt），与 registry.contextSeedSysPrompt 的真值一致'),
    claude: W('同上：claude 有 --append-system-prompt，尾支文案成立'),
    // 尾支对 dsh **不成立** —— dsh 是 contextSeed-only（在 CONTEXT_SEED_SYSTEM_PROMPT_ENGINES 名单内），
    // 而尾支会声称「真系统提示词注入」，即设置页对该引擎撒了谎。
    // 已还清：dsh 显式具名走 engineSystemPromptContextSeed（与主进程真值
    // CONTEXT_SEED_SYSTEM_PROMPT_ENGINES 一致），尾支不再对它声称「真注入面」。
    dsh: R,
    pi: W('本引擎刻意不在这条分派链里 —— 尾支「真追加」文案对 Pi 成立（--append-system-prompt），与 registry.contextSeedSysPrompt 的真值一致'),
    antigravity: W('本引擎刻意不在这条分派链里 —— 尾支「真追加」文案对 agy 成立（_meta.antigravity.systemPrompt.append），与 registry.contextSeedSysPrompt 的真值一致'),
    qoder: R,
  },
  'fallback.raceReadOnlyMode': {
    kimi: R,
    codex: W('走默认分支即为预期（plan 沙箱组）—— 但本面的缺省分支无法与「漏登记」区分，新引擎必须显式表态'),
    opencode: W('同 codex：走默认分支（plan 沙箱组）即为预期'),
    // **本引擎必须具名**（不能走默认）：omp 无 Plan 面（`PLAN_MODE_SUPPORT=false`），
    // 落到默认分支 = 进 plan 沙箱组 → 权限误配。源码里 `readOnlyMode('omp')` 显式返回
    // `{ permissionMode: 'auto', planMode: false }`（与 kimi 组同口径），故本格是 R。
    'omp': R,
    claude: W('同 codex：走默认分支（plan 沙箱组）即为预期'),
    dsh: R,
    pi: R,
    antigravity: W('agy 有 Plan 面，readOnlyMode 的默认分支（plan 沙箱组）即预期；源码不具名是有意走默认'),
    qoder: W('qoder 有 Plan 面，readOnlyMode 的默认分支（plan 沙箱组）即预期；源码不具名是有意走默认'),
  },
  'fallback.engineDefaultEfforts': {
    // 真源 `@shared/engineModelCatalog.engineDefaultEfforts`：只列 codex/claude/omp/pi
    // （pi 显式空表 = 目录未就绪时不展示模型未必支持的七档超集），
    // kimi/opencode/dsh 一律 `return []` —— 它们的档位来自运行时目录
    // （`fallback.engineEffortsFor` 面），落到 [] 是该路径的正确兜底。
    kimi: W('kimi 的档位来自 providers 快照（engineEffortsFor 面），本静态表不列它 → 落到 [] 是该路径的正确兜底'),
    opencode: W('opencode 的档位来自运行时目录（engineEffortsFor 面），本静态表不列它'),
    dsh: W('dsh 的档位来自运行时目录（engineEffortsFor 面），本静态表不列它'),
    codex: R,
    'omp': R,
    claude: R,
    pi: R,
    antigravity: W('agy 的档位来自 ACP thought_level（活会话与目录探针），本静态表不列它 → 落到 [] 是该路径的正确兜底'),
    qoder: W('qoder 的档位来自 ACP configOptions（活会话），本静态表不列它 → 落到 [] 是该路径的正确兜底'),
  },
  'fallback.engineEffortsFor': {
    // 撤诉（已核实并成文）：本函数是**运行时目录型**水合器 —— omp/opencode/dsh 的档位值域
    // 在引擎侧目录里、需按模型拉取；codex/kimi/claude 的档位由各自**静态表 / 快照**提供
    // （rpcHandler 里各自的分支：codex 用 CODEX_EFFORTS + 目录快照、kimi 用 providers、
    // claude 用静态表 CLAUDE_EFFORTS），**不经过本函数** → 返回 undefined 是正确态，非缺项。
    kimi: W('kimi 的档位来自 providers 快照（rpcHandler 的 kimi 分支），不走运行时目录水合'),
    codex: W('codex 的档位来自 CODEX_EFFORTS + 自身目录快照（rpcHandler 的 codex 分支），不走运行时目录水合'),
    opencode: R,
    'omp': R,
    claude: W('claude 的档位来自静态表 CLAUDE_EFFORTS（rpcHandler 的 claude 分支），不走运行时目录水合'),
    dsh: R,
    pi: R,
    antigravity: R, qoder: R,
  },
  'fallback.planStreamsAsText': { kimi: R, codex: R, opencode: R, 'omp': R, claude: R, dsh: R, pi: R, antigravity: R, qoder: R,
  },
  'fallback.trustConsequence': { kimi: R, codex: R, opencode: R, 'omp': R, claude: R, dsh: R, pi: R, antigravity: R, qoder: R,
  },

  // 能力面：**逐引擎都必须表态**（新引擎漏填 = G0 直接红）。
  // 这两面的真伪由 engineCapability.rules 核对，矩阵只保证「引擎被提到」。
  'capability.matrix': { kimi: R, codex: R, opencode: R, 'omp': R, claude: R, dsh: R, pi: R, antigravity: R, qoder: R,
  },
  'capability.consumed': { kimi: R, codex: R, opencode: R, 'omp': R, claude: R, dsh: R, pi: R, antigravity: R, qoder: R,
  },
  'registry.turnSettleQuietMs': { kimi: R, codex: R, opencode: R, 'omp': R, claude: R, dsh: R, pi: R, antigravity: R, qoder: R,
  },
};
