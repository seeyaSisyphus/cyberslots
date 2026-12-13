/**
 * settingsProjection — 数据投影层（docs/远程控制实施规格.md §3.4-3.7）。
 *
 * SessionMeta → SessionSummary / SafeSessionMeta（白名单，新增内部字段默认不外泄）；
 * UnifiedMessage → RemoteMessage（剥附件/选区/工具正文/审批截图）；
 * AppSettings → PublicSettings（永不包含 apiKey/直连端点/remote 密钥）；
 * CronTask → RemoteCronTask（保留 prompt/attachments/cwd/workspaceId 供手机编辑回传）。
 */

import type {
  EngineId,
  AppSettings,
  CronTask,
  MonitorTaskView,
  RaceSettings,
  SessionMeta,
  SubagentTranscriptEntry,
  UnifiedMessage,
  WebDebugCard,
  WorkspaceInfo,
  WorkflowRunView,
} from '@shared/types';
import { sanitizeWebDebugCard } from '@shared/webDebugCard';
import { perfLoggingEnabled } from '@shared/perfBudgets';
import { sanitizeAntigravityWarmup } from '@shared/antigravityWarmup';
import { mergeComposerLayout } from '@shared/composerLayout';
import { sanitizeXAgentSettings } from '@shared/xagent';
import { sanitizeXAgentDispatch, XAGENT_DISPATCH_SPEC_VERSION, type XAgentDispatchSpec } from '@shared/xagentDispatch';
import {
  SESSION_LINK_PROTOCOL_VERSION,
  sanitizeSessionLinkDraftItems,
  sanitizeSessionLinkPromptMeta,
  sanitizeSessionLinkSettings,
  type SessionLinkDraftItem,
} from '@shared/sessionLink';
import { formatSessionLinkPlainText } from '@shared/sessionLinkChips';
import { sanitizeRaceMaxRepairRounds } from '@shared/race';
import { RACE_DEFAULT_ROLES, sanitizeRaceRoleAgentPreset } from '@shared/raceSettings';
import { isRemoteVisible, sanitizeScreencastPinTtlMin } from '@shared/remote';
import { toRemoteSubagentActivity } from '@shared/subagentLiveness';
import { normalizeSubagentStats } from '@shared/taskCardViewModel';
import { isToolCallActive } from '@shared/toolCallActivity';
import { toolPresentationOf } from '@shared/toolPresentation';
import { FILE_CHIP_IMAGE_RE } from '@shared/fileChips';
import { displayAttachmentName, isRemoteUploadPath } from '@shared/mobileAttachmentPolicy';
import { toRemoteSelectionRefs } from '@shared/selectionChips';
import type { RemoteSelectionRef } from '@shared/remote';
import type { SkillProposalsView } from '@shared/skillProposal';
import { mapWorktreeToRoot } from '../worktree/WorktreeService';
import { sanitizeCronAgentPreset } from '../cron/CronService';
import { computerUseSessionSupported } from '../computer/platform';
import { pathBaseName } from '@shared/remote';
import type {
  PublicSettings,
  RemoteBrowserActionPreview,
  RemoteComputerActionPreview,
  RemoteCronTask,
  RemoteMessage,
  RemoteMessageBody,
  RemoteMonitorView,
  RemoteRaceDefaults,
  RemoteSkillProposalsView,
  RemoteSubagentEvent,
  RemoteTaskCardView,
  RemoteTaskProgressEvent,
  RemoteTranscriptEntry,
  RemoteWorkspaceEntry,
  SafeSessionMeta,
  SessionDigest,
  SessionSummary,
} from '@shared/remote';

/**
 * 白名单投影（**新增字段默认不外泄**）：SessionMeta → SessionSummary。
 *
 * 已知的「**明确排除**」项（不是漏掉，据此不要再补）：
 *   · `contextSeed`（一次性大种子，可达 1.2M 字符）；
 *   · `nativeHandoverPending`（协议级原生交接受待注入标记 —— 纯主进程内部状态，
 *     手机端不消费；交接进度由切换分割线/公告文本承担，见 SessionManager 的
 *     延迟注入流程）。
 */
export function toSessionSummary(m: SessionMeta): SessionSummary {
  return {
    id: m.id,
    engine: m.engine,
    title: m.title,
    titleUpdatedAt: m.titleUpdatedAt,
    cwd: m.cwd,
    workspaceId: m.workspaceId,
    workspaceRoots: m.workspaceRoots ? [...m.workspaceRoots] : undefined,
    status: m.status,
    chatMode: m.chatMode,
    modelId: m.modelId,
    effort: m.effort,
    permissionMode: m.permissionMode,
    planMode: m.planMode,
    agentPreset: m.agentPreset,
    ...(m.antigravityAccountSlot !== undefined ? { antigravityAccountSlot: m.antigravityAccountSlot } : {}),
    unread: m.unread,
    pinned: m.pinned,
      locked: m.locked,
    updatedAt: m.updatedAt,
    createdAt: m.createdAt,
    archivedAt: m.archivedAt,
    completedAt: m.completedAt,
    interrupted: m.interrupted ? { at: m.interrupted.at } : undefined,
    parentId: m.parentId,
    chained: m.chained,
    cronRail: m.cronRail,
    worktreeBranch: m.worktree?.branch,
    worktreeSource: m.worktree ? mapWorktreeToRoot(m.worktree, m.cwd) : undefined,
    worktreeEntries: m.worktree ? m.worktree.entries.map((e) => ({ path: e.path, sourceRepo: e.sourceRepo })) : undefined,
  };
}

export function toSafeMeta(m: SessionMeta): SafeSessionMeta {
  return {
    id: m.id,
    engine: m.engine,
    title: m.title,
    titleUpdatedAt: m.titleUpdatedAt,
    cwd: m.cwd,
    workspaceId: m.workspaceId,
    workspaceRoots: m.workspaceRoots ? [...m.workspaceRoots] : undefined,
    chatMode: m.chatMode,
    modelId: m.modelId,
    effort: m.effort,
    permissionMode: m.permissionMode,
    planMode: m.planMode,
    agentPreset: m.agentPreset,
    ...(m.antigravityAccountSlot !== undefined ? { antigravityAccountSlot: m.antigravityAccountSlot } : {}),
    status: m.status,
    createdAt: m.createdAt,
    updatedAt: m.updatedAt,
    completedAt: m.completedAt,
      locked: m.locked,
    pinned: m.pinned,
    unread: m.unread,
    archivedAt: m.archivedAt,
    interrupted: m.interrupted ? { at: m.interrupted.at } : undefined,
    capabilities: m.capabilities,
    parentId: m.parentId,
    chained: m.chained,
    cronRail: m.cronRail,
    worktreeEntries: m.worktree ? m.worktree.entries.map((e) => ({ path: e.path, sourceRepo: e.sourceRepo })) : undefined,
  };
}

/**
 * WorkspaceInfo → 手机端投影（**唯一真源**，rpcHandler 与 toPublicSettings 共用）：
 * 成员只给**显示名**（路径末段，如 `alpha`）—— 手机端首页「N 目录」胶囊点开列的就是
 * 这份清单，而完整绝对路径属桌面磁盘结构，永不下发（与既有「路径不外发」同一隐私边界）。
 */
export function toRemoteWorkspaceEntry(w: WorkspaceInfo): RemoteWorkspaceEntry {
  return {
    id: w.id,
    name: w.name,
    folderCount: w.folders.length,
    folders: w.folders.map((f) => pathBaseName(f) || f),
  };
}

