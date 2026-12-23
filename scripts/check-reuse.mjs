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

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, posix, relative } from 'node:path';
import ts from 'typescript';

const PKG_ROOT = join(import.meta.dirname, '..');

/** 扫描根（TS/TSX 全量）：桌面主/渲染 + 手机端。 */
const SCAN_ROOTS = ['src', 'mobile/src'];
/** 跨端唯一真源目录（相对仓库根，posix 分隔）。 */
const SHARED_DIR = 'src/shared';
/**
 * R1 允许承载「名单内符号」的唯一实现目录（**只认这三个**）：
 *  - `src/shared`    —— 跨端共用的纯逻辑；
 *  - `src/main/util` / `src/main/infra` —— 主进程侧基础设施（如 sleep / handleIpc /
 *    readJsonFile / GrantMemory）：它们带 node/electron 依赖，进不了 shared，
 *    但同样必须全仓唯一（否则又是「抄一份、改一处漏一处」）。
 * 名单内符号出现在这三处之外即违规。
 *
 * `src/main/platform` **不在这里**（2026-10-30 复核修正）：把整个目录列为真源，等于
 * 让**所有** denylist 符号在该目录内无条件豁免 —— platform 里随便再写一份 sleep /
 * isPathWithin 都不会红，R1 在该目录变成摆设。平台能力的四个叶子符号（进程树 /
 * shell profile / npm 可执行 / PATH 条目）改走 DIVERGENCE_ALLOWLIST 的
 * **symbol + 唯一 file** 精确豁免；同目录的其它文件再定义同名符号照样红。
 */
const SINGLE_SOURCE_ROOTS = ['src/shared', 'src/main/util', 'src/main/infra'];

/**
 * R1 denylist：这些符号的实现只允许出现在 src/shared/。
 * 名单随迁移梯队推进收紧 —— 加名字前先把全部副本切到共享实现。
 */
const REPEAT_DENYLIST = [
  // 会话活跃态 / 宿主赛马聚合 / 家族排序的唯一真源（契约 202：双端与主进程共用，
  // 端内只许做订阅与渲染适配，不得再造相位、签名或排序判据）。
  'resolveSessionActivity',
  // 模型列表加载态与 Antigravity 目标键单一真源（@shared/modelLoading / @shared/antigravity）。
  'isEngineCatalogLoading',
  'resolveModelListLoading',
  'antigravityCatalogTargetKey',
  'isSessionUnreadVisible',
  'summarizeHostRaces',
  'indexRacesByHost',
  'encodeHostRaceStatusSignature',
  'parseHostRaceStatusSignature',
  'collectHostRaceActiveAt',
  'isBackgroundRunning',
  'effectiveSessionRank',
  // 交互（审批/提问卡）生命周期判据的唯一真源 @shared/interactionPolicy：
  // 折叠层、双生命周期内核、远程审批投影、通知、休眠与历史恢复此前各写一份。
  'isBlockingInteraction',
  'survivesTurnEnd',
  'survivesAppRestart',
  'keepsAdapterResident',
  'isDuplicateInteractionSurface',
  'isOpenInteraction',
  // steer 生命周期共享判据（@shared/steerPolicy）：回合末取消/交接、回显落位、
  // 边界 owner 认领与消息形态只允许一份实现；适配器/SessionManager/双端不得再写。
  'isAbortingTurnStopReason',
  'decideSteerOnTurnEnd',
  'shouldHoldAutoDispatchOnTurnEnd',
  'shouldSettleSteeredCommandOnTurnEnd',
  'decideSteerEchoPlacement',
  'claimBoundarySteerOwners',
  'findSteerMorphologyAnomalies',
  // 子代理卡判据（双端渲染层共用同一份口径，端内不许再写一遍比较）
  // Plan 轴闸口的单一真源（契约 338：能力随 dsh agent preset 分档，其余引擎回落矩阵；
  // 端内/适配器里再写一份 `engine === 'dsh' && preset !== 'minimal'` 式的判定即第二份实现）。
  'planModeSupported',
  'planModeEngineSupported',
  // Composer 位置偏好、菜单归属、排序与跨端增量合并（端内只许做渲染适配）。
  'composerPlacementOptions',
  'isComposerPlacementAllowed',
  'isComposerActionSupportedOnPlatform',
  'getComposerDefaultPlacement',
  'normalizeComposerActionOrder',
  'resolveComposerOrderedActions',
  'moveComposerActionInOrder',
  'composerSwarmKind',
  'applySwarmSlashPrefix',
  'resolveComposerActionEngineSupport',
  'formatComposerActionEngineNote',
  'resolveComposerActionAvailability',
  'sanitizeComposerLayout',
  'sanitizeComposerLayoutPatch',
  'migrateLegacyComposerLayout',
  'mergeComposerLayout',
  'resolveComposerMobileActiveShortcuts',
  'isComposerPermissionActive',
  'resolveComposerPlacement',
  'resolveComposerWysiwygZones',
  'resolveComposerWysiwygDropIndex',
  'buildComposerZoneTogglePatch',
  'buildComposerWysiwygDropPatch',
  'estimateBarTextWidthPx',
  'composerPreviewCardWidth',
  'resolveComposerMenuActions',
  'isSummaryRedundantByTranscript',
  // 结果摘要段三处（卡内 / 大窗 / 宿主）同源谓词（副本已清零，契约 202）
  'shouldRenderSubagentResult',
  // 卡级 `ToolCallStatus` → 子代理状态词汇（契约 343 的显式映射归一唯一实现）
  'agentStateOfToolStatus',
  // 切引擎全量档出口判据（主进程硬闸 / 桌面预检 / 手机预检的唯一真源）
  'fullHandoverBlocked',
  'useNativeHandover',
  // 模型目录派生（契约 202：短名 / provider 分组 / 搜索 / 当前值兜底 / 隐藏过滤
  // 的唯一真源在 @shared/modelCatalog；引擎枚举在 @shared/engineModelCatalog）。
  // 此前桌面 race/modelCatalogs.ts 与手机 SessionToolbar 各写一份 modelDisplayLabel，
  // 分组散落 7 处、隐藏字段表 8 处。
  // 注：`modelDisplayLabel` 不入册 —— @shared/engineModelCatalog 保留同名引擎感知
  // 适配器（公开 API 与展示位签名不变），实现委托共享件，不是第二份实现。
  'modelProviderOf',
  'modelProviderLabel',
  'stripProviderPrefix',
  'groupModelOptions',
  'flattenModelGroups',
  'filterModelOptions',
  'shouldShowModelSearch',
  'withCurrent',
  'hiddenModelSlugs',
  'modelOptionsFromWire',
  'resolveModelDisplayParts',
  'summarizeModelProviders',
  'formatSelectedModelLabel',
  'buildEffectiveModelOptions',
  // 引擎枚举 / 档位 / 默认模型 / claude 别名槽位（2026-11-05 从 race/ 收口到
  // @shared/engineModelCatalog；再出现同名副本即第二份实现，契约 202）。
  'enumerateRawEngineModelOptions',
  'enumerateEngineModelOptions',
  'mergeKimiProviderMap',
  'createEngineModelGroupResolver',
  'engineModelEfforts',
  'engineModelDefault',
  'engineModelDefaultEffort',
  'engineModelCatalogKnown',
  'claudeModelOptions',
  'engineDefaultEfforts',
  // 跨端目标默认/覆盖解析与物化（2026-11-30 收口到 @shared/engineTargetDefaults）。
  'clampEffortToSupported',
  'matchCatalogModelEntry',
  'resolveEngineTargetDefaults',
  'normalizeLinkedOverride',
  'materializeTargetOverride',
  // 时间 / 相对时间
  'timeAgo',
  'timeAgoHuman',
  'timeAgoLong',
  'countdown',
  'formatMtime',
  // 路径
  'baseName',
  // 路径身份（真源 src/main/util/pathFlavor + pathIdentity；契约 202）。
  // 词法键/同路径/末段键/物理身份键只允许定义一次；消费者一律 import（旧具名
  // API 如需兼容只留一行 re-export）。
  'pathKeyOf',
  'isSamePath',
  'isPathWithin',
  'pathNameKey',
  'pathIdentityKey',
  'canonicalPathKey',
  'canonicalPathOf',
  'isPathWithinIdentity',
  // 已完全收口的旧具名实现（同批迁移后全仓零副本；再出现即第二套身份键）
  'samePathLoose',
  'remoteFsKey',
  'dirKey',
  'changePathKey',
  'normReal',
  'normalizeHome',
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
  // 行内敏感值掩码与错误证据类型归一（shared 单源化后禁止再抄）
  'maskSensitiveInlineText',
  'normalizeErrorActualType',
  'errorActualTypeOf',
  // 可见性谓词 / 围栏检测（shared 单源化后禁止再抄）
  'hasUnclosedFence',
  // 可见性谓词 / 围栏检测（shared 单源化后禁止再抄）
  'isFenceOnlyText',
  // Markdown 代码块识别与高亮内核（@shared/mdCodeHighlight 单源化后禁止再抄）
  'parseFenceLang',
  'normalizeMdCodeLang',
  'highlightMdCode',
  // 可见性谓词 / 围栏检测（shared 单源化后禁止再抄）
  'changesSignature',
  // 变更 Snooze 的编辑活动与关闭键（双端共用，禁止端内重写）
  'changesEditActivity',
  'changesDismissKey',
  // 文件编辑工具谓词（关闭活动与桌面取数重取共用，禁止端内再抄正则）
  'isEditTool',
  // settle 补拉节奏常量（双端三处消费唯一真源，禁止端内再写第二份）
  'CHANGES_SETTLE_DELAYS_MS',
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
  // 流尾活动组驻留判据（shared 单源化：双端活动组展开 / Working 互斥共用同一份
  // 「永久后继封口」口径；端内另写一份就会出现一处折叠一处展开的状态分叉）
  'hasTailOpenActivityGroup',
  // 思考行「单行同行预览」提取（shared 单源化：双端 ThinkingBlock / 活动窗 CompactRow /
  // ThinkRow 共用同一份「段落首行步进 + 在写短句兜底 + 首行微摘要」口径；端内另写一份
  // 就会出现同一模型同一思考、两端预览文案不同的分叉）
  'thinkingPreview',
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
  // 超时 / 取端口：引擎侧（CodexAdapter / dsh / opencode）的本地副本已全部收敛到
  // util/async（withDeadline）与 util/net（findFreePort），故入名单。`withTimeout`
  // 仍有两份非引擎副本（renderer 的 SkillProposalCard、remote 的 relayDnsDiagnostic），
  // 未全部切换前不入名单（契约 202：加名字前先把全部副本切到共享实现）。
  'sleep',
  'withDeadline',
  'findFreePort',
  // 平台叶子（真源 src/main/platform）：进程树 / shell profile / npm 可执行与
  // PATH 条目只允许一份实现；消费者（killTree / engineCliUpdate / npmGlobal /
  // systemNode）只许 import。`src/main/platform` **不是** SINGLE_SOURCE_ROOTS，
  // 这些符号的真源文件在 DIVERGENCE_ALLOWLIST 里按 symbol + 唯一 file 精确豁免；
  // 同目录的其它文件（或别的符号）再写一份照样违规。
  'killProcessTree',
  'resolveShellProfile',
  'resolveNpmCliJs',
  'pathEntriesFor',
  'resolveCommandOnPath',
  'unwrapPackageShim',
  'resolveCliEntry',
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
  // 赛程电路 HUD 进度秩（真源 @shared/raceRoleState.raceCircuitRank；桌面
  // RaceCircuit / MissionControl 与手机 RacePage 曾各持私有 stageRank/stageIndex，
  // 对 repairing 分别给出 auditing / auditing / building 三种答案）
  'stageRank',
  'stageIndex',
  'raceStageRank',
  'raceCircuitRank',
  // 流渲染管线纯逻辑（真源 @shared/streamItems；端内只许 re-export，禁止再实现）
  'buildRenderItems',
  'streamItemKey',
  'streamItemEqual',
  'renderItemEqual',
  // 目录浏览与项目列表聚合（真源 src/main/fs/browse.ts + @shared/projects；Stage 2 收口后禁止回抄）
  'listRoots',
  'listStart',
  'listDirs',
  'deriveProjects',
  // 权限闸门判据与域白名单（真源 src/main/infra/approvalGate.ts）
  'hostMatchesWhitelist',
  'decideGate',
  'grantKey',
  // 未知 JSON 窄化与字段读取（真源 @shared/jsonNarrow）
  'isPlainRecord',
  'asRecord',

  // 双端卡片 / 定时 / 归档 / 用量纯核（真源 @shared/taskCardViewModel, workflowCardViewModel, cronTargets, archiveModel, usageAggregation）
  'deriveTaskCardViewModel',
  'deriveWorkflowCardViewModel',
  'deriveWorkflowPhaseState',
  'computeLiveElapsedMs',
  'taskTargetIds',
  'isSessionBoundToTask',
  'splitBoundSessionIds',
  'computeRunningCronReconcileDiff',
  'clampArchiveCleanupDays',
  'computeArchiveCleanupCutoff',
  'filterExpiredArchivedSessions',
  'compareArchivedSessions',
  'partitionArchivedGroups',
  'groupArchivedByPosition',
  'deriveTriSelectionState',
  'toggleScopeSelection',
  'resolveUsageRange',
  'computeFreshInputTokens',
  'computeCacheHitPercent',
  'formatCacheHitPercent',
  'nextModelSortState',
  'sortModelUsageRows',
  'stripIpcError',
  'shouldTriggerSendKey',
  // 后台活性四路投影与判据（真源 @shared/backgroundTask / @shared/toolPresentation）
  'projectBackgroundActivity',
  'hasActiveBackgroundWork',
  // 会话活跃/归档/压缩门禁真源（@shared/sessionActivity）
  'isSessionArchiveBlocked',
  'canCompactSession',
  // 双端统计 / 监视卡 / 变更行统计 / 顶栏槽位 / 赛马 ViewModel 与快照同步纯核
  'deriveTurnStatsViewModel',
  'deriveMonitorCardViewModel',
  'countLineDiff',
  'editChangeCounts',
  'buildDesktopRailSlots',
  'buildMobileRailSlots',
  'resolveRaceSurfaceActions',
  'raceViewModelsForSession',
  'activeRaceViewModelForSession',
  'findSessionRaceRole',
  'resolveRaceAdoptRacer',
  'raceViewModelPriorityScore',
  'compareRaceViewModelPriority',
  'isRaceViewModelDismissed',
  'isHostRaceBadgeDismissed',
  'isRaceViewModelHostArchived',
  'isRaceViewModelActive',
  'roleStatusForStageView',
  'raceErrorDismissSignature',
  'resolveRaceStageElapsedMs',
  'resolveTuneDialogRoles',
  'resolveTuneDialogRolePhase',
  'pitRolesForStageView',
  'findRaceRoleViewBySession',
  'resolveRoleLaneElapsedMs',
  'computeRaceViewStaticMeta',
  'buildRaceRoleViewModelFields',
  'classifyRaceSnapshotPush',
  'classifyRaceSnapshotPull',
  'fallbackRemoteGroupToViewModel',
  'deriveWorktreeMergeRail',
  'hasDirtyWorktreeEntries',
  'backgroundKindLabelKey',
  'isHostCancellableXAgentTask',
  'isActiveBackgroundItem',
  'selectPrimaryBackgroundItem',
  'normalizeNativeBackgroundItem',
  'normalizeDerivedBackgroundItem',
  'backgroundRailItemSignature',
  'mergeAskReturnSignature',
  'resolveBackgroundCountsState',
  'resolveBackgroundRailViewState',
];

/**
 * R1 allowlist：契约性分叉（两端刻意不同款，**不**收敛）与「真源不在三根内」的
 * 主进程平台能力叶子。每条都按 symbol + 唯一 file 精确豁免（**不是目录放宽**）。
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
  // 主进程平台能力叶子：真源就在 src/main/platform（带 node/electron 依赖，进不了
  // util/infra）。按「符号 + 唯一文件」登记，platform 目录本身不再整体豁免。
  {
    symbol: 'killProcessTree',
    file: 'src/main/platform/processTree.ts',
    reason: '主进程平台能力叶子（进程树只此一份实现）',
  },
  {
    symbol: 'resolveShellProfile',
    file: 'src/main/platform/shellProfile.ts',
    reason: '主进程平台能力叶子（shell profile 只此一份实现）',
  },
  {
    symbol: 'resolveNpmCliJs',
    file: 'src/main/platform/npmExecutable.ts',
    reason: '主进程平台能力叶子（npm 可执行解析只此一份实现）',
  },
  {
    symbol: 'pathEntriesFor',
    file: 'src/main/platform/processEnv.ts',
    reason: '主进程平台能力叶子（PATH 条目解析只此一份实现）',
  },
  {
    symbol: 'resolveCommandOnPath',
    file: 'src/main/platform/cliExecutable.ts',
    reason: '主进程平台能力叶子（跨引擎 PATH 可执行文件查找只此一份实现）',
  },
  {
    symbol: 'unwrapPackageShim',
    file: 'src/main/platform/cliExecutable.ts',
    reason: '主进程平台能力叶子（标准包管理器 shim 安全解包只此一份实现）',
  },
  {
    symbol: 'resolveCliEntry',
    file: 'src/main/platform/cliExecutable.ts',
    reason: '主进程平台能力叶子（跨引擎 CLI 入口/shim/脚本解析只此一份实现）',
  },
  // 目录浏览只此一份实现（Stage 2 收口到 src/main/fs/browse.ts，禁止在 remote/renderer 再抄）
  {
    symbol: 'listRoots',
    file: 'src/main/fs/browse.ts',
    reason: '主进程目录浏览唯一真源',
  },
  {
    symbol: 'listStart',
    file: 'src/main/fs/browse.ts',
    reason: '主进程目录浏览唯一真源',
  },
  {
    symbol: 'listDirs',
    file: 'src/main/fs/browse.ts',
    reason: '主进程目录浏览唯一真源',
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
 * 2026-10-23 现状：10 条全部字段集一致，差异集中在「移端放宽联合类型」与书写形式；
 * 两条真债见下（移端补齐后可删条目）。赛马 wire 类型已整体改为 @shared 再导出，
 * 原 RemoteRaceGroup / RemoteRaceDefaults 豁免随副本一并删除。
 */
const PARITY_ALLOWLIST = [
  {
    symbol: 'SessionSummary',
    reason: '移端把 engine 放宽为 string；其余字段经 Omit 继承 canonical，新增字段（含 lastMessagePreview）自动跟随',
  },
  {
    symbol: 'SafeSessionMeta',
    reason: '移端把 engine 放宽为 string；其余字段经 Omit 继承 canonical（Pick<SessionMeta,N> 自动跟随新字段）',
  },
  { symbol: 'PermissionOptionViewLite', reason: '移端放宽 kind: string（canonical 为别名 PermissionOptionViewFull）' },
  { symbol: 'PublicSettings', reason: '字段集一致，仅类型放宽（移端为投影视图）' },
  { symbol: 'RemoteNotificationItem', reason: '移端放宽 kind: string（canonical 为 NotificationKind 联合）' },
  {
    symbol: 'RemoteRaceRoleConfig',
    reason: '移端把 engine 放宽为 string（wire 上引擎 id 不参与判别，实测夹具可含 EngineId 联合外的 id）；其余字段经 Omit 继承 canonical，新增字段自动跟随',
  },
  { symbol: 'SessionRuntimeView', reason: '字段集一致，仅类型放宽' },
  {
    symbol: 'RemoteEngineSettingsCatalog',
    pair: 'src/shared/remote.ts',
    reason: '移端把外层映射键从 EngineId 放宽为 string（Partial<Record<string, …>> vs PartialEngineMap），字段集与 canonical 一致',
  },

  // ── 第二条链路（@shared/types ⇄ 移端 protocol.ts）的分叉 ──
  // 绝大部分同形类型已直接从 @shared/* 再导出；以下保留的是「移端把领域类型放宽为 string」的投影视图。
  { symbol: 'EngineId', pair: 'src/shared/types.ts', reason: '移端放宽为 string（wire 上引擎 id 不参与判别）' },
  { symbol: 'BrowserActionPreview', pair: 'src/shared/types.ts', reason: '移端把 tier 从 BrowserToolTier 放宽为 string' },
  { symbol: 'ComputerActionPreview', pair: 'src/shared/types.ts', reason: '移端把 tier 从 ComputerToolTier 放宽为 string' },
  { symbol: 'UsageStatsQuery', pair: 'src/shared/types.ts', reason: '移端把 engine 从 EngineId 放宽为 string' },
  { symbol: 'EngineUsageRow', pair: 'src/shared/types.ts', reason: '移端把 engine 从 EngineId 放宽为 string' },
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
 * 移动端磁盘文件预览已收口进 `mobile/src/components/MdBody.tsx`（`MdFileBody`），
 * 目前全仓无在册站点豁免；如需新增豁免，必须在表里登记理由且源码配齐对应注释。
 */
const R4_EXEMPT_MARKER = 'check-reuse R4 豁免';
const R4_EXEMPTIONS = [];



/**
 * 规则 R7：跨端共享表现层 `src/shared-ui`（与 `src/shared` 平级）。
 *
 * 背景（契约 202）：双端有若干「逐字同构」的纯表现组件。把它们下沉到唯一真源
 * 后，包装器必须只剩「取共享实现 + 注入端内差异」的薄壳 —— 否则会出现
 * 「共享件在、旧实现也在」的半迁移，下一次调参又只改一端。
 *
 * R7-P 纯净性（`src/shared-ui/**` 非测试文件）：
 *   · 裸模块只允许 react / react/jsx-runtime / lucide-react / @shared/*；
 *   · 相对 import 必须解析在 src/shared-ui 内；
 *   · 禁止副作用 import、electron、node 内置、zustand、@/、@test/、@shared-ui 自别名；
 *   · 模块顶层不得有加载期副作用调用（setInterval / fetch / new Audio …）；class
 *     表达式的 static 初始化、extends、装饰器、enum 成员初始化、namespace 体同样
 *     在 import 时求值，一并扫描（函数/方法体不扫）；
 *   · 禁止 DOM 全局（复用 R2 的 FORBIDDEN_GLOBALS）、useT() 调用、fixed+inset-0、
 *     antigravity 字符串、原生 title=。全局禁令只判**值位置**：类型注解、
 *     `forwardRef<HTMLDivElement>`、`typeof process` 在运行时被擦除，不误报。
 *     `globalThis.x` / `globalThis['x']` 与 `const { document } = globalThis`
 *     （含 `const g = globalThis; const { document } = g` 一层别名）同样判红 ——
 *     解构简写的绑定名会被「声明位置」跳过，必须单独识别。
 *   动机：shared-ui 同时被 Electron 渲染层与移动端打包，一旦引入平台依赖/状态库/
 *   端内 i18n，就会把双实例或构建失败泄漏给另一端。
 *
 * R7-D 方向：`src/shared`、`src/main`、`src/preload` 不得 import `@shared-ui`。
 *   依赖方向只能是 renderer/mobile → shared-ui → shared，反向即架构倒置
 *   （主进程没有 React，shared 必须保持非交互）。
 *
 * R7-W 包装器 parity（读取 scripts/shared-ui-registry.json）：
 *   · 每个条目：shared 必须位于 `src/shared-ui/components/` 下、desktop 必须位于
 *     `src/renderer/` 下、mobile 必须位于 `mobile/src/` 下（分层 fail-closed：
 *     否则「注册表说共享件在旧实现文件」就能同时绕过 R7-P 纯净性与半迁移判据）；
 *     三端路径先 posix.normalize，`..` 穿越与测试文件（*.test.* / *.spec.*）一律拒绝；
 *   · 共享文件存在、导出命名导出，桌面/移动包装器存在，且**导出的绑定真的来自
 *     共享模块**（type-only、import 了却导出端内旧实现、namespace 只在注释里出现
 *     都不算）；
 *   · 包装器的**公开导出面**必须单独登记并逐个解析到共享绑定：`publicExports`
 *     把公开别名映射到共享导出名（如 CompactionCard → CompactionCardView），
 *     `defaultExport` 声明 default 指向哪个共享导出。消费点实际 import 的是公开名
 *     与 default；只校验共享导出名时，「共享壳在 + `export const 公开名 = 旧实现`」
 *     或「共享壳在 + `export default 旧实现`」仍能落在预算内静默通过（评审 major）。
 *     公开名/default 一律走 explicitBindings → resolveOrigin，adapter 端允许解析到
 *     真实引用共享值的本地壳；`export *` 既不提供重命名别名也不提供 default，
 *     因此不参与这两类放行；
 *   · `extraExports`（合法转发的纯逻辑符号，如 changeStatCh / orbitStarPath）
 *     不只校验导出名，还校验**绑定来源**：必须是 `@shared/*` 或注册共享文件的
 *     值 import/re-export（允许一层本地纯别名）；同名端内实现一律报红 ——
 *     否则「共享件在 + 端内旧实现」可以直接藏在白名单里（评审 major，契约 202）；
 *   · 包装器自有行/语句/token 不超过预算（默认 40 行/8 语句/260 token，
 *     硬上限 60/12/400，注释与 type-only/declare 语句不计）—— 超预算说明端内还在
 *     维护第二份实现；
 *   · R7-D 反抄：共享组件与包装器的最长公共 token run 超过 copyRunTokens
 *     （默认 40，**条目覆盖值硬上限 60**）即报「包装器内联旧实现」；
 *     覆盖值超硬上限本身即违规，不允许用注册表关掉反抄判据；
 *   · `src/shared-ui/components` 下未登记的 .tsx 报错（提取即登记，禁止裸奔）。
 *
 * R7-C 接线：alias / dedupe / tailwind content / tsconfig paths+include /
 *   各守卫扫描根必须真的接上 shared-ui。alias 按 resolve/join/URL 组合求值后
 *   **精确**比较；tailwind/tsconfig 目标规范化后拒绝 `..` 近似路径；package.json
 *   的 check-reuse 必须是真实模式且整条命令的退出码可传播；run-gates 的 cmd/args
 *   必须精确。结构判据只认**顶层**声明（函数内诱饵数组不算）、重复键一律
 *   fail-closed、coverage 分区 test 必须是单表达式/单 return 的 startsWith 判据。
 *   配置解析失败一律 fail-closed（报错而不是静默通过）—— 否则「接线漏了」会
 *   伪装成「门禁绿了」。
 *
 * v1 已知边界（有意为之，勿"顺手补全"）：R7-W 反抄只做「共享组件 ⇄ 两个包装器」
 * 的成对最长公共 token run，**不做全仓第三文件 K-gram 扫描** —— 后者在 40 万行
 * 存量上既慢又需要一套基线，留待后续梯队。
 *
 * 【规模与拆分】R7 的静态分析 + 自检矩阵刻意做到 fail-closed（每一轮对抗评审都
 * 实证过可绕过形态），代价是本文件从 ~1.1k 行增长到 ~6.1k 行。当前它仍挂在
 * `typecheck:web` 链路上且运行约 3.5s，可接受；但**这不是鼓励继续在单文件里堆规则**：
 * 若 R7 再新增一类判据，或组件数超过 ~10 个，应把 R7-P/D/W/C 与配置求值 helper
 * 拆到 `scripts/shared-ui-guard.mjs`（独立 `--selftest`），check-reuse.mjs 只保留
 * 编排与 R1-R6。拆分时按模块搬迁，不要重写判据。
 */
const SHARED_UI_DIR = 'src/shared-ui';
const SHARED_UI_REGISTRY = 'scripts/shared-ui-registry.json';
const SHARED_UI_ALIAS = '@shared-ui';
const SHARED_UI_ALLOWED_BARE = new Set(['react', 'react/jsx-runtime', 'lucide-react']);
const SHARED_UI_DIRECTION_ROOTS = ['src/shared', 'src/main', 'src/preload'];
const NODE_BUILTINS = new Set([
  'assert', 'buffer', 'child_process', 'cluster', 'console', 'constants', 'crypto',
  'dgram', 'diagnostics_channel', 'dns', 'domain', 'events', 'fs', 'http', 'http2',
  'https', 'inspector', 'module', 'net', 'os', 'path', 'perf_hooks', 'process',
  'punycode', 'querystring', 'readline', 'repl', 'stream', 'string_decoder', 'sys',
  'timers', 'tls', 'trace_events', 'tty', 'url', 'util', 'v8', 'vm', 'wasi',
  'worker_threads', 'zlib',
]);
const SHARED_UI_WRAPPER_BUDGET = { lines: 40, statements: 8, tokens: 260 };
const SHARED_UI_WRAPPER_BUDGET_HARD = { lines: 60, statements: 12, tokens: 400 };
const SHARED_UI_COPY_RUN_DEFAULT = 40;
/** 反抄阈值的条目覆盖上限：注册表不得把判据调成「形同虚设」。 */
const SHARED_UI_COPY_RUN_HARD_MAX = 60;
/**
 * 注册表严格 schema：注册表是门禁输入，未知键必须报错。
 * 早前条目出现 `wrapperBudgets`（拼错）或 `adapter`（死字段）都被静默忽略，
 * 预算随即回落到宽松默认 —— 薄包装器判据被悄悄关掉（评审 major）。
 */
const SHARED_UI_REGISTRY_KEYS = new Set(['version', 'root', 'alias', 'components']);
const SHARED_UI_REGISTRY_ENTRY_KEYS = new Set([
  'name',
  'shared',
  'desktop',
  'mobile',
  'exports',
  // adapter：显式声明某一端是「适配器包装器」（如移动端 PlanetOrbit 的 memo 适配器）。
  // 适配器端仍需值导入并真实引用共享组件，只是允许导出本地 memo 壳；预算与反抄判据
  // 照常生效（见 wrapperReferenceProblems 的 adapterSide 分支）。
  'adapter',
  'wrapperBudget',
  'copyRunTokens',
  // 公开导出面：消费点 import 的名字未必等于共享导出名（CompactionCard →
  // CompactionCardView），default 也完全不由 exports 覆盖。两者必须显式登记，
  // 否则「共享壳在 + 公开名/default 仍是端内旧实现」的半迁移不会被任何判据看到。
  'publicExports',
  'defaultExport',
  // 包装器除了注册组件外还会合法转发少量纯逻辑符号（changeStatCh、
  // orbitStarPath 一类）。必须显式登记，否则「共享件在 + 额外导出端内旧实现」
  // 不会出现在任何判据里（评审 major：R7-W 只枚举 registry 登记名）。
  'extraExports',
]);
/** adapter 只允许这两端；键值是该端适配器职责的中文说明（注册表自解释）。 */
const SHARED_UI_ADAPTER_SIDES = new Set(['desktop', 'mobile']);
const SHARED_UI_WRAPPER_BUDGET_KEYS = ['lines', 'statements', 'tokens'];
/** R7-W 分层：shared / desktop / mobile 三端各自必须落在的目录前缀。 */
const SHARED_UI_SHARED_PREFIX = `${SHARED_UI_DIR}/components/`;
const SHARED_UI_DESKTOP_PREFIX = 'src/renderer/';
const SHARED_UI_MOBILE_PREFIX = 'mobile/src/';

/**
 * R8（赛马读写边界，P2.3 + G-RACE-2）：
 *  1. 桌面/手机 UI 层不得直接 import `RaceGroup` / `RemoteRaceGroup`（含 `import type`，仅 store/投影/rpc 协议除外）；
 *  2. UI 层不得值导入或调用 `isRaceRoleLiveBusy` / `raceCommandAllowed` / `raceAvailableCommands` / `deriveRacePill` / `raceMemberStatus`
 *     （type-only `import type { RaceMemberStatus }` 允许）；
 *  3. 赛马 UI 及两端 store 不得调用宿主交付副作用 `sendRaceResult` / `patchRaceResult`，赛马 UI 不得调用 `announceSystem`，
 *     桌面 `raceStore.ts` 不得保留 `raceAnnounceDone*` / `raceAnnounceEliminated` 等完赛/剔除本地公告；
 *  4. (G-RACE-2a) `src/main/remote/**`（非测试且除 `raceProjection.ts` 唯一包装外）不得直接导入或调用 `buildRaceViewModel`
 *     （必须经 `RaceManager.remoteViewModel()` 或 `raceProjection.toRemoteRaceGroup()`）；
 *  5. (G-RACE-2b) 赛马 UI（`src/renderer/src/components/race/**`、`mobile/src/components/Race*.tsx`、`mobile/src/components/race/**`、
 *     `mobile/src/pages/RacePage.tsx`）不得直接调用 `cancelSession()` 停角色（统一走 `stopRole`）；
 *  6. (G-RACE-2c) 赛马运行/评审/结果 UI 不得散写原始 `preJudgeMode === 'off'|'designate'|'auto'|'suggest'` 等字面量判断
 *     （须走 `@shared/raceSpec` / `@shared/race` / `@shared/raceViewModel`；显式发令/设置/调参配置控件白名单除外）。
 */
const RACE_RAW_GROUP_ALLOWLIST = new Set([
  'src/renderer/src/store/raceStore.ts',
  'mobile/src/store/remoteStore.ts',
  'mobile/src/store/raceSnapshotReducer.ts',
  'mobile/src/store/raceMessageWindow.ts',
  'mobile/src/rpc/protocol.ts',
]);
const RACE_FORBIDDEN_RAW_TYPES = new Set(['RaceGroup', 'RemoteRaceGroup']);
const RACE_FORBIDDEN_DERIVE_CALLS = new Set([
  'isRaceRoleLiveBusy',
  'raceCommandAllowed',
  'raceAvailableCommands',
  'deriveRacePill',
  'raceMemberStatus',
]);
const RACE_FORBIDDEN_HOST_DELIVERY_CALLS = new Set(['sendRaceResult', 'patchRaceResult']);
const RACE_FORBIDDEN_DONE_ANNOUNCE_KEYS = new Set([
  'raceAnnounceDoneDelivered',
  'raceAnnounceDoneDeliveredOverride',
  'raceAnnounceDoneUndelivered',
  'raceAnnounceDoneAborted',
  'raceAnnounceEliminated',
]);
const RACE_PRE_JUDGE_MODE_LITERALS = new Set(['off', 'designate', 'auto', 'suggest']);
const RACE_PRE_JUDGE_CONFIG_UI_ALLOWLIST = new Set([
  'src/renderer/src/components/race/RaceSetup.tsx',
  'src/renderer/src/components/race/RoleTuneDialog.tsx',
  'src/renderer/src/components/SettingsRace.tsx',
  'mobile/src/components/RaceFireSheet.tsx',
  'mobile/src/components/RaceTuneSheet.tsx',
  'mobile/src/components/RaceSettingsPanel.tsx',
]);
const isDesktopRaceUiFile = (p) =>
  p.startsWith('src/renderer/src/components/race/') ||
  p.startsWith('src/renderer/src/components/mission/') ||
  p.startsWith('src/renderer/src/components/sidebar/');
const isMobileRaceUiFile = (p) =>
  /^mobile\/src\/components\/(?:HomeRaceResumeChip|HomeRaceNoticeCard|Race[^/]*)\.[cm]?[jt]sx?$/u.test(p) ||
  p.startsWith('mobile/src/components/race/') ||
  p === 'mobile/src/pages/RacePage.tsx';
const isRaceStopBoundaryUiFile = (p) =>
  p.startsWith('src/renderer/src/components/race/') ||
  /^mobile\/src\/components\/Race[^/]*\.[cm]?[jt]sx?$/u.test(p) ||
  p.startsWith('mobile/src/components/race/') ||
  p === 'mobile/src/pages/RacePage.tsx';
const isRemoteNonProjectionFile = (p) =>
  p.startsWith('src/main/remote/') && p !== 'src/main/remote/raceProjection.ts';
const isRaceUiSurfaceFile = (p) =>
  ((p.startsWith('src/renderer/src/') && !p.startsWith('src/renderer/src/store/')) ||
    (p.startsWith('mobile/src/') && !p.startsWith('mobile/src/store/') && !p.startsWith('mobile/src/rpc/'))) &&
  !RACE_RAW_GROUP_ALLOWLIST.has(p);
const isRaceBoundaryHostCheckFile = (p) =>
  isDesktopRaceUiFile(p) ||
  isMobileRaceUiFile(p) ||
  p === 'src/renderer/src/store/raceStore.ts' ||
  p === 'mobile/src/store/remoteStore.ts' ||
  p === 'mobile/src/store/raceSnapshotReducer.ts' ||
  p === 'mobile/src/store/raceMessageWindow.ts';

function unwrapTsExpr(expr) {
  let cur = expr;
  while (
    cur &&
    (ts.isParenthesizedExpression(cur) ||
      ts.isNonNullExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isTypeAssertionExpression(cur))
  ) {
    cur = cur.expression;
  }
  return cur;
}

function isPreJudgeModeExpr(expr) {
  const e = unwrapTsExpr(expr);
  if (!e) return false;
  if (ts.isIdentifier(e)) return e.text === 'preJudgeMode';
  if (ts.isPropertyAccessExpression(e)) return e.name.text === 'preJudgeMode';
  return false;
}

function preJudgeModeLiteralValue(expr) {
  const e = unwrapTsExpr(expr);
  if (!e) return null;
  if ((ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) && RACE_PRE_JUDGE_MODE_LITERALS.has(e.text)) {
    return e.text;
  }
  return null;
}

/**
 * R7-P：shared-ui 里禁止的 Node 全局。共享表现层同时进移动端打包，
 * process.env / Buffer / __dirname / global / require 一旦在模块顶层或组件里
 * 被求值，移动端（浏览器）会直接抛 ReferenceError。
 */
const SHARED_UI_FORBIDDEN_NODE_GLOBALS = new Set([
  'process',
  'Buffer',
  '__dirname',
  '__filename',
  'global',
  'require',
  // `module.require('electron')` 与 `eval('require')('electron')` 是 require 的等价取模块
  // 形态（评审 minor 实证可绕过）；两者在跨端共享层都没有合法用途。
  'module',
  'eval',
]);

/**
 * R7-P：模块顶层**允许**的纯初始化调用白名单。
 *
 * 只放「入参是常量、无外部可观察副作用」的构造/纯函数：React 的
 * memo/forwardRef/createContext、Object/Array/Math/Number/String/JSON/Intl 一族、
 * 以及 Map/Set/RegExp 等纯容器。setInterval / fetch / new Audio() / addEventListener
 * 这类一律不在名单内 —— 顶层副作用在模块被 import 的瞬间执行，移动端与桌面端
 * 都会各跑一遍，是双实例泄漏与构建期崩溃的常见来源。
 */
const SHARED_UI_PURE_TOPLEVEL_CALLS = new Set([
  'memo',
  'forwardRef',
  'createContext',
  'Object.create',
  'Object.keys',
  'Object.values',
  'Object.entries',
  'Object.fromEntries',
  'Object.getOwnPropertyNames',
  'Object.getOwnPropertyDescriptor',
  'Array.from',
  'Array.isArray',
  'Array.of',
  'String.raw',
  'JSON.parse',
  'JSON.stringify',
  'Symbol',
  'Symbol.for',
  'Symbol.iterator',
  'RegExp',
  'Map',
  'Set',
  'WeakMap',
  'WeakSet',
  'Intl.NumberFormat',
  'Intl.DateTimeFormat',
  'Intl.Collator',
  'Intl.ListFormat',
  'Intl.RelativeTimeFormat',
  'Intl.PluralRules',
  'Number',
  'String',
  'Boolean',
  'BigInt',
  'parseInt',
  'parseFloat',
  'isNaN',
  'isFinite',
]);
/** 这些对象上的方法默认视为纯函数（Math.max / Number.isFinite / Object.freeze …）。 */
const SHARED_UI_PURE_TOPLEVEL_OBJECTS = new Set([
  'Object',
  'Array',
  'Math',
  'Number',
  'String',
  'JSON',
  'Reflect',
  'Intl',
]);

/**
 * 这些静态方法会**改写接收者**（甚至全局对象）。只允许接收者是新建字面量
 * （`Object.freeze({...})` / `Object.assign({}, {...})`）；`Object.freeze(globalThis)`、
 * `Object.defineProperty(globalThis, ...)`、`Reflect.set(globalThis, ...)` 必须在
 * 门禁里报红 —— 它们在模块加载期执行，且会污染双端运行时。
 */
const SHARED_UI_MUTATING_STATIC_METHODS = new Set([
  'Object.freeze',
  'Object.seal',
  'Object.preventExtensions',
  'Object.defineProperty',
  'Object.defineProperties',
  'Object.assign',
  'Object.setPrototypeOf',
  'Reflect.set',
  'Reflect.defineProperty',
  'Reflect.deleteProperty',
  'Reflect.setPrototypeOf',
  'Reflect.apply',
  'Reflect.construct',
]);

/**
 * R7-P：顶层**纯方法链**白名单（Array.prototype / String.prototype 的无副作用方法）。
 *
 * 评审实证：`export const OPTIONS = BASE_OPTIONS.map(...)`、`[...BASE].sort()`、
 * `XS.filter(Boolean)` 都被判成「模块顶层副作用」——它们只是对字面量/纯常量的
 * 派生计算，模块加载时不会触碰外部世界。接收者仍必须是**字面量或顶层字面量常量**
 * （或另一个已放行的纯调用），导入的未知对象不在此列（fail-closed）。
 */
const SHARED_UI_PURE_METHODS = new Set([
  'map',
  'filter',
  'flatMap',
  'reduce',
  'reduceRight',
  'forEach',
  'some',
  'every',
  'find',
  'findIndex',
  'findLast',
  'findLastIndex',
  'slice',
  'concat',
  'flat',
  'join',
  'includes',
  'indexOf',
  'lastIndexOf',
  'at',
  'keys',
  'values',
  'entries',
  'toSorted',
  'toReversed',
  'toSpliced',
  'with',
  'trim',
  'trimStart',
  'trimEnd',
  'toLowerCase',
  'toUpperCase',
  'startsWith',
  'endsWith',
  'split',
  'replace',
  'replaceAll',
  'padStart',
  'padEnd',
  'repeat',
  'charAt',
  'charCodeAt',
  'codePointAt',
  'normalize',
  'toString',
  'toLocaleString',
  'valueOf',
]);
/** 会修改接收者的方法：只允许作用在**新字面量**上（`[...BASE].sort()` 合法）。 */
const SHARED_UI_PURE_MUTATING_METHODS = new Set(['sort', 'reverse', 'fill', 'copyWithin', 'splice']);
/** 会立即调用回调的方法：回调体在模块加载时执行，必须继续扫描。 */
const SHARED_UI_CALLBACK_METHODS = new Set([
  'map',
  'filter',
  'flatMap',
  'reduce',
  'reduceRight',
  'forEach',
  'some',
  'every',
  'find',
  'findIndex',
  'findLast',
  'findLastIndex',
  'sort',
  'toSorted',
]);
/** 可作为纯回调直接传入的全局函数（`filter(Boolean)`）。 */
const SHARED_UI_PURE_CALLBACKS = new Set(['Boolean', 'Number', 'String']);

/** R7-C 必须接线的文件（相对仓库根）。缺文件即 fail-closed。 */
const SHARED_UI_WIRING_FILES = [
  'electron.vite.config.ts',
  'mobile/vite.config.ts',
  'vitest.config.ts',
  'tailwind.config.js',
  'mobile/tailwind.config.ts',
  'tsconfig.web.json',
  'mobile/tsconfig.json',
  'scripts/hooks-guard.mjs',
  'scripts/ui-guard.mjs',
  'scripts/coverage-guard.mjs',
  'scripts/mobile-guard.mjs',
  'test/fadeMasks.parity.test.ts',
  // 门禁自身的接线：把 check-reuse 从 typecheck:web 摘掉 / 把 reuse:selftest 从
  // ci-static 摘掉，都会让「真实门禁」或「门禁自检」静默消失而其余检查全绿。
  'package.json',
  'scripts/run-gates.mjs',
  // 门禁自身的扫描根：把 SCAN_ROOTS 收窄到只扫 renderer/mobile，R7-P 就不再
  // 扫描 src/shared-ui，而其余接线/注册表检查仍全绿（评审 major）。
  'scripts/check-reuse.mjs',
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
  let expr = init;
  while (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr)) {
    expr = expr.expression;
  }
  return ts.isArrowFunction(expr) || ts.isFunctionExpression(expr);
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
export function checkSources(sources, { requireParityPairs = false, r4Exemptions = R4_EXEMPTIONS } = {}) {
  const violations = [];
  const allowed = (symbol, relPath) =>
    DIVERGENCE_ALLOWLIST.some((e) => e.symbol === symbol && e.file === relPath);

  const sourcesByPath = new Map(sources.map((s) => [s.path, s.text]));
  const parsedParityCache = new Map();
  const resolveParityTarget = (fromPath, spec) => {
    const base = resolveModuleTarget(fromPath, spec);
    if (!base) return null;
    for (const cand of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`]) {
      if (sourcesByPath.has(cand)) return cand;
    }
    return null;
  };
  const extractFileParityInfo = (filePath, sfText, preParsedSf) => {
    const cached = parsedParityCache.get(filePath);
    if (cached) return cached;
    const sf =
      preParsedSf ??
      ts.createSourceFile(filePath, sfText, ts.ScriptTarget.Latest, /* setParentNodes */ true, scriptKindOf(filePath));
    const decls = new Map();
    const local = new Set();
    const imported = new Set();
    const reexports = [];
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
      if (ts.isExportDeclaration(st) && st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier)) {
        reexports.push({
          spec: st.moduleSpecifier.text,
          names:
            st.exportClause && ts.isNamedExports(st.exportClause)
              ? st.exportClause.elements.map((el) => ({ orig: (el.propertyName ?? el.name).text, alias: el.name.text }))
              : null,
        });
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
    const info = { decls, local, imported, reexports };
    parsedParityCache.set(filePath, info);
    return info;
  };
  const collectRecursiveParityInfo = (filePath, visited = new Set()) => {
    if (visited.has(filePath)) return { decls: new Map(), local: new Set(), imported: new Set() };
    visited.add(filePath);
    const text = sourcesByPath.get(filePath);
    if (text == null) return { decls: new Map(), local: new Set(), imported: new Set() };
    const own = extractFileParityInfo(filePath, text);
    const decls = new Map(own.decls);
    const local = new Set(own.local);
    const imported = new Set(own.imported);
    for (const re of own.reexports) {
      // Only traverse star barrel domain re-exports (`export * from './domain/...'`), so domain splits
      // keep R3 parity intact without unexpectedly changing pre-existing cross-module `export *` in remote.ts.
      if (re.names !== null || !re.spec.startsWith('./domain/')) continue;
      const target = resolveParityTarget(filePath, re.spec);
      if (!target) continue;
      const child = collectRecursiveParityInfo(target, visited);
      for (const [k, v] of child.decls) if (!decls.has(k)) decls.set(k, v);
      for (const l of child.local) local.add(l);
      for (const imp of child.imported) imported.add(imp);
    }
    return { decls, local, imported };
  };

  /** R3 用：成对协议文件的导出声明（relPath → Map<name, { norm, line }>）。 */
  const parityDecls = new Map();
  const r1Declarations = new Map();
  const r1Reported = new Set();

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
    const inSharedUi = relPath === SHARED_UI_DIR || relPath.startsWith(`${SHARED_UI_DIR}/`);
    const inSharedUiDirectionRoot = SHARED_UI_DIRECTION_ROOTS.some(
      (root) => relPath === root || relPath.startsWith(`${root}/`),
    );
    const inSingleSource = SINGLE_SOURCE_ROOTS.some((root) => relPath === root || relPath.startsWith(`${root}/`));
    // 测试文件不参与 R1：用例里写个本地 sleep/stub 不会造成生产侧漂移。
    const isTest = /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(relPath);
    const rootsHint = SINGLE_SOURCE_ROOTS.join(' / ');
    const functionDeclCounts = new Map();
    for (const st of sf.statements) {
      if (ts.isFunctionDeclaration(st) && st.name) functionDeclCounts.set(st.name.text, (functionDeclCounts.get(st.name.text) ?? 0) + 1);
    }
    const overloadNames = new Set(
      [...functionDeclCounts].filter(([, count]) => count > 1).map(([name]) => name),
    );

    for (const st of (isTest ? [] : sf.statements)) {
      const names = [];
      if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name) names.push(st.name.text);
      else if (ts.isVariableStatement(st)) {
        for (const d of st.declarationList.declarations) {
          if (ts.isIdentifier(d.name) && d.initializer && isFunctionInitializer(d.initializer)) names.push(d.name.text);
        }
      }
      for (const name of names) {
        if (!REPEAT_DENYLIST.includes(name)) continue;
        const paths = r1Declarations.get(name) ?? new Map();
        paths.set(relPath, sf.getLineAndCharacterOfPosition(st.getStart(sf)).line + 1);
        r1Declarations.set(name, paths);
      }
    }

    // ---- R4 markdown 渲染唯一壳（两端渲染层，排除测试与壳定义处）
    // 走 AST 而非正则：`pre:` 在 TS 里还可能是参数类型标注（`function f(pre: HTMLElement)`，
    // 本仓实有 2 处），正则版会把它们误报成「自写 pre 覆写」。
    const inMdRenderRoot = MD_RENDER_ROOTS.some((root) => relPath.startsWith(root));
    if (inMdRenderRoot && !isTest && !MD_SHELL_FILES.has(relPath)) {
      const exempt = r4Exemptions.find((e) => e.file === relPath);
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

    // ---- R8 赛马读写边界（P2.3 + G-RACE-2）
    if (
      !isTest &&
      (isRaceUiSurfaceFile(relPath) ||
        isRaceBoundaryHostCheckFile(relPath) ||
        isRemoteNonProjectionFile(relPath) ||
        isRaceStopBoundaryUiFile(relPath) ||
        relPath.startsWith(`${SHARED_UI_DIR}/`))
    ) {
      const checkUiBoundary = isRaceUiSurfaceFile(relPath);
      const checkRaceHostSide = isRaceBoundaryHostCheckFile(relPath);
      const isStrictRaceUi = isDesktopRaceUiFile(relPath) || isMobileRaceUiFile(relPath);
      const isRaceStore = relPath === 'src/renderer/src/store/raceStore.ts';
      const isRemoteBuildGuard = isRemoteNonProjectionFile(relPath);
      const checkCancelSession = isRaceStopBoundaryUiFile(relPath);
      const checkPreJudgeModeScatter =
        (checkUiBoundary || relPath.startsWith(`${SHARED_UI_DIR}/`)) && !RACE_PRE_JUDGE_CONFIG_UI_ALLOWLIST.has(relPath);
      const r8visit = (node) => {
        if ((checkUiBoundary || isRemoteBuildGuard) && ts.isImportDeclaration(node)) {
          const cl = node.importClause;
          if (cl?.namedBindings && ts.isNamedImports(cl.namedBindings)) {
            for (const el of cl.namedBindings.elements) {
              const orig = (el.propertyName ?? el.name).text;
              if (checkUiBoundary && RACE_FORBIDDEN_RAW_TYPES.has(orig)) {
                violations.push(
                  `${relPath}:${at(el)}: R8 赛马 UI 层禁止直接导入 \`${orig}\` — 请只消费权威只读投影 \`RaceViewModel\``,
                );
              } else if (checkUiBoundary && !cl.isTypeOnly && !el.isTypeOnly && RACE_FORBIDDEN_DERIVE_CALLS.has(orig)) {
                violations.push(
                  `${relPath}:${at(el)}: R8 赛马 UI 层禁止值导入端外状态派生函数 \`${orig}\` — 请直接读 \`RaceViewModel\` 与 \`resolveRaceSurfaceActions\``,
                );
              } else if (isRemoteBuildGuard && !cl.isTypeOnly && !el.isTypeOnly && orig === 'buildRaceViewModel') {
                violations.push(
                  `${relPath}:${at(el)}: R8 远程层禁止直接导入 \`buildRaceViewModel\` — 请经 \`RaceManager.remoteViewModel()\` 或 \`raceProjection.toRemoteRaceGroup()\` 获取投影`,
                );
              }
            }
          }
        }
        if (ts.isCallExpression(node)) {
          const fnName = ts.isIdentifier(node.expression)
            ? node.expression.text
            : ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.name)
              ? node.expression.name.text
              : null;
          if (fnName) {
            if (checkUiBoundary && RACE_FORBIDDEN_DERIVE_CALLS.has(fnName)) {
              violations.push(
                `${relPath}:${at(node)}: R8 赛马 UI 层禁止调用 \`${fnName}()\` 重算赛马状态 — 状态真源在主进程 RaceViewModel`,
              );
            }
            if (checkRaceHostSide && RACE_FORBIDDEN_HOST_DELIVERY_CALLS.has(fnName)) {
              violations.push(
                `${relPath}:${at(node)}: R8 赛马 UI/Store 禁止调用宿主交付动作 \`${fnName}()\` — 成果交付与翻案统一收口在主进程 RaceManager`,
              );
            }
            if (isStrictRaceUi && fnName === 'announceSystem') {
              violations.push(
                `${relPath}:${at(node)}: R8 赛马 UI 组件禁止调用 \`announceSystem()\` — 赛马完赛/剔除宿主公告由主进程发射`,
              );
            }
            if (isRemoteBuildGuard && fnName === 'buildRaceViewModel') {
              violations.push(
                `${relPath}:${at(node)}: R8 远程层禁止直接调用 \`buildRaceViewModel()\` — 请经 \`RaceManager.remoteViewModel()\` 或 \`raceProjection.toRemoteRaceGroup()\` 获取投影`,
              );
            }
            if (checkCancelSession && fnName === 'cancelSession') {
              violations.push(
                `${relPath}:${at(node)}: R8 赛马 UI 组件禁止调用 \`cancelSession()\` — 请统一调用 \`stopRole(role)\`（IPC.raceStopRole / race.stopRole）`,
              );
            }
          }
          if (
            checkPreJudgeModeScatter &&
            ts.isPropertyAccessExpression(node.expression) &&
            node.expression.name.text === 'includes' &&
            node.arguments.length >= 1 &&
            isPreJudgeModeExpr(node.arguments[0])
          ) {
            const arr = unwrapTsExpr(node.expression.expression);
            if (arr && ts.isArrayLiteralExpression(arr) && arr.elements.some((el) => preJudgeModeLiteralValue(el))) {
              violations.push(
                `${relPath}:${at(node)}: R8 赛马 UI 层禁止散写原始 \`preJudgeMode\` 模式判断 — 请统一使用 \`@shared/raceSpec\` 或 \`RaceViewModel\``,
              );
            }
          }
        }
        if (checkPreJudgeModeScatter && ts.isBinaryExpression(node)) {
          const op = node.operatorToken.kind;
          if (
            op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
            op === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
            op === ts.SyntaxKind.EqualsEqualsToken ||
            op === ts.SyntaxKind.ExclamationEqualsToken
          ) {
            if (
              (isPreJudgeModeExpr(node.left) && preJudgeModeLiteralValue(node.right)) ||
              (preJudgeModeLiteralValue(node.left) && isPreJudgeModeExpr(node.right))
            ) {
              violations.push(
                `${relPath}:${at(node)}: R8 赛马 UI 层禁止散写原始 \`preJudgeMode\` 模式判断 — 请统一使用 \`@shared/raceSpec\` 或 \`RaceViewModel\``,
              );
            }
          }
        }
        if (checkPreJudgeModeScatter && ts.isSwitchStatement(node) && isPreJudgeModeExpr(node.expression)) {
          const hasModeCase = node.caseBlock.clauses.some(
            (cl) => ts.isCaseClause(cl) && Boolean(preJudgeModeLiteralValue(cl.expression)),
          );
          if (hasModeCase) {
            violations.push(
              `${relPath}:${at(node)}: R8 赛马 UI 层禁止散写原始 \`preJudgeMode\` 模式判断 — 请统一使用 \`@shared/raceSpec\` 或 \`RaceViewModel\``,
            );
          }
        }
        if (isRaceStore && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))) {
          if (RACE_FORBIDDEN_DONE_ANNOUNCE_KEYS.has(node.text)) {
            violations.push(
              `${relPath}:${at(node)}: R8 桌面 raceStore 禁止保留完赛/剔除本地公告键 \`${node.text}\` — 该公告已收权主进程`,
            );
          }
        }
        ts.forEachChild(node, r8visit);
      };
      r8visit(sf);
    }

    // 收集 R3 协议 parity 样本（仅成对文件）：递归跟随相对 re-export 导出声明 + 「已知名字」集合。
    if (PARITY_PAIRS.some((p) => p.canonical === relPath || p.projection === relPath)) {
      parityDecls.set(relPath, collectRecursiveParityInfo(relPath));
    }

    const visit = (node) => {
      // ---- R7-P shared-ui 纯净性（非测试文件；fixtures 也算，必须同样纯）
      if (inSharedUi && !isTest) {
        const mod = moduleSpecifierOf(node);
        if (mod) {
          if (mod.sideEffect) {
            violations.push(
              `${relPath}:${at(node)}: R7-P shared-ui 禁止副作用 import \`${mod.spec}\`（只允许显式命名/默认导入）`,
            );
          }
          const bare = !mod.spec.startsWith('.');
          if (bare) {
            if (!sharedUiBareAllowed(mod.spec)) {
              violations.push(
                `${relPath}:${at(node)}: R7-P shared-ui 禁止依赖 \`${mod.spec}\`（${sharedUiBareReason(mod.spec)}）`,
              );
            }
          } else {
            const target = resolveModuleTarget(relPath, mod.spec);
            if (!target || !(target === SHARED_UI_DIR || target.startsWith(`${SHARED_UI_DIR}/`))) {
              violations.push(
                `${relPath}:${at(node)}: R7-P shared-ui 相对导入 \`${mod.spec}\` 解析到 ${target ?? '(越出仓库根)'}，必须留在 ${SHARED_UI_DIR}/ 内`,
              );
            } else if (
              /(?:^|\/)__fixtures__(?:\/|$)/u.test(target) ||
              /(?:^|\/)[^/]*\.(?:test|spec)(?:\.[cm]?[jt]sx?)?$/u.test(target)
            ) {
              // 非测试文件不得相对导入测试/夹具：测试文件被 R7-P 整体豁免纯净性扫描，
              // 一旦被生产组件传递导入，electron/node 依赖就会随移动端产物一起打包。
              violations.push(
                `${relPath}:${at(node)}: R7-P shared-ui 非测试文件禁止相对导入测试/夹具 \`${mod.spec}\`（${target}；测试文件不参与纯净性扫描）`,
              );
            }
          }
        }
        if (ts.isIdentifier(node) && FORBIDDEN_GLOBALS.has(node.text) && !isTypePosition(node)) {
          if (!isDeclarationOrBindingName(node) && !isShadowedByLocalBinding(node, node.text)) {
            violations.push(`${relPath}:${at(node)}: R7-P shared-ui 禁止直接使用平台全局 \`${node.text}\``);
          }
        }
        // Node 全局：共享表现层同时进移动端浏览器打包，process.env / Buffer /
        // __dirname / global / require 一旦被求值就是 ReferenceError。
        if (ts.isIdentifier(node) && SHARED_UI_FORBIDDEN_NODE_GLOBALS.has(node.text) && !isTypePosition(node)) {
          if (!isDeclarationOrBindingName(node) && !isShadowedByLocalBinding(node, node.text)) {
            violations.push(
              `${relPath}:${at(node)}: R7-P shared-ui 禁止使用 Node 全局 \`${node.text}\`（移动端无此全局）`,
            );
          }
        }
        // `globalThis` 本身一律禁止（值位置）：属性/方括号/别名/解构/rest/spread
        // 任何形态都从同一个全局对象出发，逐形态识别永远补不完（评审多轮实证：
        // `const g = globalThis; g.document`、`const g = {...globalThis}`、
        // `const { ...g } = globalThis` 都能绕过）。类型位置（`typeof globalThis`）
        // 在运行时被擦除，豁免。
        if (
          ts.isIdentifier(node) &&
          node.text === 'globalThis' &&
          !isTypePosition(node) &&
          !isDeclarationOrBindingName(node)
        ) {
          violations.push(
            `${relPath}:${at(node)}: R7-P shared-ui 禁止使用 \`globalThis\`（跨端共享层不得触碰平台/Node 全局）`,
          );
        }
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'useT') {
          violations.push(
            `${relPath}:${at(node)}: R7-P shared-ui 禁止 useT()（i18n 文案必须由包装器以 labels/props 注入）`,
          );
        }
        if (
          ts.isStringLiteral(node) ||
          ts.isNoSubstitutionTemplateLiteral(node) ||
          ts.isTemplateHead(node) ||
          ts.isTemplateMiddle(node) ||
          ts.isTemplateTail(node)
        ) {
          const text = node.text;
          if (/\bfixed\b/.test(text) && /\binset-0\b/.test(text)) {
            violations.push(
              `${relPath}:${at(node)}: R7-P shared-ui 禁止 fixed + inset-0（共享组件不得自持视口级遮罩，交给调用端 Portal）`,
            );
          }
          if (/antigravity/i.test(text)) {
            violations.push(`${relPath}:${at(node)}: R7-P shared-ui 禁止引擎字面量/已退役字符串`);
          }
        }
        if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
          for (const attr of node.attributes.properties) {
            if (ts.isJsxAttribute(attr) && attr.name.getText(sf) === 'title') {
              violations.push(
                `${relPath}:${at(attr)}: R7-P shared-ui 禁止原生 title=（悬浮提示由调用端用端内 Tip 包裹）`,
              );
            }
          }
        }
      }

      // ---- R7-D 依赖方向：shared / main / preload 不得反向依赖 shared-ui
      // 不能只看 `@shared-ui` 前缀：相对路径 `../shared-ui/...` 与
      // `@shared/../shared-ui/...` 都能解析回共享层。统一解析 + 规范化后再判目标。
      if (inSharedUiDirectionRoot) {
        const mod = moduleSpecifierOf(node);
        if (mod) {
          const target = resolveModuleTarget(relPath, mod.spec);
          const pointsAtSharedUi = !!target && (target === SHARED_UI_DIR || target.startsWith(`${SHARED_UI_DIR}/`));
          if (pointsAtSharedUi) {
            violations.push(
              `${relPath}:${at(node)}: R7-D 依赖方向倒置 — ${relPath} 不得 import \`${mod.spec}\`（只能是 renderer/mobile → shared-ui → shared）`,
            );
          }
        }
      }

      // ---- R1 重复定义
      if (!inSingleSource && !isTest) {
        if (ts.isFunctionDeclaration(node) && node.name && node.body && !overloadNames.has(node.name.text) && REPEAT_DENYLIST.includes(node.name.text)) {
          const key = `${relPath}|${node.name.text}`;
          if (!allowed(node.name.text, relPath) && !r1Reported.has(key)) {
            r1Reported.add(key);
            violations.push(
              `${relPath}:${at(node)}: R1 重复定义 ${node.name.text}() — 唯一实现必须位于 ${rootsHint}`,
            );
          }
        } else if (ts.isClassDeclaration(node) && node.name && REPEAT_DENYLIST.includes(node.name.text)) {
          const key = `${relPath}|${node.name.text}`;
          if (!allowed(node.name.text, relPath) && !r1Reported.has(key)) {
            r1Reported.add(key);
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
            const key = `${relPath}|${d.name.text}`;
            if (r1Reported.has(key)) continue;
            r1Reported.add(key);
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
    // R7-P 顶层副作用（按文件扫一次，不能放进逐节点 visit：否则每个节点都会重扫）。
    if (inSharedUi && !isTest) violations.push(...sharedUiTopLevelEffectViolations(relPath, sf));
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

  // R1 根内重复：真源目录也不能成为「同名第二实现」的盲区。端外副本仍由上方
  // 逐文件判据处理；此处只统计根内路径，allowlist 的端外豁免不会把根内重复一并放过。
  for (const [symbol, paths] of r1Declarations) {
    const rootPaths = [...paths].filter(([relPath]) =>
      SINGLE_SOURCE_ROOTS.some((root) => relPath === root || relPath.startsWith(`${root}/`)),
    );
    if (rootPaths.length < 2) continue;
    for (const [relPath, line] of rootPaths) {
      if (allowed(symbol, relPath)) continue;
      violations.push(`${relPath}:${line}: R1 真源目录内重复定义 ${symbol}() — 全仓只允许一份实现`);
    }
  }

  return violations;
}

// ---------------------------------------------------------------- R7 helpers

/**
 * 取 import/export/动态 import/`import x = require(...)`/`require(...)` 的模块说明符；
 * 副作用 import 单独标记。
 *
 * 为什么要覆盖 require 形态：`const e = require('electron')` 与
 * `import z = require('zustand')` 在语法上不是 ImportDeclaration，早前版本对它们
 * 完全失明 —— 共享表现层照样能把 electron / zustand 拖进移动端产物。
 */
function moduleSpecifierOf(node) {
  if (ts.isImportDeclaration(node)) {
    const s = node.moduleSpecifier;
    if (ts.isStringLiteral(s)) return { spec: s.text, sideEffect: !node.importClause };
    return null;
  }
  if (ts.isExportDeclaration(node)) {
    const s = node.moduleSpecifier;
    if (s && ts.isStringLiteral(s)) return { spec: s.text, sideEffect: false };
    return null;
  }
  // `import z = require('zustand')`
  if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
    const expr = node.moduleReference.expression;
    if (ts.isStringLiteral(expr)) return { spec: expr.text, sideEffect: false };
    return null;
  }
  if (ts.isCallExpression(node)) {
    if (
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      return { spec: node.arguments[0].text, sideEffect: false };
    }
    // `require('electron')` / `require.resolve('electron')` / `module.require('electron')`
    // / `module.require.resolve('electron')`：CommonJS 的几种等价取模块形态都要认，
    // 否则共享表现层写 `module.require('electron')` 就能绕过依赖禁令（评审 minor）。
    const callee = node.expression;
    const isRequire = ts.isIdentifier(callee) && callee.text === 'require';
    const isRequireResolve =
      ts.isPropertyAccessExpression(callee) &&
      ts.isIdentifier(callee.expression) &&
      callee.expression.text === 'require' &&
      callee.name.text === 'resolve';
    const isModuleRequire =
      ts.isPropertyAccessExpression(callee) &&
      ts.isIdentifier(callee.expression) &&
      callee.expression.text === 'module' &&
      callee.name.text === 'require';
    const isModuleRequireResolve =
      ts.isPropertyAccessExpression(callee) &&
      ts.isPropertyAccessExpression(callee.expression) &&
      ts.isIdentifier(callee.expression.expression) &&
      callee.expression.expression.text === 'module' &&
      callee.expression.name.text === 'require' &&
      callee.name.text === 'resolve';
    if (
      (isRequire || isRequireResolve || isModuleRequire || isModuleRequireResolve) &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      return { spec: node.arguments[0].text, sideEffect: false };
    }
  }
  return null;
}

/** R7-P 违规原因（按说明符分类，便于报告直接给出修复方向）。 */
function sharedUiBareReason(spec) {
  if (spec === 'electron' || spec.startsWith('electron/')) {
    return '共享表现层同时被移动端打包，不能依赖 electron';
  }
  if (spec.startsWith('node:') || NODE_BUILTINS.has(spec) || NODE_BUILTINS.has(spec.split('/')[0])) {
    return '共享表现层同时被移动端打包，不能依赖 node 内置';
  }
  if (spec === 'zustand' || spec.startsWith('zustand/')) {
    return '共享组件必须纯表现，状态由调用端注入';
  }
  if (spec === SHARED_UI_ALIAS || spec.startsWith(`${SHARED_UI_ALIAS}/`)) {
    return '内部一律相对导入，禁止自别名';
  }
  if (spec === '@shared' || spec.startsWith('@shared/')) {
    return `@shared/* 必须解析在 ${SHARED_DIR}/ 内（禁止 ../ 穿越到端内或 node_modules）`;
  }
  if (spec === '@' || spec.startsWith('@/')) return '不能依赖桌面私有别名 @/';
  if (spec === '@test' || spec.startsWith('@test/')) return '不能依赖测试别名 @test/';
  return '只允许 react / react/jsx-runtime / lucide-react / @shared/*';
}

/**
 * R7-P：裸说明符是否被允许。
 *
 * `@shared/*` **不能**只看前缀：`@shared/../renderer/src/Old` 会被打包器解析回
 * 端内旧实现、`@shared/../../node_modules/zustand` 会绕过 zustand 禁令。这里把
 * 别名展开成仓库根相对路径并规范化，要求结果仍在 `src/shared/` 内。
 */
function sharedUiBareAllowed(spec) {
  if (SHARED_UI_ALLOWED_BARE.has(spec)) return true;
  if (spec === '@shared') return true;
  if (!spec.startsWith('@shared/')) return false;
  // 明确拒绝含 `..` 段的说明符：即使规范化后仍落在 src/shared/ 内也不接受
  // （`@shared/components/../types` 这类写法只会让依赖面难以审计）。
  if (spec.split('/').includes('..')) return false;
  const target = normalizeRepoPath(`${SHARED_DIR}/${spec.slice('@shared/'.length)}`);
  return !!target && (target === SHARED_DIR || target.startsWith(`${SHARED_DIR}/`));
}

/**
 * 仓库根相对路径规范化（R7 统一入口）。
 *
 * 返回 null 表示「不可信路径」：空串、绝对路径、盘符路径、规范化后仍含 `..`
 * （越出仓库根）。所有注册表路径、别名目标、相对 import 目标都必须过这一层 ——
 * 早前只用 `startsWith` 做前缀判定，`src/shared-ui/components/../renderer/src/X`
 * 能同时骗过 R7-W 分层与「包装器 import 共享模块」检查。
 */
function normalizeRepoPath(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  const slashed = raw.replace(/\\/gu, '/');
  if (slashed.startsWith('/') || /^[A-Za-z]:\//u.test(slashed)) return null;
  const norm = posix.normalize(slashed).replace(/^\.\//u, '');
  if (!norm || norm === '.' || norm === '..' || norm.startsWith('../')) return null;
  if (norm.split('/').includes('..')) return null;
  return norm;
}

/**
 * 节点是否处于**类型上下文**（类型注解 / 类型实参 / `typeof X` 查询 / `as` / `satisfies`）。
 *
 * 类型在运行时被擦除：`forwardRef<HTMLDivElement>`、`{ el: HTMLElement }`、
 * `type X = typeof process` 不会造成移动端 ReferenceError。R7-P 的全局禁令只应对
 * **值位置**报错，否则首批组件提取会被 DOM 类型直接误伤（评审实测）。
 */
/**
 * heritage 子句所属的声明（class / class 表达式 / interface）。
 * `ExpressionWithTypeArguments` 既出现在 interface 的类型继承里，也出现在
 * class 的 `extends` 里 —— 前者擦除、后者在模块加载时求值，判据必须分开。
 */
function heritageOwnerNode(node) {
  let cur = node;
  while (cur && !ts.isSourceFile(cur)) {
    // 顺序很重要：InterfaceDeclaration / ClassDeclaration 自身就是 Statement，
    // 先判 statement 会让本函数对 interface/class **永远返回 null**，于是
    // `interface I extends HTMLElement {}` 被当成值位置误报（评审实证）。
    if (
      ts.isClassDeclaration(cur) ||
      ts.isClassExpression(cur) ||
      ts.isInterfaceDeclaration(cur) ||
      ts.isTypeAliasDeclaration(cur)
    ) {
      return cur;
    }
    if (ts.isStatement(cur)) return null;
    cur = cur.parent;
  }
  return null;
}

/**
 * heritage 子句是否**只在类型层**存在。
 *
 * - `interface X extends Window {}` → 类型位置（运行时擦除）；
 * - `class A implements Foo {}` → `implements` 子句是纯类型；
 * - `class A extends HTMLElement {}` / `extends window.HTMLElement` / `extends Buffer`
 *   → **值位置**：`extends` 的表达式在类定义时求值，移动端会直接 ReferenceError。
 *   早前把所有 HeritageClause 一律当类型位置，这三类全局引用零违例（评审阻断）。
 */
function heritageClauseIsTypeOnly(clause) {
  if (clause.token === ts.SyntaxKind.ImplementsKeyword) return true;
  const owner = heritageOwnerNode(clause);
  return !!owner && (ts.isInterfaceDeclaration(owner) || ts.isTypeAliasDeclaration(owner));
}

function isTypePosition(node) {
  let cur = node;
  while (cur && cur.parent) {
    const p = cur.parent;
    // 注意顺序：`ExpressionWithTypeArguments` 自身也是 TypeNode，必须先按所属
    // heritage（class = 值位置 / interface = 类型位置）分流，否则会被下一行
    // 无条件当成类型位置（评审实证：class extends HTMLElement 零违例）。
    if (ts.isExpressionWithTypeArguments(p)) {
      const clause = p.parent && ts.isHeritageClause(p.parent) ? p.parent : null;
      return !!clause && heritageClauseIsTypeOnly(clause);
    }
    if (ts.isHeritageClause(p)) return heritageClauseIsTypeOnly(p);
    if (ts.isTypeNode(p)) return true;
    if (ts.isStatement(p) || ts.isSourceFile(p)) return false;
    cur = p;
  }
  return false;
}

/** 函数/方法/构造器/访问器（用于「函数体边界」与参数作用域判定）。 */
function isFunctionLikeNode(node) {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  );
}

/** 解构/绑定模式里声明的全部名字（`const { process } = x` / `([a, b]) => …`）。 */
function collectBindingNames(nameNode, out) {
  if (!nameNode) return;
  if (ts.isIdentifier(nameNode)) {
    out.add(nameNode.text);
    return;
  }
  if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
    for (const el of nameNode.elements) {
      if (ts.isBindingElement(el)) collectBindingNames(el.name, out);
    }
  }
}

/**
 * 标识符本身是否处于**声明/绑定位置**（名字，而不是对值的求值）。
 *
 * 评审实证：早前只排除属性访问/赋值/签名名，`function f(process){}`、
 * `class A { process = 1 }`、`catch (process)`、`enum E { process }` 全部被当成
 * 「使用 Node 全局」误报。声明位置不产生运行时引用，必须跳过。
 */
function isDeclarationOrBindingName(node) {
  const p = node.parent;
  if (!p) return false;
  // 属性访问 / 对象字面量键 / 类型成员 / class 成员名
  if (ts.isPropertyAccessExpression(p) && p.name === node) return true;
  if (ts.isPropertyAssignment(p) && p.name === node) return true;
  if (ts.isPropertySignature(p) && p.name === node) return true;
  if (ts.isPropertyDeclaration(p) && p.name === node) return true;
  if (ts.isMethodSignature(p) && p.name === node) return true;
  if (ts.isMethodDeclaration(p) && p.name === node) return true;
  if (ts.isGetAccessorDeclaration(p) && p.name === node) return true;
  if (ts.isSetAccessorDeclaration(p) && p.name === node) return true;
  if (ts.isEnumMember(p) && p.name === node) return true;
  if (ts.isJsxAttribute(p) && p.name === node) return true;
  // 标签不是值引用：`process: for (;;) { break process; }` 的 label 位置
  // 既不读取全局、也不产生运行时引用（评审实证：此前同一行误报两次）。
  if (ts.isLabeledStatement(p) && p.label === node) return true;
  if ((ts.isBreakStatement(p) || ts.isContinueStatement(p)) && p.label === node) return true;
  // 绑定 / 声明位置
  if (ts.isParameter(p) && p.name === node) return true;
  if (ts.isVariableDeclaration(p) && p.name === node) return true;
  if (ts.isBindingElement(p) && p.name === node) return true;
  if (ts.isFunctionDeclaration(p) && p.name === node) return true;
  if (ts.isFunctionExpression(p) && p.name === node) return true;
  if (ts.isClassDeclaration(p) && p.name === node) return true;
  if (ts.isClassExpression(p) && p.name === node) return true;
  if (ts.isTypeParameterDeclaration(p) && p.name === node) return true;
  if (ts.isTypeAliasDeclaration(p) && p.name === node) return true;
  if (ts.isInterfaceDeclaration(p) && p.name === node) return true;
  if (ts.isEnumDeclaration(p) && p.name === node) return true;
  if (ts.isModuleDeclaration(p) && p.name === node) return true;
  if (ts.isImportClause(p) && p.name === node) return true;
  if (ts.isImportSpecifier(p) && p.name === node) return true;
  if (ts.isNamespaceImport(p) && p.name === node) return true;
  if (ts.isImportEqualsDeclaration(p) && p.name === node) return true;
  return false;
}

/** 某个作用域节点**直接**声明的名字（不递归进嵌套作用域）。 */
function scopeDeclaredNames(scope) {
  const names = new Set();
  if (isFunctionLikeNode(scope)) {
    for (const param of scope.parameters ?? []) collectBindingNames(param.name, names);
    for (const tp of scope.typeParameters ?? []) if (tp.name) names.add(tp.name.text);
  }
  if (ts.isCatchClause(scope) && scope.variableDeclaration) {
    collectBindingNames(scope.variableDeclaration.name, names);
  }
  if (ts.isForStatement(scope) || ts.isForOfStatement(scope) || ts.isForInStatement(scope)) {
    const init = scope.initializer;
    if (init && ts.isVariableDeclarationList(init)) {
      for (const d of init.declarations) collectBindingNames(d.name, names);
    }
  }
  const statements = ts.isSourceFile(scope) || ts.isBlock(scope) || ts.isModuleBlock(scope)
    ? scope.statements
    : ts.isCaseBlock(scope)
      ? scope.clauses.flatMap((clause) => clause.statements)
      : [];
  for (const st of statements) {
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) collectBindingNames(d.name, names);
    } else if (
      ts.isFunctionDeclaration(st) ||
      ts.isClassDeclaration(st) ||
      ts.isEnumDeclaration(st) ||
      ts.isModuleDeclaration(st)
    ) {
      if (st.name && ts.isIdentifier(st.name)) names.add(st.name.text);
    } else if (ts.isImportDeclaration(st)) {
      const clause = st.importClause;
      if (!clause) continue;
      if (clause.name) names.add(clause.name.text);
      const bindings = clause.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) names.add(el.name.text);
      } else if (bindings && ts.isNamespaceImport(bindings)) {
        names.add(bindings.name.text);
      }
    } else if (ts.isImportEqualsDeclaration(st)) {
      names.add(st.name.text);
    }
  }
  return names;
}

/**
 * 值引用是否被**同名的局部绑定**遮蔽（参数 / 变量 / catch / import / 类/函数表达式名）。
 *
 * `(process: string) => process` 里的第二个 `process` 是参数引用，不是 Node 全局；
 * 只跳过声明位置不够，必须沿祖先作用域做绑定解析（评审实证误报）。
 */
function isShadowedByLocalBinding(node, name) {
  let cur = node.parent;
  while (cur) {
    if ((ts.isFunctionExpression(cur) || ts.isClassExpression(cur)) && cur.name && cur.name.text === name) {
      return true;
    }
    if (
      ts.isSourceFile(cur) ||
      ts.isBlock(cur) ||
      ts.isModuleBlock(cur) ||
      ts.isCaseBlock(cur) ||
      isFunctionLikeNode(cur) ||
      ts.isCatchClause(cur) ||
      ts.isForStatement(cur) ||
      ts.isForOfStatement(cur) ||
      ts.isForInStatement(cur)
    ) {
      if (scopeDeclaredNames(cur).has(name)) return true;
    }
    cur = cur.parent;
  }
  return false;
}



/** 顶层纯初始化调用的点分名字（`Object.freeze` / `memo` / `React.memo`）。 */
function dottedCalleeName(expr) {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression)) {
    return `${expr.expression.text}.${expr.name.text}`;
  }
  return null;
}

/**
 * 接收者是否是**字面量或顶层字面量常量**（可安全派生）。
 * 支持 `[...BASE]`（数组字面量）、`{...x}`、字符串/数字/模板字面量、括号与断言，
 * 以及 `const BASE = [...]` / `const BASE = [...] as const` 这类顶层唯一声明。
 *
 * `literalNames`：当前正在扫描的**回调参数**名字集合（如 `XS.map((s) => s.trim())`
 * 的 `s`）。回调参数来自调用方传入的数据，对它们调用 SHARED_UI_PURE_METHODS
 * 白名单方法不产生外部副作用；非白名单方法仍按普通调用 fail-closed。
 */
function isLiteralLikeReceiver(expr, sf, depth = 0, literalNames = null) {
  if (!expr || depth > 6) return false;
  const node = unwrapExpression(expr);
  if (
    ts.isArrayLiteralExpression(node) ||
    ts.isObjectLiteralExpression(node) ||
    ts.isStringLiteral(node) ||
    ts.isNoSubstitutionTemplateLiteral(node) ||
    ts.isTemplateExpression(node) ||
    ts.isNumericLiteral(node) ||
    node.kind === ts.SyntaxKind.TrueKeyword ||
    node.kind === ts.SyntaxKind.FalseKeyword ||
    node.kind === ts.SyntaxKind.NullKeyword
  ) {
    return true;
  }
  if (ts.isCallExpression(node)) return isAllowedPureTopLevelCall(node, sf, depth + 1, literalNames);
  if (ts.isIdentifier(node)) {
    if (literalNames && literalNames.has(node.text)) return true;
    const init = topLevelInitializer(sf, node.text);
    return !!init && isLiteralLikeReceiver(init, sf, depth + 1, literalNames);
  }
  return false;
}

/** 新字面量（可安全就地修改，如 `[...BASE].sort()`）。 */
function isFreshLiteralReceiver(expr) {
  const node = unwrapExpression(expr);
  return ts.isArrayLiteralExpression(node) || ts.isObjectLiteralExpression(node);
}

/**
 * 回调标识符 → 本地函数声明 / const 箭头（顶层或同作用域）。
 *
 * `XS.reduce(reducer, 0)` / `XS.map(double)` / `XS.filter(isEven)` 里的标识符不是
 * 「未知全局」：只要能在当前作用域链上**唯一**解析到一个本地函数，就按该函数体
 * 继续判定。解析不到（import / 未知全局 / 被参数遮蔽 / 同作用域重复声明）返回
 * null → 调用方 fail-closed（`XS.map(fetch)` 仍然报红）。
 */
function resolveLocalCallbackFunction(ident) {
  const name = ident.text;
  let cur = ident.parent;
  while (cur) {
    if (isFunctionLikeNode(cur)) {
      // 参数 / 函数表达式自身名字会遮蔽外层声明；无法证明是本地函数 → 放弃。
      const paramNames = new Set();
      for (const param of cur.parameters ?? []) collectBindingNames(param.name, paramNames);
      if (paramNames.has(name)) return null;
      if (
        (ts.isFunctionDeclaration(cur) || ts.isFunctionExpression(cur)) &&
        cur.name &&
        cur.name.text === name
      ) {
        return cur;
      }
    }
    if (ts.isSourceFile(cur) || ts.isBlock(cur) || ts.isModuleBlock(cur) || ts.isCaseBlock(cur)) {
      const found = localFunctionInScope(cur, name);
      if (found !== undefined) return found;
    }
    cur = cur.parent;
  }
  return null;
}

/**
 * 某个作用域**直接**声明的 `name` 对应的函数节点。
 * - undefined：该作用域没有声明这个名字，继续向外层作用域找；
 * - null：声明了但不是可解析的本地函数（import / 非函数初值 / 重复声明）→ fail-closed。
 */
function localFunctionInScope(scope, name) {
  const statements =
    ts.isSourceFile(scope) || ts.isBlock(scope) || ts.isModuleBlock(scope)
      ? scope.statements
      : ts.isCaseBlock(scope)
        ? scope.clauses.flatMap((clause) => clause.statements)
        : [];
  let seen = 0;
  let found = null;
  for (const st of statements) {
    if (ts.isFunctionDeclaration(st) && st.name && st.name.text === name) {
      seen += 1;
      found = st;
      continue;
    }
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (!ts.isIdentifier(d.name) || d.name.text !== name) continue;
        seen += 1;
        const init = d.initializer ? unwrapExpression(d.initializer) : null;
        found = init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) ? init : null;
      }
      continue;
    }
    if (ts.isImportDeclaration(st)) {
      const clause = st.importClause;
      if (!clause) continue;
      let declares = !!clause.name && clause.name.text === name;
      const bindings = clause.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) if (el.name.text === name) declares = true;
      } else if (bindings && ts.isNamespaceImport(bindings)) {
        if (bindings.name.text === name) declares = true;
      }
      if (declares) {
        seen += 1;
        found = null;
      }
      continue;
    }
    if (ts.isImportEqualsDeclaration(st) && st.name.text === name) {
      seen += 1;
      found = null;
      continue;
    }
    if (
      (ts.isClassDeclaration(st) || ts.isEnumDeclaration(st) || ts.isModuleDeclaration(st)) &&
      st.name &&
      st.name.text === name
    ) {
      seen += 1;
      found = null;
    }
  }
  if (!seen) return undefined;
  return seen === 1 ? found : null;
}

/**
 * 回调位上的**可证明纯字面量**：`undefined` / `null` / `void 0` / 字面量数组或对象，
 * 以及字符串/数字/布尔/模板字面量。
 *
 * 这些实参根本不是回调：`JSON.stringify(v, undefined, 2)` 的 replacer、
 * `JSON.stringify(v, ['a'])` 的字段白名单、`"a".replace(/a/, "b")` 的替换串在
 * 调用点都不产生副作用。属性访问 / 条件表达式 / 序列表达式 / 非空断言等形态
 * **无法静态证明纯**，由调用方 fail-closed。
 *
 * 数组/对象字面量内部若含副作用调用（`[fetch()]`），外层 walk 仍会照常扫到 ——
 * 这里只回答「实参本身是不是纯字面量」，不承担子树扫描。
 */
function isLiteralLikeCallbackArgument(expr) {
  const value = unwrapExpression(expr);
  if (!value) return false;
  if (ts.isIdentifier(value)) {
    // 裸 undefined 只在没有被本地同名绑定遮蔽时才算「可证明纯」。
    // 允许 `const undefined = fetch; JSON.stringify({}, undefined)` 会绕过同步回调
    // 副作用判据（undefined 在 ES module 里可被合法遮蔽，且 JSON.stringify 会在
    // 加载期同步调用它）—— 见 round-7 评审。
    return value.text === 'undefined' && !isShadowedByLocalBinding(value, 'undefined');
  }
  if (ts.isVoidExpression(value)) {
    return ts.isNumericLiteral(value.expression) && value.expression.text === '0';
  }
  return (
    ts.isArrayLiteralExpression(value) ||
    ts.isObjectLiteralExpression(value) ||
    ts.isStringLiteral(value) ||
    ts.isNoSubstitutionTemplateLiteral(value) ||
    ts.isTemplateExpression(value) ||
    ts.isNumericLiteral(value) ||
    value.kind === ts.SyntaxKind.TrueKeyword ||
    value.kind === ts.SyntaxKind.FalseKeyword ||
    value.kind === ts.SyntaxKind.NullKeyword
  );
}

/**
 * 纯方法链的回调实参必须是可证明纯的：函数表达式（其函数体由调用方继续扫描）、
 * Boolean/Number/String、**可唯一解析到本地函数**的标识符（其函数体同样由
 * scanImmediateCallbacks 继续扫描），或可证明纯的字面量（裸 `undefined` /
 * `null` / `void 0` / 字面量数组或对象 / 本地字面量常量）。`XS.map(fetch)` 这类
 * 「传一个会产生副作用的未知函数」无法证明纯，一律 fail-closed。
 *
 * 只校验**回调位**（第 0 个实参）：`reduce(fn, 0)` 的初始值是普通表达式，
 * 其中的副作用调用由外层 walk 照常扫描，不能因为「不是函数」就误杀。
 */
function callbackArgumentsArePure(node, sf, literalNames = null) {
  const method = node.expression.name.text;
  if (!SHARED_UI_CALLBACK_METHODS.has(method)) return true;
  const callback = node.arguments[0];
  if (!callback) return true;
  const value = unwrapExpression(callback);
  if (isFunctionLikeNode(value)) return true;
  if (ts.isIdentifier(value)) {
    if (SHARED_UI_PURE_CALLBACKS.has(value.text)) return true;
    if (resolveLocalCallbackFunction(value)) return true;
    // 本地解析之后再放行：裸 undefined 与本地字面量常量（`const KEYS = [...]`）
    // 不是回调，不会在调用点产生副作用。
    return isLiteralLikeCallbackArgument(value) || isLiteralLikeReceiver(value, sf, 0, literalNames);
  }
  return isLiteralLikeCallbackArgument(value);
}

function isAllowedPureTopLevelCall(node, sf, depth = 0, literalNames = null) {
  if (!node || depth > 6) return false;
  const name = dottedCalleeName(node.expression);
  if (name) {
    // 变更型静态方法：只有接收者是新建字面量时才允许（且回调实参仍要扫描）。
    // 必须在「Object/Reflect 任意方法放行」之前判定，否则
    // `Object.freeze(globalThis)` / `Reflect.set(globalThis, ...)` 会被整体放行。
    if (SHARED_UI_MUTATING_STATIC_METHODS.has(name)) {
      const first = node.arguments[0];
      return !!first && isFreshLiteralReceiver(first) && callbackArgumentsArePure(node, sf, literalNames);
    }
    if (SHARED_UI_PURE_TOPLEVEL_CALLS.has(name)) return true;
    const dot = name.indexOf('.');
    if (dot !== -1) {
      const obj = name.slice(0, dot);
      const prop = name.slice(dot + 1);
      if (SHARED_UI_PURE_TOPLEVEL_OBJECTS.has(obj)) return true;
      if ((obj === 'React' || obj === 'Symbol') && SHARED_UI_PURE_TOPLEVEL_CALLS.has(prop)) return true;
    }
  }
  // 方法链：<字面量/纯常量/回调参数>.<纯方法>(...)
  if (ts.isPropertyAccessExpression(node.expression)) {
    const method = node.expression.name.text;
    const receiver = node.expression.expression;
    if (SHARED_UI_PURE_METHODS.has(method) && isLiteralLikeReceiver(receiver, sf, depth + 1, literalNames)) {
      return callbackArgumentsArePure(node, sf, literalNames);
    }
    if (SHARED_UI_PURE_MUTATING_METHODS.has(method) && isFreshLiteralReceiver(receiver)) {
      return callbackArgumentsArePure(node, sf, literalNames);
    }
  }
  return false;
}

/**
 * 该调用是否已被更专门的判据覆盖（require / useT / DOM 全局 / Node 全局）。
 * 已覆盖的不再重复报「顶层副作用」—— 同一行两条同源报错只会稀释信号。
 */
function isCallCoveredElsewhere(expr) {
  if (ts.isIdentifier(expr)) {
    return (
      expr.text === 'require' ||
      expr.text === 'useT' ||
      FORBIDDEN_GLOBALS.has(expr.text) ||
      SHARED_UI_FORBIDDEN_NODE_GLOBALS.has(expr.text)
    );
  }
  if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression)) {
    return (
      expr.expression.text === 'require' ||
      FORBIDDEN_GLOBALS.has(expr.expression.text) ||
      SHARED_UI_FORBIDDEN_NODE_GLOBALS.has(expr.expression.text)
    );
  }
  return false;
}

/**
 * R7-P：模块顶层副作用。
 *
 * 只扫**模块加载时求值**的表达式面：变量初始化、表达式语句、export 赋值、
 * class 的 static 初始化/static block/继承表达式/装饰器、enum 成员初始化、
 * namespace 体。函数/箭头/方法体不进去 —— 它们只在调用时执行，不属于
 * 「import 即执行」的顶层副作用。任何不在纯初始化白名单里的 CallExpression /
 * NewExpression 都报红（setInterval / fetch / new Audio / addEventListener …）。
 *
 * 评审实证的漏网形态（必须继续覆盖）：
 *   `export const A = class { static x = fetch() }`（class 表达式）
 *   `export const A = class { static { fetch() } }`
 *   `export class A extends fetch() {}`（heritage）
 *   `@dec(fetch()) export class A {}`（装饰器）
 *   `export enum E { A = fetch() }` / `export namespace N { fetch() }`
 *
 * 已知边界（有意为之，勿"顺手补全"）：静态 AST 门禁不做类型/数据流推断，
 * 下列形态**不覆盖或按 fail-closed 误报**，需要时由评审人工判读，
 * 而不是把判据放宽成猜测：
 *   - `(globalThis as any).process` 这类**断言包裹**后的全局取用；
 *   - `Reflect.apply(...)` / `Object.assign(...)` 作为顶层调用的副作用面；
 *   - tagged template（`` tag`...` ``）的调用形态；
 *   - 系统重命名复制（解构/别名把全局或副作用函数改个名字再引用）；
 *   - 续行反斜杠等文本级拼接规避；
 *   - 本地同名 `memo` / `forwardRef` 遮蔽：`const memo = (f) => f(); memo(() => fetch())`
 *     会按白名单调用名放行 —— 门禁不解析本地绑定是否立即执行回调；
 *   - 嵌套本地纯 helper 链：`XS.map(double)` 里 `double` 再调用本地 helper 时，
 *     helper 调用不在白名单，仍会报红（fail-closed 的已知误报面）；
 *   - 回调块内局部字面量常量：`XS.map(() => { const S = "a"; return S.trim(); })`
 *     里的 `S` 不是顶层声明，topLevelInitializer 解析不到 → 仍按 fail-closed 报红
 *     （回调块内请直接写字面量，或改用回调参数）；
 *   - 禁用全局直接作为回调：`Array.from(xs, Buffer)` 既命中回调位「无法证明纯」，
 *     也命中 Node 全局名单 → 同一处两条同源报错（暂不做跨规则去重）；
 *   - `declare class X extends Buffer {}`：class heritage 一律按值位置判定，
 *     门禁不建模 `declare` 的类型擦除 → 仍会报 Node 全局 Buffer（已知误报面）。
 */
function sharedUiTopLevelEffectViolations(relPath, sf) {
  const out = [];
  const at = (node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const isFunctionLike = (node) =>
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node);
  const decoratorsOf = (node) => (ts.canHaveDecorators(node) ? (ts.getDecorators(node) ?? []) : []);
  const hasModifier = (node, kind) =>
    (ts.canHaveModifiers(node) ? (ts.getModifiers(node) ?? []) : []).some((m) => m.kind === kind);

  function scanClass(node, literalNames = null) {
    // 装饰器在类定义时求值；`extends <expr>` 同样在定义时求值。
    for (const dec of decoratorsOf(node)) scanExpression(dec.expression, literalNames);
    for (const clause of node.heritageClauses ?? []) {
      for (const type of clause.types) scanExpression(type.expression, literalNames);
    }
    for (const member of node.members) {
      for (const dec of decoratorsOf(member)) scanExpression(dec.expression, literalNames);
      // 参数装饰器（constructor / method）也在类定义时求值。
      for (const param of member.parameters ?? []) {
        for (const dec of decoratorsOf(param)) scanExpression(dec.expression, literalNames);
      }
      // 计算属性名 `[fetch()]` 在类定义时求值。
      if (member.name && ts.isComputedPropertyName(member.name)) {
        scanExpression(member.name.expression, literalNames);
      }
      if (ts.isClassStaticBlockDeclaration(member)) {
        scanExpression(member.body, literalNames);
        continue;
      }
      // `static x = fetch()` 在类定义时求值；实例字段只在 new 时求值，不扫。
      if (ts.isPropertyDeclaration(member) && member.initializer && hasModifier(member, ts.SyntaxKind.StaticKeyword)) {
        scanExpression(member.initializer, literalNames);
      }
    }
  }

  function scanEnum(node, literalNames = null) {
    // enum 成员初始化在模块加载时求值（`enum E { A = fetch() }`）。
    for (const member of node.members) {
      if (member.initializer) scanExpression(member.initializer, literalNames);
    }
  }

  function scanModule(node, literalNames = null) {
    // namespace 体在模块加载时执行（`namespace N { fetch() }`）。
    const body = node.body;
    if (!body) return;
    if (ts.isModuleBlock(body)) {
      for (const st of body.statements) scanStatement(st, literalNames);
      return;
    }
    if (ts.isModuleDeclaration(body)) scanModule(body, literalNames);
  }

  /**
   * 只有**同步调用回调**的被调方才继续扫描函数实参。
   *
   * - 数组方法链（map/filter/reduce/sort…）在调用点立即执行第 0 个实参；
   * - `Array.from(x, mapFn)` / `Array.fromAsync(x, mapFn)` 的 mapFn、
   *   `replace(re, fn)` 的 fn、`JSON.parse(text, reviver)` 的 reviver、
   *   `JSON.stringify(value, replacer)` 的 replacer、`Object.groupBy(items, fn)`
   *   的 fn 同样在调用点同步执行；
   * - `memo(function PlanetOrbit(){…})` / `forwardRef((p) => …)` / `createContext`
   *   只是**保存回调**，回调在组件渲染时才执行。按加载期扫描会把真实候选组件
   *   （PlanetOrbit 的 angles.map / stars.map）误判成顶层副作用（评审实证）。
   *
   * 注意 `JSON.parse` / `JSON.stringify` / `Array.fromAsync` / `Object.groupBy`
   * 同时命中顶层纯调用白名单（`JSON` 在 PURE_TOPLEVEL_CALLS，`Array` / `Object`
   * 在 PURE_TOPLEVEL_OBJECTS），白名单只说明「调用本身可接受」，**不会**豁免
   * 回调实参 —— 回调位必须在 `scanImmediateCallbacks` 里继续扫描。
   */
  function callbackScanArguments(call) {
    const expr = call.expression;
    if (!ts.isPropertyAccessExpression(expr)) return [];
    const callee = dottedCalleeName(expr);
    // 标准库里「接收数据 + 同步回调」的入口，回调实参统一在第 1 参。
    if (
      callee === 'Array.from' ||
      callee === 'Array.fromAsync' ||
      callee === 'JSON.parse' ||
      callee === 'JSON.stringify' ||
      callee === 'Object.groupBy'
    ) {
      return call.arguments.slice(1, 2);
    }
    const method = expr.name.text;
    if (SHARED_UI_CALLBACK_METHODS.has(method)) return call.arguments.slice(0, 1);
    // 字符串替换回调同样在调用点同步执行（保留既有敏感度）。
    if (method === 'replace' || method === 'replaceAll') return call.arguments.slice(1, 2);
    return [];
  }

  /** 正在扫描的回调函数：`const f = () => XS.map(f)` 不能无限递归。 */
  const activeCallbacks = new Set();

  /**
   * 把回调函数体按「模块加载时立即执行」继续扫描。
   * 回调参数视为 literal-like（`XS.map((s) => s.trim())`），随扫描上下文下传。
   */
  function scanFunctionBody(fn, literalNames) {
    if (!fn.body || activeCallbacks.has(fn)) return;
    const innerNames = new Set(literalNames ?? []);
    for (const param of fn.parameters ?? []) collectBindingNames(param.name, innerNames);
    activeCallbacks.add(fn);
    try {
      if (ts.isBlock(fn.body)) {
        for (const st of fn.body.statements) scanStatement(st, innerNames);
      } else {
        scanExpression(fn.body, innerNames);
      }
    } finally {
      activeCallbacks.delete(fn);
    }
  }

  function scanImmediateCallbacks(call, literalNames = null) {
    for (const arg of callbackScanArguments(call)) {
      const value = unwrapExpression(arg);
      if (isFunctionLikeNode(value)) {
        scanFunctionBody(value, literalNames);
        continue;
      }
      if (ts.isIdentifier(value)) {
        // 回调标识符与 callbackArgumentsArePure 同一 fail-closed 口径：
        // 白名单全局（Boolean/Number/String）与可唯一解析的本地函数放行，
        // 导入 / 未知全局 / 被遮蔽的标识符一律报红 —— 否则
        // `Array.from(xs, fetch)` / `"a".replace(/a/, fetch)` 会静默漏扫。
        if (SHARED_UI_PURE_CALLBACKS.has(value.text)) continue;
        const fn = resolveLocalCallbackFunction(value);
        if (fn) {
          // 本地函数回调：函数体在调用点同步执行，必须按同一判据继续扫描。
          scanFunctionBody(fn, literalNames);
          continue;
        }
        // 本地解析之后再放行可证明纯的实参：裸 `undefined`
        // （`JSON.stringify(v, undefined)`）与本地字面量数组/对象常量
        // （`const KEYS = [...]`）不是回调，不会在调用点产生副作用。
        if (isLiteralLikeCallbackArgument(value) || isLiteralLikeReceiver(value, sf, 0, literalNames)) {
          continue;
        }
        out.push(
          `${relPath}:${at(call)}: R7-P shared-ui 模块顶层同步回调实参 \`${value.text}\` 无法证明纯` +
            `（导入/未知标识符；共享组件必须纯声明，回调副作用交给调用端）`,
        );
        continue;
      }
      // 非函数、非标识符的回调表达式同样 fail-closed：仅放行可证明纯的字面量形态。
      // 属性访问（`h.mapFn`）/ 条件（`cond ? fetch : String`）/ 序列 / 非空断言
      // 一律无法静态证明纯，必须报出来 —— 否则
      // `Array.from([1], [fetch][0])` / `JSON.parse("{}", cond ? fetch : String)`
      // 会静默漏扫（与 `[1].map([fetch][0])` 已报红的口径对齐）。
      if (isLiteralLikeCallbackArgument(value)) continue;
      const text = value.getText(sf).split('\n')[0];
      out.push(
        `${relPath}:${at(call)}: R7-P shared-ui 模块顶层同步回调实参 \`${text}\` 无法证明纯` +
          `（非字面量表达式；共享组件必须纯声明，回调副作用交给调用端）`,
      );
    }
  }

  function scanExpression(root, literalNames = null) {
    const walk = (node) => {
      if (isFunctionLike(node)) return;
      if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
        scanClass(node, literalNames);
        return;
      }
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const covered = isCallCoveredElsewhere(node.expression);
        if (!covered && !isAllowedPureTopLevelCall(node, sf, 0, literalNames)) {
          const callee = node.expression.getText(sf).split('\n')[0];
          out.push(
            `${relPath}:${at(node)}: R7-P shared-ui 模块顶层副作用调用 \`${callee}(...)\`（共享组件必须纯声明；` +
              `副作用交给调用端，否则桌面与移动端各执行一遍）`,
          );
          return;
        }
        if (!covered && ts.isCallExpression(node)) scanImmediateCallbacks(node, literalNames);
      }
      ts.forEachChild(node, walk);
    };
    walk(root);
  }

  function scanStatement(st, literalNames = null) {
    if (
      ts.isImportDeclaration(st) ||
      ts.isImportEqualsDeclaration(st) ||
      ts.isExportDeclaration(st) ||
      ts.isInterfaceDeclaration(st) ||
      ts.isTypeAliasDeclaration(st)
    ) {
      return;
    }
    // `declare` 声明没有运行时求值面。
    if (hasModifier(st, ts.SyntaxKind.DeclareKeyword)) return;
    if (ts.isFunctionDeclaration(st)) return;
    if (ts.isClassDeclaration(st)) {
      scanClass(st, literalNames);
      return;
    }
    if (ts.isEnumDeclaration(st)) {
      scanEnum(st, literalNames);
      return;
    }
    if (ts.isModuleDeclaration(st)) {
      scanModule(st, literalNames);
      return;
    }
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (d.initializer) scanExpression(d.initializer, literalNames);
      }
      return;
    }
    if (ts.isExpressionStatement(st)) {
      scanExpression(st.expression, literalNames);
      return;
    }
    if (ts.isExportAssignment(st)) {
      scanExpression(st.expression, literalNames);
      return;
    }
    // 其余语句（if / for / try / switch / block / 顶层 await …）在模块加载时
    // 同样会执行：统一扫描其表达式面，函数体由 walk 的 function-like 边界挡住。
    scanExpression(st, literalNames);
  }

  for (const st of sf.statements) scanStatement(st);
  return out;
}

/** 解析一段 TS 源码里的具名导出（含 `export { X } from` 与 `export default`）。 */
function parseExportedNames(text, relPath) {
  const sf = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, scriptKindOf(relPath));
  const names = new Set();
  for (const st of sf.statements) {
    const mods = ts.canHaveModifiers(st) ? ts.getModifiers(st) : undefined;
    const exported = !!mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    const isDefault = !!mods?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
    if (exported && isDefault) {
      // `export default function W(){}` / `export default class W {}` 运行时**只导出
      // default**：局部名 W 不是具名导出。早前把它记成 W、不记 default，导致
      // 注册表 exports:["W"] + 包装器 `export { W } from shared`（运行时不存在）
      // 被放行，而正确的 exports:["default"] 反而报错（评审阻断）。
      // `export default interface I {}` 是纯类型，运行时没有任何值导出。
      if (!ts.isInterfaceDeclaration(st) && !ts.isTypeAliasDeclaration(st)) {
        names.add('default');
      }
    } else if (exported) {
      // 只记**值**导出：interface / type alias 在运行时被擦除，不能算组件导出。
      if (
        (ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st) || ts.isEnumDeclaration(st)) &&
        st.name
      ) {
        names.add(st.name.text);
      }
      if (ts.isVariableStatement(st)) {
        for (const d of st.declarationList.declarations) {
          if (ts.isIdentifier(d.name)) names.add(d.name.text);
        }
      }
    }
    if (ts.isExportDeclaration(st) && st.exportClause && ts.isNamedExports(st.exportClause)) {
      // `export type { X }` / `export { type X }` 都是纯类型，运行时不存在。
      if (!st.isTypeOnly) {
        // `export { X as default }` 的导出名是 default；`export { default as X }` 的导出名是 X。
        for (const el of st.exportClause.elements) {
          if (!el.isTypeOnly) names.add(el.name.text);
        }
      }
    }
    if (ts.isExportAssignment(st)) names.add('default');
  }
  return names;
}

/**
 * 把包装器的模块说明符解析成仓库根相对路径（posix，已规范化）。
 *
 * 支持：`@shared-ui/*`、`@shared/*`、相对路径。无法解析（裸模块）或规范化后
 * 越出仓库根（`..` 穿越）一律返回 null —— 调用方据此判「不是共享模块引用」。
 */
function resolveModuleTarget(fromPath, spec) {
  if (spec === SHARED_UI_ALIAS) return SHARED_UI_DIR;
  if (spec.startsWith(`${SHARED_UI_ALIAS}/`)) {
    return normalizeRepoPath(`${SHARED_UI_DIR}/${spec.slice(SHARED_UI_ALIAS.length + 1)}`);
  }
  if (spec === '@shared') return SHARED_DIR;
  if (spec.startsWith('@shared/')) {
    return normalizeRepoPath(`${SHARED_DIR}/${spec.slice('@shared/'.length)}`);
  }
  if (spec.startsWith('.')) return normalizeRepoPath(posix.join(posix.dirname(fromPath), spec));
  return null;
}

function stripModuleExt(p) {
  return p.replace(/\.(tsx?|jsx?|mjs|cjs)$/u, '');
}

/**
 * R7-W 包装器对共享模块的引用质量（取代早前「说明符出现过就算过」）。
 *
 * 判据从「名字出现过」收紧到「导出的绑定真的来自共享模块」：
 *  ① 必须是**值**导入 / 值 re-export —— `import type { W }`、`export type { W }`、
 *     `{ type W }` 都不算：类型在运行时不存在，包装器里仍是端内旧实现；
 *  ② 注册组件名必须解析到共享模块的**导入绑定**：直接导出、`export { L as W }`
 *     薄别名、`const W = L` / `const W = NS.W` 一层纯别名；
 *     `import { W }` 却导出端内本地实现（哪怕名字相同）一律报红 —— 早前按
 *     「导入名 ∩ 导出名」判交，`import { W as S }; export const W = () => null`
 *     与 `const Impl = ...; export { Impl as W }` 都能蒙混（评审阻断 4）；
 *  ③ namespace 使用必须是**真实表达式节点** `NS.W`（注释里的 `NS.W` 不算）；
 *  ④ 说明符必须解析到注册表登记的共享文件（`@shared-ui/../renderer/...` 这类
 *     穿越路径规范化后不相等，自然不算）；
 *  ⑤ 公开别名（`publicExports`）与 default（`defaultExport`）同样要逐个解析到
 *     **指定的**共享导出：消费点 import 的是公开名，只校验共享导出名会漏掉
 *     `export const 公开名 = 旧实现` / `export default 旧实现`（评审 major）。
 *     `export *` 不提供重命名别名与 default，因此不参与这两类放行。
 */
function wrapperReferenceProblems(
  fromPath,
  text,
  sharedPath,
  expectedExports,
  adapterSide = false,
  publicBindings = [],
  defaultSharedExport = null,
) {
  const sf = ts.createSourceFile(fromPath, text, ts.ScriptTarget.Latest, true, scriptKindOf(fromPath));
  const want = stripModuleExt(sharedPath);
  /** local 绑定名 → { kind: 'value' | 'type', imported } */
  const bindingOrigins = new Map();
  /** local namespace 名（仅值 namespace 导入） */
  const namespaceLocals = new Set();
  /** 共享模块里的 type-only 名字（导入或导出） */
  const typeOnlyNames = new Set();
  /** 顶层本地别名候选：local 名 → 初始化表达式（一层纯别名解析） */
  const aliasInits = new Map();
  /** 本地 function/class/enum 声明名：同名导入不得遮蔽本地声明（运行时导出的是本地实现）。 */
  const localValueDeclarations = new Set();
  /** 本地值声明名 → 声明节点（adapter 判据：导出的本地壳必须真的在值位置引用共享导入）。 */
  const localDeclarationNodes = new Map();
  /**
   * 显式导出名 → 绑定来源数组。ESM 语义里**显式导出优先于 `export *`**：
   * `export * from 共享; export const W = 本地旧实现` 运行时导出的是本地实现，
   * 早前先看 starReexport 会让这三种形态全部放行（评审阻断）。
   * kind: 'shared'（共享值 re-export）/ 'type' / 'local' / 'foreign'（从别的模块 re-export）/ 'namespace'
   */
  const explicitBindings = new Map();
  let starReexport = false;
  let foreignStarReexport = false;

  const addExplicit = (name, binding) => {
    if (!explicitBindings.has(name)) explicitBindings.set(name, []);
    explicitBindings.get(name).push(binding);
  };

  const exportedModifier = (st) => {
    const mods = ts.canHaveModifiers(st) ? ts.getModifiers(st) : undefined;
    return !!mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
  };

  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st)) {
      if (!ts.isStringLiteral(st.moduleSpecifier)) continue;
      const clause = st.importClause;
      if (!clause) continue;
      const target = resolveModuleTarget(fromPath, st.moduleSpecifier.text);
      const fromShared = !!target && stripModuleExt(target) === want;
      if (clause.name) {
        if (fromShared) {
          const kind = clause.isTypeOnly ? 'type' : 'value';
          bindingOrigins.set(clause.name.text, { kind, imported: 'default' });
          if (kind === 'type') typeOnlyNames.add('default');
        }
      }
      const bindings = clause.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          const imported = (el.propertyName ?? el.name).text;
          const local = el.name.text;
          if (!fromShared) continue;
          const typeOnly = clause.isTypeOnly || el.isTypeOnly;
          bindingOrigins.set(local, { kind: typeOnly ? 'type' : 'value', imported });
          if (typeOnly) typeOnlyNames.add(imported);
        }
      } else if (bindings && ts.isNamespaceImport(bindings)) {
        if (fromShared && !clause.isTypeOnly) namespaceLocals.add(bindings.name.text);
      }
      continue;
    }
    if (ts.isExportDeclaration(st)) {
      const spec = st.moduleSpecifier;
      if (spec && ts.isStringLiteral(spec)) {
        const target = resolveModuleTarget(fromPath, spec.text);
        const fromShared = !!target && stripModuleExt(target) === want;
        if (!fromShared) {
          // 从**别的模块**显式 re-export：它同样压过 `export *`，必须参与绑定身份判定。
          if (st.isTypeOnly) {
            if (st.exportClause && ts.isNamedExports(st.exportClause)) {
              for (const el of st.exportClause.elements) {
                typeOnlyNames.add(el.name.text);
                addExplicit(el.name.text, { kind: 'type' });
              }
            }
            continue;
          }
          if (!st.exportClause) {
            foreignStarReexport = true;
            continue;
          }
          if (ts.isNamespaceExport(st.exportClause)) {
            addExplicit(st.exportClause.name.text, { kind: 'foreign' });
            continue;
          }
          if (ts.isNamedExports(st.exportClause)) {
            for (const el of st.exportClause.elements) {
              const exported = el.name.text;
              if (el.isTypeOnly) {
                typeOnlyNames.add(exported);
                addExplicit(exported, { kind: 'type' });
              } else {
                addExplicit(exported, { kind: 'foreign' });
              }
            }
          }
          continue;
        }
        if (st.isTypeOnly) {
          if (st.exportClause && ts.isNamedExports(st.exportClause)) {
            for (const el of st.exportClause.elements) {
              typeOnlyNames.add(el.name.text);
              addExplicit(el.name.text, { kind: 'type' });
            }
          }
          continue;
        }
        if (!st.exportClause) {
          starReexport = true;
          continue;
        }
        // `export * as NS from '...'` 导出的是命名空间对象，不是注册组件名。
        if (ts.isNamespaceExport(st.exportClause)) {
          addExplicit(st.exportClause.name.text, { kind: 'namespace' });
          continue;
        }
        if (ts.isNamedExports(st.exportClause)) {
          for (const el of st.exportClause.elements) {
            const exported = el.name.text;
            const imported = (el.propertyName ?? el.name).text;
            if (el.isTypeOnly) {
              typeOnlyNames.add(exported);
              addExplicit(exported, { kind: 'type' });
            } else {
              addExplicit(exported, { kind: 'shared', imported });
            }
          }
        }
        continue;
      }
      // 本地导出 `export { A as B }`（无 moduleSpecifier）
      if (!st.exportClause || !ts.isNamedExports(st.exportClause)) continue;
      for (const el of st.exportClause.elements) {
        const exported = el.name.text;
        const local = (el.propertyName ?? el.name).text;
        if (el.isTypeOnly) {
          typeOnlyNames.add(exported);
          addExplicit(exported, { kind: 'type' });
          continue;
        }
        addExplicit(exported, { kind: 'local', local });
      }
      continue;
    }
    if (ts.isVariableStatement(st)) {
      const exported = exportedModifier(st);
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name)) {
          if (d.initializer) aliasInits.set(d.name.text, d.initializer);
          if (exported) {
            addExplicit(d.name.text, { kind: 'local', local: d.name.text });
          }
          continue;
        }
        // `const { W } = NS` / `const { W: L } = NS`：namespace 解构，绑定到 NS.W。
        if (
          ts.isObjectBindingPattern(d.name) &&
          d.initializer &&
          ts.isIdentifier(d.initializer) &&
          namespaceLocals.has(d.initializer.text)
        ) {
          for (const el of d.name.elements) {
            if (el.dotDotDotToken || !el.name || !ts.isIdentifier(el.name)) continue;
            const member = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text;
            bindingOrigins.set(el.name.text, { kind: 'value', imported: member });
            if (exported) {
              addExplicit(el.name.text, { kind: 'local', local: el.name.text });
            }
          }
        }
      }
      continue;
    }
    if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st) || ts.isEnumDeclaration(st)) && st.name) {
      if (exportedModifier(st)) {
        localValueDeclarations.add(st.name.text);
        localDeclarationNodes.set(st.name.text, st);
        addExplicit(st.name.text, { kind: 'local', local: st.name.text });
      }
      continue;
    }
    if (ts.isExportAssignment(st) && !st.isExportEquals && ts.isIdentifier(st.expression)) {
      addExplicit('default', { kind: 'local', local: st.expression.text });
    }
  }

  /** 把一个本地名解析到共享模块绑定（允许一层 `const X = L` / `const X = NS.W` 别名）。 */
  const resolveOrigin = (local, depth = 0) => {
    if (depth > 8) return { kind: 'local', imported: null };
    // 本地声明优先于同名导入：`import { W }` + `export function W(){}` 运行时导出的是
    // 本地实现（TS 会报重复声明，但门禁必须按运行时语义 fail-closed）。
    // 注意 const 别名不在此列 —— `const W = SharedW` 必须继续解析到共享绑定。
    if (localValueDeclarations.has(local)) return { kind: 'local', imported: null };
    const init = aliasInits.get(local);
    if (init) {
      if (ts.isIdentifier(init)) return resolveOrigin(init.text, depth + 1);
      if (
        ts.isPropertyAccessExpression(init) &&
        ts.isIdentifier(init.expression) &&
        namespaceLocals.has(init.expression.text)
      ) {
        return { kind: 'value', imported: init.name.text };
      }
      if (
        ts.isElementAccessExpression(init) &&
        ts.isIdentifier(init.expression) &&
        namespaceLocals.has(init.expression.text) &&
        init.argumentExpression &&
        (ts.isStringLiteral(init.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(init.argumentExpression))
      ) {
        return { kind: 'value', imported: init.argumentExpression.text };
      }
      // `const W = () => ...` / `const W = someFactory()` 等非纯别名：本地实现。
      return { kind: 'local', imported: null };
    }
    const direct = bindingOrigins.get(local);
    if (direct) return direct;
    return { kind: 'local', imported: null };
  };

  const valueImportedNames = new Set();
  for (const origin of bindingOrigins.values()) {
    if (origin.kind === 'value') valueImportedNames.add(origin.imported);
  }
  const hasExpectedValueImport = () => expectedExports.some((n) => valueImportedNames.has(n));

  /**
   * adapter 端：本地导出的 memo 壳必须真的**在值位置**引用共享导入的值绑定。
   * 只看本地声明/初始化表达式 —— import 语句本身不算引用，
   * 因此「import 了但继续用端内旧实现」仍会报红（反抄判据另行兜底）。
   *
   * 评审阻断：早前按整段声明文本的 token 判定，类型节点同样算数，
   * `ReturnType<typeof S>` / `: typeof S | null` / `null as unknown as typeof S`
   * 只在类型位置提一句共享绑定就能放行（适配器内仍是本地实现，R7-W 被绕过）。
   * 现在走 AST 值位置判定：TypeNode 整棵子树跳过，只认真正参与运行的引用。
   */
  const sharedValueLocals = new Set([
    ...[...bindingOrigins.entries()].filter(([, origin]) => origin.kind === 'value').map(([local]) => local),
    ...namespaceLocals,
  ]);
  /** 标识符是否是「名字」而非值引用（声明名 / 属性名 / JSX 属性名 / 类型参数名 ...）。 */
  const isNonReferenceIdentifier = (node) => {
    const parent = node.parent;
    if (!parent) return true;
    if (ts.isPropertyAccessExpression(parent) && parent.name === node) return true;
    if (ts.isPropertyAssignment(parent) && parent.name === node) return true;
    if (ts.isPropertyDeclaration(parent) && parent.name === node) return true;
    if ((ts.isMethodDeclaration(parent) || ts.isPropertySignature(parent)) && parent.name === node) return true;
    if (ts.isVariableDeclaration(parent) && parent.name === node) return true;
    if (ts.isParameter(parent) && parent.name === node) return true;
    if (ts.isBindingElement(parent) && (parent.name === node || parent.propertyName === node)) return true;
    if (ts.isTypeParameterDeclaration(parent) && parent.name === node) return true;
    if (
      (ts.isFunctionDeclaration(parent) ||
        ts.isFunctionExpression(parent) ||
        ts.isClassDeclaration(parent) ||
        ts.isClassExpression(parent)) &&
      parent.name === node
    ) {
      return true;
    }
    if (ts.isJsxAttribute(parent) && parent.name === node) return true;
    return false;
  };
  /** 在一个表达式/声明里找共享值绑定，只认值位置（类型注解/断言/泛型实参不算）。 */
  const containsSharedValue = (root, requiredImported) => {
    let found = false;
    const visit = (node) => {
      if (found) return;
      // 类型位置一律跳过：类型注解、`ReturnType<typeof S>`、`as S` / `satisfies S`
      // 的类型侧、泛型实参都不产生运行时代码。
      if (ts.isTypeNode(node)) return;
      // `implements S` 是类型侧（与 `extends` 不同），同样不算值引用。
      if (ts.isHeritageClause(node) && node.token === ts.SyntaxKind.ImplementsKeyword) return;
      if (ts.isIdentifier(node) && sharedValueLocals.has(node.text) && !isNonReferenceIdentifier(node)) {
        if (!requiredImported) {
          found = true;
          return;
        }
        const origin = bindingOrigins.get(node.text);
        if (origin && origin.kind === 'value' && origin.imported === requiredImported) {
          found = true;
          return;
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(root);
    return found;
  };

  const adapterUsesShared = (local, requiredImported) => {
    if (!sharedValueLocals.size) return false;
    const root = aliasInits.get(local) ?? localDeclarationNodes.get(local);
    if (!root) return false;

    // 找到适配器函数：memo/forwardRef 的函数实参，或直接的函数声明/表达式。
    const findAdapterFunction = (node) => {
      if (ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node)) return node;
      if (ts.isCallExpression(node)) {
        for (const arg of node.arguments) {
          if (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) return arg;
        }
      }
      return null;
    };
    const fn = findAdapterFunction(root);
    if (!fn) return containsSharedValue(root, requiredImported);

    // 只收集适配器函数**自身**的返回表达式（不进入嵌套函数）。
    // thin adapter 契约：除 null/基本类型空态外，只允许**一个**渲染返回，
    // 且它的根节点必须是共享组件。这样早退/三元/嵌套分支里的端内旧实现
    // （`if (c) return <div>old</div>` / `c ? <Base/> : <div>old</div>` /
    // `<div>{c ? <Base/> : <div>old</div>}</div>`）都会被抓住。
    const isNullishOrPrimitive = (expr) => {
      const e = unwrapExpression(expr);
      if (!e) return true;
      if (ts.isIdentifier(e) && (e.text === 'undefined' || e.text === 'null')) return true;
      if (ts.isVoidExpression(e)) return true;
      return (
        ts.isStringLiteral(e) ||
        ts.isNoSubstitutionTemplateLiteral(e) ||
        ts.isNumericLiteral(e) ||
        e.kind === ts.SyntaxKind.TrueKeyword ||
        e.kind === ts.SyntaxKind.FalseKeyword ||
        e.kind === ts.SyntaxKind.NullKeyword
      );
    };
    const isSharedValueRef = (expr, requiredImported) => {
      const e = unwrapExpression(expr);
      if (!e) return false;
      if (ts.isIdentifier(e)) {
        // 不套 isShadowedByLocalBinding：它会沿祖先作用域把顶层 import 本身
        // 也当成「本地声明」，导致合法的 `<SharedWidget/>` 被误判。
        if (!sharedValueLocals.has(e.text) || isNonReferenceIdentifier(e)) return false;
        if (!requiredImported) return true;
        // 公开别名/default 必须精确渲染**登记的**共享导出，不能拿同文件另一个
        // 导出顶替（评审阻断：import {A,B}; export {A}; 壳里渲染 <B/>）。
        const origin = bindingOrigins.get(e.text);
        return !!origin && origin.kind === 'value' && origin.imported === requiredImported;
      }
      // namespace 访问：`import * as UI` + `UI.SharedWidget`
      if (
        ts.isPropertyAccessExpression(e) &&
        ts.isIdentifier(e.expression) &&
        namespaceLocals.has(e.expression.text)
      ) {
        return requiredImported
          ? e.name.text === requiredImported
          : expectedExports.includes(e.name.text);
      }
      return false;
    };
    const collectReturns = (node) => {
      if (ts.isFunctionLike(node) && node !== fn) return;
      if (ts.isReturnStatement(node) && node.expression) returns.push(node.expression);
      ts.forEachChild(node, collectReturns);
    };
    const returns = [];
    let renderExprs;
    if (fn.body && !ts.isBlock(fn.body)) {
      renderExprs = [fn.body];
    } else {
      if (fn.body) collectReturns(fn.body);
      renderExprs = returns.filter((e) => !isNullishOrPrimitive(e));
    }
    if (renderExprs.length !== 1) return false;
    const expr = unwrapExpression(renderExprs[0]);
    if (!expr) return false;
    if (ts.isJsxElement(expr)) return isSharedValueRef(expr.openingElement.tagName, requiredImported);
    if (ts.isJsxSelfClosingElement(expr)) return isSharedValueRef(expr.tagName, requiredImported);
    if (ts.isCallExpression(expr)) {
      // createElement(Shared, ...) 或 Shared(props)
      if (
        ts.isPropertyAccessExpression(expr.expression) &&
        expr.expression.name.text === 'createElement'
      ) {
        return !!expr.arguments[0] && isSharedValueRef(expr.arguments[0], requiredImported);
      }
      return isSharedValueRef(expr.expression, requiredImported);
    }
    return false;
  };

  /**
   * 公开导出名 → **指定**共享导出名的绑定身份解析。
   *
   * 与上面 `expectedExports` 循环的区别：这里要求解析结果的 `imported` 精确等于
   * `requiredImported`（公开别名如 CompactionCard 必须来自 CompactionCardView，
   * 不能拿同一个共享文件里别的导出顶替），且**不接受 `export *`**：
   * star 既不产生重命名别名，也不导出 default（ESM 语义）。adapter 端仍允许
   * 解析到真实引用共享值的本地 memo 壳（与 ③/④ 同一口径）。
   */
  const resolvesToSharedExport = (exportedName, requiredImported) => {
    const explicit = explicitBindings.get(exportedName) ?? [];
    const valueBindings = explicit.filter((b) => b.kind !== 'type');
    const resolvedBindings = valueBindings.map((b) => {
      if (b.kind !== 'local') return b;
      const origin = resolveOrigin(b.local);
      return origin.kind === 'value' ? { kind: 'shared', imported: origin.imported } : { kind: 'local' };
    });
    if (resolvedBindings.length) {
      // 同名多个显式值导出在 ESM 里是重复导出/编译错误，运行时绑定不可信 ——
      // fail-closed（评审探针：保留共享壳的同时再 `export const 公开名 = 旧实现`，
      // 用 `some` 只要求其中一个命中共享就会静默放行）。
      if (resolvedBindings.length !== 1) return false;
      const only = resolvedBindings[0];
      if (only.kind === 'shared' && only.imported === requiredImported) return true;
      // 本地 memo 壳（adapter 端）解析出来是 `{ kind: 'local' }`：只有它**唯一**
      // 且真实引用共享值时放行（与 exports 循环的口径一致）。
      return (
        adapterSide &&
        explicit.length === 1 &&
        explicit[0].kind === 'local' &&
        adapterUsesShared(explicit[0].local, requiredImported)
      );
    }
    // 没有任何显式值导出：adapter 端仍允许靠本地壳（若存在）；其余一律不放行。
    if (adapterSide) {
      return explicit.some((b) => b.kind === 'local' && adapterUsesShared(b.local, requiredImported));
    }
    return false;
  };

  const problems = [];
  // 已通过 publicExports / defaultExport 映射的共享导出名，不再要求包装器以
  // **共享内部名**导出：否则门禁会逼着产品 API 新增 `CompactionCardView` 这类
  // 内部符号（评审 major：门禁驱使 API 膨胀）。共享文件本身仍由 exports 校验。
  const mappedSharedNames = new Set([
    ...publicBindings.map((b) => b.sharedName),
    ...(defaultSharedExport ? [defaultSharedExport] : []),
  ]);
  for (const name of expectedExports) {
    if (mappedSharedNames.has(name)) continue;
    const explicit = explicitBindings.get(name) ?? [];
    const valueBindings = explicit.filter((b) => b.kind !== 'type');
    // 本地显式导出要通过 resolveOrigin 回溯：`import { W }; export { W }` 导出的是
    // 共享绑定（合法），`export const W = () => null` 导出的是本地实现（半迁移）。
    const resolvedBindings = valueBindings.map((b) => {
      if (b.kind !== 'local') return b;
      const origin = resolveOrigin(b.local);
      return origin.kind === 'value' ? { kind: 'shared', imported: origin.imported } : { kind: 'local' };
    });
    let resolved = false;
    if (resolvedBindings.length) {
      // 显式**值**导出优先于 `export *`：每一条显式值导出都必须真的指向共享值绑定。
      // 同名多源显式导出在运行时是歧义/编译错误，这里一律 fail-closed。
      resolved =
        resolvedBindings.length === 1 &&
        resolvedBindings.every((b) => b.kind === 'shared' && expectedExports.includes(b.imported));
    } else if (starReexport && !foreignStarReexport) {
      // 只有 type-only 显式导出时 `export *` 仍然生效：`export type { W }` 在运行时
      // 被擦除，不会遮蔽 star 导出的值 W（与 value 显式导出的语义不同）。
      resolved = true;
    } else if (explicit.length) {
      // 只有 type-only 显式导出且没有值 star：类型在运行时被擦除，不能算导出组件。
      resolved = false;
    }
    // adapter 端：允许导出本地 memo 壳，但壳的声明必须真实引用**该名字登记的**
    // 共享导入（值位置）；不能拿同文件另一个共享导出顶替。
    if (!resolved && adapterSide) {
      resolved = explicit.some((b) => b.kind === 'local' && adapterUsesShared(b.local, name));
    }
    if (resolved) continue;
    const hasSharedReference =
      valueImportedNames.size > 0 ||
      namespaceLocals.size > 0 ||
      starReexport ||
      explicit.some((b) => b.kind === 'shared');
    if (typeOnlyNames.has(name)) {
      problems.push(`仅以 type-only 方式引用 ${name}（必须值导入 / 值 re-export，类型在运行时不存在）`);
    } else if (adapterSide && sharedValueLocals.size > 0 && explicit.some((b) => b.kind === 'local')) {
      problems.push(
        `适配器未使用共享组件 ${name}（adapter 包装器必须引用 ${sharedPath} 的共享值导入；旧实现仍在端内）`,
      );
    } else if (explicit.some((b) => b.kind === 'local' || b.kind === 'foreign' || b.kind === 'namespace')) {
      if (hasSharedReference) {
        problems.push(`未导出注册组件 ${name}（显式导出的不是共享绑定 = 半迁移）`);
      } else {
        problems.push(`未 import/re-export 共享模块 ${sharedPath}（半迁移：旧实现还在端内）`);
      }
    } else if (hasExpectedValueImport()) {
      problems.push(`未导出注册组件 ${name}（值导入但导出的不是该共享绑定 = 半迁移）`);
    } else {
      problems.push(`未 import/re-export 共享模块 ${sharedPath}（半迁移：旧实现还在端内）`);
    }
  }

  // ⑤ 公开导出面：消费点实际拿到的绑定。逐个公开别名/default 单独解析，
  // 避免「共享壳在 + 公开名仍指向旧实现」被 exports 循环的绿灯掩盖。
  for (const { publicName, sharedName } of publicBindings) {
    if (resolvesToSharedExport(publicName, sharedName)) continue;
    problems.push(
      `未导出公开别名 ${publicName}（应解析到共享导出 ${sharedName} 的值绑定；端内本地实现 = 半迁移）`,
    );
  }
  if (defaultSharedExport) {
    if (!resolvesToSharedExport('default', defaultSharedExport)) {
      problems.push(
        `未导出 default 公开导出（应解析到共享导出 ${defaultSharedExport} 的值绑定；端内本地实现 = 半迁移）`,
      );
    }
  }
  return problems;
}

/**
 * 语句在运行时是否被完全擦除（type-only / declare）。
 *
 * 包装器预算衡量的是「端内还维护多少第二份实现」：类型别名、interface、
 * `declare`、`export type { T }`、`import type` 都不产生运行时代码，不能计入
 * 预算。评审实证：薄壳只做值 re-export + 10 条类型 re-export 会被误判成
 * `statements=11 超预算`，把合法的类型转发挡在门外。
 */
function isTypeOnlyStatement(st) {
  if (ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st)) return true;
  if (
    ts.canHaveModifiers(st) &&
    (ts.getModifiers(st) ?? []).some((m) => m.kind === ts.SyntaxKind.DeclareKeyword)
  ) {
    return true;
  }
  if (ts.isImportDeclaration(st)) {
    const clause = st.importClause;
    // 副作用 import 不是 type-only（R7-P 对它有独立判据）。
    if (!clause) return false;
    if (clause.isTypeOnly) return true;
    if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      const els = clause.namedBindings.elements;
      return els.length > 0 && els.every((el) => el.isTypeOnly);
    }
    return false;
  }
  if (ts.isExportDeclaration(st)) {
    if (st.isTypeOnly) return true;
    if (st.exportClause && ts.isNamedExports(st.exportClause)) {
      const els = st.exportClause.elements;
      return els.length > 0 && els.every((el) => el.isTypeOnly);
    }
    return false;
  }
  return false;
}

/** 包装器「自有」体量：非空非注释行 / 非 import 值语句 / 标识符 token。 */
function wrapperStats(text, relPath) {
  const sf = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, scriptKindOf(relPath));
  // 行/ token 预算都只算**值代码**：块注释（哪怕多行且不以 * 开头）与整行 //
  // 注释先整体剥掉再计数，否则薄包装器写一段说明性长注释就会被当成「端内第二份
  // 实现」；type-only / declare 语句同样被擦除，不占预算。
  const valueStatements = sf.statements.filter((st) => !isTypeOnlyStatement(st));
  const statements = valueStatements.filter((st) => !ts.isImportDeclaration(st)).length;
  const codeText = valueStatements.map((st) => stripCommentsForTokens(st.getText(sf))).join('\n');
  const lines = codeText.split(/\r?\n/u).filter((line) => line.trim()).length;
  const tokens = tokenizeForCopy(codeText).length;
  return { lines, statements, tokens };
}

/**
 * R7-W：严格校验 `wrapperBudget`（注册表是门禁输入，必须 fail-closed）。
 *
 * 早前对缺失/拼错的键静默回落到全局宽松默认（40 行 / 8 语句 / 260 token）：
 * 把 `lines` 写成 `line`、或把 `wrapperBudget` 写成 `wrapperBudgets`，薄包装器
 * 判据就被悄悄关掉（评审 major）。现在只有**整个字段缺省**才允许使用默认预算；
 * 字段一旦出现，就必须恰好包含三个正数键。
 */
function validateWrapperBudget(raw, label) {
  if (raw == null) return { budget: { ...SHARED_UI_WRAPPER_BUDGET }, violations: [] };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      budget: { ...SHARED_UI_WRAPPER_BUDGET },
      violations: [`R7-W ${label}: wrapperBudget 必须是对象 {...}`],
    };
  }
  const unknown = Object.keys(raw).filter((key) => !SHARED_UI_WRAPPER_BUDGET_KEYS.includes(key));
  const missing = SHARED_UI_WRAPPER_BUDGET_KEYS.filter(
    (key) => !Object.prototype.hasOwnProperty.call(raw, key),
  );
  const invalid = SHARED_UI_WRAPPER_BUDGET_KEYS.filter(
    (key) =>
      Object.prototype.hasOwnProperty.call(raw, key) &&
      (!Number.isFinite(raw[key]) || raw[key] <= 0),
  );
  if (unknown.length || missing.length || invalid.length) {
    const detail = [];
    if (unknown.length) detail.push(`未知键 ${unknown.join('/')}`);
    if (missing.length) detail.push(`缺键 ${missing.join('/')}`);
    if (invalid.length) detail.push(`非正数 ${invalid.join('/')}`);
    return {
      budget: { ...SHARED_UI_WRAPPER_BUDGET },
      violations: [
        `R7-W ${label}: wrapperBudget 必须恰好包含 lines/statements/tokens 三个正数（${detail.join('；')}；只有整个字段缺省才使用默认预算）`,
      ],
    };
  }
  return { budget: { lines: raw.lines, statements: raw.statements, tokens: raw.tokens }, violations: [] };
}

/**
 * 反抄 token 流：用 TypeScript scanner（skipTrivia=true）而不是正则。
 *
 * 正则版对行内 `//` 注释失明：包装器把共享实现逐 token 夹注释切碎
 * （`export // a\nfunction // b\nBadge(...)`）就能把最长公共 run 切到阈值以下
 * （评审实证）。scanner 天然跳过注释/空白，只产出标识符与数字字面量。
 */
function tokenizeForCopy(text) {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, text);
  const out = [];
  for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) {
    const tokenText = scanner.getTokenText();
    // 保留原正则口径：标识符**与关键字**（export/const/number/function…）都算 token，
    // 否则 `number` 这类类型关键字会从 token 流里消失，整份复制的公共 run 被低估。
    if (/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(tokenText)) out.push(tokenText);
    else if (kind === ts.SyntaxKind.NumericLiteral || kind === ts.SyntaxKind.BigIntLiteral) out.push(tokenText);
  }
  return out;
}

/**
 * 反抄阈值只看**代码规模**：块注释与整行 `//` 注释不参与 token 计数。
 * 否则给共享件垫一段长注释就能把 `max(4, floor(sharedTokens/2))` 抬回默认 40，
 * 小件整份复制再次蒙混过关。行内 `//` 不剥（避免把字符串里的 URL 当注释）。
 */
function stripCommentsForTokens(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//gu, ' ')
    .split(/\r?\n/u)
    .map((line) => (line.trimStart().startsWith('//') ? '' : line))
    .join('\n');
}

/** 最长公共连续 token run（滚动数组，O(n·m) 时间 / O(m) 内存）。 */
function longestCommonTokenRun(aText, bText) {
  const a = tokenizeForCopy(aText);
  const b = tokenizeForCopy(bText);
  if (!a.length || !b.length) return 0;
  let prev = new Uint32Array(b.length + 1);
  let cur = new Uint32Array(b.length + 1);
  let best = 0;
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      if (a[i - 1] === b[j - 1]) {
        cur[j] = prev[j - 1] + 1;
        if (cur[j] > best) best = cur[j];
      } else {
        cur[j] = 0;
      }
    }
    const swap = prev;
    prev = cur;
    cur = swap;
    cur.fill(0);
  }
  return best;
}

/**
 * R7-W：extraExports 的**绑定来源**校验（评审 major）。
 *
 * extraExports 早前只是「导出名白名单」：把 `export { changeStatCh } from
 * '@shared/changeStats'` 换成同名端内实现照样通过 —— 这正是契约 202 要拦的
 * 「共享件在 + 端内旧实现」半迁移，而且恰好发生在本轮提取的转发符号上。
 *
 * 允许的来源（值位置）：
 *   - `@shared/*`（相对路径解析到 src/shared 下同样算）的具名 import / re-export；
 *   - 注册共享文件的值 import / re-export（共享文件自身再转发也走这条）；
 *   - 上述绑定的一层本地纯别名（`const X = SharedX` / `const X = NS.X`）。
 * 本地 function/class/const 实现一律报红。**未导出该名不算违规**（白名单语义：
 * 登记了但某个端没有转发，并不制造第二份实现）；只有「确实导出了、来源却不是
 * 共享层值绑定」才报。
 */
function wrapperExtraExportProblems(fromPath, text, extraExports, sharedPath) {
  if (!extraExports || !extraExports.length) return [];
  const sf = ts.createSourceFile(fromPath, text, ts.ScriptTarget.Latest, true, scriptKindOf(fromPath));
  const want = stripModuleExt(sharedPath);
  const allowedSpec = (spec) => {
    if (!spec) return false;
    const target = resolveModuleTarget(fromPath, spec);
    return !!target && (target === want || target === SHARED_DIR || target.startsWith(`${SHARED_DIR}/`));
  };
  /** local → 导入的共享层名（仅值导入，且来源必须 allowed） */
  const allowedImports = new Map();
  const namespaceLocals = new Set();
  const aliasInits = new Map();
  const localValueDeclarations = new Set();
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st)) {
      if (!ts.isStringLiteral(st.moduleSpecifier)) continue;
      const clause = st.importClause;
      if (!clause || clause.isTypeOnly || !allowedSpec(st.moduleSpecifier.text)) continue;
      if (clause.name) allowedImports.set(clause.name.text, 'default');
      const nb = clause.namedBindings;
      if (nb && ts.isNamedImports(nb)) {
        for (const el of nb.elements) {
          if (el.isTypeOnly) continue;
          allowedImports.set(el.name.text, (el.propertyName ?? el.name).text);
        }
      } else if (nb && ts.isNamespaceImport(nb)) {
        namespaceLocals.add(nb.name.text);
      }
      continue;
    }
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.initializer) aliasInits.set(d.name.text, d.initializer);
      }
      continue;
    }
    if (
      (ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st) || ts.isEnumDeclaration(st)) &&
      st.name
    ) {
      // 同名本地声明优先于 import：运行时导出的是本地实现（TS 会报重复声明，
      // 但门禁必须按运行时语义 fail-closed）。
      localValueDeclarations.add(st.name.text);
    }
  }
  const resolveAllowed = (local, depth = 0) => {
    if (depth > 4 || localValueDeclarations.has(local)) return false;
    if (allowedImports.has(local)) return true;
    const init = aliasInits.get(local);
    if (!init) return false;
    if (ts.isIdentifier(init)) return resolveAllowed(init.text, depth + 1);
    if (
      ts.isPropertyAccessExpression(init) &&
      ts.isIdentifier(init.expression) &&
      namespaceLocals.has(init.expression.text)
    ) {
      return true;
    }
    return false;
  };

  const problems = new Set();
  const flag = (name) => {
    problems.add(
      `额外导出 ${name} 不是从共享层转发的值绑定（必须来自 @shared/* 或 ${sharedPath} 的值 import/re-export；端内本地实现 = 半迁移）`,
    );
  };
  const exportedModifier = (st) => {
    const mods = ts.canHaveModifiers(st) ? ts.getModifiers(st) : undefined;
    return !!mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
  };
  for (const st of sf.statements) {
    if (ts.isExportDeclaration(st)) {
      if (st.isTypeOnly || !st.exportClause || !ts.isNamedExports(st.exportClause)) continue;
      for (const el of st.exportClause.elements) {
        if (el.isTypeOnly || !extraExports.includes(el.name.text)) continue;
        const name = el.name.text;
        const spec = st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier) ? st.moduleSpecifier.text : null;
        if (spec) {
          if (!allowedSpec(spec)) flag(name);
        } else {
          const local = (el.propertyName ?? el.name).text;
          if (!resolveAllowed(local)) flag(name);
        }
      }
      continue;
    }
    if (!exportedModifier(st)) continue;
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && extraExports.includes(d.name.text)) {
          const init = d.initializer && unwrapExpression(d.initializer);
          if (!init || !ts.isIdentifier(init) || !resolveAllowed(init.text)) flag(d.name.text);
          continue;
        }
        if (ts.isObjectBindingPattern(d.name) && d.initializer && ts.isIdentifier(d.initializer) && namespaceLocals.has(d.initializer.text)) {
          continue;
        }
        if (ts.isObjectBindingPattern(d.name)) {
          for (const el of d.name.elements) {
            if (!ts.isBindingElement(el) || !ts.isIdentifier(el.name)) continue;
            if (extraExports.includes(el.name.text)) flag(el.name.text);
          }
        }
      }
      continue;
    }
    if (
      (ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st) || ts.isEnumDeclaration(st)) &&
      st.name &&
      extraExports.includes(st.name.text)
    ) {
      flag(st.name.text);
    }
  }
  return [...problems];
}

/**
 * R7-W：包装器 parity（纯函数，供 CLI 与 --selftest 共用）。
 * `files`：仓库根相对 posix 路径 → 文本（null = 不存在）。
 */
export function checkSharedUiWrappers(registry, files) {
  const violations = [];
  const registryKeys =
    registry && typeof registry === 'object' && !Array.isArray(registry) ? Object.keys(registry) : [];
  const unknownRegistryKeys = registryKeys.filter((key) => !SHARED_UI_REGISTRY_KEYS.has(key));
  if (
    !registry ||
    typeof registry !== 'object' ||
    Array.isArray(registry) ||
    registry.version !== 1 ||
    registry.root !== SHARED_UI_DIR ||
    registry.alias !== SHARED_UI_ALIAS ||
    !Array.isArray(registry.components) ||
    unknownRegistryKeys.length
  ) {
    violations.push(
      `R7-W ${SHARED_UI_REGISTRY} 结构非法：应为 {version:1, root:"${SHARED_UI_DIR}", alias:"${SHARED_UI_ALIAS}", components:[]}` +
        (unknownRegistryKeys.length
          ? `，且只允许这四个顶层键（未知键 ${unknownRegistryKeys.join('/')}；schema 必须 fail-closed）`
          : ''),
    );
    return violations;
  }

  const registered = new Set();
  const seenNames = new Set();
  const seenShared = new Set();
  for (const entry of registry.components) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      violations.push(`R7-W ${SHARED_UI_REGISTRY} 条目必须是对象（实际 ${JSON.stringify(entry)}）`);
      continue;
    }
    const label = typeof entry.name === 'string' && entry.name ? entry.name : '(unnamed)';
    const unknownEntryKeys = Object.keys(entry).filter((key) => !SHARED_UI_REGISTRY_ENTRY_KEYS.has(key));
    if (unknownEntryKeys.length) {
      violations.push(
        `R7-W ${label}: 注册表条目含未声明字段 ${unknownEntryKeys.join('/')}（schema fail-closed；只允许 name/shared/desktop/mobile/exports/publicExports/defaultExport/adapter/wrapperBudget/copyRunTokens）`,
      );
    }
    // adapter：可选的「哪一端是适配器」声明。键必须落在 desktop/mobile，值必须是非空
    // 说明字符串 —— 注册表要自解释为什么这一端不是纯 re-export。
    const adapterSides = new Set();
    if (entry.adapter != null) {
      if (typeof entry.adapter !== 'object' || Array.isArray(entry.adapter)) {
        violations.push(`R7-W ${label}: adapter 必须是以 desktop/mobile 为键的说明对象`);
      } else {
        for (const [side, note] of Object.entries(entry.adapter)) {
          if (!SHARED_UI_ADAPTER_SIDES.has(side)) {
            violations.push(`R7-W ${label}: adapter 只允许 desktop/mobile（未知 ${side}）`);
          } else if (typeof note !== 'string' || !note.trim()) {
            violations.push(`R7-W ${label}: adapter.${side} 必须是非空说明字符串`);
          } else {
            adapterSides.add(side);
          }
        }
      }
    }
    for (const key of ['name', 'shared', 'desktop', 'mobile']) {
      if (typeof entry?.[key] !== 'string' || !entry[key]) {
        violations.push(`R7-W 注册表条目 ${label} 缺字段 ${key}`);
      }
    }
    if (typeof entry?.shared !== 'string' || typeof entry?.desktop !== 'string' || typeof entry?.mobile !== 'string') {
      continue;
    }
    // 重复登记：同一个 name 或同一个共享文件出现两次，后一条会覆盖前一条的语义
    // （JS 对象/集合都按最后一条生效），门禁读到的与运行时可能不一致。
    if (typeof entry.name === 'string' && entry.name) {
      if (seenNames.has(entry.name)) {
        violations.push(`R7-W ${label}: 注册表重复 name（同一组件重复登记）`);
      } else {
        seenNames.add(entry.name);
      }
    }
    // 三端路径一律先规范化再判前缀：`src/shared-ui/components/../renderer/src/Old.tsx`
    // 在字符串前缀判据下会「看起来在共享层」，实际指向端内旧实现 —— R7-P 不扫它、
    // 包装器 import 它还能通过 parity，半迁移就此静默。
    const sharedPath = normalizeRepoPath(entry.shared);
    const desktopPath = normalizeRepoPath(entry.desktop);
    const mobilePath = normalizeRepoPath(entry.mobile);
    if (!sharedPath) {
      violations.push(
        `R7-W ${label}: shared 路径非法（空 / 绝对路径 / .. 穿越）：${entry.shared}；共享实现必须在 ${SHARED_UI_SHARED_PREFIX} 下`,
      );
      continue;
    }
    if (seenShared.has(sharedPath)) {
      violations.push(
        `R7-W ${label}: 注册表重复 shared 路径 ${sharedPath}（同一共享文件重复登记，包装器语义会被最后一条覆盖）`,
      );
    } else {
      seenShared.add(sharedPath);
    }
    // 分层 fail-closed：注册表本身是门禁的输入，若允许 shared 指向端内旧实现，
    // R7-P（只扫 src/shared-ui）与「包装器必须 import 共享模块」会同时失效。
    const sharedLayerOk = sharedPath.startsWith(SHARED_UI_SHARED_PREFIX);
    if (!sharedLayerOk) {
      violations.push(
        `R7-W ${label}: shared 必须在 ${SHARED_UI_SHARED_PREFIX} 下（实际 ${sharedPath}；共享实现不得留在端内）`,
      );
    }
    // 测试文件不得成为注册表目标：R7-P 对 *.test.* 整体豁免（用例里的桩无害），
    // 若注册表能把 shared 指向测试文件，包装器 import 它就能带着 electron/node
    // 依赖通过 parity —— 测试豁免与注册表叠加成完整绕过链（评审 probe6）。
    const isTestFile = (p) => /\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(p);
    if (isTestFile(sharedPath)) {
      violations.push(
        `R7-W ${label}: shared 不得指向测试文件 ${sharedPath}（R7-P 对测试文件豁免，注册表指向它会绕过纯净性扫描）`,
      );
      continue;
    }
    const sideInfo = {
      desktop: { raw: entry.desktop, path: desktopPath, prefix: SHARED_UI_DESKTOP_PREFIX, isTest: false },
      mobile: { raw: entry.mobile, path: mobilePath, prefix: SHARED_UI_MOBILE_PREFIX, isTest: false },
    };
    for (const side of ['desktop', 'mobile']) {
      const info = sideInfo[side];
      if (!info.path) {
        violations.push(
          `R7-W ${label}: ${side} 包装器路径非法（空 / 绝对路径 / .. 穿越）：${info.raw}`,
        );
      } else if (!info.path.startsWith(info.prefix)) {
        violations.push(
          `R7-W ${label}: ${side} 包装器必须在 ${info.prefix} 下（实际 ${info.path}）`,
        );
      } else if (isTestFile(info.path)) {
        info.isTest = true;
        violations.push(
          `R7-W ${label}: ${side} 包装器不得指向测试文件 ${info.path}（测试豁免会绕过 R7-P 纯净性）`,
        );
      }
    }
    // shared 越层时后续检查没有可信目标，直接跳过；desktop/mobile 越层只跳过该端
    // （共享文件仍需登记，否则会额外误报「未登记组件」）。
    if (!sharedLayerOk) continue;
    registered.add(sharedPath);
    const sharedText = files[sharedPath];
    if (typeof sharedText !== 'string') {
      violations.push(`R7-W ${label}: 共享文件不存在 ${sharedPath}`);
      continue;
    }
    const exports = parseExportedNames(sharedText, sharedPath);
    // exports 是门禁的输入：非法/空数组不能变成「跳过名字校验」的后门。
    let expectedExports = [entry.name];
    if (entry.exports != null) {
      if (
        !Array.isArray(entry.exports) ||
        !entry.exports.length ||
        !entry.exports.every((n) => typeof n === 'string' && n)
      ) {
        violations.push(`R7-W ${label}: exports 必须是非空字符串数组（实际 ${JSON.stringify(entry.exports)}）`);
      } else {
        expectedExports = entry.exports;
      }
    }
    for (const name of expectedExports) {
      if (!exports.has(name)) {
        violations.push(`R7-W ${label}: 共享文件未导出命名导出 ${name}（${sharedPath}）`);
      }
    }

    // 公开导出面（评审 major）：只校验 exports（共享导出名）会漏掉消费点真正
    // import 的名字。publicExports 把公开别名映射到共享导出名；defaultExport 单独
    // 登记 default 指向哪个共享导出。两者都是门禁输入，非法值一律 fail-closed。
    const publicBindings = [];
    const declaredPublicNames = new Set();
    let defaultSharedExport = null;
    if (entry.publicExports != null) {
      if (typeof entry.publicExports !== 'object' || Array.isArray(entry.publicExports)) {
        violations.push(
          `R7-W ${label}: publicExports 必须是 { 公开导出名: 共享导出名 } 对象（实际 ${JSON.stringify(entry.publicExports)}）`,
        );
      } else {
        for (const [publicName, sharedName] of Object.entries(entry.publicExports)) {
          // 即使映射目标非法，公开名本身已声明：不要让它再触发一条
          // 「未登记的额外导出」级联噪音，真实问题由下面的映射校验报出。
          if (publicName && publicName !== 'default') declaredPublicNames.add(publicName);
          if (!publicName || typeof sharedName !== 'string' || !sharedName) {
            violations.push(`R7-W ${label}: publicExports.${publicName || '(empty)'} 必须是非空共享导出名`);
          } else if (publicName === 'default') {
            violations.push(`R7-W ${label}: publicExports 不得声明 default（default 必须用 defaultExport 单独登记）`);
          } else if (!expectedExports.includes(sharedName)) {
            violations.push(
              `R7-W ${label}: publicExports.${publicName} 指向未登记的共享导出 ${sharedName}（必须落在 exports 内）`,
            );
          } else if (publicName !== sharedName) {
            // 同名公开名已由上面的 exports 循环覆盖，避免同一问题重复报两遍。
            publicBindings.push({ publicName, sharedName });
          }
        }
      }
    }
    if (entry.defaultExport != null) {
      if (typeof entry.defaultExport !== 'string' || !entry.defaultExport) {
        violations.push(
          `R7-W ${label}: defaultExport 必须是非空共享导出名（实际 ${JSON.stringify(entry.defaultExport)}）`,
        );
      } else if (!expectedExports.includes(entry.defaultExport)) {
        violations.push(
          `R7-W ${label}: defaultExport=${entry.defaultExport} 未在 exports 中登记（default 只能映射到已登记的共享导出）`,
        );
      } else {
        defaultSharedExport = entry.defaultExport;
      }
    }

    // 额外导出（合法转发的纯逻辑符号，如 changeStatCh / orbitStarPath）：
    // 必须显式登记，且不得与 exports/publicExports/default 重叠。
    const extraExports = new Set();
    if (entry.extraExports != null) {
      if (
        !Array.isArray(entry.extraExports) ||
        !entry.extraExports.every((n) => typeof n === 'string' && n)
      ) {
        violations.push(`R7-W ${label}: extraExports 必须是字符串数组（实际 ${JSON.stringify(entry.extraExports)}）`);
      } else {
        for (const name of entry.extraExports) {
          if (
            expectedExports.includes(name) ||
            publicBindings.some((b) => b.publicName === name) ||
            name === 'default'
          ) {
            violations.push(`R7-W ${label}: extraExports.${name} 与 exports/publicExports/default 重复`);
          } else {
            extraExports.add(name);
          }
        }
      }
    }

    // 预算 schema 严格校验：缺键/拼错键不得静默回落到宽松默认（评审 major）。
    const budgetCheck = validateWrapperBudget(entry.wrapperBudget, label);
    violations.push(...budgetCheck.violations);
    const budget = budgetCheck.budget;
    for (const key of SHARED_UI_WRAPPER_BUDGET_KEYS) {
      if (budget[key] > SHARED_UI_WRAPPER_BUDGET_HARD[key]) {
        violations.push(
          `R7-W ${label}: wrapperBudget.${key}=${budget[key]} 超过硬上限 ${SHARED_UI_WRAPPER_BUDGET_HARD[key]}（包装器只能是薄壳）`,
        );
      }
    }
    // copyRunTokens 允许按条目微调（不同组件的 token 密度不同），但绝不允许把
    // 反抄判据调到「抄整份实现也不报」。超硬上限 = 违规，且按硬上限执行。
    let copyRunLimit = SHARED_UI_COPY_RUN_DEFAULT;
    if (entry.copyRunTokens != null) {
      if (!Number.isFinite(entry.copyRunTokens) || entry.copyRunTokens <= 0) {
        violations.push(`R7-W ${label}: copyRunTokens=${entry.copyRunTokens} 非法（必须是正数）`);
      } else if (entry.copyRunTokens > SHARED_UI_COPY_RUN_HARD_MAX) {
        violations.push(
          `R7-W ${label}: copyRunTokens=${entry.copyRunTokens} 超过硬上限 ${SHARED_UI_COPY_RUN_HARD_MAX}（注册表不得关掉反抄判据）`,
        );
        copyRunLimit = SHARED_UI_COPY_RUN_HARD_MAX;
      } else {
        copyRunLimit = entry.copyRunTokens;
      }
    }
    // 反抄阈值必须随共享件规模收缩：固定的 40 token 对小共享件（RaceHorse /
    // DiffStat 一类）形同虚设 —— 整份实现抄进包装器后公共 run 仍 < 40，预算也够。
    // 取 min(配置值, max(4, floor(共享 token 数 / 2)))：抄一半以上必然报红。
    const sharedTokens = tokenizeForCopy(stripCommentsForTokens(sharedText)).length;
    const derivedCopyLimit = Math.max(4, Math.floor(sharedTokens / 2));
    const effectiveCopyLimit = Math.min(copyRunLimit, derivedCopyLimit);

    for (const side of ['desktop', 'mobile']) {
      const info = sideInfo[side];
      // 越层/非法/测试路径已在上面报过；这里不再用错误路径做 import/预算检查，避免重复噪音。
      if (!info.path || !info.path.startsWith(info.prefix) || info.isTest) continue;
      const wrapperPath = info.path;
      const text = files[wrapperPath];
      if (typeof text !== 'string') {
        violations.push(`R7-W ${label}: ${side} 包装器不存在 ${wrapperPath}`);
        continue;
      }
      const refProblems = wrapperReferenceProblems(
        wrapperPath,
        text,
        sharedPath,
        expectedExports,
        adapterSides.has(side),
        publicBindings,
        defaultSharedExport,
      );
      for (const problem of refProblems) {
        violations.push(`R7-W ${label}: ${side} 包装器${problem}`);
      }
      // extraExports 只登记导出名是不够的：必须校验它确实从共享层转发
      // （评审 major：同名端内实现藏在白名单里 = 契约 202 的半迁移）。
      for (const problem of wrapperExtraExportProblems(wrapperPath, text, [...extraExports], sharedPath)) {
        violations.push(`R7-W ${label}: ${side} 包装器${problem}`);
      }
      const stats = wrapperStats(text, wrapperPath);
      let budgetExceeded = false;
      for (const key of Object.keys(budget)) {
        if (stats[key] > budget[key]) {
          budgetExceeded = true;
          violations.push(
            `R7-W ${label}: ${side} 包装器 ${key}=${stats[key]} 超预算 ${budget[key]}（${wrapperPath}；超出即端内仍维护第二份实现）`,
          );
        }
      }
      // 枚举包装器实际的值导出：任何未登记的额外导出都可能是「共享件在 + 端内
      // 旧实现」。合法转发（changeStatCh / orbitStarPath）走 extraExports 登记。
      // 仅在该包装器没有更根本的问题时枚举：已被判「未 import/半迁移/超预算」时
      // 再逐条报额外导出只会稀释信号（且会让既有反例的期望计数失真）。
      if (refProblems.length === 0 && !budgetExceeded) {
        const wrapperValueExports = parseExportedNames(text, wrapperPath);
        const allowedValueExports = new Set([
          ...expectedExports,
          ...declaredPublicNames,
          ...publicBindings.map((b) => b.publicName),
          ...(defaultSharedExport ? ['default'] : []),
          ...extraExports,
        ]);
        for (const exportedName of wrapperValueExports) {
          if (!allowedValueExports.has(exportedName)) {
            violations.push(
              `R7-W ${label}: ${side} 包装器存在未登记的额外导出 ${exportedName}（${wrapperPath}；新增导出必须登记到 exports/publicExports/extraExports）`,
            );
          }
        }
      }
      // 反抄比对同样剥注释：共享件里的注释位置不能把连续代码 run 切断
      // （否则「注释插在参数列表中间」就成了整份复制的免检通道）。
      const run = longestCommonTokenRun(stripCommentsForTokens(sharedText), stripCommentsForTokens(text));
      if (run > effectiveCopyLimit) {
        violations.push(
          `R7-D 反抄 ${label}: ${side} 包装器内联旧实现（与共享组件最长公共 token run ${run} > ${effectiveCopyLimit}；${wrapperPath}）`,
        );
      }
    }
  }

  // 未登记组件：提取即登记，禁止「共享件在、注册表不知道」。
  for (const relPath of Object.keys(files)) {
    if (!relPath.startsWith(`${SHARED_UI_DIR}/components/`)) continue;
    if (!relPath.endsWith('.tsx') || /\.(?:test|spec)\.tsx$/u.test(relPath)) continue;
    if (!registered.has(relPath)) {
      violations.push(`R7-W ${relPath}: 未在 ${SHARED_UI_REGISTRY} 登记（提取组件必须同时登记共享/桌面/移动三处）`);
    }
  }
  return violations;
}

// ---------------------------------------------------------------- R7-C helpers

/**
 * 取对象字面量的属性初始化表达式（**JS 语义：重复键取最后一条**）。
 *
 * 早前返回第一条：`alias: { '@shared-ui': resolve('src/shared-ui'),
 * '@shared-ui': resolve('src/shared-ui-old') }` 实际解析到 old，门禁却读第一条
 * 判「正确」（评审阻断）。同理 `renderer: {...}, renderer: {}` 会被后者覆盖。
 */
function objectProperty(objNode, name) {
  if (!objNode || !ts.isObjectLiteralExpression(objNode)) return null;
  let found = null;
  for (const prop of objNode.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const n = prop.name;
    const key =
      ts.isIdentifier(n) || ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) ? n.text : null;
    if (key === name) found = prop.initializer;
  }
  return found;
}

/** 对象字面量里重复出现的属性键（重复键 = 配置歧义，R7-C 一律 fail-closed）。 */
function duplicatePropertyNames(objNode) {
  if (!objNode || !ts.isObjectLiteralExpression(objNode)) return [];
  const seen = new Set();
  const dup = new Set();
  for (const prop of objNode.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const n = prop.name;
    const key =
      ts.isIdentifier(n) || ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) ? n.text : null;
    if (!key) continue;
    if (seen.has(key)) dup.add(key);
    seen.add(key);
  }
  return [...dup];
}

/** 重复键问题描述（供各配置判据统一使用）。 */
function duplicateKeysProblem(objNode, label) {
  const dups = duplicatePropertyNames(objNode);
  return dups.length ? `${label} 存在重复键 ${dups.join(' / ')}（JS 取最后一条，配置歧义必须消除）` : null;
}

/**
 * 只在**顶层**变量声明里找指定名字的初始化表达式。
 *
 * 早前递归全 AST：在文件前部某个**未被调用的函数**里放一份
 * `const ROOTS = [join(PKG_ROOT, 'src', 'shared-ui')]` 诱饵，就能满足结构判据，
 * 而真正生效的顶层 ROOTS 里没有 shared-ui（评审阻断）。同名顶层声明出现多次
 * 同样 fail-closed（返回 null）。
 */
function topLevelInitializer(sf, name) {
  const inits = [];
  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st)) continue;
    for (const d of st.declarationList.declarations) {
      if (ts.isIdentifier(d.name) && d.name.text === name && d.initializer) inits.push(d.initializer);
    }
  }
  return inits.length === 1 ? inits[0] : null;
}

/** 剥掉 `as const` / `satisfies` / 括号 / 类型断言，拿到实际初始化表达式。 */
function unwrapExpression(node) {
  let cur = node;
  while (
    cur &&
    (ts.isAsExpression(cur) ||
      ts.isSatisfiesExpression(cur) ||
      ts.isParenthesizedExpression(cur) ||
      ts.isTypeAssertionExpression(cur))
  ) {
    cur = cur.expression;
  }
  return cur;
}

/**
 * 仓库根相对路径求值，**允许结果就是仓库根 `''`**。
 *
 * `resolveConfigPath` 把「仓库根」当作非法（配置里的相对路径不该指向根），
 * 但 `const PKG_ROOT = join(import.meta.dirname, '..')` 的求值结果恰恰是根。
 * 这里单独实现：相对路径只允许「配置目录本身需要的」前导 `..`，其余位置出现
 * `..` 一律拒绝（与 resolveConfigPath 同口径，防 `src/shared-ui/../old` 绕回）。
 */
function resolveRepoPathAllowRoot(raw, baseDir) {
  if (typeof raw !== 'string' || !raw) return null;
  const slashed = raw.replace(/\\/gu, '/');
  if (slashed.startsWith('/') || /^[A-Za-z]:\//u.test(slashed)) {
    const root = posix.normalize(PKG_ROOT.replace(/\\/gu, '/').replace(/\/+$/u, ''));
    if (slashed.split('/').includes('..')) return null;
    const abs = posix.normalize(slashed);
    if (abs === root) return '';
    if (abs.startsWith(`${root}/`)) return abs.slice(root.length + 1);
    return abs; // 仓库外：保留原样，调用方的精确比较必然失败
  }
  const rawSegs = slashed.replace(/^\.\//u, '').split('/').filter((s) => s && s !== '.');
  let leading = 0;
  while (rawSegs[leading] === '..') leading += 1;
  const allowedClimbs = baseDir ? baseDir.split('/').filter(Boolean).length : 0;
  if (leading > allowedClimbs) return null;
  if (rawSegs.slice(leading).includes('..')) return null;
  const resolved = posix.normalize(posix.join(baseDir, slashed));
  if (resolved === '.') return '';
  if (!resolved || resolved === '..' || resolved.startsWith('../') || resolved.split('/').includes('..')) return null;
  return resolved;
}

/** 把若干字符串片段依次拼到已知仓库相对路径上（`..` 只能回退、不能越出根）。 */
function joinRepoFragments(base, fragments) {
  const segs = base ? base.split('/').filter(Boolean) : [];
  for (const fragment of fragments) {
    if (!ts.isStringLiteral(fragment) && !ts.isNoSubstitutionTemplateLiteral(fragment)) return null;
    for (const seg of fragment.text.replace(/\\/gu, '/').split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (!segs.length) return null;
        segs.pop();
        continue;
      }
      segs.push(seg);
    }
  }
  return segs.join('/');
}

/**
 * 把「仓库根常量」的初始化表达式静态求值成仓库根相对路径（`''` = 仓库根）。
 *
 * 支持本仓真实写法：
 *   · `const PKG_ROOT = join(import.meta.dirname, '..')`（scripts/*）
 *   · `const ROOT = join(__dirname, '..')`（test/*）
 *   · `const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)))`
 *   · `const PKG_ROOT = '/abs/path/to/repo'`（绝对路径按仓库根比较）
 * 任何无法求值 / 求值越出仓库根 → null（fail-closed）。
 */
function staticRepoRootPath(node, sf, fileDir, depth = 0) {
  if (!node || depth > 6) return null;
  const value = unwrapExpression(node);
  if (ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value)) {
    return resolveRepoPathAllowRoot(value.text, fileDir);
  }
  if (ts.isIdentifier(value)) {
    if (value.text === '__dirname') return fileDir;
    const init = topLevelInitializer(sf, value.text);
    return init ? staticRepoRootPath(init, sf, fileDir, depth + 1) : null;
  }
  if (ts.isPropertyAccessExpression(value) && value.getText(sf) === 'import.meta.dirname') {
    return fileDir;
  }
  if (ts.isCallExpression(value)) {
    const callee = dottedCalleeName(value.expression);
    if (callee === 'join' || callee === 'path.join' || callee === 'resolve' || callee === 'path.resolve') {
      if (!value.arguments.length) return null;
      const base = staticRepoRootPath(value.arguments[0], sf, fileDir, depth + 1);
      if (base === null) return null;
      return joinRepoFragments(base, value.arguments.slice(1));
    }
    if (callee === 'fileURLToPath' && value.arguments[0]) {
      return staticRepoRootPath(value.arguments[0], sf, fileDir, depth + 1);
    }
    return null;
  }
  if (ts.isNewExpression(value) && ts.isIdentifier(value.expression) && value.expression.text === 'URL') {
    const args = value.arguments ?? [];
    if (args.length < 2) return null;
    const base = args[1];
    if (!(ts.isPropertyAccessExpression(base) && base.getText(sf) === 'import.meta.url')) return null;
    const first = args[0];
    if (!ts.isStringLiteral(first) && !ts.isNoSubstitutionTemplateLiteral(first)) return null;
    return resolveRepoPathAllowRoot(first.text, fileDir);
  }
  return null;
}

/**
 * 标识符是否**静态求值为仓库根**（PKG_ROOT / ROOT 的唯一放行口径）。
 *
 * 评审阻断：早前按名字直接放行 —— `const ROOT = '/nonexistent'`、
 * `const PKG_ROOT = '/somewhere-else'`、函数内诱饵声明全部判绿，真实扫描的
 * 却是别的目录。现在必须回溯**唯一顶层初始化表达式**并求值到仓库根。
 */
function identifierResolvesToRepoRoot(sf, name, fileDir) {
  const init = topLevelInitializer(sf, name);
  if (!init) return false;
  return staticRepoRootPath(init, sf, fileDir) === '';
}

/** 按变量名找**顶层** `const NAME = [...]` 的数组字面量（找不到/重复声明返回 null）。 */
function arrayLiteralByName(sf, name) {
  const init = unwrapExpression(topLevelInitializer(sf, name));
  return init && ts.isArrayLiteralExpression(init) ? init : null;
}

function stringLiteralElements(arrayNode) {
  return arrayNode.elements.filter((el) => ts.isStringLiteral(el)).map((el) => el.text);
}

/** 按变量名找**顶层** `const NAME = {...}` 的对象字面量（找不到/重复声明返回 null）。 */
function objectLiteralByName(sf, name) {
  const init = unwrapExpression(topLevelInitializer(sf, name));
  return init && ts.isObjectLiteralExpression(init) ? init : null;
}

/**
 * 把扫描根数组里的一个元素解析成仓库根相对路径。
 *
 * 支持 `'src/shared-ui'` 与 `join(PKG_ROOT, 'src', 'shared-ui')` 两种真实写法：
 * hooks-guard 用的是后者，只认字符串字面量会把「真的接了线」误报成没接。
 *
 * CallExpression 分支必须复用 `resolvePathExpression` 的**首参校验**：
 * 早前直接 `arguments.slice(1)` 拼接、完全不看首参，`join('/nonexistent',
 * 'src', 'shared-ui')` 或 `join(SOME_VAR, ...)` 会被判成「已接 shared-ui」，
 * 而真实守卫扫描的是不存在的目录（评审阻断）。首参只认
 * **可静态求值到仓库根的 PKG_ROOT / ROOT** / __dirname / 字符串字面量，
 * 其余一律 null（fail-closed）。名字本身不再放行 —— `const ROOT = '/nonexistent'`
 * 曾按名直接判绿（评审阻断）。
 */
function pathExprToRepoPath(node, sf, fileDir = '') {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    // 扫描根数组里的字符串一律按仓库根相对路径解释。
    return resolveConfigPath(node.text, '');
  }
  if (ts.isCallExpression(node)) {
    const first = node.arguments[0];
    let callBase = '';
    if (ts.isIdentifier(first) && first.text === '__dirname') {
      callBase = fileDir;
    } else if (
      ts.isIdentifier(first) &&
      (first.text === 'PKG_ROOT' || first.text === 'ROOT')
    ) {
      // 必须真的求值到仓库根：初始化表达式缺失 / 指向别处 / 同名多声明一律拒绝。
      if (!identifierResolvesToRepoRoot(sf, first.text, fileDir)) return null;
      callBase = '';
    } else if (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first)) {
      callBase = '';
    } else {
      return null;
    }
    const targets = resolvePathExpression(node, sf, callBase, 0, fileDir);
    return targets.length === 1 ? targets[0] : null;
  }
  return null;
}

/** R7-C：某个扫描根数组必须结构上包含 `src/shared-ui`（非文本计数）。 */
function arrayRootsProblem(text, fileName, arrayName, label) {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKindOf(fileName));
  const arr = arrayLiteralByName(sf, arrayName);
  if (!arr) return `${label} 缺少/重复声明 ${arrayName} 数组（结构变化，fail-closed）`;
  const fileDir = posix.dirname(fileName);
  const found = arr.elements.map((el) => pathExprToRepoPath(el, sf, fileDir)).filter(Boolean);
  return found.includes(SHARED_UI_DIR) ? null : `${label} 的 ${arrayName} 未包含 '${SHARED_UI_DIR}'`;
}

/** R7 自身的扫描根必须覆盖 `src`（或显式 `src/shared-ui`），否则 R7-P 空转。 */
function selfScanRootsProblem(text, fileName = 'scripts/check-reuse.mjs') {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKindOf(fileName));
  const arr = arrayLiteralByName(sf, 'SCAN_ROOTS');
  if (!arr) return '缺少/重复声明 SCAN_ROOTS 数组（结构变化，fail-closed）';
  const found = arr.elements
    .map((el) => pathExprToRepoPath(el, sf, posix.dirname(fileName)))
    .filter(Boolean);
  return found.includes('src') || found.includes(SHARED_UI_DIR)
    ? null
    : "SCAN_ROOTS 必须包含 'src'（或 'src/shared-ui'），否则 R7-P 不再扫描共享层";
}

/**
 * R7-C：coverage-guard 的分区接线必须**结构上**真的存在。
 *
 * 早前按 `src/shared-ui` 文本出现次数判定：删掉真正的 PARTITIONS 条目、只留
 * 注释或自检样例，计数仍然满足 → 分区静默消失而门禁全绿。这里解析 AST，
 * 要求存在 `{ key: 'src/shared-ui', test: (f) => f.startsWith('src/shared-ui/') }`。
 */
/**
 * test 函数是否**结构上**等价于 `f.startsWith('src/shared-ui/')`（或由若干
 * `f.startsWith(...)` 组成的 `||` 链，其中至少一条是 shared-ui）。
 *
 * 只做 `getText().includes(...)` 会被注释满足；递归找 `startsWith` 调用又会被
 * `if (false) return f.startsWith('src/shared-ui/'); return false;` 满足
 * （评审实证：分区实际永不命中）。这里要求：
 *   · 恰好一个普通参数，且接收者必须是该参数；
 *   · 函数体是单个表达式，或块内**唯一一条** `return <表达式>`；
 *   · 表达式只允许 startsWith 调用与 `||` 组合（`&&` / 条件分支一律拒绝）。
 */
function isSharedUiTestFunction(expr) {
  if (!ts.isArrowFunction(expr) && !ts.isFunctionExpression(expr)) return false;
  const mods = ts.canHaveModifiers(expr) ? (ts.getModifiers(expr) ?? []) : [];
  if (mods.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)) return false;
  if (expr.asteriskToken) return false;
  if (expr.parameters.length !== 1) return false;
  const param = expr.parameters[0];
  if (param.dotDotDotToken || !ts.isIdentifier(param.name)) return false;
  const paramName = param.name.text;

  const evaluate = (node) => {
    if (ts.isParenthesizedExpression(node)) return evaluate(node.expression);
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === paramName &&
      node.expression.name.text === 'startsWith' &&
      node.arguments.length === 1 &&
      (ts.isStringLiteral(node.arguments[0]) || ts.isNoSubstitutionTemplateLiteral(node.arguments[0]))
    ) {
      return { valid: true, shared: node.arguments[0].text === `${SHARED_UI_DIR}/` };
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
      const left = evaluate(node.left);
      const right = evaluate(node.right);
      return { valid: left.valid && right.valid, shared: left.shared || right.shared };
    }
    return { valid: false, shared: false };
  };

  let bodyExpr = null;
  if (ts.isBlock(expr.body)) {
    if (expr.body.statements.length !== 1) return false;
    const only = expr.body.statements[0];
    if (!ts.isReturnStatement(only) || !only.expression) return false;
    bodyExpr = only.expression;
  } else {
    bodyExpr = expr.body;
  }
  const result = evaluate(bodyExpr);
  return result.valid && result.shared;
}

function coveragePartitionProblem(text, label) {
  const sf = ts.createSourceFile('scripts/coverage-guard.mjs', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const partitions = arrayLiteralByName(sf, 'PARTITIONS');
  if (!partitions) return `${label} 无法解析 PARTITIONS 数组（结构变化，fail-closed）`;
  const keyOf = (entry) => {
    const key = objectProperty(entry, 'key');
    return key && (ts.isStringLiteral(key) || ts.isNoSubstitutionTemplateLiteral(key)) ? key.text : null;
  };
  const entries = partitions.elements.filter(
    (el) => ts.isObjectLiteralExpression(el) && keyOf(el) === SHARED_UI_DIR,
  );
  if (!entries.length) return `${label} 的 PARTITIONS 缺少 key === '${SHARED_UI_DIR}' 的分区条目`;
  // PARTITIONS.find 取第一条：同名分区出现多次时，后面的条目永远不生效。
  if (entries.length > 1) return `${label} 的 PARTITIONS 存在 ${entries.length} 条 key === '${SHARED_UI_DIR}' 的分区（find 只取第一条，重复即歧义）`;
  const entry = entries[0];
  const dup = duplicateKeysProblem(entry, `${label} 的 ${SHARED_UI_DIR} 分区`);
  if (dup) return dup;
  const test = objectProperty(entry, 'test');
  if (!test || !isSharedUiTestFunction(test)) {
    return `${label} 的 ${SHARED_UI_DIR} 分区缺少结构化的 startsWith('${SHARED_UI_DIR}/') 判据（注释 / 条件分支 / 注释里的字符串都不算）`;
  }
  return null;
}

/** R7-C：ui-guard 的四个扫描根数组必须各自包含 'src/shared-ui'（结构判定，非文本计数）。 */
const UI_GUARD_ROOT_ARRAYS = ['SCAN_ROOTS', 'U2_SCAN_ROOTS', 'U3_SCAN_ROOTS', 'U4_SCAN_ROOTS'];
function uiGuardRootsProblem(text, label) {
  const sf = ts.createSourceFile('scripts/ui-guard.mjs', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const missing = [];
  for (const name of UI_GUARD_ROOT_ARRAYS) {
    const arr = arrayLiteralByName(sf, name);
    if (!arr) {
      missing.push(`${name}（缺数组）`);
      continue;
    }
    // 与 hooks-guard 同口径：既认字符串字面量，也认 join(PKG_ROOT, ...) 结构；
    // 首参必须能证明是仓库根（bogus 首参 fail-closed）。
    const fileDir = posix.dirname('scripts/ui-guard.mjs');
    const roots = arr.elements.map((el) => pathExprToRepoPath(el, sf, fileDir)).filter(Boolean);
    if (!roots.includes(SHARED_UI_DIR)) missing.push(name);
  }
  return missing.length ? `${label} 扫描根 ${missing.join(' / ')} 未包含 '${SHARED_UI_DIR}'` : null;
}

function unwrapConfigExpression(node) {
  let cur = node;
  while (
    cur &&
    (ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isSatisfiesExpression(cur) ||
      ts.isNonNullExpression(cur))
  ) {
    cur = cur.expression;
  }
  return cur;
}

function collectConfigBlockReturns(block) {
  const returns = [];
  const visit = (node) => {
    if (node !== block && (ts.isFunctionLike(node) || ts.isClassLike(node))) return;
    if (ts.isReturnStatement(node)) returns.push(node);
    ts.forEachChild(node, visit);
  };
  for (const statement of block.statements) visit(statement);
  return returns;
}

function findDefineConfigObject(sf) {
  // 只认顶层 `export default defineConfig({...})` 或函数式 `defineConfig((env) => ({...}))` /
  // 块体唯一且位于函数顶层 return：递归全 AST 会被文件前部未调用的诱饵配置满足，而真正生效的导出对象里没有接线。
  for (const st of sf.statements) {
    if (!ts.isExportAssignment(st) || st.isExportEquals) continue;
    const expr = st.expression;
    if (!ts.isCallExpression(expr) || !ts.isIdentifier(expr.expression) || expr.expression.text !== 'defineConfig' || !expr.arguments.length) continue;
    const arg = expr.arguments[0];
    if (ts.isObjectLiteralExpression(arg)) return arg;
    if (ts.isArrowFunction(arg)) {
      let body = unwrapConfigExpression(arg.body);
      if (ts.isBlock(body)) {
        const returns = collectConfigBlockReturns(body);
        if (returns.length !== 1 || returns[0].parent !== body || !returns[0].expression) continue;
        body = unwrapConfigExpression(returns[0].expression);
      }
      if (ts.isObjectLiteralExpression(body)) return body;
    }
  }
  return null;
}

function findDefaultExportObject(sf) {
  for (const st of sf.statements) {
    if (ts.isExportAssignment(st) && ts.isObjectLiteralExpression(st.expression)) return st.expression;
  }
  return null;
}

function parseDefineConfig(relPath, text) {
  const sf = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, scriptKindOf(relPath));
  const root = findDefineConfigObject(sf);
  if (!root) return { error: `${relPath} 无法解析出 defineConfig({...})（配置结构变化或文件损坏）` };
  return { sf, root };
}

function parseDefaultExportObject(relPath, text) {
  const sf = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, scriptKindOf(relPath));
  const root = findDefaultExportObject(sf);
  if (!root) return { error: `${relPath} 无法解析出 export default {...}（配置结构变化或文件损坏）` };
  return { sf, root };
}

function parseJsonc(relPath, text) {
  const parsed = ts.parseConfigFileTextToJson(relPath, text);
  if (parsed.error) {
    return { error: `${relPath} 不是合法 JSON(C)：${ts.flattenDiagnosticMessageText(parsed.error.messageText, ' ')}` };
  }
  return { json: parsed.config ?? {} };
}

/**
 * 把配置里的目标路径解析成**仓库根相对** posix 路径（组合求值 + 规范化）。
 *
 * `baseDir` 是配置文件相对仓库根的目录（根配置 ''，mobile/* 配置 'mobile'）。
 * 返回 null 表示不可信：爬出仓库根、或规范化路径里还夹着 `..`
 * （`src/shared-ui/../shared-ui-old` 这类近似路径必须当场拒绝，不能靠子串蒙混）。
 */
function resolveConfigPath(raw, baseDir) {
  if (typeof raw !== 'string' || !raw) return null;
  const slashed = raw.replace(/\\/gu, '/');
  const root = posix.normalize(PKG_ROOT.replace(/\\/gu, '/').replace(/\/+$/u, ''));
  // 绝对路径：只按仓库根比较（早前 `endsWith('/src/shared-ui')` 会接受仓库外的
  // `/x/src/shared-ui`，实际解析到别处）。
  if (slashed.startsWith('/') || /^[A-Za-z]:\//u.test(slashed)) {
    if (slashed.split('/').includes('..')) return null;
    const abs = posix.normalize(slashed);
    if (abs === root) return '';
    if (abs.startsWith(`${root}/`)) return abs.slice(root.length + 1);
    return abs; // 仓库外：保留原样，调用方的精确比较必然失败
  }
  const norm = posix.normalize(slashed).replace(/^\.\//u, '').replace(/\/+$/u, '');
  if (!norm || norm === '.') return null;
  const allowedClimbs = baseDir ? baseDir.split('/').filter(Boolean).length : 0;
  // 先在**规范化之前**检查原始段：posix.normalize 会把 `src/shared-ui/../shared-ui`
  // 直接折叠回 `src/shared-ui`，事后再查 `..` 永远查不到。只允许配置目录本身需要
  // 的前导 `..`（根配置 0 个、mobile/* 1 个），其余位置出现 `..` 一律拒绝。
  const rawSegs = slashed.replace(/^\.\//u, '').split('/').filter((s) => s && s !== '.');
  let leading = 0;
  while (rawSegs[leading] === '..') leading += 1;
  if (leading > allowedClimbs) return null;
  if (rawSegs.slice(leading).includes('..')) return null;
  const resolved = posix.normalize(posix.join(baseDir, norm));
  if (!resolved || resolved === '.' || resolved === '..' || resolved.startsWith('../') || resolved.split('/').includes('..')) {
    return null;
  }
  return resolved;
}

/** tailwind content 必须精确覆盖 `src/shared-ui` 目录下的文件（含 glob），
 *  且必须覆盖 `.tsx` —— `./src/shared-ui/** /*.md` 之类的 glob 虽然路径正确、
 *  也含 `**`，但组件类名不会被 Tailwind 收集（构建不报错、样式静默缺失）。 */
function isSharedUiContentGlob(raw, baseDir) {
  const p = resolveConfigPath(raw, baseDir);
  if (!p || !p.startsWith(`${SHARED_UI_DIR}/`) || !p.includes('**')) return false;
  const tail = p.slice(p.indexOf('**'));
  // `** / *`（全文件）、`** / *.tsx`、`** / *.{ts,tsx}` 覆盖组件；`** / *.md` 不覆盖。
  if (/^\*\*\/\*$/u.test(tail)) return true;
  if (/\{ts,tsx\}/u.test(tail)) return true;
  if (/\.tsx$/u.test(tail)) return true;
  return false;
}

/** tsconfig paths 映射必须精确是 `src/shared-ui/*`（按配置目录解析后比较）。 */
function isSharedUiPathMapping(raw, baseDir) {
  return resolveConfigPath(raw, baseDir) === `${SHARED_UI_DIR}/*`;
}

/** tsconfig include 必须精确覆盖 `src/shared-ui` 的组件源文件（不接受
 *  shared-ui-old 之类近似名，也不接受 `src/shared-ui/foo` 这种只覆盖子路径、
 *  把 `.tsx` 组件排除在 tsc program 之外的写法）。 */
function isSharedUiInclude(raw, baseDir) {
  const p = resolveConfigPath(raw, baseDir);
  if (!p) return false;
  if (p === SHARED_UI_DIR || p === `${SHARED_UI_DIR}/**` || p === `${SHARED_UI_DIR}/**/*`) return true;
  if (p.startsWith(`${SHARED_UI_DIR}/components/`) && (p.includes('**/*') || p.endsWith('/*.tsx'))) return true;
  return false;
}

/**
 * 把 alias 值表达式解析成候选仓库根相对路径（组合求值，不做子串匹配）。
 *
 * 覆盖真实写法：
 *   · `resolve('src/shared-ui')` / `resolve('src', 'shared-ui')`（cwd = 仓库根）
 *   · `resolve(__dirname, '../src/shared-ui')`（配置文件目录基准）
 *   · `join(PKG_ROOT, 'src', 'shared-ui')`（PKG_ROOT 必须静态求值到仓库根）
 *   · `fileURLToPath(new URL('../src/shared-ui', import.meta.url))`（mobile/vite 写法）
 *   · 模块级常量 `const SHARED_UI_DIR = ...`（**唯一顶层**声明回溯）
 *
 * `fileDir` 是源文件所在目录（用于求值 `import.meta.dirname` / `__dirname` /
 * `PKG_ROOT` 的初始化表达式）；配置类调用与 baseDir 相同，扫描根数组则显式传入。
 *
 * 任何无法静态求值的实参（变量拼接、动态 import.meta、同名多声明）一律返回 [] ——
 * fail-closed，不允许「看不懂就放行」。
 */
function resolvePathExpression(node, sf, baseDir, depth = 0, fileDir = baseDir) {
  if (!node || depth > 6) return [];
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    const p = resolveConfigPath(node.text, baseDir);
    return p == null ? [] : [p];
  }
  if (ts.isIdentifier(node)) {
    if (node.text === '__dirname') return [baseDir];
    // 仓库根常量：不再按名字放行，必须回溯唯一顶层初始化并求值到仓库根。
    if (node.text === 'PKG_ROOT' || node.text === 'ROOT') {
      return identifierResolvesToRepoRoot(sf, node.text, fileDir) ? [''] : [];
    }
    const init = topLevelInitializer(sf, node.text);
    return init ? resolvePathExpression(init, sf, baseDir, depth + 1, fileDir) : [];
  }
  if (ts.isCallExpression(node)) {
    const callee = dottedCalleeName(node.expression);
    if (callee === 'resolve' || callee === 'path.resolve' || callee === 'join' || callee === 'path.join') {
      const args = node.arguments;
      if (!args.length) return [];
      let base = '';
      let rest = args;
      const first = args[0];
      if (ts.isIdentifier(first) && first.text === '__dirname') {
        base = baseDir;
        rest = args.slice(1);
      } else if (ts.isIdentifier(first) && (first.text === 'PKG_ROOT' || first.text === 'ROOT')) {
        if (!identifierResolvesToRepoRoot(sf, first.text, fileDir)) return [];
        base = '';
        rest = args.slice(1);
      } else if (!ts.isStringLiteral(first) && !ts.isNoSubstitutionTemplateLiteral(first)) {
        return [];
      }
      const parts = [];
      for (const a of rest) {
        if (!ts.isStringLiteral(a) && !ts.isNoSubstitutionTemplateLiteral(a)) return [];
        parts.push(a.text);
      }
      const p = resolveConfigPath(parts.join('/'), base);
      return p == null ? [] : [p];
    }
    if (callee === 'fileURLToPath' && node.arguments[0]) {
      return resolveUrlExpression(node.arguments[0], baseDir, depth + 1);
    }
    return [];
  }
  if (ts.isNewExpression(node)) return resolveUrlExpression(node, baseDir, depth);
  return [];
}

/** `new URL('<相对路径>', import.meta.url)`：以配置文件所在目录为基准解析。 */
function resolveUrlExpression(node, baseDir, depth) {
  if (depth > 6) return [];
  if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'URL') {
    const args = node.arguments ?? [];
    if (!args.length) return [];
    const first = args[0];
    if (!ts.isStringLiteral(first) && !ts.isNoSubstitutionTemplateLiteral(first)) return [];
    const p = resolveConfigPath(first.text, baseDir);
    return p == null ? [] : [p];
  }
  return [];
}

function aliasEntryProblem(sf, root, scopeKeys, alias, label, baseDir) {
  let node = root;
  const walked = [];
  for (const key of scopeKeys) {
    // 每层对象都先查重复键：`renderer: {...}, renderer: {}` 在 JS 里取最后一条，
    // 只读第一/最后一条都可能与运行时不一致，配置歧义必须当场报红（评审阻断）。
    const dup = duplicateKeysProblem(node, `${label} 的 ${walked.join('.') || '(顶层)'}`);
    if (dup) return dup;
    walked.push(key);
    node = objectProperty(node, key);
    if (!node) return `${label} 缺少 ${walked.join('.')}`;
  }
  const dup = duplicateKeysProblem(node, `${label} 的 ${walked.join('.')}`);
  if (dup) return dup;
  const aliasNode = node;
  if (aliasNode && ts.isArrayLiteralExpression(aliasNode)) {
    for (const entry of aliasNode.elements) {
      if (!ts.isObjectLiteralExpression(entry)) continue;
      const find = objectProperty(entry, 'find');
      if (!find || !ts.isStringLiteral(find) || find.text !== alias) continue;
      const replacement = objectProperty(entry, 'replacement');
      if (!replacement) return `${label} 的 alias ${alias} 缺少 replacement`;
      const targets = resolvePathExpression(replacement, sf, baseDir);
      if (targets.includes(SHARED_UI_DIR)) return null;
      return `${label} 的 alias ${alias} 未精确指向 ${SHARED_UI_DIR}（实际 ${targets.join(' / ') || '(无法静态求值)'}）`;
    }
    return `${label} 缺少 alias ${alias}`;
  }
  const value = objectProperty(node, alias);
  if (!value) return `${label} 缺少 alias ${alias}`;
  // 组合求值（resolve/join/URL/常量回溯）后必须精确等于仓库根的 src/shared-ui：
  // `resolve('src/shared-ui', '../shared-ui-old')` 实际得到 shared-ui-old，必须报红。
  const targets = resolvePathExpression(value, sf, baseDir);
  if (!targets.includes(SHARED_UI_DIR)) {
    return `${label} 的 alias ${alias} 未精确指向 ${SHARED_UI_DIR}（实际 ${targets.join(' / ') || '(无法静态求值)'}）`;
  }
  return null;
}

function dedupeProblem(sf, root, label) {
  const rootDup = duplicateKeysProblem(root, label);
  if (rootDup) return rootDup;
  const resolveNode = objectProperty(root, 'resolve');
  if (!resolveNode) return `${label} 缺少 resolve`;
  const resolveDup = duplicateKeysProblem(resolveNode, `${label} 的 resolve`);
  if (resolveDup) return resolveDup;
  const dedupe = objectProperty(resolveNode, 'dedupe');
  if (!dedupe) return `${label} 缺少 resolve.dedupe`;
  if (!ts.isArrayLiteralExpression(dedupe)) return `${label} 的 resolve.dedupe 不是数组字面量`;
  const values = dedupe.elements.map((el) => (ts.isStringLiteral(el) ? el.text : null));
  const missing = ['react', 'react-dom', 'lucide-react'].filter((name) => !values.includes(name));
  return missing.length ? `${label} 的 resolve.dedupe 缺 ${missing.join(' / ')}` : null;
}

function tailwindContentProblem(sf, root, label, baseDir) {
  const dup = duplicateKeysProblem(root, label);
  if (dup) return dup;
  const content = objectProperty(root, 'content');
  if (!content || !ts.isArrayLiteralExpression(content)) return `${label} 缺少 content 数组`;
  const hit = content.elements.some(
    (el) =>
      (ts.isStringLiteral(el) || ts.isNoSubstitutionTemplateLiteral(el)) &&
      isSharedUiContentGlob(el.text, baseDir),
  );
  return hit ? null : `${label} 的 content 未精确包含 ${SHARED_UI_DIR}/**/*（shared-ui-old / shared-ui/../old 之类近似路径不算）`;
}

/** 把 shell 命令切成「段 + 段后运算符」（`&&` / `||` / `;` / `|` / `&`）。 */
function shellSegments(cmd) {
  // 换行在 sh 语义里是**顺序执行**（等价 `;`），退出码取最后一条：
  // `node scripts/check-reuse.mjs\ntrue` 实际 exit 0。早前把换行 join 成空格，
  // 整条命令被当成一条 `node … true`（`true` 只是多余实参）→ 门禁失败被吞掉仍判绿
  // （评审实证）。这里保留换行边界，按 `;` 切段。
  const cleaned = cmd
    .split(/\r?\n/u)
    .map((line) => line.replace(/#.*$/u, ''))
    .join(';');
  // `&` 只作为后台运算符；`2>&1` 这类重定向里的 & 不切段（lookbehind 排除 `>` 后）。
  const parts = cleaned.split(/(&&|\|\||;|\||(?<!>)&)/u);
  const segments = [];
  for (const part of parts) {
    if (part === '&&' || part === '||' || part === ';' || part === '|' || part === '&') {
      if (segments.length) segments[segments.length - 1].op = part;
      continue;
    }
    const tokens = part.trim().split(/\s+/u).filter(Boolean);
    if (tokens.length) segments.push({ tokens, op: null });
  }
  return segments;
}

/** R7-C：package.json 的 typecheck:web 必须真的运行 check-reuse（否则真实门禁静默消失）。 */
function packageTypecheckWiringProblem(text) {
  let json;
  try {
    json = JSON.parse(text);
  } catch (err) {
    return `package.json 解析失败（fail-closed）：${err?.message ?? err}`;
  }
  const cmd = json?.scripts?.['typecheck:web'];
  if (typeof cmd !== 'string') return 'package.json 缺少 scripts["typecheck:web"]';
  // 逐段解析 shell 命令：必须有一段**真的以 node 启动**并把 check-reuse.mjs 作为参数；
  // 只写在注释 / echo 文本里的路径不算接线（`#` 之后一律忽略）。
  // 还要保证它是「真实模式 + 退出码可传播」：--selftest/--dupes/--parity 只是自检或
  // 只报不拦；后接 || / ; / | / & 会把失败吞掉（评审实证这些改法全部静默变绿）。
  let realFound = false;
  let modeFound = false;
  let swallowed = false;
  const segments = shellSegments(cmd);
  const realIndices = [];
  segments.forEach(({ tokens }, index) => {
    const first = tokens[0];
    const isNode = first === 'node' || first === 'node.exe' || /\/node$/u.test(first);
    const scriptAt = tokens.findIndex((t) => t === 'scripts/check-reuse.mjs' || t.endsWith('/check-reuse.mjs'));
    if (!isNode || scriptAt <= 0) return;
    const hasMode = tokens.slice(scriptAt + 1).some((t) => t === '--selftest' || t === '--dupes' || t === '--parity');
    if (hasMode) {
      modeFound = true;
      return;
    }
    realFound = true;
    realIndices.push(index);
  });
  // 退出码可传播性按**整条命令**判定，而不是只看 check-reuse 段后紧跟的那一个运算符：
  // `A && B || true` 的 `||` 挂在 B 之后的段上，只检查 B.op 会漏（评审实证：
  // `false && B || true` 实际 exit 0）。任何位置的 || / | / & 都可能让最终退出码
  // 不再由 check-reuse 决定，一律拒绝；`;` 只在其后还有命令时吞掉退出码。
  if (segments.some(({ op }) => op === '||' || op === '|' || op === '&')) swallowed = true;
  for (const index of realIndices) {
    for (let i = index; i < segments.length - 1; i += 1) {
      if (segments[i].op === ';') swallowed = true;
    }
  }
  if (!realFound) {
    if (modeFound) {
      return 'package.json scripts["typecheck:web"] 以 --selftest/--dupes/--parity 模式运行 check-reuse（真实门禁不会运行）';
    }
    return 'package.json scripts["typecheck:web"] 未接入 scripts/check-reuse.mjs（真实门禁不会运行）';
  }
  if (swallowed) {
    return 'package.json scripts["typecheck:web"] 的 check-reuse 段退出码不传播（整条命令含 || / | / &，或 check-reuse 之后还有 ; 串联；门禁失败会被吞掉）';
  }
  return null;
}

/** R7-C：run-gates 的 GATES 与 ci-static 必须保留 reuse:selftest（否则自检静默消失）。 */
function runGatesReuseWiringProblem(text) {
  const sf = ts.createSourceFile('scripts/run-gates.mjs', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const gates = objectLiteralByName(sf, 'GATES');
  if (!gates) return 'scripts/run-gates.mjs 无法解析 GATES（结构变化，fail-closed）';
  const gatesDup = duplicateKeysProblem(gates, 'GATES');
  if (gatesDup) return gatesDup;
  const entry = objectProperty(gates, 'reuse:selftest');
  if (!entry || !ts.isObjectLiteralExpression(entry)) return 'GATES 缺少 reuse:selftest 条目';
  const entryDup = duplicateKeysProblem(entry, 'GATES["reuse:selftest"]');
  if (entryDup) return entryDup;
  // cmd 必须是真正的 Node 可执行入口：改成 /bin/true 时 args 还在、条目也在，
  // 早前只看 args 会静默放行（评审实证）。
  const cmd = objectProperty(entry, 'cmd');
  const cmdOk =
    !!cmd &&
    ((ts.isPropertyAccessExpression(cmd) && cmd.getText(sf) === 'process.execPath') ||
      (ts.isIdentifier(cmd) && cmd.text === 'node'));
  if (!cmdOk) {
    return 'GATES["reuse:selftest"] 的 cmd 必须是 process.execPath / node（否则自检不会真的执行）';
  }
  const args = objectProperty(entry, 'args');
  if (!args || !ts.isArrayLiteralExpression(args)) return 'GATES["reuse:selftest"] 缺少 args 数组';
  const values = stringLiteralElements(args);
  // args 必须精确是 `scripts/check-reuse.mjs --selftest`：混入 --dupes/--parity
  // 会让自检退化成只报不拦，等于没有自检。
  if (values.length !== 2 || values[0] !== 'scripts/check-reuse.mjs' || values[1] !== '--selftest') {
    return 'GATES["reuse:selftest"] 的 args 必须精确为 ["scripts/check-reuse.mjs", "--selftest"]';
  }
  const aggregates = objectLiteralByName(sf, 'AGGREGATES');
  if (!aggregates) return 'scripts/run-gates.mjs 无法解析 AGGREGATES（结构变化，fail-closed）';
  const aggregatesDup = duplicateKeysProblem(aggregates, 'AGGREGATES');
  if (aggregatesDup) return aggregatesDup;
  const ciStatic = objectProperty(aggregates, 'ci-static');
  if (!ciStatic || !ts.isArrayLiteralExpression(ciStatic)) return 'AGGREGATES 缺少 ci-static 数组';
  if (!stringLiteralElements(ciStatic).includes('reuse:selftest')) {
    return 'AGGREGATES["ci-static"] 未包含 reuse:selftest（门禁自检不会在 CI 运行）';
  }
  return null;
}

/** R7 基础设施存在性：整个 shared-ui 目录被删掉时门禁不能「没有未登记组件」地全绿。 */
export function checkSharedUiPresence({ sharedUiDir, componentsDir }) {
  const violations = [];
  if (!sharedUiDir) violations.push(`R7-P ${SHARED_UI_DIR}/ 目录不存在（共享表现层基础设施缺失或被删除）`);
  if (!componentsDir) violations.push(`R7-W ${SHARED_UI_DIR}/components/ 目录不存在（共享组件目录缺失）`);
  return violations;
}

/**
 * R7-C 自检：主入口必须真的聚合全部 R7 子判据。
 *
 * `--selftest` 早前只跑合成样本：把主入口里的
 * `violations.push(...checkSharedUiWrappers(...))` / `...checkSharedUiWiring(...)`
 * / presence 块整段删掉，selftest 仍然全绿（评审阻断）。这里对**真实源码**做
 * 结构断言：`if (isMain)` 块内必须出现这些调用；配合 selftest 里对真实接线
 * 文件的校验，摘掉真实门禁或自检都会当场变红。
 *
 * 判据收紧（评审 minor）：只看「调用名出现过」会被 `void checkSharedUiWiring(...)`
 * 或裸 `checkSharedUiWiring(...);` 满足 —— 返回值被丢弃，违例根本没进 violations。
 * 返回违规数组的三个聚合调用必须出现在 `violations.push(...)` 的实参（含嵌套/
 * spread）里；其余调用必须把返回值用在表达式里（不能是裸语句 / void）。
 */
function mainAggregationProblems(text) {
  const sf = ts.createSourceFile('scripts/check-reuse.mjs', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  let mainBlock = null;
  for (const st of sf.statements) {
    if (
      ts.isIfStatement(st) &&
      ts.isIdentifier(st.expression) &&
      st.expression.text === 'isMain' &&
      ts.isBlock(st.thenStatement)
    ) {
      mainBlock = st.thenStatement;
      break;
    }
  }
  if (!mainBlock) return ['无法定位 if (isMain) 主入口块（门禁聚合结构变化，fail-closed）'];
  const calls = new Set();
  /** 出现在 `violations.push(...)` 实参里的调用（含嵌套调用与 spread 元素）。 */
  const aggregated = new Set();
  const isViolationsPush = (node) =>
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    ts.isIdentifier(node.expression.expression) &&
    node.expression.expression.text === 'violations' &&
    node.expression.name.text === 'push';
  const walk = (node) => {
    if (ts.isCallExpression(node)) {
      const name = ts.isIdentifier(node.expression)
        ? node.expression.text
        : ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.name)
          ? node.expression.name.text
          : null;
      if (name) {
        const parent = node.parent;
        const discarded =
          ts.isExpressionStatement(parent) || parent.kind === ts.SyntaxKind.VoidExpression;
        if (!discarded) calls.add(name);
      }
    }
    if (isViolationsPush(node)) {
      const collect = (n) => {
        if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) aggregated.add(n.expression.text);
        ts.forEachChild(n, collect);
      };
      for (const arg of node.arguments) collect(arg);
    }
    ts.forEachChild(node, walk);
  };
  walk(mainBlock);
  const required = [
    'checkSources',
    'checkSharedUiPresence',
    'loadSharedUiRegistry',
    'checkSharedUiWrappers',
    'loadSharedUiFiles',
    'loadWiringFiles',
    'checkSharedUiWiring',
  ];
  /** 这三个返回违规数组：结果必须真的并入 violations。 */
  const mustAggregate = ['checkSharedUiPresence', 'checkSharedUiWrappers', 'checkSharedUiWiring'];
  const problems = [];
  for (const name of required) {
    if (!calls.has(name)) problems.push(`主入口未调用 ${name}（该子门禁被摘掉后真实模式仍会全绿）`);
  }
  for (const name of mustAggregate) {
    if (!aggregated.has(name)) {
      problems.push(
        `主入口未把 ${name} 的返回值并入 violations（裸调用 / void 调用会丢弃违例，门禁等于被摘掉）`,
      );
    }
  }
  return problems;
}

/**
 * R7-C：接线校验（纯函数，供 CLI 与 --selftest 共用）。
 * `files`：仓库根相对 posix 路径 → 文本（null = 不存在）。任何读不到/解析不了都
 * 报错（fail-closed），不得静默通过。
 */
export function checkSharedUiWiring(files) {
  const violations = [];
  const need = (relPath) => {
    const text = files[relPath];
    if (typeof text !== 'string') {
      violations.push(`R7-C 无法读取 ${relPath}（接线校验 fail-closed，不允许静默通过）`);
      return null;
    }
    return text;
  };

  // electron.vite：仅 renderer 需要 @shared-ui（main/preload 不接）
  const electronText = need('electron.vite.config.ts');
  if (electronText != null) {
    const parsed = parseDefineConfig('electron.vite.config.ts', electronText);
    if (parsed.error) violations.push(`R7-C ${parsed.error}`);
    else {
      // 顶层重复键（`renderer: {...}, renderer: {}`）必须当场报红：JS 取最后一条，
      // 只对 objectProperty 取到的对象做检查会与运行时语义不一致。
      const rootDup = duplicateKeysProblem(parsed.root, 'electron.vite.config.ts 顶层');
      if (rootDup) violations.push(`R7-C ${rootDup}`);
      else {
        const renderer = objectProperty(parsed.root, 'renderer');
        if (!renderer) violations.push('R7-C electron.vite.config.ts 缺少 renderer 段');
        else {
          const problem = aliasEntryProblem(
            parsed.sf,
            renderer,
            ['resolve', 'alias'],
            SHARED_UI_ALIAS,
            'electron.vite renderer',
            '',
          );
          if (problem) violations.push(`R7-C ${problem}`);
        }
      }
    }
  }

  // mobile vite：alias + dedupe
  const mobileViteText = need('mobile/vite.config.ts');
  if (mobileViteText != null) {
    const parsed = parseDefineConfig('mobile/vite.config.ts', mobileViteText);
    if (parsed.error) violations.push(`R7-C ${parsed.error}`);
    else {
      const problem = aliasEntryProblem(parsed.sf, parsed.root, ['resolve', 'alias'], SHARED_UI_ALIAS, 'mobile vite', 'mobile');
      if (problem) violations.push(`R7-C ${problem}`);
      const dedupe = dedupeProblem(parsed.sf, parsed.root, 'mobile vite');
      if (dedupe) violations.push(`R7-C ${dedupe}`);
    }
  }

  // vitest：alias + dedupe
  const vitestText = need('vitest.config.ts');
  if (vitestText != null) {
    const parsed = parseDefineConfig('vitest.config.ts', vitestText);
    if (parsed.error) violations.push(`R7-C ${parsed.error}`);
    else {
      const problem = aliasEntryProblem(parsed.sf, parsed.root, ['resolve', 'alias'], SHARED_UI_ALIAS, 'vitest', '');
      if (problem) violations.push(`R7-C ${problem}`);
      const dedupe = dedupeProblem(parsed.sf, parsed.root, 'vitest');
      if (dedupe) violations.push(`R7-C ${dedupe}`);
    }
  }

  // 两处 tailwind content（目标按各自配置目录解析：根配置 ''、mobile 配置 'mobile'）
  for (const relPath of ['tailwind.config.js', 'mobile/tailwind.config.ts']) {
    const text = need(relPath);
    if (text == null) continue;
    const parsed = parseDefaultExportObject(relPath, text);
    if (parsed.error) violations.push(`R7-C ${parsed.error}`);
    else {
      const problem = tailwindContentProblem(parsed.sf, parsed.root, relPath, relPath.startsWith('mobile/') ? 'mobile' : '');
      if (problem) violations.push(`R7-C ${problem}`);
    }
  }

  // tsconfig.web：paths + include
  const webTsconfigText = need('tsconfig.web.json');
  if (webTsconfigText != null) {
    const parsed = parseJsonc('tsconfig.web.json', webTsconfigText);
    if (parsed.error) violations.push(`R7-C ${parsed.error}`);
    else {
      const paths = parsed.json?.compilerOptions?.paths ?? {};
      const aliasPaths = paths['@shared-ui/*'];
      // TS 按数组顺序取第一条匹配：只要求「存在一条正确的」会被
      // `['./src/shared-ui-old/*', './src/shared-ui/*']` 蒙混（实际解析到 old）。
      // 因此要求**每一条**映射都精确指向 src/shared-ui/*。
      const pathsOk =
        Array.isArray(aliasPaths) &&
        aliasPaths.length > 0 &&
        aliasPaths.every((p) => typeof p === 'string' && isSharedUiPathMapping(p, ''));
      if (!pathsOk) {
        violations.push(`R7-C tsconfig.web.json 缺 paths["@shared-ui/*"] → ${SHARED_UI_DIR}/*（每一条都必须精确匹配）`);
      }
      const include = parsed.json?.include;
      if (!Array.isArray(include) || !include.some((p) => typeof p === 'string' && isSharedUiInclude(p, ''))) {
        violations.push(`R7-C tsconfig.web.json 的 include 未精确包含 ${SHARED_UI_DIR}`);
      }
    }
  }

  // mobile tsconfig：paths（include 保持 ["src"] 不动）
  const mobileTsconfigText = need('mobile/tsconfig.json');
  if (mobileTsconfigText != null) {
    const parsed = parseJsonc('mobile/tsconfig.json', mobileTsconfigText);
    if (parsed.error) violations.push(`R7-C ${parsed.error}`);
    else {
      const paths = parsed.json?.compilerOptions?.paths ?? {};
      const aliasPaths = paths['@shared-ui/*'];
      const pathsOk =
        Array.isArray(aliasPaths) &&
        aliasPaths.length > 0 &&
        aliasPaths.every((p) => typeof p === 'string' && isSharedUiPathMapping(p, 'mobile'));
      if (!pathsOk) {
        violations.push(`R7-C mobile/tsconfig.json 缺 paths["@shared-ui/*"] → ../${SHARED_UI_DIR}/*（每一条都必须精确匹配）`);
      }
    }
  }

  // 各守卫扫描根接线（按文件分别校验，缺一处即红）。
  // 全部走 AST 结构判定：纯文本计数会被注释或自检样例满足，真正的接线被删掉
  // 也照样绿（评审实证：删掉 ROOTS/MOBILE_INPUT_DIRS/SCAN_ROOTS 条目只留注释仍返回 0）。
  const guardChecks = [
    {
      file: 'scripts/hooks-guard.mjs',
      label: 'hooks-guard 扫描根',
      problem: (text) => arrayRootsProblem(text, 'scripts/hooks-guard.mjs', 'ROOTS', 'hooks-guard'),
    },
    {
      file: 'scripts/ui-guard.mjs',
      label: 'ui-guard U1/U2/U3/U4 扫描根',
      problem: (text) => uiGuardRootsProblem(text, 'ui-guard'),
    },
    {
      file: 'scripts/coverage-guard.mjs',
      label: 'coverage-guard 分区',
      problem: (text) => coveragePartitionProblem(text, 'coverage-guard'),
    },
    {
      file: 'scripts/mobile-guard.mjs',
      label: 'mobile-guard 输入目录',
      problem: (text) => arrayRootsProblem(text, 'scripts/mobile-guard.mjs', 'MOBILE_INPUT_DIRS', 'mobile-guard'),
    },
    {
      file: 'test/fadeMasks.parity.test.ts',
      label: 'fadeMasks parity 扫描根',
      problem: (text) => arrayRootsProblem(text, 'test/fadeMasks.parity.test.ts', 'SCAN_ROOTS', 'fadeMasks parity'),
    },
    {
      file: 'scripts/check-reuse.mjs',
      label: 'check-reuse 自身扫描根',
      problem: (text) => selfScanRootsProblem(text),
    },
  ];
  for (const { file, label, problem } of guardChecks) {
    const text = need(file);
    if (text == null) continue;
    const detail = problem(text);
    if (detail) violations.push(`R7-C ${label}未接 shared-ui（${file}）：${detail}`);
  }

  // 门禁自身接线：typecheck:web 真的跑 check-reuse；ci-static 真的跑 reuse:selftest。
  const packageText = need('package.json');
  if (packageText != null) {
    const problem = packageTypecheckWiringProblem(packageText);
    if (problem) violations.push(`R7-C ${problem}`);
  }
  const runGatesText = need('scripts/run-gates.mjs');
  if (runGatesText != null) {
    const problem = runGatesReuseWiringProblem(runGatesText);
    if (problem) violations.push(`R7-C ${problem}`);
  }

  return violations;
}

function loadSharedUiRegistry() {
  try {
    const registry = JSON.parse(readFileSync(join(PKG_ROOT, SHARED_UI_REGISTRY), 'utf8'));
    return { registry, error: null };
  } catch (err) {
    return { registry: null, error: `R7-W 无法读取/解析 ${SHARED_UI_REGISTRY}：${err?.message ?? err}` };
  }
}

function loadSharedUiFiles(registry) {
  const files = {};
  const add = (rel) => {
    // 与 checkSharedUiWrappers 用同一套规范化：注册表里的 `..` 穿越路径
    // 不能既骗过前缀判据、又在 files 里留下一个「另一条」键。
    const relPath = normalizeRepoPath(rel);
    if (!relPath) return;
    if (files[relPath] !== undefined) return;
    try {
      files[relPath] = readFileSync(join(PKG_ROOT, relPath), 'utf8');
    } catch {
      files[relPath] = null;
    }
  };
  if (registry && Array.isArray(registry.components)) {
    for (const entry of registry.components) {
      add(entry?.shared);
      add(entry?.desktop);
      add(entry?.mobile);
    }
  }
  const componentsDir = join(PKG_ROOT, SHARED_UI_DIR, 'components');
  try {
    for (const full of walk(componentsDir, [])) {
      if (!full.endsWith('.tsx') || /\.(?:test|spec)\.tsx$/u.test(full)) continue;
      add(relative(PKG_ROOT, full).replace(/\\/gu, '/'));
    }
  } catch {
    /* 目录不存在：没有未登记组件 */
  }
  return files;
}

function loadWiringFiles() {
  const files = {};
  for (const relPath of SHARED_UI_WIRING_FILES) {
    try {
      files[relPath] = readFileSync(join(PKG_ROOT, relPath), 'utf8');
    } catch {
      files[relPath] = null;
    }
  }
  return files;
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
    // steer 纯函数层同样受 R2 约束：shared 里不得引 electron。
    { path: 'src/shared/steerPolicy.ts', text: "import { app } from 'electron';\nexport const a = app;\n" },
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
    // 路径包含判据（真源 src/main/util/pathFlavor）：消费者目录里再写一份必须报红。
    // 这条同时证明 R1 对**新增名字**真的生效，而不是只在名单里占位。
    { path: 'src/main/workspace/FakePath.ts', text: 'export function isPathWithin(child: string, root: string): boolean { return child.startsWith(root); }\n' },
    // 平台能力叶子：真源在 src/main/platform，但豁免只按 symbol + 唯一 file。
    // 下面四条在 engine 目录再写同名实现必须红（证明名字不是装饰、更不是整目录放行）。
    { path: 'src/main/engine/FakeKill.ts', text: 'export function killProcessTree(pid: number): void { void pid; }\n' },
    { path: 'src/main/engine/FakeShell.ts', text: 'export function resolveShellProfile(): { executable: string } { return { executable: "sh" }; }\n' },
    { path: 'src/main/engine/FakeNpm.ts', text: 'export function resolveNpmCliJs(): string | undefined { return undefined; }\n' },
    { path: 'src/main/engine/FakeEnv.ts', text: 'export function pathEntriesFor(env: Record<string, string | undefined>, platform: string): string[] { return [String(env.PATH) + platform]; }\n' },
    { path: 'src/main/engine/FakeCliEntry.ts', text: 'export function resolveCliEntry(filePath: string): unknown { return filePath; }\n' },
    // 同一 platform 目录里的**第二个**文件再写 killProcessTree / resolveCliEntry 也必须红（symbol+file 精确豁免）。
    { path: 'src/main/platform/other.ts', text: 'export function killProcessTree(pid: number): void { void pid; }\n' },
    { path: 'src/main/platform/otherCli.ts', text: 'export function resolveCliEntry(filePath: string): unknown { return filePath; }\n' },
    // 其它 denylist 符号在 platform 目录也不能绕过（目录不再整体豁免）。
    { path: 'src/main/platform/fakeSleep.ts', text: 'function sleep(ms: number): Promise<void> { return new Promise((r) => setTimeout(r, ms)); }\n' },
    // Stage 2 新增锁定符号：目录浏览 / approvalGate / jsonNarrow / deriveProjects 在非真源目录再实现必须红。
    { path: 'src/main/remote/fakeBrowse.ts', text: 'export async function listDirs(p: string) { return { path: p }; }\n' },
    { path: 'src/main/browser/fakeGate.ts', text: 'export function hostMatchesWhitelist(h: string): boolean { return Boolean(h); }\n' },
    { path: 'src/main/engine/fakeJson.ts', text: 'export function isPlainRecord(v: unknown): boolean { return Boolean(v); }\n' },
    // 跨端统计 / 赛马 ViewModel 锁定符号：在非真源目录再实现必须红。
    { path: 'src/renderer/src/fakeTurnStats.ts', text: 'export function deriveTurnStatsViewModel() { return {}; }\n' },
    { path: 'src/renderer/src/fakeRaceActions.ts', text: 'export function resolveRaceSurfaceActions() { return {}; }\n' },
    // TopRails / worktreeMerge / BackgroundRail 新真源的专属锚点：端内同名再实现必须红。
    { path: 'src/renderer/src/fakeTopRails.ts', text: 'export function buildDesktopRailSlots() { return []; }\n' },
    { path: 'mobile/src/pages/fakeMergeRail.ts', text: 'export const deriveWorktreeMergeRail = () => null;\n' },
    { path: 'mobile/src/pages/fakeMergeRailWrapped.ts', text: 'export const deriveWorktreeMergeRail = ((() => null));\n' },
    { path: 'mobile/src/components/fakeBackgroundRail.ts', text: 'export function resolveBackgroundRailViewState() { return null; }\n' },
  ];
  // 全量 R1 符号锚点：任何名字拼错或从名单漏删都会让预期计数失真并直接红。
  for (const symbol of REPEAT_DENYLIST) {
    bad.push({
      path: `src/renderer/src/__fake__/${symbol}.ts`,
      text: `export function ${symbol}() { return null; }\n`,
    });
  }

  const good = [
    { path: 'src/shared/format.ts', text: "import type { X } from './types';\nexport function timeAgo(): string { return ''; }\n" },
    // steerPolicy 的唯一真源路径：纯函数定义合法（R1/R2 都不得误伤）。
    { path: 'src/shared/steerPolicy.ts', text: 'export function isAbortingTurnStopReason(): boolean { return false; }\n' },
    { path: 'src/renderer/src/components/Good.tsx', text: "import { timeAgo } from '@shared/format';\nexport const x = timeAgo();\n" },
    { path: 'mobile/src/components/Good.tsx', text: "import { timeAgo } from '@shared/format';\nexport const y = timeAgo;\n" },
    { path: 'src/shared/allow.ts', text: 'export const effortLabel = (x: string): string => x;\n' },
    { path: 'src/renderer/src/components/mission/cronNext.ts', text: 'export function fmtEta(ms: number): string { return `${ms}`; }\n' },
    // 唯一真源目录（主进程侧 util / infra）—— 名单符号在这里定义合法
    { path: 'src/main/util/fake.ts', text: 'export function sleep(ms: number): Promise<void> { return new Promise((r) => setTimeout(r, ms)); }\n' },
    { path: 'src/main/infra/fake.ts', text: 'export class GrantMemory { clear(): void {} }\n' },
    // 路径包含判据的唯一真源在 src/main/util/pathFlavor —— 这里定义合法。
    { path: 'src/main/util/pathFlavor.ts', text: 'export function isPathWithin(child: string, root: string): boolean { return child.startsWith(root); }\n' },
    // 平台能力叶子：唯一真源文件在 src/main/platform，经 symbol+file 精确豁免后合法。
    { path: 'src/main/platform/processTree.ts', text: 'export function killProcessTree(pid: number): void { void pid; }\n' },
    { path: 'src/main/platform/shellProfile.ts', text: 'export function resolveShellProfile(): { executable: string } { return { executable: "sh" }; }\n' },
    { path: 'src/main/platform/npmExecutable.ts', text: 'export function resolveNpmCliJs(): string | undefined { return undefined; }\n' },
    { path: 'src/main/platform/processEnv.ts', text: 'export function pathEntriesFor(env: Record<string, string | undefined>, platform: string): string[] { return [String(env.PATH) + platform]; }\n' },
    { path: 'src/main/platform/cliExecutable.ts', text: 'export function resolveCommandOnPath(command: string): string | undefined { return command; }\nexport function unwrapPackageShim(shimPath: string): string | undefined { return shimPath; }\nexport function resolveCliEntry(filePath: string): unknown { return filePath; }\n' },
    // Stage 2 新增锁定真源正例
    { path: 'src/main/fs/browse.ts', text: 'export async function listDirs(p: string) { return { path: p }; }\n' },
    { path: 'src/main/infra/approvalGate.ts', text: 'export function hostMatchesWhitelist(h: string): boolean { return Boolean(h); }\n' },
    { path: 'src/shared/jsonNarrow.ts', text: 'export function isPlainRecord(v: unknown): boolean { return Boolean(v); }\n' },
    { path: 'src/shared/turnStatsViewModel.ts', text: 'export function deriveTurnStatsViewModel() { return {}; }\n' },
    { path: 'src/shared/raceViewModel.ts', text: 'export function resolveRaceSurfaceActions() { return {}; }\n' },
    // 新真源目录中的同名定义合法（专属正例，防止 denylist 误伤源头）。
    { path: 'src/shared/topRailsRegistry.ts', text: 'export function buildDesktopRailSlots() { return []; }\n' },
    { path: 'src/shared/worktreeMergeRail.ts', text: 'export const deriveWorktreeMergeRail = () => null;\n' },
    { path: 'src/shared/backgroundRailView.ts', text: 'export function resolveBackgroundRailViewState() { return null; }\n' },
    // 测试文件不参与 R1（用例里的本地桩无害）
    { path: 'src/main/util/async.test.ts', text: 'function sleep(ms: number): Promise<void> { return new Promise((r) => setTimeout(r, ms)); }\n' },
  ];

  const badViolations = checkSources(bad);
  const goodViolations = checkSources(good);
  const failures = [];
  if (badViolations.length !== bad.length) {
    failures.push(`合成违例应命中 ${bad.length} 条，实际 ${badViolations.length} 条：\n${badViolations.join('\n')}`);
  }
  for (const fixture of bad) {
    if (!badViolations.some((v) => v.includes(fixture.path))) {
      failures.push(`合成违例未被逐路径命中：${fixture.path}`);
    }
  }
  if (goodViolations.length) failures.push(`合成正例不应报错：\n${goodViolations.join('\n')}`);

  // R2 真实纯净性：steerPolicy 是跨端共享的零依赖纯函数层，不得 import 任何模块
  //（含 node 内置 / electron / DOM），否则 shared 的纯净性在 steer 面破口。
  const steerPolicyPath = join(PKG_ROOT, 'src', 'shared', 'steerPolicy.ts');
  if (existsSync(steerPolicyPath)) {
    const steerPolicySource = readFileSync(steerPolicyPath, 'utf8');
    if (/^\s*import\b/mu.test(steerPolicySource) || /\brequire\s*\(/u.test(steerPolicySource)) {
      failures.push('src/shared/steerPolicy.ts 必须是零 import 的纯函数层（R2 纯净性）');
    }
  }

  const rootDuplicateViolations = checkSources([
    { path: 'src/shared/a.ts', text: 'export function deriveWorktreeMergeRail() { return null; }\n' },
    { path: 'src/shared/b.ts', text: 'export const deriveWorktreeMergeRail = () => null;\n' },
  ]);
  if (rootDuplicateViolations.length !== 2) {
    failures.push(`真源目录内两个同名实现应各报一条，实际 ${rootDuplicateViolations.length} 条：\n${rootDuplicateViolations.join('\n')}`);
  }
  const allowlistOutsideRootDuplicates = checkSources([
    { path: 'src/shared/a.ts', text: 'export function killProcessTree(pid: number): void { void pid; }\n' },
    { path: 'src/shared/b.ts', text: 'export const killProcessTree = (pid: number): void => { void pid; };\n' },
    { path: 'src/main/platform/processTree.ts', text: 'export function killProcessTree(pid: number): void { void pid; }\n' },
  ]);
  if (allowlistOutsideRootDuplicates.length !== 2) {
    failures.push(`端外 allowlist 副本不得遮蔽根内重复：期望 2 条，实际 ${allowlistOutsideRootDuplicates.length} 条`);
  }

  const overloadViolations = checkSources([
    {
      path: 'src/renderer/src/overload.ts',
      text: 'export function deriveWorktreeMergeRail(x: number): null;\nexport function deriveWorktreeMergeRail(x: string): null;\nexport function deriveWorktreeMergeRail() { return null; }\n',
    },
  ]);
  if (overloadViolations.length !== 0) {
    failures.push(`同文件 TypeScript 重载不应误报：\n${overloadViolations.join('\n')}`);
  }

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
  const syntheticR4Exemptions = [
    {
      file: 'mobile/src/components/workspace/SyntheticExemptPreview.tsx',
      reason: '合成测试用磁盘文件豁免',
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
      path: syntheticR4Exemptions[0].file,
      text: `// check-reuse R4 豁免：${syntheticR4Exemptions[0].reason} —— 详见理由\nexport const I = () => <ReactMarkdown>{t}</ReactMarkdown>;\n`,
    },
  ];
  const r4BadViolations = checkSources(r4Bad, { r4Exemptions: syntheticR4Exemptions });
  const r4GoodViolations = checkSources(r4Good, { r4Exemptions: syntheticR4Exemptions });
  if (r4BadViolations.length !== r4Bad.length) {
    failures.push(`R4 合成违例应命中 ${r4Bad.length} 条，实际 ${r4BadViolations.length} 条：\n${r4BadViolations.join('\n')}`);
  }
  if (r4GoodViolations.length) failures.push(`R4 合成正例不应报错：\n${r4GoodViolations.join('\n')}`);

  // R4 豁免的**自我验证**：在册豁免若源码里找不到「标记 + 同一条理由」的注释，
  // 必须报「豁免注释缺失」而不是静默放行 —— 否则豁免表本身成了无声后门。
  const r4ExemptUnmarked = checkSources(
    [
      {
        path: syntheticR4Exemptions[0].file,
        text: 'export const J = () => <ReactMarkdown>{t}</ReactMarkdown>;\n',
      },
    ],
    { r4Exemptions: syntheticR4Exemptions },
  );
  if (r4ExemptUnmarked.length !== 1 || !r4ExemptUnmarked[0].includes('R4 豁免注释缺失或理由不符')) {
    failures.push(`R4 在册豁免缺注释应命中 1 条「R4 豁免注释缺失或理由不符」（豁免不可成无声后门），实际 ${r4ExemptUnmarked.length} 条：\n${r4ExemptUnmarked.join('\n')}`);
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

  // ---- R8 赛马读写边界（P2.3 + G-RACE-2）
  const r8Bad = [
    { path: 'src/renderer/src/components/race/FakeRace.tsx', text: "import type { RaceGroup } from '@shared/race';\nexport type X = RaceGroup;\n" },
    { path: 'mobile/src/components/RaceFake.tsx', text: "import type { RemoteRaceGroup } from '../rpc/protocol';\nexport type Y = RemoteRaceGroup;\n" },
    { path: 'src/renderer/src/components/race/FakeDerive.tsx', text: "import { deriveRacePill } from '@shared/raceView';\nexport const d = (x: never) => deriveRacePill(x);\n" },
    { path: 'mobile/src/pages/RacePage.tsx', text: "export const f = (s: { sendRaceResult: () => void }) => s.sendRaceResult();\n" },
    { path: 'src/renderer/src/components/race/FakeAnnounce.tsx', text: "export const g = (b: { announceSystem: (id: string, m: string) => void }) => b.announceSystem('1', 'hi');\n" },
    { path: 'src/renderer/src/store/raceStore.ts', text: "export const k = 'raceAnnounceDoneDelivered';\nexport const s = (b: { patchRaceResult: () => void }) => b.patchRaceResult();\n" },
    // G-RACE-2a: src/main/remote/** (除 raceProjection.ts 外) 禁止直接导入或调用 buildRaceViewModel
    { path: 'src/main/remote/FakeRemoteRpc.ts', text: "import { buildRaceViewModel } from '../race/raceViewModel';\nexport const p = (g: never, s: never) => buildRaceViewModel(g, s);\n" },
    // G-RACE-2b: 桌面/手机赛马 UI 禁止直调 cancelSession
    { path: 'src/renderer/src/components/race/FakeStop.tsx', text: "export const stop = (c: { cancelSession: (id: string) => void }) => c.cancelSession('s1');\n" },
    { path: 'mobile/src/components/race/FakeMobileStop.tsx', text: "export const stop = (c: { cancelSession: (id: string) => void }) => c.cancelSession('s1');\n" },
    // 确认 isMobileRaceUiFile 覆盖 mobile/src/components/race/** 的 announceSystem 拦截
    { path: 'mobile/src/components/race/FakeMobileAnnounce.tsx', text: "export const g = (b: { announceSystem: (id: string, m: string) => void }) => b.announceSystem('1', 'hi');\n" },
    // G-RACE-2c: 赛马运行/裁决 UI 禁止散写原始 preJudgeMode === 'off'|'designate'|'auto'|'suggest' 判断
    { path: 'src/renderer/src/components/race/JudgePanel.tsx', text: "export const bad = (r: { preJudgeMode?: string }) => r.preJudgeMode === 'auto';\n" },
    { path: 'mobile/src/pages/RacePage.tsx', text: "export const bad = (r: { preJudgeMode?: string }) => r?.preJudgeMode === 'designate';\n" },
  ];
  const r8Good = [
    { path: 'src/renderer/src/components/race/GoodView.tsx', text: "import type { RaceViewModel } from '@shared/raceViewModel';\nexport type Good = RaceViewModel;\n" },
    { path: 'mobile/src/pages/RacePage.tsx', text: "import type { RaceMemberStatus } from '@shared/raceMemberStatus';\nexport type M = RaceMemberStatus;\n" },
    { path: 'src/renderer/src/store/raceStore.ts', text: "import type { RaceViewModel } from '@shared/raceViewModel';\nexport const x = (b: { announceSystem: (id: string, t: string) => void }) => b.announceSystem('s', 'raceAnnounceStarted');\nexport type V = RaceViewModel;\n" },
    { path: 'mobile/src/store/remoteStore.ts', text: "import type { RemoteRaceGroup } from '../rpc/protocol';\nexport type R = RemoteRaceGroup;\n" },
    { path: 'src/renderer/src/components/race/FakeRace.test.tsx', text: "import type { RaceGroup } from '@shared/race';\nexport type T = RaceGroup;\n" },
    // G-RACE-2a 正例：raceProjection.ts 是唯一合法包装，其余远程文件走 remoteViewModel()，且 *.test.ts 不受限制
    { path: 'src/main/remote/raceProjection.ts', text: "import { buildRaceViewModel } from '../race/raceViewModel';\nexport const p = (g: never, s: never) => buildRaceViewModel(g, s);\n" },
    { path: 'src/main/remote/GoodRemoteRpc.ts', text: "import type { RaceViewModel } from '@shared/raceViewModel';\nexport const p = (r: { remoteViewModel: (id: string) => RaceViewModel }) => r.remoteViewModel('r1');\n" },
    // G-RACE-2b 正例：非赛马 UI（如 mission/SessionCard）合法调用 cancelSession
    { path: 'src/renderer/src/components/mission/SessionCard.tsx', text: "export const stop = (c: { cancelSession: (id: string) => void }) => c.cancelSession('s1');\n" },
    // G-RACE-2c 正例：显式发令/设置/调参配置控件允许渲染 preJudgeMode 选项，评审 UI 走 @shared/raceSpec
    { path: 'src/renderer/src/components/race/RaceSetup.tsx', text: "export const ok = (preJudgeMode: string) => preJudgeMode === 'designate';\n" },
    { path: 'mobile/src/components/RaceFireSheet.tsx', text: "export const ok = (preJudgeMode: string) => preJudgeMode === 'suggest' || preJudgeMode === 'auto';\n" },
    { path: 'src/renderer/src/components/race/RoleTuneDialog.tsx', text: "export const ok = (preJudgeMode: string) => preJudgeMode === 'off';\n" },
    { path: 'mobile/src/components/RaceTuneSheet.tsx', text: "export const ok = (preJudgeMode: string) => preJudgeMode === 'auto';\n" },
    { path: 'src/renderer/src/components/race/JudgePanel.tsx', text: "import { preJudgeModeAutoFinalizes } from '@shared/raceSpec';\nexport const ok = (r: { preJudgeMode?: 'off' | 'suggest' | 'designate' | 'auto' }) => preJudgeModeAutoFinalizes(r.preJudgeMode);\n" },
  ];
  const r8BadViolations = checkSources(r8Bad);
  const r8GoodViolations = checkSources(r8Good);
  // r8Bad[2] (derive import+call = 2), r8Bad[5] (key+call = 2), r8Bad[6] (buildRaceViewModel import+call = 2), rest 1 each => total 15
  const expectedR8Bad = 15;
  const r8Checked = r8Bad.length;
  const r8GoodChecked = r8Good.length;
  if (r8BadViolations.length !== expectedR8Bad) {
    failures.push(`R8 合成违例应命中 ${expectedR8Bad} 条，实际 ${r8BadViolations.length} 条：\n${r8BadViolations.join('\n')}`);
  }
  if (r8GoodViolations.length) failures.push(`R8 合成正例不应报错：\n${r8GoodViolations.join('\n')}`);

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

  // R3 barrel 重导出：canonical 拆成 export * from './domain/...' 时仍应捕捉分叉且正例通过
  const REMOTE_STUB = { path: 'src/shared/remote.ts', text: 'export const ok = 1;\n' };
  const parityBarrelBad = checkSources(
    [
      REMOTE_STUB,
      { path: 'src/shared/types.ts', text: "export * from './domain/sample';\n" },
      { path: 'src/shared/domain/sample.ts', text: 'export interface BarrelFoo { a: string; b: number }\n' },
      { path: 'mobile/src/rpc/protocol.ts', text: 'export interface BarrelFoo { a: string }\n' },
    ],
    { requireParityPairs: true },
  );
  if (parityBarrelBad.length !== 1) {
    failures.push(`R3 barrel 重导出分叉应命中 1 条，实际 ${parityBarrelBad.length} 条：\n${parityBarrelBad.join('\n')}`);
  }
  const parityBarrelGood = checkSources(
    [
      REMOTE_STUB,
      { path: 'src/shared/types.ts', text: "export * from './domain/sample';\n" },
      { path: 'src/shared/domain/sample.ts', text: 'export interface BarrelFoo { a: string }\n' },
      { path: 'mobile/src/rpc/protocol.ts', text: 'export interface BarrelFoo { a: string }\n' },
    ],
    { requireParityPairs: true },
  );
  if (parityBarrelGood.length) {
    failures.push(`R3 barrel 重导出正例不应报错：\n${parityBarrelGood.join('\n')}`);
  }

  // ---- R7-P shared-ui 纯净性（逐条反例单独断言；总数相等但漏项也算失败）
  let r7pChecked = 0;
  let r7pGoodChecked = 0;
  {
    const p = (name, text) => ({ path: `src/shared-ui/components/${name}.tsx`, text });
    // [标签, 源码, 期望违例数]
    const cases = [
      ['zustand 裸依赖', "import { create } from 'zustand';\nexport const a = 1;\n", 1],
      ['DOM 全局', 'export const b = () => document.title;\n', 1],
      ['useT 调用', "export const c = () => useT('x');\n", 1],
      ['相对导入逃逸', "import { X } from '../../renderer/src/Old';\nexport const a = X;\n", 1],
      // 非测试文件相对导入测试/夹具：测试文件被 R7-P 整体豁免，会把 electron/node
      // 依赖随生产组件带进移动端产物。
      ['非测试文件导入测试文件', "import { X } from '../helpers.test';\nexport const a = X;\n", 1],
      ['@shared 别名穿越到端内', "import { X } from '@shared/../renderer/src/Old';\nexport const a = X;\n", 1],
      ['@shared 别名穿越到 node_modules', "import { X } from '@shared/../../node_modules/zustand';\nexport const a = X;\n", 1],
      ['@shared 含 .. 段（即使仍在 shared 内）', "import { X } from '@shared/components/../types';\nexport const a = X;\n", 1],
      ['const require(electron)', "const e = require('electron');\nexport const a = e;\n", 2], // 说明符 + Node 全局 require
      ['import x = require(zustand)', "import z = require('zustand');\nexport const a = z;\n", 1],
      ['require.resolve', "const r = require.resolve('react');\nexport const a = r;\n", 1],
      ['Node 全局 process', 'export const p = () => process.env.X;\n', 1],
      ['Node 全局 Buffer', "export const b = () => Buffer.from('x');\n", 1],
      ['Node 全局 __dirname', 'export const d = __dirname;\n', 1],
      ['Node 全局 __filename', 'export const f = __filename;\n', 1],
      ['Node 全局 global', 'export const g = global.x;\n', 1],
      ['globalThis.document', 'export const d = globalThis.document;\n', 1],
      ['globalThis.process', 'export const p = globalThis.process;\n', 1],
      ['globalThis["process"] 方括号', "export const p = globalThis['process'];\n", 1],
      // 解构简写：绑定名会被当作「声明位置」跳过，必须单独判（评审 major 实测绕过）。
      ['globalThis 解构 document 简写', 'const { document } = globalThis;\nexport const d = document.title;\n', 1],
      ['globalThis 解构 process 简写', 'const { process } = globalThis;\nexport const p = process.env.X;\n', 1],
      ['globalThis 一层别名后解构', 'const g = globalThis;\nconst { document } = g;\nexport const d = document.title;\n', 1],
      ['顶层 setInterval', 'setInterval(() => {}, 10);\nexport const a = 1;\n', 1],
      ['顶层 if 内 fetch', "if (true) { fetch('/x'); }\nexport const a = 1;\n", 1],
      ['顶层 try 内 setInterval', 'try { setInterval(() => {}, 10); } catch {}\nexport const a = 1;\n', 1],
      ['顶层 class static 初始化副作用', "class A { static x = fetch('/x'); }\nexport { A };\n", 1],
      ['顶层 class static block 副作用', "class A { static { fetch('/x'); } }\nexport { A };\n", 1],
      // class 表达式 / heritage / 装饰器 / enum / namespace 同样在模块加载时求值
      // （评审实证早前整棵子树被跳过）。
      ['顶层 class 表达式 static 初始化副作用', "export const A = class { static x = fetch('/x'); };\n", 1],
      ['顶层 class 表达式 static block 副作用', "export const A = class { static { fetch('/x'); } };\n", 1],
      ['顶层 class extends 表达式副作用', "export class A extends fetch('/x') {}\n", 1],
      ['顶层 class 装饰器副作用', "@dec(fetch('/x')) export class A {}\n", 1],
      ['顶层 enum 成员初始化副作用', "export enum E { A = fetch('/x') }\n", 1],
      ['顶层 namespace 体副作用', "export namespace N { fetch('/x'); }\n", 1],
      // require 的等价取模块形态：module.require / eval('require')
      ['module.require(electron)', "const e = module.require('electron');\nexport const a = e;\n", 2],
      ['eval(require)(electron)', "const e = eval('require')('electron');\nexport const a = e;\n", 2],
      ['顶层 export default 副作用', "export default fetch('/x');\n", 1],
      ['顶层 fetch', "fetch('/x');\nexport const a = 1;\n", 1],
      ['顶层 new Audio', 'const a = new Audio();\nexport { a };\n', 1],
      ['顶层 new Worker', "const w = new Worker('x.js');\nexport { w };\n", 1],
      // 变更型静态方法只在接收者是新建字面量时放行；冻结/改写全局对象必须报红
      // （评审实证：Object/Reflect 任意方法曾被整体放行）。
      // 裸 globalThis 判据 + 变更型静态方法判据各报一条 → 期望 2。
      ['Object.freeze(globalThis)', 'Object.freeze(globalThis);\nexport const a = 1;\n', 2],
      ['Object.defineProperty(globalThis)', 'Object.defineProperty(globalThis, "process", { value: {} });\nexport const a = 1;\n', 2],
      ['Reflect.set(globalThis)', 'Reflect.set(globalThis, "process", {});\nexport const a = 1;\n', 2],
      ['Object.assign(globalThis)', 'Object.assign(globalThis, { document: {} });\nexport const a = 1;\n', 2],
      // 别名 / rest / spread：逐形态识别补不完，裸 globalThis 判据一次封死。
      ['globalThis 别名属性访问', 'const g = globalThis; export const d = g.document;\n', 1],
      ['globalThis rest 解构', 'const { ...g } = globalThis; export const d = g.document;\n', 1],
      ['globalThis spread 别名', 'const g = { ...globalThis }; export const d = g.document;\n', 1],
      ['顶层 addEventListener', "globalThis.addEventListener('x', () => {});\nexport const a = 1;\n", 2],
      // class heritage 是**加载期值位置**（评审实证：早前整类被当类型位置 → 零违例）。
      // interface heritage / implements 仍是纯类型，见下方正例。
      ['class extends HTMLElement（加载期求值）', 'export class A extends HTMLElement {}\n', 1],
      ['class extends window.HTMLElement', 'export class B extends window.HTMLElement {}\n', 1],
      ['class extends Buffer', 'export class C extends Buffer {}\n', 1],
      // 纯方法链的回调体会在模块加载时立即执行，不能借白名单绕过。
      ['纯方法链回调体副作用', "export const X = [1].map(() => fetch('/x'));\n", 1],
      ['纯方法链传入副作用回调', 'const XS = [1];\nexport const Y = XS.map(fetch);\n', 1],
      // 本地函数回调会被解析并继续扫描函数体（不能把「本地函数」当免检通行证）。
      ['本地函数回调体内副作用', "function bad(x: number) { return fetch('/x'); }\nconst XS = [1];\nexport const Y = XS.map(bad);\n", 1],
      // Array.from 的 mapFn 在调用点同步执行，同样不能漏扫。
      ['Array.from mapFn 副作用', "export const A = Array.from([1], () => fetch('/x'));\n", 1],
      // 其它「接收数据 + 同步回调」的标准库入口：白名单放行调用本身，但回调实参
      // 必须继续扫描（评审实证早前四类全部 0 违例）。
      ['JSON.parse reviver 副作用', 'export const A = JSON.parse("{}", () => fetch("/x"));\n', 1],
      ['JSON.stringify replacer 副作用', 'export const A = JSON.stringify({}, () => fetch("/x"));\n', 1],
      ['Object.groupBy 回调副作用', 'export const A = Object.groupBy([1], () => fetch("/x"));\n', 1],
      ['Array.fromAsync mapFn 副作用', 'export const A = Array.fromAsync([1], () => fetch("/x"));\n', 1],
      // 回调位传标识符时同样 fail-closed：无法解析到本地函数/白名单即报红。
      ['Array.from 传入未知回调标识符', 'export const A = Array.from([1], fetch);\n', 1],
      ['replace 传入未知回调标识符', 'export const A = "a".replace(/a/, fetch);\n', 1],
      // 回调位非函数/非标识符表达式同样 fail-closed：仅字面量形态可证明纯，
      // 属性访问 / 条件 / 序列 / 非空断言一律报「无法证明纯」
      // （评审实证早前这些形态全部 0 违例，等价于 `[1].map([fetch][0])` 已报红）。
      ['JSON.parse reviver 属性访问', 'export const A = JSON.parse("{}", h.rev);\n', 1],
      ['Array.from mapFn 属性访问', 'export const A = Array.from([1], h.mapFn);\n', 1],
      // 裸 undefined 只有在未被本地同名绑定遮蔽时才算「可证明纯」；ES module 允许
      // 遮蔽 undefined，且 JSON.stringify 会在加载期同步调用它。
      ['undefined 被本地遮蔽', 'const undefined = fetch;\nexport const A = JSON.stringify({}, undefined);\n', 1],
      // 回调参数只放行白名单纯方法；其它调用仍按副作用处理。
      ['回调参数上的非白名单方法', 'const XS = ["a"];\nexport const S = XS.map((s) => s.unknownSideEffect());\n', 1],
      ['回调参数上的副作用调用', 'const XS = ["a"];\nexport const S = XS.map((s) => fetch(s));\n', 1],
      ['副作用 import', "import 'react';\nexport const a = 1;\n", 1],
      ['electron 裸依赖', "import e from 'electron';\nexport const a = e;\n", 1],
      ['node 内置', "import fs from 'node:fs';\nexport const a = fs;\n", 1],
      ['桌面私有别名 @/', "import { X } from '@/x';\nexport const a = X;\n", 1],
      ['测试别名 @test/', "import { X } from '@test/x';\nexport const a = X;\n", 1],
      ['shared-ui 自别名', "import { X } from '@shared-ui/components/X';\nexport const a = X;\n", 1],
      ['fixed + inset-0', 'export const a = () => <div className="fixed inset-0" />;\n', 1],
      ['antigravity 字符串', "export const a = 'antigravity';\n", 1],
      ['原生 title=', 'export const a = () => <div title="x" />;\n', 1],
    ];
    for (const [label, text, expected] of cases) {
      const actual = checkSources([p(label.replace(/[^\w一-龥]+/gu, '_'), text)]);
      r7pChecked += 1;
      if (actual.length !== expected) {
        failures.push(`R7-P ${label} 应命中 ${expected} 条，实际 ${actual.length} 条：\n${actual.join('\n')}`);
      }
    }
    const good = [
      {
        path: 'src/shared-ui/components/Good.tsx',
        text: "import { useState } from 'react';\nimport type { X } from '@shared/types';\nexport const d = () => useState(0);\n",
      },
      {
        // 顶层纯初始化白名单：memo / Object.freeze / new Map / createContext / Math
        path: 'src/shared-ui/components/GoodPure.tsx',
        text:
          "import { memo, createContext } from 'react';\n" +
          'export const A = memo(() => null);\n' +
          'export const B = Object.freeze({ a: 1 });\n' +
          'export const C = new Map();\n' +
          'export const D = createContext(null);\n' +
          'export const E = Math.max(1, 2);\n',
      },
      {
        // 类型位置不是运行时引用：DOM / Node 类型在移动端会被擦除，不得误报。
        path: 'src/shared-ui/components/GoodTypes.tsx',
        text:
          "import { forwardRef } from 'react';\n" +
          'export const A = forwardRef<HTMLDivElement, { el: HTMLElement }>((p, r) => null);\n' +
          'export type X = typeof process;\n',
      },
      {
        // shared-ui 内的合法相对导入：必须解析在 src/shared-ui 内。
        path: 'src/shared-ui/components/GoodRelative.tsx',
        text: "import { X } from './Other';\nexport const a = X;\n",
      },
      {
        // 局部同名绑定：参数 / 变量 / class 字段与方法 / catch / enum 成员都不是
        // 对 Node 全局的求值（评审实证早前全部误报）。
        path: 'src/shared-ui/components/GoodShadow.tsx',
        text:
          'export const f = (process: string) => process;\n' +
          'export function g(process: string): string { return process; }\n' +
          'export class A { process = 1; }\n' +
          'export class B { process() { return 1; } }\n' +
          'export function h() { try { return 1; } catch (process) { return process; } }\n' +
          'export enum E { process }\n' +
          'const Buffer = 1;\n' +
          'export const x = Buffer;\n',
      },
      {
        // 顶层纯方法链：字面量/顶层字面量常量上的 Array/String 方法不产生外部副作用。
        path: 'src/shared-ui/components/GoodMethods.tsx',
        text:
          'const BASE_OPTIONS = [{ a: 1 }];\n' +
          'export const OPTIONS = BASE_OPTIONS.map((x) => ({ ...x, b: 2 }));\n' +
          'const BASE = [3, 1, 2];\n' +
          'export const SORTED = [...BASE].sort((a, b) => a - b);\n' +
          'const XS = [1, 0, 2];\n' +
          'export const EVEN = XS.filter(Boolean);\n' +
          'export const SUM = XS.reduce((a, b) => a + b, 0);\n',
      },
      {
        // interface heritage / implements 是纯类型位置（运行时擦除），不得误报。
        // 注意用 HTMLElement / HTMLDivElement / Buffer 这些**真实在禁报名单里**的
        // 全局：早前用 `extends Window`（不在名单）是假绿正例，测不出 heritageOwnerNode
        // 对 interface 永远返回 null 的缺陷。
        path: 'src/shared-ui/components/GoodHeritage.tsx',
        text:
          'export interface I extends HTMLElement { a: string; }\n' +
          'export interface J extends HTMLDivElement { readonly tagName: "div"; }\n' +
          'export interface K extends Buffer { readonly length: number; }\n' +
          'export class D implements HTMLDivElement { readonly tagName = "div"; }\n',
      },
      {
        // memo / forwardRef 只是**保存回调**，回调体在渲染时执行，不是模块加载期
        // 副作用；PlanetOrbit（memo(function PlanetOrbit(){ angles.map… })）实测误报。
        path: 'src/shared-ui/components/GoodMemoCallbacks.tsx',
        text:
          "import { memo, forwardRef, useRef, useState } from 'react';\n" +
          'export const A = memo(function A() { const [n] = useState(0); return n; });\n' +
          'export const B = memo(function B() { const angles = [1]; return angles.map((a) => a); });\n' +
          'export const C = forwardRef((p, r) => { const x = useRef(0); return x; });\n',
      },
      {
        // 本地函数 / const 箭头作为回调：能唯一解析到本地函数体，按纯函数继续判定。
        path: 'src/shared-ui/components/GoodCallbacks.tsx',
        text:
          'const reducer = (a: number, b: number) => a + b;\n' +
          'function double(x: number) { return x * 2; }\n' +
          'const isEven = (x: number) => x % 2 === 0;\n' +
          'const XS = [1, 2, 3];\n' +
          'export const SUM = XS.reduce(reducer, 0);\n' +
          'export const DOUBLED = XS.map(double);\n' +
          'export const EVENS = XS.filter(isEven);\n',
      },
      {
        // 回调参数上调用白名单纯方法（trim/toUpperCase）不产生外部副作用。
        path: 'src/shared-ui/components/GoodCallbackParams.tsx',
        text:
          'const XS = [" a ", "b"];\n' +
          'export const TRIMMED = XS.map((s) => s.trim());\n' +
          'export const UPPER = XS.map((s) => s.trim().toUpperCase());\n',
      },
      {
        // 标准库同步回调位放行白名单全局函数（Array.from 的 mapFn = String）。
        path: 'src/shared-ui/components/GoodStdlibCallback.tsx',
        text: 'const XS = [1, 2];\nexport const A = Array.from(XS, String);\n',
      },
      {
        // 标准库同步回调位放行可唯一解析的本地纯函数（Array.from 的 mapFn = double）。
        path: 'src/shared-ui/components/GoodLocalMapFn.tsx',
        text: 'function double(x: number) { return x * 2; }\nexport const A = Array.from([1], double);\n',
      },
      {
        // 回调位的裸 `undefined` 不是回调（评审实证早前误报 1 条）。
        path: 'src/shared-ui/components/GoodUndefinedReplacer.tsx',
        text: 'export const A = JSON.stringify({ a: 1 }, undefined, 2);\n',
      },
      {
        // 回调位的本地字面量常量数组不是回调（评审实证早前误报 1 条）。
        path: 'src/shared-ui/components/GoodLocalReplacerKeys.tsx',
        text: 'const KEYS = ["a", "b"];\nexport const B = JSON.stringify({ a: 1, b: 2 }, KEYS);\n',
      },
      {
        // 变更型静态方法的接收者是新建字面量：纯初始化，不触碰外部世界。
        path: 'src/shared-ui/components/GoodMutatingLiteral.tsx',
        text:
          'export const A = Object.freeze({ a: 1 });\n' +
          'export const B = Object.assign({}, { a: 1 });\n',
      },
      {
        // 标签不是值引用：label / break label 不得当作 Node 全局（此前同一行报两次）。
        path: 'src/shared-ui/components/GoodLabels.tsx',
        text:
          'process: for (;;) { break process; }\n' +
          'outer: for (;;) { continue outer; }\n' +
          'export const a = 1;\n',
      },
      {
        // 解构普通本地对象不是取平台全局：不得被 globalThis 解构判据误伤。
        path: 'src/shared-ui/components/GoodLocalDestructure.tsx',
        text:
          'const cfg = { document: 1, process: 2 };\n' +
          'const { document, process } = cfg;\n' +
          'export const a = document + process;\n',
      },
    ];
    for (const sample of good) {
      const actual = checkSources([sample]);
      r7pGoodChecked += 1;
      if (actual.length) failures.push(`R7-P 合成正例不应报错（${sample.path}）：\n${actual.join('\n')}`);
    }
  }

  // ---- R7-D 依赖方向（逐条反例：别名 / 相对路径 / @shared 穿越 / require / preload / shared）
  let r7dChecked = 0;
  let r7dGoodChecked = 0;
  {
    const cases = [
      ['@shared-ui 别名', 'src/main/fake-shared-ui.ts', "import { X } from '@shared-ui/components/X';\nexport const a = X;\n", 1],
      ['相对路径', 'src/main/fake-rel.ts', "import { X } from '../shared-ui/components/X';\nexport const a = X;\n", 1],
      ['@shared 穿越', 'src/main/fake-alias.ts', "import { X } from '@shared/../shared-ui/components/X';\nexport const a = X;\n", 1],
      ['require 形式', 'src/main/fake-require.ts', "const X = require('@shared-ui/components/X');\nexport const a = X;\n", 1],
      ['preload 反向依赖', 'src/preload/fake.ts', "import { X } from '@shared-ui/components/X';\nexport const a = X;\n", 1],
      ['src/shared 相对反向依赖', 'src/shared/fake.ts', "import { X } from '../shared-ui/components/X';\nexport const a = X;\n", 1],
    ];
    for (const [label, path, text, expected] of cases) {
      const actual = checkSources([{ path, text }]);
      r7dChecked += 1;
      if (actual.length !== expected) {
        failures.push(`R7-D ${label} 应命中 ${expected} 条，实际 ${actual.length} 条：\n${actual.join('\n')}`);
      }
    }
    const good = [
      { path: 'src/shared/fake-plain.ts', text: "import { X } from './x';\nexport const a = X;\n" },
      { path: 'src/main/fake-shared.ts', text: "import { X } from '@shared/types';\nexport const a = X;\n" },
      // renderer 是允许方向：不应误报
      { path: 'src/renderer/src/fake.ts', text: "import { X } from '@shared-ui/components/X';\nexport const a = X;\n" },
    ];
    for (const sample of good) {
      const actual = checkSources([sample]);
      r7dGoodChecked += 1;
      if (actual.length) failures.push(`R7-D 合成正例不应报错（${sample.path}）：\n${actual.join('\n')}`);
    }
  }

  // ---- R7-W 包装器 parity（逐条反例；每条单独断言，漏项不会被总数掩盖）
  let r7wChecked = 0;
  {
    const shared = 'src/shared-ui/components/FakeWidget.tsx';
    const desktop = 'src/renderer/src/components/FakeWidget.tsx';
    const mobile = 'mobile/src/components/FakeWidget.tsx';
    const sharedText = 'export function FakeWidget() { return null; }\n';
    const goodWrapper = "export { FakeWidget } from '@shared-ui/components/FakeWidget';\n";
    const registry = {
      version: 1,
      root: SHARED_UI_DIR,
      alias: SHARED_UI_ALIAS,
      components: [{ name: 'FakeWidget', shared, desktop, mobile, exports: ['FakeWidget'] }],
    };
    const expectW = (label, violations, expected, needle) => {
      r7wChecked += 1;
      const okCount = violations.length === expected;
      const okNeedle = !needle || violations.some((v) => v.includes(needle));
      if (!okCount || !okNeedle) {
        failures.push(
          `R7-W ${label} 应命中 ${expected} 条${needle ? `（含「${needle}」）` : ''}，实际 ${violations.length} 条：\n${violations.join('\n')}`,
        );
      }
    };

    expectW(
      '合成正例',
      checkSharedUiWrappers(registry, { [shared]: sharedText, [desktop]: goodWrapper, [mobile]: goodWrapper }),
      0,
    );

    // ---- adapter 端（移动端 PlanetOrbit 一类 memo 适配器）：允许本地 memo 壳，
    // 但壳必须真实引用共享导入；预算与反抄判据照常生效。
    const adapterRegistry = {
      ...registry,
      components: [{ ...registry.components[0], adapter: { mobile: 'memo 适配器：覆盖移动端视觉分叉' } }],
    };
    expectW(
      'adapter 正例（memo 壳引用共享组件）',
      checkSharedUiWrappers(adapterRegistry, {
        [shared]: sharedText,
        [desktop]: goodWrapper,
        [mobile]:
          "import { memo } from 'react';\nimport { FakeWidget as Base } from '@shared-ui/components/FakeWidget';\nexport const FakeWidget = memo(function FakeWidget() { return <Base />; });\n",
      }),
      0,
    );
    expectW(
      'adapter 反例（import 了但壳未引用共享组件）',
      checkSharedUiWrappers(adapterRegistry, {
        [shared]: sharedText,
        [desktop]: goodWrapper,
        [mobile]:
          "import { memo } from 'react';\nimport { FakeWidget as Base } from '@shared-ui/components/FakeWidget';\nexport const FakeWidget = memo(function FakeWidget() { return null; });\n",
      }),
      1,
      '适配器未使用共享组件',
    );
    expectW(
      'adapter 反例（未 import 共享模块）',
      checkSharedUiWrappers(adapterRegistry, {
        [shared]: sharedText,
        [desktop]: goodWrapper,
        [mobile]:
          "import { memo } from 'react';\nexport const FakeWidget = memo(function FakeWidget() { return null; });\n",
      }),
      1,
      '未 import',
    );
    // 评审阻断回归：共享绑定只出现在**类型位置**不算「真实引用」。
    expectW(
      'adapter 反例（仅返回类型提及共享绑定）',
      checkSharedUiWrappers(adapterRegistry, {
        [shared]: sharedText,
        [desktop]: goodWrapper,
        [mobile]:
          "import { memo } from 'react';\nimport { FakeWidget as Base } from '@shared-ui/components/FakeWidget';\nexport const FakeWidget = memo(function FakeWidget(p: unknown): ReturnType<typeof Base> { return null as never; });\n",
      }),
      1,
      '适配器未使用共享组件',
    );
    expectW(
      'adapter 反例（仅类型断言提及共享绑定）',
      checkSharedUiWrappers(adapterRegistry, {
        [shared]: sharedText,
        [desktop]: goodWrapper,
        [mobile]:
          "import { memo } from 'react';\nimport { FakeWidget as Base } from '@shared-ui/components/FakeWidget';\nexport const FakeWidget = memo(function FakeWidget() { return null as unknown as typeof Base; });\n",
      }),
      1,
      '适配器未使用共享组件',
    );
    expectW(
      'adapter 反例（函数声明仅返回类型提及共享绑定）',
      checkSharedUiWrappers(adapterRegistry, {
        [shared]: sharedText,
        [desktop]: goodWrapper,
        [mobile]:
          "import { FakeWidget as Base } from '@shared-ui/components/FakeWidget';\nexport function FakeWidget(): typeof Base | null { return null; }\n",
      }),
      1,
      '适配器未使用共享组件',
    );
    // 评审主要：只在死分支里「碰一下」共享绑定、实际返回端内旧实现，仍属半迁移。
    expectW(
      'adapter 反例（死分支引用共享组件、实际返回旧实现）',
      checkSharedUiWrappers(adapterRegistry, {
        [shared]: sharedText,
        [desktop]: goodWrapper,
        [mobile]:
          "import { memo } from 'react';\nimport { FakeWidget as Base } from '@shared-ui/components/FakeWidget';\nexport const FakeWidget = memo(function FakeWidget() { if (false) return <Base />; return <div>old implementation</div>; });\n",
      }),
      1,
      '适配器未使用共享组件',
    );
    // 早退的 loading/空态不影响判定：最终返回共享组件即可。
    expectW(
      'adapter 正例（早退空态 + 最终返回共享组件）',
      checkSharedUiWrappers(adapterRegistry, {
        [shared]: sharedText,
        [desktop]: goodWrapper,
        [mobile]:
          "import { memo } from 'react';\nimport { FakeWidget as Base } from '@shared-ui/components/FakeWidget';\nexport const FakeWidget = memo(function FakeWidget({ ready }: { ready: boolean }) { if (!ready) return null; return <Base />; });\n",
      }),
      0,
    );
    // 早退 / 三元 / 嵌套分支里的端内旧实现，同样属半迁移。
    expectW(
      'adapter 反例（早退分支返回旧实现）',
      checkSharedUiWrappers(adapterRegistry, {
        [shared]: sharedText,
        [desktop]: goodWrapper,
        [mobile]:
          "import { memo } from 'react';\nimport { FakeWidget as Base } from '@shared-ui/components/FakeWidget';\nexport const FakeWidget = memo(function FakeWidget({ c }: { c: boolean }) { if (c) return <div>old</div>; return <Base />; });\n",
      }),
      1,
      '适配器未使用共享组件',
    );
    expectW(
      'adapter 反例（三元分支返回旧实现）',
      checkSharedUiWrappers(adapterRegistry, {
        [shared]: sharedText,
        [desktop]: goodWrapper,
        [mobile]:
          "import { memo } from 'react';\nimport { FakeWidget as Base } from '@shared-ui/components/FakeWidget';\nexport const FakeWidget = memo(function FakeWidget({ c }: { c: boolean }) { return c ? <Base /> : <div>old</div>; });\n",
      }),
      1,
      '适配器未使用共享组件',
    );
    expectW(
      'adapter 反例（嵌套三元返回旧实现）',
      checkSharedUiWrappers(adapterRegistry, {
        [shared]: sharedText,
        [desktop]: goodWrapper,
        [mobile]:
          "import { memo } from 'react';\nimport { FakeWidget as Base } from '@shared-ui/components/FakeWidget';\nexport const FakeWidget = memo(function FakeWidget({ c }: { c: boolean }) { return <div>{c ? <Base /> : <div>old</div>}</div>; });\n",
      }),
      1,
      '适配器未使用共享组件',
    );

    expectW(
      '未 import 共享模块',
      checkSharedUiWrappers(registry, {
        [shared]: sharedText,
        [desktop]: 'export const FakeWidget = () => null;\n',
        [mobile]: goodWrapper,
      }),
      1,
      '未 import',
    );

    expectW(
      'type-only 引用',
      checkSharedUiWrappers(registry, {
        [shared]: sharedText,
        [desktop]: "import type { FakeWidget } from '@shared-ui/components/FakeWidget';\nexport type { FakeWidget };\n",
        [mobile]: goodWrapper,
      }),
      1,
      'type-only',
    );

    // 更强的绕过形态：type-only 导入 + 端内本地实现（导出名对得上，运行时却是旧实现）。
    expectW(
      'type-only 引用 + 端内本地实现',
      checkSharedUiWrappers(registry, {
        [shared]: sharedText,
        [desktop]:
          "import type { FakeWidget } from '@shared-ui/components/FakeWidget';\nexport const FakeWidget = () => null;\n",
        [mobile]: goodWrapper,
      }),
      1,
      'type-only',
    );

    expectW(
      '值导入但未导出（未使用）',
      checkSharedUiWrappers(registry, {
        [shared]: sharedText,
        [desktop]: "import { FakeWidget } from '@shared-ui/components/FakeWidget';\nexport const other = 1;\n",
        [mobile]: goodWrapper,
      }),
      1,
      '未导出',
    );

    // 绑定身份：导入名与导出名相同 ≠ 导出的是共享绑定。以下三种半迁移必须报红。
    expectW(
      'import 别名 + 导出本地旧实现',
      checkSharedUiWrappers(registry, {
        [shared]: sharedText,
        [desktop]:
          "import { FakeWidget as SharedWidget } from '@shared-ui/components/FakeWidget';\nexport const FakeWidget = () => null;\n",
        [mobile]: goodWrapper,
      }),
      1,
      '未导出',
    );
    expectW(
      '本地实现经 export { Impl as FakeWidget } 冒充',
      checkSharedUiWrappers(registry, {
        [shared]: sharedText,
        [desktop]:
          "import { FakeWidget } from '@shared-ui/components/FakeWidget';\nconst Impl = () => null;\nexport { Impl as FakeWidget };\n",
        [mobile]: goodWrapper,
      }),
      1,
      '未导出',
    );
    expectW(
      'namespace 只在注释里出现 + 本地旧实现',
      checkSharedUiWrappers(registry, {
        [shared]: sharedText,
        [desktop]:
          "import * as UI from '@shared-ui/components/FakeWidget';\nconst Local = () => null;\nexport { Local as FakeWidget }; // UI.FakeWidget\n",
        [mobile]: goodWrapper,
      }),
      1,
      '未导出',
    );
    // `export *` 不得压过显式导出：ESM 运行时显式导出优先，包装器可以借此在
    // 共享 star 的掩护下继续导出端内旧实现（评审阻断）。
    expectW(
      'export * + 同名本地实现',
      checkSharedUiWrappers(registry, {
        [shared]: sharedText,
        [desktop]:
          "export * from '@shared-ui/components/FakeWidget';\nexport const FakeWidget = () => null;\n",
        [mobile]: goodWrapper,
      }),
      1,
      '未导出',
    );
    expectW(
      'export * + 本地别名冒充',
      checkSharedUiWrappers(registry, {
        [shared]: sharedText,
        [desktop]:
          "export * from '@shared-ui/components/FakeWidget';\nconst Local = () => null;\nexport { Local as FakeWidget };\n",
        [mobile]: goodWrapper,
      }),
      1,
      '未导出',
    );
    expectW(
      'export * + 外部模块 re-export 冒充',
      checkSharedUiWrappers(registry, {
        [shared]: sharedText,
        [desktop]:
          "export * from '@shared-ui/components/FakeWidget';\nexport { FakeWidget } from './local';\n",
        [mobile]: goodWrapper,
      }),
      1,
      '未导出',
    );
    expectW(
      '仅 export * 正例',
      checkSharedUiWrappers(registry, {
        [shared]: sharedText,
        [desktop]: "export * from '@shared-ui/components/FakeWidget';\n",
        [mobile]: goodWrapper,
      }),
      0,
    );
    // type-only 显式导出在运行时被擦除，不会遮蔽 `export *` 的值导出。
    expectW(
      'export * + 同名 type-only re-export 正例',
      checkSharedUiWrappers(registry, {
        [shared]: sharedText,
        [desktop]:
          "export * from '@shared-ui/components/FakeWidget';\nexport type { FakeWidget } from '@shared-ui/components/FakeWidget';\n",
        [mobile]: goodWrapper,
      }),
      0,
    );
    // 类型转发在运行时被擦除，不构成端内第二份实现，不得计入包装器预算。
    expectW(
      '类型转发不计入包装器预算',
      checkSharedUiWrappers(registry, {
        [shared]: sharedText,
        [desktop]:
          "export { FakeWidget } from '@shared-ui/components/FakeWidget';\n" +
          Array.from({ length: 10 }, (_, i) => `export type { T${i} } from '@shared-ui/components/FakeWidget';`).join(
            '\n',
          ) +
          '\n',
        [mobile]: goodWrapper,
      }),
      0,
    );
    // 合法薄别名：`export { L as W }` / `const W = NS.W` / namespace 解构都必须放行。
    expectW(
      '合法薄别名导出共享绑定',
      checkSharedUiWrappers(registry, {
        [shared]: sharedText,
        [desktop]:
          "import { FakeWidget as SharedWidget } from '@shared-ui/components/FakeWidget';\nexport { SharedWidget as FakeWidget };\n",
        [mobile]: goodWrapper,
      }),
      0,
    );
    expectW(
      '合法 namespace 属性薄别名',
      checkSharedUiWrappers(registry, {
        [shared]: sharedText,
        [desktop]:
          "import * as UI from '@shared-ui/components/FakeWidget';\nexport const FakeWidget = UI.FakeWidget;\n",
        [mobile]: goodWrapper,
      }),
      0,
    );
    expectW(
      '合法 namespace 解构',
      checkSharedUiWrappers(registry, {
        [shared]: sharedText,
        [desktop]:
          "import * as UI from '@shared-ui/components/FakeWidget';\nconst { FakeWidget } = UI;\nexport { FakeWidget };\n",
        [mobile]: goodWrapper,
      }),
      0,
    );

    // 注册表自带的预算硬上限 / 缺字段不能变成跳过检查的后门。
    expectW(
      'wrapperBudget 超硬上限',
      checkSharedUiWrappers(
        { ...registry, components: [{ ...registry.components[0], wrapperBudget: { lines: 1000 } }] },
        { [shared]: sharedText, [desktop]: goodWrapper, [mobile]: goodWrapper },
      ),
      1,
      'wrapperBudget',
    );
    expectW(
      '注册表条目缺 shared 字段',
      checkSharedUiWrappers(
        { ...registry, components: [{ name: 'FakeWidget', desktop, mobile }] },
        { [desktop]: goodWrapper, [mobile]: goodWrapper },
      ),
      1,
      '缺字段 shared',
    );
    // 薄包装器 + 大段说明注释：行/ token 预算只算代码，不能被注释顶爆。
    expectW(
      '长注释薄包装器（预算只算代码）',
      checkSharedUiWrappers(registry, {
        [shared]: sharedText,
        [desktop]: `/*\n${Array.from({ length: 80 }, () => 'lorem ipsum dolor sit amet').join('\n')}\n*/\n${goodWrapper}`,
        [mobile]: goodWrapper,
      }),
      0,
    );

    expectW(
      '超预算',
      checkSharedUiWrappers(registry, {
        [shared]: sharedText,
        [desktop]: goodWrapper,
        [mobile]:
          "import { FakeWidget } from '@shared-ui/components/FakeWidget';\n" +
          'export { FakeWidget };\n' +
          Array.from({ length: 12 }, (_, i) => `export const v${i} = ${i};`).join('\n') +
          '\n',
      }),
      1,
      '预算',
    );

    // R7-D 反抄：包装器把共享实现的 token 串整段抄回端内（预算内也要拦）。
    const copyRegistry = { ...registry, components: [{ ...registry.components[0], copyRunTokens: 4 }] };
    expectW(
      '反抄（copyRunTokens=4）',
      checkSharedUiWrappers(copyRegistry, {
        [shared]:
          'export function FakeWidget(a: number, b: number, c: number, d: number, e: number, f: number) { return a + b + c + d + e + f; }\n',
        [desktop]:
          "import { FakeWidget } from '@shared-ui/components/FakeWidget';\nexport { FakeWidget };\n" +
          'const copied = (a: number, b: number, c: number, d: number, e: number, f: number) => a + b + c + d + e + f;\n',
        [mobile]: goodWrapper,
      }),
      1,
      '内联旧实现',
    );

    // 小共享件（RaceHorse / DiffStat 一类）：固定阈值 40 形同虚设 ——
    // 整份实现抄进包装器后公共 run 仍 < 40、预算也够。阈值必须随共享件规模收缩。
    const smallShared = 'src/shared-ui/components/DiffStat.tsx';
    const smallRegistry = {
      version: 1,
      root: SHARED_UI_DIR,
      alias: SHARED_UI_ALIAS,
      components: [
        {
          name: 'DiffStat',
          shared: smallShared,
          desktop: 'src/renderer/src/components/DiffStat.tsx',
          mobile: 'mobile/src/components/DiffStat.tsx',
          exports: ['DiffStat'],
        },
      ],
    };
    expectW(
      '小共享件整份复制（默认阈值）',
      checkSharedUiWrappers(smallRegistry, {
        [smallShared]: 'export const DiffStat = (a: number, b: number) => a + b;\n',
        'src/renderer/src/components/DiffStat.tsx':
          "import { DiffStat } from '@shared-ui/components/DiffStat';\nexport { DiffStat };\nconst DiffStatCopy = (a: number, b: number) => a + b;\n",
        'mobile/src/components/DiffStat.tsx': "export { DiffStat } from '@shared-ui/components/DiffStat';\n",
      }),
      1,
      '内联旧实现',
    );

    // 注释垫高绕过：给共享件写一长段注释不能把派生阈值抬回默认 40。
    expectW(
      '小共享件 + 注释垫高阈值',
      checkSharedUiWrappers(smallRegistry, {
        [smallShared]:
          '// ' + 'padding '.repeat(200) + '\nexport const DiffStat = (a: number, b: number) => a + b;\n',
        'src/renderer/src/components/DiffStat.tsx':
          "import { DiffStat } from '@shared-ui/components/DiffStat';\nexport { DiffStat };\nconst DiffStatCopy = (a: number, b: number) => a + b;\n",
        'mobile/src/components/DiffStat.tsx': "export { DiffStat } from '@shared-ui/components/DiffStat';\n",
      }),
      1,
      '内联旧实现',
    );

    // 注释切断 run：共享件注释插在参数列表中间不能把整份复制拆成两段短 run。
    expectW(
      '小共享件 + 注释切断 run',
      checkSharedUiWrappers(smallRegistry, {
        [smallShared]: 'export const DiffStat = (a: number, /*x*/ b: number) => a + b;\n',
        'src/renderer/src/components/DiffStat.tsx':
          "import { DiffStat } from '@shared-ui/components/DiffStat';\nexport { DiffStat };\nconst DiffStatCopy = (a: number, b: number) => a + b;\n",
        'mobile/src/components/DiffStat.tsx': "export { DiffStat } from '@shared-ui/components/DiffStat';\n",
      }),
      1,
      '内联旧实现',
    );

    // 行内 // 注释切碎：早前 stripCommentsForTokens 只剥整行注释，注释词进入
    // token 流把公共 run 切到阈值以下（评审实证）。scanner 必须天然跳过注释。
    expectW(
      '小共享件 + 行内注释切碎复制',
      checkSharedUiWrappers(smallRegistry, {
        [smallShared]: 'export const DiffStat = (a: number, b: number) => a + b;\n',
        'src/renderer/src/components/DiffStat.tsx':
          "import { DiffStat } from '@shared-ui/components/DiffStat';\nexport { DiffStat };\n" +
          'const DiffStatCopy = (a: number, // x\n b: number) => a + b;\n',
        'mobile/src/components/DiffStat.tsx': "export { DiffStat } from '@shared-ui/components/DiffStat';\n",
      }),
      1,
      '内联旧实现',
    );
    expectW(
      'copyRunTokens 超硬上限',
      checkSharedUiWrappers(
        { ...registry, components: [{ ...registry.components[0], copyRunTokens: 100000 }] },
        { [shared]: sharedText, [desktop]: goodWrapper, [mobile]: goodWrapper },
      ),
      1,
      'copyRunTokens',
    );

    // 分层 fail-closed：注册表路径先规范化再判前缀，`..` 穿越必须当场报红。
    expectW(
      'shared 路径 .. 穿越',
      checkSharedUiWrappers(
        {
          ...registry,
          components: [
            { ...registry.components[0], shared: 'src/shared-ui/components/../renderer/src/OldFakeWidget.tsx' },
          ],
        },
        { [desktop]: goodWrapper, [mobile]: goodWrapper },
      ),
      1,
      'shared 必须在',
    );
    expectW(
      'desktop 路径 .. 穿越',
      checkSharedUiWrappers(
        { ...registry, components: [{ ...registry.components[0], desktop: 'src/renderer/../mobile/src/FakeWidget.tsx' }] },
        { [shared]: sharedText, [mobile]: goodWrapper },
      ),
      1,
      'desktop 包装器必须在',
    );
    expectW(
      'mobile 路径 .. 穿越',
      checkSharedUiWrappers(
        {
          ...registry,
          components: [{ ...registry.components[0], mobile: 'mobile/src/../../src/renderer/src/FakeWidget.tsx' }],
        },
        { [shared]: sharedText, [desktop]: goodWrapper },
      ),
      1,
      'mobile 包装器必须在',
    );
    expectW(
      'shared 绝对路径',
      checkSharedUiWrappers(
        {
          ...registry,
          components: [{ ...registry.components[0], shared: '/repo/src/shared-ui/components/FakeWidget.tsx' }],
        },
        { [desktop]: goodWrapper, [mobile]: goodWrapper },
      ),
      1,
      '路径非法',
    );
    // 注册表指向测试文件：R7-P 对 *.test.* 整体豁免，若允许注册就会带着
    // electron/node 依赖通过 parity（评审 probe6）。
    expectW(
      'shared 指向测试文件',
      checkSharedUiWrappers(
        {
          ...registry,
          components: [{ ...registry.components[0], shared: 'src/shared-ui/components/FakeWidget.test.tsx' }],
        },
        { [desktop]: goodWrapper, [mobile]: goodWrapper },
      ),
      1,
      '测试文件',
    );
    expectW(
      'desktop 包装器指向测试文件',
      checkSharedUiWrappers(
        {
          ...registry,
          components: [{ ...registry.components[0], desktop: 'src/renderer/src/components/FakeWidget.test.tsx' }],
        },
        { [shared]: sharedText, [mobile]: goodWrapper },
      ),
      1,
      '测试文件',
    );
    expectW(
      'mobile 包装器指向测试文件',
      checkSharedUiWrappers(
        {
          ...registry,
          components: [{ ...registry.components[0], mobile: 'mobile/src/components/FakeWidget.test.tsx' }],
        },
        { [shared]: sharedText, [desktop]: goodWrapper },
      ),
      1,
      '测试文件',
    );

    expectW(
      '共享文件缺失',
      checkSharedUiWrappers(registry, { [desktop]: goodWrapper, [mobile]: goodWrapper }),
      1,
      '共享文件不存在',
    );
    expectW(
      '包装器文件缺失',
      checkSharedUiWrappers(registry, { [shared]: sharedText, [desktop]: goodWrapper }),
      1,
      '包装器不存在',
    );
    expectW(
      '共享文件未导出注册名',
      checkSharedUiWrappers(registry, {
        [shared]: 'export const Other = 1;\n',
        [desktop]: goodWrapper,
        [mobile]: goodWrapper,
      }),
      1,
      '未导出命名导出',
    );
    // default 导出语义：`export default function W(){}` 运行时只导出 default，
    // 局部名 W **不是**具名导出（评审实证：exports:["W"] + 包装器 export { W }
    // 被放行，而 exports:["default"] 反而报错）。
    const defaultRegistry = { ...registry, components: [{ ...registry.components[0], exports: ['default'] }] };
    const defaultWrapper = "export { default } from '@shared-ui/components/FakeWidget';\n";
    expectW(
      'default 导出被当成具名导出（运行时不存在）',
      checkSharedUiWrappers(registry, {
        [shared]: 'export default function FakeWidget() { return null; }\n',
        [desktop]: "export { FakeWidget } from '@shared-ui/components/FakeWidget';\n",
        [mobile]: goodWrapper,
      }),
      1,
      '未导出命名导出',
    );
    expectW(
      'export default function + exports:["default"] 正例',
      checkSharedUiWrappers(defaultRegistry, {
        [shared]: 'export default function FakeWidget() { return null; }\n',
        [desktop]: defaultWrapper,
        [mobile]: defaultWrapper,
      }),
      0,
    );
    expectW(
      '匿名 export default function + exports:["default"] 正例',
      checkSharedUiWrappers(defaultRegistry, {
        [shared]: 'export default function () { return null; }\n',
        [desktop]: defaultWrapper,
        [mobile]: defaultWrapper,
      }),
      0,
    );
    expectW(
      'export default class + exports:["default"] 正例',
      checkSharedUiWrappers(defaultRegistry, {
        [shared]: 'export default class FakeWidget { render() { return null; } }\n',
        [desktop]: defaultWrapper,
        [mobile]: defaultWrapper,
      }),
      0,
    );
    expectW(
      '包装器 export default function 不算导出注册名',
      checkSharedUiWrappers(registry, {
        [shared]: sharedText,
        [desktop]: 'export default function FakeWidget() { return null; }\n',
        [mobile]: goodWrapper,
      }),
      1,
      '未',
    );
    expectW(
      'exports 非法（空数组不能跳过校验）',
      checkSharedUiWrappers(
        { ...registry, components: [{ ...registry.components[0], exports: [] }] },
        { [shared]: sharedText, [desktop]: goodWrapper, [mobile]: goodWrapper },
      ),
      1,
      'exports',
    );
    expectW(
      '未登记共享组件',
      checkSharedUiWrappers(registry, {
        [shared]: sharedText,
        [desktop]: goodWrapper,
        [mobile]: goodWrapper,
        'src/shared-ui/components/Unregistered.tsx': 'export const X = 1;\n',
      }),
      1,
      '未在',
    );
    expectW('注册表结构非法', checkSharedUiWrappers({ version: 2 }, {}), 1, '结构非法');

    // 包装器 import 目标穿越：规范化后不等于登记的共享文件 → 视为未 import。
    expectW(
      '包装器 import 目标 @shared-ui/.. 穿越',
      checkSharedUiWrappers(registry, {
        [shared]: sharedText,
        [desktop]: "import { FakeWidget } from '@shared-ui/../renderer/src/Old';\nexport { FakeWidget };\n",
        [mobile]: goodWrapper,
      }),
      1,
      '未 import',
    );

    // ---- 公开导出面（评审 major）：exports 只覆盖共享导出名，而消费点实际 import
    // 的是公开别名与 default。以下四条分别验证「公开名/default 解析到共享壳」与
    // 「共享壳在、公开名/default 仍是端内旧实现」。
    const publicRegistry = {
      ...registry,
      components: [
        {
          ...registry.components[0],
          publicExports: { PublicWidget: 'FakeWidget' },
          defaultExport: 'FakeWidget',
          adapter: { desktop: 'memo 适配器', mobile: 'memo 适配器' },
        },
      ],
    };
    const publicGoodWrapper =
      "import { memo } from 'react';\n" +
      "import { FakeWidget as Base } from '@shared-ui/components/FakeWidget';\n" +
      'export const FakeWidget = memo(function FakeWidget() { return <Base />; });\n' +
      'export const PublicWidget = memo(function PublicWidget() { return <Base />; });\n' +
      'export default FakeWidget;\n';
    expectW(
      '公开别名 + default 解析到共享壳 正例',
      checkSharedUiWrappers(publicRegistry, {
        [shared]: sharedText,
        [desktop]: publicGoodWrapper,
        [mobile]: publicGoodWrapper,
      }),
      0,
    );
    expectW(
      '公开别名内联端内旧实现',
      checkSharedUiWrappers(publicRegistry, {
        [shared]: sharedText,
        [desktop]: publicGoodWrapper,
        [mobile]:
          "import { memo } from 'react';\n" +
          "import { FakeWidget as Base } from '@shared-ui/components/FakeWidget';\n" +
          'export const FakeWidget = memo(function FakeWidget() { return <Base />; });\n' +
          'export const PublicWidget = () => <span>legacy</span>;\n' +
          'export default FakeWidget;\n',
      }),
      1,
      '未导出公开别名',
    );
    expectW(
      'default 内联端内旧实现',
      checkSharedUiWrappers(publicRegistry, {
        [shared]: sharedText,
        [desktop]: publicGoodWrapper,
        [mobile]:
          "import { memo } from 'react';\n" +
          "import { FakeWidget as Base } from '@shared-ui/components/FakeWidget';\n" +
          'export const FakeWidget = memo(function FakeWidget() { return <Base />; });\n' +
          'export const PublicWidget = memo(function PublicWidget() { return <Base />; });\n' +
          'const Legacy = () => <span>legacy</span>;\n' +
          'export default Legacy;\n',
      }),
      1,
      '未导出 default',
    );
    expectW(
      'publicExports 指向未登记共享导出',
      checkSharedUiWrappers(
        {
          ...registry,
          components: [
            {
              ...registry.components[0],
              publicExports: { PublicWidget: 'Missing' },
              // default 合法登记，避免「未登记的额外导出 default」级联噪音；
              // 本用例只验证 publicExports 指向未登记共享导出。
              defaultExport: 'FakeWidget',
              adapter: { desktop: 'memo 适配器', mobile: 'memo 适配器' },
            },
          ],
        },
        { [shared]: sharedText, [desktop]: publicGoodWrapper, [mobile]: publicGoodWrapper },
      ),
      1,
      '指向未登记的共享导出',
    );

    // 公开别名/default 必须渲染**登记的那个**共享导出，不能拿同文件另一个导出顶替。
    {
      const twoExportShared = 'export function A() { return null; }\nexport function B() { return null; }\n';
      const twoRegistry = {
        ...registry,
        components: [
          {
            ...registry.components[0],
            name: 'A',
            exports: ['A'],
            publicExports: { PublicA: 'A' },
            defaultExport: 'A',
            adapter: { desktop: 'memo 适配器', mobile: 'memo 适配器' },
          },
        ],
      };
      const wrongSharedRef =
        "import { memo } from 'react';\n" +
        "import { A, B } from '@shared-ui/components/FakeWidget';\n" +
        'export { A };\n' +
        'export const PublicA = memo(function PublicA() { return <B />; });\n' +
        'export default PublicA;\n';
      expectW(
        '公开别名渲染另一个共享导出',
        checkSharedUiWrappers(twoRegistry, {
          [shared]: twoExportShared,
          [desktop]: wrongSharedRef,
          [mobile]: wrongSharedRef,
        }),
        4,
        '未导出公开别名',
      );
    }
    // 共享文件只有 type-only 导出：运行时没有组件，registry 不得把它当值导出。
    expectW(
      '共享文件只有 type-only 导出',
      checkSharedUiWrappers(registry, {
        [shared]: 'export interface FakeWidget { a: string }\n',
        [desktop]: goodWrapper,
        [mobile]: goodWrapper,
      }),
      1,
      '未导出命名导出',
    );
    // 包装器额外导出未登记的值：可能是「共享件在 + 端内旧实现」。
    expectW(
      '包装器存在未登记的额外导出',
      checkSharedUiWrappers(registry, {
        [shared]: sharedText,
        [desktop]: "export { FakeWidget } from '@shared-ui/components/FakeWidget';\nexport const Legacy = () => null;\n",
        [mobile]: goodWrapper,
      }),
      1,
      '未登记的额外导出',
    );
    // extraExports 不是「导出名白名单」：同名端内实现必须红，从共享层转发必须绿
    // （评审 major：契约 202 的半迁移藏在 extraExports 里）。
    {
      const extraRegistry = {
        ...registry,
        components: [{ ...registry.components[0], extraExports: ['changeStatCh'] }],
      };
      expectW(
        'extraExports 反例（同名端内本地实现）',
        checkSharedUiWrappers(extraRegistry, {
          [shared]: sharedText,
          [desktop]:
            "export { FakeWidget } from '@shared-ui/components/FakeWidget';\nexport const changeStatCh = () => 1;\n",
          [mobile]: goodWrapper,
        }),
        1,
        '不是从共享层转发的值绑定',
      );
      expectW(
        'extraExports 正例（从 @shared 转发）',
        checkSharedUiWrappers(extraRegistry, {
          [shared]: sharedText,
          [desktop]:
            "export { FakeWidget } from '@shared-ui/components/FakeWidget';\nexport { changeStatCh } from '@shared/changeStats';\n",
          [mobile]: goodWrapper,
        }),
        0,
      );
    }

    // 目录存在性：整个 shared-ui 被删掉时不能伪装成「没有未登记组件」而全绿。
    expectW('shared-ui 目录缺失', checkSharedUiPresence({ sharedUiDir: false, componentsDir: false }), 2);
    expectW('shared-ui 目录存在', checkSharedUiPresence({ sharedUiDir: true, componentsDir: true }), 0);
  }

  // ---- R7-C 接线（逐条反例；每条单独断言，覆盖全部接线点）
  let r7cChecked = 0;
  let r7cGoodChecked = 0;
  {
    const base = {
      'electron.vite.config.ts':
        "import { resolve } from 'node:path';\nimport { defineConfig } from 'electron-vite';\n" +
        "export default defineConfig({\n  renderer: { resolve: { alias: { '@shared-ui': resolve('src/shared-ui') } } },\n});\n",
      'mobile/vite.config.ts':
        "import { defineConfig } from 'vite';\nimport { fileURLToPath, URL } from 'node:url';\n" +
        "const SHARED_UI_DIR = fileURLToPath(new URL('../src/shared-ui', import.meta.url));\n" +
        "export default defineConfig({\n" +
        "  resolve: { alias: { '@shared-ui': SHARED_UI_DIR }, dedupe: ['react', 'react-dom', 'lucide-react'] },\n});\n",
      'vitest.config.ts':
        "import { resolve } from 'node:path';\nimport { defineConfig } from 'vitest/config';\n" +
        "export default defineConfig({\n" +
        "  resolve: { alias: { '@shared-ui': resolve('src/shared-ui') }, dedupe: ['react', 'react-dom', 'lucide-react'] },\n});\n",
      'tailwind.config.js':
        "export default { content: ['./src/renderer/src/**/*.{ts,tsx}', './src/shared-ui/**/*.{ts,tsx}'] };\n",
      'mobile/tailwind.config.ts':
        "export default { content: ['./src/**/*.{ts,tsx}', '../src/shared-ui/**/*.{ts,tsx}'] };\n",
      'tsconfig.web.json': JSON.stringify({
        compilerOptions: { paths: { '@shared-ui/*': ['./src/shared-ui/*'] } },
        include: ['src/renderer/src/**/*', 'src/shared-ui/**/*'],
      }),
      'mobile/tsconfig.json': JSON.stringify({
        compilerOptions: { paths: { '@shared-ui/*': ['../src/shared-ui/*'] } },
        include: ['src'],
      }),
      // hooks-guard 的真实写法是 join(PKG_ROOT, 'src', 'shared-ui')，必须能被结构化解析。
      // PKG_ROOT 的真实初始化 `join(import.meta.dirname, '..')` 必须能静态求值到仓库根
      // （scripts/ 的上一级）；名字本身不再放行。
      'scripts/hooks-guard.mjs':
        "const PKG_ROOT = join(import.meta.dirname, '..');\n" +
        "const ROOTS = [\n  join(PKG_ROOT, 'src', 'renderer', 'src'),\n  join(PKG_ROOT, 'mobile', 'src'),\n  join(PKG_ROOT, 'src', 'shared-ui'),\n];\n",
      'scripts/ui-guard.mjs':
        "const SCAN_ROOTS = ['src/renderer/src', 'src/shared-ui'];\n" +
        "const U2_SCAN_ROOTS = ['src/renderer/src', 'mobile/src', 'src/shared-ui'];\n" +
        "const U3_SCAN_ROOTS = ['src/renderer/src', 'mobile/src', 'src/shared-ui'];\n" +
        "const U4_SCAN_ROOTS = ['src/renderer/src', 'mobile/src', 'src/shared-ui'];\n",
      'scripts/coverage-guard.mjs':
        "const PARTITIONS = [\n" +
        "  { key: 'src/main', test: (f) => f.startsWith('src/main/') },\n" +
        "  { key: 'src/shared-ui', test: (f) => f.startsWith('src/shared-ui/') },\n" +
        "];\n",
      'scripts/mobile-guard.mjs': "export const MOBILE_INPUT_DIRS = ['mobile/src', 'src/shared', 'src/shared-ui'];\n",
      'test/fadeMasks.parity.test.ts': "const SCAN_ROOTS = ['src/renderer/src', 'mobile/src', 'src/shared', 'src/shared-ui'];\n",
      // R7 自身扫描根：真实值是 ['src','mobile/src']，src 覆盖 src/shared-ui。
      'scripts/check-reuse.mjs': "const SCAN_ROOTS = ['src', 'mobile/src'];\n",
      'package.json': JSON.stringify({
        scripts: {
          'typecheck:web':
            'tsc --noEmit -p tsconfig.web.json && node scripts/hooks-guard.mjs && node scripts/check-reuse.mjs && node scripts/ui-guard.mjs',
        },
      }),
      'scripts/run-gates.mjs':
        "const GATES = {\n" +
        "  'reuse:selftest': { label: 'x', cmd: process.execPath, args: ['scripts/check-reuse.mjs', '--selftest'] },\n" +
        "};\n" +
        "const AGGREGATES = {\n" +
        "  'ci-static': ['typecheck', 'reuse:selftest'],\n" +
        "};\n",
    };
    const expectC = (label, violations, needle) => {
      r7cChecked += 1;
      if (violations.length !== 1 || !violations[0].includes(needle)) {
        failures.push(
          `R7-C ${label} 应命中 1 条（含「${needle}」），实际 ${violations.length} 条：\n${violations.join('\n')}`,
        );
      }
    };
    const wiringGood = checkSharedUiWiring(base);
    r7cChecked += 1;
    r7cGoodChecked += 1;
    if (wiringGood.length) failures.push(`R7-C 合成正例不应报错：\n${wiringGood.join('\n')}`);
    const functionalWiringGood = checkSharedUiWiring({
      ...base,
      'electron.vite.config.ts':
        "import { resolve } from 'node:path';\nimport { defineConfig } from 'electron-vite';\n" +
        "export default defineConfig(({ command }) => ({\n  renderer: { resolve: { alias: [{ find: '@shared-ui', replacement: resolve('src/shared-ui') }] } },\n}));\n",
    });
    r7cChecked += 1;
    r7cGoodChecked += 1;
    if (functionalWiringGood.length) failures.push(`R7-C 函数式 defineConfig 正例不应报错：\n${functionalWiringGood.join('\n')}`);
    const blockWiringGood = checkSharedUiWiring({
      ...base,
      'electron.vite.config.ts':
        "import { resolve } from 'node:path';\nimport { defineConfig } from 'electron-vite';\n" +
        "export default defineConfig(({ command }) => {\n  return { renderer: { resolve: { alias: [{ find: '@shared-ui', replacement: resolve('src/shared-ui') }] } } };\n});\n",
    });
    r7cChecked += 1;
    r7cGoodChecked += 1;
    if (blockWiringGood.length) failures.push(`R7-C 块体唯一 return defineConfig 正例不应报错：\n${blockWiringGood.join('\n')}`);
    expectC(
      '块体无 return defineConfig',
      checkSharedUiWiring({
        ...base,
        'electron.vite.config.ts':
          "import { resolve } from 'node:path';\nimport { defineConfig } from 'electron-vite';\n" +
          "export default defineConfig(({ command }) => {\n  const renderer = {};\n});\n",
      }),
      'electron.vite',
    );
    expectC(
      '块体多 return defineConfig',
      checkSharedUiWiring({
        ...base,
        'electron.vite.config.ts':
          "import { resolve } from 'node:path';\nimport { defineConfig } from 'electron-vite';\n" +
          "export default defineConfig(({ command }) => {\n  if (command === 'build') return {};\n  return { renderer: { resolve: { alias: { '@shared-ui': resolve('src/shared-ui') } } } };\n});\n",
      }),
      'electron.vite',
    );

    // electron.vite：alias 缺失 / 指向近似路径 shared-ui-old
    expectC(
      'electron 缺 alias',
      checkSharedUiWiring({
        ...base,
        'electron.vite.config.ts':
          "import { defineConfig } from 'electron-vite';\nexport default defineConfig({\n  renderer: {},\n});\n",
      }),
      'electron.vite',
    );
    expectC(
      'electron alias 指向 shared-ui-old',
      checkSharedUiWiring({
        ...base,
        'electron.vite.config.ts':
          "import { resolve } from 'node:path';\nimport { defineConfig } from 'electron-vite';\n" +
          "export default defineConfig({\n  renderer: { resolve: { alias: { '@shared-ui': resolve('src/shared-ui-old') } } },\n});\n",
      }),
      '未精确指向',
    );
    expectC(
      'electron 缺 renderer 段',
      checkSharedUiWiring({
        ...base,
        'electron.vite.config.ts':
          "import { defineConfig } from 'electron-vite';\nexport default defineConfig({ main: {} });\n",
      }),
      '缺少 renderer',
    );
    // alias 组合求值：resolve('src/shared-ui', '../shared-ui-old') 实际得到 old，
    // 只看「出现过精确字面量」会放行（评审实证）。
    expectC(
      'electron alias resolve 组合穿越',
      checkSharedUiWiring({
        ...base,
        'electron.vite.config.ts':
          "import { resolve } from 'node:path';\nimport { defineConfig } from 'electron-vite';\n" +
          "export default defineConfig({ renderer: { resolve: { alias: { '@shared-ui': resolve('src/shared-ui', '../shared-ui-old') } } } });\n",
      }),
      '未精确指向',
    );
    // 规范化后绕回 shared-ui：最终路径看似正确，但路径里夹着 `..`，审计不可信。
    expectC(
      'electron alias resolve 经 .. 绕回 shared-ui',
      checkSharedUiWiring({
        ...base,
        'electron.vite.config.ts':
          "import { resolve } from 'node:path';\nimport { defineConfig } from 'electron-vite';\n" +
          "export default defineConfig({ renderer: { resolve: { alias: { '@shared-ui': resolve('src/shared-ui', '..', 'shared-ui') } } } });\n",
      }),
      '未精确指向',
    );

    // mobile vite：alias 缺失 / 近似路径；dedupe 缺失
    expectC(
      'mobile vite 缺 alias',
      checkSharedUiWiring({
        ...base,
        'mobile/vite.config.ts':
          "import { defineConfig } from 'vite';\nexport default defineConfig({ resolve: { dedupe: ['react', 'react-dom', 'lucide-react'] } });\n",
      }),
      'mobile vite',
    );
    expectC(
      'mobile vite alias 指向 shared-ui-old',
      checkSharedUiWiring({
        ...base,
        'mobile/vite.config.ts':
          "import { defineConfig } from 'vite';\nexport default defineConfig({ resolve: { alias: { '@shared-ui': '/repo/src/shared-ui-old' }, dedupe: ['react', 'react-dom', 'lucide-react'] } });\n",
      }),
      '未精确指向',
    );
    expectC(
      'mobile vite alias URL 指向 shared-ui-old',
      checkSharedUiWiring({
        ...base,
        'mobile/vite.config.ts':
          "import { defineConfig } from 'vite';\nimport { fileURLToPath, URL } from 'node:url';\n" +
          "const SHARED_UI_DIR = fileURLToPath(new URL('../src/shared-ui-old', import.meta.url));\n" +
          "export default defineConfig({ resolve: { alias: { '@shared-ui': SHARED_UI_DIR }, dedupe: ['react', 'react-dom', 'lucide-react'] } });\n",
      }),
      '未精确指向',
    );
    expectC(
      'mobile vite 缺 dedupe',
      checkSharedUiWiring({
        ...base,
        'mobile/vite.config.ts':
          "import { resolve } from 'node:path';\nimport { defineConfig } from 'vite';\nexport default defineConfig({ resolve: { alias: { '@shared-ui': resolve('src/shared-ui') } } });\n",
      }),
      'dedupe',
    );

    // vitest：alias 缺失 / 近似路径；dedupe 缺失
    expectC(
      'vitest 缺 alias',
      checkSharedUiWiring({
        ...base,
        'vitest.config.ts':
          "import { defineConfig } from 'vitest/config';\nexport default defineConfig({ resolve: { dedupe: ['react', 'react-dom', 'lucide-react'] } });\n",
      }),
      'vitest',
    );
    expectC(
      'vitest alias 指向 shared-ui-old',
      checkSharedUiWiring({
        ...base,
        'vitest.config.ts':
          "import { defineConfig } from 'vitest/config';\nexport default defineConfig({ resolve: { alias: { '@shared-ui': '/repo/src/shared-ui-old' }, dedupe: ['react', 'react-dom', 'lucide-react'] } });\n",
      }),
      '未精确指向',
    );
    expectC(
      'vitest 缺 dedupe',
      checkSharedUiWiring({
        ...base,
        'vitest.config.ts':
          "import { resolve } from 'node:path';\nimport { defineConfig } from 'vitest/config';\nexport default defineConfig({ resolve: { alias: { '@shared-ui': resolve('src/shared-ui') } } });\n",
      }),
      'dedupe',
    );

    // tailwind：桌面缺 content / 桌面近似路径 / 手机近似路径
    expectC(
      '桌面 tailwind 缺 content',
      checkSharedUiWiring({
        ...base,
        'tailwind.config.js': "export default { content: ['./src/renderer/src/**/*.{ts,tsx}'] };\n",
      }),
      'content',
    );
    expectC(
      '桌面 tailwind content 指向 shared-ui-old',
      checkSharedUiWiring({
        ...base,
        'tailwind.config.js':
          "export default { content: ['./src/renderer/src/**/*.{ts,tsx}', './src/shared-ui-old/**/*.{ts,tsx}'] };\n",
      }),
      'content',
    );
    expectC(
      '手机 tailwind content 指向 shared-ui-old',
      checkSharedUiWiring({
        ...base,
        'mobile/tailwind.config.ts':
          "export default { content: ['./src/**/*.{ts,tsx}', '../src/shared-ui-old/**/*.{ts,tsx}'] };\n",
      }),
      'content',
    );
    // 近似路径的另一种写法：前缀看似正确，实际经 `..` 跳到别处。
    expectC(
      '桌面 tailwind content 经 .. 跳到 shared-ui-old',
      checkSharedUiWiring({
        ...base,
        'tailwind.config.js':
          "export default { content: ['./src/renderer/src/**/*.{ts,tsx}', './src/shared-ui/../shared-ui-old/**/*.{ts,tsx}'] };\n",
      }),
      'content',
    );
    expectC(
      '手机 tailwind content 经 .. 跳到 shared-ui-old',
      checkSharedUiWiring({
        ...base,
        'mobile/tailwind.config.ts':
          "export default { content: ['./src/**/*.{ts,tsx}', '../src/shared-ui/../shared-ui-old/**/*.{ts,tsx}'] };\n",
      }),
      'content',
    );
    // 规范化后绕回 shared-ui：最终路径正确，但 `..` 必须当场拒绝（否则
    // 「删掉路径里的 .. 判据」这个变异在自检里看不出来）。
    expectC(
      '桌面 tailwind content 经 .. 绕回 shared-ui',
      checkSharedUiWiring({
        ...base,
        'tailwind.config.js':
          "export default { content: ['./src/renderer/src/**/*.{ts,tsx}', './src/shared-ui/../shared-ui/**/*.{ts,tsx}'] };\n",
      }),
      'content',
    );
    // 路径正确、也含 `**`，但扩展名不覆盖 `.tsx`：组件类名不会被 Tailwind 收集。
    expectC(
      '桌面 tailwind content 只扫 md',
      checkSharedUiWiring({
        ...base,
        'tailwind.config.js':
          "export default { content: ['./src/renderer/src/**/*.{ts,tsx}', './src/shared-ui/**/*.md'] };\n",
      }),
      'content',
    );

    // tsconfig：paths 缺失 / 近似路径 / include 缺失 / 非法 JSON
    expectC(
      'tsconfig.web 缺 paths',
      checkSharedUiWiring({
        ...base,
        'tsconfig.web.json': JSON.stringify({
          compilerOptions: { paths: {} },
          include: ['src/renderer/src/**/*', 'src/shared-ui/**/*'],
        }),
      }),
      'tsconfig.web.json',
    );
    expectC(
      'tsconfig.web paths 指向 shared-ui-old',
      checkSharedUiWiring({
        ...base,
        'tsconfig.web.json': JSON.stringify({
          compilerOptions: { paths: { '@shared-ui/*': ['./src/shared-ui-old/*'] } },
          include: ['src/renderer/src/**/*', 'src/shared-ui/**/*'],
        }),
      }),
      'tsconfig.web.json',
    );
    expectC(
      'tsconfig.web include 缺失',
      checkSharedUiWiring({
        ...base,
        'tsconfig.web.json': JSON.stringify({
          compilerOptions: { paths: { '@shared-ui/*': ['./src/shared-ui/*'] } },
          include: ['src/renderer/src/**/*'],
        }),
      }),
      'include',
    );
    expectC(
      'tsconfig.web include 指向 shared-ui-old',
      checkSharedUiWiring({
        ...base,
        'tsconfig.web.json': JSON.stringify({
          compilerOptions: { paths: { '@shared-ui/*': ['./src/shared-ui/*'] } },
          include: ['src/renderer/src/**/*', 'src/shared-ui-old/**/*'],
        }),
      }),
      'include',
    );
    expectC(
      'tsconfig.web include 经 .. 跳到 shared-ui-old',
      checkSharedUiWiring({
        ...base,
        'tsconfig.web.json': JSON.stringify({
          compilerOptions: { paths: { '@shared-ui/*': ['./src/shared-ui/*'] } },
          include: ['src/renderer/src/**/*', 'src/shared-ui/../shared-ui-old/**/*'],
        }),
      }),
      'include',
    );
    // 只覆盖子路径：`.tsx` 组件不在 tsc program 内（构建期可能靠 import 侥幸通过，
    // 但未被 import 的共享文件完全漏检）。
    expectC(
      'tsconfig.web include 只覆盖子路径',
      checkSharedUiWiring({
        ...base,
        'tsconfig.web.json': JSON.stringify({
          compilerOptions: { paths: { '@shared-ui/*': ['./src/shared-ui/*'] } },
          include: ['src/renderer/src/**/*', 'src/shared-ui/foo'],
        }),
      }),
      'include',
    );
    // TS 按数组顺序取第一条映射：第一条指向 old 时，后面再写正确的也没用。
    expectC(
      'tsconfig.web paths 首条指向 shared-ui-old',
      checkSharedUiWiring({
        ...base,
        'tsconfig.web.json': JSON.stringify({
          compilerOptions: { paths: { '@shared-ui/*': ['./src/shared-ui-old/*', './src/shared-ui/*'] } },
          include: ['src/renderer/src/**/*', 'src/shared-ui/**/*'],
        }),
      }),
      'tsconfig.web.json',
    );
    expectC(
      'mobile tsconfig paths 首条指向 shared-ui-old',
      checkSharedUiWiring({
        ...base,
        'mobile/tsconfig.json': JSON.stringify({
          compilerOptions: { paths: { '@shared-ui/*': ['../src/shared-ui-old/*', '../src/shared-ui/*'] } },
          include: ['src'],
        }),
      }),
      'mobile/tsconfig.json',
    );
    expectC(
      'tsconfig.web 非法 JSON',
      checkSharedUiWiring({ ...base, 'tsconfig.web.json': '{' }),
      '不是合法 JSON',
    );
    expectC(
      'mobile tsconfig paths 指向 shared-ui-old',
      checkSharedUiWiring({
        ...base,
        'mobile/tsconfig.json': JSON.stringify({
          compilerOptions: { paths: { '@shared-ui/*': ['../src/shared-ui-old/*'] } },
          include: ['src'],
        }),
      }),
      'mobile/tsconfig.json',
    );
    expectC(
      'mobile tsconfig 缺 paths',
      checkSharedUiWiring({
        ...base,
        'mobile/tsconfig.json': JSON.stringify({ compilerOptions: { paths: {} }, include: ['src'] }),
      }),
      'mobile/tsconfig.json',
    );

    // 各守卫扫描根：删掉接线、只留注释也必须报红（AST 结构判定）。
    expectC(
      'hooks-guard ROOTS 缺 shared-ui',
      checkSharedUiWiring({
        ...base,
        'scripts/hooks-guard.mjs':
          "// 注释里的 src/shared-ui 不算接线\nconst ROOTS = [join(PKG_ROOT, 'src', 'renderer', 'src'), join(PKG_ROOT, 'mobile', 'src')];\n",
      }),
      'hooks-guard',
    );
    expectC(
      'ui-guard 少接 U3 扫描根',
      checkSharedUiWiring({
        ...base,
        'scripts/ui-guard.mjs':
          "const SCAN_ROOTS = ['src/renderer/src', 'src/shared-ui'];\n" +
          "const U2_SCAN_ROOTS = ['src/renderer/src', 'mobile/src', 'src/shared-ui'];\n" +
          "const U3_SCAN_ROOTS = ['src/renderer/src', 'mobile/src'];\n" +
          "const U4_SCAN_ROOTS = ['src/renderer/src', 'mobile/src', 'src/shared-ui'];\n",
      }),
      'U3_SCAN_ROOTS',
    );
    expectC(
      'coverage-guard 缺 shared-ui 分区',
      checkSharedUiWiring({
        ...base,
        'scripts/coverage-guard.mjs':
          "// 注释里提到 src/shared-ui 不应被当成接线（src/shared-ui/ 也不行）\n" +
          "const PARTITIONS = [\n" +
          "  { key: 'src/main', test: (f) => f.startsWith('src/main/') },\n" +
          "];\n",
      }),
      'coverage-guard',
    );
    // 分区条目在、key 也对，但 test 里的 `src/shared-ui/` 只出现在注释中：
    // 子串判据会放行，结构化判据必须报红。
    expectC(
      'coverage-guard 分区 test 仅注释含前缀',
      checkSharedUiWiring({
        ...base,
        'scripts/coverage-guard.mjs':
          "const PARTITIONS = [\n" +
          "  { key: 'src/shared-ui', test: (f) => { /* src/shared-ui/ */ return false; } },\n" +
          "];\n",
      }),
      'startsWith',
    );
    expectC(
      'mobile-guard 输入目录缺 shared-ui',
      checkSharedUiWiring({
        ...base,
        'scripts/mobile-guard.mjs':
          "// src/shared-ui 注释不算接线\nexport const MOBILE_INPUT_DIRS = ['mobile/src', 'src/shared'];\n",
      }),
      'mobile-guard',
    );
    expectC(
      'fadeMasks 扫描根缺 shared-ui',
      checkSharedUiWiring({
        ...base,
        'test/fadeMasks.parity.test.ts':
          "// src/shared-ui 注释不算接线\nconst SCAN_ROOTS = ['src/renderer/src', 'mobile/src', 'src/shared'];\n",
      }),
      'fadeMasks',
    );
    // R7 自身的扫描根被收窄时，R7-P 会静默不再扫描 shared-ui，其余检查仍绿。
    expectC(
      'check-reuse 自身 SCAN_ROOTS 收窄',
      checkSharedUiWiring({
        ...base,
        'scripts/check-reuse.mjs': "const SCAN_ROOTS = ['src/renderer/src', 'mobile/src'];\n",
      }),
      'SCAN_ROOTS',
    );

    // 结构诱饵（评审阻断）：重复键取最后一条、函数内诱饵数组、不可达 test、bogus join 首参。
    expectC(
      'electron alias 重复键（最后一条指向 shared-ui-old）',
      checkSharedUiWiring({
        ...base,
        'electron.vite.config.ts':
          "import { defineConfig } from 'electron-vite';\n" +
          "export default defineConfig({ renderer: { resolve: { alias: { '@shared-ui': resolve('src/shared-ui'), '@shared-ui': resolve('src/shared-ui-old') } } } });\n",
      }),
      '重复键',
    );
    expectC(
      'electron renderer 重复键（最后一条为空）',
      checkSharedUiWiring({
        ...base,
        'electron.vite.config.ts':
          "import { defineConfig } from 'electron-vite';\n" +
          "export default defineConfig({ renderer: { resolve: { alias: { '@shared-ui': resolve('src/shared-ui') } } }, renderer: {} });\n",
      }),
      '重复键',
    );
    expectC(
      'hooks-guard 函数内诱饵 ROOTS',
      checkSharedUiWiring({
        ...base,
        'scripts/hooks-guard.mjs':
          "const PKG_ROOT = join(import.meta.dirname, '..');\n" +
          "function unused() { const ROOTS = [join(PKG_ROOT, 'src', 'shared-ui')]; }\nconst ROOTS = ['src/renderer/src'];\n",
      }),
      'hooks-guard',
    );
    expectC(
      'hooks-guard join 首参不是仓库根',
      checkSharedUiWiring({
        ...base,
        'scripts/hooks-guard.mjs': "const ROOTS = [join('/nonexistent', 'src', 'shared-ui')];\n",
      }),
      'hooks-guard',
    );
    expectC(
      'hooks-guard join 首参为变量',
      checkSharedUiWiring({
        ...base,
        'scripts/hooks-guard.mjs': "const ROOTS = [join(SOME_VAR, 'src', 'shared-ui')];\n",
      }),
      'hooks-guard',
    );
    // PKG_ROOT / ROOT 不再按名字放行：必须回溯**唯一顶层**初始化表达式并静态求值到
    // 仓库根。以下三种绕过在早前判据下全部判绿（评审阻断）。
    expectC(
      'hooks-guard ROOT 初始化为 /nonexistent',
      checkSharedUiWiring({
        ...base,
        'scripts/hooks-guard.mjs':
          "const ROOT = '/nonexistent';\nconst ROOTS = [join(ROOT, 'src', 'shared-ui')];\n",
      }),
      'hooks-guard',
    );
    expectC(
      'hooks-guard PKG_ROOT 指向仓库外',
      checkSharedUiWiring({
        ...base,
        'scripts/hooks-guard.mjs':
          "const PKG_ROOT = '/somewhere-else';\nconst ROOTS = [join(PKG_ROOT, 'src', 'shared-ui')];\n",
      }),
      'hooks-guard',
    );
    expectC(
      'electron alias join(ROOT) 且 ROOT 求值越出仓库根',
      checkSharedUiWiring({
        ...base,
        'electron.vite.config.ts':
          "import { join } from 'node:path';\nimport { defineConfig } from 'electron-vite';\n" +
          "const ROOT = join(import.meta.dirname, '..', '..');\n" +
          "export default defineConfig({ renderer: { resolve: { alias: { '@shared-ui': join(ROOT, 'src', 'shared-ui') } } } });\n",
      }),
      '未精确指向',
    );
    // 等价真实写法必须放行（`path.resolve(fileURLToPath(new URL('..', import.meta.url)))`
    // 见 scripts/coverage-guard.mjs；`join(__dirname, '..')` 见 test/*.test.ts）。
    for (const [label, rootDecl] of [
      ['path.resolve + fileURLToPath + URL', "const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));\n"],
      ['join(__dirname, ..)', "const ROOT = join(__dirname, '..');\n"],
    ]) {
      r7cGoodChecked += 1;
      const rootFormGood = checkSharedUiWiring({
        ...base,
        'scripts/hooks-guard.mjs':
          rootDecl + "const ROOTS = [join(ROOT, 'src', 'renderer', 'src'), join(ROOT, 'src', 'shared-ui')];\n",
      });
      if (rootFormGood.length) {
        failures.push(`R7-C 仓库根等价写法正例不应报错（${label}）：\n${rootFormGood.join('\n')}`);
      }
    }
    // 常量诱饵：函数内同名声明不得满足结构判据；同名多声明 fail-closed。
    expectC(
      'electron alias 常量诱饵（函数内同名声明）',
      checkSharedUiWiring({
        ...base,
        'electron.vite.config.ts':
          "import { defineConfig } from 'electron-vite';\n" +
          "function unused() { const SHARED_UI_DIR = 'src/shared-ui'; }\n" +
          "const SHARED_UI_DIR = 'src/shared-ui-old';\n" +
          "export default defineConfig({ renderer: { resolve: { alias: { '@shared-ui': SHARED_UI_DIR } } } });\n",
      }),
      '未精确指向',
    );
    expectC(
      'electron alias 常量同名多声明（fail-closed）',
      checkSharedUiWiring({
        ...base,
        'electron.vite.config.ts':
          "import { defineConfig } from 'electron-vite';\n" +
          "const SHARED_UI_DIR = 'src/shared-ui';\n" +
          "const SHARED_UI_DIR = 'src/shared-ui-old';\n" +
          "export default defineConfig({ renderer: { resolve: { alias: { '@shared-ui': SHARED_UI_DIR } } } });\n",
      }),
      '未精确指向',
    );
    expectC(
      'coverage-guard test 条件分支不可达',
      checkSharedUiWiring({
        ...base,
        'scripts/coverage-guard.mjs':
          "const PARTITIONS = [\n  { key: 'src/shared-ui', test: (f) => { if (false) return f.startsWith('src/shared-ui/'); return false; } },\n];\n",
      }),
      'startsWith',
    );
    expectC(
      'coverage-guard 重复 shared-ui 分区',
      checkSharedUiWiring({
        ...base,
        'scripts/coverage-guard.mjs':
          "const PARTITIONS = [\n" +
          "  { key: 'src/shared-ui', test: (f) => f.startsWith('src/shared-ui/') },\n" +
          "  { key: 'src/shared-ui', test: (f) => f.startsWith('src/shared-ui/') },\n];\n",
      }),
      '重复',
    );

    // 门禁自身接线：typecheck:web / run-gates。
    expectC(
      'package.json typecheck:web 摘掉 check-reuse',
      checkSharedUiWiring({
        ...base,
        'package.json': JSON.stringify({ scripts: { 'typecheck:web': 'tsc --noEmit && node scripts/ui-guard.mjs' } }),
      }),
      'package.json',
    );
    expectC(
      'package.json 仅在注释里提到 check-reuse',
      checkSharedUiWiring({
        ...base,
        'package.json': JSON.stringify({
          scripts: { 'typecheck:web': 'tsc --noEmit && node scripts/ui-guard.mjs # scripts/check-reuse.mjs' },
        }),
      }),
      'package.json',
    );
    expectC(
      'package.json 缺 typecheck:web',
      checkSharedUiWiring({ ...base, 'package.json': JSON.stringify({ scripts: {} }) }),
      'package.json',
    );
    expectC(
      'package.json 非法 JSON',
      checkSharedUiWiring({ ...base, 'package.json': '{' }),
      'package.json',
    );
    // 接线存在但运行模式不对：自检 / 只报不拦都不算「真实门禁」。
    for (const [label, flag] of [
      ['--selftest', '--selftest'],
      ['--dupes', '--dupes'],
      ['--parity', '--parity'],
    ]) {
      expectC(
        `package.json typecheck:web 以 ${label} 运行 check-reuse`,
        checkSharedUiWiring({
          ...base,
          'package.json': JSON.stringify({
            scripts: { 'typecheck:web': `tsc --noEmit && node scripts/check-reuse.mjs ${flag}` },
          }),
        }),
        '模式运行',
      );
    }
    // 退出码被吞：`|| true` / `; true` / `| tee` 都会让门禁失败不再阻断编译。
    for (const [label, tail] of [
      ['|| true', ' || true'],
      ['; true', '; true'],
      ['| tee', ' | tee /tmp/x.log'],
    ]) {
      expectC(
        `package.json typecheck:web 的 check-reuse 后接 ${label}`,
        checkSharedUiWiring({
          ...base,
          'package.json': JSON.stringify({
            scripts: { 'typecheck:web': `tsc --noEmit && node scripts/check-reuse.mjs${tail}` },
          }),
        }),
        '退出码不传播',
      );
    }
    // 运算符挪位：`A && B || true` 的 `||` 挂在 B 之后的段上，只检查 B 的后继运算符
    // 会漏（评审实证 `false && B || true` 实际 exit 0）。按整条命令判定必须变红。
    for (const [label, cmd] of [
      [
        'A && B || true',
        'tsc --noEmit && node scripts/check-reuse.mjs && node scripts/ui-guard.mjs || true',
      ],
      ['A && B ; true', 'tsc --noEmit && node scripts/check-reuse.mjs ; true'],
      [
        'A && B && C || echo x',
        'tsc --noEmit && node scripts/check-reuse.mjs && node scripts/ui-guard.mjs || echo x',
      ],
      // 换行在 sh 语义里是顺序执行（等价 `;`），退出码取最后一条：
      // `node scripts/check-reuse.mjs\ntrue` 实际 exit 0（评审实证早前判绿）。
      ['B\\ntrue（换行顺序执行）', 'node scripts/check-reuse.mjs\ntrue'],
      ['A && B\\ntrue（换行顺序执行）', 'tsc --noEmit && node scripts/check-reuse.mjs\ntrue'],
    ]) {
      expectC(
        `package.json typecheck:web 吞掉退出码（${label}）`,
        checkSharedUiWiring({
          ...base,
          'package.json': JSON.stringify({ scripts: { 'typecheck:web': cmd } }),
        }),
        '退出码不传播',
      );
    }
    // 多行脚本里 check-reuse 是**最后一条**命令 → 退出码可传播，不得误报。
    r7cGoodChecked += 1;
    const multilineGood = checkSharedUiWiring({
      ...base,
      'package.json': JSON.stringify({
        scripts: { 'typecheck:web': 'tsc --noEmit\nnode scripts/check-reuse.mjs' },
      }),
    });
    if (multilineGood.length) {
      failures.push(`R7-C 多行脚本正例不应报错（check-reuse 为最后一条命令）：\n${multilineGood.join('\n')}`);
    }
    expectC(
      'run-gates 缺 reuse:selftest 条目',
      checkSharedUiWiring({
        ...base,
        'scripts/run-gates.mjs':
          "const GATES = {};\nconst AGGREGATES = { 'ci-static': ['typecheck', 'reuse:selftest'] };\n",
      }),
      'reuse:selftest',
    );
    expectC(
      'run-gates ci-static 摘掉 reuse:selftest',
      checkSharedUiWiring({
        ...base,
        'scripts/run-gates.mjs':
          "const GATES = {\n  'reuse:selftest': { cmd: process.execPath, args: ['scripts/check-reuse.mjs', '--selftest'] },\n};\n" +
          "const AGGREGATES = { 'ci-static': ['typecheck'] };\n",
      }),
      'ci-static',
    );
    expectC(
      'run-gates reuse:selftest 缺 --selftest',
      checkSharedUiWiring({
        ...base,
        'scripts/run-gates.mjs':
          "const GATES = {\n  'reuse:selftest': { args: ['scripts/check-reuse.mjs'] },\n};\n" +
          "const AGGREGATES = { 'ci-static': ['typecheck', 'reuse:selftest'] };\n",
      }),
      'reuse:selftest',
    );
    // cmd 被换成 /bin/true：条目与 args 都在，早前只看 args 会静默放行。
    expectC(
      'run-gates reuse:selftest cmd 不是 node',
      checkSharedUiWiring({
        ...base,
        'scripts/run-gates.mjs':
          "const GATES = {\n  'reuse:selftest': { cmd: '/bin/true', args: ['scripts/check-reuse.mjs', '--selftest'] },\n};\n" +
          "const AGGREGATES = { 'ci-static': ['typecheck', 'reuse:selftest'] };\n",
      }),
      'cmd',
    );
    // args 混入只报不拦的模式：自检退化成空转。
    expectC(
      'run-gates reuse:selftest args 混入 --parity',
      checkSharedUiWiring({
        ...base,
        'scripts/run-gates.mjs':
          "const GATES = {\n  'reuse:selftest': { cmd: process.execPath, args: ['scripts/check-reuse.mjs', '--selftest', '--parity'] },\n};\n" +
          "const AGGREGATES = { 'ci-static': ['typecheck', 'reuse:selftest'] };\n",
      }),
      'args',
    );

    // 接线文件读不到 / 配置解析失败：fail-closed，不允许静默通过。
    expectC(
      '接线文件缺失（mobile-guard）',
      checkSharedUiWiring({ ...base, 'scripts/mobile-guard.mjs': null }),
      '无法读取',
    );
    expectC(
      'electron.vite 无法解析 defineConfig',
      checkSharedUiWiring({ ...base, 'electron.vite.config.ts': 'export default 1;\n' }),
      '无法解析出 defineConfig',
    );
  }

  // ---- R7 真实仓库接线 / 基础设施 / 主入口聚合
  // 评审阻断：合成自检只喂样本，真实仓库里把 check-reuse 从 package.json 的
  // typecheck:web 摘掉、或把 reuse:selftest 从 run-gates ci-static 摘掉，自检仍绿。
  // 这里直接对真实文件跑一遍接线校验，并对主入口做结构断言。
  let r7realChecked = 0;
  {
    const realWiring = checkSharedUiWiring(loadWiringFiles());
    r7realChecked += 1;
    if (realWiring.length) failures.push(`R7-C 真实仓库接线校验不应报错：\n${realWiring.join('\n')}`);

    const dirExists = (rel) => {
      try {
        return statSync(join(PKG_ROOT, rel)).isDirectory();
      } catch {
        return false;
      }
    };
    const realPresence = checkSharedUiPresence({
      sharedUiDir: dirExists(SHARED_UI_DIR),
      componentsDir: dirExists(`${SHARED_UI_DIR}/components`),
    });
    r7realChecked += 1;
    if (realPresence.length) failures.push(`R7 真实仓库基础设施缺失：\n${realPresence.join('\n')}`);

    const realRegistry = loadSharedUiRegistry();
    r7realChecked += 1;
    if (realRegistry.error) {
      failures.push(`R7-W 真实仓库注册表不可用：${realRegistry.error}`);
    } else {
      const realWrappers = checkSharedUiWrappers(realRegistry.registry, loadSharedUiFiles(realRegistry.registry));
      r7realChecked += 1;
      if (realWrappers.length) failures.push(`R7-W 真实仓库包装器校验不应报错：\n${realWrappers.join('\n')}`);
    }

    // 主入口必须真的调用每一个子门禁：删掉任何一条聚合调用都要当场变红。
    r7realChecked += 1;
    try {
      const selfText = readFileSync(join(PKG_ROOT, 'scripts/check-reuse.mjs'), 'utf8');
      const mainProblems = mainAggregationProblems(selfText);
      if (mainProblems.length) failures.push(`R7-C 主入口聚合不完整：\n${mainProblems.join('\n')}`);
    } catch (err) {
      failures.push(`R7-C 无法读取门禁自身源码做聚合校验：${err?.message ?? err}`);
    }

    // 聚合判据本身的可失败性自检：`void checkSharedUiWiring(...)` / 裸调用（丢弃
    // 返回值）必须变红；正确 `violations.push(...)` 的正例必须全绿。
    const mainSample = (tail) =>
      'const isMain = true;\nif (isMain) {\n' +
      '  const sources = loadSources();\n' +
      '  const violations = checkSources(sources);\n' +
      '  violations.push(...checkSharedUiPresence({}));\n' +
      '  const { registry, error } = loadSharedUiRegistry();\n' +
      '  if (error) violations.push(error);\n' +
      '  else violations.push(...checkSharedUiWrappers(registry, loadSharedUiFiles(registry)));\n' +
      `${tail}\n}\n`;
    r7realChecked += 1;
    const goodAggregation = mainAggregationProblems(
      mainSample('  violations.push(...checkSharedUiWiring(loadWiringFiles()));'),
    );
    if (goodAggregation.length) {
      failures.push(`R7-C 主入口聚合正例不应报错：\n${goodAggregation.join('\n')}`);
    }
    r7realChecked += 1;
    const voidAggregation = mainAggregationProblems(mainSample('  void checkSharedUiWiring(loadWiringFiles());'));
    if (!voidAggregation.some((p) => p.includes('checkSharedUiWiring'))) {
      failures.push('R7-C 主入口聚合：void 调用（丢弃返回值）应被判为未并入 violations');
    }
    r7realChecked += 1;
    const bareAggregation = mainAggregationProblems(mainSample('  checkSharedUiWiring(loadWiringFiles());'));
    if (!bareAggregation.some((p) => p.includes('checkSharedUiWiring'))) {
      failures.push('R7-C 主入口聚合：裸调用（丢弃返回值）应被判为未并入 violations');
    }
  }

  // 自检用例数量下限：只打印计数而不校验，删掉整条反例仍然全绿（评审 minor）。
  // 允许新增用例（>= 基线），不允许静默删减。反例与正例都必须有下限。
  // 基线必须跟随**当前实际计数**上调（R7-P 74 / 正例 17 / R7-W 68 / R7-C 72 /
  // 真实仓库 8）：留出余量等于给「删掉本轮新增锚点」开静默通道。
  for (const [label, actual, minimum] of [
    ['R7-P', r7pChecked, 74],
    ['R7-P 正例', r7pGoodChecked, 17],
    ['R7-D', r7dChecked, 6],
    ['R7-D 正例', r7dGoodChecked, 3],
    ['R7-W', r7wChecked, 68],
    ['R7-C', r7cChecked, 72],
    ['R7-C 正例', r7cGoodChecked, 4],
    ['R7 真实仓库', r7realChecked, 8],
    ['R8', r8Checked, 12],
    ['R8 正例', r8GoodChecked, 13],
  ]) {
    if (actual < minimum) {
      failures.push(`${label} 自检用例数量 ${actual} < 基线 ${minimum}（反例被删减，门禁可能已失去敏感度）`);
    }
  }

  if (failures.length) {
    console.error('check-reuse --selftest: FAIL');
    for (const f of failures) console.error(`  ${f}`);
    process.exit(1);
  }
  console.log(
    `check-reuse --selftest: OK（R1/R2 ${badViolations.length} 条违例全部命中 / R3 ${parityBadViolations.length} 条分叉命中 + 缺文件 ${parityMissing.length} 条 + 过期条目 ${parityStale.length} 条 + 前缀配对 ${parityPrefixBad.length} 条 / R4 ${r4BadViolations.length} 条裸渲染命中 + 在册豁免缺注释 ${r4ExemptUnmarked.length} 条 / R5 ${r5BadViolations.length} 条手写回底胶囊命中 / R6 5 条合成 toolCallId 违例命中 / ` +
      `R7-P ${r7pChecked} 条反例命中（相对逃逸 / @shared 穿越 / require·module.require·eval / Node 全局 __dirname·__filename·process·Buffer·global / globalThis 点·方括号 / 顶层副作用 setInterval·fetch·new Audio·static block·class 表达式·class heritage 值位置·纯方法链回调体·标准库同步回调位（JSON.parse·JSON.stringify·Object.groupBy·Array.fromAsync）与未知回调标识符·装饰器·enum·namespace·export default / electron / node 内置 / fixed / antigravity / title）+ ${r7pGoodChecked} 条正例无误报（含类型位置、interface heritage、局部同名绑定、纯方法链与合法相对导入、标准库回调白名单/本地纯函数）/ ` +
      `R7-D ${r7dChecked} 条方向倒置命中（相对路径 / @shared 穿越 / require / preload / shared）+ ${r7dGoodChecked} 条正例无误报 / ` +
      `R7-W ${r7wChecked} 项包装器判据（反例命中 + 公开别名/default 绑定身份 + default 导出语义 + 合法薄别名/star-only/类型转发正例：绑定身份 type-only·别名·本地旧实现·namespace 注释·export * 遮蔽 / 未导出 / 小件整份复制 / 预算硬上限 / 缺字段 / 三端 .. 穿越 / 目录缺失）/ ` +
      `R7-C ${r7cChecked} 项接线判据（electron/mobile/vitest alias 组合求值、两处 tailwind 与两处 tsconfig 的 .. 穿越/首条映射、hooks/mobile/fadeMasks/coverage/ui 结构判定与重复键/诱饵数组/不可达 test/bogus join 首参、PKG_ROOT·ROOT 求值到仓库根、package.json 换行顺序执行与整条命令退出码传播、run-gates cmd/args、fail-closed）+ 真实仓库 ${r7realChecked} 项（接线/目录/注册表/主入口聚合与可失败性自检）/ R8 ${r8BadViolations.length} 条边界违例命中 + ${r8GoodChecked} 条正例无误报 / R1-R6 正例 ${good.length + parityGood.length + 1 + r4Good.length + r5Good.length + r7pGoodChecked + r7dGoodChecked} 条无误报（R7 正例已计入各分项））`,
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

    // R7-W / R7-C：共享表现层包装器 parity 与接线。读不到注册表/配置即 fail-closed。
    const dirExists = (rel) => {
      try {
        return statSync(join(PKG_ROOT, rel)).isDirectory();
      } catch {
        return false;
      }
    };
    // 整个 shared-ui 目录被删掉时，loadSharedUiFiles 的「没有未登记组件」会伪装成全绿。
    violations.push(
      ...checkSharedUiPresence({
        sharedUiDir: dirExists(SHARED_UI_DIR),
        componentsDir: dirExists(`${SHARED_UI_DIR}/components`),
      }),
    );
    const { registry, error: registryError } = loadSharedUiRegistry();
    if (registryError) violations.push(registryError);
    else violations.push(...checkSharedUiWrappers(registry, loadSharedUiFiles(registry)));
    violations.push(...checkSharedUiWiring(loadWiringFiles()));

    if (violations.length) {
      console.error(`check-reuse: 发现 ${violations.length} 处复用违规：`);
      for (const v of violations) console.error(`  ${v}`);
      process.exit(1);
    }
    const parityDebt = PARITY_ALLOWLIST.filter((e) => e.debt).length;
    // 覆盖面进摘要：只写「已登记 N 条分叉」会讓人以为 R3 管着全部声明。
    const skipped = parityStats.groups.reduce((n, g) => n + g.projOnly.length + g.canonOnly.length, 0);
    console.log(
      `check-reuse: OK（${sources.length} 个文件 / R1 ${REPEAT_DENYLIST.length} 个符号 / R2 shared 纯净性 / R3 协议 parity：字段级比对 ${parityStats.compared} 条、两侧独有跳过 ${skipped} 条（--parity 看清单）/ R4 markdown 唯一渲染壳：在册豁免 ${R4_EXEMPTIONS.length} 处 / R5 回底胶囊唯一实现：${R5_UNIQUE_IMPL.size} 处在册 / R6 合成 toolCallId 唯一性 / R7 shared-ui 纯净性+方向+包装器 ${registry?.components?.length ?? 0} 个在册+接线 / 已登记 ${PARITY_ALLOWLIST.length} 条分叉，其中已知债 ${parityDebt} 条）`,
    );
  }
}
