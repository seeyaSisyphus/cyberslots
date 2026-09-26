/**
 * settingsProjection — 数据投影层（docs/远程控制实施规格.md §3.4-3.7）。
 *
 * SessionMeta → SessionSummary / SafeSessionMeta（白名单，新增内部字段默认不外泄）；
 * UnifiedMessage → RemoteMessage（剥附件/选区/工具正文/审批截图）；
 * AppSettings → PublicSettings（永不包含 apiKey/vision.baseUrl/remote 密钥）；
 * CronTask → RemoteCronTask（保留 prompt/attachments/cwd/workspaceId 供手机编辑回传）。
 */

import type {
  EngineId,
  AppSettings,
  CronTask,
  SessionMeta,
  UnifiedMessage,
} from '@shared/types';
import { isRemoteVisible, sanitizeScreencastPinTtlMin } from '@shared/remote';
import { FILE_CHIP_IMAGE_RE } from '@shared/fileChips';
import { selectionChipMarker, type SelectionChipLabelT } from '@shared/selectionChips';
import { TASK_PROMPT_MAX, truncateMiddle } from '@shared/subagentTranscript';
import type { RemoteSelectionRef } from '@shared/remote';
import { mapWorktreeToRoot } from '../worktree/WorktreeService';
import type {
  PublicSettings,
  RemoteBrowserActionPreview,
  RemoteComputerActionPreview,
  RemoteCronTask,
  RemoteMessage,
  RemoteSubagentEvent,
  RemoteTaskCardView,
  SafeSessionMeta,
  SessionDigest,
  SessionSummary,
} from '@shared/remote';

export function toSessionSummary(m: SessionMeta): SessionSummary {
  return {
    id: m.id,
    engine: m.engine,
    title: m.title,
    cwd: m.cwd,
    workspaceRoots: m.workspaceRoots ? [...m.workspaceRoots] : undefined,
    status: m.status,
    chatMode: m.chatMode,
    modelId: m.modelId,
    effort: m.effort,
    permissionMode: m.permissionMode,
    planMode: m.planMode,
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
    cwd: m.cwd,
    workspaceId: m.workspaceId,
    workspaceRoots: m.workspaceRoots ? [...m.workspaceRoots] : undefined,
    chatMode: m.chatMode,
    modelId: m.modelId,
    effort: m.effort,
    permissionMode: m.permissionMode,
    planMode: m.planMode,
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
    options: raw.options,
    origin: raw.origin,
    browserAction,
    computerAction,
    answeredOptionId: raw.answeredOptionId,
    createdAt: raw.createdAt,
  };
}

/** 子代理事件 → 手机宽化投影：逐条截断标题/详情（保行首，长任务不把手机历史拉爆）。 */
function toRemoteEvent(e: { kind: string; title: string; detail?: string }): RemoteSubagentEvent {
  return {
    kind: e.kind,
    title: e.title.length > 200 ? `${e.title.slice(0, 200)}…` : e.title,
    detail: e.detail == null ? undefined : e.detail.length > 200 ? `${e.detail.slice(0, 200)}…` : e.detail,
  };
}

/** 尾部输出行收敛：从最新行往回装，单行截 512 字符（保行首）、总预算 4KB。 */
function capTail(entries: string[]): string[] {
  const out: string[] = [];
  let budget = 4096;
  for (let i = entries.length - 1; i >= 0 && budget > 0; i--) {
    const raw = entries[i] ?? '';
    const line = raw.length > 512 ? `${raw.slice(0, 512)}…` : raw;
    out.unshift(line);
    budget -= line.length;
  }
  return out;
}


/** 子代理转录下发上限：条目数 + 单条正文/入参/输出各自截断。
 *  手机端走 WS（大仓 + 并行 fanout 时转录可达数百 KB），必须节流下发；
 *  截断保**头部**（工具入参看头部最有用）与**尾部**（输出结论在末尾）兼顾。 */
const TRANSCRIPT_REMOTE_MAX = 120;
const TRANSCRIPT_TEXT_MAX = 4096;
const TRANSCRIPT_INPUT_MAX = 1024;
const TRANSCRIPT_OUTPUT_MAX = 4096;