/** 历史审批卡剥 previewImage（实时审批卡仍带截图）：显式解构重建，保持 kind 字面量。 */
function toPermissionRemote(raw: Extract<UnifiedMessage, { kind: 'permission' }>): RemoteMessage {
  let browserAction: RemoteBrowserActionPreview | undefined;
  if (raw.browserAction) {
    const { previewImage: _dropB, ...restB } = raw.browserAction;
    browserAction = restB;
  }
  let computerAction: RemoteComputerActionPreview | undefined;
  if (raw.computerAction) {
    const { previewImage: _dropC, ...restC } = raw.computerAction;
    computerAction = restC;
  }
  return {
    kind: 'permission',
    id: raw.id,
    turnId: raw.turnId,
    requestId: raw.requestId,
    title: raw.title,
    body: raw.body,
    ...(raw.toolCallId !== undefined ? { toolCallId: raw.toolCallId } : {}),
    options: raw.options,
    origin: raw.origin,
    browserAction,
    computerAction,
    ...(raw.background ? { background: true } : {}),
    ...(raw.blocking !== undefined ? { blocking: raw.blocking } : {}),
    ...(raw.persistence !== undefined ? { persistence: raw.persistence } : {}),
    answeredOptionId: raw.answeredOptionId,
    ...(raw.resolvedAt !== undefined ? { resolvedAt: raw.resolvedAt } : {}),
    createdAt: raw.createdAt,
  };
}

/** 大正文随帧下发的上限（**字符**数；超此值的终态字段改按需拉取）。
 *
 *  为什么是这个量级：本机真实会话实测（5900 条 / 80.18MB）里 `tool_call` 正文
 *  75.27MB，但 `>4KB` 的条目仅 656/3084（21%）—— 即约 79% 的卡内联即可，展开
 *  零新增 RPC；而被拦截的少数巨值（32 条 >1MB）正是撑爆局域网首屏的元凶。
 *  阈值判据**只存在于主进程**：线上只传「有正文但未随帧」的布尔标记，消费端永不
 *  感知本常量，故不存在「两端口径边界」（客户端只看 `!!值 || !!标记`）。 */
export const REMOTE_BODY_INLINE_MAX = 4096;

/** 是否把该字段改按需下发：**仅终态**且估算长超阈值。
 *  非终态（pending/in_progress）一律内联 —— 流式执行中的卡靠随帧正文直播，
 *  defer 会让「正在跑」的卡展开时看不到已产出的输出。 */
function shouldDeferBody(text: string | undefined, status: string): boolean {
  if (status === 'pending' || status === 'in_progress') return false;
  return !!text && text.length > REMOTE_BODY_INLINE_MAX;
}

function shouldDeferEditPayload(len: number, status: string): boolean {
  if (status === 'pending' || status === 'in_progress' || status === 'proposed') return false;
  return len > REMOTE_BODY_INLINE_MAX;
}

function countPatchStats(patch: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const l of patch.split('\n')) {
    if (l.startsWith('+++') || l.startsWith('---')) continue;
    if (l.startsWith('+')) additions++;
    else if (l.startsWith('-')) deletions++;
  }
  return { additions, deletions };
}

function countDiffStatsBounded(oldText = '', newText = ''): { additions: number; deletions: number } | null {
  const a = oldText ? oldText.split('\n') : [];
  const b = newText ? newText.split('\n') : [];
  if (a.length > 2000 || b.length > 2000) return null;
  let prev = new Array<number>(b.length + 1).fill(0);
  let curr = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    curr[0] = 0;
    const ai = a[i - 1];
    for (let j = 1; j <= b.length; j++) {
      curr[j] = ai === b[j - 1] ? prev[j - 1]! + 1 : Math.max(prev[j]!, curr[j - 1]!);
    }
    [prev, curr] = [curr, prev];
  }
  const lcs = prev[b.length]!;
  return { additions: b.length - lcs, deletions: a.length - lcs };
}

/** 子代理事件 → 手机宽化投影：**纯形状**投影（只留 kind/title/detail，剥掉引擎侧时间戳等
 *  内部字段），**正文一律逐字全文**。
 *
 *  2026-09-23 去截断：旧口径对 title/detail 各截 200 字并拼 `…`（理由「长任务不把手机历史
 *  拉爆」），已按用户原则整体删除。这里**不是**列表摘要行 —— 事件是子代理任务卡里逐步执行
 *  的过程记录，`…` 会让手机端读到被打断的半句；真正的取舍（帧体量）由中继上限与自适应节流
 *  承担，不由改内容承担。 */
function toRemoteEvent(e: { kind: string; title: string; detail?: string }): RemoteSubagentEvent {
  return {
    kind: e.kind,
    title: e.title,
    detail: e.detail == null ? undefined : e.detail,
  };
}

/** 过程事件数组的估算长（判 defer 用）：title + detail 字符数之和。
 *  与下方 tail/transcript 的估算同为「字符数」，不是字节数 —— 只用于与阈值比大小，
 *  口径一致即可（中文字符实际占 3 字节，会让真实字节更早触发 defer，方向安全）。 */
function eventsLength(events: ReadonlyArray<{ title: string; detail?: string }> | undefined): number {
  if (!events?.length) return 0;
  let n = 0;
  for (const e of events) n += e.title.length + (e.detail?.length ?? 0);
  return n;
}

/** 过程流条目的估算长（判 defer 用）：正文/入参/输出三者字符数之和。 */
function transcriptLength(
  tx:
    | ReadonlyArray<{
        text?: string;
        input?: string;
        output?: string;
        patch?: string;
        diff?: { oldText?: string; newText?: string };
      }>
    | undefined,
): number {
  if (!tx?.length) return 0;
  let n = 0;
  for (const e of tx) {
    n +=
      (e.text?.length ?? 0) +
      (e.input?.length ?? 0) +
      (e.output?.length ?? 0) +
      (e.patch?.length ?? 0) +
      (e.diff?.oldText?.length ?? 0) +
      (e.diff?.newText?.length ?? 0);
  }
  return n;
}

/** 尾部输出行的估算长（判 defer 用）。 */
function tailLength(tail: readonly string[] | undefined): number {
  if (!tail?.length) return 0;
  let n = 0;
  for (const l of tail) n += l.length;
  return n;
}

/** 技能提案投影：**元数据恒内联，`skillMd` 终态超阈值才按需下发**。
 *
 *  为什么不整条 defer：手机端列表行只依赖 name/kind/target/description/evidence，
 *  把这些也挪到展开时会让「进会话看不到有哪些提案」——卡片的价值在列表。
 *  `skillMd` 是完整 SKILL.md（契约 225：内容永不截断），defer 只改变传输时机；
 *  消费端判据一律 `!!skillMd || !!skillMdDeferred`，永不感知阈值。 */
function toRemoteSkillProposals(
  view: SkillProposalsView | undefined,
  status: string,
): RemoteSkillProposalsView | undefined {
  if (!view?.items.length) return undefined;
  return {
    items: view.items.map((p) => {
      const defer = shouldDeferBody(p.skillMd, status);
      return {
        name: p.name,
        kind: p.kind,
        ...(p.target ? { target: p.target } : {}),
        description: p.description,
        ...(p.evidence?.length ? { evidence: p.evidence } : {}),
        ...(defer ? { skillMdDeferred: true as const } : { skillMd: p.skillMd }),
      };
    }),
  };
}

