#!/usr/bin/env node
/**
 * check-reuse — 跨端复用守门（防「改两处漏一处」的回抄与越界）。
 *
 * 与 hooks-guard.mjs 同模式：TypeScript AST 扫描、`文件:行` 报错、exit 1、`--selftest`。
 * 挂在既有 `npm run typecheck:web` 链路上（不新增 CI、不动构建配置）。
 *
 * 规则 R1（重复定义 denylist）：
 *   名单内的纯函数（时间/用量/路径/文本格式化）与主进程基础设施（sleep /
 *   handleIpc / readJsonFile / GrantMemory …）**只允许在唯一真源目录定义一次**
 *   （见 SINGLE_SOURCE_ROOTS：src/shared + src/main/util + src/main/infra），
 *   src/main、src/renderer、mobile/src 其余位置再次 `function X` / `const X = () => {}` /
 *   `class X` 一律拦截；测试文件（*.test.ts(x)）不参与，用例里的本地桩无害。
 *   动机：这些符号历史上在两端或两服务各抄一份，改一处漏一处导致行为漂移
 *   （已实证：cronFmt 的 en 分支、QuestionPin 判据、GrantMemory 的 i18n 漂移）。
 *   契约性分叉（两端刻意不同款）走 DIVERGENCE_ALLOWLIST，并在两端源码注释标记。
 *
 * 规则 R2（shared 纯净性）：
 *   src/shared/** 只允许 shared 内部相对依赖（+ 测试的 vitest），
 *   禁止 import react / react-dom / electron / zustand / DOM 与 node 内置，
 *   禁止直接碰 DOM 全局（document/window/localStorage/...）。
 *   动机：shared 是两端共用的非交互层，一旦引入平台依赖就会把双实例 /
 *   Node 专用 API 泄漏给另一端；这条是「只下沉非交互层」的机制兜底。
 *
 *   **已知边界（有意为之，勿"顺手补全"）**：FORBIDDEN_GLOBALS 只列 DOM 专属全局。
 *   定时器（setTimeout/clearTimeout）、Date.now、queueMicrotask 在两端语义一致，
 *   shared 里**允许**使用 —— subagentTranscript 的尾沿节流器与 format 的时间格式化
 *   都依赖它们，加进名单会当场把这两处判违规。fetch / crypto 也不加：它们在本仓
 *   shared 里只作为子串或属性名出现（prefetch、crypto.randomUUID），
 *   按标识符匹配会产生误报。若将来真要收紧，应先给名单加"仅裸标识符调用"的判定。
 *
 * 规则 R4（markdown 渲染唯一壳）：
 *   渲染**模型产出 markdown** 的站点一律走唯一壳（桌面 `components/MdRender.tsx`、
 *   手机 `components/MdBody.tsx`），禁止裸 `<ReactMarkdown` 或自写 `pre:` 覆写。
 *   动机（2026-09-30 根治）：此前「正文被误渲染成代码块」的修复靠各站点自觉接线，
 *   实测 19 个非测试站点里 `MessageItem.tsx` 赛马结果卡完全裸渲染、6 处缺 `pre`、
 *   手机 3 张卡把**未归一**原文喂给 MdFenceScope —— 漏一处破一处且无人拦得住。
 *   豁免只认「显式注释 + 一句话理由」（磁盘文件预览等），防门禁被加豁免架空。
 *
 * 规则 R6（合成 toolCallId 唯一性）：
 *   `tool.upsert` 的 toolCallId 是**消息折叠的唯一认卡键**（`@shared/messageFold` 命中即
 *   就地合并、不比对 turnId —— 跨回合配对是刻意契约）。若用「适配器局部计数器 / 墙钟」
 *   拼 id，适配器代重建（空闲收口 / 崩溃热重启）后局部号重计 → 新卡并进历史旧卡：
 *   2026-10-02 实测事故（用户手机端点压缩，正文没有新卡、几天前的旧卡标题被换成新数据，
 *   原始记录永久丢失）。故禁止在引擎适配器里用 `'<前缀>-' + String(turnId)` /
 *   `'<前缀>-' + Date.now()` 这类形态拼 toolCallId；合成 id 一律走
 *   `toolCard.syntheticCardId(prefix)`（randomUUID，跨代/跨进程唯一）。
 *   引擎原生 id（tool_use_id / callId / item.id）不在此列。
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';

const PKG_ROOT = join(import.meta.dirname, '..');

/** 扫描根（TS/TSX 全量）：桌面主/渲染 + 手机端。 */
const SCAN_ROOTS = ['src', 'mobile/src'];
/** 跨端唯一真源目录（相对仓库根，posix 分隔）。 */
const SHARED_DIR = 'src/shared';
/**
 * R1 允许承载「名单内符号」的唯一实现目录：
 *  - `src/shared`    —— 跨端共用的纯逻辑；
 *  - `src/main/util` / `src/main/infra` —— 主进程侧基础设施（如 sleep / handleIpc /
 *    readJsonFile / GrantMemory）：它们带 node/electron 依赖，进不了 shared，
 *    但同样必须全仓唯一（否则又是「抄一份、改一处漏一处」）。
 * 名单内符号出现在这三处之外即违规。
 */
const SINGLE_SOURCE_ROOTS = ['src/shared', 'src/main/util', 'src/main/infra'];

/**
 * R1 denylist：这些符号的实现只允许出现在 src/shared/。
 * 名单随迁移梯队推进收紧 —— 加名字前先把全部副本切到共享实现。
 */