/** UnifiedMessage(tool_call) → 手机子代理任务卡视图（桌面 MessageItem.isTaskTool
 *  同口径判定）：仅 task 类调用携带；结果摘要不在此处 —— 复用既有 detail 字段
 *  （桌面 TaskCard 的 summary 与 ToolLine 的展开正文同源 c.text）。 */
function toRemoteTaskView(raw: Extract<UnifiedMessage, { kind: 'tool_call' }>): RemoteTaskCardView | undefined {
  const c = raw.content;
  const isTask = (raw.toolName ?? '').toLowerCase() === 'task' || raw.toolKind === 'task' || !!c?.progress;
  if (!isTask) return undefined;
  const events = c?.progress?.events?.length ? c.progress.events.slice(-50).map(toRemoteEvent) : undefined;
  const tail = c?.progress?.tail?.length ? capTail(c.progress.tail) : undefined;
  // 过程流按段裁剪后下发（保留尾窗 —— 最新的执行步骤最有用）。
  const rawTx = c?.progress?.transcript;
  const transcript =
    rawTx?.length
      ? rawTx.slice(-TRANSCRIPT_REMOTE_MAX).map((e) => ({
          seq: e.seq,
          kind: e.kind,
          text: e.text == null ? undefined : truncateMiddle(e.text, TRANSCRIPT_TEXT_MAX),
          input: e.input == null ? undefined : truncateMiddle(e.input, TRANSCRIPT_INPUT_MAX),
          output: e.output == null ? undefined : truncateMiddle(e.output, TRANSCRIPT_OUTPUT_MAX),
          toolCallId: e.toolCallId,
          toolKind: e.toolKind,
          ok: e.ok,
          ts: e.ts,
        }))
      : undefined;
  const sub = c?.subagent;
  return {
    // 任务书上限与捕获层同源（TASK_PROMPT_MAX = 64KB）：手机下行不再自设更小的
    // 4KB 刀口 —— 否则源未截断的任务书在手机上被再截一刀、打出「已截断」，
    // 与桌面（读捕获旗标）口径不一致（实测 5228 字的派发任务书就是这样）。
    taskPrompt: c?.taskPrompt ? truncateMiddle(c.taskPrompt, TASK_PROMPT_MAX) : undefined,
    taskPromptTruncated: c?.taskPrompt ? !!c.taskPromptTruncated || c.taskPrompt.length > TASK_PROMPT_MAX : undefined,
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
    progress: c?.progress || tail || events ? { line: c?.progress?.line, tail, events, transcript } : undefined,
    subagent: sub
      ? {
          model: sub.model,
          // 来源标必须与模型同帧透传：手机端靠它决定要不要加 ≈ 推断前缀
          //（漏传 = 手机上把推断值当实测值渲染，正是本次要修的静默误导）。
          modelSource: sub.modelSource,
          modelsUsed: sub.modelsUsed,
          // 对账字段同帧透传：手机端据此渲染「配置值 → 实际值」的漂移警示。
          configured: sub.configured,
          drift: sub.drift,
          agentType: sub.agentType,
          stats: sub.stats,
        }
      : undefined,
  };
}

/** UnifiedMessage → 手机可渲染投影：剥附件本体/选区快照/webDebugCard 与工具正文（图片
 *  只给张数；文件引用路径以 fileAttachments 保留，选区以 RemoteSelectionRef 精简投影
 *  （marker 预计算、快照按需拉取）供手机端魔法贴切分渲染）；raceResult 以精简投影保留。 */
// 选区/批注标记文案（与渲染层 i18n misc.selLineCount / panels.annChipLabel 严格同源；
// 标记字面量在发送时由桌面 UI 语言烘焙进正文，投影按设置语言复原同一字面量）。
const SEL_LABEL_TEXTS: Record<'zh' | 'en', { selLineCount: string; annChipLabel: string }> = {
  zh: { selLineCount: '{n} 行', annChipLabel: '页面批注：{text}' },
  en: { selLineCount: '{n} lines', annChipLabel: 'Page annotation: {text}' },
};