/** 单条子代理过程流条目投影（`toRemoteTaskView` 与 `TaskProgressCoalescer` 共用，防手抄分叉）。 */
export function toRemoteTranscriptEntry(e: SubagentTranscriptEntry): RemoteTranscriptEntry {
  return {
    seq: e.seq,
    kind: e.kind,
    text: e.text == null ? undefined : e.text,
    input: e.input == null ? undefined : e.input,
    output: e.output == null ? undefined : e.output,
    toolCallId: e.toolCallId,
    toolKind: e.toolKind,
    toolName: e.toolName,
    streaming: e.streaming,
    noticeLevel: e.noticeLevel,
    ok: e.ok,
    ts: e.ts,
    ...(e.locations !== undefined ? { locations: e.locations } : {}),
    ...(e.diff !== undefined ? { diff: e.diff } : {}),
    ...(e.patch !== undefined ? { patch: e.patch } : {}),
    ...(e.changeKind !== undefined ? { changeKind: e.changeKind } : {}),
    ...(e.additions !== undefined ? { additions: e.additions } : {}),
    ...(e.deletions !== undefined ? { deletions: e.deletions } : {}),
  };
}

/** 子代理增量推送的轻量 subagent 投影（`TaskProgressCoalescer` 专用，白名单防内部字段泄漏）。 */
export function toRemoteTaskProgressSubagent(
  sub: NonNullable<Extract<UnifiedMessage, { kind: 'tool_call' }>['content']>['subagent'],
): RemoteTaskProgressEvent['subagent'] | undefined {
  if (!sub) return undefined;
  const stats = normalizeSubagentStats(sub.stats);
  const modelsUsed = sub.modelsUsed?.length ? [...sub.modelsUsed] : undefined;
  const out: NonNullable<RemoteTaskProgressEvent['subagent']> = {
    ...(sub.model !== undefined ? { model: sub.model } : {}),
    ...(sub.name !== undefined ? { name: sub.name } : {}),
    ...(sub.modelSource !== undefined ? { modelSource: sub.modelSource } : {}),
    ...(modelsUsed ? { modelsUsed } : {}),
    ...(sub.configured !== undefined ? { configured: sub.configured } : {}),
    ...(sub.drift !== undefined ? { drift: sub.drift } : {}),
    ...(stats ? { stats } : {}),
    ...(sub.resultSource !== undefined ? { resultSource: sub.resultSource } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

/** UnifiedMessage(tool_call) → 手机子代理任务卡视图：仅 task 类调用携带，判定复用
 *  `@shared/toolPresentation.toolPresentationOf`（双端 dispatch 同一份真源，本地不再
 *  重复实现 —— 历史本地判据「携带 progress 即 task」过宽，kimi 给命令卡写的流式
 *  `progress.line` 会把 Bash 卡误判成任务卡）；结果摘要不在此处 —— 复用既有 detail
 *  字段（桌面 TaskCard 的 summary 与 ToolLine 的展开正文同源 c.text）。 */
function toRemoteTaskView(raw: Extract<UnifiedMessage, { kind: 'tool_call' }>): RemoteTaskCardView | undefined {
  const c = raw.content;
  if (toolPresentationOf(raw) !== 'task') return undefined;
  // 三个大数组（events / tail / transcript）**终态且超阈值**时改按需下发（2026-09-26）：
  // 实测子代理密集会话（2986 条 / 28.83MB）的 `progress.transcript` 单项 18.49MB ——
  // 是独立于工具 detail 的第二大贡献项，只修 detail 会让这类会话依旧慢。
  // 条数与内容都不截断（2026-09-23 原则不变），只把传输时机挪到用户展开时。
  const deferred = !isToolCallActive(raw);
  const eventsDeferred = deferred && eventsLength(c?.progress?.events) > REMOTE_BODY_INLINE_MAX;
  const tailDeferred = deferred && tailLength(c?.progress?.tail) > REMOTE_BODY_INLINE_MAX;
  const transcriptDeferred =
    Boolean(c?.progress?.transcriptRef && !c.progress.transcript?.length) ||
    (deferred && transcriptLength(c?.progress?.transcript) > REMOTE_BODY_INLINE_MAX);
  // 事件全量下发（2026-09-23 去截断）：旧口径 `slice(-50)` 是按**条数**砍内容，
  // 且手机端**没有向前翻页能力**（只有 `session.getMessagesTail` 尾部窗口）——
  // 被砍掉的 50 条之前的事件在手机上永远拿不回来。条数不再是投影的刀口。
  const events = !eventsDeferred && c?.progress?.events?.length ? c.progress.events.map(toRemoteEvent) : undefined;
  // tail（「最近几行输出」）**原样透传**。2026-09-23 去截断：旧 `capTail(entries)` 会按
  // 4KB 预算从最新行往回装、并把单行截到 512 字符加 `…` —— 那是内容刀口，已整体删除；
  // 函数因此只剩 identity，按「不留空壳子」的纪律直接删掉，此处改为直取。
  // 行源本身在引擎侧就是 2000 字符的取行尾缓冲（`subagentStream.SUBAGENT_BUF_TAIL`），
  // 那是「取哪一行」的结构约束，不是切内容。
  const tail = !tailDeferred && c?.progress?.tail?.length ? c.progress.tail : undefined;
  // 过程流全量下发（2026-09-23 去截断）：旧口径 `slice(-TRANSCRIPT_REMOTE_MAX)`（120 条）
  // 同样按条数砍 —— 与上面 events 同理，手机端拿不回被砍掉的段。上限由**上游**的
  // 环形窗口（`subagentStream.SUBAGENT_TRANSCRIPT_MAX`）单点承担，投影层不再二次收窄。
  const rawTx = transcriptDeferred ? undefined : c?.progress?.transcript;
  const transcript = rawTx?.length ? rawTx.map(toRemoteTranscriptEntry) : undefined;
  // 存活信号（`@shared/subagentLiveness`）：只在卡**在途**时下发 —— 终态卡的存活判据没有
  // 意义；`at` 在此折算成 `idleMs`（主进程时钟），手机端不裸减桌面时钟（契约 44）。
  const activity = !deferred && c?.progress?.activity ? toRemoteSubagentActivity(c.progress.activity, Date.now()) : undefined;
  const sub = c?.subagent;
  return {
    // 任务书**全文下行**（2026-09-23 用户要求数据层去截断）：手机投影原有的 64KB
    // 二次刀口已删除 —— 它与捕获层（`captureTaskPrompt`，恒 false）本来就不同源，
    // 会造成「桌面读旗标说没截、手机被打出已截断」的两端口径分裂（实测 5228 字的
    // 派发任务书正是这样被截成 4096 并打出「已截断」）。
    taskPrompt: c?.taskPrompt ? c.taskPrompt : undefined,
    // 旗标**按源透传**（不再按长度自行合成）：捕获层恒 false，true 只可能来自
    // 引擎侧 preview 兜底（codex `thread/started` 的必然不完整摘要）。
    taskPromptTruncated: c?.taskPrompt ? !!c.taskPromptTruncated : undefined,
    // 中性占位同帧透传（引擎确实没下发任务书时手机端也要如实说明，而不是留白）。
    taskPromptMissing: c?.taskPrompt ? undefined : c?.taskPromptMissing || undefined,
    // 本视图内三态标记一律 **truthy 透传**：显式 false 折成 undefined（消费端一律
    // truthy / `=== true` 判定，两者等价）—— 没有必要区分「显式清除」与「从未设置」
    // 的消费点；与下方消息级 `background`（原样保 false）口径不同但等价。
    autoApproved: c?.autoApproved || undefined,
    receipt: c?.receipt || undefined,
    // 后台子代理同帧透传（手机端任务卡第二行据此渲染「后台」微胶囊）。
    background: c?.background || undefined,
    // 跟踪能力同帧透传（detached = 无终态通道；手机端渲染中性「已派发 · 不再跟踪」）。
    bgTracking: c?.bgTracking,
    // 兜底收尾标同帧透传（手机端据此渲染「可能仍在引擎侧继续」的中性说明）。
    bgFallbackSettled: c?.bgFallbackSettled || undefined,
    wait: c?.bgWait || undefined,
    // 未随帧下发的三态标记（truthy-only）：消费端 `!!值 || !!标记` 判可展开性。
    eventsDeferred: eventsDeferred || undefined,
    tailDeferred: tailDeferred || undefined,
    transcriptDeferred: transcriptDeferred || undefined,
    // line 恒内联（在途卡的 progressLine 依赖它，且量极小）；三个数组全 defer 时
    // progress 仍须存在 —— 否则标记无处安放，消费端会以为这张卡没有过程流。
    progress:
      c?.progress?.line != null || tail || events || transcript || eventsDeferred || tailDeferred || transcriptDeferred || activity
        ? { line: c?.progress?.line, tail, events, transcript, activity }
        : undefined,
    subagent: sub
      ? {
          model: sub.model,
          // 子代理名（dsh catalog v3）同帧透传：手机端卡头/大窗用它展示实例身份。
          name: sub.name,
          // 来源标必须与模型同帧透传：手机端靠它决定要不要加 ≈ 推断前缀
          //（漏传 = 手机上把推断值当实测值渲染，正是本次要修的静默误导）。
          modelSource: sub.modelSource,
          modelsUsed: sub.modelsUsed,
          // 对账字段同帧透传：手机端据此渲染「配置值 → 实际值」的漂移警示。
          configured: sub.configured,
          drift: sub.drift,
          agentType: sub.agentType,
          // 取消通道的寻址键：手机端大窗「停止」按它下发（缺了就只剩桌面能停）。
          ids: sub.ids,
          // 完整历史寻址键（含已终态成员；只出 id，绝不投影内部 sessionFile 路径）。
          transcriptIds: sub.transcriptIds,
          stats: sub.stats,
          // 拆卡重试代次、原卡续跑波次与结果来源：手机端折叠层据此 reset 旧 run / 清旧波次结论、卡面标注 preview。
          runEpoch: sub.runEpoch,
          ...(sub.wave !== undefined && sub.wave > 1 ? { wave: sub.wave } : {}),
          resultSource: sub.resultSource,
        }
      : undefined,
  };
}

export function toRemoteMessages(msgs: UnifiedMessage[], lang: 'zh' | 'en' = 'zh'): RemoteMessage[] {
  const out: RemoteMessage[] = [];
  for (const raw of msgs) {
    switch (raw.kind) {
      case 'user': {
        // 附件本体不外发（体积大）；图片只给张数渲染 📷 徽标，文件引用路径
        // （本地路径，手机端 fs.* 同边界可见）保留供魔法贴切分；选区快照不出主机，
        // 只投影标记/标签/出处（marker 预计算），点击查看时按需拉取快照。
        //
        // 手机上传的文档（remote-upload 目录内的非图片附件）单列 documentCount /
        // documentNames：它的落盘路径手机端读不了，放进 fileAttachments 会被当成
        // 工作区文件胶囊（点开必然失败）；展示名去 uuid 前缀后与用户选的文件同名。
        const atts = raw.attachments ?? [];
        const imgN = atts.filter((p) => FILE_CHIP_IMAGE_RE.test(p)).length;
        const uploadedDocs = atts.filter((p) => !FILE_CHIP_IMAGE_RE.test(p) && isRemoteUploadPath(p));
        const fileAtts = atts.filter((p) => !FILE_CHIP_IMAGE_RE.test(p) && !isRemoteUploadPath(p));
        const selRefs = toRemoteSelectionRefs(raw.selections, lang);
        out.push({
          kind: 'user',
          id: raw.id,
          turnId: raw.turnId,
          text: raw.text,
          createdAt: raw.createdAt,
          steer: raw.steer,
          sentAsGoal: raw.sentAsGoal,
          ...(raw.xagentDispatch ? { xagentDispatch: raw.xagentDispatch } : {}),
          ...pickQueueSessionLinkFields(raw),
          ...(raw.sessionLink
            ? {
                sessionLink: (() => {
                  const clean = sanitizeSessionLinkPromptMeta(raw.sessionLink);
                  if (!clean) return undefined;
                  const { dispatchReadBudget: _drop, ...rest } = clean;
                  return rest;
                })(),
              }
            : {}),
          imageCount: imgN > 0 ? imgN : undefined,
          documentCount: uploadedDocs.length > 0 ? uploadedDocs.length : undefined,
          documentNames: uploadedDocs.length > 0 ? uploadedDocs.map(displayAttachmentName) : undefined,
          fileAttachments: fileAtts.length > 0 ? fileAtts : undefined,
          selections: selRefs,
          ...pickQueueWebDebugCardFields(raw),
          raceResult: raw.raceResult,
        });
        break;
      }
      case 'text':
        out.push({
          kind: 'text',
          id: raw.id,
          turnId: raw.turnId,
          text: raw.text,
          streaming: raw.streaming,
          createdAt: raw.createdAt,
          planDoc: raw.planDoc,
          planImplemented: raw.planImplemented,
          planExitRequestId: raw.planExitRequestId,
          ...(raw.continuedAfterStop ? { continuedAfterStop: raw.continuedAfterStop } : {}),
        });
        break;
      case 'thinking':
        out.push({ kind: 'thinking', id: raw.id, turnId: raw.turnId, text: raw.text, streaming: raw.streaming, createdAt: raw.createdAt, durationMs: raw.durationMs });
        break;
      case 'tool_call': {
        // 展开明细投影（手机端 function-call 展开瀑布流，样式对齐桌面
        // ToolLine/ShellCard/EditCard）：**数据层明细一律全文**（2026-09-23 去截断）
        // —— 旧口径为输出正文尾截 4KB（`…` 前缀）、命令 truncateMiddle 到 4KB、
        // patch 尾截 8KB，三者已删除。命中数/退出码原样；locations 供对象位显示
        // 文件名（toolLabel 同桌面口径）；edit 卡片携带增删行与 diff 视图。
        // 注：`diff`（结构化 diff 视图）与 `locations` 本就**从未**截断 —— 去掉 patch
        // 的 8KB 刀口后三者口径一致，不再出现「同一个 diff 的两种形态一截一不截」。
        //
        // 2026-09-26 大正文**按需下发**：终态且超 `REMOTE_BODY_INLINE_MAX` 的输出正文/
        // 命令原文/task 卡结论摘要均只带 `*Deferred` 标记（展开时经 `session.messageBody` 取全文）。
        // 这是**运输时机**的改动，不是内容刀口 —— 数据层仍是全文。
        // task 卡若原 `detail === taskPrompt`，同帧带 `detailMatchesTaskPrompt: true` 保住手机端 `briefOnly` 判定。
        // 超阈值的终态 `patch` / `diff` 同走按需取回（ACP 引擎常在 `diff` 塞入整份文件前后文，
        // 单条可达 MB 级）；折叠态所需的文件路径（`diff.path`）与 `+N/-N` 增删统计恒随帧保留。
        const taskView = toRemoteTaskView(raw);
        const detailDeferred = shouldDeferBody(raw.content?.text, raw.status);
        if (detailDeferred && taskView && taskView.taskPrompt && raw.content?.text === taskView.taskPrompt) {
          taskView.detailMatchesTaskPrompt = true;
        }
        const commandDeferred = shouldDeferBody(raw.content?.command, raw.status);
        const rawPatch = raw.content?.patch;
        const rawDiff = raw.content?.diff;
        const patchDeferred = !!rawPatch && shouldDeferEditPayload(rawPatch.length, raw.status);
        const diffBodyLen = (rawDiff?.oldText?.length ?? 0) + (rawDiff?.newText?.length ?? 0);
        const diffDeferred = !!rawDiff && shouldDeferEditPayload(diffBodyLen, raw.status);
        let additions = raw.content?.additions;
        let deletions = raw.content?.deletions;
        if (additions == null && deletions == null && (patchDeferred || diffDeferred)) {
          const computed = rawPatch
            ? countPatchStats(rawPatch)
            : rawDiff && (rawDiff.oldText != null || rawDiff.newText != null)
              ? countDiffStatsBounded(rawDiff.oldText ?? '', rawDiff.newText ?? '')
              : null;
          if (computed) {
            additions = computed.additions;
            deletions = computed.deletions;
          }
        }
        out.push({
          kind: 'tool_call',
          id: raw.id,
          turnId: raw.turnId,
          title: raw.title ?? '',
          toolKind: raw.toolKind ?? '',
          toolName: raw.toolName,
          status: raw.status,
          durationMs: raw.durationMs,
          createdAt: raw.createdAt,
          detail: detailDeferred ? undefined : raw.content?.text,
          detailDeferred: detailDeferred || undefined,
          matches: raw.content?.matches,
          exitCode: raw.content?.exitCode,
          // 命令原文（= 展开区要显示的原始命令行）：全文透传（旧口径 truncateMiddle
          // 保头+保尾到 4096，已删）；超阈值终态改按需。
          command: commandDeferred ? undefined : raw.content?.command,
          commandDeferred: commandDeferred || undefined,
          locations: raw.locations,
          task: taskView,
          workflow: toRemoteWorkflowView(raw),
          monitor: toRemoteMonitorView(raw.content?.monitor, isToolCallActive(raw)),
          changeKind: raw.content?.changeKind,
          additions,
          deletions,
          patch: patchDeferred ? undefined : rawPatch,
          patchDeferred: patchDeferred || undefined,
          diff: diffDeferred && rawDiff ? { path: rawDiff.path } : rawDiff,
          diffDeferred: diffDeferred || undefined,
          // elapsed 只在进行中有意义（手机端同样按 active 门控渲染）；
          // retry 是子代理模型调用的重试微标；groupSummary 是折叠组头第二行。
          elapsedMs: raw.content?.elapsedMs,
          retry: raw.content?.retry,
          groupSummary: raw.content?.groupSummary,
          // 代码评审结论（claude ReportFindings）：结构化条目原样透传，
          // 移动端 ReviewCard 据此渲染；引擎原文仍走 detail。
          findings: raw.content?.findings,
          // 技能提案（claude ProposeSkills）：元数据内联、skillMd 终态超阈值按需取回。
          skillProposals: toRemoteSkillProposals(raw.content?.skillProposals, raw.status),
          // 后台/派发回执标记：手机端 ShellCard 卡头据此显示 in background /
          // dispatched receipt（与桌面同构，见 04-45 §后台任务）。
          background: raw.content?.background,
          bgFallbackSettled: raw.content?.bgFallbackSettled,
          receipt: raw.content?.receipt,
        });
        break;
      }
      case 'plan':
        out.push({ kind: 'plan', id: raw.id, turnId: raw.turnId, entries: raw.entries, createdAt: raw.createdAt, sessionLevel: raw.sessionLevel });
        break;
      case 'permission':
        out.push(toPermissionRemote(raw));
        break;
      case 'ask_user':
        out.push({
          kind: 'ask_user',
          id: raw.id,
          turnId: raw.turnId,
          requestId: raw.requestId,
          question: raw.question,
          body: raw.body,
          planReviewIntent: raw.planReviewIntent,
          options: raw.options,
          multiSelect: raw.multiSelect,
          canBack: raw.canBack,
          ...(raw.defaultSelected?.length ? { defaultSelected: raw.defaultSelected } : {}),
          ...(raw.background ? { background: true } : {}),
          ...(raw.blocking !== undefined ? { blocking: raw.blocking } : {}),
          ...(raw.persistence !== undefined ? { persistence: raw.persistence } : {}),
          answeredOptionId: raw.answeredOptionId,
          answeredOptionIds: raw.answeredOptionIds,
          answeredNote: raw.answeredNote,
          ...(raw.resolvedAt !== undefined ? { resolvedAt: raw.resolvedAt } : {}),
          createdAt: raw.createdAt,
        });
        break;
      case 'error': {
        // detail（source/cause/impact/phase/evidence/code/status/raw）与 retry 脚注全量透传，保证
        // 手机端与桌面同构（契约 331：raw 必须原样透传，脱敏在适配层出口完成，不依赖
        // 投影层；本模块只做白名单重建）。缺省不带 detail（旧消息维持现状）。
        const detail = raw.detail && Object.keys(raw.detail).length ? raw.detail : undefined;
        const retry = raw.retry ? { ...raw.retry } : undefined;
        out.push({
          kind: 'error',
          id: raw.id,
          turnId: raw.turnId,
          message: raw.message,
          createdAt: raw.createdAt,
          ...(detail ? { detail } : {}),
          ...(retry ? { retry } : {}),
        });
        break;
      }
      case 'system':
        // notice 必须透传：白名单重建会剥掉未知字段，而手机端就是靠它按**本机
        // locale** 重渲染公告（text 是合成时那一刻的定型文案，跟随桌面语言）。
        // detail 同样透传：切换引擎等系统分割线的明细说明供手机端点击 ⓘ 弹出。
        out.push({
          kind: 'system',
          id: raw.id,
          turnId: raw.turnId,
          text: raw.text,
          createdAt: raw.createdAt,
          ...(raw.notice ? { notice: raw.notice } : {}),
          ...(raw.detail ? { detail: raw.detail } : {}),
        });
        break;
      case 'turn_end':
        // usage 白名单投影（手机端统计行同桌面 TurnStats 口径；费用计算依赖
        // 本地费率表不外发，手机端不算钱）；engine/modelId/effort 快照供回答信息卡。
        out.push({
          kind: 'turn_end',
          id: raw.id,
          turnId: raw.turnId,
          stopReason: raw.stopReason,
          // 后台任务链终态判据：手机端折叠层与桌面共用 turnFold，缺这两项
          // 会在手机上永远无法把多阶段任务收进外层 Worked for。
          ...(raw.backgroundPending !== undefined ? { backgroundPending: raw.backgroundPending } : {}),
          ...(raw.backgroundKind ? { backgroundKind: raw.backgroundKind } : {}),
          ...(raw.userStopped ? { userStopped: true } : {}),
          durationMs: raw.durationMs,
          apiDurationMs: raw.apiDurationMs,
          outputDurationMs: raw.outputDurationMs,
          subagentDurationMs: raw.subagentDurationMs,
          createdAt: raw.createdAt,
          usage: raw.usage
            ? {
                inputTokens: raw.usage.inputTokens,
                outputTokens: raw.usage.outputTokens,
                cachedInputTokens: raw.usage.cachedInputTokens,
                contextUsed: raw.usage.contextUsed,
                apiCalls: raw.usage.apiCalls,
                apiCallsEstimated: raw.usage.apiCallsEstimated,
                approx: raw.usage.approx,
                ...(raw.usage.toolCalls !== undefined ? { toolCalls: raw.usage.toolCalls } : {}),
                ...(raw.usage.untimedOutputTokens !== undefined
                  ? { untimedOutputTokens: raw.usage.untimedOutputTokens }
                  : {}),
                ...(raw.usage.untimedSubagentOutputTokens !== undefined
                  ? { untimedSubagentOutputTokens: raw.usage.untimedSubagentOutputTokens }
                  : {}),
              }
            : undefined,
          engine: raw.engine,
          modelId: raw.modelId,
          effort: raw.effort,
        });
        break;
    }
  }
  return out;
}

/** UnifiedMessage(tool_call) → 手机动态工作流聚合视图（桌面 MessageItem.isWorkflowTool
 *  同口径判定）：仅 Claude Code 的 Workflow 工具调用携带（契约 76 范式 —— 投影不得剥离，
 *  否则手机端把工作流降级成一行普通工具明细）。视图结构（phases/agents/usage）直接复用
 *  `@shared/types` 的 WorkflowRunView，不另立精简类型。 */
export function toRemoteWorkflowView(raw: Extract<UnifiedMessage, { kind: 'tool_call' }>): WorkflowRunView | undefined {
  const isWorkflow =
    raw.toolKind === 'workflow' || (raw.toolName ?? '').toLowerCase() === 'workflow';
  if (!isWorkflow) return undefined;
  const wf = raw.content?.workflow;
  if (!wf) return undefined;
  // `transcriptDir` 是引擎下发的**主机绝对路径**，仅供主进程读取子代理转录用 ——
  // 按「内部路径永不进 RPC」口径**剥除**（同 engineSessionId / contextSeed）。
  const { transcriptDir: _drop, ...safe } = wf;
  return safe;
}

/** Monitor 投影：
 *  - `events` **原样**下发（主进程已按 50 条有界）——数据层不截断/不丢弃，
 *    显示层自行收缩（契约 225）；
 *  - `elapsedMs` 由**主进程**计算后下发（运行中按 startedAt 外推，终态由适配器
 *    定格）；消费端绝不拿本机时钟减远端 startedAt（契约 347）；
 *  - `startedAt` 不下发：从类型上堵死跨机时钟运算。 */
function toRemoteMonitorView(
  raw: MonitorTaskView | undefined,
  active: boolean,
): RemoteMonitorView | undefined {
  if (!raw) return undefined;
  const elapsedMs =
    raw.elapsedMs ??
    (active && raw.startedAt !== undefined ? Math.max(0, Date.now() - raw.startedAt) : undefined);
  return {
    kind: raw.kind,
    target: raw.target,
    timeoutMs: raw.timeoutMs,
    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
    ...(raw.eventCount !== undefined ? { eventCount: raw.eventCount } : {}),
    ...(raw.lastEvent !== undefined ? { lastEvent: raw.lastEvent } : {}),
    ...(raw.events !== undefined ? { events: raw.events } : {}),
    ...(raw.exitCode !== undefined ? { exitCode: raw.exitCode } : {}),
    ...(raw.timedOut !== undefined ? { timedOut: raw.timedOut } : {}),
  };
}

/** UnifiedMessage(tool_call) → `session.messageBody` 应答（**恒回全文，永不截断**）。
 *
 *  与 `toRemoteMessages` 的分工：投影层只发「未随帧」标记，本函数负责把正文整份取回。
 *  整形**复用**投影的同一批函数（`toRemoteEvent` / transcript 映射）—— 否则展开区看到
 *  的事件/转录形状会与投影路径逐渐分叉（双源漂移）。
 *  仅对 `tool_call` 有意义；调用方保证 id 命中，未命中由 RPC 抛 message_not_found。 */
export function toRemoteMessageBody(raw: UnifiedMessage): RemoteMessageBody {
  if (raw.kind !== 'tool_call') return {};
  const c = raw.content;
  const rawTx = c?.progress?.transcript;
  const transcript = rawTx?.length ? rawTx.map(toRemoteTranscriptEntry) : undefined;
  const events = c?.progress?.events?.length ? c.progress.events.map(toRemoteEvent) : undefined;
  const tail = c?.progress?.tail?.length ? c.progress.tail : undefined;
  return {
    detail: c?.text,
    command: c?.command,
    ...(c?.patch ? { patch: c.patch } : {}),
    ...(c?.diff ? { diff: c.diff } : {}),
    ...(events || tail || transcript ? { progress: { events, tail, transcript } } : {}),
    // 技能提案全文：投影层 defer 掉的 `skillMd` 在这里整份取回（含元数据，幂等）。
    ...(c?.skillProposals?.items.length ? { skillProposals: c.skillProposals } : {}),
    // 拆卡重试 / 原卡续跑波次：延迟正文里带上 runEpoch 与 wave，消费端据此丢弃旧 run / 旧波次 body。
    ...(c?.subagent?.runEpoch !== undefined ||
    (c?.subagent?.wave !== undefined && c.subagent.wave > 1) ||
    c?.subagent?.resultSource !== undefined
      ? {
          subagent: {
            ...(c.subagent.runEpoch !== undefined ? { runEpoch: c.subagent.runEpoch } : {}),
            ...(c.subagent.wave !== undefined && c.subagent.wave > 1
              ? { wave: c.subagent.wave }
              : {}),
            ...(c.subagent.resultSource !== undefined
              ? { resultSource: c.subagent.resultSource }
              : {}),
          },
        }
      : {}),
  };
}

/** **列表摘要行**清洗：换行折空格 + 截断（保行首语义在调用侧已保证，这里是兜底）。
 *
 *  ⚠ 这里的 `…` **不是内容刀口，故保留**：本函数只服务 `digestActivity` —— 首页会话卡
 *  那一行「当前在干什么」的**列表摘要**（`SessionDigest.activity`）。列表行物理上只能是一行，
 *  且它与正文**同源不同道**：被折掉的部分读者随时能在会话正文里看到全文。
 *  **唯一调用面就是列表**（全仓 grep `oneLine(` 只有 `digestActivity` 内五处）；
 *  若日后有人把它用到详情页/正文渲染，那处必须改读全文 —— 详情页没有「一行」这个约束。 */
function oneLine(s: string, cap: number): string {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > cap ? `${flat.slice(0, cap)}…` : flat;
}

/** 尾扫取「当前执行内容一行文字」（桌面总控台 SessionCard 同族口径）：
 *  running → 最近工具行标题 / 正文首行；awaiting → 未答审批/提问标题；
 *  error → 错误首行；interrupted → 进行到哪一步；idle/closed → 成果摘要。 */
export function digestActivity(status: SessionMeta['status'], interrupted: boolean, msgs: UnifiedMessage[]): string | undefined {
  if (status === 'error') {
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i]!;
      if (m.kind === 'error') return oneLine(m.message, 160);
      if (m.kind === 'user') break;
    }
    return undefined;
  }
  if (status === 'awaiting') {
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i]!;
      if (m.kind === 'permission' && m.answeredOptionId === undefined) return oneLine(m.title, 160);
      if (m.kind === 'ask_user' && m.answeredOptionId === undefined && !(m.multiSelect && m.answeredOptionIds?.length)) {
        return oneLine(m.question, 160);
      }
      if (m.kind === 'user') break; // 提问之后还没有产出
    }
    return undefined;
  }
  if (status === 'running' || status === 'starting') {
    // 活动窗：最近的进行中/刚完成工具行优先，其次最新正文段首行。
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i]!;
      if (m.kind === 'tool_call' && m.status !== 'canceled' && m.title.trim()) return oneLine(m.title, 120);
      if (m.kind === 'text' && m.text.trim()) return oneLine(m.text.trimStart().split('\n', 1)[0] ?? '', 120);
      if (m.kind === 'user') break;
    }
    return undefined;
  }
  if (interrupted) {
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i]!;
      if (m.kind === 'tool_call' && m.status !== 'canceled' && m.title.trim()) return oneLine(m.title, 120);
      if (m.kind === 'text' && m.text.trim()) return oneLine(m.text.trimStart().split('\n', 1)[0] ?? '', 120);
      if (m.kind === 'user' && (m.text.trim() || m.sessionLinks?.length)) {
        const clean = formatSessionLinkPlainText(m.text, m.sessionLinks);
        if (clean) return oneLine(clean.split('\n', 1)[0] ?? '', 120);
      }
    }
    return undefined;
  }
  // idle/closed（done）：最后一段成果正文的首两行。
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]!;
    if (m.kind === 'text' && m.text.trim()) {
      const lines = m.text.trim().split('\n').filter((l) => l.trim());
      return oneLine(lines.slice(0, 2).join(' '), 160);
    }
    if (m.kind === 'user') break;
  }
  return undefined;
}