const REPEAT_DENYLIST = [
  // 子代理卡判据（双端渲染层共用同一份口径，端内不许再写一遍比较）
  'isSummaryRedundantByTranscript',
  // 时间 / 相对时间
  'timeAgo',
  'timeAgoHuman',
  'timeAgoLong',
  'countdown',
  'formatMtime',
  // 路径
  'baseName',
  // 命名工作区显示名 / 空名兜底（真源 @shared/workspaceName；两端弹窗与主进程落库
  // 三处曾各写一份：手机端被钉成首目录名、桌面端与主进程答案不一致）
  'workspaceDisplayName',
  'resolveWorkspaceName',
  // 用量 / 费用 / 数字
  'fmtInt',
  'fmtShort',
  'fmtCost',
  'fmtCostNative',
  'fmtMoney',
  'fmtK',
  'fmtTokens',
  'fmtCtxWindow',
  'fmtBytes',
  'formatFileSize',
  // 时长
  'fmtSeconds',
  'fmtElapsed',
  'fmtElapsedClock',
  'fmtDuration',
  'fmtDurationPadded',
  'fmtDurationShort',
  'fmtDurationUsage',
  'fmtDurationCron',
  'fmtDur',
  'formatElapsed',
  'fmtClock',
  // 图表几何
  'niceCeil',
  'fmtAxis',
  'smoothPath',
  'buildPoints',
  // 文本
  'escapeHtml',
  // 可见性谓词 / 围栏检测（shared 单源化后禁止再抄）
  'hasUnclosedFence',
  // 可见性谓词 / 围栏检测（shared 单源化后禁止再抄）
  'isFenceOnlyText',
  // 可见性谓词 / 围栏检测（shared 单源化后禁止再抄）
  'changesSignature',
  // 可见性谓词 / 围栏检测（shared 单源化后禁止再抄）
  'resolveVisibleChanges',
  // 可见性谓词 / 围栏检测（shared 单源化后禁止再抄）
  'planSignature',
  // 可见性谓词 / 围栏检测（shared 单源化后禁止再抄）
  'latestTurnId',
  // 可见性谓词 / 围栏检测（shared 单源化后禁止再抄）
  'planDismissKey',
  // 可见性谓词 / 围栏检测（shared 单源化后禁止再抄）
  'resolveVisiblePlan',
  // 审批/提问选项分类（shared 单源化）
  'KIND_MAIN',
  // 审批/提问选项分类（shared 单源化）
  'isRejectOption',
  // 审批/提问选项分类（shared 单源化）
  'isRejectKind',
  // 回合流构建 / 折叠 / 工具标签（shared 单源化）
  'buildStream',
  // 回合流构建 / 折叠 / 工具标签（shared 单源化）
  'foldFinishedTurns',
  // 回合流构建 / 折叠 / 工具标签（shared 单源化）
  'hasVisibleActivity',
  // 流尾 Working… 准入与「回合是否仍在途」判据（shared 单源化：双端门控 + 尾行
  // 重绘触发点，端内再抄一份就是「虚假进行态」口径分叉的起点，契约 8）
  'hasInFlightTurn',
  // 流尾 Working… 准入与「回合是否仍在途」判据（shared 单源化：双端门控 + 尾行
  // 重绘触发点，端内再抄一份就是「虚假进行态」口径分叉的起点，契约 8）
  'shouldShowWorkingTail',
  // 回合流构建 / 折叠 / 工具标签（shared 单源化）
  'toolLabel',
  // 代理间消息（SendMessage / ListAgents）行标签与明细的人话化（shared 单源化）
  'agentMessageView',
  'agentMessageDetail',
  // 工具呈现分类 / 活动组 / 快照压缩（真源 @shared/toolPresentation 与 @shared/turnFold；
  // 契约 202/205）。两端的 dispatch、入组资格、组摘要与同签名快照 `×N` 折叠过去各写一份，
  // 正是「ListAgents 变卡片 / 组摘要口径分叉」的起点；端内再抄一份必须被门禁看见。
  'toolPresentationOf',
  'joinsActivityGroup',
  'activityCategoryOf',
  'summarizeActivity',
  'formatActivitySummary',
  'activityLeadKind',
  'isResidentPresentation',
  'isBackgroundTool',
  'hasToolImages',
  'isAgentToolName',
  'snapshotSignature',
  'collapseSnapshotRuns',
  // 引擎档位标签
  'effortLabel',
  // 定时任务「可视化 cron」解析/序列化/摘要/校验（真源 @shared/cronFmt；
  // 手机端同目录薄壳只保留刻意分叉的 fmtEta，勿把其余符号再抄回端内）
  'parseCronToState',
  'parseCronsToState',
  'cronsFromState',
  'cronFromState',
  'describeState',
  'describeCrons',
  'describeCron',
  'describeOnce',
  'sortUniqTimes',
  'validateCronExpr',
  // 吸顶提问胶囊判据（真源 @shared/questionPin；两端调用点只留类型收窄）
  'isPinnableQuestion',
  // 动态工作流卡头计数口径（真源 @shared/workflowOutcome；契约 206 单一真源）。
  // 动机（2026-10-07）：卡头原先在两端各写一遍 `active ? \`${done}/${total}\` : ...`，
  // 而「已落地」分子把 failed/cancelled 一并计入 ⇒ run 结束时失败成员照样进分子，
  // `41/41` 与「已完成」并排读出来就是「41 个全成功」（用户报障）。端内再抄一份
  // 分流判断就是口径分叉的起点，故把判据与分桶一并钉成单源。
  'workflowSummaryRender',
  'workflowOutcomeCounts',
  'workflowOutcomeSegments',
  // 提问气泡边距与实体排版判据（真源 @shared/userBubbleLayout；契约 239/165 双端同源）
  'resolveUserBubbleLayout',
  // 文本截断两种口径（真源 @shared/text；truncate = 前缀 + 已截断字数标注，
  // truncateOneLine = 压空白单行 + 省略号，二者不可互相替代）
  'truncate',
  'truncateOneLine',
  // 主进程基础设施（真源在 src/main/util 或 src/main/infra，见 SINGLE_SOURCE_ROOTS）。
  // 注：`withTimeout` / `findFreePort` 暂不入名单 —— engine 侧（CodexAdapter /
  // OmpAdapter / dsh / opencode）各有 2 份同款副本，待引擎模块收敛到 util/async
  // 与 util/net 后再一并加入。
  'sleep',
  'readJsonFile',
  'handleIpc',
  'summarizeIpcArgs',
  'GrantMemory',
  'isAutoApproveMode',
  // 跨端小口径（真源 @shared/changeStats / highlightLangs / starGlyphs）
  'changeStatCh',
  'starPath',
  'orbitStarPath',
  // 日期小口径（真源 @shared/dates；两端 cron 组件此前各持一份）
  'two',
  'startOfDay',
  'sameDay',
  'defaultOnceAt',
  'rangeMinTs',
  // 文件类型表查表（真源 @shared/fileIconTable；此前两端 + fileBrandLogos 各一份 extOf）
  'extOf',
  'iconSpecFor',
  // 模型名展示归一：剥 `[1M]`/`[262k]` 变体后缀（真源 @shared/modelName；
  // 用量明细展示与 claude 的 claudeModelBaseId 共用同一实现，防止两处漂移）
  'stripModelVariantSuffix',
];

/**
 * R1 allowlist：契约性分叉（两端刻意不同款，**不**收敛）。
 * 每条都要有理由，且端内源码需带「刻意分叉」注释标记。
 */
const DIVERGENCE_ALLOWLIST = [
  {
    symbol: 'fmtEta',
    file: 'src/renderer/src/components/mission/cronNext.ts',
    reason: '桌面定时任务用紧凑款（3m / 2h）',
  },
  {
    symbol: 'fmtEta',
    file: 'mobile/src/components/cron/cronFmt.ts',
    reason: '手机端要用「3分钟」人话款（窄屏可读性）',
  },
];

/**
 * R3：协议投影 parity（canonical ↔ 移动端精简投影）。
 *
 * 移动端 `rpc/protocol.ts` 是 `shared/remote.ts` 的**自持**同构投影：桌面加字段时
 * 移端类型不会报错，字段静默丢失（已实证：`SessionSummary` 缺 `lastMessagePreview`、
 * `SafeSessionMeta` 手写投影不会跟随 `Pick<SessionMeta, N>`）。这条规则把「移端口径
 * 漂移」从静默变成显式：同名导出声明的规范化文本不一致即违规，除非在下表登记理由。
 */
const PARITY_PAIRS = [
  { canonical: 'src/shared/remote.ts', projection: 'mobile/src/rpc/protocol.ts' },
  // 第二条链路：移端 `protocol.ts` **零 import**（刻意的自持 wire 文件，见其文件头），
  // 于是把 `@shared/types` 的公共类型整份手抄了一份通行。实测交集 30 条里 23 条与真源
  // **逐字相同**（纯重复）—— 只认「两文件都声明了」的第一条链路看不到这 30 条，
  // 因为 canonical 侧在 remote.ts 里只是 `import`，不是声明。
  { canonical: 'src/shared/types.ts', projection: 'mobile/src/rpc/protocol.ts' },
];

/**
 * R3 allowlist：已登记的分叉（每条都要有理由）。
 * `debt: true` = 已知债（应当收敛但目前未收敛，属待办而非设计决策）。
 * 2026-09-20 现状：11 条全部字段集一致，差异集中在「移端放宽联合类型」与书写形式；
 * 两条真债见下（移端补齐后可删条目）。
 */