function selLabelT(lang: 'zh' | 'en'): SelectionChipLabelT {
  return (key, params) => {
    let s = SEL_LABEL_TEXTS[lang][key];
    for (const [k, v] of Object.entries(params)) s = s.replaceAll(`{${k}}`, String(v));
    return s;
  };
}

export function toRemoteMessages(msgs: UnifiedMessage[], lang: 'zh' | 'en' = 'zh'): RemoteMessage[] {
  const labelT = selLabelT(lang);
  const out: RemoteMessage[] = [];
  for (const raw of msgs) {
    switch (raw.kind) {
      case 'user': {
        // 附件本体不外发（体积大）；图片只给张数渲染 📷 徽标，文件引用路径
        // （本地路径，手机端 fs.* 同边界可见）保留供魔法贴切分；选区快照不出主机，
        // 只投影标记/标签/出处（marker 预计算），点击查看时按需拉取快照。
        const atts = raw.attachments ?? [];
        const imgN = atts.filter((p) => FILE_CHIP_IMAGE_RE.test(p)).length;
        const fileAtts = atts.filter((p) => !FILE_CHIP_IMAGE_RE.test(p));
        const selRefs: RemoteSelectionRef[] = (raw.selections ?? []).map((s) => selectionChipMarker(s, labelT));
        out.push({
          kind: 'user',
          id: raw.id,
          turnId: raw.turnId,
          text: raw.text,
          createdAt: raw.createdAt,
          steer: raw.steer,
          sentAsGoal: raw.sentAsGoal,
          imageCount: imgN > 0 ? imgN : undefined,
          fileAttachments: fileAtts.length > 0 ? fileAtts : undefined,
          selections: selRefs.length > 0 ? selRefs : undefined,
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
        });
        break;
      case 'thinking':
        out.push({ kind: 'thinking', id: raw.id, turnId: raw.turnId, text: raw.text, streaming: raw.streaming, createdAt: raw.createdAt, durationMs: raw.durationMs });
        break;
      case 'tool_call': {
        // 展开明细投影（手机端 function-call 展开瀑布流，样式对齐桌面
        // ToolLine/ShellCard/EditCard）：输出正文尾截 4KB（shell 输出可达数百 KB，
        // 手机只留尾部、截断加 … 前缀）；patch 尾截 8KB；命中数/退出码原样；locations 供
        // 对象位显示文件名（toolLabel 同桌面口径）；edit 卡片携带增删行与 diff 视图。
        const text = raw.content?.text;
        const patch = raw.content?.patch;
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
          detail: text == null ? undefined : text.length > 4096 ? `…${text.slice(-4096)}` : text,
          matches: raw.content?.matches,
          exitCode: raw.content?.exitCode,
          // 命令原文（= 展开区要显示的原始命令行）：超长用 truncateMiddle（头+尾）而非尾截
          // —— 命令的**开头**（可执行名 + 前几个参数）才是识别性最强的部分，与 detail
          //（输出，尾部才有价值）的截断取向本就不同。
          command: raw.content?.command ? truncateMiddle(raw.content.command, 4096) : undefined,
          locations: raw.locations,
          task: toRemoteTaskView(raw),
          changeKind: raw.content?.changeKind,
          additions: raw.content?.additions,
          deletions: raw.content?.deletions,
          patch: patch == null ? undefined : patch.length > 8192 ? `…${patch.slice(-8192)}` : patch,
          diff: raw.content?.diff,
          // 后台/派发回执标记：手机端 ShellCard 卡头据此显示 in background /
          // dispatched receipt（与桌面同构，见 04-45 §后台任务）。
          background: raw.content?.background,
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
          options: raw.options,
          multiSelect: raw.multiSelect,
          canBack: raw.canBack,
          answeredOptionId: raw.answeredOptionId,
          answeredOptionIds: raw.answeredOptionIds,
          answeredNote: raw.answeredNote,
          createdAt: raw.createdAt,
        });
        break;
      case 'error':
        out.push({ kind: 'error', id: raw.id, turnId: raw.turnId, message: raw.message, createdAt: raw.createdAt });
        break;
      case 'system':
        // notice 必须透传：白名单重建会剥掉未知字段，而手机端就是靠它按**本机
        // locale** 重渲染公告（text 是合成时那一刻的定型文案，跟随桌面语言）。
        out.push({ kind: 'system', id: raw.id, turnId: raw.turnId, text: raw.text, createdAt: raw.createdAt, ...(raw.notice ? { notice: raw.notice } : {}) });
        break;
      case 'turn_end':
        // usage 白名单投影（手机端统计行同桌面 TurnStats 口径；费用计算依赖
        // 本地费率表不外发，手机端不算钱）；engine/modelId/effort 快照供回答信息卡。
        out.push({
          kind: 'turn_end',
          id: raw.id,
          turnId: raw.turnId,
          stopReason: raw.stopReason,
          durationMs: raw.durationMs,
          apiDurationMs: raw.apiDurationMs,
          outputDurationMs: raw.outputDurationMs,
          createdAt: raw.createdAt,
          usage: raw.usage
            ? {
                inputTokens: raw.usage.inputTokens,
                outputTokens: raw.usage.outputTokens,
                cachedInputTokens: raw.usage.cachedInputTokens,
                contextUsed: raw.usage.contextUsed,
                apiCalls: raw.usage.apiCalls,
                approx: raw.usage.approx,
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

/** 单行摘要清洗：换行折空格 + 截断（保行首语义在调用侧已保证，这里是兜底）。 */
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
      if (m.kind === 'user' && m.text.trim()) return oneLine(m.text.trimStart().split('\n', 1)[0] ?? '', 120);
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

/** 最新 plan 的 todo 完成度（桌面总控台 PlanBar 数据源同口径）。 */
export function digestPlan(msgs: UnifiedMessage[]): { done: number; total: number } | undefined {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]!;
    if (m.kind === 'plan' && m.entries.length > 0) {
      return { done: m.entries.filter((e) => e.status === 'completed').length, total: m.entries.length };
    }
  }
  return undefined;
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
    themeMode: s.themeMode,
    language: s.language,
    // 桌面窗口关闭行为为桌面独占（手机端无入口）：仍投影只为旧版缓存包不崩。
    closeBehavior: s.closeBehavior,
    defaultPermissionMode: s.defaultPermissionMode,
    defaultPlanMode: s.defaultPlanMode,
    engineOrder: s.engineOrder,
    notifications: s.notifications,
    // 视觉转写为桌面独占配置（手机端无入口）：仍投影 enabled 只为旧版缓存包不崩。
    vision: { enabled: s.vision.enabled },
    browserUse: { enabled: s.browserUse.enabled, mode: s.browserUse.mode },
    computerUse: s.computerUse,
    computerUseMode: s.computerUseMode,
    dshEnabled: s.dshEnabled,
    autoCompactRatio: s.autoCompactRatio,
    engineTurnTimeoutMin: s.engineTurnTimeoutMin,
    engineDefaults: s.engineDefaults ?? {},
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
    mobileTheme: s.remote?.mobileTheme ?? 'dark',
    mobileLanguage: s.remote?.mobileLanguage ?? 'zh',
    codeCollapseThreshold: s.codeCollapseThreshold ?? 20,
    htmlPreviewEnabled: s.htmlPreviewEnabled ?? true,
    htmlPreviewExternalResources: s.htmlPreviewExternalResources ?? false,
    errorRetry: { enabled: s.errorRetry.enabled, maxAttempts: s.errorRetry.maxAttempts },
    workspaceAutoTrust: s.workspaceAutoTrust,
    terminalScrollback: s.terminalScrollback,
    contextFallbackRules: s.contextFallbackRules ?? [],
    cronParallelConcurrency: s.cronParallelConcurrency ?? 5,
      fullLoadRttMs: s.fullLoadRttMs ?? 200,
    stt,
    // 画面观测能力投影：口令/hash 永不下发，只给 pinSet 布尔与档位。
    screencast: {
      browserEnabled: s.browserUse.enabled,
      computerEnabled: s.computerUse,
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