/** 最新 plan 的 todo 完成度（桌面总控台 PlanBar 数据源同口径）。
 *
 *  **以最后一条 plan 为准**（含空表）：`todos: []` 是引擎的「清空」权威快照，
 *  必须显性投影成 undefined 让卡片收起进度环；倒扫跳过空 plan 会把更早的陈旧
 *  进度一直显示到下一次非空 plan（P7）。 */
export function digestPlan(msgs: UnifiedMessage[]): { done: number; total: number } | undefined {
  const m = msgs.findLast((x) => x.kind === 'plan');
  if (!m || m.entries.length === 0) return undefined;
  return { done: m.entries.filter((e) => e.status === 'completed').length, total: m.entries.length };
}

/** SessionMeta + 历史消息 + runtime usage → 首页卡片摘要投影（纯函数）。 */
export function toSessionDigest(
  m: Pick<SessionMeta, 'id' | 'status' | 'interrupted'>,
  msgs: UnifiedMessage[],
  usage?: { used: number; size: number },
): SessionDigest {
  const activity = digestActivity(m.status, !!m.interrupted, msgs);
  const plan = digestPlan(msgs);
  return {
    id: m.id,
    usage: usage && usage.size > 0 ? { used: usage.used, size: usage.size } : undefined,
    plan,
    activity,
  };
}