const PARITY_ALLOWLIST = [
  { symbol: 'SessionSummary', debt: true, reason: '移端自持平面投影缺 lastMessagePreview（canonical 有）' },
  { symbol: 'SafeSessionMeta', debt: true, reason: '移端手写投影，canonical 用 Pick<SessionMeta,N> 自动跟随新字段' },
  { symbol: 'PermissionOptionViewLite', reason: '移端放宽 kind: string（canonical 为别名 PermissionOptionViewFull）' },
  { symbol: 'PublicSettings', reason: '字段集一致，仅类型放宽（移端为投影视图）' },
  // ⚠ 本条的豁免是**整体豁免**：R3 对 RemoteMessage 的字段级差异不报警（审核实测：
  // 只给一侧加/删字段，check-reuse 仍 exit 0）。字段一致性实际由**两端类型检查**
  // 兜底（canonical 侧走 tsconfig.node，移端走 mobile/tsconfig.json，任一侧缺失
  // 都会 tsc 报错）—— 故此处仅声明「类型放宽与注释差异」这一**已知**差异，
  // 新增字段请依赖 tsc 而非 R3。
  { symbol: 'RemoteMessage', reason: '类型放宽与注释差异；字段集一致性由两端 tsc 兜底（R3 对本条整体豁免）' },
  { symbol: 'RemoteNotificationItem', reason: '移端放宽 kind: string（canonical 为 NotificationKind 联合）' },
  { symbol: 'RemoteRaceDefaults', reason: '字段集一致，仅类型放宽' },
  { symbol: 'RemoteRaceGroup', reason: '字段集一致，仅类型放宽' },
  { symbol: 'RemoteScreencastPauseReason', reason: '仅书写形式差异（移端无前导 |），语义等价' },
  { symbol: 'RemoteUndoResult', reason: '移端 selections 放宽为 unknown[]（不消费该字段）' },
  { symbol: 'SessionRuntimeView', reason: '字段集一致，仅类型放宽' },

  // ── 第二条链路（@shared/types ⇄ 移端 protocol.ts）的分叉 ──
  // 该链路的 30 条交集里 23 条逐字相同（纯重复，无需登记）；下面 7 条是全部差异，
  // 6 条属「移端把领域类型放宽为 string」的投影视图（与上面若干条同源），1 条是真债。
  { symbol: 'EngineId', pair: 'src/shared/types.ts', reason: '移端放宽为 string（wire 上引擎 id 不参与判别）' },
  { symbol: 'SessionStatus', pair: 'src/shared/types.ts', reason: '仅书写形式差异（移端无前导 |），语义等价' },
  { symbol: 'BrowserActionPreview', pair: 'src/shared/types.ts', reason: '移端把 tier 从 BrowserToolTier 放宽为 string' },
  { symbol: 'ComputerActionPreview', pair: 'src/shared/types.ts', reason: '移端把 tier 从 ComputerToolTier 放宽为 string' },
  { symbol: 'UsageStatsQuery', pair: 'src/shared/types.ts', reason: '移端把 engine 从 EngineId 放宽为 string' },
  { symbol: 'EngineUsageRow', pair: 'src/shared/types.ts', reason: '移端把 engine 从 EngineId 放宽为 string' },
  {
    symbol: 'ModelUsageRow',
    pair: 'src/shared/types.ts',
    debt: true,
    reason: '移端手抄版缺 pricing?: PricingEntry（canonical 有）；手机端 UsageStatsTab 消费该型，补齐前看不到单价明细',
  },
];

/** R2：shared 里禁止出现的模块说明符（精确名 / 前缀）。 */
const FORBIDDEN_MODULE_PREFIXES = ['react', 'react-dom', 'electron', 'zustand', 'node:', '@shared'];
const FORBIDDEN_MODULES = new Set([
  'react',
  'react-dom',
  'react-dom/client',
  'react/jsx-runtime',
  'electron',
  'zustand',
  'fs',
  'path',
  'os',
  'crypto',
  'child_process',
  'url',
  'util',
  'stream',
  'events',
  'buffer',
]);
/** R2：shared 里禁止触碰的 DOM 全局标识符。 */
const FORBIDDEN_GLOBALS = new Set([
  'document',
  'window',
  'localStorage',
  'sessionStorage',
  'navigator',
  'XMLHttpRequest',
  'HTMLElement',
  'HTMLDivElement',
  'getComputedStyle',
]);
/** R2：shared 内被豁免的模块说明符（单测依赖）。 */
const SHARED_IMPORT_ALLOWLIST = new Set(['vitest']);

/**
 * R4：模型 markdown 正文的**唯一渲染壳**。
 *
 * 壳文件自身当然要出现 `<ReactMarkdown`（它就是壳），故按路径豁免自己 ——
 * 这不是「站点豁免」，是「壳定义处」，与下方的理由式豁免性质不同。
 */
const MD_SHELL_FILES = new Set([
  'src/renderer/src/components/MdRender.tsx',
  'mobile/src/components/MdBody.tsx',
]);

/** R4 扫描根（两端渲染层）。 */
const MD_RENDER_ROOTS = ['src/renderer/src/', 'mobile/src/'];

/**
 * R5：「回到底部」悬浮钮的**唯一实现**（两端各一件；桌面 30px 图标钮、手机 36px
 * pop 动画钮 —— 形态刻意不同款，但各自的锚定/皮肤类名只许在这两个文件里出现）。
 *
 * 动机（2026-09-30）：桌面三处（ChatView / BrowserPanel / ComputerPanel）各写了一遍
 * 同一段胶囊（连注释「与对话区同款胶囊样式」都抄了三份），收口为 `BackToBottom`
 * 后本规则把「再抄回去」从静默变显式。判据是该钮特有的锚定三元组
 * `bottom-3` + `left-1/2` + `-translate-x-1/2`（用类名串而非组件名：站点重抄时
 * **不会**叫 BackToBottom，组件名判据对此完全失明）。
 */
const R5_UNIQUE_IMPL = new Set([
  'src/renderer/src/components/BackToBottom.tsx',
  'mobile/src/components/BackToBottom.tsx',
]);

/**
 * R4 理由式豁免：**只认「显式注释 + 一句话理由」**，且以**数据**形式在册。
 *
 * 为什么是数据而非「检测注释就放行」：后者等于给门禁装了个后门 —— 随手加一行标记
 * 就能静默绕过，正是「豁免被架空」的形态。这里反过来：豁免必须在表里登记理由，
 * 且脚本会**验证源码里确有**该标记 + 同一条理由的注释；对不上就报「豁免注释缺失」
 * 并照样失败。于是豁免既可评审、又会随源码漂移自动失效。
 *
 * 当前唯一在册者：手机端磁盘文件预览（渲染用户磁盘上的 .md 原文、非模型产出，
 * 必须逐字节忠实呈现，不得过归一）。
 */
const R4_EXEMPT_MARKER = 'check-reuse R4 豁免';
const R4_EXEMPTIONS = [
  {
    file: 'mobile/src/components/workspace/FilePreviewView.tsx',
    reason: '磁盘文件预览、非模型产出',
  },
];



const FILE_RE = /\.(ts|tsx|js|jsx|mjs|cjs)$/;

function walk(dir, acc) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name === 'out') continue;
    const full = join(dir, name);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) walk(full, acc);
    else if (FILE_RE.test(name)) acc.push(full);
  }
  return acc;
}

function scriptKindOf(file) {
  if (/\.tsx$/.test(file)) return ts.ScriptKind.TSX;
  if (/\.ts$/.test(file)) return ts.ScriptKind.TS;
  if (/\.jsx$/.test(file)) return ts.ScriptKind.JSX;
  return ts.ScriptKind.JS;
}

/** 变量声明是否是「函数定义」（箭头 / 函数表达式）——纯值声明不算重定义。 */
function isFunctionInitializer(init) {
  return ts.isArrowFunction(init) || ts.isFunctionExpression(init);
}

/**
 * 最近一次 checkSources 的 R3 **覆盖面对账**（供 CLI 摘要与 `--parity` 用）。
 *
 * 为什么要有这个数：R3 只比对「配对得上的」声明，配对不上的两侧独有项**既不报也不提**——
 * 实测 `src/shared/remote.ts` ⇄ `mobile/src/rpc/protocol.ts` 一度是 90 ⇄ 144 个导出、
 * 只有 70 个在同名交集里，即 65% 的移端导出在视野之外而无人知道。这个数让覆盖面本身可见。
 */
let parityStats = { compared: 0, groups: [] };

/**
 * 纯函数式规则引擎：输入 [{ path, text }]（path 为仓库根相对 posix 路径），
 * 返回 `文件:行: 说明` 违规数组。CLI 与 --selftest 共用同一实现。
 */