export function toRemoteRaceDefaults(race: RaceSettings | undefined): RemoteRaceDefaults {
  const roles: RemoteRaceDefaults['roles'] = {};
  for (const role of RACE_DEFAULT_ROLES) {
    const value = race?.roles?.[role];
    if (value) {
      const agentPreset = sanitizeRaceRoleAgentPreset(role, value.engine, value.agentPreset);
      roles[role] = {
        engine: value.engine,
        modelId: value.modelId,
        effort: value.effort,
        ...(agentPreset ? { agentPreset } : {}),
      };
    }
  }
  return {
    enableRacerC: race?.enableRacerC === true,
    defaultPreJudgeMode: race?.defaultPreJudgeMode ?? 'off',
    defaultDesignateStrategy: race?.defaultDesignateStrategy,
    defaultMaxRepairRounds: sanitizeRaceMaxRepairRounds(race?.defaultMaxRepairRounds),
    roles,
  };
}

/** AppSettings → 手机可见公开设置（白名单；永不包含密钥/remote 配置）。 */
export function toPublicSettings(s: AppSettings): PublicSettings {
  const stt = s.stt
    ? {
        enabled: s.stt.enabled,
        provider: s.stt.provider,
        languageCodes: s.stt.languageCodes ?? [],
        customVocabulary: s.stt.customVocabulary ?? [],
        // Vertex：只给配置状态，私钥绝不下发（hasPrivateKey 布尔供手机端判断是否已配好）。
        vertex: s.stt.vertex
          ? {
              projectId: s.stt.vertex.projectId,
              location: s.stt.vertex.location || 'global',
              clientEmail: s.stt.vertex.clientEmail,
              hasPrivateKey: !!s.stt.vertex.privateKey && s.stt.vertex.privateKey.trim().length > 0,
            }
          : undefined,
        tencentAsr: s.stt.tencentAsr
          ? {
              secretId: s.stt.tencentAsr.secretId,
              hasSecretKey: !!s.stt.tencentAsr.secretKey && s.stt.tencentAsr.secretKey.trim().length > 0,
              appId: s.stt.tencentAsr.appId,
              engineModelType: s.stt.tencentAsr.engineModelType,
              hotwordId: s.stt.tencentAsr.hotwordId,
            }
          : undefined,
      }
    : undefined;

  return {
    perfLogEnabled: perfLoggingEnabled(),
    themeMode: s.themeMode,
    language: s.language,
    // 桌面窗口关闭行为为桌面独占（手机端无入口）：仍投影只为旧版缓存包不崩。
    closeBehavior: s.closeBehavior,
    defaultPermissionMode: s.defaultPermissionMode,
    defaultPlanMode: s.defaultPlanMode,
    engineOrder: s.engineOrder,
    // 工作区实体（名称/目录数/成员显示名，绝对路径不外发）：手机端首页按 workspaceId
    // 聚合分组、创建抽屉列实体、组头「N 目录」胶囊列成员，三处共用同一投影 —— 少了它，
    // 工作区会话在手机端只能按 cwd 散成项目组，自定义名字与成员清单永久不可见。
    workspaces: (s.workspaces ?? []).map(toRemoteWorkspaceEntry),
    notifications: s.notifications,
    // 历史只读兼容字段（视觉转写子系统已移除）：恒 false。旧版缓存手机包会读
    // `settings.vision.enabled`，删字段会让其设置页白屏（契约 99 / 04-125）。
    vision: { enabled: false },
    browserUse: { enabled: s.browserUse.enabled, mode: s.browserUse.mode },
    computerUse: s.computerUse,
    computerUseMode: s.computerUseMode,
    antigravityAutoSwitch: s.antigravityAutoSwitch === true,
    antigravityWarmup: sanitizeAntigravityWarmup(s.antigravityWarmup),
    engineTurnTimeoutMin: s.engineTurnTimeoutMin,
    deviceMonitor: s.deviceMonitor,
    engineDefaults: s.engineDefaults ?? {},
    race: toRemoteRaceDefaults(s.race),
    // 子代理角色表原样投影：手机端设置页只在引擎级作用域下提供「模型覆盖」编辑，
    // 其余字段（prompt/tools/description）随 patch 原样回传，不会丢。
    subagentRoles: s.subagentRoles ?? {},
    kimiSubagentModel: { model: s.kimiSubagentModel?.model ?? 'inherit', force: s.kimiSubagentModel?.force ?? false },
    // 引擎内置代理开关（受控 env 注入集）原样投影：空/缺省不带键 = 手机端不显示勾选，
    // 回传空集合即清空（sanitize 收敛为 undefined = 不注入）。
    ...(s.builtinAgentSwitches?.length ? { builtinAgentSwitches: [...s.builtinAgentSwitches] } : {}),
    // 同名接管集同样原样投影（空/缺省不带键 = 手机端不显示接管勾选）。
    ...(s.builtinAgentTakeovers?.length ? { builtinAgentTakeovers: [...s.builtinAgentTakeovers] } : {}),
    displayCurrency: s.displayCurrency,
    cnyRate: s.cnyRate,
    // 用量「按渠道自动合并模型」只读状态：手机端只显示 chip，不可写；
    // 渠道/家族规则永不下发（旧桌面缺字段 = 关闭）。
    usageGrouping: { enabled: s.usageGrouping?.enabled === true },
    mobileTheme: s.remote?.mobileTheme ?? 'dark',
    mobileLanguage: s.remote?.mobileLanguage ?? 'zh',
    codeCollapseThreshold: s.codeCollapseThreshold ?? 20,
    // 详细过程（CLI 风格）· 手机端独立开关：**恒下发**（缺省 `{}`）——手机端靠
    // `undefined` 识别「桌面版本旧、不支持」，条件展开会让整卡永久隐藏。
    // 桌面的 `verboseTranscript` 是桌面显示偏好，不投影。
    mobileVerboseTranscript: s.mobileVerboseTranscript ?? {},
    htmlPreviewEnabled: s.htmlPreviewEnabled ?? true,
    htmlPreviewExternalResources: s.htmlPreviewExternalResources ?? false,
    errorRetry: {
      enabled: s.errorRetry.enabled,
      maxAttempts: s.errorRetry.maxAttempts,
      rateLimitPolicy: s.errorRetry.rateLimitPolicy ?? 'delay',
    },
    workspaceAutoTrust: s.workspaceAutoTrust,
    cronParallelConcurrency: s.cronParallelConcurrency ?? 5,
    // Composer 位置偏好：新宿主无偏好也恒下发 `{}`（旧宿主缺键 = undefined，手机端
    // 据此区分「不支持自定义」与「支持但尚未自定义」）；以空档案为基准合并可剥掉
    // 历史 null 墓碑，只把真实偏好与 mobileActiveShortcuts 出网。
    composerLayout: mergeComposerLayout(undefined, s.composerLayout),
      fullLoadRttMs: s.fullLoadRttMs ?? 200,
    // 模型展示黑名单：**恒下发数组**（缺省 `?? []`）—— 手机端用 `undefined` 判定
    // 「桌面版本较旧、无此功能」（只读态），用 `[]` 判定「有功能、当前全显示」。
    // 写成条件展开（空则省略）会让旧桌面与新手机端的组合退化成永久只读。
    opencodeHiddenModels: s.opencodeHiddenModels ?? [],
    ompHiddenModels: s.ompHiddenModels ?? [],
    piHiddenModels: s.piHiddenModels ?? [],
    xagent: sanitizeXAgentSettings(s.xagent),
    xagentDispatchVersion: XAGENT_DISPATCH_SPEC_VERSION,
    sessionLink: sanitizeSessionLinkSettings(s.sessionLink),
    sessionLinkProtocolVersion: SESSION_LINK_PROTOCOL_VERSION,
    stt,
    // 画面观测能力投影：口令/hash 永不下发，只给 pinSet 布尔与档位。
    // computerEnabled 叠加平台能力门禁（与 ScreencastHub 同一真源）——平台不支持时
    // 不下发死入口（否则手机端显示「桌面」页签但永远选不出源，卡在等待画面）。
    screencast: {
      browserEnabled: s.browserUse.enabled,
      computerEnabled: s.computerUse && computerUseSessionSupported(),
      inputEnabled: s.remote?.screencastInput?.enabled !== false,
      pinSet: typeof s.remote?.screencastInput?.pinHash === 'string' && typeof s.remote?.screencastInput?.pinSalt === 'string',
      ttlMin: sanitizeScreencastPinTtlMin(s.remote?.screencastInput?.ttlMin),
      everydayInput: s.remote?.screencastInput?.everyday === 'off' ? 'off' : 'pin',
      computerInput: s.remote?.screencastInput?.computer === 'off' ? 'off' : 'pin',
    },
  };
}

/** CronTask → 手机视图：保留 prompt/attachments/cwd/workspaceId 等编辑所需字段；
 *  仅当绑定会话全部为内部隐藏类（sidechat 分支/赛马角色）时才过滤；绑定已归档
 *  会话的任务放行（任务已被 pausedByArchive 暂停调度，手机端以暂停态展示并可经
 *  归档页还原恢复，与桌面 ScheduledView 同口径）；绑定会话已删除也放行（桌面同样
 *  展示，触发时兜底降级为独立任务）。 */
export function toRemoteCronTask(t: CronTask, metas: SessionMeta[]): RemoteCronTask | undefined {
  const bound = [...new Set([t.sessionId, ...(t.sessionIds ?? [])].filter((x): x is string => !!x))];
  if (bound.length > 0) {
    const anyReachable = bound.some((id) => {
      const meta = metas.find((m) => m.id === id);
      return !meta || (!meta.sidechat && !meta.raceId);
    });
    if (!anyReachable) return undefined;
  }
  return {
    id: t.id,
    name: t.name,
    cron: t.cron,
    crons: t.crons,
    prompt: t.prompt,
    engine: t.engine as EngineId,
    cwd: t.cwd,
    modelId: t.modelId,
    effort: t.effort,
    workspaceId: t.workspaceId,
    attachments: t.attachments,
    enabled: t.enabled,
    sessionId: t.sessionId,
    sessionIds: t.sessionIds,
    serial: t.serial,
    stopOnError: t.stopOnError,
    switchEngine: t.switchEngine,
    agentPreset: sanitizeCronAgentPreset(t),
    handover: t.handover,
    onceAt: t.onceAt,
    onceAfter: t.onceAfter,
    createdAt: t.createdAt,
    lastRunAt: t.lastRunAt,
    lastResult: t.lastResult,
    pausedByArchive: t.pausedByArchive,
    lastSessionId: t.lastSessionId && metas.some((m) => m.id === t.lastSessionId && isRemoteVisible(m)) ? t.lastSessionId : undefined,
  };
}