export function checkSources(sources, { requireParityPairs = false } = {}) {
  const violations = [];
  const allowed = (symbol, relPath) =>
    DIVERGENCE_ALLOWLIST.some((e) => e.symbol === symbol && e.file === relPath);

  /** R3 用：成对协议文件的导出声明（relPath → Map<name, { norm, line }>）。 */
  const parityDecls = new Map();

  for (const { path: relPath, text } of sources) {
    const sf = ts.createSourceFile(
      relPath,
      text,
      ts.ScriptTarget.Latest,
      /* setParentNodes */ true,
      scriptKindOf(relPath),
    );
    const at = (node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    const inShared = relPath === SHARED_DIR || relPath.startsWith(`${SHARED_DIR}/`);
    const inSingleSource = SINGLE_SOURCE_ROOTS.some((root) => relPath === root || relPath.startsWith(`${root}/`));
    // 测试文件不参与 R1：用例里写个本地 sleep/stub 不会造成生产侧漂移。
    const isTest = /\.test\.[cm]?[jt]sx?$/.test(relPath);
    const rootsHint = SINGLE_SOURCE_ROOTS.join(' / ');

    // ---- R4 markdown 渲染唯一壳（两端渲染层，排除测试与壳定义处）
    // 走 AST 而非正则：`pre:` 在 TS 里还可能是参数类型标注（`function f(pre: HTMLElement)`，
    // 本仓实有 2 处），正则版会把它们误报成「自写 pre 覆写」。
    const inMdRenderRoot = MD_RENDER_ROOTS.some((root) => relPath.startsWith(root));
    if (inMdRenderRoot && !isTest && !MD_SHELL_FILES.has(relPath)) {
      const exempt = R4_EXEMPTIONS.find((e) => e.file === relPath);
      // 豁免在册的文件：只放行「<ReactMarkdown」这一项，且必须能在源码里找到
      // 标记 + 同一条理由的注释（对不上就报，防止豁免变成无声后门）。
      const exemptOk =
        !!exempt &&
        new RegExp(`${R4_EXEMPT_MARKER}[:：][^\\n]*${exempt.reason.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}`, 'u').test(text);

      const r4visit = (node) => {
        // ① 裸 <ReactMarkdown …> JSX
        if (
          (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
          ts.isIdentifier(node.tagName) &&
          node.tagName.text === 'ReactMarkdown'
        ) {
          const line = at(node);
          if (exempt) {
            if (exemptOk) return;
            violations.push(
              `${relPath}:${line}: R4 豁免注释缺失或理由不符 — ${relPath} 在 R4_EXEMPTIONS 登记为「${exempt.reason}」，` +
                `但源码里找不到「${R4_EXEMPT_MARKER}：${exempt.reason}」注释（豁免必须显式且可评审）`,
            );
            return;
          }
          violations.push(
            `${relPath}:${line}: R4 裸 <ReactMarkdown — 模型正文必须走唯一渲染壳（桌面 MdRender / 手机 MdBody）；` +
              `确需豁免请在 R4_EXEMPTIONS 登记并在源码加「${R4_EXEMPT_MARKER}：<理由>」注释`,
          );
          return;
        }
        // ② 自写 `pre:` 属性（对象字面量键名为 pre 的赋值）
        if (ts.isPropertyAssignment(node)) {
          const nm = node.name;
          const isPreKey =
            (ts.isIdentifier(nm) && nm.text === 'pre') || (ts.isStringLiteral(nm) && nm.text === 'pre');
          if (isPreKey) {
            violations.push(
              `${relPath}:${at(node)}: R4 自写 \`pre:\` 覆写 — 代码块渲染器由壳固定为 MdPre，站点不得覆写`,
            );
          }
        }
        ts.forEachChild(node, r4visit);
      };
      r4visit(sf);
    }

    // ---- R5 「回到底部」悬浮钮唯一实现（常量见模块级 R5_UNIQUE_IMPL）
    const r5visit = (node) => {
      if (ts.isJsxAttribute(node) && node.name.getText(sf) === 'className' && node.initializer && ts.isStringLiteral(node.initializer)) {
        const cls = node.initializer.text;
        if (/\bbottom-3\b/.test(cls) && /\bleft-1\/2\b/.test(cls) && /-translate-x-1\/2/.test(cls) && !R5_UNIQUE_IMPL.has(relPath)) {
          violations.push(
            `${relPath}:${at(node)}: R5 手写「回到底部」胶囊 — 唯一实现在 ` +
              `${[...R5_UNIQUE_IMPL].join(' / ')}（桌面 import { BackToBottom }；手机同目录 BackToBottom），` +
              `锚定与皮肤类名不得在各站点重抄`,
          );
        }
      }
      ts.forEachChild(node, r5visit);
    };
    if (!isTest) r5visit(sf);

    // ---- R6 合成 toolCallId 唯一性（见文件头 R6）
    // 只在引擎适配器目录里判：其它层不产生 tool.upsert 的 id。
    if (relPath.startsWith('src/main/engine/') && !isTest) {
      const r6visit = (node) => {
        if (ts.isPropertyAssignment(node)) {
          const nm = node.name;
          const key = ts.isIdentifier(nm) || ts.isStringLiteral(nm) ? nm.text : undefined;
          if (key === 'toolCallId') {
            const init = node.initializer;
            // 只判「id 本身由局部号/墙钟拼出」，不判合法的兜底实参（如
            // syntheticCardId(`agy-${String(step.step_index ?? this.turnId)}`) —— 局部号
            // 仅作 suffix 兜底，唯一性由 randomUUID 保证）。
            // 判据：模板/拼接的**前缀段**是字符串字面量且随后紧跟局部号/墙钟，
            // 或整个表达式就是 `'前缀' + String(x)` / `'前缀' + Date.now()`。
            const text = init.getText(sf);
            /** `turnId` / `this.turnId` 的裸引用（不含被 ?? / String() 包住的兜底实参）。 */
            const isBareTurnIdRef = (n) =>
              ts.isIdentifier(n) && n.text === 'turnId' ||
              ts.isPropertyAccessExpression(n) && n.getText(sf) === 'this.turnId';
            // 形态 A：模板字面量里**直接**插值 turnId（`call-${turnId}-x` / `${turnId}:${i}`）
            const templateInsertsTurnId =
              ts.isTemplateExpression(init) && init.templateSpans.some((sp) => isBareTurnIdRef(sp.expression));
            // 形态 B：`'prefix' + String(turnId)` / `'prefix' + turnId` 拼接
            const concatLocalTurnId =
              ts.isBinaryExpression(init) &&
              init.operatorToken.kind === ts.SyntaxKind.PlusToken &&
              /['\"]/.test(init.left.getText(sf)) &&
              (isBareTurnIdRef(init.right) ||
                (ts.isCallExpression(init.right) && init.right.arguments.some((a) => isBareTurnIdRef(a))));
            const buildsIdFromLocal = templateInsertsTurnId || concatLocalTurnId;
            // 形态 D：**常量** id（同会话每次压缩都复用同一字符串 → 第二次起并进第一张卡，
            // kimi 的 `kap-compact-turn` 即此形态）。只认「压缩/卡」语义的常量名，
            // 避免把 `toolCallId: evt.callId` 之类的透传误判。
            const constantCardId =
              ts.isStringLiteral(init) && /compact|card/i.test(init.text);
            // 形态 C：墙钟拼接 `'prefix' + Date.now()`（含模板 `${Date.now()}`）
            const usesWallClock =
              (ts.isBinaryExpression(init) &&
                init.operatorToken.kind === ts.SyntaxKind.PlusToken &&
                /Date\.now\(\)/.test(init.right.getText(sf))) ||
              (ts.isTemplateExpression(init) &&
                init.templateSpans.some((sp) => /^Date\.now\(\)$/.test(sp.expression.getText(sf))));
            if (usesWallClock) {
              violations.push(
                `${relPath}:${at(node)}: R6 用墙钟拼 toolCallId — 同毫秒两次会撞号（messageFold 只按 id 认卡，新卡并进旧卡）；` +
                  `请改走 toolCard.syntheticCardId(prefix)`,
              );
            } else if (constantCardId) {
              violations.push(
                `${relPath}:${at(node)}: R6 用常量字符串作 toolCallId — 同一会话每次复用同一 id，` +
                  `第二次起会并进第一张卡（kimi \`kap-compact-turn\` 实证）；请改走 toolCard.syntheticCardId(prefix)`,
              );
            } else if (buildsIdFromLocal) {
              violations.push(
                `${relPath}:${at(node)}: R6 用适配器局部 turnId 拼 toolCallId — 适配器代重建后局部号重计，` +
                  `新卡会并进历史旧卡（2026-10-02 压缩卡事故）；请改走 toolCard.syntheticCardId(prefix)`,
              );
            }
          }
        }
        ts.forEachChild(node, r6visit);
      };
      r6visit(sf);
    }

    // 收集 R3 协议 parity 样本（仅成对文件）：导出声明 + 该文件的「已知名字」集合。
    // 后两者用于前缀配对的安全判定（见 R3 段的 canonKnowsBare）。
    if (PARITY_PAIRS.some((p) => p.canonical === relPath || p.projection === relPath)) {
      const decls = new Map();
      const local = new Set(); // 本文件自己声明的**非导出**名
      const imported = new Set(); // 本文件 import 进来的名字
      for (const st of sf.statements) {
        if (ts.isImportDeclaration(st)) {
          const cl = st.importClause;
          if (!cl) continue;
          if (cl.name) imported.add(cl.name.text);
          if (cl.namedBindings && ts.isNamedImports(cl.namedBindings)) {
            for (const el of cl.namedBindings.elements) imported.add((el.name ?? el.propertyName).text);
          }
          continue;
        }
        const nm = st.name && st.name.text;
        if (!nm) continue;
        const mods = ts.canHaveModifiers(st) ? ts.getModifiers(st) : undefined;
        if (!mods || !mods.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
          local.add(nm);
          continue;
        }
        decls.set(nm, {
          norm: st
            .getText(sf)
            .replace(/\/\*[\s\S]*?\*\//g, '')
            .replace(/\/\/[^\n]*/g, '')
            .replace(/\s+/g, ' ')
            .trim(),
          line: sf.getLineAndCharacterOfPosition(st.getStart(sf)).line + 1,
        });
      }
      parityDecls.set(relPath, { decls, local, imported });
    }

    const visit = (node) => {
      // ---- R1 重复定义
      if (!inSingleSource && !isTest) {
        if (ts.isFunctionDeclaration(node) && node.name && REPEAT_DENYLIST.includes(node.name.text)) {
          if (!allowed(node.name.text, relPath)) {
            violations.push(
              `${relPath}:${at(node)}: R1 重复定义 ${node.name.text}() — 唯一实现必须位于 ${rootsHint}`,
            );
          }
        } else if (ts.isClassDeclaration(node) && node.name && REPEAT_DENYLIST.includes(node.name.text)) {
          if (!allowed(node.name.text, relPath)) {
            violations.push(
              `${relPath}:${at(node)}: R1 重复定义 class ${node.name.text} — 唯一实现必须位于 ${rootsHint}`,
            );
          }
        } else if (ts.isVariableStatement(node)) {
          for (const d of node.declarationList.declarations) {
            if (!ts.isIdentifier(d.name) || !d.initializer) continue;
            if (!REPEAT_DENYLIST.includes(d.name.text)) continue;
            if (!isFunctionInitializer(d.initializer)) continue;
            if (allowed(d.name.text, relPath)) continue;
            violations.push(
              `${relPath}:${at(d)}: R1 重复定义 ${d.name.text}() — 唯一实现必须位于 ${rootsHint}`,
            );
          }
        }
      }

      // ---- R2 shared 纯净性
      if (inShared) {
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
          const spec = node.moduleSpecifier;
          if (spec && ts.isStringLiteral(spec)) {
            const name = spec.text;
            const bare = !name.startsWith('.');
            const forbidden =
              FORBIDDEN_MODULES.has(name) ||
              FORBIDDEN_MODULE_PREFIXES.some((p) => name === p || name.startsWith(`${p}/`));
            if (forbidden) {
              violations.push(`${relPath}:${at(node)}: R2 shared 禁止依赖 \`${name}\`（只允许 shared 内部相对依赖）`);
            } else if (bare && !SHARED_IMPORT_ALLOWLIST.has(name)) {
              violations.push(`${relPath}:${at(node)}: R2 shared 禁止外部依赖 \`${name}\`（只允许 shared 内部相对依赖）`);
            }
          }
        }
        if (ts.isIdentifier(node) && FORBIDDEN_GLOBALS.has(node.text)) {
          const parent = node.parent;
          const isPropertyName =
            (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
            (ts.isPropertyAssignment(parent) && parent.name === node) ||
            (ts.isPropertySignature(parent) && parent.name === node);
          if (!isPropertyName) {
            violations.push(`${relPath}:${at(node)}: R2 shared 禁止直接使用平台全局 \`${node.text}\``);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  // ---- R3 协议投影 parity（canonical 与移端投影的对应声明必须一致）
  parityStats = { compared: 0, groups: [] };
  for (const pair of PARITY_PAIRS) {
    const canonRaw = parityDecls.get(pair.canonical);
    const projRaw = parityDecls.get(pair.projection);
    // 成对文件缺一 = R3 整体静默失效：改名/移走任一文件，这条规则就无声消失还全绿。
    // 只在真实扫描时报（requireParityPairs）—— R1 的合成样本本就不含这两个文件，
    // 而 R3 的合成样本一定含，故各自的 selftest 都不会被误伤。
    if (requireParityPairs && (!canonRaw || !projRaw)) {
      const missing = [!canonRaw && pair.canonical, !projRaw && pair.projection].filter(Boolean);
      violations.push(
        `R3 协议 parity 失效：成对文件缺失 ${missing.join(' / ')}（改名或移走了？）—— 请同步 PARITY_PAIRS，否则此规则只剩空转`,
      );
      continue;
    }
    if (!canonRaw || !projRaw) continue;
    const canon = canonRaw.decls;
    const proj = projRaw.decls;

    /** canonical 是否已经认得这个裸名（自己导出 / 本地声明 / import 进来）。 */
    const canonKnowsBare = (n) => canon.has(n) || canonRaw.local.has(n) || canonRaw.imported.has(n);

    /**
     * 移端名字 → canonical 侧的键。先同名；再吃 canonical 的 `Remote` 前缀变体 —— 但
     * **仅当 canonical 根本不认识这个裸名**时才行。
     *
     * 为什么要前缀配对：canonical 用 `Remote*` 命名，移端把这一族手抄成去前缀的名字
     * （`RemoteUsageStatsQuery` ⇄ `UsageStatsQuery` 等 5 对，实测字段级完全一致）。
     * 只按同名配对的话它们永远进不了比对面 —— canonical 加个字段、手抄副本静静过期，
     * 正是 R3 要防的那类漂移，却在结构上够不着。
     *
     * 为什么必须有"裸名已知"这道闸：canonical 认得的裸名说明 `X` 与 `RemoteX` 是**两个
     * 不同的东西** —— `X` 多是从别的 shared 模块 import 进来的完整类型，`RemoteX` 是它的
     * wire 收窄版（`RemoteBrowserActionPreview = Omit<BrowserActionPreview,'previewImage'>`）。
     * 硬配对会把「移端声明完整版」判成分叉，是假阳性。
     */
    const canonKeyOf = (n) => (canon.has(n) ? n : !canonKnowsBare(n) && canon.has(`Remote${n}`) ? `Remote${n}` : null);
    /** 前缀配对的比较口径：把 `Remote` 前缀当噪音去掉（声明名与嵌套引用都去）。 */
    const dropRemote = (t) => t.replace(/\bRemote(?=[A-Z])/g, '');

    const group = { canonical: pair.canonical, projection: pair.projection, projOnly: [], canonOnly: [], handCopied: [] };
    const pairedKeys = new Set();

    for (const [name, p] of proj) {
      const key = canonKeyOf(name);
      if (key === null) {
        group.projOnly.push(name);
        // 另记一份「canonical 只 import、移端却自己声明」的：这是 R3 够不着的最大一块
        // （实测 21 个），也是最该有人看一眼「是不是该直接 import 共享真源」的。
        if (projRaw && canonRaw.imported.has(name)) group.handCopied.push(name);
        continue;
      }
      pairedKeys.add(key);
      const c = canon.get(key);
      parityStats.compared += 1;
      const same = key === name ? c.norm === p.norm : dropRemote(c.norm) === dropRemote(p.norm);
      if (same) continue;
      // allowlist 的键历来写移端名，前缀配对再补一次 canonical 名的判断。
      // 带 `pair` 的条目**只在它声明的那条链路上生效** —— 同一符号在不同链路上结论可能
      // 相反（`UsageStatsQuery` 相对 remote.ts 一致、相对 @shared/types 是放宽），
      // 不按链路隔离的话一条登记会顺手豁免另一条链路上的真分叉。
      if (PARITY_ALLOWLIST.some((e) => (e.symbol === name || e.symbol === key) && (!e.pair || e.pair === pair.canonical))) continue;
      const via = key === name ? '' : `（canonical 侧叫 ${key}）`;
      violations.push(
        `${pair.projection}:${p.line}: R3 协议投影分叉 ${name}${via} — 与 ${pair.canonical} 的对应声明不一致（新增/改名/改类型）；同步两端或在 PARITY_ALLOWLIST 登记理由`,
      );
    }
    for (const key of canon.keys()) if (!pairedKeys.has(key)) group.canonOnly.push(key);
    group.pairedCount = pairedKeys.size;
    parityStats.groups.push(group);

    // 反向自清洁：已登记的分叉若两端**现已一致**，条目就成了永久豁免（只能进不能出）。
    // 与 i18nParity allowlist 同款反垃圾纪律：一致了就必须删条目。
    for (const entry of PARITY_ALLOWLIST) {
      if (entry.pair && entry.pair !== pair.canonical) continue;
      const key = canonKeyOf(entry.symbol);
      if (key === null) continue;
      const c = canon.get(key);
      const p = proj.get(entry.symbol);
      if (!c || !p) continue;
      const same = key === entry.symbol ? c.norm === p.norm : dropRemote(c.norm) === dropRemote(p.norm);
      if (same) {
        violations.push(
          `${pair.projection}: R3 allowlist 条目已过期：${entry.symbol} 两端现已一致 —— 请从 PARITY_ALLOWLIST 删除该条目（否则它继续豁免未来的新分叉）`,
        );
      }
    }
  }

  return violations;
}

function loadSources() {
  const files = SCAN_ROOTS.flatMap((root) => {
    const abs = join(PKG_ROOT, root);
    try {
      statSync(abs);
    } catch {
      return [];
    }
    return walk(abs, []);
  });
  return files.map((f) => ({
    path: relative(PKG_ROOT, f).replace(/\\/g, '/'),
    text: readFileSync(f, 'utf8'),
  }));
}

/**
 * --dupes：端内重复巡检（**只报不拦**，永远 exit 0）。
 *
 * 动机：R1 是「名单制」守门（先迁移、后入名单），于是「还没入名单的重复」与
 * 「同一端多文件各写一份」长期无人可见 —— 手机端语音输入状态机（4 处、约 1200 行）、
 * 手势内核（3 处）就是这样活下来的。本模式列出「单源目录之外、同名函数/类声明
 * 出现在 ≥2 个文件」的清单，供挑下一批提取目标；不进 typecheck 链路、不阻断编译。
 */
function dupesReport() {
  const declFiles = new Map(); // name → Set<relPath>
  for (const { path: relPath, text } of loadSources()) {
    if (SINGLE_SOURCE_ROOTS.some((root) => relPath === root || relPath.startsWith(`${root}/`))) continue;
    if (/\.test\.[cm]?[jt]sx?$/.test(relPath)) continue;
    const sf = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, false, scriptKindOf(relPath));
    const add = (name) => {
      if (!name) return;
      if (!declFiles.has(name)) declFiles.set(name, new Set());
      declFiles.get(name).add(relPath);
    };
    for (const st of sf.statements) {
      if (ts.isFunctionDeclaration(st) && st.name) add(st.name.text);
      else if (ts.isClassDeclaration(st) && st.name) add(st.name.text);
      else if (ts.isVariableStatement(st)) {
        for (const d of st.declarationList.declarations) {
          if (ts.isIdentifier(d.name) && d.initializer && isFunctionInitializer(d.initializer)) add(d.name.text);
        }
      }
    }
  }
  const rows = [...declFiles.entries()]
    .filter(([, files]) => files.size >= 2)
    .sort((a, b) => b[1].size - a[1].size || a[0].localeCompare(b[0]));
  console.log(`check-reuse --dupes：同名函数/类声明出现在 ≥2 个文件（单源目录与测试文件已排除）共 ${rows.length} 个符号。`);
  for (const [name, files] of rows) {
    console.log(`  ${String(files.size).padStart(2)}×  ${name}`);
    for (const f of [...files].sort()) console.log(`        ${f}`);
  }
  console.log('（只报不拦：如需收敛，先下沉到唯一真源目录，再把符号补进 REPEAT_DENYLIST。）');
}

/**
 * --parity：R3 覆盖面对账（**只报不拦**，永远 exit 0）。
 *
 * 动机：R3 只比对「配对得上的」声明，两侧独有项既不报也不提。实测一度是
 * `src/shared/remote.ts` 90 个导出 ⇄ `mobile/src/rpc/protocol.ts` 144 个，只有 70 个
 * 落在同名交集里 —— 65% 的移端导出在视野之外，而 OK 行只写「已登记 11 条分叉」，
 * 读的人会以为 R3 管着全部。本模式把「比对了几条、跳过了哪些」摊开。
 *
 * 为什么独有项不做硬拦：它们绝大多数是各端**合法自有**的类型（移端视图、worktree 结果、
 * 导出请求等），一刀切会一次报近百条假阳性。要的是让人看一眼「有没有本该共享却各写一份的」。
 */
function parityReport(violations) {
  console.log('check-reuse --parity：R3 协议投影覆盖面对账');
  for (const g of parityStats.groups) {
    console.log(`\n  成对：${g.canonical}  ⇄  ${g.projection}`);
    console.log(`    · 已做字段级比对 ${g.pairedCount} 条（同名 + 安全的 Remote 前缀配对）`);
    console.log(`    · 移端独有（不比对）${g.projOnly.length} 条`);
    for (const n of g.projOnly) console.log(`        + ${n}`);
    console.log(`    · canonical 独有（不比对）${g.canonOnly.length} 条`);
    for (const n of g.canonOnly) console.log(`        - ${n}`);
    if (g.handCopied.length) {
      console.log(`    · ⚠ 其中 canonical 只是 import、移端却自行声明了完整类型 ${g.handCopied.length} 条：`);
      console.log('      （共享真源在别的 @shared 模块里，R3 看不到这条链路 —— 该看的是能不能直接 import 而不是各写一份）');
      for (const n of g.handCopied) console.log(`        ~ ${n}`);
    }
  }
  console.log(`\n  合计字段级比对 ${parityStats.compared} 条。`);
  if (violations.length) {
    console.log(`  ⚠ 当前有 ${violations.length} 条 R3 违例（本模式只报不拦，跑无参模式看是否阻断）：`);
    for (const v of violations) console.log(`      ${v}`);
  }
  console.log('（只报不拦：两侧独有大多是各端合法自有类型 —— 要看的是「本该共享却各写一份」。）');
}

/** --selftest：合成样本断言两条规则真的会拦（不依赖仓库内容）。 */
function selftest() {
  const bad = [
    { path: 'src/renderer/src/components/Fake.tsx', text: 'function fmtDuration(ms: number) { return `${ms}ms`; }\n' },
    { path: 'mobile/src/pages/Fake.ts', text: 'export const baseName = (p: string): string => p;\n' },
    { path: 'src/shared/fake.ts', text: "import react from 'react';\nexport const a = 1;\n" },
    { path: 'src/shared/fake2.ts', text: "import { readFileSync } from 'node:fs';\nexport const b = 2;\n" },
    { path: 'src/shared/fake3.ts', text: 'export function dom(): unknown { return document.body; }\n' },
    // R1 主进程侧：非真源目录里重复定义名单符号（函数 / class 两种形态）
    { path: 'src/main/computer/FakeSleep.ts', text: 'function sleep(ms: number): Promise<void> { return new Promise((r) => setTimeout(r, ms)); }\n' },
    { path: 'src/main/browser/FakeGrant.ts', text: 'export class GrantMemory { has(k: string): boolean { return !!k; } }\n' },
    { path: 'mobile/src/components/FakeTruncate.tsx', text: 'export function truncateOneLine(t: string, m: number): string { return t.slice(0, m); }\n' },
    // 工具呈现分类 / 活动组 / 快照压缩（@shared/toolPresentation、@shared/turnFold）：
    // 端内再写一份同名实现必须报红（函数声明 / 箭头常量 / 泛型函数三种形态）。
    { path: 'mobile/src/components/FakeToolPresentation.tsx', text: "export function toolPresentationOf(m: { toolKind?: string }): string { return m.toolKind === 'execute' ? 'shell' : 'line'; }\n" },
    { path: 'src/renderer/src/components/FakeActivity.ts', text: 'export const summarizeActivity = (xs: readonly unknown[]): number => xs.length;\n' },
    { path: 'src/renderer/src/components/FakeSnapshot.ts', text: 'export function collapseSnapshotRuns<T>(xs: readonly T[]): T[] { return [...xs]; }\n' },
  ];
  const good = [
    { path: 'src/shared/format.ts', text: "import type { X } from './types';\nexport function timeAgo(): string { return ''; }\n" },
    { path: 'src/renderer/src/components/Good.tsx', text: "import { timeAgo } from '@shared/format';\nexport const x = timeAgo();\n" },
    { path: 'mobile/src/components/Good.tsx', text: "import { timeAgo } from '@shared/format';\nexport const y = timeAgo;\n" },
    { path: 'src/shared/allow.ts', text: 'export const effortLabel = (x: string): string => x;\n' },
    { path: 'src/renderer/src/components/mission/cronNext.ts', text: 'export function fmtEta(ms: number): string { return `${ms}`; }\n' },
    // 唯一真源目录（主进程侧 util / infra）—— 名单符号在这里定义合法
    { path: 'src/main/util/fake.ts', text: 'export function sleep(ms: number): Promise<void> { return new Promise((r) => setTimeout(r, ms)); }\n' },
    { path: 'src/main/infra/fake.ts', text: 'export class GrantMemory { clear(): void {} }\n' },
    // 测试文件不参与 R1（用例里的本地桩无害）
    { path: 'src/main/vision/limiter.test.ts', text: 'function sleep(ms: number): Promise<void> { return new Promise((r) => setTimeout(r, ms)); }\n' },
  ];

  const badViolations = checkSources(bad);
  const goodViolations = checkSources(good);
  const failures = [];
  if (badViolations.length !== bad.length) {
    failures.push(`合成违例应命中 ${bad.length} 条，实际 ${badViolations.length} 条：\n${badViolations.join('\n')}`);
  }
  if (goodViolations.length) failures.push(`合成正例不应报错：\n${goodViolations.join('\n')}`);

  // ---- R4 markdown 渲染唯一壳（反例自检：裸 <ReactMarkdown 与自写 pre: 必须报红）
  const r4Bad = [
    // ① 站点裸渲染（正是本次事故里 MessageItem 赛马结果卡的历史形态）
    {
      path: 'src/renderer/src/components/FakeSite.tsx',
      text: 'export const A = () => <ReactMarkdown components={{ a: MdLink }}>{t}</ReactMarkdown>;\n',
    },
    // ② 手机端站点裸渲染
    {
      path: 'mobile/src/components/FakeSite.tsx',
      text: 'export const B = () => <ReactMarkdown>{t}</ReactMarkdown>;\n',
    },
    // ③ 站点自写 pre: 覆写（壳固定 pre，站点不得覆写）
    {
      path: 'src/renderer/src/components/FakePre.tsx',
      text: "export const C = () => <Shell components={{ pre: MdPre }} />;\n",
    },
  ];
  const r4Good = [
    // 壳定义处自身当然要有 <ReactMarkdown 与 pre:（按路径豁免，非站点豁免）
    { path: 'src/renderer/src/components/MdRender.tsx', text: 'export const D = () => <ReactMarkdown components={{ pre: MdPre }}>{s}</ReactMarkdown>;\n' },
    { path: 'mobile/src/components/MdBody.tsx', text: 'export const E = () => <ReactMarkdown components={{ pre: StableMdPre }}>{s}</ReactMarkdown>;\n' },
    // 走壳的站点：只出现 <MdRender / <MdShell，不触发 R4
    { path: 'src/renderer/src/components/GoodSite.tsx', text: 'export const F = () => <MdRender text={t} a={MdLink} />;\n' },
    { path: 'mobile/src/components/GoodSite.tsx', text: 'export const G = () => <MdShell text={t} onOpenFile={f} />;\n' },
    // 测试文件不参与 R4（用例里要直接渲染 ReactMarkdown 校验契约）
    { path: 'src/renderer/src/components/Site.test.tsx', text: 'export const H = () => <ReactMarkdown>{t}</ReactMarkdown>;\n' },
    // TS 参数类型标注里的 `pre:` 不是 R4 目标（本仓实有 2 处，正则版会误报）
    { path: 'src/renderer/src/components/GoodParam.tsx', text: 'function previewLineOf(pre: HTMLElement, node: Node | null): number | null { return null; }\n' },
    // 在册豁免 + 源码里确有标记与同一条理由 → 放行
    {
      path: 'mobile/src/components/workspace/FilePreviewView.tsx',
      text: `// check-reuse R4 豁免：${R4_EXEMPTIONS[0].reason} —— 详见理由\nexport const I = () => <ReactMarkdown>{t}</ReactMarkdown>;\n`,
    },
  ];
  const r4BadViolations = checkSources(r4Bad);
  const r4GoodViolations = checkSources(r4Good);
  if (r4BadViolations.length !== r4Bad.length) {
    failures.push(`R4 合成违例应命中 ${r4Bad.length} 条，实际 ${r4BadViolations.length} 条：\n${r4BadViolations.join('\n')}`);
  }
  if (r4GoodViolations.length) failures.push(`R4 合成正例不应报错：\n${r4GoodViolations.join('\n')}`);

  // R4 豁免的**自我验证**：在册豁免若源码里找不到「标记 + 同一条理由」的注释，
  // 必须报「豁免注释缺失」而不是静默放行 —— 否则豁免表本身成了无声后门。
  const r4ExemptUnmarked = checkSources([
    {
      path: 'mobile/src/components/workspace/FilePreviewView.tsx',
      text: 'export const J = () => <ReactMarkdown>{t}</ReactMarkdown>;\n',
    },
  ]);
  if (r4ExemptUnmarked.length !== 1) {
    failures.push(`R4 在册豁免缺注释应命中 1 条（豁免不可成无声后门），实际 ${r4ExemptUnmarked.length} 条：\n${r4ExemptUnmarked.join('\n')}`);
  }

  // R6 合成 toolCallId 唯一性（反例自检：局部 turnId / 墙钟拼 id 必须报红；正例不误报）
  {
    const r6Bad = [{
      path: 'src/main/engine/__r6bad__/a.ts',
      text: [
        "import { buildToolCard } from '../toolCard';",
        'export function f(turnId: number) {',
        "  buildToolCard({ turnId, toolCallId: 'compact-' + String(turnId) });",
        "  buildToolCard({ turnId, toolCallId: 'compact-' + Date.now() });",
        '  buildToolCard({ turnId, toolCallId: `call-${turnId}-pwsh` });',
        '  buildToolCard({ turnId, toolCallId: `result-${turnId}` });',
        "  buildToolCard({ turnId, toolCallId: 'kap-compact-turn' });",
        '}',
      ].join('\n'),
    }];
    const r6BadViolations = checkSources(r6Bad);
    if (r6BadViolations.length !== 5) {
      failures.push(`R6 合成违例应命中 5 条，实际 ${r6BadViolations.length} 条：\n${r6BadViolations.join('\n')}`);
    }
    const r6Good = [{
      path: 'src/main/engine/__r6good__/b.ts',
      text: [
        "import { buildToolCard, syntheticCardId } from '../toolCard';",
        'export function f(turnId: number, step: any) {',
        "  buildToolCard({ turnId, toolCallId: syntheticCardId('compact') });",
        '  buildToolCard({ turnId, toolCallId: `agy-${String(step.step_index ?? turnId)}` });',
        '  buildToolCard({ turnId, toolCallId: this.compactCardIdFor() });',
        '}',
      ].join('\n'),
    }];
    const r6GoodViolations = checkSources(r6Good);
    if (r6GoodViolations.length) failures.push(`R6 合成正例不应报错：\n${r6GoodViolations.join('\n')}`);
  }
  // R5「回到底部」唯一实现（反例自检：站点重抄那段锚定类名必须报红）
  const r5Bad = [
    {
      path: 'src/renderer/src/components/FakePanel.tsx',
      text: 'export const A = () => <button className="absolute bottom-3 left-1/2 z-10 -translate-x-1/2 rounded-full">x</button>;\n',
    },
  ];
  const r5Good = [
    // 唯一实现在册 → 放行
    {
      path: 'src/renderer/src/components/BackToBottom.tsx',
      text: 'export const B = () => <button className="absolute bottom-3 left-1/2 z-10 -translate-x-1/2 rounded-full">x</button>;\n',
    },
    // 站点走组件（不内联类名）→ 放行
    { path: 'src/renderer/src/components/GoodSite.tsx', text: 'export const C = () => <BackToBottom show onClick={f} />;\n' },
    // 测试文件不参与 R5
    { path: 'src/renderer/src/components/Site.test.tsx', text: 'export const D = () => <button className="absolute bottom-3 left-1/2 -translate-x-1/2">x</button>;\n' },
    // 只有左对齐定位（非本钮，如居中分隔线）→ 不该误伤
    { path: 'src/renderer/src/components/GoodRule.tsx', text: 'export const E = () => <div className="absolute bottom-3 left-1/2 h-px w-5" />;\n' },
  ];
  const r5BadViolations = checkSources(r5Bad);
  const r5GoodViolations = checkSources(r5Good);
  if (r5BadViolations.length !== r5Bad.length) {
    failures.push(`R5 合成违例应命中 ${r5Bad.length} 条，实际 ${r5BadViolations.length} 条：\n${r5BadViolations.join('\n')}`);
  }
  if (r5GoodViolations.length) failures.push(`R5 合成正例不应报错：\n${r5GoodViolations.join('\n')}`);

  // R3 协议投影样本（需成对文件，单独一组）。
  // 第二条链路（@shared/types ⇄ protocol）的文件也得在场，否则 requireParityPairs 的
  // 「缺文件即失效」会替下面每个用例多报一条，把预期数全带偏。
  const TYPES_STUB = { path: 'src/shared/types.ts', text: 'export interface TypesProbe { a: string; }\n' };
  const parityBad = [
    { path: 'src/shared/remote.ts', text: 'export interface RemoteFoo { a: string; }\n' },
    { path: 'mobile/src/rpc/protocol.ts', text: 'export interface RemoteFoo { a: string; b?: number; }\n' },
    TYPES_STUB,
  ];
  const parityGood = [
    { path: 'src/shared/remote.ts', text: 'export interface RemoteFoo { a: string; }\n' },
    // 仅空白 / 换行 / 注释差异 → 规范化后一致，不算分叉
    { path: 'mobile/src/rpc/protocol.ts', text: '/* 移端投影 */\nexport interface RemoteFoo {\n  a: string;\n}\n' },
    TYPES_STUB,
  ];
  const parityBadViolations = checkSources(parityBad, { requireParityPairs: true });
  const parityGoodViolations = checkSources(parityGood, { requireParityPairs: true });
  if (parityBadViolations.length !== 1) {
    failures.push(`R3 合成违例应命中 1 条，实际 ${parityBadViolations.length} 条：\n${parityBadViolations.join('\n')}`);
  }
  if (parityGoodViolations.length) failures.push(`R3 合成正例不应报错：\n${parityGoodViolations.join('\n')}`);

  // R3 缺成对文件：必须报「规则失效」，不能静默跳过（改名/移走会让 R3 空转还全绿）。
  // 注意**只缺一个**：`protocol.ts` 被两条链路共用，少了它会同时废掉两条 → 报 2 条，
  // 那测的就不是「缺一即响」了。这里专缺 remote.ts（只属第一条链路），故预期恰好 1 条。
  const parityMissing = checkSources(
    [
      { path: 'mobile/src/rpc/protocol.ts', text: 'export interface RemoteFoo { a: string; }\n' },
      TYPES_STUB,
    ],
    { requireParityPairs: true },
  );
  if (parityMissing.length !== 1) {
    failures.push(`R3 缺成对文件应命中 1 条（规则失效），实际 ${parityMissing.length} 条：\n${parityMissing.join('\n')}`);
  }
  // R3 allowlist 反垃圾：已登记却已一致 → 条目成了永久豁免，必须报出来要求删条目
  const parityStale = checkSources(
    [
      { path: 'src/shared/remote.ts', text: 'export interface PublicSettings { a: string; }\n' },
      { path: 'mobile/src/rpc/protocol.ts', text: 'export interface PublicSettings { a: string; }\n' },
      TYPES_STUB,
    ],
    { requireParityPairs: true },
  );
  if (parityStale.length !== 1) {
    failures.push(`R3 已一致的在册条目应命中 1 条（反垃圾），实际 ${parityStale.length} 条：\n${parityStale.join('\n')}`);
  }

  // R3 前缀配对：canonical 叫 `RemoteX`、移端手抄成 `X`。只按同名配对的话这一族永远
  // 进不了比对面（仓库里实测有 5 对），所以既要有配对、也要真能拦下分叉。
  const parityPrefixBad = checkSources(
    [
      { path: 'src/shared/remote.ts', text: 'export interface RemoteUsageStatsQuery { a: string; }\n' },
      { path: 'mobile/src/rpc/protocol.ts', text: 'export interface UsageStatsQuery { a: string; b?: number; }\n' },
      TYPES_STUB,
    ],
    { requireParityPairs: true },
  );
  if (parityPrefixBad.length !== 1) {
    failures.push(`R3 前缀配对（RemoteX ⇄ X）分叉应命中 1 条，实际 ${parityPrefixBad.length} 条：\n${parityPrefixBad.join('\n')}`);
  }
  const parityPrefixGood = checkSources(
    [
      { path: 'src/shared/remote.ts', text: 'export interface RemoteUsageStatsQuery { a: string; }\n' },
      { path: 'mobile/src/rpc/protocol.ts', text: 'export interface UsageStatsQuery { a: string; }\n' },
      TYPES_STUB,
    ],
    { requireParityPairs: true },
  );
  if (parityPrefixGood.length) {
    failures.push(`R3 前缀配对正例（内容一致）不应报错：\n${parityPrefixGood.join('\n')}`);
  }
  // 覆盖面对账必须把前缀配对的那条算进「已比对」，否则统计会谎报跳过数
  if (parityStats.compared !== 1) {
    failures.push(`R3 覆盖面对账：前缀配对正例应记「已比对 1 条」，实际 ${parityStats.compared} 条`);
  }
  if (failures.length) {
    console.error('check-reuse --selftest: FAIL');
    for (const f of failures) console.error(`  ${f}`);
    process.exit(1);
  }
  console.log(
    `check-reuse --selftest: OK（R1/R2 ${badViolations.length} 条违例全部命中 / R3 ${parityBadViolations.length} 条分叉命中 + 缺文件 ${parityMissing.length} 条 + 过期条目 ${parityStale.length} 条 + 前缀配对 ${parityPrefixBad.length} 条 / R4 ${r4BadViolations.length} 条裸渲染命中 + 在册豁免缺注释 ${r4ExemptUnmarked.length} 条 / R5 ${r5BadViolations.length} 条手写回底胶囊命中 / R6 5 条合成 toolCallId 违例命中 / 正例 ${good.length + parityGood.length + 1 + r4Good.length + r5Good.length + 3} 条无误报）`,
  );
}

const isMain = process.argv[1] && process.argv[1].endsWith('check-reuse.mjs');
if (isMain) {
  if (process.argv.includes('--selftest')) {
    selftest();
  } else if (process.argv.includes('--dupes')) {
    dupesReport();
  } else if (process.argv.includes('--parity')) {
    // 只报不拦：即便有违例也 exit 0，用来「看一眼覆盖面」而不是当门禁。
    parityReport(checkSources(loadSources(), { requireParityPairs: true }));
  } else {
    const sources = loadSources();
    const violations = checkSources(sources, { requireParityPairs: true });
    if (violations.length) {
      console.error(`check-reuse: 发现 ${violations.length} 处复用违规：`);
      for (const v of violations) console.error(`  ${v}`);
      process.exit(1);
    }
    const parityDebt = PARITY_ALLOWLIST.filter((e) => e.debt).length;
    // 覆盖面进摘要：只写「已登记 N 条分叉」会讓人以为 R3 管着全部声明。
    const skipped = parityStats.groups.reduce((n, g) => n + g.projOnly.length + g.canonOnly.length, 0);
    console.log(
      `check-reuse: OK（${sources.length} 个文件 / R1 ${REPEAT_DENYLIST.length} 个符号 / R2 shared 纯净性 / R3 协议 parity：字段级比对 ${parityStats.compared} 条、两侧独有跳过 ${skipped} 条（--parity 看清单）/ R4 markdown 唯一渲染壳：在册豁免 ${R4_EXEMPTIONS.length} 处 / R5 回底胶囊唯一实现：${R5_UNIQUE_IMPL.size} 处在册 / R6 合成 toolCallId 唯一性 / 已登记 ${PARITY_ALLOWLIST.length} 条分叉，其中已知债 ${parityDebt} 条）`,
    );
  }
}