/**
 * 队列项附件字段透传（`session.queued` / `session.queueConsumed` 共用）。
 *
 * 为什么不放在 remoteService：该文件停在祖父基线（契约 452），两条推送都需要
 * 同一份字段清单与类型闸；分类（图片 / 手机上传文档 / 工作区文件引用）已在渲染层
 * `projectQueuedAttachments` 完成，主进程只防旧/异常载荷把非字符串塞进协议。
 * 此前只手写透传 `imageCount`，手机端 PWA 刷新后（本机 documentDatas 已被持久化
 * 层剥离）队列行看不到文档、桥接气泡也没有文档占位。
 */
export function pickQueueAttachmentFields(it: {
  imageCount?: number;
  documentCount?: number;
  fileAttachments?: string[];
}): { imageCount?: number; documentCount?: number; fileAttachments?: string[] } {
  return {
    imageCount: typeof it.imageCount === 'number' ? it.imageCount : undefined,
    documentCount: typeof it.documentCount === 'number' ? it.documentCount : undefined,
    fileAttachments:
      Array.isArray(it.fileAttachments) && it.fileAttachments.length > 0
        ? it.fileAttachments.filter((p): p is string => typeof p === 'string')
        : undefined,
  };
}

/** 队列项选区魔法贴投影透传（同 pickQueueAttachmentFields 守住轻量 Wire 形状）。 */
const SELECTION_REF_KINDS = new Set(['code', 'terminal', 'annotation', 'race_artifact']);

export function pickQueueSelectionFields(it: { selections?: unknown }): { selections?: RemoteSelectionRef[] } {
  if (!Array.isArray(it.selections) || it.selections.length === 0) return {};
  const refs = it.selections.filter(
    (s): s is RemoteSelectionRef =>
      !!s &&
      typeof s === 'object' &&
      typeof (s as RemoteSelectionRef).id === 'string' &&
      SELECTION_REF_KINDS.has((s as RemoteSelectionRef).kind) &&
      typeof (s as RemoteSelectionRef).marker === 'string' &&
      typeof (s as RemoteSelectionRef).name === 'string' &&
      typeof (s as RemoteSelectionRef).path === 'string',
  );
  return refs.length > 0 ? { selections: refs } : {};
}

export function pickQueueXAgentFields(it: { xagentDispatch?: unknown }): { xagentDispatch?: XAgentDispatchSpec } {
  const spec = sanitizeXAgentDispatch(it.xagentDispatch);
  return spec ? { xagentDispatch: spec } : {};
}

export function pickQueueSessionLinkFields(it: { sessionLinks?: unknown }): {
  sessionLinks?: SessionLinkDraftItem[];
} {
  const links = sanitizeSessionLinkDraftItems(it.sessionLinks);
  return links ? { sessionLinks: links } : {};
}

export function pickQueueWebDebugCardFields(it: { webDebugCard?: unknown }): { webDebugCard?: WebDebugCard } {
  const card = sanitizeWebDebugCard(it.webDebugCard);
  return card ? { webDebugCard: card } : {};
}
