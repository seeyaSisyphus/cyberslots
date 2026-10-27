/**
 * RpcHandler — 远程 RPC 方法路由（docs/远程控制实施规格.md §3.4/§3.5/§4.4）。
 *
 * 全部映射既有主进程 API，不发明新业务逻辑；额外做四件事：可见性守卫
 * （requireRemoteSession）、参数校验、session.send 的 nonce 去重、结果投影。
 * 内部异常一律回 -32603（message 不携带堆栈），完整堆栈只进日志。
 */

import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import { isAbsolute, join, normalize, relative, resolve } from 'node:path';
import { stat, writeFile } from 'node:fs/promises';
import { statSync } from 'node:fs';

import { app } from 'electron';

import type { CronRailActResult, SearchHit, SkillProposalSaveFailureCode, SkillProposalSaveResult, SkillProposalStatusResult, WorktreeInspectResult, WorktreeMergeApplyResult, WorktreeMergeFinalizeResult } from '@shared/ipc';
import { isErrorToolResultText, validateProposal } from '@shared/skillProposal';
import { SKILL_TARGET_IDS } from '@shared/extensionRegistry';
import { getSharedSkillService, SkillService } from '../extension/skillService';
import { normalizeExpectedHash, skillProposalStatuses } from '../extension/skillProposalStatus';
import type { AppSettings, ChatSelection, CronRun, CronTask, EngineConfigsSnapshot, EngineId, EngineSwitchHandover, EngineSwitchPlan, GoalControlAction, SessionMeta, SessionUsageCost, SkillTargetId, SubagentApplyStatus, SteerCancelResult, UnifiedMessage, UsageStatsQuery, UsageStatsResult,
  TurnUsageCostRequest,
  WorkflowAgentTranscript,
  TowerInboxView,
  TowerSnapshot,
} from '@shared/types';
import {
  ENGINE_LABELS,
  LEGACY_OMP_RPC_HIDDEN_MODELS_DELTA_KEY,
  coerceEngineId,
} from '@shared/types';
import { engineSupportsGoalLiveEdit } from '@shared/engineCapabilities';
import { collectProviderNames, hiddenModelSlugs } from '@shared/modelCatalog';
import { sanitizeCronTaskId } from '@shared/cronTaskId';
import { inferDeathHypothesis } from '@shared/bootTrace';
import { extractFileChips } from '@shared/fileChips';
import { sanitizeDeviceThresholds } from '@shared/deviceMetrics';
import {
  hiddenModelsChanged,
  isRemoteEventVisible,
  isRemoteVisible,
  pathBaseName,
  pathKey,
  resolveHiddenModelsDeltaPatch,
  sessionProjectKey,
  type EngineInfo,
  type PublicSettings,
  type RemoteCronTask,
  type SettingsWritePatch,
  type RemoteFsListing,
    type RemoteFsTreeResult,
    type RemoteFsResolveResult,
    type RemoteFileContent,
    type RemoteGitStatusResult,
    type RemoteGitBaseContent,
    type RemoteSessionChangeDiff,
    type RemoteSessionChangeEntry,
  type RemoteUndoPreview,
  type RemoteUndoResult,
  type RemoteTerminalOpenResult,
  type RemoteTerminalEntry,
  type RemoteMessage,
  type RemoteTurnUsageCost,
  type RemoteProjectEntry,
  type RemoteQueuedItem,
  type RemoteSteerQueuedResult,
  type RemoteSessionWorkspaceUpdateResult,
  type RemoteWorkspaceCreateResult,
  type RemoteWorkspaceEntry,
  type RemoteMessageBody,
  type SafeSessionMeta,
  type SidechatOpenResult,
  type SessionDigest,
  type SessionSummary,
  type SessionRuntimeView,
  type RemotePushDeviceView,
    type RemoteEngineModelOption,
    type RemoteEngineSettingsCatalog,
    type RemoteSlashItem,
    type WorktreeMergePrecheckRpcResult,
    type WorktreePendingSummary,
    type WorktreeQuickCommitResult,

    type RemoteRaceGroup,
      type RemoteRaceDefaults,
      type RemoteRaceCreateResult,
      type RemoteRaceArtifact,
      type RemoteRaceArtifactKind,
  type WebPushConfig,
  type WebPushPayload,
  type RemoteScreencastSubscribeResult,
  type RemoteScreencastSnapshotResult,
  type RemoteScreencastUnlockResult,
  type RemoteTurnOutlineResult,
} from '@shared/remote';
import { computeFamilyTimestamps } from '@shared/sessionFamily';
import { mergeEngineDefaultsPatch } from '@shared/engineDefaults';
import { mergeRaceSettingsPatch, RACE_ADOPT_STRATEGIES, RACE_PRE_JUDGE_MODES } from '@shared/raceSettings';
import { builtinAgentSwitchEngines, builtinAgentTakeoverEngines, changedSubagentRoleEngines } from '@shared/subagentPresets';
import { subagentCapability } from '@shared/subagentCapabilities';
import { SUBAGENT_APPLY_RPC } from '@shared/subagentApply';
import { SIDECHAT_GUARD, sidechatNeedsGuard } from '@shared/sidechat';
import { sanitizeKimiSubagentModel, type SettingsStore } from '../config/settings';
import { readEngineConfigs } from '../config/engineConfigs';
import { fetchOmpCatalogCached } from '../engine/ompShared/resolveOmp';
import { getPiCatalog } from '../engine/pi/piCatalog';
import type { OpencodeServerHost } from '../engine/opencode/OpencodeServerHost';
import { buildSessionExportContent, exportFormatExtension, safeFileName } from '../engine/sessionExport';
import { assertFsEditAllowed } from '../fs/guard';
import type { DshCatalogService } from '../engine/dsh/DshCatalog';
import type { SessionManager } from '../engine/SessionManager';
import { RemoteQueueAckTimeoutError } from '../engine/session/remoteQueueAckTracker';
import { sharesWorktree, WorktreeError, worktreeService } from '../worktree/WorktreeService';
import { buildCommitPrompt, buildConflictResolutionPrompt } from '@shared/worktreeMergePrompt';
import type { RaceManager } from '../race/RaceManager';
import { isRaceActive, RACER_ROLES, RACE_ROLES, type RaceAdoptStrategy, type RaceCreateRequest, type RaceGroup, type RacePreJudgeMode, type RaceRole, type RaceRoleConfig, type RacerRole } from '@shared/race';
import { raceCommandAllowed, type RaceCommand } from '@shared/raceMachine';
import type { CronService } from '../cron/CronService';
import { normalizeCronHandover } from '../cron/cronHandover';
import { sanitizeCronAgentPreset } from '../cron/CronService';
import { actCronRail, attachCronRail } from '../cron/rail';
import { buildRemoteTurnOutline, sliceRemoteMessages, tailRemoteMessages } from './sessionMessageReads';
import type { NotificationCenter } from '../notify/NotificationCenter';
import { log, writeMobileLogs, type LogData, type RendererLogEntry } from '../log/logger';
import { setMainLang } from '../i18n';
import { UntrustedWorkspaceError, trustService } from '../trust/trustService';
import { DeviceRegistry, RemoteError } from './deviceRegistry';
import type { ApprovalTracker } from './approvalTracker';
import type { RemoteService } from './remoteService';
import type { WebPushService } from './webPushService';
import {
  collectUndoAttachments,
  cronAttachmentLimits,
  mergeAttachmentParams,
  planRemoteAttachments,
  raceAttachmentLimits,
  saveRemoteAttachments,
  sessionAttachmentLimits,
  splitCronAttachments,
  USER_IMAGE_RETURN_MAX_BYTES,
  type AttachmentIngestLimits,
} from './attachmentStore';
import { assertInside, gitBaseContent, gitStatusWithIgnored, listTree, pathExists, readFilePreview, resolveWorkspaceFile, resolveWorkspaceFileInRoots, writeFileChecked } from '../fs/fsService';
import { inlineImageDataUrl, inlineImageMime } from '../engine/attachments';
import { listDirs, listRoots, listStart } from './fsBrowse';
import { DIFF_REMOTE_MAX_CHARS, FS_EDIT_MAX_BYTES, FS_TREE_MAX_ENTRIES, GIT_STATUS_MAX_ENTRIES, IMAGE_INLINE_MAX_BYTES, remoteFsError, remoteFsKey, resolveSessionFs, sessionRootsOf } from './remoteFs';
import { toPublicSettings, toRemoteCronTask, toRemoteMessageBody, toRemoteMessages, toRemoteRaceDefaults, toRemoteWorkspaceEntry, toSafeMeta, toSessionDigest, toSessionSummary } from './settingsProjection';
import { toRemoteRaceGroup, buildRaceContextSeed } from './raceProjection';
import { generateTitle } from '../titleGen';
import type { DirectUsageRecorder } from '../usage/directUsage';
import { getProviderQuotas } from '../usage/providerQuota';
import { queryOmpQuota } from '../usage/ompQuota';
import { listSlashItems } from '../slash/slashService';
import { buildTencentAsrWsUrl, generateTencentVoiceId } from '../stt/tencent/TencentAsrAuth';
import { issueVertexClientToken } from '../stt/vertex/VertexAuth';
import { GEMINI_TRANSCRIBE_LIVE_MODEL, resolveVertexCredentialsPatch, type STTProviderType } from '@shared/stt';
import type { TerminalService } from '../terminal/TerminalService';
import { SCREENCAST_ERR } from './inputUnlock';
import type { ScreencastHub } from './screencastHub';
import { withTimeout } from '../util/async';
const SCOPE = 'remote.rpc';

/** 技能提案保存的结构化失败（手机端据 code 分流文案，不解析文案）。 */
function skillSaveFailure(code: SkillProposalSaveFailureCode, error: string): SkillProposalSaveResult {
  return { ok: false, code, error };
}

/** tool_result 正文的错误前缀判据（与桌面 `IPC.skillProposalSave` 同一防线）：
 *  适配器已把 is_error 映射成 status=failed，这里再挡「status=completed 但正文是错误」
 *  的历史/异形数据 —— 判据本体收口在 @shared/skillProposal（契约 202）。 */

/** device.logs 单帧上限（有界：手机端已自限，这里是信任边界上的兜底）。
 *  注意三处循环都是**先过滤坏帧再计数** —— 先按下标截断会让坏帧占掉配额、
 *  把后面的好帧挤掉。 */
const MAX_DEVICE_LOG_ENTRIES = 100;
const MAX_DEVICE_BOOT_ENTRIES = 8;
const MAX_DEVICE_NAV_ENTRIES = 48;

/** 远程终端 PTY key 前缀：与桌面 tab 的 uuid 隔离；同会话幂等复用同一 PTY。 */
export const REMOTE_TERMINAL_PREFIX = 'remote:';
export function remoteTerminalKey(sessionId: string): string {
  return REMOTE_TERMINAL_PREFIX + sessionId;
}

/** session.send 系 fileAttachments（文件魔法贴路径）上限：单条消息最多引用 20 个文件。 */
const MAX_FILE_ATTACHMENTS = 20;

const RACE_ARTIFACT_KINDS: readonly RemoteRaceArtifactKind[] = ['planA', 'planB', 'planC', 'rebuttalA', 'rebuttalB', 'rebuttalC', 'finalPlan', 'audit', 'preJudgeDetail'];

export interface RpcCtx {
  connId: string;
  deviceId: string;
  deviceName?: string;
  /** 慢调用成因诊断（可选出参）：需要归因的 handler 把阶段耗时/规模写进来，
   *  慢调用时由 RemoteService 打进 `rpc slow` 日志。缺省 undefined —— 不写不收费，
   *  不影响其它 handler。写入约定：只放**低基数**数字/短字符串（便于聚合），
   *  不要塞路径列表或 payload。 */
  diag?: Record<string, unknown>;
}

/** 目录条目 → 模型展示名表（`slug → displayName`）。与 slug 逐字相同的展示名
 *  不投影：手机端的回落本就是原始 slug，多传一份纯冗余（omp 目录里两者相同的
 *  条目实测占比极高）。唯一真源在引擎目录，这里只做形状归一。 */
function modelLabelsFrom(entries: ReadonlyArray<{ slug: string; displayName?: string }>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of entries) {
    if (e.displayName && e.displayName !== e.slug) out[e.slug] = e.displayName;
  }
  return out;
}

/** 会话守卫：存在且满足可见性策略（非 archived/sidechat/race）；隐藏会话按不存在处理。 */
function requireRemoteSession(sessions: SessionManager, sessionId: unknown): SessionMeta {
  if (typeof sessionId !== 'string' || !sessionId) throw new RemoteError(-32602, 'invalid_params');
  const m = sessions.list().find((s) => s.id === sessionId);
  if (!m || !isRemoteVisible(m)) throw new RemoteError(4004, 'session not found');
  return m;
}

/** 会话守卫（sidechat 放行版）：手机 SideChatOverlay 显式按 id 操作分支会话
 *  （sidechat.open 返回的 id 走 send/历史/模型切换），archived/race 仍按不存在
 *  处理。列表类投影（session.list/digests）不用它 —— sidechat 永不进列表。 */
function requireRemoteSessionOrSidechat(sessions: SessionManager, sessionId: unknown): SessionMeta {
  if (typeof sessionId !== 'string' || !sessionId) throw new RemoteError(-32602, 'invalid_params');
  const m = sessions.list().find((s) => s.id === sessionId);
  if (!m || m.archived || m.raceId) throw new RemoteError(4004, 'session not found');
  return m;
}


/** 会话守卫（sidechat + 归档放行版）：读历史/图片/运行时等只读投影用；race 仍拒绝。 */
function requireRemoteSessionOrSidechatAllowArchived(sessions: SessionManager, sessionId: unknown): SessionMeta {
  if (typeof sessionId !== 'string' || !sessionId) throw new RemoteError(-32602, 'invalid_params');
  const m = sessions.list().find((s) => s.id === sessionId);
  if (!m || m.raceId) throw new RemoteError(4004, 'session not found');
  return m;
}

/** 会话守卫（已归档专用）：只允许操作真实处于归档态的普通会话。 */
function requireArchivedRemoteSession(sessions: SessionManager, sessionId: unknown): SessionMeta {
  if (typeof sessionId !== 'string' || !sessionId) throw new RemoteError(-32602, 'invalid_params');
  const m = sessions.list().find((s) => s.id === sessionId);
  if (!m || !m.archived || m.sidechat || m.raceId) throw new RemoteError(4004, 'session not found');
  return m;
}

/**
 * 注意：「closed」在桌面语义里是内部懒挂起标记（forkToEngine 空会话切换 /
 * undo 等场景设置，首次 prompt 自动复活），不是用户可见终态 —— 桌面
 * Composer 对其零特殊处理。远程侧同样按普通可聊状态对待，不再拦截写动作。
 */

function assertNotUndoing(sessions: SessionManager, meta: SessionMeta): void {
  if (sessions.isUndoing(meta.id)) throw new RemoteError(4009, 'undoing');
}

function str(v: unknown, name: string, max = 4096): string {
  if (typeof v !== 'string') throw new RemoteError(-32602, `invalid_params: ${name}`);
  if (v.length > max) throw new RemoteError(-32602, `invalid_params: ${name} too long`);
  return v;
}

/** 发送类文本（session.send / goalSet / enqueue / steerQueued）的长度闸。
 *
 *  **口径：不设产品级字数上限**（2026-09-28 用户裁定「手机端长文输入不限制」）——
 *  旧的 `200_000` 是一道凭空拍出来的业务闸，超限抛 `text too long`，而手机端
 *  `doSend` 的 catch 只认 attachment 关键字，用户看到的是笼统的「发送失败，请重试」，
 *  正文被整条拒收且无从得知原因。
 *
 *  这里保留的**不是产品限制，而是传输层护栏**：host ⇄ relay 的单帧上限是解压后
 *  32MiB（`relayLeg.maxPayload` ⇄ `relay.js` 的 `MAX_PAYLOAD`，两处同口径且由
 *  `relayPayloadLimit.test.ts` 守着）。文本一旦让整帧越过该硬闸，ws 会直接以 1009
 *  断开连接 —— 那是比「干净的 -32602」恶劣得多的失败形态（用户看到掉线而非报错）。
 *
 *  **取值口径**：本值计的是 JS `length`（UTF-16 码元），而帧上限计的是**字节** ——
 *  全中文按 3 字节/码元算，8M 字符 ≈ 24MiB（非 8MB），加上附件 ≤5MB 仍在 32MiB 内
 *  且留有余量。任何人工输入都远低于此，撞上它只可能是异常客户端 —— 此时给一条
 *  明确的 RPC 错误才是正确处置。（病态情形如大量控制字符被 JSON 转义成 `\uXXXX`
 *  可达 6 字节/码元并越过硬闸，但那同样只来自异常客户端，1009 断连可接受。） */
export const MAX_SEND_TEXT_CHARS = 8 * 1024 * 1024;

/** `approval.respond` 的 note（自定义回答/批注原文）上限。
 *
 *  超限**显式拒收**而不是静默 `slice`：批注清单被截断而 UI 报「已发送」，
 *  是「批注丢了但用户不知道」的最隐蔽形态（长计划的多条批注很容易越过此线）。
 *  8000 字符足够容纳数十条锚定批注 + 自由附言。 */
export const MAX_APPROVAL_NOTE_CHARS = 8_000;

/** `race.create` 的 prompt 上限（**有意保留，非遗漏**）：赛马 prompt 会扇出到最多
 *  6 个角色会话（racerA/B/C + judge/builder/auditor），8M × 6 的引擎上下文与落盘
 *  放大不可接受；且赛马发令面板不属用户所说的「长文输入」场景。 */
const RACE_PROMPT_MAX_CHARS = 50_000;

/** 可选字符串参数（信任边界口径）：非字符串/超长/空串一律当没传，不抛错。 */
function optStr(v: unknown, max = 256): string | undefined {
  return typeof v === 'string' && v && v.length <= max ? v : undefined;
}

/** 切引擎交接口径的入参消毒（信任边界：非法形状忽略为 undefined = 缺省全量档，
 *  绝不因脏入参抛错；`turns` 参数已随 recent 档一并删除，来什么都不看）。 */
function parseHandover(v: unknown): EngineSwitchHandover | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  if (o.mode === 'full') return { mode: 'full' };
  // keep-prose 无参数：取舍由主进程按预检窗内算（同一个 serializeHistoryFitted），
  // 手机端只管选档 —— 让入参带切点等于把「框里说的」和「真正带的」劈成两个数。
  if (o.mode === 'keep-prose') return { mode: 'keep-prose' };
  // **旧客户端的 `{mode:'recent'}`**（该档已于 2026-09-27 删除）：回落 **keep-prose**
  // 而非 undefined —— 两者都是有损档，而 keep-prose 的信息保留**严格优于** recent
  //（正文全留、只裁早期工具输出），故旧手机端切超窗会话不会硬性失败，且拿到的比原来多。
  // 形状残缺（`{mode:'recent'}` 不带 turns / turns 非数）**同样**回落 keep-prose：
  // mode 一栏已是「我要的不是全量档」的明确意图，回落到 full 反而会在 over 档被闸门
  // 拒掉整次切换（旧客户端切不了引擎），而 keep-prose 既满足该意图又比它要的更多。
  // **其余未知形状仍回落 undefined**（= 缺省全量档）：脏入参不得从「静默无损」变成
  //「静默有损」（见方案 §7 主要-3）。
  if (o.mode === 'recent') return { mode: 'keep-prose' };
  return undefined;
}

/** cron 任务自动换引擎的交接口径（CronTask.handover，与上面切引擎的
 *  EngineSwitchHandover **值域不同**：这里是 'auto' | 'full-or-fail'；历史 `{recent:N}`
 *  已删除，归一为 auto）。
 *  归一化实现收在 `cron/cronHandover.normalizeCronHandover` —— 桌面 IPC 直通路径
 *  也要夹同一份边界，两处各写一份必然漂移；此处只做转发（取 `.value`，信任边界
 *  不关心 legacy 留痕 —— 那条日志由落库侧 CronService 统一打）。 */
function parseCronHandover(v: unknown): CronTask['handover'] {
  return normalizeCronHandover(v).value;
}

/** 终端行列参数：合法（有限整数 1..500）则返回，非法/缺省返回 undefined 由调用方兜底。 */
function termDim(v: unknown): number | undefined {
  if (typeof v !== 'number' || !Number.isFinite(v)) return undefined;
  const n = Math.floor(v);
  return n >= 1 && n <= 500 ? n : undefined;
}

const NONCE_RE = /^[A-Za-z0-9_-]{8,64}$/;

const REMOTE_ENGINE_IDS = Object.keys(ENGINE_LABELS) as EngineId[];

/** 手机端可修改的公开设置白名单消毒。只允许改 PublicSettings 投影出来的字段，
 *  且嵌套对象必须与当前值合并，避免把 vision.apiKey / browserUse 内部字段冲掉。
 *
 *  返回值是 `SettingsWritePatch`：除最终设置值外，还可能携带 `*Delta` **命令字段**
 *  （此处只校验形状、原样透传，由调用方 `resolveHiddenModelsDeltaPatch` 对权威当前值
 *  合并成最终数组并剥离）。 */
export function sanitizeRemotePublicPatch(raw: unknown, current: AppSettings): SettingsWritePatch | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const p = raw as Record<string, unknown>;
  const patch: SettingsWritePatch = {};

  if (p.language !== undefined) {
    if (p.language === 'zh' || p.language === 'en') patch.language = p.language;
  }
  if (p.themeMode !== undefined) {
    if (p.themeMode === 'light' || p.themeMode === 'white' || p.themeMode === 'dark' || p.themeMode === 'system') patch.themeMode = p.themeMode;
  }
  if (p.closeBehavior !== undefined) {
    if (p.closeBehavior === 'quit' || p.closeBehavior === 'tray') patch.closeBehavior = p.closeBehavior;
  }
  if (p.defaultPermissionMode !== undefined) {
    if (p.defaultPermissionMode === 'default' || p.defaultPermissionMode === 'auto' || p.defaultPermissionMode === 'yolo') {
      patch.defaultPermissionMode = p.defaultPermissionMode;
    }
  }
  if (p.defaultPlanMode !== undefined) {
    if (typeof p.defaultPlanMode === 'boolean') patch.defaultPlanMode = p.defaultPlanMode;
  }
  if (p.engineOrder !== undefined) {
    if (Array.isArray(p.engineOrder)) {
      const order = [
        ...new Set(
          p.engineOrder.filter((x): x is EngineId => typeof x === 'string' && (REMOTE_ENGINE_IDS as string[]).includes(x)),
        ),
      ];
      for (const id of REMOTE_ENGINE_IDS) {
        if (!order.includes(id)) order.push(id);
      }
      patch.engineOrder = order;
    }
  }
  if (p.notifications !== undefined) {
    if (p.notifications && typeof p.notifications === 'object' && !Array.isArray(p.notifications)) {
      const n = p.notifications as Record<string, unknown>;
      const cur = current.notifications;
      patch.notifications = {
        taskComplete: typeof n.taskComplete === 'boolean' ? n.taskComplete : cur.taskComplete,
        question: typeof n.question === 'boolean' ? n.question : cur.question,
        error: typeof n.error === 'boolean' ? n.error : cur.error,
      };
    }
  }
  if (p.vision !== undefined) {
    if (p.vision && typeof p.vision === 'object' && !Array.isArray(p.vision)) {
      const v = p.vision as Record<string, unknown>;
      patch.vision = {
        ...current.vision,
        enabled: typeof v.enabled === 'boolean' ? v.enabled : current.vision.enabled,
      };
    }
  }
  if (p.browserUse !== undefined) {
    if (p.browserUse && typeof p.browserUse === 'object' && !Array.isArray(p.browserUse)) {
      const b = p.browserUse as Record<string, unknown>;
      const cur = current.browserUse;
      patch.browserUse = {
        ...cur,
        enabled: typeof b.enabled === 'boolean' ? b.enabled : cur.enabled,
        mode: b.mode === 'managed' || b.mode === 'everyday' || b.mode === 'builtin' ? b.mode : cur.mode,
      };
    }
  }
  if (p.computerUse !== undefined) {
    if (typeof p.computerUse === 'boolean') patch.computerUse = p.computerUse;
  }
  if (p.computerUseMode !== undefined) {
    if (p.computerUseMode === 'foreground' || p.computerUseMode === 'background') patch.computerUseMode = p.computerUseMode;
  }
    if (p.fullLoadRttMs !== undefined) {
      if (typeof p.fullLoadRttMs === 'number' && Number.isFinite(p.fullLoadRttMs)) {
        patch.fullLoadRttMs = Math.max(50, Math.min(2000, Math.round(p.fullLoadRttMs)));
      }
    }
  if (p.engineTurnTimeoutMin !== undefined) {
    if (typeof p.engineTurnTimeoutMin === 'number' && Number.isFinite(p.engineTurnTimeoutMin)) {
      patch.engineTurnTimeoutMin = Math.max(0, Math.min(720, Math.round(p.engineTurnTimeoutMin)));
    }
  }
  if (p.cronParallelConcurrency !== undefined) {
    if (typeof p.cronParallelConcurrency === 'number' && Number.isFinite(p.cronParallelConcurrency)) {
      patch.cronParallelConcurrency = Math.max(1, Math.min(20, Math.round(p.cronParallelConcurrency)));
    }
  }
  if (p.deviceMonitor !== undefined) {
    if (p.deviceMonitor && typeof p.deviceMonitor === 'object' && !Array.isArray(p.deviceMonitor)) {
      const dm = p.deviceMonitor as Record<string, unknown>;
      const cur = current.deviceMonitor;
      patch.deviceMonitor = sanitizeDeviceThresholds(
        {
          thresholdPercent: dm.thresholdPercent !== undefined ? dm.thresholdPercent : cur.thresholdPercent,
          minDurationSec: dm.minDurationSec !== undefined ? dm.minDurationSec : cur.minDurationSec,
        },
        // 本次输入非法时保留用户原值，而不是静默重置为编译期默认。
        cur,
      );
    }
  }

  // 手机端首选主题/语言存在 settings.remote 下：整对象合并写回（sanitizeRemoteSettings
  //  保留 hostSecretEncrypted/devices 等既有字段，不会因这次写丢配对信息）。
  // 手机端存在即说明本机已启用远程（配对必有 remote 记录）；缺失时跳过这两个偏好。
  if ((p.mobileTheme !== undefined || p.mobileLanguage !== undefined) && current.remote) {
    const nextRemote: NonNullable<AppSettings['remote']> = { ...current.remote };
    let touched = false;
    if (p.mobileTheme === 'dark' || p.mobileTheme === 'light' || p.mobileTheme === 'system') {
      nextRemote.mobileTheme = p.mobileTheme;
      touched = true;
    }
    if (p.mobileLanguage === 'zh' || p.mobileLanguage === 'en' || p.mobileLanguage === 'auto') {
      nextRemote.mobileLanguage = p.mobileLanguage;
      touched = true;
    }
    // 非法值一律不写（避免无意义回写）。
    if (touched) patch.remote = nextRemote;
  }
  if (p.displayCurrency !== undefined) {
    if (p.displayCurrency === 'usd' || p.displayCurrency === 'cny') patch.displayCurrency = p.displayCurrency;
  }
  if (p.cnyRate !== undefined) {
    if (typeof p.cnyRate === 'number' && Number.isFinite(p.cnyRate)) {
      patch.cnyRate = Math.max(1, Math.min(20, Math.round(p.cnyRate * 10000) / 10000));
    }
  }
  if (p.codeCollapseThreshold !== undefined) {
    if (typeof p.codeCollapseThreshold === 'number' && Number.isFinite(p.codeCollapseThreshold)) {
      patch.codeCollapseThreshold = Math.max(0, Math.min(200, Math.round(p.codeCollapseThreshold)));
    }
  }
  if (p.workspaceAutoTrust !== undefined) {
    if (typeof p.workspaceAutoTrust === 'boolean') patch.workspaceAutoTrust = p.workspaceAutoTrust;
  }
  if (p.htmlPreviewEnabled !== undefined) {
    if (typeof p.htmlPreviewEnabled === 'boolean') patch.htmlPreviewEnabled = p.htmlPreviewEnabled;
  }
  if (p.htmlPreviewExternalResources !== undefined) {
    if (typeof p.htmlPreviewExternalResources === 'boolean') {
      patch.htmlPreviewExternalResources = p.htmlPreviewExternalResources;
    }
  }
  if (p.errorRetry !== undefined) {
    if (p.errorRetry && typeof p.errorRetry === 'object' && !Array.isArray(p.errorRetry)) {
      const r = p.errorRetry as Record<string, unknown>;
      // 局部更新：只放行开关与次数，退避/抖动继续沿用桌面侧已调好的值。
      const next = { ...current.errorRetry };
      if (typeof r.enabled === 'boolean') next.enabled = r.enabled;
      if (typeof r.maxAttempts === 'number' && Number.isFinite(r.maxAttempts)) {
        next.maxAttempts = Math.max(1, Math.min(10, Math.round(r.maxAttempts)));
      }
      patch.errorRetry = next;
    }
  }
  if (p.engineDefaults !== undefined) {
    // 语义在 shared/engineDefaults 单点维护：未提供的字段保持原值，
    // 显式空值（'' / null / 纯空白）删除该字段 = 回落引擎自身默认。
    // 手机端曾用 undefined 表达「跟随引擎默认」，经 JSON 序列化丢键后
    // 被当作「未提供」→ 保留旧值，用户侧表现为「改了又弹回去」。
    patch.engineDefaults = mergeEngineDefaultsPatch(current.engineDefaults, p.engineDefaults);
  }
  if (p.race !== undefined) {
    const race = mergeRaceSettingsPatch(current.race, p.race);
    if (!race) return null;
    patch.race = race;
  }
  if (p.kimiSubagentModel !== undefined) {
    const raw = p.kimiSubagentModel;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const cfg = raw as Record<string, unknown>;
    // model 必填；force 缺省按 false（与共享 sanitizeKimiSubagentModel 的归一口径一致，
    // 未来非手机客户端只发 {model} 时不整包拒绝），但 force 类型非法仍拒绝。
    if (typeof cfg.model !== 'string' || (cfg.force !== undefined && typeof cfg.force !== 'boolean')) return null;
    const next = sanitizeKimiSubagentModel(cfg);
    if (!next) return null;
    patch.kimiSubagentModel = next;
  }
  if (p.builtinAgentTakeovers !== undefined) {
    // 同名接管键集：形状校验同开关集；逐键合法性（必须是台账登记过 takeover 的键）
    // 的唯一真源仍是 SettingsStore.set → sanitizeBuiltinAgentTakeovers。
    if (!Array.isArray(p.builtinAgentTakeovers) || p.builtinAgentTakeovers.some((v) => typeof v !== 'string')) return null;
    patch.builtinAgentTakeovers = p.builtinAgentTakeovers as string[];
  }
  if (p.builtinAgentSwitches !== undefined) {
    // 引擎内置代理开关（进程级 env 注入集）：这里只做**形状**校验，逐键合法性/去重的
    // 唯一真源仍是 SettingsStore.set → sanitizeBuiltinAgentSwitches（伪造 env 名在那里被丢）。
    if (!Array.isArray(p.builtinAgentSwitches) || p.builtinAgentSwitches.some((v) => typeof v !== 'string')) return null;
    patch.builtinAgentSwitches = p.builtinAgentSwitches as string[];
  }
  // 模型展示黑名单（opencode / omp）：**逐 slug 增量**写，主进程对权威当前值合并。
  //
  // 为什么不是整表（这是跨端同步正确性的关键，勿改回整表）：用户的动作是「点某一行
  // 的眼睛」，他从未检视数组里另外那几百项；整表写入等于替他没看过的每一项都做断言，
  // 一旦另一端在此期间改了别的 slug，这次整表就把对方静默抹掉 —— 且**两端会一致地
  // 显示错误结果**（主进程权威、两端都忠实投影），任何「比对两端快照」的验收都抓不到。
  // 整表还必然夹带**派生元素**：桌面 `ModelVisibility.persist()` 会拿本地目录对整个
  // 全局数组做「清理不在目录里的残留」，而本地目录可以是残缺的
  //（`loadOpencodeCatalog` 把失败也缓存成 `{models: []}`，chatStore.ts:1581）——
  // 目录一缺，别人隐藏的模型就被顺手 GC 掉。增量写不碰没点过的 slug，这条通道从根上不存在。
  //
  // 形状非法 → 整 patch 拒绝（同 builtinAgentSwitches 的「不产生半截写入」口径）。
  // 合并后的空数组如实落 `[]`（不收敛成 undefined）：黑名单是**两态**
  //（「一个都不隐藏」≠「未配置」），收敛成 undefined 会让「全部显示」变成静默 no-op
  //（`SettingsStore.set` 的 `{...get(), ...clean}` 会保留旧值）。这与相邻
  // `sanitizeBuiltinAgentSwitches` 的 `out.length ? out : undefined` 惯例**刻意相反** ——
  // 那边 undefined 与 `[]` 等价（都不注入 env），不可照抄。
  // 形状校验：delta 必须是 `{add?: string[], remove?: string[]}`。
  // **不在这里合并** —— 合并真源是 @shared/remote 的 `resolveHiddenModelsDeltaPatch`
  //（与桌面 IPC.settingsSet 同一份实现），由调用方对**权威当前值**应用；
  // sanitize 里看不到「合并基准」，预合并一次会让两处实现分叉。
  for (const key of ['opencodeHiddenModelsDelta', 'ompHiddenModelsDelta'] as const) {
    // 退役 id 兼容：旧手机端仍发 `ompRpcHiddenModelsDelta` → 就地归一。
    const raw = p[key] ?? (key === 'ompHiddenModelsDelta' ? p[LEGACY_OMP_RPC_HIDDEN_MODELS_DELTA_KEY] : undefined);
    if (raw === undefined) continue;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const d = raw as Record<string, unknown>;
    for (const side of ['add', 'remove'] as const) {
      const v = d[side];
      if (v === undefined) continue;
      if (!Array.isArray(v) || v.some((s) => typeof s !== 'string')) return null;
    }
    // 形状合法 → 原样透传命令字段（值域裁剪与合并由 resolveHiddenModelsDeltaPatch 做）。
    patch[key] = d as never;
  }
  if (p.subagentRoles !== undefined) {
    // 只做类型粗筛：逐引擎合并的唯一真源在 SettingsStore.set（mergeSubagentRolesPatch）。
    // 这里**绝不能**再预合并一次——「清空某引擎」是用删键表达的，预合并的结果再进
    // set 的第二遍合并会被当成「未提供」，被删的引擎当场复活（手机端把最后一个覆盖
    // 改回「跟随引擎默认」时下拉弹回旧值的根因）。
    if (!p.subagentRoles || typeof p.subagentRoles !== 'object' || Array.isArray(p.subagentRoles)) return null;
    patch.subagentRoles = p.subagentRoles as AppSettings['subagentRoles'];
  }
  if (p.stt !== undefined) {
    if (p.stt && typeof p.stt === 'object' && !Array.isArray(p.stt)) {
      const rawStt = p.stt as Record<string, unknown>;
      const curStt = current.stt;
      const curTencent = curStt?.tencentAsr;
      const curVertex = curStt?.vertex;

      let nextTencent = curTencent;
      if (rawStt.tencentAsr && typeof rawStt.tencentAsr === 'object' && !Array.isArray(rawStt.tencentAsr)) {
        const t = rawStt.tencentAsr as Record<string, unknown>;
        nextTencent = {
          secretId: typeof t.secretId === 'string' ? t.secretId.trim() : (curTencent?.secretId ?? ''),
          secretKey: typeof t.secretKey === 'string' && t.secretKey.trim().length > 0 ? t.secretKey : (curTencent?.secretKey ?? ''),
          appId: typeof t.appId === 'string' ? t.appId.trim() : curTencent?.appId,
          engineModelType: typeof t.engineModelType === 'string' && t.engineModelType.trim() ? t.engineModelType.trim() : (curTencent?.engineModelType ?? '16k_zh'),
          voiceFormat: typeof t.voiceFormat === 'number' ? t.voiceFormat : (curTencent?.voiceFormat ?? 1),
          filterDirty: typeof t.filterDirty === 'number' ? t.filterDirty : (curTencent?.filterDirty ?? 0),
          filterModal: typeof t.filterModal === 'number' ? t.filterModal : (curTencent?.filterModal ?? 0),
          filterPunc: typeof t.filterPunc === 'number' ? t.filterPunc : (curTencent?.filterPunc ?? 0),
          convertNumMode: typeof t.convertNumMode === 'number' ? t.convertNumMode : (curTencent?.convertNumMode ?? 1),
          hotwordId: typeof t.hotwordId === 'string' ? t.hotwordId.trim() : curTencent?.hotwordId,
          customizationId: typeof t.customizationId === 'string' ? t.customizationId.trim() : curTencent?.customizationId,
        };
      }

      // Vertex 凭据：与腾讯云同口径——私钥传空串表示「保留原有」，绝不因手机端
      // 未回传私钥（它本来就看不到）而把已配置的凭据清空。
      // 拆解/归一化的单一实现在 @shared/stt（与桌面 sanitize 同口径）。
      let nextVertex = curVertex;
      if (rawStt.vertex && typeof rawStt.vertex === 'object' && !Array.isArray(rawStt.vertex)) {
        const resolved = resolveVertexCredentialsPatch(rawStt.vertex as Record<string, unknown>, curVertex);
        if (resolved) nextVertex = resolved;
      }

      const rawProvider = rawStt.provider;
      const provider: STTProviderType =
        rawProvider === 'tencent-asr' || rawProvider === 'gemini-vertex'
          ? rawProvider
          : (curStt?.provider ?? 'tencent-asr');

      patch.stt = {
        enabled: typeof rawStt.enabled === 'boolean' ? rawStt.enabled : (curStt?.enabled ?? false),
        provider,
        languageCodes: Array.isArray(rawStt.languageCodes)
          ? rawStt.languageCodes.filter((c): c is string => typeof c === 'string' && c.trim().length > 0).map((c) => c.trim())
          : (curStt?.languageCodes ?? []),
        customVocabulary: Array.isArray(rawStt.customVocabulary)
          ? rawStt.customVocabulary
              .filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
              .map((c) => c.trim())
              .slice(0, 1000)
          : (curStt?.customVocabulary ?? []),
        ...(nextVertex ? { vertex: nextVertex } : {}),
        ...(nextTencent ? { tencentAsr: nextTencent } : {}),
      };
    }
  }


  return patch;
}


/** 远程思考档水合兜底（与桌面 effort.ts / RemoteService.fallbackThinking 同口径）。 */
const CODEX_EFFORTS = ['low', 'medium', 'high', 'xhigh'];
const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/** 模型展示名取自**引擎目录**的引擎（`models.labels` 投影的来源）。
 *  Record 形状而非数组：新引擎接入时必须显式表态「展示名从哪来」，漏填编译不过。
 *  kimi 不在列 —— 它的模型列表来自 providers 快照，alias 即展示名；
 *  claude 也不在列 —— 它走别名映射（同步读 env，不经目录水合）。 */
const CATALOG_LABEL_ENGINES: Record<EngineId, boolean> = {
  kimi: false,
  codex: true,
  opencode: true,
  // omp 的模型目录来自 `fetchOmpCatalogCached` → 展示名同源可得。
  'omp': true,
  antigravity: false,
  claude: false,
  dsh: true,
  // Pi 的模型目录来自活会话的 `get_available_models`（进程级缓存 `getPiCatalog`）——
  // 展示名（`Model.name`）同源可得。
  pi: true,
};

interface SendInFlightEntry {
  promise: Promise<{ accepted: true; messageId: string }>;
}
/** 同 nonce 重试去重键必须含 deviceId 与 sessionId。 */
const sendInFlight = new Map<string, SendInFlightEntry>();
const SEND_DEDUPE_TTL_MS = 120_000;
/** goal 提交的同 nonce 去重（独立于 send：同 nonce 语义各管各的通道）。 */
const goalInFlight = new Map<string, SendInFlightEntry>();

/** 引擎目录快照缓存（engine.listAvailable）。SWR 口径：
 *  - 新鲜窗口（60s）内直接命中；
 *  - 过期也**立即返回旧值**并单飞后台重探 —— 探测是 spawn CLI 的秒级重操作
 *    （kimi/codex --version + 各引擎快照读取，Windows 上尤慢），手机「新建
 *    对话」每次打开都现探会卡数秒；可用性属弱一致数据，旧值无害。
 *  - force=true 才绕过缓存同步等全新结果。 */
const ENGINES_SNAP_FRESH_MS = 60_000;
let enginesCache: { at: number; snap: EngineConfigsSnapshot } | null = null;
let enginesLoading: Promise<EngineConfigsSnapshot> | null = null;

/** 手机端引擎目录整包缓存（engine.settingsCatalog）。目录探测要 spawn omp CLI +
 *  走 opencode serve / dsh server 代理，单次实测 4–46s；设置页每次进入「引擎」分类
 *  都会拉一次，缓存后重复调用（切引擎 chip、重进设置页）秒回。
 *  新鲜窗口内直接命中，过期重探；force=true 绕过（显式刷新入口）。
 *  refresh=true 只绕本缓存（不向各段传播 force）—— 手机端「重试」按钮用。 */
const ENGINE_CATALOG_FRESH_MS = 60_000;
let engineCatalogCache: { at: number; data: RemoteEngineSettingsCatalog } | null = null;
let engineCatalogLoading: Promise<RemoteEngineSettingsCatalog> | null = null;

/** 作废聚合目录缓存（模块级，故导出为函数供**两条写入路径**调用：手机 RPC
 *  `settings.update` 与桌面 `IPC.settingsSet`）。
 *
 *  为什么必须：`visibility.rows` 与 `models` 都随隐藏黑名单变化，而缓存 TTL 是 60s。
 *  一端刚隐藏一个模型、另一端立刻拉目录会命中旧缓存 → 看到改动前的目录，用户侧表现为
 *  「开关点了没反应 / 列表不更新」。目录探测本身是秒级重操作，故这里只作废、不预热。
 *
 *  **世代号**（不只是置空）：置空只管「已有缓存」，管不住**在途加载** —— 在途那份 build
 *  读的是作废前的 settings，落地时若只看「缓存为空」就会把旧目录重新装回去、还白拿
 *  60s TTL（用户隐藏后整整一分钟看不到变化）。世代号让在途结果自知过期、拒绝装缓存。 */
let engineCatalogGeneration = 0;
/** 在途那次 build 所属的世代（与 `engineCatalogLoading` 同生命周期）。
 *  合流前必须比对：作废后仍合流会把过期目录当成本次结果交出去。 */
let engineCatalogLoadingGen = -1;
/** build 序号：refresh 会新开一次 build；旧 build 后落地时不得回写缓存（否则
 *  用户显式重试拿到的新目录会被更早的旧结果覆盖）。 */
let engineCatalogLoadSeq = 0;

export function invalidateEngineSettingsCatalog(): void {
  engineCatalogGeneration += 1;
  engineCatalogCache = null;
}

/** 单引擎目录段的**硬预算** —— 聚合目录是「快照式」的：当下拿得到什么就给什么，
 *  绝不为了等一个慢段/挂段把整包扣住。
 *
 *  为什么必须有这层（线上实证，本机主进程日志全量聚合）：
 *  - dsh 段 `DshCatalogService.get()` 首行 `await host.ensure()`，就绪上限 75s、
 *    失败要等子进程 exit 才 reject（健康冷启动 p50 23.8s / max 39.7s；失败
 *    spawn→exit p50 12.9s / max 80.4s）。整包曾因此被扣到 57.6s / 64.4s / 75.5s。
 *  - opencode 段 `getCatalog()` 同样 `await ensure()`，其就绪上限 30s
 *    （健康 spawn→ready p50 2.4s / max 15.5s）。
 *  - 而 `engine.settingsCatalog` 的 54 次调用里 p50 = 1ms（缓存命中）：这个 RPC
 *    正常态是**瞬时**的，被单段拖到分钟级完全不可接受。
 *
 * 取值依据：
 *  - DSH 5s：只覆盖「dsh 服务已在跑（ensure 立即返回）时的本地目录 RPC」——
 *    实测暖路径（ready → 目录拉取）n=16 全部 ≤0.1s，5s 有 50 倍余量。冷启动
 *    （p50 23.8s）一律不等，改由其就绪后的**自愈作废**兜（见 engineSettingsCatalog）。
 *    调大这个常量只会让每次调用都多等，不会提高 dsh 段的命中率 —— 除非实测
 *    暖路径 p90 逼近 5s（届时按日志里的 'model catalog fetched' 分位回调）。
 *  - OPENCODE 15s：其自身 HTTP 拉取超时是 12s（OpencodeServerHost.getCatalog），
 *    15s 覆盖正常路径，同时把「挂住不退出」从 30s 收到 15s。
 *  - omp 不加包装：fetchOmpCatalog 内部已有 15s 硬超时且**恒 resolve**
 *    （超时也返回 {models:[], error}），已是硬上界；再包一层是冗余。 */
export const DSH_CATALOG_BUDGET_MS = 5_000;
export const OPENCODE_CATALOG_BUDGET_MS = 15_000;

/** 三段引擎目录的公共形状（三个数据源都把失败编码为 resolve 的 `error` 字段，
 *  成功则给 `models`）。只取自愈判据用得到的两个字段，避免为此 import 三套目录类型。 */
type SegmentCatalog = { models: ReadonlyArray<unknown>; error?: string };

/** 段级结算：超预算/失败/段缺失一律收敛为 null（= 本次没有该段），绝不向上抛。
 *  被放弃的原 promise 仍会在后台跑完并落各自的进程级缓存（三段都写在**内层**
 *  promise 上），这正是「自愈作废」的前提。 */
function settleSegment<T>(p: Promise<T>, budgetMs: number, label: string): Promise<T | null> {
  const settled = budgetMs > 0 ? withTimeout(p, budgetMs, `${label} 目录探测超预算`) : p;
  return settled.catch(() => null);
}

/** 未选具体模型时的引擎级兜底思考档位 —— 与桌面 race/modelCatalogs.effortOptions
 *  同口径：codex/omp/claude 有引擎级兜底；kimi/opencode/dsh 必须由所选模型的声明
 *  决定（无声明 = 控件禁用）；antigravity 档位取决于具体模型 slug，不兜底。
 *  手机端缺这层兜底时「默认模型保持跟随」就永远改不了思考深度。 */
/** Pi 的档位值域是模型相关的，且目录只在活会话启动后才可得 —— 未就绪时返回空
 *  （手机端隐藏选择器/「跟随引擎」），不展示模型未必支持的七档超集。 */
function defaultEffortsFor(engine: EngineId): string[] {
  if (engine === 'pi') return [];
  if (engine === 'codex') return ['low', 'medium', 'high', 'xhigh'];
  if (engine === 'claude') return ['low', 'medium', 'high', 'xhigh', 'max'];
  if (engine === 'omp') return ['off', 'auto'];
  return [];
}

function availabilityFromSnap(snap: EngineConfigsSnapshot): Record<EngineId, boolean> {
  // 与渲染层 chatStore.applySnapshot 同口径：opencode/omp/antigravity/claude 真实探测，
  // kimi/codex 用配置存在性近似；dsh 只认安装态（引擎默认启用，无总开关）。
  return {
    kimi: snap.kimi.exists,
    codex: snap.codex.exists,
    opencode: snap.opencode.installed,
    'omp': snap['omp'].installed,
    antigravity: snap.antigravity.installed,
    claude: snap.claude.installed,
    dsh: snap.dsh.installed,
    pi: snap.pi.installed,
  };
}

/** 单飞重探：并发调用共享同一 Promise（失败同样传播，调用方各自兜）；
 *  完成/失败都清在途标记。 */
function startEngineSnapLoad(settings: SettingsStore): Promise<EngineConfigsSnapshot> {
  if (enginesLoading) return enginesLoading;
  const opts = {
    claudeCliPath: settings.get().claudeCliPath,
    dshCliPath: settings.get().dshCliPath,
    dshSourceDir: settings.get().dshSourceDir,
    piCliPath: settings.get().piCliPath,
  };
  const p = readEngineConfigs(opts).then((snap) => {
    enginesCache = { at: Date.now(), snap };
    return snap;
  });
  const chained = p.finally(() => {
    enginesLoading = null;
  });
  enginesLoading = chained;
  return chained;
}

async function loadEngineSnap(force: boolean, settings: SettingsStore): Promise<EngineConfigsSnapshot> {
  // 强制刷新或首次：同步等一轮探测（单飞合并并发）。
  if (force || !enginesCache) return startEngineSnapLoad(settings);
  // 新鲜窗口内直接命中。
  if (Date.now() - enginesCache.at < ENGINES_SNAP_FRESH_MS) return enginesCache.snap;
  // 过期：立即回旧值，后台单飞刷新供下次使用（失败静默，保留旧缓存）。
  void startEngineSnapLoad(settings).catch(() => undefined);
  return enginesCache.snap;
}

export class RpcHandler {
  constructor(
    private readonly deps: {
      settings: SettingsStore;
      sessions: SessionManager;
      notifications: NotificationCenter;
      cron: CronService;
      registry: DeviceRegistry;
      tracker: ApprovalTracker;
      service: RemoteService;
      webPush: WebPushService;
      /** 可选：AI 标题生成的用量记账（缺省 = 跳过 AI 档，只落截取式标题）。 */
      directUsage?: DirectUsageRecorder;
      /** 可选：远程终端 PTY 后端（缺省 = terminal.* 方法回 terminal_unavailable）。 */
      terminal?: TerminalService;
      /** 可选：归档拦截要查宿主会话名下有无进行中赛马（同桌面口径）。 */
      race?: RaceManager;
        /** 可选：引擎设置页模型目录（opencode / dsh 需要）。 */
        opencodeHost?: OpencodeServerHost;
        dshCatalog?: DshCatalogService;
        /** 画面观测/接管枢纽（缺省 = screencast.* 回 screencast_unavailable）。 */
        hub?: ScreencastHub;
        /** 可选：公开设置变更后的通知（主进程 → 桌面渲染层跟手）。 */
        onSettingsChanged?: (settings: AppSettings) => void;
        /** 可选：技能管理器（skill.proposalSave/status 与桌面 IPC 共用同一入口）。
         *  缺省时回落到 getSharedSkillService(settings) 的同一单例（串行保存队列 +
         *  回执 ledger 的唯一性由它承载）；桌面主进程正常路径应注入该单例。 */
        skillService?: SkillService;
    },
  ) {}

  /** engine.listAvailable 数据源（remoteService 转发用）。 */
  async engineList(force: boolean): Promise<EngineInfo[]> {
    const snap = await loadEngineSnap(force, this.deps.settings);
    const avail = availabilityFromSnap(snap);
    const order = this.deps.settings.get().engineOrder;
    return order.map((id) => ({ id, label: ENGINE_LABELS[id], available: avail[id] }));
  }

  /** engine.settingsCatalog — 手机端引擎设置页的模型/思考深度目录。
   *  整包缓存 + 单飞：目录探测是秒级～数十秒的重操作，重复调用（切引擎 chip、
   *  重进设置页）必须秒回；force=true 才重探。
   *  refresh=true 只绕**本聚合缓存**（不向各段传播 force）—— 手机端「重试」按钮用：
   *  段级失败（如 dsh 启动失败）时若仍走缓存，60s 内重试永远得到同一份缺段目录。
   *  refresh 会透传给 opencode 段（跳过 host 对未就绪目录的 10s 重拉节流），但
   *  **不传播 force**：opencode 段的 force 语义是「杀掉 serve 进程再拉」，一个
   *  重试按钮不该顺手结束在途回合。 */
  async engineSettingsCatalog(force: boolean, ctx?: RpcCtx, refresh = false): Promise<RemoteEngineSettingsCatalog> {
    if (!force && !refresh && engineCatalogCache && Date.now() - engineCatalogCache.at < ENGINE_CATALOG_FRESH_MS) {
      if (ctx) ctx.diag = { cache: 'hit', ageMs: Date.now() - engineCatalogCache.at };
      return engineCatalogCache.data;
    }
    if (!force && !refresh && engineCatalogLoading && engineCatalogLoadingGen === engineCatalogGeneration) {
      // 与另一次加载合流：耗时含「等前一次」的时间，必须标明，否则会误判成本次加载慢。
      // **世代号必须比对**：作废后（隐藏黑名单变更）在途那份读的是旧 settings，
      // 合流等于把过期目录当作本次结果交给调用方 —— 手机端会看到「刚隐藏的模型还在」。
      // 世代不符就不合流，往下走新开一次 build。
      if (ctx) ctx.diag = { cache: 'coalesced' };
      return engineCatalogLoading;
    }
    const t0 = Date.now();
    // 世代号：作废（隐藏黑名单变更）可能发生在本次 build 的 await 期间。在途这份读的是
    // 作废前的 settings，落地时若只看「缓存为空」就会把旧目录重新装回去、白拿 60s TTL。
    const gen = engineCatalogGeneration;
    const loadSeq = ++engineCatalogLoadSeq;
    const load = this.buildEngineSettingsCatalog(force, refresh).then(({ data, pending }) => {
      // 作废竞态守卫：加载期间黑名单变过 → 这份目录已过期，不装缓存（下次调用重探）。
      // 仍把 data 返回给本次调用方（它已经等到了，给旧值好过给错误）。
      if (gen !== engineCatalogGeneration) return data;
      // 被更新的 refresh/force build 超越：本次结果不写缓存（调用方仍拿到自己的 data）。
      if (loadSeq !== engineCatalogLoadSeq) return data;
      engineCatalogCache = { at: Date.now(), data };
      // ── 自愈：被预算放弃的段在后台跑完后，若它**确实拿到了可用目录**，就作废
      //    本聚合缓存，让下一次调用即刻补上该段（不必等 60s 新鲜窗口过期）。
      //    判据必须看**落地值**而不是「有没有 resolve」：dsh/opencode/omp 三个数据源
      //    都把失败编码为 resolve 的 `{models:[], error}`（不是 reject），若按
      //    resolve 就作废，则 dsh 持续慢失败（其 dshRpc 超时 12s > 5s 预算）时
      //    缓存会被反复作废、每次调用都重付预算 —— 比不加这层更糟。
      //    身份守卫：只作废「仍是本次那一份」的缓存，防 force 并发覆写后误清新值。
      for (const p of pending) {
        void p.then(
          (seg) => {
            // 只看「拿到目录」这一个信号：错误值（error 非空）与 reject 一视同仁忽略。
            const usable = !!seg && !seg.error && seg.models.length > 0;
            if (usable && engineCatalogCache?.data === data) engineCatalogCache = null;
          },
          () => undefined,
        );
      }
      return data;
    });
    let tracked: Promise<RemoteEngineSettingsCatalog>;
    tracked = load.finally(() => {
      if (engineCatalogLoading === tracked) {
        engineCatalogLoading = null;
        engineCatalogLoadingGen = -1;
      }
      // 成因：冷加载还是 force 重探、实际构建耗时（含各引擎目录 spawn）。
      // 线上 15.1s 那次就是这条 —— 只有数字没有成因，无法判断该不该加缓存。
      if (ctx) ctx.diag = { cache: 'miss', force, refresh, buildMs: Date.now() - t0 };
    });
    engineCatalogLoading = tracked;
    engineCatalogLoadingGen = gen;
    return tracked;
  }

  /** 构建聚合目录。返回 `{ data, pending }`：`pending` = 被预算放弃的段原 promise，
   *  调用方据此注册「段就绪即作废聚合缓存」的自愈回调。
   *
   *  各段独立预算（见 DSH/OPENCODE_CATALOG_BUDGET_MS）：任一段慢/挂只让自己缺席，
   *  绝不拖住整包。**载荷契约**：段不可得（超预算/失败/段缺失）→ **不下发该键**，
   *  手机端据此区分「确实没有该引擎的目录」与「这次没拿到」（类型本就是 Partial，
   *  无需改线协议）；真实空目录（无 error、models 为空）照常下发，如实表达「确实没有」。 */
  private async buildEngineSettingsCatalog(
    force: boolean,
    refresh = false,
  ): Promise<{ data: RemoteEngineSettingsCatalog; pending: Promise<SegmentCatalog | null>[] }> {
    const snap = await loadEngineSnap(force, this.deps.settings);
    // 三段各自结算：opencode 段此前**没有** .catch，而其 getCatalog 首行 `await
    // ensure()` 在 serve 启动失败/超时（30s）时会 reject → Promise.all 整体 reject
    // → 整个聚合 RPC 报错、目录恒空。这是与 dsh 挂起并列的第二条根因，补 catch 修掉。
    //
    // 自愈回调必须挂在**原始段 promise**（不是 settle 包装后的那个）上：包装后的
    // promise 在预算到点时就已 settle 为 null，之后再 .then 只会立刻拿到 null，
    // 自愈永不触发。原始 promise 才携带「段最终到底拿到了什么」。
    const ocRaw = this.deps.opencodeHost ? this.deps.opencodeHost.getCatalog(force, refresh) : null;
    const ompRaw = fetchOmpCatalogCached(force);
    const dshRaw = this.deps.dshCatalog ? this.deps.dshCatalog.get(force) : null;
    const ocP = ocRaw ? settleSegment(ocRaw, OPENCODE_CATALOG_BUDGET_MS, 'opencode') : Promise.resolve(null);
    const ompP = settleSegment(ompRaw, 0, 'omp');
    const dshP = dshRaw ? settleSegment(dshRaw, DSH_CATALOG_BUDGET_MS, 'dsh') : Promise.resolve(null);
    const [ocCatalog, ompCatalog, dshCatalog] = await Promise.all([ocP, ompP, dshP]);
    // 被放弃的段：结果非 null 说明它是**自己**落地的（含失败值），无需自愈回调；
    // null = 本次没拿到，等它的原 promise 落地后作废缓存。
    const pending: Promise<SegmentCatalog | null>[] = [];
    if (ocCatalog === null && ocRaw) pending.push(ocRaw);
    if (dshCatalog === null && dshRaw) pending.push(dshRaw);
    // 段可用判据（三个数据源都把失败编码为 resolve 的 {models:[], error}，不是 reject）：
    //  - null（超预算/未注入该 host）→ 不可用；
    //  - 带 error 但有 presets → **可用但 models 空**：dsh 的 preset 清单是搭本目录的
    //    车下发的（见下方 presets 分支），整键省略会让手机新建页的模式选择器
    //    从「Standard/Minimal 兜底」变成「无清单」；preset 与模型目录本就各自降级。
    //  - 带 error 且无 presets → 不可用（不下发该键）。
    //  - 真实空目录（无 error、models 为空）→ 可用，如实表达「确实没有」。
    const segUsable = (engine: EngineId): boolean => {
      if (engine === 'opencode') return !!ocCatalog && !ocCatalog.error;
      // omp 的目录段（同一次拉取的 ompCatalog）。
      if (engine === 'omp') return !!ompCatalog && !ompCatalog.error;
      if (engine === 'dsh') return !!dshCatalog && (!dshCatalog.error || (dshCatalog.presets?.length ?? 0) > 0);
      // Pi：目录只来自活会话（进程级缓存）。没有缓存 = 本次确实拿不到 → **不下发**
      // 该键（手机端显示「目录不可用」而不是谎报「该引擎没有模型」）。
      if (engine === 'pi') return !!getPiCatalog();
      return true;
    };
      const settings = this.deps.settings.get();
      // 隐藏黑名单「引擎 → 字段」派生收口到 @shared/modelCatalog（此前 8 处各写一份）。
      const hidden = new Set(hiddenModelSlugs(settings, 'opencode'));
      const ompHidden = new Set(hiddenModelSlugs(settings, 'omp'));
      const agyHidden = new Set(hiddenModelSlugs(settings, 'antigravity'));
      const out: RemoteEngineSettingsCatalog = {};

    // label 语义不变（预拼长名，兼容旧 PWA bundle）；provider/providerLabel 是加法字段
    // （providerLabel 缺省时由消费端按静态 provider 表回落，见 @shared/modelCatalog）。
    const modelOption = (value: string, label: string, efforts: string[], provider?: string, providerLabel?: string): RemoteEngineModelOption => ({ value, label, efforts, provider, providerLabel });

    for (const engine of REMOTE_ENGINE_IDS) {
      // 载荷契约：段不可得 → 不下发该键（手机端据此区分「确实没有该引擎目录」与
      // 「这次没拿到」，后者走「目录刷新失败 + 重试」而不是撒谎成「该模型不支持
      // 自定义思考深度」）。codex/kimi/antigravity/claude 来自快照，恒可用。
      if (!segUsable(engine)) continue;
      let models: RemoteEngineModelOption[] = [];
      if (engine === 'codex') {
        models = (snap.codex.catalogModels ?? []).map((m) => modelOption(m.slug, m.displayName ?? m.slug, m.efforts?.length ? m.efforts : ['low', 'medium', 'high', 'xhigh']));
      } else if (engine === 'kimi') {
        // kimi 的模型 id 是 config.toml 别名键（可无 `/`）→ provider 只能来自 config 分组。
        const kimiProviderOf = new Map<string, string>();
        for (const provider of snap.kimi.providers ?? []) for (const model of provider.models) kimiProviderOf.set(model.alias, provider.id);
        const aliases = [...new Set((snap.kimi.providers ?? []).flatMap((p) => p.models.map((m) => m.alias)))];
        models = aliases.map((a) => {
          const entry = (snap.kimi.providers ?? []).flatMap((p) => p.models).find((m) => m.alias === a);
          return modelOption(a, a, entry?.efforts?.length && entry.efforts.length >= 2 ? entry.efforts : [], kimiProviderOf.get(a));
        });
      } else if (engine === 'opencode') {
        models = (ocCatalog?.models ?? [])
          .filter((m) => !hidden.has(m.slug))
          .map((m) => modelOption(m.slug, `${m.providerName ?? m.providerID} / ${m.displayName ?? m.modelID}`, m.efforts ?? [], m.providerID, m.providerName ?? m.providerID));
      } else if (engine === 'omp') {
        // 目录来自 `omp models --json`，黑名单是 `ompHiddenModels`。
        models = (ompCatalog?.models ?? [])
          .filter((m) => !ompHidden.has(m.slug))
          .map((m) => modelOption(m.slug, `${m.provider} / ${m.displayName ?? m.modelID}`, m.reasoning === false ? [] : m.efforts?.length ? ['off', 'auto', ...m.efforts] : ['off', 'auto'], m.provider));
      } else if (engine === 'antigravity') {
        const staticModels: RemoteEngineModelOption[] = [
          modelOption('claude-sonnet-4-6', 'Claude Sonnet 4.6 (Thinking)', ['low', 'medium', 'high']),
          modelOption('claude-opus-4-6-thinking', 'Claude Opus 4.6 (Thinking)', []),
          modelOption('gemini-3.1-pro-high', 'Gemini 3.1 Pro (High)', []),
          modelOption('gemini-3.6-flash-high', 'Gemini 3.6 Flash (High)', []),
          modelOption('gemini-3.6-flash-medium', 'Gemini 3.6 Flash (Medium)', []),
          modelOption('gemini-3.5-flash-medium', 'Gemini 3.5 Flash (Medium)', []),
        ];
        models = staticModels.filter((m) => !agyHidden.has(m.value));
      } else if (engine === 'claude') {
        const labels = snap.claude.modelLabels;
        const base = [
          { value: 'default', label: labels?.default ? `Default（${labels.default}）` : 'Default（跟随登录）' },
          { value: 'sonnet', label: 'Claude Sonnet' },
          { value: 'opus', label: 'Claude Opus' },
          { value: 'haiku', label: 'Claude Haiku' },
          { value: 'fable', label: 'Claude Fable' },
        ];
        if (labels?.custom) base.push({ value: 'custom', label: `Custom（${labels.custom}）` });
        models = base.map((m) => modelOption(m.value, m.label, ['low', 'medium', 'high', 'xhigh', 'max']));
      } else if (engine === 'pi') {
        models = (getPiCatalog()?.models ?? []).map((m) =>
          modelOption(m.slug, `${m.provider} / ${m.displayName ?? m.modelID}`, m.thinkingLevels, m.provider),
        );
      } else if (engine === 'dsh') {
        // segUsable 已放行「带 error 但有 presets」的情形 → models 恒取空表，
        // presets 仍在下发（见下方分支）。加 error 守卫是防目录解析出半截数据。
        models = (dshCatalog && !dshCatalog.error ? dshCatalog.models : [])
          .map((m) => modelOption(m.slug, `${m.provider} / ${m.displayName ?? m.model}`, m.efforts ?? [], m.provider));
      }
      out[engine] = {
        models,
        defaultEfforts: defaultEffortsFor(engine),
        // 模型展示管理行（**未过滤**黑名单）：`models` 已滤掉隐藏项，手机端若拿它
        // 渲染管理列表，刚隐藏的模型当场消失、再也点不回来。故管理面另给全量行
        // （只给 opencode/omp —— 其余引擎没有隐藏黑名单，无此面）。
        // label 取**裸展示名**，与桌面 SettingsView 的 VisibilityRow 同源；
        // provider 分组靠 providerID/providerName，绝不切分 label。
        ...(engine === 'opencode'
          ? {
              visibility: {
                rows: (ocCatalog?.models ?? []).map((m) => ({
                  slug: m.slug,
                  providerID: m.providerID,
                  providerName: m.providerName ?? m.providerID,
                  label: m.displayName ?? m.modelID,
                  ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
                })),
              },
            }
          : {}),
        ...(engine === 'omp'
          ? {
              visibility: {
                rows: (ompCatalog?.models ?? []).map((m) => ({
                  slug: m.slug,
                  providerID: m.provider,
                  providerName: m.providerName ?? m.provider,
                  label: m.displayName ?? m.modelID,
                  ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
                })),
              },
            }
          : {}),
        // claude 别名槽位 → 展示名：手机端内置代理文案「固定 opus 槽位 → {actual}」
        // 必须与桌面同源（同一个 readClaudeAliasModelMap），否则两端显示不同模型名。
        ...(engine === 'claude' && snap.claude.modelLabels ? { modelLabels: snap.claude.modelLabels } : {}),
        // dsh agent preset 清单：搭本目录的车下发（同一份 dshCatalog 已在上面拉过，
        // 不新增 RPC/往返）。手机端设置页「默认模式」与新建页模式选择据此渲染。
        ...(engine === 'dsh' && dshCatalog
          ? {
              presets: dshCatalog.presets.map((p) => ({ id: p.id, ...(p.label ? { label: p.label } : {}), ...(p.description ? { description: p.description } : {}), ...(p.isDefault ? { isDefault: true as const } : {}) })),
              ...(dshCatalog.presetsDegraded ? { presetsDegraded: dshCatalog.presetsDegraded } : {}),
            }
          : {}),
      };
    }
    // provider 友好名（opencode 的 providerName ≠ providerID）：对话抽屉与设置页组头同源。
    const ocProviderNames = collectProviderNames(ocCatalog?.models ?? []);
    if (Object.keys(ocProviderNames).length) this.deps.service.setModelProviderNames('opencode', ocProviderNames);
    return { data: out, pending };
  }


  async handle(method: string, params: Record<string, unknown>, ctx: RpcCtx): Promise<unknown> {
    switch (method) {
      // ---------------------------------------------------------- 查询
      case 'race.list':
        return this.raceList(params);
      case 'race.defaults':
        return this.raceDefaults();
      case 'race.create':
        return this.raceCreate(params);
      case 'race.get':
        return this.raceGet(params);
      case 'race.messages':
        return this.raceMessages(params);
      case 'race.messageBody':
        return this.raceMessageBody(params);
      case 'race.workflowTranscript':
        return await this.raceWorkflowTranscript(params);
      case 'race.steer':
        return this.raceSteer(params);
      case 'race.stop':
        return this.raceStop(params);
      case 'race.resume':
        return this.raceResume(params);
      case 'race.adopt':
        return this.raceAdopt(params);
      case 'race.revise':
        return this.raceRevise(params);
      case 'race.finalize':
        return this.raceFinalize(params);
      case 'race.artifact':
        return this.raceArtifact(params);
      case 'race.overrideAudit':
        return this.raceOverrideAudit(params);
      case 'race.eliminateRacer':
        return this.raceEliminateRacer(params);
      case 'race.retryRacer':
        return this.raceRetryRacer(params);
      case 'race.acceptPreJudge':
        return this.raceAcceptPreJudge(params);
      case 'race.dismissPreJudge':
        return this.raceDismissPreJudge(params);
      case 'race.updateRole':
        return this.raceUpdateRole(params);
      case 'race.stopRole':
        return this.raceStopRole(params);
      case 'race.restartPlanning':
        return this.raceRestartPlanning(params);
      case 'race.rerunJudge':
        return this.raceRerunJudge(params);
      case 'race.revokeAdopt':
        return this.raceRevokeAdopt(params);
      case 'session.list':
        return this.sessionList();
      case 'session.listArchived':
        return this.sessionListArchived();
      case 'session.digests':
        return this.sessionDigests();
      case 'session.search':
        return this.sessionSearch(params);
      case 'session.getMeta':
        return this.sessionGetMeta(params);
      case 'session.getMessages':
        return this.sessionGetMessages(params);
      case 'session.workflowTranscript':
        return await this.sessionWorkflowTranscript(params);
      case 'session.messageBody':
        return this.sessionMessageBody(params);
        case 'session.getMessagesTail':
          return this.sessionGetMessagesTail(params);
      case 'session.getTurnOutline':
        return this.sessionGetTurnOutline(params);
      case 'session.exportData':
        return this.sessionExportData(params);
      case 'session.exportToHost':
        return this.sessionExportToHost(params);
        case 'session.getUserImages':
          return this.sessionGetUserImages(params);
      case 'session.selectionSnapshot':
        return this.sessionSelectionSnapshot(params);
      case 'session.getRuntime':
        return this.sessionGetRuntime(params);
      case 'session.getQueued':
        return this.sessionGetQueued(params);
      case 'session.locate':
        return this.sessionLocate(params);
      case 'session.markPlanImplemented':
        return this.sessionMarkPlanImplemented(params);
      case 'skill.proposalSave':
        return this.skillProposalSave(params);
      case 'skill.proposalStatus':
        return this.skillProposalStatus(params);
      case 'slash.list':
        return this.slashList(params);
      case 'engine.listAvailable':
        return this.engineList(params.force === true);
        case 'engine.settingsCatalog':
          // refresh=true 只绕聚合缓存（手机端「重试」按钮）；force 仍走全量重探。
          return this.engineSettingsCatalog(params.force === true, ctx, params.refresh === true);
      case 'project.list':
        return this.projectList();
      case 'workspace.list':
        return this.workspaceList();
      case 'workspace.rename':
        return this.workspaceRename(params);
      case 'worktree.inspect':
        return this.worktreeInspectRpc(params);
      case 'worktree.mergePrecheck':
        return this.worktreeMergePrecheckRpc(params);
      case 'worktree.mergeApply':
        return this.worktreeMergeApplyRpc(params);
      case 'worktree.mergeAbort':
        return this.worktreeMergeAbortRpc(params);
      case 'worktree.mergeFinalize':
        return this.worktreeMergeFinalizeRpc(params);
      case 'worktree.mergeDispatch':
        return this.worktreeMergeDispatchRpc(params, ctx);
      case 'worktree.pendingSummary':
        return this.worktreePendingSummaryRpc(ctx);
      case 'worktree.quickCommit':
        return this.worktreeQuickCommitRpc(params);
      case 'workspace.create':
        return this.workspaceCreate(params);
      case 'fs.browse':
        return this.fsBrowse(params);
      case 'fs.tree':
        return this.fsTree(params);
      case 'fs.resolve':
        return await this.fsResolve(params);
      case 'fs.read':
        return this.fsRead(params);
      case 'fs.exists':
        return this.fsExists(params);
      case 'fs.write':
        return this.fsWrite(params);
      case 'fs.gitStatus':
        return this.fsGitStatus(params);
      case 'fs.gitBase':
        return this.fsGitBase(params);
      case 'session.changesList':
        return this.sessionChangesList(params, ctx);
      case 'session.changesDiff':
        return this.sessionChangesDiff(params);
      case 'session.undoPreview':
        return this.sessionUndoPreview(params);
      case 'session.undo':
        return this.sessionUndo(params);
      case 'settings.getPublic':
        return this.publicSettings();
      case SUBAGENT_APPLY_RPC:
        return this.subagentApplyStatus();
        case 'settings.update':
          return this.updateSettings(params);
      case 'usage.stats':
        return this.usageStats(params);
      case 'usage.providerQuota':
        return getProviderQuotas(params.force === true);
      case 'usage.ompQuota':
        return queryOmpQuota(params.force === true);
      case 'session.usageCost':
        return this.sessionUsageCost(params);
      case 'session.turnUsageCosts':
        return this.sessionTurnUsageCosts(params);
      case 'session.workspaceUpdate':
        return this.sessionWorkspaceUpdate(params);
      case 'trust.confirm':
        return this.trustConfirm(params);
      case 'notification.list':
        return this.deps.notifications.list();
      // ------------------------------------------------------- 手机系统通知
      case 'push.config':
        return this.pushConfig();
      case 'push.status':
        return this.pushStatus(ctx);
      case 'push.list':
        return this.pushList();
      case 'push.remove':
        return this.pushRemove(params);
      case 'push.register':
        return this.pushRegister(params, ctx);
      case 'push.unregister':
        return this.pushUnregister(ctx);
      case 'push.test':
        return this.pushTest(ctx);
      case 'approval.list':
        return this.deps.tracker.list();
      case 'cron.list':
        return this.cronList();
      case 'cron.save':
        return this.cronSave(params);
      case 'cron.delete':
        return this.cronDelete(params);
      case 'cron.runs':
        return this.cronRuns(params);
      case 'cron.cancelRun':
        return this.cronCancelRun(params);
      // ---------------------------------------------------------- STT 语音输入
      case 'stt.getTencentSignedUrl':
        return this.sttGetTencentSignedUrl();
      case 'stt.getVertexToken':
        return await this.sttGetVertexToken();
      case 'device.ping': {
        this.deps.registry.touchLastSeen(ctx.deviceId);
        return { version: app.getVersion(), uptime: Math.round(process.uptime()), hostname: hostname(), now: Date.now() };
      }
      /** 手机侧观测上报（RTT 分布 / ping 超时 / 断开原因）。
       *  手机才知道自己的 RTT 曲线与断开原因，桌面只能看到连接消失 —— 这条把两端
       *  的观测并到同一个日志文件，让「局域网延迟高/不稳」的归因不再靠反推。
       *  只落日志、不回存、不参与任何业务判定；字段经形状校验后按原样记录。 */
      case 'device.report':
        return this.deviceReport(params, ctx);
      /** 手机端日志回传（运行期 warn/error + 上次异常启动的面包屑）。
       *  与 device.report 同契约：只落日志、不回存、不参与业务判定。
       *  旧桌面不认此方法 → 手机端收到 -32601 后静默降级（不重试、不打扰用户）。 */
      case 'device.logs':
        return this.deviceLogs(params, ctx);
      case 'device.createTransfer':
        return this.deps.service.transfer.issue(ctx.deviceId, ctx.deviceName);
      // ---------------------------------------------------------- 动作
      case 'session.send':
        return this.sessionSend(params, ctx);
      case 'session.goalSet':
        return this.sessionGoalSet(params, ctx);
      case 'session.goalControl':
        return this.sessionGoalControl(params);
      case 'session.enqueue':
        return this.sessionEnqueue(params);
      case 'session.steerQueued':
        return this.sessionSteerQueued(params);
      case 'session.cancelSteer':
        return this.sessionCancelSteer(params);
      case 'session.removeQueued':
        return this.sessionRemoveQueued(params);
      case 'session.moveQueued':
        return this.sessionMoveQueued(params);
      case 'session.create':
        return this.sessionCreate(params);
      case 'session.cancel':
        return this.sessionCancel(params);
      case 'session.cancelSubagents':
        return this.sessionCancelSubagents(params);
      case 'session.retryCancel':
        return this.sessionRetryCancel(params);
      case 'session.compact':
        return this.sessionCompact(params);
      case 'session.warmUp':
        return this.sessionWarmUp(params, ctx);
      case 'session.markRead':
        return this.sessionMarkRead(params);
      case 'session.setArchived':
        return this.sessionSetArchived(params);
      case 'session.delete':
        return this.sessionDelete(params);
      case 'session.setPinned':
        return this.sessionSetPinned(params);
      case 'session.setLocked':
        return this.sessionSetLocked(params);
      case 'session.rename':
        return this.sessionRename(params);
      case 'session.setModel':
        return this.sessionSetModel(params);
      case 'session.setEffort':
        return this.sessionSetEffort(params);
      case 'session.setSubagentModel':
        return this.sessionSetSubagentModel(params);
      case 'session.setMode':
        return this.sessionSetMode(params);
      case 'session.setPlanMode':
        return this.sessionSetPlanMode(params);
      case 'session.setTower':
        return this.sessionSetTower(params);
      case 'session.towerInbox':
        return this.sessionTowerInbox(params);
      case 'session.towerSnapshot':
        return this.sessionTowerSnapshot(params);
      case 'session.fork':
        return this.sessionFork(params);
      case 'session.forkToEngine':
        return this.sessionForkToEngine(params);
      case 'session.engineSwitchPlan':
        return this.sessionEngineSwitchPlan(params);
      case 'sidechat.open':
        return this.sidechatOpen(params);
      case 'sidechat.close':
        return this.sidechatClose(params);
      case 'approval.respond':
        return this.approvalRespond(params);
      case 'notification.markRead':
        return this.deps.notifications.markRead(str(params.id, 'id', 128));
      case 'notification.markReadForSession':
        return this.deps.notifications.markReadForSession(str(params.sessionId, 'sessionId', 128));
      case 'notification.markAllRead':
        return this.deps.notifications.markAllRead();
      case 'notification.clearRead':
        return this.deps.notifications.clearRead();
      case 'cron.trigger':
        return this.cronTrigger(params);
      case 'cron.railAct':
        return this.cronRailAct(params);
      // ---------------------------------------------------------- 远程终端
      case 'terminal.open':
        return this.terminalOpen(params);
      case 'terminal.input':
        return this.terminalInput(params);
      case 'terminal.resize':
        return this.terminalResize(params);
      case 'terminal.dispose':
        return this.terminalDispose(params);
      case 'terminal.list':
        return this.terminalList(params);
      case 'terminal.attach':
        return this.terminalAttach(params);
      case 'terminal.detach':
        return this.terminalDetach(params);
      // ---------------------------------------------------------- 画面观测/接管
      case 'screencast.subscribe':
        return this.screencastSubscribe(params, ctx);
      case 'screencast.unsubscribe':
        return this.screencastUnsubscribe(params, ctx);
      case 'screencast.snapshot':
        return this.screencastSnapshot(params);
      case 'screencast.input':
        return this.screencastInput(params, ctx);
      case 'screencast.unlockInput':
        return this.screencastUnlockInput(params, ctx);
      case 'screencast.stat':
        return this.screencastStat(params);
      default:
        throw new RemoteError(-32601, 'method_not_found');
    }
  }

  // ------------------------------------------------------------- 查询实现

  /** race.list — 手机端赛马状态投影。普通 session.list 仍排除角色会话；
   *  本 RPC 是唯一例外，只返回赛马摘要与角色实时视图（状态/活动/token）。 */
  private raceList(params: Record<string, unknown>): RemoteRaceGroup[] {
    if (!this.deps.race) return [];
    let sessionId: string | undefined;
    if (params.sessionId !== undefined) {
      if (typeof params.sessionId !== 'string' || !params.sessionId) throw new RemoteError(-32602, 'invalid_params: sessionId');
      sessionId = params.sessionId;
    }
    return this.deps.race
      .list()
      .filter((g) => !sessionId || g.parentSessionId === sessionId || Object.values(g.sessions).includes(sessionId))
      .map((g) => toRemoteRaceGroup(g, this.deps.sessions));
  }

  /** race.defaults — 手机发令面板默认配置（只投影展示/回传所需字段）。 */
  private raceDefaults(): RemoteRaceDefaults {
    return toRemoteRaceDefaults(this.deps.settings.get().race);
  }

  /** race.create — 手机端发起赛马：自动信任、自动上下文、仅图片附件。 */
  private async raceCreate(params: Record<string, unknown>): Promise<RemoteRaceCreateResult> {
    const race = this.deps.race;
    if (!race) throw new RemoteError(-32603, 'race_unavailable');
    const meta = requireRemoteSession(this.deps.sessions, params.parentSessionId);
    const prompt = str(params.prompt, 'prompt', RACE_PROMPT_MAX_CHARS).trim();
    if (!prompt) throw new RemoteError(-32602, 'invalid_params: prompt');

    const defaults = this.raceDefaults();
    const rawRoles = params.roles && typeof params.roles === 'object' ? (params.roles as Record<string, unknown>) : {};
    const role = (key: RaceRole, fallback: RaceRoleConfig | undefined): RaceRoleConfig => {
      const raw = rawRoles[key];
      const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      const engine = typeof obj.engine === 'string' && obj.engine.trim() ? coerceEngineId(obj.engine) : fallback?.engine ?? 'codex';
      const modelId = typeof obj.modelId === 'string' ? obj.modelId.trim().slice(0, 200) : fallback?.modelId ?? '';
      const effort = typeof obj.effort === 'string' && obj.effort.trim() ? obj.effort.trim().slice(0, 64) : fallback?.effort;
      // dsh agent preset：手机端 builder 行的模式选择走这里进 cfg（漏了则手机端
      // 的 preset 控件是纯摆设 —— 选了 minimal 静默跑 standard，且无任何报错）。
      const agentPreset =
        typeof obj.agentPreset === 'string' && obj.agentPreset.trim() ? obj.agentPreset.trim().slice(0, 64) : fallback?.agentPreset;
      return { engine, modelId, effort, ...(agentPreset ? { agentPreset } : {}) };
    };
    const includeC =
      params.racerC === true ||
      (params.racerC === undefined && ('racerC' in rawRoles ? true : defaults.enableRacerC));
    const cfg: RaceCreateRequest['roles'] = {
      racerA: role('racerA', defaults.roles.racerA),
      racerB: role('racerB', defaults.roles.racerB),
      ...(includeC ? { racerC: role('racerC', defaults.roles.racerC) } : {}),
      judge: role('judge', defaults.roles.judge),
      builder: role('builder', defaults.roles.builder),
      auditor: role('auditor', defaults.roles.auditor),
    };

    const rawMode = params.preJudgeMode === undefined ? defaults.defaultPreJudgeMode : params.preJudgeMode;
    const preJudgeMode = RACE_PRE_JUDGE_MODES.includes(rawMode as RacePreJudgeMode)
      ? (rawMode as RacePreJudgeMode)
      : defaults.defaultPreJudgeMode;
    if (preJudgeMode === 'suggest' || preJudgeMode === 'auto') {
      cfg.preJudge = role('preJudge', defaults.roles.preJudge ?? defaults.roles.judge);
    }
    const rawStrategy = params.designateStrategy;
    const designateStrategy =
      typeof rawStrategy === 'string' && RACE_ADOPT_STRATEGIES.includes(rawStrategy as RaceAdoptStrategy)
        ? (rawStrategy as RaceAdoptStrategy)
        : preJudgeMode === 'designate'
          ? defaults.defaultDesignateStrategy
          : undefined;
    const designateComment = typeof params.designateComment === 'string' ? params.designateComment.trim().slice(0, 2000) : undefined;

    // 自动信任：与桌面 workspaceAutoTrust 同一语义，手机不弹确认。
    const cwd = meta.cwd;
    if (cwd) {
      const engines = [...new Set(Object.values(cfg).map((c) => c?.engine).filter((e): e is EngineId => !!e && e !== 'antigravity'))];
      for (const engine of engines) {
        await trustService.confirm(engine, cwd).catch((err) => {
          log.warn(SCOPE, 'race auto trust failed', { engine, cwd }, err instanceof Error ? err : undefined);
        });
      }
    }

    // 附件：复用 session.send 同一条落盘/校验链路（图片 + 文档分桶）。
    // 图片额度按**实际收图的角色**取：赛马图片只随选手（A/B + 可选 C）的规划回合下发
    // （RaceOrchestrator 的 g.attachments 只进 runRacerTurn；runPreJudge 不传附件），
    // 任一收图选手为 omp 时整场按 5 张收口（omp 对超预算图片静默裁旧图，必须客户端先拦）。
    // 兼容旧客户端的 `images` 字段：与 `attachments` 合并后再统一校验。
    const raceRacerEngines = [cfg.racerA?.engine, cfg.racerB?.engine, cfg.racerC?.engine];
    const attachmentPaths = await this.ingestAttachments(
      meta.id,
      mergeAttachmentParams(params.images, params.attachments),
      raceAttachmentLimits(raceRacerEngines),
    );

    // 上下文摘录：新版客户端自己生成并随请求传入（用户在发令面板逐条勾选/编辑过）。
    // 参数**存在即为权威**——传空串 = 用户关掉了携带，绝不回落自动生成；
    // 只有参数缺席（老客户端）才按同口径兜底生成。
    const rawSeed = params.contextSeed;
    // 非 string（含 null）视同**缺席**走兜底 —— 双端只会发 string 或 undefined。
    const contextSeed = (
      typeof rawSeed === 'string' ? rawSeed.trim().slice(0, 50_000) : buildRaceContextSeed(this.deps.sessions.getMessages(meta.id))
    ) || undefined;

    const group = race.create({
      prompt,
      cwd,
      roles: cfg,
      parentSessionId: meta.id,
      contextSeed: contextSeed || undefined,
      preJudgeMode,
      designateStrategy,
      designateComment,
      attachments: attachmentPaths.length ? attachmentPaths : undefined,
    });
    // 首条消息即赛马：宿主会话仍是默认标题时，用赛马任务命名（桌面 raceStore
    // startRace 的 autoTitleIfDefault 同口径）。
    this.autoTitleRemote(meta.id, prompt);
    return { raceId: group.id, race: toRemoteRaceGroup(group, this.deps.sessions) };
  }


  private requireRace(raceId: unknown): { race: RaceManager; group: NonNullable<ReturnType<RaceManager['get']>> } {
    const manager = this.deps.race;
    if (!manager) throw new RemoteError(-32603, 'race_unavailable');
    const id = typeof raceId === 'string' ? raceId : '';
    const group = id ? manager.get(id) : null;
    if (!group) throw new RemoteError(4004, 'race_not_found');
    return { race: manager, group };
  }

  /** 消息投影语言：选区/批注标记按桌面设置语言复原字面量（发送时即以此语言烘焙）。 */
  private msgLang(): 'zh' | 'en' {
    return this.deps.settings.get().language === 'en' ? 'en' : 'zh';
  }

  private raceGet(params: Record<string, unknown>): RemoteRaceGroup {
    const { group } = this.requireRace(params.raceId);
    return toRemoteRaceGroup(group, this.deps.sessions);
  }

  private raceMessages(params: Record<string, unknown>): { total: number; items: RemoteMessage[] } {
    const { group } = this.requireRace(params.raceId);
    const role = params.role;
    // preJudge 是编排器内部临时角色，不在 RACE_ROLES 配置遍历里，但手机端
    // AI 初审直播 lane 需要单独拉取它的消息。
    if (typeof role !== 'string' || (role !== 'preJudge' && !(RACE_ROLES as readonly string[]).includes(role))) {
      throw new RemoteError(-32602, 'invalid_params: role');
    }
    const sessionId = group.sessions[role as RaceRole];
    if (!sessionId) return { total: 0, items: [] };
    let offset = 0;
    if (params.offset !== undefined) {
      if (typeof params.offset !== 'number' || !Number.isInteger(params.offset) || params.offset < 0) {
        throw new RemoteError(-32602, 'invalid_params: offset');
      }
      offset = params.offset;
    }
    let limit = 120;
    if (params.limit !== undefined) {
      if (typeof params.limit !== 'number' || !Number.isInteger(params.limit) || params.limit < 1 || params.limit > 500) {
        throw new RemoteError(-32602, 'invalid_params: limit');
      }
      limit = params.limit;
    }
    const all = this.deps.sessions.getMessages(sessionId);
    // tail=true：取末尾 limit 条（手机 lane 直播只关心最新尾巴；长回合从头分页永远拉不到新内容）。
    if (params.tail === true) {
      return { total: all.length, items: toRemoteMessages(all.slice(-limit), this.msgLang()) };
    }
    return { total: all.length, items: toRemoteMessages(all.slice(offset, offset + limit), this.msgLang()) };
  }

  /** A role-bound live intervention; race sessions are intentionally hidden from session.* RPCs. */
  private async raceSteer(params: Record<string, unknown>): Promise<{ delivery: 'steered' }> {
    const { race, group } = this.requireRace(params.raceId);
    const role = params.role;
    if (role !== 'builder' && role !== 'auditor') throw new RemoteError(-32602, 'invalid_params: role');
    const sessionId = group.sessions[role];
    const stageMatches = role === 'builder'
      ? group.stage === 'building' || group.stage === 'repairing'
      : group.stage === 'auditing';
    if (!stageMatches || group.interrupted || !sessionId) {
      throw new RemoteError(4009, 'race_invalid_state');
    }
    const stageAtRequest = group.stage;
    const configAtRequest = group.roles[role];
    const text = str(params.text, 'text', MAX_SEND_TEXT_CHARS).trim();
    const mergedAttachments = mergeAttachmentParams(params.images, params.attachments);
    const hasAttachments = Array.isArray(mergedAttachments) && mergedAttachments.length > 0;
    if (!text && !hasAttachments) throw new RemoteError(-32602, 'invalid_params: text');
    const paths = await this.ingestAttachments(
      sessionId,
      mergedAttachments,
      sessionAttachmentLimits(group.roles[role].engine),
    );
    // Image ingestion is asynchronous. Reject if the stage/role changed while bytes were written.
    const current = race.get(group.id);
    if (!current || current.stage !== stageAtRequest || current.interrupted || current.sessions[role] !== sessionId ||
      current.roles[role] !== configAtRequest) {
      throw new RemoteError(4009, 'race_invalid_state');
    }
    try {
      return await race.sendSteering(group.id, sessionId, text, paths);
    } catch (err) {
      if (err instanceof Error && (err.message === 'race_not_steerable' || err.message === 'race_steer_unsupported')) {
        throw new RemoteError(4009, err.message);
      }
      throw err;
    }
  }

  private raceStop(params: Record<string, unknown>): Record<string, never> {
    const { race, group } = this.requireRace(params.raceId);
    race.cancel(group.id);
    return {};
  }

  private raceResume(params: Record<string, unknown>): Record<string, never> {
    const { race, group } = this.requireRace(params.raceId);
    race.resume(group.id);
    return {};
  }

  /** 赛马命令准入：与编排器同一口径（`@shared/raceMachine`），不满足回 4009 `race_invalid_state`。
   *  严禁在本类再内联 `group.stage !== '…'` 之类的状态判据（桌面能放行、手机却报无效状态的分叉根源）。 */
  private assertRaceCommand(group: RaceGroup, cmd: RaceCommand): void {
    const verdict = raceCommandAllowed(group, cmd);
    if (!verdict.ok) throw new RemoteError(4009, verdict.code);
  }

  /** race.adopt — 手机端裁判决策：选定采纳策略（+可选评语）→ 裁判出最终方案。
   *  状态门槛与桌面 JudgePanel 入口一致（judging 且未采纳），不满足按无效状态拒绝。 */
  private raceAdopt(params: Record<string, unknown>): RemoteRaceGroup {
    const { race, group } = this.requireRace(params.raceId);
    const raw = params.strategy;
    if (typeof raw !== 'string' || !RACE_ADOPT_STRATEGIES.includes(raw as RaceAdoptStrategy)) {
      throw new RemoteError(-32602, 'invalid_params: strategy');
    }
    this.assertRaceCommand(group, { type: 'adopt' });
    const comment = params.comment === undefined ? undefined : str(params.comment, 'comment', 4000).trim() || undefined;
    race.adopt(group.id, raw as RaceAdoptStrategy, comment);
    return toRemoteRaceGroup(group, this.deps.sessions);
  }

  /** race.revise — 提交批注 → 裁判修订出 v+1（须已有最终方案）。 */
  private raceRevise(params: Record<string, unknown>): RemoteRaceGroup {
    const { race, group } = this.requireRace(params.raceId);
    const annotation = str(params.annotation, 'annotation', 8000).trim();
    if (!annotation) throw new RemoteError(-32602, 'invalid_params: annotation');
    this.assertRaceCommand(group, { type: 'revise' });
    race.revise(group.id, annotation);
    return toRemoteRaceGroup(group, this.deps.sessions);
  }

  /** race.finalize — 定稿当前最终方案 → 进入 Builder 执行。 */
  private raceFinalize(params: Record<string, unknown>): RemoteRaceGroup {
    const { race, group } = this.requireRace(params.raceId);
    this.assertRaceCommand(group, { type: 'finalize' });
    race.finalize(group.id);
    return toRemoteRaceGroup(group, this.deps.sessions);
  }

  /** race.artifact — 产物正文按需拉取（投影只外发存在性位图，正文走这里）。 */
  private raceArtifact(params: Record<string, unknown>): RemoteRaceArtifact {
    const { group } = this.requireRace(params.raceId);
    const raw = params.kind;
    if (typeof raw !== 'string' || !RACE_ARTIFACT_KINDS.includes(raw as RemoteRaceArtifactKind)) {
      throw new RemoteError(-32602, 'invalid_params: kind');
    }
    const kind = raw as RemoteRaceArtifactKind;
    let text = '';
    if (kind === 'finalPlan') {
      text = group.finalPlan ?? '';
    } else if (kind === 'audit') {
      // 只回审计正文本身：passed/issues 已随投影下发，降级摘要由客户端按自身语言生成
      // （手机端 locale 由设备决定，主进程合成用户可见文案必然语言错配，且与客户端重复一份）。
      // 纯空白正文按「无正文」归一，交由客户端走空态/摘要分支。
      const body = group.audit?.body ?? '';
      text = body.trim() ? body : '';
    } else if (kind === 'preJudgeDetail') {
      text = group.preJudgeRecommendation?.detail ?? '';
    } else {
      text = group.artifacts?.[kind] ?? '';
    }
    return { kind, text };
  }

  /** race.overrideAudit — 审计未通过时人工放行交付（编排器叫停审计/修复回合后按已交付收官）。
   *  门卫必须与编排器 `overrideAudit` **同批同口径**（否则会出现「桌面能放行、
   *  手机报 race_invalid_state」）：按终局性质判，只有「修复预算耗尽未交付」
   *  可在终态事后放行，「用户中止」不得被标成人工放行。 */
  private raceOverrideAudit(params: Record<string, unknown>): RemoteRaceGroup {
    const { race, group } = this.requireRace(params.raceId);
    this.assertRaceCommand(group, { type: 'overrideAudit' });
    race.overrideAudit(group.id);
    return toRemoteRaceGroup(group, this.deps.sessions);
  }

  /** race.eliminateRacer — 剔除选手。窗口：planning/rebuttal/judging 未采纳；
   *  剩余 ≥2 铁规与编排器一致（此处提前拒绝给手机端真实反馈，编排器侧仍是最终门禁）。 */
  private raceEliminateRacer(params: Record<string, unknown>): RemoteRaceGroup {
    const { race, group } = this.requireRace(params.raceId);
    const role = params.role;
    if (typeof role !== 'string' || !(RACER_ROLES as readonly string[]).includes(role)) throw new RemoteError(-32602, 'invalid_params: role');
    const racer = role as RacerRole;
    this.assertRaceCommand(group, { type: 'eliminateRacer', role: racer });
    race.eliminateRacer(group.id, racer);
    return toRemoteRaceGroup(group, this.deps.sessions);
  }

  /** race.retryRacer — 单选手重试当前阶段回合（清历史白纸重跑；编排器校验产物缺失）。 */
  private raceRetryRacer(params: Record<string, unknown>): RemoteRaceGroup {
    const { race, group } = this.requireRace(params.raceId);
    const role = params.role;
    if (typeof role !== 'string' || !(RACER_ROLES as readonly string[]).includes(role)) throw new RemoteError(-32602, 'invalid_params: role');
    this.assertRaceCommand(group, { type: 'retryRacer', role: role as RacerRole });
    race.retryRacer(group.id, role as RacerRole);
    return toRemoteRaceGroup(group, this.deps.sessions);
  }

  /** race.acceptPreJudge — 采纳 AI 初审推荐（等同用推荐策略 adopt）。 */
  private raceAcceptPreJudge(params: Record<string, unknown>): RemoteRaceGroup {
    const { race, group } = this.requireRace(params.raceId);
    this.assertRaceCommand(group, { type: 'acceptPreJudge' });
    race.acceptPreJudge(group.id);
    return toRemoteRaceGroup(group, this.deps.sessions);
  }

  /** race.dismissPreJudge — 忽略 AI 初审推荐，回到纯人工选择。 */
  private raceDismissPreJudge(params: Record<string, unknown>): RemoteRaceGroup {
    const { race, group } = this.requireRace(params.raceId);
    this.assertRaceCommand(group, { type: 'dismissPreJudge' });
    race.dismissPreJudge(group.id);
    return toRemoteRaceGroup(group, this.deps.sessions);
  }

  /** race.updateRole — 改选手/裁判/执行者/审计的引擎/模型/思考档（桌面 RoleTuneDialog 同语义）：
   *  引擎/模型变更弃用旧会话并作废该选手当前阶段产物，阶段链停摆时编排器自动重跑；
   *  裁判/执行者/审计在对应环节进行中或已报错时保存即自动按新配置重跑该步。 */
  private raceUpdateRole(params: Record<string, unknown>): RemoteRaceGroup {
    const { race, group } = this.requireRace(params.raceId);
    const role = params.role;
    if (typeof role !== 'string' || !(RACE_ROLES as readonly string[]).includes(role)) {
      throw new RemoteError(-32602, 'invalid_params: role');
    }
    this.assertRaceCommand(group, { type: 'updateRole', role: role as RaceRole });
    const raw = params.cfg && typeof params.cfg === 'object' ? (params.cfg as Record<string, unknown>) : {};
    const prev = group.roles[role as RaceRole];
    const engine = typeof raw.engine === 'string' && raw.engine.trim() ? coerceEngineId(raw.engine) : prev?.engine;
    if (!engine) throw new RemoteError(-32602, 'invalid_params: cfg.engine');
    const modelId = typeof raw.modelId === 'string' ? raw.modelId.trim().slice(0, 200) : prev?.modelId ?? '';
    const effort = typeof raw.effort === 'string' && raw.effort.trim() ? raw.effort.trim().slice(0, 64) : undefined;
    race.updateRole(group.id, role as RaceRole, { engine, modelId, effort });
    return toRemoteRaceGroup(group, this.deps.sessions);
  }

  /** race.stopRole — 单角色停止（只中止该角色当前回合，不终止整场赛马）。
   *  与 race.stop（cancel → 整场 aborted）严格区分；无在飞回合按无效状态拒绝
   *  （不假成功：手机端据此如实报错而不是静默什么都不做）。 */
  private raceStopRole(params: Record<string, unknown>): RemoteRaceGroup {
    const { race, group } = this.requireRace(params.raceId);
    const role = params.role;
    if (typeof role !== 'string' || !(RACE_ROLES as readonly string[]).includes(role)) {
      throw new RemoteError(-32602, 'invalid_params: role');
    }
    this.assertRaceCommand(group, { type: 'stopRole', role: role as RaceRole });
    if (!race.stopRole(group.id, role as RaceRole)) throw new RemoteError(4009, 'race_invalid_state');
    return toRemoteRaceGroup(group, this.deps.sessions);
  }

  /** race.restartPlanning — 对方案不满意，清空各方方案与反驳回炉重赛
   *  （窗口与编排器一致：planning/rebuttal/judging 且未采纳未出方案）。 */
  private raceRestartPlanning(params: Record<string, unknown>): RemoteRaceGroup {
    const { race, group } = this.requireRace(params.raceId);
    this.assertRaceCommand(group, { type: 'restartPlanning' });
    race.restartPlanning(group.id);
    return toRemoteRaceGroup(group, this.deps.sessions);
  }

  /** race.rerunJudge — 按既定采纳策略让裁判重新出方案（全新裁判会话白纸重出，v+1 覆盖）。 */
  private raceRerunJudge(params: Record<string, unknown>): RemoteRaceGroup {
    const { race, group } = this.requireRace(params.raceId);
    this.assertRaceCommand(group, { type: 'rerunJudge' });
    race.rerunJudge(group.id);
    return toRemoteRaceGroup(group, this.deps.sessions);
  }

  /** race.revokeAdopt — 撤回采纳决策，回到「选择采纳策略」关口重选（仅裁判尚未出方案时）。 */
  private raceRevokeAdopt(params: Record<string, unknown>): RemoteRaceGroup {
    const { race, group } = this.requireRace(params.raceId);
    this.assertRaceCommand(group, { type: 'revokeAdopt' });
    race.revokeAdopt(group.id);
    return toRemoteRaceGroup(group, this.deps.sessions);
  }




  private sessionList(): SessionSummary[] {
    const metas = this.deps.sessions.list();
    return metas.filter(isRemoteVisible).map((m) => toSessionSummary(m));
  }

  /** session.listArchived — 手机归档页列表：只投影已归档的普通会话（不含赛马/sidechat）。 */
  private sessionListArchived(): SessionSummary[] {
    return this.deps.sessions
      .list()
      .filter((m) => m.archived && !m.sidechat && !m.raceId)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((m) => toSessionSummary(m));
  }

  /** session.search  跨会话搜索。默认仍严格经过 isRemoteVisible 过滤；
   *  手机归档页传入 sessionIds 时只搜该范围，并放行其中的已归档普通会话。
   *  async：底层 search 已改 async 带让位（防冷启全库检索冻住主进程），
   *  handle 的调用方（handleClientRpc）本就 await，链路天然兼容。 */
  private async sessionSearch(params: Record<string, unknown>): Promise<SearchHit[]> {
    const query = str(params.query, 'query', 200).trim();
    if (!query) return [];
    const limit =
      typeof params.limit === 'number' && Number.isFinite(params.limit)
        ? Math.max(1, Math.min(100, Math.floor(params.limit)))
        : 50;

    let scope: Set<string> | undefined;
    if (params.sessionIds !== undefined) {
      if (!Array.isArray(params.sessionIds)) throw new RemoteError(-32602, 'invalid_params: sessionIds');
      const ids = params.sessionIds.filter((x): x is string => typeof x === 'string' && !!x);
      scope = new Set(ids.slice(0, 1000));
    }

    const hits = await this.deps.sessions.search(scope ? { query, limit, sessionIds: [...scope] } : { query, limit });
    const sessionMap = new Map(this.deps.sessions.list().map((s) => [s.id, s]));
    return hits.filter((h) => {
      const meta = sessionMap.get(h.sessionId);
      if (!meta || meta.sidechat || meta.raceId) return false;
      if (scope) return scope.has(meta.id) && (isRemoteVisible(meta) || meta.archived);
      return isRemoteVisible(meta);
    });
  }

  /** 摘要缓存：key = `${sessionId}`，值带消息文件签名（mtimeMs:size）——
   *  签名未变直接复用，避免每次 refreshAll 都整读+JSON.parse 全部历史。 */
  private digestCache = new Map<string, { stamp: string; digest: SessionDigest }>();

  /** 远端发起中的压缩会话：防重入 —— codex/KAP 提交即返回，状态尚未翻到
   *  running 的窗口里仅靠 meta.status 拦不住连点/多设备重复触发。 */
  private readonly compactingSessions = new Set<string>();

  /** session.digests — 手机首页卡片批量摘要（上下文占用/todo 进度/当前行）。
   *  只读投影：消息经 getMessages 尾扫、usage 取 RemoteService runtime 缓存；
   *  mtime 签名命中缓存时零磁盘读取。 */
  private sessionDigests(): SessionDigest[] {
    const out: SessionDigest[] = [];
    for (const meta of this.deps.sessions.list()) {
      if (!isRemoteVisible(meta)) continue;
      const stamp = this.deps.sessions.messageStampForRemote(meta.id) ?? `${meta.updatedAt}`;
      const hit = this.digestCache.get(meta.id);
      // runtime 投影（usage / bg）与磁盘缓存解耦，两条路径都要用 → 统一现取一次。
      const runtime = this.deps.service.buildRuntimeView(meta);
      let digest = hit && hit.stamp === stamp ? hit.digest : undefined;
      if (!digest) {
        digest = toSessionDigest(meta, this.deps.sessions.getMessages(meta.id), runtime.usage);
        this.digestCache.set(meta.id, { stamp, digest });
        // 缓存上限兜底（会话删除后残留）：超 256 条按插入序淘汰最旧。
        if (this.digestCache.size > 256) {
          const oldest = this.digestCache.keys().next().value;
          if (oldest) this.digestCache.delete(oldest);
        }
      }
      // usage / bg 统一在 if/else **之后**覆盖（runtime 缓存不走磁盘，代价为零）：
      // 二者都不进消息文件签名，缓存命中路径漏了它们就会滞留在旧值 —— bg 尤其
      // 致命（「后台任务启动之后才连上手机的会话」将永远看不到徽标）。
      digest = {
        ...digest,
        usage: runtime.usage && runtime.usage.size > 0 ? { used: runtime.usage.used, size: runtime.usage.size } : undefined,
        bg: runtime.bg,
      };
      out.push(digest);
    }
    return out;
  }

  private sessionGetMeta(params: Record<string, unknown>): SafeSessionMeta {
    const meta = requireRemoteSessionOrSidechatAllowArchived(this.deps.sessions, params.sessionId);
    return toSafeMeta(meta);
  }

  /** session.locate — 通知点击定位：只回答「该会话在手机上为何不可见」，
   *  不外发标题/正文等任何内容。可见 = { found:true }；不可见带 reason
   * （archived=已归档 / race=赛马角色 / sidechat=分支）；不存在 =
   * { found:false }。requireRemoteSession 对隐藏会话一律按不存在拒绝，
   * 手机端无从区分 —— 这里补一个只泄露存在性与类别的旁路查询，让
   * 「点击前刚被归档」的场景给出准确文案而非笼统的「不可在手机查看」。 */
  private sessionLocate(params: Record<string, unknown>): { found: boolean; reason?: 'archived' | 'race' | 'sidechat' } {
    const sessionId = params.sessionId;
    if (typeof sessionId !== 'string' || !sessionId) throw new RemoteError(-32602, 'invalid_params');
    const m = this.deps.sessions.list().find((s) => s.id === sessionId);
    if (!m) return { found: false };
    if (isRemoteVisible(m)) return { found: true };
    return { found: true, reason: m.archived ? 'archived' : m.raceId ? 'race' : 'sidechat' };
  }

  private sessionGetMessages(params: Record<string, unknown>): { total: number; items: RemoteMessage[] } {
    const meta = requireRemoteSessionOrSidechatAllowArchived(this.deps.sessions, params.sessionId);
    return sliceRemoteMessages(this.deps.sessions.getMessages(meta.id), params, this.msgLang());
  }

  /** 手机端渐进式首屏专用：一次 RPC 同时返回 total 与尾部窗口。 */
  private sessionGetMessagesTail(params: Record<string, unknown>): { total: number; items: RemoteMessage[] } {
    const meta = requireRemoteSessionOrSidechatAllowArchived(this.deps.sessions, params.sessionId);
    return tailRemoteMessages(this.deps.sessions.getMessages(meta.id), params, this.msgLang());
  }

  /** session.getTurnOutline：手机端「回合目录」抽屉读取全会话轻量问答大纲（放行已归档会话）。 */
  private sessionGetTurnOutline(params: Record<string, unknown>): RemoteTurnOutlineResult {
    const meta = requireRemoteSessionOrSidechatAllowArchived(this.deps.sessions, params.sessionId);
    return buildRemoteTurnOutline(this.deps.sessions.getMessages(meta.id), meta.forkSeedCount);
  }

  /** session.messageBody：手机端展开工具卡时按需拉取**全文正文**。
   *  投影对终态超阈值的 detail/command/子代理过程流只带 `*Deferred` 标记（见
   *  settingsProjection 的 REMOTE_BODY_INLINE_MAX）—— 大正文不随帧，展开时取回。
   *  **恒回全文、永不截断**（数据层去截断原则不变），handler 内不做 defer 判断（幂等）。 */
  private sessionMessageBody(params: Record<string, unknown>): RemoteMessageBody {
    const meta = requireRemoteSessionOrSidechatAllowArchived(this.deps.sessions, params.sessionId);
    return this.messageBodyOf(meta.id, params.messageId);
  }

  /** race.messageBody：赛马泳道同款按需取回。
   *  **必须单独一条** —— 赛马角色会话带 `raceId`，被 `requireRemoteSessionOrSidechatAllowArchived`
   *  一律按 4004 拒（赛马会话不进 session 面，是既有防线）；但 `race.messages` 的投影同样带
   *  `*Deferred` 标记，泳道里不提供取回通道就等于把大正文变成不可达。
   *  信任边界与 `race.messages` 完全一致：`requireRace` + 该角色会话 id。 */
  private raceMessageBody(params: Record<string, unknown>): RemoteMessageBody {
    return this.messageBodyOf(this.raceRoleSessionId(params), params.messageId);
  }

  /** race.workflowTranscript：赛马泳道内 Workflow 子代理转录的同款按需拉取
   *  （守卫口径同 `race.messageBody` —— 角色会话被 session 面 4004 拒，泳道必须走 race 面）。 */
  private async raceWorkflowTranscript(params: Record<string, unknown>): Promise<WorkflowAgentTranscript> {
    return this.deps.sessions.workflowAgentTranscript(
      this.raceRoleSessionId(params),
      str(params.messageId, 'messageId', 64),
      str(params.agentId, 'agentId', 64),
    );
  }

  /** race 面「角色 → 会话 id」解析（race.messageBody / race.workflowTranscript 共用同一信任边界）。 */
  private raceRoleSessionId(params: Record<string, unknown>): string {
    const { group } = this.requireRace(params.raceId);
    const role = params.role;
    if (typeof role !== 'string' || (role !== 'preJudge' && !(RACE_ROLES as readonly string[]).includes(role))) {
      throw new RemoteError(-32602, 'invalid_params: role');
    }
    const sessionId = group.sessions[role as RaceRole];
    if (!sessionId) throw new RemoteError(4004, 'session not found');
    return sessionId;
  }

  /** 按 id 取单条 tool_call 的全文正文（两个 RPC 共用；守卫由调用方各自把关）。 */
  private messageBodyOf(sessionId: string, messageIdRaw: unknown): RemoteMessageBody {
    const messageId = str(messageIdRaw, 'messageId', 64);
    const msg = this.deps.sessions
      .getMessages(sessionId)
      .find((m): m is Extract<UnifiedMessage, { kind: 'tool_call' }> => m.kind === 'tool_call' && m.id === messageId);
    if (!msg) throw new RemoteError(4000, 'message_not_found');
    return toRemoteMessageBody(msg);
  }

  /** session.workflowTranscript：手机端展开 Workflow 子代理执行过程时按需拉取逐字转录。
   *  读盘与路径校验复用 SessionManager（单一真源），此处只做会话守卫 + 委托。 */
  private async sessionWorkflowTranscript(params: Record<string, unknown>): Promise<WorkflowAgentTranscript> {
    const meta = requireRemoteSessionOrSidechatAllowArchived(this.deps.sessions, params.sessionId);
    const messageId = str(params.messageId, 'messageId', 64);
    const agentId = str(params.agentId, 'agentId', 64);
    return this.deps.sessions.workflowAgentTranscript(meta.id, messageId, agentId);
  }

  /** session.selectionSnapshot：手机端点击选区/批注魔法贴时按需拉取快照正文。
   *  快照可能达数万字符，不随消息投影下发（投影只带 RemoteSelectionRef 标记视图）。 */
  private sessionSelectionSnapshot(params: Record<string, unknown>): { selection: ChatSelection } {
    const meta = requireRemoteSessionOrSidechatAllowArchived(this.deps.sessions, params.sessionId);
    const messageId = str(params.messageId, 'messageId', 64);
    const selectionId = str(params.selectionId, 'selectionId', 64);
    const msg = this.deps.sessions
      .getMessages(meta.id)
      .find((m): m is Extract<UnifiedMessage, { kind: 'user' }> => m.kind === 'user' && m.id === messageId);
    const sel = msg?.selections?.find((s) => s.id === selectionId);
    if (!sel) throw new RemoteError(4000, 'selection_not_found');
    return { selection: sel };
  }

  /** session.exportData — 获取会话导出数据（含完整消息序列化结果与建议文件名）。 */
  private sessionExportData(params: Record<string, unknown>): {
    content: string;
    fileName: string;
    size: number;
    format: 'markdown' | 'json' | 'text';
    defaultHostDir: string;
    messageCount: number;
    totalTurns: number;
  } {
    const meta = requireRemoteSessionOrSidechatAllowArchived(this.deps.sessions, params.sessionId);
    const messages = this.deps.sessions.getMessages(meta.id);
    const formatRaw = typeof params.format === 'string' ? params.format : 'markdown';
    const format: 'markdown' | 'json' | 'text' =
      formatRaw === 'json' ? 'json' : formatRaw === 'text' ? 'text' : 'markdown';
    const includeThinking = params.includeThinking !== false;
    const includeTools = params.includeTools !== false;

    const content = buildSessionExportContent(meta, messages, { format, includeThinking, includeTools });
    const ext = exportFormatExtension(format);
    const titleClean = safeFileName(meta.title) || 'chat';
    const fileName = `${titleClean}.${ext}`;

    let defaultHostDir = '';
    if (meta.cwd) {
      defaultHostDir = meta.cwd;
    } else {
      try {
        defaultHostDir = app.getPath('documents');
      } catch {
        defaultHostDir = '';
      }
    }

    let totalTurns = 0;
    for (const m of messages) {
      if (m.kind === 'user') totalTurns += 1;
    }

    return {
      content,
      fileName,
      size: Buffer.byteLength(content, 'utf8'),
      format,
      defaultHostDir,
      messageCount: messages.length,
      totalTurns,
    };
  }

  /** session.exportToHost — 保存导出文件至电脑主机指定目录。 */
  private async sessionExportToHost(params: Record<string, unknown>): Promise<{ ok: true; path: string; bytes: number }> {
    const meta = requireRemoteSessionOrSidechatAllowArchived(this.deps.sessions, params.sessionId);
    const targetDir = str(params.targetDir, 'targetDir', 1024).trim();
    if (!targetDir || targetDir.includes('\0') || !isAbsolute(targetDir)) {
      throw new RemoteError(-32602, 'invalid_params: targetDir must be an absolute path');
    }

    const st = await stat(targetDir).catch(() => null);
    if (!st || !st.isDirectory()) {
      throw new RemoteError(-32602, 'target directory does not exist or is not a directory');
    }

    const rawFileName = str(params.fileName, 'fileName', 255).trim();
    const cleanFileName = safeFileName(rawFileName.replace(/[/\\]/g, '_'));
    if (!cleanFileName) {
      throw new RemoteError(-32602, 'invalid_params: fileName');
    }

    const fullPath = join(targetDir, cleanFileName);
    const rel = relative(targetDir, fullPath);
    if (rel.startsWith('..') || isAbsolute(rel) || rel.includes('..')) {
      throw new RemoteError(-32602, 'path traversal blocked');
    }

    try {
      assertFsEditAllowed(this.deps.settings.get().fsGuard, fullPath);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new RemoteError(-32602, msg);
    }

    const content = str(params.content, 'content', 50 * 1024 * 1024);
    await writeFile(fullPath, content, 'utf8');
    const bytes = Buffer.byteLength(content, 'utf8');
    log.info(SCOPE, 'session exported to host via remote', { sessionId: meta.id, path: fullPath, bytes });
    return { ok: true, path: fullPath, bytes };
  }

  /** session.getUserImages — 按 messageIds 批量回传用户消息中的图片 data URL，
   *  供手机端历史消息缩略图/灯箱使用；只返回 2MB 内的白名单图片，不暴露附件路径。
   *  sidechat 分支放行（手机 SideChatOverlay 重开后回读分支历史图）。 */
  private sessionGetUserImages(params: Record<string, unknown>): Record<string, string[]> {
    const meta = requireRemoteSessionOrSidechatAllowArchived(this.deps.sessions, params.sessionId);
    const rawIds = params.messageIds;
    if (!Array.isArray(rawIds)) throw new RemoteError(-32602, 'invalid_params: messageIds');
    const ids = rawIds.filter((x): x is string => typeof x === 'string');
    if (ids.length > 100) throw new RemoteError(-32602, 'invalid_params: too many messageIds');
    if (ids.length === 0) return {};
    const wanted = new Set(ids);
    const all = this.deps.sessions.getMessages(meta.id);
    const out: Record<string, string[]> = {};
    for (const m of all) {
      if (m.kind !== 'user' || !wanted.has(m.id)) continue;
      const urls: string[] = [];
      for (const p of m.attachments ?? []) {
        if (!inlineImageMime(p)) continue;
        try {
          if (statSync(p).size > USER_IMAGE_RETURN_MAX_BYTES) continue;
          const url = inlineImageDataUrl(p);
          if (url) urls.push(url);
        } catch {
          // 文件被移动/删除时跳过该图，保留其它图。
        }
      }
      if (urls.length) out[m.id] = urls;
    }
    return out;
  }

  /** session.markPlanImplemented — 标记某计划消息为已实施（一次性按钮状态持久化）。
   *  委托 SessionManager：await 落盘 + 推送渲染层同步内存标记（防陈旧内存回写覆盖）。 */
  private async sessionMarkPlanImplemented(params: Record<string, unknown>): Promise<{ ok: boolean }> {
    const meta = requireRemoteSession(this.deps.sessions, params.sessionId);
    const messageId = typeof params.messageId === 'string' ? params.messageId : undefined;
    if (!messageId) return { ok: false };
    const changed = await this.deps.sessions.markPlanImplemented(meta.id, messageId);
    if (changed) this.deps.service.push('session.invalidate', { sessionId: meta.id });
    return { ok: true };
  }


  /** getRuntime 必须给手机端「打开会话即可见思考深度选择器」的确定视图：
   *  codex/claude/omp 由 buildRuntimeView 静态兜底；kimi/opencode/dsh 依赖
   *  模型目录，这里在缺省时补一次水合再返回（warmUp 并发水合只做去重），
   *  避免手机端 warmUp 与 getRuntime 竞态拿到空 thinking 后不再重试。
   *  模型展示名同理由此兜底：目录型引擎（codex/omp/opencode/dsh）缺 labels
   *  时补一次水合 —— 手机端不持有目录，缺投影就只能显示原始 slug。 */
  private async sessionGetRuntime(params: Record<string, unknown>): Promise<unknown> {
    const meta = requireRemoteSessionOrSidechatAllowArchived(this.deps.sessions, params.sessionId);
    let view = this.deps.service.buildRuntimeView(meta);
    const needsThinking = !view.thinking && (meta.engine === 'kimi' || meta.engine === 'opencode' || meta.engine === 'dsh' || meta.engine === 'pi');
    const needsLabels = !view.models.labels && CATALOG_LABEL_ENGINES[meta.engine];
    if (needsThinking || needsLabels) {
      await this.hydrateEngineCatalog(meta);
      view = this.deps.service.buildRuntimeView(meta);
    }
    return view;
  }

  private publicSettings(): PublicSettings {
    return toPublicSettings(this.deps.settings.get());
  }

  /** subagent.getApplyStatus — 子代理配置生效进度的**全量快照**（每个有子代理
   *  能力的引擎都出条目，含 pending=0）。手机端在连接 / 回前台刷新时拉取：
   *  subagent.applyStatus 实时事件只覆盖在线窗口，断线期间归零或新排队的引擎
   *  补不回来 —— 没有这个快照，设置页会一直挂着永不收敛的假排队。 */
  private subagentApplyStatus(): { statuses: SubagentApplyStatus[] } {
    return { statuses: this.deps.sessions.subagentApplyStatusSnapshot() };
  }

  /** settings.update — 手机端修改公开设置。只接受 PublicSettings 白名单字段，
   *  内部与当前值合并后写回，避免冲掉 vision/browserUse 等未投影的内部字段。 */
  private updateSettings(params: Record<string, unknown>): PublicSettings {
    const before = this.deps.settings.get();
    const sanitized = sanitizeRemotePublicPatch(params, before);
    if (!sanitized) throw new RemoteError(-32602, 'invalid_params');
    // 增量命令字段 → 最终数组（对**权威当前值** before 合并），并剥离命令键。
    // 与桌面 IPC.settingsSet 共用 @shared 的同一份实现：少接一条就会出现「一端改了、
    // 另一端静默不生效」，或 delta 键漏进 settings.json。
    const patch = resolveHiddenModelsDeltaPatch(before, sanitized);
    const next = this.deps.settings.set(patch);
    if (patch.language !== undefined) setMainLang(next.language);
    // 与桌面 IPC.settingsSet 同一条副作用链：手机改引擎级子代理配置，必须立刻推给
    // 活跃 adapter（claude 回合边界热下发）并排队落地（codex/omp 空闲即挂起、
    // opencode/kimi 全空闲换代重启）——少了这一步，桌面上跑着的会话会继续吃旧配置。
    if (patch.subagentRoles !== undefined) {
      this.deps.sessions.refreshSubagentRoles(changedSubagentRoleEngines(before.subagentRoles, next.subagentRoles));
    }
    // 引擎内置代理开关（进程级 env）：与桌面 IPC.settingsSet 同一条副作用链 ——
    // 少了这一步，手机改了开关，桌面上活跃的 claude 会话会继续按旧 env 跑。
    if (patch.builtinAgentSwitches !== undefined || patch.builtinAgentTakeovers !== undefined) {
      const engines = new Set<EngineId>([
        ...builtinAgentSwitchEngines(before.builtinAgentSwitches, next.builtinAgentSwitches),
        ...builtinAgentTakeoverEngines(before.builtinAgentTakeovers, next.builtinAgentTakeovers),
      ]);
      if (engines.size) this.deps.sessions.refreshBuiltinAgentOverrides([...engines]);
    }
    if (patch.kimiSubagentModel !== undefined && JSON.stringify(before.kimiSubagentModel) !== JSON.stringify(next.kimiSubagentModel)) {
      this.deps.sessions.requestSubagentApply('kimi');
    }
    this.applyHiddenModelsSideEffects(before, next);
    this.broadcastSettings(next);
    return toPublicSettings(next);
  }

  /** 模型展示黑名单变更后的副作用（**两条写入路径共用**：手机 RPC `settings.update`
   *  与桌面 `IPC.settingsSet`）。少接一条就会出现「一端改了、另一端静默不生效」——
   *  与 `builtinAgentSwitches` 当年踩的是同一个坑（见 ipc.ts:379 的注释）。
   *
   *  两件必须做的事（少任一件用户都会看到「点了没反应」）：
   *   ① 作废聚合目录缓存：`models`（选择面）与 `visibility.rows`（管理面）都由黑名单
   *      派生，60s TTL 内命中旧缓存会让两端都看到改动前的目录；
   *   ② 重推各会话 runtime：手机端选择器读的是 `session.runtime.models.available`，
   *      而它是**服务端**按黑名单过滤好的（remoteService.filterHiddenModels）——
   *      不重推的话，刚隐藏的模型会一直留在手机端会话内的模型选择器里，直到下一次
   *      引擎自己发 models.update（可能永远不来）。
   *
   *  判据用 `hiddenModelsChanged`（排序后比对）而非「键存在」：手机端每次提交都是
   *  增量，但同一集合的重复提交不该触发几十个会话的整份 runtime 重推。 */
  applyHiddenModelsSideEffects(before: AppSettings | undefined, next: AppSettings): void {
    // `before` 缺省 = 该写入路径没带前值（workspace.* 等四条，本就不改黑名单）。
    // 这里**主动容忍 undefined** 而不是靠调用点的 `if (before)`：那条守卫一旦被删掉，
    // 就会在设置写入路径上抛 TypeError（把「改设置」整条链打断），而单测覆盖不到
    // index.ts 的启动闭包 —— 把安全性做进被调方，删守卫也只会退化成「跳过副作用」。
    if (!before) return;
    if (!hiddenModelsChanged(before, next)) return;
    invalidateEngineSettingsCatalog();
    for (const meta of this.deps.sessions.list()) {
      if (isRemoteEventVisible(meta)) this.deps.service.pushRuntimeFor(meta.id);
    }
  }

  /** 主进程侧 settings 落库后的统一广播出口（桌面渲染层 + 在线手机端）。
   *  桌面渲染层的 settings 快照只在初始化 / 自身写入时刷新，主进程直写的变更
   *  （典型：手机端建命名工作区 / 会话工作区重绑自动建实体）不推就会让渲染层
   *  拿着旧快照渲染 —— 侧栏 groupSessions 的 wsIds 匹配不上新 workspaceId，
   *  会话被降级按 cwd 归进「Projects」，工作区自定义名字随之消失；手机端同样
   *  会拿着旧快照继续渲染 / 回写。 */
  private broadcastSettings(next: AppSettings): void {
    this.deps.onSettingsChanged?.(next);
    this.deps.service.push('settings.updated', toPublicSettings(next));
  }


  // ------------------------------------------------------- 手机系统通知

  private pushConfig(): WebPushConfig {
    return this.deps.webPush.config();
  }

  private pushStatus(ctx: RpcCtx): { registered: boolean } {
    return { registered: this.deps.webPush.hasSubscriptionFor(ctx.deviceId) };
  }

  private pushList(): RemotePushDeviceView[] {
    const devices = new Map(this.deps.registry.list().map((d) => [d.deviceId, d]));
    return this.deps.webPush.list(devices);
  }

  private pushRemove(params: Record<string, unknown>): RemotePushDeviceView[] {
    const deviceId = str(params.deviceId, 'deviceId', 64);
    this.deps.webPush.unregister(deviceId);
    return this.pushList();
  }

  private pushRegister(params: Record<string, unknown>, ctx: RpcCtx): { ok: true } {
    const p = params ?? {};
    const sub = p.subscription;
    if (!sub || typeof sub !== 'object') throw new RemoteError(-32602, 'invalid_params: subscription');
    return this.deps.webPush.register(ctx.deviceId, sub);
  }

  private pushUnregister(ctx: RpcCtx): { ok: true } {
    this.deps.webPush.unregister(ctx.deviceId);
    return { ok: true };
  }

  private async pushTest(ctx: RpcCtx): Promise<{ ok: boolean; reason?: 'no_subscription' | 'send_failed' }> {
    const payload: WebPushPayload = {
      title: 'CyberSlots Remote',
      body: '系统通知已接通，点击回到 CyberSlots。',
      url: '#home',
      tag: 'cyberslots:test',
    };
    const result = await this.deps.webPush.sendToDevice(ctx.deviceId, payload);
    if (!result) return { ok: false, reason: 'no_subscription' };
    return result.status === 'sent' ? { ok: true } : { ok: false, reason: 'send_failed' };
  }

  private usageStats(params: Record<string, unknown>): UsageStatsResult {
    const startTs = Number(params.startTs);
    const endTs = Number(params.endTs);
    if (!Number.isFinite(startTs) || !Number.isFinite(endTs) || startTs > endTs) {
      throw new RemoteError(-32602, 'invalid_params: startTs/endTs');
    }
    const engine = params.engine == null || params.engine === '' ? undefined : coerceEngineId(str(params.engine, 'engine', 64));
    const query: UsageStatsQuery = { startTs, endTs, engine };
    return this.deps.sessions.usageStats(query);
  }

  private sessionUsageCost(params: Record<string, unknown>): SessionUsageCost {
    const meta = requireRemoteSession(this.deps.sessions, params.sessionId);
    return this.deps.sessions.sessionUsageCost(meta.id);
  }

  /** session.turnUsageCosts — 手机端回合信息 tip 的单回合预估费用。
   *  **只收 messageId**：用量快照由主进程按权威消息库现读（客户端不可信、
   *  也避免把 byModel 等计费细节投影上线）；费率表恒留在主进程。 */
  private sessionTurnUsageCosts(params: Record<string, unknown>): RemoteTurnUsageCost[] {
    const meta = requireRemoteSessionOrSidechatAllowArchived(this.deps.sessions, params.sessionId);
    const raw = params.messageIds;
    if (!Array.isArray(raw) || raw.length === 0) return [];
    if (raw.length > 500) throw new RemoteError(-32602, 'invalid_params: messageIds');
    const ids = new Set<string>();
    for (const id of raw) {
      if (typeof id !== 'string' || !id) throw new RemoteError(-32602, 'invalid_params: messageIds');
      ids.add(id);
    }
    const all = this.deps.sessions.getMessages(meta.id);
    const requests: TurnUsageCostRequest[] = [];
    for (const m of all) {
      if (m.kind !== 'turn_end' || !ids.has(m.id)) continue;
      requests.push({
        messageId: m.id,
        createdAt: m.createdAt,
        usage: m.usage,
        modelId: m.modelId,
        resolvedModel: m.resolvedModel,
      });
    }
    if (requests.length === 0) return [];
    return this.deps.sessions.turnUsageCosts(meta.id, requests).map((c) => ({
      messageId: c.messageId,
      cost: c.cost,
      currency: c.currency,
    }));
  }

  private cronList(): RemoteCronTask[] {
    const metas = this.deps.sessions.list();
    const out: RemoteCronTask[] = [];
    for (const t of this.deps.cron.list()) {
      const projected = toRemoteCronTask(t, metas);
      if (projected) out.push(projected);
    }
    return out;
  }

  /** cron 任务变更广播（CronService.onChanged 由 RemoteService 接线）：任务触发
   *  消耗（一次性任务自动停用/删除、执行结果回写）等主进程侧变更也实时推手机端，
   *  与桌面 cron:changed 推送同源，避免移动端任务列表陈旧。返回全量投影列表。 */
  pushCronUpdated(): RemoteCronTask[] {
    const list = this.cronList();
    this.deps.service.push('cron.updated', { items: list });
    return list;
  }

  /** cron.runs — 多目标批量任务的运行台账（firedAt 倒序，可带 taskId 过滤）。
   *  只放行手机端可见任务的台账（与 cron.list 投影过滤同口径）。 */
  private cronRuns(params: Record<string, unknown>): { runs: CronRun[] } {
    const taskId = typeof params.taskId === 'string' && params.taskId ? params.taskId : undefined;
    const visible = new Set(this.cronList().map((t) => t.id));
    return { runs: this.deps.cron.listRuns(taskId).filter((r) => visible.has(r.taskId)) };
  }

  /** cron.cancelRun — 温和取消进行中的 run（不杀在途回合，未派发项记 canceled）。 */
  private cronCancelRun(params: Record<string, unknown>): { ok: true } {
    const runId = str(params.runId, 'runId', 128);
    const visible = new Set(this.cronList().map((t) => t.id));
    const runRec = this.deps.cron.listRuns().find((r) => r.id === runId);
    if (!runRec || !visible.has(runRec.taskId)) throw new RemoteError(4004, 'run not found');
    this.deps.cron.cancelRun(runId);
    return { ok: true };
  }

  /** 运行台账变更广播（CronService.onRunsChanged 由 RemoteService 接线）：
   *  run/item 每次状态迁移即推全量（封顶 50 条），与桌面 cron:runs-changed 同源。 */
  pushCronRunsUpdated(): void {
    const visible = new Set(this.cronList().map((t) => t.id));
    this.deps.service.push('cron.runsUpdated', { runs: this.deps.cron.listRuns().filter((r) => visible.has(r.taskId)) });
  }

  /** cron.save — 新建/编辑定时任务（upsert，与桌面 IPC cron:save 同源语义）。
   *  兼容两种调用：`{ task }` 包装，或直接把任务字段放在 params 顶层。
   *  附件支持桌面路径字符串，也支持手机新上传的 base64 图片载荷。 */
  private async cronSave(params: Record<string, unknown>): Promise<RemoteCronTask[]> {
    const raw = params.task && typeof params.task === 'object' && !Array.isArray(params.task) ? params.task : params;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new RemoteError(-32602, 'invalid_params: task');
    }
    const p = raw as Record<string, unknown>;
    const sessionId = typeof p.sessionId === 'string' && p.sessionId ? p.sessionId : undefined;
    if (sessionId) {
      // 手机端只能操作可见会话的绑定任务；归档/隐藏会话由 CronService 兜底。
      requireRemoteSession(this.deps.sessions, sessionId);
    }
    // 多目标绑定白名单：非空 string 数组、去重（绑定总数不设限——机器负载由
    // 并行派发并发窗口保护；存在性/可见性由 CronService 运行时兜底，run 内按
    //  item 记 skipped）。
    const sessionIds = Array.isArray(p.sessionIds)
      ? [...new Set(p.sessionIds.filter((x): x is string => typeof x === 'string' && !!x.trim()))]
      : undefined;
    const switchEngine =
      typeof p.switchEngine === 'string' && (REMOTE_ENGINE_IDS as string[]).includes(p.switchEngine)
        ? (p.switchEngine as EngineId)
        : undefined;
    const taskId = typeof p.id === 'string' ? p.id : '';
    const task: CronTask = {
      id: taskId,
      name: str(p.name, 'name', 200),
      cron: typeof p.cron === 'string' ? p.cron : '',
      crons: Array.isArray(p.crons) ? p.crons.filter((x): x is string => typeof x === 'string').slice(0, 64) : undefined,
      prompt: str(p.prompt, 'prompt', MAX_SEND_TEXT_CHARS),
      engine: str(p.engine, 'engine', 64) as EngineId,
      cwd: typeof p.cwd === 'string' ? p.cwd : '',
      modelId: typeof p.modelId === 'string' ? p.modelId : undefined,
      effort: typeof p.effort === 'string' ? p.effort : undefined,
      workspaceId: typeof p.workspaceId === 'string' ? p.workspaceId : undefined,
      attachments: undefined,
      sessionId,
      sessionIds,
      serial: typeof p.serial === 'boolean' ? p.serial : undefined,
      stopOnError: typeof p.stopOnError === 'boolean' ? p.stopOnError : undefined,
      switchEngine,
      agentPreset: sanitizeCronAgentPreset({
        engine: str(p.engine, 'engine', 64),
        switchEngine,
        sessionId,
        sessionIds,
        agentPreset: p.agentPreset,
      }),
      handover: parseCronHandover(p.handover),
      onceAt: typeof p.onceAt === 'number' && Number.isFinite(p.onceAt) ? p.onceAt : undefined,
      onceAfter: p.onceAfter === 'delete' ? 'delete' : p.onceAfter === 'disable' ? 'disable' : undefined,
      enabled: typeof p.enabled === 'boolean' ? p.enabled : true,
      createdAt: typeof p.createdAt === 'number' ? p.createdAt : 0,
    };
    const attachments = await this.ingestCronAttachments(p.attachments, taskId);
    if (attachments.length) task.attachments = attachments;
    // 推送走 CronService.onChanged（persist 单点触发），这里只回传全量列表。
    this.deps.cron.save(task);
    return this.cronList();
  }

  /** cron.save 的附件落盘：保留桌面路径字符串；base64 载荷（图片或文档）先写入
   *  userData/remote-attachments/cron-upload/<taskId>/，再由 CronService
   *  materializeAttachments 复制到任务自有托管目录。
   *
   *  校验复用 `ingestAttachments`（与 session.send 同一份类型/张数/体积判据）——
   *  文档不再被图片白名单拒绝；拒绝仍先于任何落盘。 */
  private async ingestCronAttachments(raw: unknown, taskId: string): Promise<string[]> {
    const { paths, uploads } = splitCronAttachments(raw);
    if (uploads.length) {
      const root = join(app.getPath('userData'), 'remote-attachments', 'cron-upload');
      // 目录名与 CronService 的托管目录**共用同一真源**（原先是本文件手抄的一份
      // sanitize，两处若分叉会出现「中转落在 A、物化读 B」的静默失配）。
      const saved = await this.ingestAttachments(sanitizeCronTaskId(taskId), uploads, cronAttachmentLimits(), root);
      paths.push(...saved);
    }
    return paths.slice(0, 64);
  }

  /** cron.delete — 删除定时任务（与桌面 IPC cron:delete 同源语义）。
   *  推送走 CronService.onChanged（persist 单点触发），这里只回传全量列表。 */
  private cronDelete(params: Record<string, unknown>): RemoteCronTask[] {
    const id = str(params.id, 'id', 128);
    this.deps.cron.delete(id);
    return this.cronList();
  }

  // ------------------------------------------------------------- 动作实现

  private async sessionSend(params: Record<string, unknown>, ctx: RpcCtx): Promise<{ accepted: true; messageId: string }> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSessionOrSidechat(sessions, params.sessionId);
    const text = str(params.text, 'text', MAX_SEND_TEXT_CHARS);
    const hasAttachments = Array.isArray(params.attachments) && params.attachments.length > 0;
    if (!text.trim() && !hasAttachments) throw new RemoteError(-32602, 'invalid_params: text');
    const nonce = str(params.nonce, 'nonce', 64);
    if (!NONCE_RE.test(nonce)) throw new RemoteError(-32602, 'invalid_params: nonce');

    // busy 预检：running/awaiting 一律拒绝（手机端转排队）。starting 放行 ——
    // 与桌面渲染层 sendPromptTo 同语义：主进程 prompt 会先等引擎启动完再投递；
    // 若把 starting 折进队列，新建会话没有可依赖的 turn.ended 触发点，首条消息会滞留。
    // closed 不拦 —— 桌面语义里它是懒挂起标记，prompt 会自动复活（同桌面行为）。
    if (meta.status === 'running' || meta.status === 'awaiting') {
      throw new RemoteError(4009, 'busy');
    }
    if (sessions.isDispatching(meta.id) || sessions.isUndoing(meta.id)) throw new RemoteError(4009, 'busy');

    // nonce 去重：同 nonce 重试复用同一 messageId，绝不二次投递。
    // 响应已改为即时返回（见下），TTL 只覆盖网络层重试窗口。
    const key = `${ctx.deviceId}|${meta.id}|${nonce}`;
    const existing = sendInFlight.get(key);
    if (existing) return existing.promise;

    // 附件（手机图片 + 文档）：先分类校验再落盘，失败即整个请求报错（不产生半条消息）。
    // 文件引用（魔法贴）：会话工作区边界校验（resolveSessionFs），合并进消息附件。
    const fileRefPaths = this.ingestFileAttachments(meta, params.fileAttachments);
    const attachmentPaths = [
      ...(await this.ingestAttachments(meta.id, params.attachments, sessionAttachmentLimits(meta.engine))),
      ...fileRefPaths,
    ];

    // ⚠ 不能 await prompt()：adapter.prompt 语义 = 等到回合结束才 resolve
    // （实测长回合 871s），await 会把 RPC 拖过手机端超时 → 手机误判失败、
    // 撤气泡回显输入框。与桌面渲染层同构：announce 后台投递、状态走事件推送。
    const messageId = randomUUID();
    this.autoTitleRemote(meta.id, text, fileRefPaths);
    sessions.announceUser(meta.id, text, attachmentPaths.length ? attachmentPaths : undefined, messageId);
    // 思考深度所见即所得：与桌面 sendPromptTo 同解析口径。会话显式选档优先；
    // 未显选时 codex/kimi/claude/omp 下发 buildRuntimeView 解析出的默认档，
    // opencode/dsh 无默认声明则不下发、跟随引擎当前档。
    const effort = this.deps.service.promptEffort(meta);
    // sidechat 只读护栏（kimi/opencode）：投引擎文本前置只读指令，气泡仍显示原文
    // （对齐桌面 sendPromptTo 的 enginePrefix 语义；codex 分支由 plan 模式硬隔离）。
    const engineText = meta.sidechat && sidechatNeedsGuard(meta.engine) ? `${SIDECHAT_GUARD}\n\n${text}` : text;
    // displayText 显式下发：announceUser 先落的是显示文本，若 prompt 落库仍用
    // engineText，同 id 的原位替换会把护栏写进气泡（与桌面同一条双轨口径）。
    // .catch 不再静默吞：投递期被中止/启动失败在手机端本不可见（气泡已由
    // announceUser 落库，refetch 必命中），但必须留痕才能排查「消息在库里、
    // 引擎没跑」这一类假成功（字段只含 id 与原因，无正文）。
    void sessions
      .prompt(meta.id, engineText, attachmentPaths.length ? attachmentPaths : undefined, effort, messageId, 'user', { displayText: text })
      .then((delivery) => {
        if (!delivery.delivered) {
          log.warn(SCOPE, 'remote send dispatch aborted before reaching engine', {
            sessionId: meta.id,
            messageId,
            reason: delivery.reason,
            persisted: delivery.persisted,
            phase: delivery.phase,
          });
        }
      })
      .catch((err) => {
        log.error(SCOPE, 'remote send dispatch failed', { sessionId: meta.id, messageId }, err instanceof Error ? err : undefined);
      });
    log.info(SCOPE, 'session send accepted', { sessionId: meta.id, chars: text.length, attachments: attachmentPaths.length });

    const result = { accepted: true as const, messageId };
    const entry: SendInFlightEntry = { promise: Promise.resolve(result) };
    sendInFlight.set(key, entry);
    setTimeout(() => {
      if (sendInFlight.get(key) === entry) sendInFlight.delete(key);
    }, SEND_DEDUPE_TTL_MS).unref();
    return result;
  }

  /** session.goalSet：手机端提交引擎原生 Goal（桌面 Composer 目标模式发送同语义）。
   *  busy 预检：具备中途替换能力（goalLiveEdit）的引擎放行直发（替换原 goal 继续
   *  任务）；其余同 session.send（4009 → 手机转排队，goal 标记随队列项落桌面 FIFO，
   *  派发时走 setGoalTo）；nonce 去重同 send（超时重试复用原 nonce 防重复创建）。
   *  objective 先经 user.echo(sentAsGoal) 落账再下发 —— 引擎 goal 通道不产出用户
   *  消息，不落账则目标文本在手机/桌面消息流里都不可见（渲染层无远程撤气泡通道，
   *  故顺序同 send：先 echo 后投递，失败后残留气泡仍是用户真实输入）。
   *  与 prompt 不同，setGoal await 的只是目标创建（含懒启动/视觉转写/首回合认领），
   *  不是回合执行，可直接随 RPC 返回结果让手机端感知失败。 */
  private async sessionGoalSet(params: Record<string, unknown>, ctx: RpcCtx): Promise<{ accepted: true; messageId: string }> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSession(sessions, params.sessionId);
    const objective = str(params.text, 'text', MAX_SEND_TEXT_CHARS);
    if (!objective.trim()) throw new RemoteError(-32602, 'invalid_params: text');
    const nonce = str(params.nonce, 'nonce', 64);
    if (!NONCE_RE.test(nonce)) throw new RemoteError(-32602, 'invalid_params: nonce');
    // 中途替换能力（goalLiveEdit，codex 线程级元数据与回合正交）：busy 也放行
    // 直发 —— 这是「替换原 goal 继续任务」而非排队等新 goal。不支持的引擎维持
    // 4009（手机转排队，回合结束后按 goal 补发）。投递在途/回退中仍一律拦截。
    const liveEdit = meta.capabilities?.goalLiveEdit ?? engineSupportsGoalLiveEdit(meta.engine);
    if (!liveEdit && (meta.status === 'running' || meta.status === 'awaiting')) {
      throw new RemoteError(4009, 'busy');
    }
    if (sessions.isDispatching(meta.id) || sessions.isUndoing(meta.id)) throw new RemoteError(4009, 'busy');
    const key = `${ctx.deviceId}|${meta.id}|${nonce}`;
    const existing = goalInFlight.get(key);
    if (existing) return existing.promise;
    const goalFileRefPaths = this.ingestFileAttachments(meta, params.fileAttachments);
    const attachmentPaths = [
      ...(await this.ingestAttachments(meta.id, params.attachments, sessionAttachmentLimits(meta.engine))),
      ...goalFileRefPaths,
    ];
    const promise = (async (): Promise<{ accepted: true; messageId: string }> => {
      const messageId = randomUUID();
      this.autoTitleRemote(meta.id, objective, goalFileRefPaths);
      sessions.announceUser(meta.id, objective, attachmentPaths.length ? attachmentPaths : undefined, messageId, { sentAsGoal: true });
      try {
        // userMessageId 必须传：setGoalInner 落库后若投递失败会按该 id 回滚这条
        // 「Sent as goal」气泡。旧实现漏传 → 守卫不成立 → 手机端报失败并撤气泡、
        // 而**桌面库里那条气泡仍在**，用户按提示重发即产生第二条同文本消息
        //（2026-10-01 审核发现的「已落库却报失败」错位）。
        await sessions.setGoal(meta.id, objective, attachmentPaths.length ? attachmentPaths : undefined, messageId);
      } catch (err) {
        // 业务错误透传 message（同 sessionUndo 的 4000 模式）：kimi「已有进行中的
        // Goal，请先停止当前回合再改目标」/「引擎不支持原生 Goal」这类可操作指导
        // 若被统一 -32603 掩码吞掉，手机端只剩「目标创建失败」无从知道怎么办。
        throw err instanceof RemoteError ? err : new RemoteError(4000, (err instanceof Error ? err.message : String(err)).slice(0, 160));
      }
      log.info(SCOPE, 'session goal set via remote', { sessionId: meta.id, chars: objective.length, attachments: attachmentPaths.length });
      return { accepted: true as const, messageId };
    })();
    const entry: SendInFlightEntry = { promise };
    goalInFlight.set(key, entry);
    // 去重台账只承担「网络层重试窗口」——失败结果不应被后续重试复用，立即撤账。
    promise.catch(() => {
      if (goalInFlight.get(key) === entry) goalInFlight.delete(key);
    });
    setTimeout(() => {
      if (goalInFlight.get(key) === entry) goalInFlight.delete(key);
    }, SEND_DEDUPE_TTL_MS).unref();
    return promise;
  }

  /** session.goalControl：手机端暂停/继续/清除引擎原生 Goal（桌面 GoalBar 控制面
   *  同语义）。clear 与「同时停止当前回合」的组合由手机端自行先调 session.cancel
   * （同桌面 GoalDeleteDialog 先停后清 —— cancel 内部会先 pause goal 防中断后
   *  自动续跑）。控制动作不做 busy 校验：桌面 GoalBar 随时可点，pause/clear 本身
   *  就是给执行中的 goal 用的。 */
  private async sessionGoalControl(params: Record<string, unknown>): Promise<Record<string, never>> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSession(sessions, params.sessionId);
    assertNotUndoing(sessions, meta);
    const action = str(params.action, 'action', 16) as GoalControlAction;
    if (action !== 'pause' && action !== 'resume' && action !== 'clear') {
      throw new RemoteError(-32602, 'invalid_params: action');
    }
    try {
      await sessions.controlGoal(meta.id, action);
    } catch (err) {
      // 同 sessionGoalSet：「引擎不支持原生 Goal」等业务错误透传，不吃 -32603 掩码。
      throw err instanceof RemoteError ? err : new RemoteError(4000, (err instanceof Error ? err.message : String(err)).slice(0, 160));
    }
    log.info(SCOPE, 'goal control via remote', { sessionId: meta.id, action });
    return {};
  }

  /** 首条消息自动命名（远端路径补齐）：桌面渲染层在 sendPromptTo 里做这件事，
   *  手机 session.send 直达主进程不经渲染层 —— 这里同口径复刻（chatStore.
   *  autoTitleSession）：仍是默认标题哨兵（新会话 / New chat）时命名；设置为
   *  AI 生成的等 AI 结果一次性落名（不先落截取式，避免「哨兵→截取→AI」两跳
   *  闪烁），失败/未配置回退截取式，期间被改名（标题离开哨兵）则放弃，
   *  绝不阻塞发送。rename 走 sessions.rename → touch，标题经 session.updated
   *  / listChanged 推回手机。 */
  private autoTitleRemote(sessionId: string, text: string, stripFileRefPaths?: readonly string[]): void {
    const sessions = this.deps.sessions;
    const meta = sessions.list().find((s) => s.id === sessionId);
    if (!meta || !(meta.title === '新会话' || meta.title === 'New chat')) return;
    const startTitle = meta.title;
    // 魔法贴标记前置的消息：命名时先剥掉已知文件引用标记，防标题变成
    // 「main.ts(D:/proj/mai…」；剥空（纯标记消息）回退原文截取。
    const titleText = stripFileRefPaths?.length ? extractFileChips(text, stripFileRefPaths).text || text : text;
    const fallback = titleText.trim().slice(0, 24) || startTitle;
    const applyFallback = (): void => {
      const cur = sessions.list().find((s) => s.id === sessionId);
      if (cur && cur.title === startTitle && fallback !== startTitle) sessions.rename(sessionId, fallback);
    };
    const tg = this.deps.settings.get().titleGen;
    if (!tg || tg.mode !== 'ai' || !titleText.trim() || !this.deps.directUsage) {
      applyFallback();
      return;
    }
    void generateTitle(tg, titleText, this.deps.directUsage)
      .then((ai) => {
        const cur = sessions.list().find((s) => s.id === sessionId);
        if (!cur || cur.title !== startTitle) return;
        if (ai) {
          sessions.rename(sessionId, ai);
          log.info(SCOPE, 'session auto-titled via remote', { sessionId });
        } else applyFallback();
      })
      .catch((err: unknown) => {
        log.warn(SCOPE, 'remote auto title failed', { sessionId }, err instanceof Error ? err : undefined);
        applyFallback();
      });
  }

  /** 手机端附件（图片 + 文档）校验 + 落盘。缺省/空数组 → []；非法即抛 RemoteError。
   *
   *  类型 / 张数 / 体积判据全部收口在 `@shared/mobileAttachmentPolicy` 的
   *  `planAttachments`（经 `./attachmentStore` 的 `planRemoteAttachments` 映射错误码），
   *  这里只保留「先校验、后落盘」的顺序：拒绝必须先于任何落盘与消息落账。
   *  `root` 只给 cron 用（中转目录 `remote-attachments/cron-upload`），默认会话根。 */
  private async ingestAttachments(
    sessionId: string,
    raw: unknown,
    limits: AttachmentIngestLimits = {},
    root: string = this.attachmentRoot(),
  ): Promise<string[]> {
    const items = planRemoteAttachments(raw, limits);
    try {
      return await saveRemoteAttachments(root, sessionId, items);
    } catch (err) {
      log.warn(SCOPE, 'attachment save failed', { sessionId }, err instanceof Error ? err : undefined);
      throw new RemoteError(-32603, 'attachment_save_failed');
    }
  }

  /** 附件根目录（userData/remote-attachments）。 */
  private attachmentRoot(): string {
    return join(app.getPath('userData'), 'remote-attachments');
  }

  /** session.send 系 fileAttachments（手机端文件魔法贴路径）校验：必须为绝对路径且
   *  落在会话 workspace 根之一（resolveSessionFs 词法边界，与 fs.* 同闸口），
   *  防手机端越权把任意磁盘文件引为 prompt 附件；返回归一化路径。
   *  失败时在 data.path 回带**是哪一条引用**出错：手机端发送失败提示要点名该胶囊，
   *  否则用户面对多条引用无从判断该删哪个。 */
  private ingestFileAttachments(meta: SessionMeta, raw: unknown): string[] {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw)) throw new RemoteError(-32602, 'invalid_params: fileAttachments');
    if (raw.length > MAX_FILE_ATTACHMENTS) throw new RemoteError(-32602, 'invalid_params: too many file attachments');
    return raw.map((p) => {
      const s = str(p, 'fileAttachments[]', 1024);
      try {
        return resolveSessionFs(meta, s).target;
      } catch {
        throw new RemoteError(-32602, 'invalid_params: file_attachment', { path: s });
      }
    });
  }

  /** session.enqueue：手机端在会话忙碌时排队 —— 委托给桌面渲染层队列（唯一
   *  权威）：桌面同款可见、outbox.json 落盘、回合结束自动派发；手机端只镜像
   *  展示不重复派发。真正空闲（无运行态且无投递在途）才回 4005，手机端降级为直接发送。 */
  private async sessionEnqueue(params: Record<string, unknown>): Promise<{ ok: true }> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSession(sessions, params.sessionId);
    const text = str(params.text, 'text', MAX_SEND_TEXT_CHARS);
    const hasAttachments = Array.isArray(params.attachments) && params.attachments.length > 0;
    if (!text.trim() && !hasAttachments) throw new RemoteError(-32602, 'invalid_params: text');
    if (sessions.isUndoing(meta.id)) throw new RemoteError(4009, 'undoing');
    const busy = meta.status === 'starting' || meta.status === 'running' || meta.status === 'awaiting';
    // 投递在途（dispatching）同样是忙碌态：桌面 Composer 在 dispatching 期间也会把
    // 新消息折进 outbox。此前把 dispatching 当 not_busy，手机会退回 session.send，
    // 产生「主对话气泡闪一下再进等待队列」的双跳。
    if (!busy && !sessions.isDispatching(meta.id)) throw new RemoteError(4005, 'not_busy');
    const clientId = params.clientId === undefined ? undefined : str(params.clientId, 'clientId', 64);
    // goal 标记随队列项落桌面 FIFO（桌面 QueuedMessage.goal），回合结束派发时
    // 走 setGoalTo 而非普通 prompt —— 与桌面 Composer 目标模式 busy 入队同语义。
    const goal = params.goal === true;
    const attachmentPaths = [
      ...(await this.ingestAttachments(meta.id, params.attachments, sessionAttachmentLimits(meta.engine))),
      ...this.ingestFileAttachments(meta, params.fileAttachments),
    ];
    // ack 红线：必须等渲染层实际应用队列变更（桌面队列是唯一权威：可见/outbox
    // 落盘/回合结束派发）。渲染帧不可用/回执超时/应用失败 → 抛错让手机端走本机
    // 兜底队列（带 fallbackForClientId 防双发），绝不返回「假成功」。
    try {
      await sessions.enqueueRemote(meta.id, text, attachmentPaths.length ? attachmentPaths : undefined, clientId, goal);
    } catch (err) {
      log.warn(SCOPE, 'session enqueue renderer ack failed', { sessionId: meta.id }, err instanceof Error ? err : undefined);
      throw new RemoteError(-32000, 'desktop_queue_unavailable');
    }
    log.info(SCOPE, 'session enqueued via remote', { sessionId: meta.id, chars: text.length, attachments: attachmentPaths.length, goal });
    return { ok: true };
  }

  /** session.steerQueued：手机端引导排队消息进当前回合（桌面 QueuePanel steer
   *  同语义）。synced 项（已委托桌面队列）转发 remote.steer 事件给渲染层，按
   *  id 命中队列项后走桌面 steerQueued 全语义（空闲→直接发送 / 注入 / 不可
   *  注入降级队首），故不做忙碌前置校验；本机队列项（桌面不知道）忙碌时直接
   *  走 SessionManager.steer 注入运行中回合，返回 steered 供手机端决定移除或
   *  降级队首。空闲回 4005，手机端降级直发。 */
  private async sessionSteerQueued(params: Record<string, unknown>): Promise<RemoteSteerQueuedResult> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSession(sessions, params.sessionId);
    const text = str(params.text, 'text', MAX_SEND_TEXT_CHARS);
    const hasAttachments = Array.isArray(params.attachments) && params.attachments.length > 0;
    // synced 项本身已在桌面队列中携带附件，手机端 guide 时不需重传附件；
    // 因此图片-only 的排队项也允许以空文本引导。
    if (!text.trim() && !hasAttachments && params.synced !== true) throw new RemoteError(-32602, 'invalid_params: text');
    if (sessions.isUndoing(meta.id)) throw new RemoteError(4009, 'undoing');
    const id = params.id === undefined ? undefined : str(params.id, 'id', 64);
    if (params.synced === true) {
      if (!id) throw new RemoteError(-32602, 'invalid_params: id');
      // 等渲染层应用回执；未命中队列项/渲染帧不可用 → 抛错让手机端清 steering
      // 并拉权威快照对账，不再「toast 已请求引导但桌面从未收到」。超窗只代表
      // 本次 RPC 不再等待：原操作可能仍在途，返回 pending，迟到 ack 不改已回结果。
      try {
        await sessions.steerRemoteQueued(meta.id, id, text);
      } catch (err) {
        if (err instanceof RemoteQueueAckTimeoutError) {
          log.info(SCOPE, 'queued steer renderer ack pending', { sessionId: meta.id });
          return { ok: true, pending: true };
        }
        log.warn(SCOPE, 'queued steer renderer ack failed', { sessionId: meta.id }, err instanceof Error ? err : undefined);
        throw new RemoteError(-32000, 'desktop_queue_unavailable');
      }
      log.info(SCOPE, 'queued steer forwarded via remote', { sessionId: meta.id, chars: text.length });
      return { ok: true };
    }
    const busy = meta.status === 'starting' || meta.status === 'running' || meta.status === 'awaiting';
    if (!busy && !sessions.isDispatching(meta.id)) throw new RemoteError(4005, 'not_busy');
    const attachmentPaths = [
      ...(await this.ingestAttachments(meta.id, params.attachments, sessionAttachmentLimits(meta.engine))),
      ...this.ingestFileAttachments(meta, params.fileAttachments),
    ];
    const steered = await sessions.steer(meta.id, text, attachmentPaths.length ? attachmentPaths : undefined, id);
    log.info(SCOPE, 'queued steer via remote', { sessionId: meta.id, chars: text.length, attachments: attachmentPaths.length, steered });
    return { ok: true, steered };
  }

  /** session.cancelSteer：手机端撤回一条已受理、尚未消费的 steer。
   *  返回引擎裁决（cancelled/consumed/unsupported/unknown）；手机端按结果清
   *  steering 或如实提示，不静默删除队列项。 */
  private async sessionCancelSteer(params: Record<string, unknown>): Promise<{ ok: true; result: SteerCancelResult }> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSession(sessions, params.sessionId);
    const messageId = str(params.messageId, 'messageId', 128);
    if (sessions.isUndoing(meta.id)) throw new RemoteError(4009, 'undoing');
    const result = await sessions.cancelSteer(meta.id, messageId);
    log.info(SCOPE, 'steer cancel via remote', { sessionId: meta.id, messageId, result });
    return { ok: true, result };
  }

  /** session.removeQueued：手机端删除排队项（含已委托桌面的 synced 项）——转发
   *  渲染层按 id 出队桌面队列；未命中（本机项桌面本无对应）幂等视为已删。
   *  等渲染层应用回执后才返回 ok，失败抛错由手机端拉权威快照回滚。 */
  private async sessionRemoveQueued(params: Record<string, unknown>): Promise<{ ok: true }> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSession(sessions, params.sessionId);
    const id = str(params.id, 'id', 64);
    try {
      await sessions.removeRemoteQueued(meta.id, id);
    } catch (err) {
      log.warn(SCOPE, 'queued remove renderer ack failed', { sessionId: meta.id }, err instanceof Error ? err : undefined);
      throw new RemoteError(-32000, 'desktop_queue_unavailable');
    }
    log.info(SCOPE, 'queued item removed via remote', { sessionId: meta.id });
    return { ok: true };
  }

  /** session.moveQueued：手机端拖拽排序（含 synced 项）——转发渲染层按 id 移到
   *  同序位；两端队列顺序通常一致，分歧时以桌面重排结果为准。同样等回执。 */
  private async sessionMoveQueued(params: Record<string, unknown>): Promise<{ ok: true }> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSession(sessions, params.sessionId);
    const id = str(params.id, 'id', 64);
    if (typeof params.to !== 'number' || !Number.isInteger(params.to) || params.to < 0) {
      throw new RemoteError(-32602, 'invalid_params: to');
    }
    try {
      await sessions.moveRemoteQueued(meta.id, id, params.to);
    } catch (err) {
      log.warn(SCOPE, 'queued move renderer ack failed', { sessionId: meta.id }, err instanceof Error ? err : undefined);
      throw new RemoteError(-32000, 'desktop_queue_unavailable');
    }
    log.info(SCOPE, 'queued item moved via remote', { sessionId: meta.id, to: params.to });
    return { ok: true };
  }

  /** session.getQueued：拉取桌面排队队列投影（手机页面打开/重连时对账一次，
   *  后续增量靠 session.queued 推送）。数据源 = 渲染层推送维护的镜像。 */
  private sessionGetQueued(params: Record<string, unknown>): { sessionId: string; items: RemoteQueuedItem[] } {
    const meta = requireRemoteSession(this.deps.sessions, params.sessionId);
    return { sessionId: meta.id, items: this.deps.service.getQueuedSnapshot(meta.id) };
  }

  private async sessionCancel(params: Record<string, unknown>): Promise<{ goalPauseFailed?: boolean }> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSessionOrSidechat(sessions, params.sessionId);
    assertNotUndoing(sessions, meta);
    const r = await sessions.cancel(meta.id);
    return { goalPauseFailed: r.goalPauseFailed };
  }

  /** session.cancelSubagents — 单独取消运行中的后台子代理（不打断主回合）。
   *  与桌面 IPC 同一条主进程链路；引擎对已结束/未知 id 返回 no-op 成功。 */
  private async sessionCancelSubagents(
    params: Record<string, unknown>,
  ): Promise<{ cancelled: number; noop: number; failed: number }> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSessionOrSidechat(sessions, params.sessionId);
    assertNotUndoing(sessions, meta);
    const raw = params.subagentIds;
    // 上界与相邻方法同口径：每个 id 都是串行引擎 RPC（单次最长 60s），
    // 超长数组可让 handler 挂很久 —— 数组 ≤64、单 id ≤128（引擎 id 远短于此）。
    if (
      !Array.isArray(raw) ||
      raw.length === 0 ||
      raw.length > 64 ||
      raw.some((id) => typeof id !== 'string' || id.length === 0 || id.length > 128)
    ) {
      throw new RemoteError(-32602, 'subagentIds must be a non-empty string array (≤64, each ≤128)');
    }
    return sessions.cancelSubagents(meta.id, raw as string[]);
  }

  /** session.retryCancel — 取消回合级自动重试（客户端链或 omp 引擎内重试）。
   *  与桌面取消按钮同一条主进程链路（SessionManager.cancelAutoRetry）；无在途
   *  重试时 no-op。幂等：引擎侧已结束的重试由适配器 no-op 承接。 */
  private async sessionRetryCancel(params: Record<string, unknown>): Promise<Record<string, never>> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSession(sessions, params.sessionId);
    assertNotUndoing(sessions, meta);
    sessions.cancelAutoRetry(meta.id);
    return {};
  }

  /** session.compact — 手机端主动触发上下文压缩（桌面 ContextRing 同款动作）。
   *  压缩是独立回合：running/awaiting 或投递在途时拒绝（与桌面按钮 busy 同口径）；
   *  starting 放行 —— SessionManager.compact 会等引擎启动完成后再执行 /compact。 */
  private async sessionCompact(params: Record<string, unknown>): Promise<Record<string, never>> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSession(sessions, params.sessionId);
    assertNotUndoing(sessions, meta);
    if (this.compactingSessions.has(meta.id)) throw new RemoteError(4009, 'busy');
    if (
      meta.status === 'running' ||
      meta.status === 'awaiting' ||
      sessions.isDispatching(meta.id)
    ) {
      throw new RemoteError(4009, 'busy');
    }
    this.compactingSessions.add(meta.id);
    try {
      await sessions.compact(meta.id);
      log.info(SCOPE, 'context compaction requested via remote', { sessionId: meta.id, engine: meta.engine });
      // 部分引擎提交即返回（codex/KAP），部分等完整回合收尾；统一补一帧
      // runtime，让手机 ContextRing 尽快反映最新状态，后续仍有 usage.update。
      this.pushRuntime(meta.id);
      return {};
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new RemoteError(4000, msg.slice(0, 200));
    } finally {
      this.compactingSessions.delete(meta.id);
    }
  }

  private async sessionWarmUp(params: Record<string, unknown>, ctx: RpcCtx): Promise<Record<string, never>> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSessionOrSidechat(sessions, params.sessionId);
    assertNotUndoing(sessions, meta);
    const t0 = Date.now();
    await sessions.warmUp(meta.id);
    const warmMs = Date.now() - t0;
    // 目录水合：codex/kimi 等引擎不发 thinking.update，思考档位从引擎目录补齐
    // 并立即回推 runtime —— 手机打开会话后选择器即有可选项。
    const t1 = Date.now();
    await this.hydrateEngineCatalog(meta);
    // 成因：引擎预热与目录水合各占多少 —— 线上 4.5s 那次两者都有嫌疑。
    ctx.diag = { warmMs, hydrateMs: Date.now() - t1 };
    this.pushRuntime(meta.id);
    return {};
  }

  /** 引擎目录 → runtime 兜底表（RemoteService.buildRuntimeView 消费）：**思考档位**
   *  与**模型展示名**。codex 无 catalog 也补通用四档（桌面选择器同款兜底）；
   *  kimi 取 KAP 目录、命不中再回落 config 别名表；opencode/dsh 运行时目录无声明
   *  也保持隐藏。
   *
   *  展示名只有引擎目录里有（手机端不持有目录）—— 缺这份投影时手机端只能显示
   *  原始 slug（provider 前缀剥掉后的技术 id），用户在目录里改的名字两端不一致。
   *  目录**确无展示名**才清表（回落原始 slug）；拉取失败一律跳过，保留旧表防抖动。 */
  private async hydrateEngineCatalog(meta: SessionMeta): Promise<void> {
    try {
      const snap = await loadEngineSnap(false, this.deps.settings);
      let efforts: string[] | undefined;
      let defaultEffort: string | undefined;
      /** 目录条目（成功拉到才赋值）：undefined = 本次不可得 → 不动展示名表。 */
      let catalog: ReadonlyArray<{ slug: string; displayName?: string }> | undefined;
      if (meta.engine === 'codex') {
        const models = snap.codex.catalogModels;
        const entry = models?.find((m) => m.slug === meta.modelId);
        efforts = entry?.efforts ?? CODEX_EFFORTS;
        defaultEffort = [snap.codex.reasoningEffort, entry?.defaultEffort, 'medium'].find((e) => e && efforts?.includes(e)) ?? efforts[efforts.length - 1];
        if (models) catalog = models;
      } else if (meta.engine === 'kimi') {
        // KAP 目录是引擎权威面（含未在 config.toml 声明过的模型）：展示名与思考
        // 档位同源取一次（server 级共享缓存）。目录缺该 id（用户自建别名）时回落
        // config 别名表 —— 别名即展示名，alias/model 两个键都命中。
        const entries = await this.deps.sessions.kimiCatalog().catch(() => []);
        const entry = entries.find((m) => m.model === meta.modelId);
        const cfg = snap.kimi.providers
          .flatMap((p) => p.models)
          .find((m) => m.model === meta.modelId || m.alias === meta.modelId);
        efforts = entry?.efforts ?? cfg?.efforts;
        defaultEffort = entry?.defaultEffort ?? cfg?.defaultEffort;
        // 空表 = 拉取失败或引擎确实没有模型（两者不可区分）→ 不动展示名表，
        // 保留旧表防抖动（与 omp 分支同口径）。
        // alias guard（与桌面 modelCatalogs kimi 分支同判据，契约 260 双端同构）：
        // 引擎 display_name 语义是 `displayName ?? name ?? id`，用户没写
        // display_name 的别名条目会回落到**上游模型 id**（实测：`Kimi K3` →
        // `kimi-k3-1`、`GLM 5.3` → `glm-5.3`）—— 那是技术 id 不是用户起的名，
        // 不得当展示名下发；命中即剔除该条目，手机端回落原始 slug（对 kimi
        // 恒显示 id、不去前缀，与桌面兜底一致）。
        if (entries.length) {
          const cfgs = snap.kimi.providers.flatMap((p) => p.models);
          catalog = entries
            .map((m) => ({ slug: m.model, displayName: m.displayName }))
            .filter((e) => {
              if (!e.displayName) return true;
              const cfg = cfgs.find((c) => c.alias === e.slug);
              return cfg?.model !== e.displayName;
            });
          // 分组权威面（契约 260 的同源投影）：`model` 是 config.toml 的别名键时
          // 前缀推不出 provider（`GLM 5.3`），手机端按前缀分组会把同一 provider
          // 拆成无组头的中间块。空表（旧 CLI 未下发）不动旧表，与 labels 同策。
          const providers: Record<string, string> = {};
          for (const m of entries) if (m.provider) providers[m.model] = m.provider;
          if (Object.keys(providers).length) this.deps.service.setModelProviders('kimi', providers);
        }
      } else if (meta.engine === 'claude') {
        efforts = CLAUDE_EFFORTS;
        defaultEffort = 'max';
      } else if (meta.engine === 'omp') {
        // 启动后会推 thinking.update / thinking_level_changed（runtime 事件优先）；
        // 启动/切模型前先按模型目录水合 off/auto + 精细档（thinking[] 随模型变化，
        // 见 SessionManager.engineEffortsFor），否则切模型后手机端只剩基础两档。
        const info = await this.deps.sessions.engineEffortsFor(meta.engine, meta.modelId);
        efforts = info?.efforts;
        defaultEffort = info?.defaultEffort;
        // 同一次目录（进程级缓存，不额外 spawn）顺带取展示名。目录拉到了
        // （哪怕空）就是权威：空表意味着确实没有展示名 → 清表回落原始 slug。
        const ompCatalog = await fetchOmpCatalogCached().catch(() => null);
        if (ompCatalog && !ompCatalog.error) catalog = ompCatalog.models;
      } else if (meta.engine === 'pi') {
        // Pi 档位值域按模型（目录就绪后由适配器写进进程级缓存）；目录未就绪时
        // 返回 undefined，手机端用 defaultEffortsFor 的超集兜底。
        const info = await this.deps.sessions.engineEffortsFor(meta.engine, meta.modelId);
        efforts = info?.efforts;
        defaultEffort = info?.defaultEffort;
        const piCatalog = getPiCatalog();
        if (piCatalog) {
          catalog = piCatalog.models.map((m) => ({
            slug: m.slug,
            provider: m.provider,
            modelID: m.modelID,
            displayName: m.displayName,
            contextWindow: m.contextWindow,
            efforts: m.thinkingLevels,
            defaultEffort: m.defaultEffort,
          }));
        }
      } else if (meta.engine === 'opencode' || meta.engine === 'dsh') {
        // 运行时目录（opencode serve /config/providers、dsh session/modelCatalog）在
        // SessionManager 手里，经其统一取档；defaultEffort 一并水合，无声明
        // 时手机端显示「跟随默认」且发送侧不下发（同桌面 opencode/dsh 口径）。
        const info = await this.deps.sessions.engineEffortsFor(meta.engine, meta.modelId);
        efforts = info?.efforts;
        defaultEffort = info?.defaultEffort;
        const oc = meta.engine === 'opencode'
          ? await this.deps.opencodeHost?.getCatalog(false).catch(() => null)
          : await this.deps.dshCatalog?.get(false).catch(() => null);
        if (oc && !oc.error) catalog = oc.models;
      }
      if (efforts?.length) this.deps.service.setThinkingFallback(meta.engine, meta.modelId, efforts, defaultEffort);
      if (catalog) {
        this.deps.service.setModelLabels(meta.engine, modelLabelsFrom(catalog));
        // 模型列表兜底投影（契约 380）：fork 后 warmUp 完成前手机端模型抽屉
        // 也能选到目标引擎全目录（「换大模型」不至于只剩当前模型一条）。
        this.deps.service.setModelFallback(meta.engine, catalog.map((m) => m.slug));
      }
    } catch {
      /* 目录探测失败静默（codex/claude/omp 仍有 buildRuntimeView 静态兜底） */
    }
  }

  private pushRuntime(sessionId: string): void {
    this.deps.service.pushRuntimeFor(sessionId);
  }

  /** 远端新建会话（与桌面 NewSessionView 对齐）：cwd='' → 纯聊天 scratch；
   *  cwd=已有项目目录 → work 会话；workspaceId → 多目录工作区会话。
   *  模型/权限等跟随桌面默认链；信任门在 sessions.create 内统一把关。
   *  响应携带完整 SessionSummary：手机端可立即插入本地会话列表并跳转渲染，
   *  省掉「创建 → 再拉 session.list」的第二个往返；旧版手机端忽略多余字段。 */
  private async sessionCreate(params: Record<string, unknown>): Promise<{ sessionId: string; session: SessionSummary }> {
    const engineId = coerceEngineId(str(params.engineId, 'engineId', 64));
    const engines = await this.engineList(false);
    const info = engines.find((e) => e.id === engineId);
    if (!info || !info.available) throw new RemoteError(-32602, 'engine_unavailable');
    const title = typeof params.title === 'string' && params.title.trim() ? params.title.trim().slice(0, 80) : undefined;
    // cwd / workspaceId 二选一：工作区优先（同桌面 create 语义，folders[0] 为 cwd）。
    let cwd = '';
    if (typeof params.cwd === 'string' && params.cwd.trim()) {
      cwd = params.cwd.trim();
      if (cwd.length > 1024 || cwd.includes('\0')) throw new RemoteError(-32602, 'invalid_params: cwd');
    }
    let workspaceId: string | undefined;
    if (typeof params.workspaceId === 'string' && params.workspaceId) {
      workspaceId = params.workspaceId.slice(0, 128);
      if (!this.deps.settings.get().workspaces.some((w) => w.id === workspaceId)) {
        throw new RemoteError(-32602, 'workspace_not_found');
      }
    }
    try {
      const created = await this.deps.sessions.create({
        engine: engineId,
        cwd: workspaceId ? '' : cwd,
        ...(workspaceId ? { workspaceId } : {}),
        title,
        permissionMode: this.deps.settings.get().defaultPermissionMode,
        planMode: this.deps.settings.get().defaultPlanMode,
        // dsh agent preset（仅 dsh 消费）：手机端新建页的模式选择据此下发。
        // 缺省不传 → sessions.create 的默认链（engineDefaults.dsh.agentPreset
        // → dsh 侧 roster 默认）。长度上限与桌面同口径（engineDefaults 的 64）。
        ...(engineId === 'dsh' && typeof params.agentPreset === 'string' && params.agentPreset.trim()
          ? { agentPreset: params.agentPreset.trim().slice(0, 64) }
          : {}),
        // 手机端隔离 worktree 创建入口：布尔透传（不可用目录由主进程类型化报错）。
        ...(params.worktree === true ? { worktree: { mode: 'new' as const } } : {}),
      });
      const session = toSessionSummary(created);
      // 桌面侧栏/托盘立即出现新会话（不等 sessions.json 防抖落盘）；
      // 创建端直接拿响应；其他在线手机端先收到 session.updated 立即上屏。
      this.deps.sessions.notifyMetasChanged();
      this.deps.service.push('session.updated', session);
      log.info(SCOPE, 'session created via remote', { sessionId: created.id, engineId, chatMode: created.chatMode, workspaceId });
      return { sessionId: created.id, session };
    } catch (err) {
      // 未信任目录：映射为可识别错误码并携带 engine/cwd —— 手机端可就地
      // 弹「信任并创建」（trust.confirm 后重试），不必再退回桌面端操作。
      if (err instanceof UntrustedWorkspaceError) {
        throw new RemoteError(4030, 'workspace_untrusted', { engine: err.engine, cwd: err.cwd });
      }
      // worktree 类型化错误：保留 WORKTREE_ 前缀 message 透给手机端归因展示
      // （非 RemoteError 会被 remoteService 统一掩码成 internal_error）。
      if (err instanceof WorktreeError) {
        throw new RemoteError(-32602, err.message);
      }
      throw err;
    }
  }

  /** 已有项目列表（桌面 NewSessionView useProjects 同口径：work 会话按
   *  项目分组键去重，排除已归属工作区者，按最近使用排序）。 */
  private projectList(): RemoteProjectEntry[] {
    const wsIds = new Set(this.deps.settings.get().workspaces.map((w) => w.id));
    const metas = this.deps.sessions.list();
    // 项目排序时间用家族时间戳（分支活动 = 项目最近使用），与桌面 NewSessionView 同口径。
    const familyTimes = computeFamilyTimestamps(metas);
    const byKey = new Map<string, { cwd: string; latest: number }>();
    for (const s of metas) {
      if (!isRemoteVisible(s)) continue;
      if (s.chatMode !== 'work') continue;
      if (s.workspaceId && wsIds.has(s.workspaceId)) continue;
      // worktree 会话归源仓库主工作区根（不暴露 userData 隔离检出，与桌面 NewSessionView 同口径）
      const raw = sessionProjectKey(s);
      if (!raw) continue;
      const k = pathKey(raw);
      // 剥尾分隔符后为空只可能是 POSIX 根（'/'）：回退原路径，别把项目名丢成空串。
      const normalizedCwd = normalize(raw).replace(/[\\/]+$/, '') || raw;
      const slot = byKey.get(k) ?? { cwd: normalizedCwd, latest: 0 };
      slot.latest = Math.max(slot.latest, familyTimes.get(s.id) ?? s.updatedAt);
      byKey.set(k, slot);
    }
    return [...byKey.values()]
      .sort((a, b) => b.latest - a.latest)
      .map((v) => ({ cwd: v.cwd, name: pathBaseName(v.cwd) || v.cwd }));
  }

  /** worktree 开关可用性预查（手机端创建流）：cwd 项目 / workspaceId 工作区二选一。 */
  private async worktreeInspectRpc(params: Record<string, unknown>): Promise<WorktreeInspectResult> {
    const cwd = typeof params.cwd === 'string' ? params.cwd.trim() : '';
    const workspaceId = typeof params.workspaceId === 'string' ? params.workspaceId : '';
    const ws = workspaceId ? this.deps.settings.get().workspaces.find((w) => w.id === workspaceId) : undefined;
    const folders = ws ? ws.folders : cwd && cwd.length <= 1024 && !cwd.includes('\0') ? [cwd] : [];
    return worktreeService.inspect(folders);
  }

  // ---------------------------------------------------------- worktree 合流（手机端面板）
  // 全部包 SessionManager.worktreeMerge* 编排（忙闸/末引用卡口/反映射热重启继承），
  // 本层只做可见性守卫、参数校验、WorktreeError → 可读 message 透传。

  /** 合流 RPC 公共守卫：远程可见 + 是 worktree 会话（否则按参数错误处理）。 */
  private requireWorktreeSession(params: Record<string, unknown>): SessionMeta {
    const meta = requireRemoteSession(this.deps.sessions, params.sessionId);
    if (!meta.worktree) throw new RemoteError(-32602, 'not a worktree session');
    return meta;
  }

  /** 忙闸镜像 assertIdleForWorktreeOps（执行中/启动中/派发中拒绝）——显式预检映射
   *  4009，手机端据 code 置灰/提示；不预检则 SessionManager 抛的普通错误会被掩码成
   *  -32603，手机端无法区分「忙」与「真失败」。 */
  private assertRemoteIdleForMerge(meta: SessionMeta): void {
    if (meta.status === 'running' || meta.status === 'awaiting' || meta.status === 'starting') throw new RemoteError(4009, 'busy');
    if (this.deps.sessions.isDispatching(meta.id)) throw new RemoteError(4009, 'busy');
  }

  /** WorktreeError 的 message 已经 L() 双语化（含 WORKTREE_ 前缀归因），透传给手机端
   *  行内展示；其余错误原样抛（remoteService 统一掩码 -32603）。 */
  private static rethrowWorktreeError(err: unknown): never {
    throw err instanceof WorktreeError ? new RemoteError(-32603, err.message.slice(0, 160)) : err;
  }

  /** worktree.mergePrecheck：预检 + lastRef（末引用 = 无其它会话共享同一隔离检出，
   *  手机端 cleanup 勾选态数据源；SessionSummary 无条目细节算不了）。 */
  private async worktreeMergePrecheckRpc(params: Record<string, unknown>): Promise<WorktreeMergePrecheckRpcResult> {
    const meta = requireRemoteSession(this.deps.sessions, params.sessionId);
    if (!meta.worktree) return { precheck: null, lastRef: false };
    const precheck = await this.deps.sessions.worktreeMergePrecheck(meta.id);
    const lastRef = !this.deps.sessions.list().some((x) => x.id !== meta.id && sharesWorktree(x.worktree, meta.worktree));
    return { precheck, lastRef };
  }

  /** worktree.mergeApply：隔离区内 merge 基分支（冲突留在隔离区）。 */
  private async worktreeMergeApplyRpc(params: Record<string, unknown>): Promise<WorktreeMergeApplyResult> {
    const meta = this.requireWorktreeSession(params);
    this.assertRemoteIdleForMerge(meta);
    try {
      return await this.deps.sessions.worktreeMergeApply(meta.id);
    } catch (err) {
      RpcHandler.rethrowWorktreeError(err);
    }
  }

  /** worktree.mergeAbort：放弃进行中的合并（非 worktree 会话静默，镜像桌面）。 */
  private async worktreeMergeAbortRpc(params: Record<string, unknown>): Promise<Record<string, never>> {
    const meta = requireRemoteSession(this.deps.sessions, params.sessionId);
    if (!meta.worktree) return {};
    this.assertRemoteIdleForMerge(meta);
    try {
      await this.deps.sessions.worktreeMergeAbort(meta.id);
    } catch (err) {
      RpcHandler.rethrowWorktreeError(err);
    }
    return {};
  }

  /** worktree.mergeFinalize：原子 ff 基分支 + 可选清理回源（cleanup 与 returnToSource
   *  同真由 SessionManager 硬卡口）。成功后显式补推 session.updated —— 冷会话无引擎
   *  热重启、系统公告也不发事件，不补推手机端徽标/cwd 刷新要等下次全量对账。 */
  private async worktreeMergeFinalizeRpc(params: Record<string, unknown>): Promise<WorktreeMergeFinalizeResult> {
    const meta = this.requireWorktreeSession(params);
    this.assertRemoteIdleForMerge(meta);
    const cleanup = params.cleanup === true;
    let result: WorktreeMergeFinalizeResult;
    try {
      result = await this.deps.sessions.worktreeMergeFinalize({ sessionId: meta.id, cleanup, returnToSource: cleanup });
    } catch (err) {
      RpcHandler.rethrowWorktreeError(err);
    }
    if (result.ok) {
      this.deps.sessions.notifyMetasChanged();
      const fresh = this.deps.sessions.list().find((x) => x.id === meta.id);
      if (fresh && isRemoteVisible(fresh)) this.deps.service.push('session.updated', toSessionSummary(fresh));
      log.info(SCOPE, 'worktree merge finalized via remote', { sessionId: meta.id, cleanup, returned: result.returned });
    }
    return result;
  }

  /** worktree.pendingSummary：全量轻量待合流汇总（手机端首页「仅看待合流」筛选
   *  数据源）。按 isRemoteVisible 白名单过滤，隐藏会话不出现在表里。 */
  private async worktreePendingSummaryRpc(ctx: RpcCtx): Promise<WorktreePendingSummary> {
    const t0 = Date.now();
    const all = await this.deps.sessions.worktreePendingSummary();
    const probeMs = Date.now() - t0;
    const t1 = Date.now();
    const visible = new Set(this.deps.sessions.list().filter(isRemoteVisible).map((m) => m.id));
    const filtered = Object.fromEntries(Object.entries(all).filter(([id]) => visible.has(id)));
    // 成因：探测了几个 worktree 会话（= 几组 git 进程）、探测阶段花了多久、
    // 返回几条（手机端只关心可见的）。这条是 7.8s 那类调用唯一能自证的口径。
    ctx.diag = { worktrees: Object.keys(all).length, visible: Object.keys(filtered).length, probeMs, filterMs: Date.now() - t1 };
    return filtered;
  }

  /** worktree.quickCommit：程序化快速提交（手机端抽屉「立即提交」）。 */
  private async worktreeQuickCommitRpc(params: Record<string, unknown>): Promise<WorktreeQuickCommitResult> {
    const meta = this.requireWorktreeSession(params);
    this.assertRemoteIdleForMerge(meta);
    const title = typeof params.title === 'string' ? str(params.title, 'title', 200).trim() : '';
    if (!title) throw new RemoteError(-32602, 'invalid_params: title');
    try {
      return await this.deps.sessions.worktreeQuickCommit({ sessionId: meta.id, title });
    } catch (err) {
      RpcHandler.rethrowWorktreeError(err);
    }
  }

  /** worktree.mergeDispatch：主进程构建 AI 派发提示词（提交脏仓 / 解决冲突）并经
   *  sessionSend 同链路投递——模板（settings.worktreePrompts）与语言留在桌面单边，
   *  手机端零提示词拷贝。busy 由 sessionSend 自守（4009 → 手机端转排队语义）。 */
  private async worktreeMergeDispatchRpc(params: Record<string, unknown>, ctx: RpcCtx): Promise<{ accepted: true; messageId: string }> {
    const meta = this.requireWorktreeSession(params);
    const kind = params.kind === 'commit' || params.kind === 'conflict' ? params.kind : null;
    if (!kind) throw new RemoteError(-32602, 'invalid_params: kind');
    const title = typeof params.title === 'string' && params.title.trim() ? str(params.title, 'title', 200).trim() : undefined;
    const precheck = await this.deps.sessions.worktreeMergePrecheck(meta.id);
    if (!precheck) throw new RemoteError(-32602, 'not a worktree session');
    const settings = this.deps.settings.get();
    const prompts: string[] =
      kind === 'commit'
        ? precheck.entries
            .filter((e) => e.dirtyFiles.length > 0)
            .map((e, _i, dirty) =>
              // 自定义标题仅单脏仓注入（多仓语义不同无法共用，同桌面面板口径）。
              buildCommitPrompt({ path: e.path }, settings.language, settings.worktreePrompts?.commit, dirty.length === 1 ? title : undefined),
            )
        : precheck.entries
            .filter((e) => e.mergeInProgress)
            .map((e) =>
              buildConflictResolutionPrompt(
                { branch: e.branch, baseBranch: e.baseBranch, path: e.path, conflictFiles: e.unresolvedFiles },
                settings.language,
                settings.worktreePrompts?.conflictResolve,
              ),
            );
    if (prompts.length === 0) throw new RemoteError(-32602, kind === 'commit' ? 'no dirty entries' : 'no merge in progress');
    log.info(SCOPE, 'worktree merge dispatch via remote', { sessionId: meta.id, kind, entries: prompts.length });
    return this.sessionSend({ sessionId: meta.id, text: prompts.join('\n\n'), nonce: randomUUID() }, ctx);
  }

  /** 已有工作区列表（只给名称、目录数与成员**显示名**；绝对路径不外发）。 */
  private workspaceList(): RemoteWorkspaceEntry[] {
    return this.deps.settings.get().workspaces.map(toRemoteWorkspaceEntry);
  }

  /** workspace.create：手机端新建命名多目录工作区。
   *  只做结构校验；嵌套目录 / 路径规范化 / 重复集合复用等业务规则全部
   *  委托 SessionManager.workspaceCreate（桌面 WorkspaceDialog 同入口）。 */
  private async workspaceCreate(params: Record<string, unknown>): Promise<RemoteWorkspaceCreateResult> {
    let name = '';
    if (params.name !== undefined && params.name !== null) {
      if (typeof params.name !== 'string') throw new RemoteError(-32602, 'invalid_params: name');
      name = params.name.trim().slice(0, 80);
    }
    if (!Array.isArray(params.folders)) throw new RemoteError(-32602, 'invalid_params: folders');
    if (params.folders.length < 2) throw new RemoteError(-32602, 'invalid_params: folders_min');
    if (params.folders.length > 32) throw new RemoteError(-32602, 'invalid_params: too many folders');
    const folders = params.folders.map((raw) => {
      const path = str(raw, 'folders[]', 1024);
      if (path.includes('\0')) throw new RemoteError(-32602, 'invalid_params: folders[]');
      return path;
    });
    const before = this.deps.settings.get();
    try {
      const r = await this.deps.sessions.workspaceCreate({ name, folders });
      log.info(SCOPE, 'workspace created via remote', { workspaceId: r.workspace.id, reused: r.reused, folderCount: r.workspace.folders.length });
      // 新实体落库 → 立刻广播设置快照：桌面侧栏必须当场拿到新 workspaceId，
      // 否则手机端建的会话因 wsIds 匹配不上被降级归进 Projects、自定义名字消失。
      if (r.settings !== before) this.broadcastSettings(r.settings);
      return {
        workspace: toRemoteWorkspaceEntry(r.workspace),
        reused: r.reused,
      };
    } catch (err) {
      throw new RemoteError(-32603, (err instanceof Error ? err.message : String(err)).slice(0, 160));
    }
  }

  /** workspace.rename：手机端重命名工作区实体（桌面侧栏同入口 workspaceRename）。
   *  实体不存在 → 4004（前端据此提示已被移除并刷新列表，而不是笼统的「失败」）。 */
  private async workspaceRename(params: Record<string, unknown>): Promise<RemoteWorkspaceEntry> {
    const id = str(params.id, 'id', 128);
    const name = str(params.name, 'name', 80).trim();
    if (!name) throw new RemoteError(-32602, 'invalid_params: name');
    const before = this.deps.settings.get();
    if (!before.workspaces.some((w) => w.id === id)) throw new RemoteError(4004, 'workspace_not_found');
    try {
      const r = await this.deps.sessions.workspaceRename(id, name);
      log.info(SCOPE, 'workspace renamed via remote', { workspaceId: id });
      if (r.settings !== before) this.broadcastSettings(r.settings);
      return toRemoteWorkspaceEntry(r.workspace);
    } catch (err) {
      throw new RemoteError(-32603, (err instanceof Error ? err.message : String(err)).slice(0, 160));
    }
  }

  /** fs.browse：手机端目录浏览器。缺省 path = 「起始位置」设置的默认起点（主目录 ~ / 根层），
   *  跟随桌面端设置；path '' = 显式回根层（根层按钮不随设置漂移）。
   *  只读列子目录，错误映射为 -32602 + 原因码（dir_not_found / dir_unavailable）。 */
  private async fsBrowse(params: Record<string, unknown>): Promise<RemoteFsListing> {
    const raw = params.path;
    if (raw === undefined || raw === null) return listStart(this.deps.settings.get().folderPickerStart);
    if (raw === '') return listRoots();
    return listDirs(str(raw, 'path', 1024));
  }

  /**
   * 会话作用域的**相对路径解析**（只读入口专用）：AI 正文按工作区相对口径书写引用
   * （`tmp/a.html`），桌面端由 chatStore.resolveSessionFile → fs:resolve →
   * resolveWorkspaceFileInRoots 解析成绝对路径后才进预览；手机端此前整段缺失，相对串
   * 直接落到 fs.* 的绝对路径闸口（resolveSessionFs）→ 一律 path_not_absolute。
   *
   * 解析语义**复用主进程唯一真源** `resolveWorkspaceFileInRoots`（全部会话根 +
   * 根基名亲和 + 后缀/同名兜底），严禁在此另写第二套匹配逻辑；结果再过一次
   * resolveSessionFs 做词法边界判定，保证「模糊命中」也绝不越出会话工作区。
   *
   * 只给**只读**入口用：写路径（fs.write）不做模糊解析 —— 启发式匹配出的目标不可
   * 作为写入对象（可能覆盖同名文件），保持「写必须由调用方给出确定绝对路径」。
   */
  private async resolveSessionPath(meta: SessionMeta, raw: string): Promise<{ root: string; target: string }> {
    if (isAbsolute(raw)) {
      try {
        return resolveSessionFs(meta, raw);
      } catch (err) {
        if (!(err instanceof RemoteError) || err.message !== 'path_outside_workspace') throw err;

        // CommonMark consumes a backslash before punctuation in a link destination. For a
        // workspace-root dotfile such as `\.report.md`, that can join the filename to the
        // absolute workspace path (`workspace.report.md`). Recover only an existing exact
        // root child, then run it through the same session boundary gate again.
        const target = resolve(raw);
        const targetKey = remoteFsKey(target);
        for (const root of sessionRootsOf(meta)) {
          const rootPath = resolve(root);
          const rootKey = remoteFsKey(rootPath);
          if (!targetKey.startsWith(`${rootKey}.`)) continue;

          const relativePath = target.slice(rootPath.length);
          const expected = resolve(rootPath, relativePath);
          const found = await resolveWorkspaceFile(root, relativePath);
          if (!found || remoteFsKey(found) !== remoteFsKey(expected)) continue;
          return resolveSessionFs(meta, found);
        }
        throw err;
      }
    }
    // 相对串也要过 NUL 闸（resolveSessionFs 的那道只在绝对分支生效）。
    if (raw.includes('\0')) throw new RemoteError(-32602, 'invalid_params: path');
    const roots = sessionRootsOf(meta);
    if (roots.length === 0) throw new RemoteError(-32602, 'no_workspace');
    // 与桌面 fs:resolve 共用同一多根解析（含根基名亲和与同名歧义收敛），
    // 严禁在此再写一套逐根循环 + 自己的兜底口径。
    const hit = await resolveWorkspaceFileInRoots(roots, raw);
    // 命中即再走一次边界闸口（解析器已限根内，这里是纵深防御）。
    if (hit) return resolveSessionFs(meta, hit.path);
    // 失败必须带上**原始引用**：手机端此前只看到一句「在工作区内找不到该文件」，
    // 无从判断是「引用写错了 / 文件被删了」还是「解析功能又坏了」（实测困惑点）。
    // data 只放路径摘要（引用本身就是要展示给用户的那串，非正文/非 payload）。
    throw new RemoteError(-32602, 'file_not_found', { path: raw });
  }

  /** fs.resolve：把 AI 正文里的相对文件引用解析成工作区内绝对路径。
   *  手机端在打开预览前调用一次，后续 fs.read / fs.gitBase / fs.exists 全部用解析结果
   *  （与桌面「先 fsResolve 再预览」同一条链路、同一套解析语义）。 */
  private async fsResolve(params: Record<string, unknown>): Promise<RemoteFsResolveResult> {
    const meta = requireRemoteSession(this.deps.sessions, params.sessionId);
    const raw = str(params.path, 'path', 1024);
    const { target } = await this.resolveSessionPath(meta, raw);
    return { path: target };
  }


    /** fs.tree：手机端只读文件树。path 必须在会话 workspace 根内；主进程
     *  listTree 再做 realpath 边界校验。返回目录+文件节点（目录在前、名称排序）。 */
    private async fsTree(params: Record<string, unknown>): Promise<RemoteFsTreeResult> {
      const meta = requireRemoteSession(this.deps.sessions, params.sessionId);
      const raw = str(params.path, 'path', 1024);
      const { root, target } = await this.resolveSessionPath(meta, raw);
      try {
        const sub = target === resolve(root) ? '' : relative(root, target);
        const all = await listTree(root, sub);
        const nodes = all.length > FS_TREE_MAX_ENTRIES ? all.slice(0, FS_TREE_MAX_ENTRIES) : all;
        return { nodes, ...(all.length > FS_TREE_MAX_ENTRIES ? { truncated: true } : {}) };
      } catch (err) {
        throw remoteFsError(err, 'dir_unavailable');
      }
    }

    /** fs.read：手机端文件预览/编辑读取。预览读由 readFilePreview 统一定口径（≤2MB 整篇、
     *  >2MB 只回前 2MB 并置 truncated）；full=true 读全量
     *  （手机端进入编辑态前调用）——超 FS_EDIT_MAX_BYTES 报 file_too_large 拒入编辑，
     *  绝不拿截断文本当草稿（保存会把文件后半段静默删掉）。白名单小图回 data URL；
     *  二进制首 8KB 含 NUL 判不可渲染（图片除外）。 */
    private async fsRead(params: Record<string, unknown>): Promise<RemoteFileContent> {
      const meta = requireRemoteSession(this.deps.sessions, params.sessionId);
      const raw = str(params.path, 'path', 1024);
      const full = params.full === true;
      const { root, target } = await this.resolveSessionPath(meta, raw);
      try {
        assertInside(root, target);
        const st = await stat(target);
        if (!st.isFile()) throw new Error('not a file');
        const mime = inlineImageMime(target);
        if (mime) {
          const imageUrl = st.size <= IMAGE_INLINE_MAX_BYTES ? inlineImageDataUrl(target) : undefined;
          return { path: target, text: '', truncated: false, ext: mime.split('/')[1] ?? '', size: st.size, binary: true, ...(imageUrl ? { imageUrl } : {}) };
        }
        if (full && st.size > FS_EDIT_MAX_BYTES) throw new RemoteError(-32602, 'file_too_large');
        const content = await readFilePreview(target, full);
        const binary = content.text.slice(0, 8192).includes('\0');
        return { path: content.path, text: binary ? '' : content.text, truncated: content.truncated, ext: content.ext, size: st.size, ...(binary ? { binary } : {}) };
      } catch (err) {
        if (err instanceof RemoteError) throw err;
        throw remoteFsError(err, 'file_unavailable');
      }
    }

    /** fs.exists：已打开文件的失效探针（删除/重命名后预览与编辑态据此失效）。
     *  与桌面 IPC fs:exists 同口径（复用 fsService.pathExists）——ENOENT → false；
     *  权限/网络盘等其它错误走 remoteFsError 抛出，手机端须把「reject」当
     *  「无法确认」而非「已删除」，不得据此关闭预览。 */
    private async fsExists(params: Record<string, unknown>): Promise<{ exists: boolean }> {
      const meta = requireRemoteSession(this.deps.sessions, params.sessionId);
      const raw = str(params.path, 'path', 1024);
      const { root, target } = await this.resolveSessionPath(meta, raw);
      try {
        assertInside(root, target);
        return { exists: await pathExists(target) };
      } catch (err) {
        if (err instanceof RemoteError) throw err;
        throw remoteFsError(err, 'file_unavailable');
      }
    }

    /** fs.write：手机端文件编辑保存。与桌面 IPC fs:write 同口径——resolveSessionFs
     *  词法边界 + writeFileChecked 内部 realpath assertInside + settings.fsGuard
     *  敏感目录闸口。fsGuard 拦截原因透传给手机端展示（消息只含路径与规则）。 */
    private async fsWrite(params: Record<string, unknown>): Promise<{ ok: true }> {
      const meta = requireRemoteSession(this.deps.sessions, params.sessionId);
      const raw = str(params.path, 'path', 1024);
      // 与 fs.read full 上限同档（+64 余量给末尾换行等），超限参数层直接拒。
      const text = str(params.text, 'text', FS_EDIT_MAX_BYTES + 64);
      const { root, target } = resolveSessionFs(meta, raw);
      try {
        await writeFileChecked(target, text, root, this.deps.settings.get().fsGuard);
        return { ok: true };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('敏感目录') || msg.includes('protected-directory')) {
          throw new RemoteError(-32602, msg.slice(0, 200));
        }
        throw remoteFsError(err, 'file_write_failed');
      }
    }

    /** fs.gitStatus：会话全部 workspace 根合并后的叶文件状态（A/M/D/U/R）
     *  + 被忽略路径（文件树置灰）。状态与 ignored 各自计数截断（同一上限）。 */
    private async fsGitStatus(params: Record<string, unknown>): Promise<RemoteGitStatusResult> {
      const meta = requireRemoteSession(this.deps.sessions, params.sessionId);
      const roots = sessionRootsOf(meta);
      const out: Record<string, string> = {};
      const ignored: string[] = [];
      let truncated = false;
      let count = 0;
      let ignoredCount = 0;
      for (const root of roots) {
        const map = await gitStatusWithIgnored(root);
        for (const [p, code] of Object.entries(map.status)) {
          if (count >= GIT_STATUS_MAX_ENTRIES) {
            truncated = true;
            break;
          }
          out[p] = code;
          count += 1;
        }
        for (const p of map.ignored) {
          if (ignoredCount >= GIT_STATUS_MAX_ENTRIES) {
            truncated = true;
            break;
          }
          ignored.push(p);
          ignoredCount += 1;
        }
        if (truncated) break;
      }
      return { status: out, ignored, ...(truncated ? { truncated } : {}) };
    }

    /** fs.gitBase：文件相对 HEAD 的基准内容与状态（预览 gutter 行级标记用）。 */
    private async fsGitBase(params: Record<string, unknown>): Promise<RemoteGitBaseContent> {
      const meta = requireRemoteSession(this.deps.sessions, params.sessionId);
      const raw = str(params.path, 'path', 1024);
      const { root, target } = await this.resolveSessionPath(meta, raw);
      try {
        const g = await gitBaseContent(root, target);
        return { base: g.base != null && g.base.length > DIFF_REMOTE_MAX_CHARS ? g.base.slice(0, DIFF_REMOTE_MAX_CHARS) : g.base, status: g.status };
      } catch (err) {
        throw remoteFsError(err, 'git_base_unavailable');
      }
    }

    /** session.changesList：本会话 ChangeTracker 台账的只读投影（含接受态条目，
     *  不提供接受/回退动作）。 */
    private async sessionChangesList(params: Record<string, unknown>, ctx: RpcCtx): Promise<RemoteSessionChangeEntry[]> {
      const meta = requireRemoteSession(this.deps.sessions, params.sessionId);
      const t0 = Date.now();
      const entries = await this.deps.sessions.changesList(meta.id);
      const listMs = Date.now() - t0;
      // 成因：本次查到几条变更、其中多少条来自其它会话的合并账（多会话共享检出时
      // 条目数会叠加）、列表阶段耗时。影子 git 走路径限定后这个数应当远小于全树规模。
      ctx.diag = {
        entries: entries.length,
        merged: entries.filter((e) => e.sessions > 1).length,
        listMs,
      };
      // 证据分级 / 回合外改动 / 纯格式统计：都是可选字段，旧客户端忽略即可。
      return entries.map((e) => ({
        path: e.path,
        name: e.name,
        adds: e.adds,
        dels: e.dels,
        status: e.status,
        sessions: e.sessions,
        ...(e.tracked !== undefined ? { tracked: e.tracked } : {}),
        ...(e.confidence !== undefined ? { confidence: e.confidence } : {}),
        ...(e.externalModified !== undefined ? { externalModified: e.externalModified } : {}),
        ...(e.formatting !== undefined ? { formatting: e.formatting } : {}),
        ...(e.verified !== undefined ? { verified: e.verified } : {}),
      }));
    }

    /** session.changesDiff：单个变更文件的 before/after（null = 不存在），
     *  数据来自 ChangeTracker 编辑前基线 vs 当前磁盘内容。 */
    private async sessionChangesDiff(params: Record<string, unknown>): Promise<RemoteSessionChangeDiff> {
      const meta = requireRemoteSession(this.deps.sessions, params.sessionId);
      const raw = str(params.path, 'path', 1024);
      const { target } = resolveSessionFs(meta, raw);
      const d = await this.deps.sessions.changesDiff(meta.id, target);
      const cap = (v: string | null): string | null => (v != null && v.length > DIFF_REMOTE_MAX_CHARS ? v.slice(0, DIFF_REMOTE_MAX_CHARS) : v);
      const before = cap(d.before);
      const after = cap(d.after);
      return { path: d.path, before, after, ...(before !== d.before || after !== d.after ? { truncated: true } : {}) };
    }
  /** session.undoPreview：「回退到某提问」将被撤销的文件清单与未归属变更数。 */
  private async sessionUndoPreview(params: Record<string, unknown>): Promise<RemoteUndoPreview | null> {
    const meta = requireRemoteSession(this.deps.sessions, params.sessionId);
    const messageId = str(params.messageId, 'messageId', 64);
    const preview = await this.deps.sessions.undoPreview(meta.id, messageId);
    if (!preview) return null;
    return {
      files: preview.files.map((e) => ({
        path: e.path,
        name: e.name,
        adds: e.adds,
        dels: e.dels,
        status: e.status,
        sessions: e.sessions,
        ...(e.tracked !== undefined ? { tracked: e.tracked } : {}),
        ...(e.verified !== undefined ? { verified: e.verified } : {}),
      })),
      unattributed: preview.unattributed,
      ...(preview.stale !== undefined ? { stale: preview.stale } : {}),
      ...(preview.unknown !== undefined ? { unknown: preview.unknown } : {}),
      ...(preview.skipped !== undefined ? { skipped: preview.skipped } : {}),
      ...(preview.sharedTurn !== undefined ? { sharedTurn: preview.sharedTurn } : {}),
    };
  }

  /** session.undo：执行回退（还原影子 Git 快照 + 截断消息 + 沉淀 Token 台账 + 重置引擎）。
   *  返回被移除的提问文本与附件供手机端输入框回填；attachments 是桌面磁盘路径
   *  手机端读不了，白名单图片就地转 data URL（images），remote-upload 目录内的非图片
   *  文档按 base64 回传（documents），其余工作区文件引用不回传。 */
  private async sessionUndo(params: Record<string, unknown>): Promise<RemoteUndoResult> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSession(sessions, params.sessionId);
    assertNotUndoing(sessions, meta);
    const busy = meta.status === 'starting' || meta.status === 'running' || meta.status === 'awaiting';
    if (busy || sessions.isDispatching(meta.id)) throw new RemoteError(4009, 'busy');
    const messageId = str(params.messageId, 'messageId', 64);
    try {
      const res = await sessions.undoToMessage(meta.id, messageId);
      log.info(SCOPE, 'session undo executed via remote', { sessionId: meta.id, messageId });
      // 操作方手机靠 RPC 响应对账；其余在线手机需要消息级失效信号才会 refetch
      // 尾部（listChanged 只带 meta，不触发消息窗口重拉）。
      this.deps.service.push('session.invalidate', { sessionId: meta.id });
      // undoToMessage 只截断消息不删附件文件；图片转 data URL、remote-upload 内的
      // 非图片文档转 base64 供输入框草稿回填（判据与读取下沉到 attachmentStore）。
      return { ...res, ...collectUndoAttachments(res.attachments) };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new RemoteError(4000, msg);
    }
  }


  /** session.workspaceUpdate：手机端会话级工作区调整（增删目录 / 切 active /
   *  绑定工作区实体），委托 SessionManager.sessionWorkspaceUpdate 唯一入口
   *  （含信任门、指纹绑定、引擎热重启）。结果投影为 SafeSessionMeta，
   *  ambiguous/untrusted 原样透传由手机端交互处理。 */
  private async sessionWorkspaceUpdate(params: Record<string, unknown>): Promise<RemoteSessionWorkspaceUpdateResult> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSession(sessions, params.sessionId);
    assertNotUndoing(sessions, meta);
    // busy 预检与桌面同口径（sessionWorkspaceUpdate 内也再查一道）。
    const busy = meta.status === 'starting' || meta.status === 'running' || meta.status === 'awaiting';
    if (busy || sessions.isDispatching(meta.id)) throw new RemoteError(4009, 'busy');
    let members: string[] | undefined;
    if (params.members !== undefined && params.members !== null) {
      if (!Array.isArray(params.members)) throw new RemoteError(-32602, 'invalid_params: members');
      if (params.members.length > 32) throw new RemoteError(-32602, 'invalid_params: too many members');
      members = params.members.map((m) => str(m, 'members[]', 1024));
    }
    const activeCwd = typeof params.activeCwd === 'string' && params.activeCwd.trim() ? params.activeCwd.trim().slice(0, 1024) : undefined;
    const workspaceId = typeof params.workspaceId === 'string' && params.workspaceId ? params.workspaceId.slice(0, 128) : undefined;
    const before = this.deps.settings.get();
    try {
      const r = await this.deps.sessions.sessionWorkspaceUpdate({ sessionId: meta.id, ...(members !== undefined ? { members } : {}), ...(activeCwd ? { activeCwd } : {}), ...(workspaceId ? { workspaceId } : {}) });
      log.info(SCOPE, 'session workspace updated via remote', { sessionId: meta.id, ambiguous: !!r.ambiguous, untrusted: !!r.untrusted });
      // 目录集合变更可能新落一个工作区实体（指纹未命中）→ 与 workspace.create 同口径
      // 广播，让桌面侧栏 / 其它手机端立刻拿到新实体（否则同样被降级成项目分组）。
      if (r.settings !== before) this.broadcastSettings(r.settings);
      return {
        meta: toSafeMeta(r.meta),
        ...(r.ambiguous ? { ambiguous: r.ambiguous.map(toRemoteWorkspaceEntry) } : {}),
        ...(r.untrusted ? { untrusted: r.untrusted } : {}),
      };
    } catch (err) {
      // 桌面该路径抛普通 Error（纯聊天会话/至少一个目录等）：转可读 RPC 错误。
      throw new RemoteError(-32603, (err instanceof Error ? err.message : String(err)).slice(0, 120));
    }
  }

  /** trust.confirm：手机端信任确认（untrusted 流程第二步），写本程序记录并
   *  传播引擎原生状态；返回体只含 propagated/warning 摘要，无敏感字段。 */
  private async trustConfirm(params: Record<string, unknown>): Promise<{ propagated: boolean; warning?: string }> {
    const engineId = coerceEngineId(str(params.engine, 'engine', 64));
    const cwd = str(params.cwd, 'cwd', 1024);
    const r = await trustService.confirm(engineId, cwd);
    log.info(SCOPE, 'trust confirmed via remote', { engine: engineId });
    return { propagated: r.propagated, ...(r.warning ? { warning: r.warning } : {}) };
  }

  private sessionMarkRead(params: Record<string, unknown>): Record<string, never> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSession(sessions, params.sessionId);
    sessions.markRead(meta.id); // closed 会话可用（只读语义）
    // 手机从对话页查看 = 该会话关联通知在源头上已读，回显到通知 tab。
    this.deps.notifications.markReadForSession(meta.id);
    return {};
  }

  /** session.setArchived — 手机端左滑归档与撤销还原。
   *  archived=true 时 busy 拦截同桌面 chatStore.archiveSession 口径：starting/running、
   *  发送在途（dispatching/undoing）、宿主名下有进行中赛马 → 4009，手机端提示后
   *  卡片弹回不归档。archived=false 时支持对已归档会话执行还原撤销。
   *  成功后 touch→persistMetas→onMetasChanged 链路自动推 session.listChanged 对账。 */
  private sessionSetArchived(params: Record<string, unknown>): Record<string, never> {
    const sessions = this.deps.sessions;
    const archived = params.archived !== undefined ? Boolean(params.archived) : true;
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
    if (!sessionId) throw new RemoteError(-32602, 'invalid_params');
    const meta = archived
      ? requireRemoteSession(sessions, sessionId)
      : sessions.list().find((s) => s.id === sessionId && !s.sidechat && !s.raceId);
    if (!meta) throw new RemoteError(4004, 'session not found');
    if (archived) {
      // 锁定对话不可归档：4011 让手机端明确提示「先解锁」，并回滚乐观移除。
      if (meta.locked) throw new RemoteError(4011, 'locked');
      const raceActive =
        this.deps.race?.list().some((g) => g.parentSessionId === meta.id && isRaceActive(g)) ?? false;
      if (
        meta.status === 'starting' ||
        meta.status === 'running' ||
        // awaiting（引擎正等用户应答）必须一并拦：此刻归档不停引擎，随后删除会让
        // 等在 turn.ended 上的调用方永远等不到终态（与 SessionManager.setArchived
        // 的主进程兜底同口径，双端拉平）。
        meta.status === 'awaiting' ||
        sessions.isDispatching(meta.id) ||
        sessions.isUndoing(meta.id) ||
        raceActive
      ) {
        throw new RemoteError(4009, 'busy');
      }
    }
    sessions.setArchived(meta.id, archived);
    // 与桌面 IPC 归档链路同口径：归档暂停其绑定定时任务的调度、还原时恢复
    //（此前 RPC 路径漏调，任务保持 enabled 但 tick 对归档会话静默跳过 ——
    //  任务永远悬在「即将触发」不再触发也不再消耗）。
    this.deps.cron.setSessionArchived(meta.id, archived);
    if (archived) this.deps.notifications.markReadForSession(meta.id);
    log.info(SCOPE, archived ? 'session archived via remote' : 'session unarchived via remote', { sessionId: meta.id });
    return {};
  }

  /** session.delete — 手机归档页彻底删除。只允许删除已归档普通会话，并复用
   *  桌面 IPC 删除链路的级联清理：通知已读、定时任务、赛马侧后台挂起标记。 */
  private async sessionDelete(params: Record<string, unknown>): Promise<Record<string, never>> {
    const meta = requireArchivedRemoteSession(this.deps.sessions, params.sessionId);
    this.deps.notifications.markReadForSession(meta.id);
    this.deps.cron.deleteBySession(meta.id);
    this.deps.race?.onSessionDeleted(meta.id);
    await this.deps.sessions.delete(meta.id);
    log.info(SCOPE, 'session deleted via remote', { sessionId: meta.id });
    return {};
  }

  /** session.setPinned — 手机端置顶/取消置顶（桌面 ChatView 标题菜单同款能力）。 */
  private sessionSetPinned(params: Record<string, unknown>): Record<string, never> {
    const meta = requireRemoteSession(this.deps.sessions, params.sessionId);
    const pinned = params.pinned !== undefined ? Boolean(params.pinned) : true;
    this.deps.sessions.setPinned(meta.id, pinned);
    log.info(SCOPE, pinned ? 'session pinned via remote' : 'session unpinned via remote', { sessionId: meta.id });
    return {};
  }

  /** session.setLocked — 手机端锁定/解锁对话；锁定时禁止归档。 */
  private sessionSetLocked(params: Record<string, unknown>): Record<string, never> {
    const meta = requireRemoteSession(this.deps.sessions, params.sessionId);
    const locked = params.locked !== undefined ? Boolean(params.locked) : true;
    this.deps.sessions.setLocked(meta.id, locked);
    log.info(SCOPE, locked ? 'session locked via remote' : 'session unlocked via remote', { sessionId: meta.id });
    return {};
  }


  /** session.rename — 手机端重命名会话标题（桌面 ChatView 同款能力）。
   *  不拦 busy：重命名只改 meta 展示态，与引擎回合无冲突（同桌面口径）。
   *  成功后 touch→persistMetas→onMetasChanged 链路自动推 session.listChanged，
   *  手机端重拉列表即得新标题（本地另有乐观更新先行动画）。 */
  private sessionRename(params: Record<string, unknown>): Record<string, never> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSession(sessions, params.sessionId);
    const title = str(params.title, 'title', 200).trim();
    if (!title) throw new RemoteError(-32602, 'invalid_params: title');
    if (title.length > 80) throw new RemoteError(-32602, 'invalid_params: title too long');
    sessions.rename(meta.id, title);
    log.info(SCOPE, 'session renamed via remote', { sessionId: meta.id });
    return {};
  }

  private async sessionSetModel(params: Record<string, unknown>): Promise<Record<string, never>> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSessionOrSidechat(sessions, params.sessionId);
    assertNotUndoing(sessions, meta);
    const modelId = str(params.modelId, 'modelId', 256);
    await sessions.setModel(meta.id, modelId);
    // 切模型后思考档值域可能变化：先水合新模型目录再推 runtime，
    // 手机端选择器不会在 models.update 事件帧短暂消失。
    await this.hydrateEngineCatalog(meta);
    this.pushRuntime(meta.id);
    return {};
  }

  private sessionSetEffort(params: Record<string, unknown>): SessionRuntimeView {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSessionOrSidechat(sessions, params.sessionId);
    assertNotUndoing(sessions, meta);
    const effort = params.effort === null || params.effort === undefined ? null : str(params.effort, 'effort', 64);
    sessions.setEffort(meta.id, effort);
    this.pushRuntime(meta.id);
    return this.deps.service.buildRuntimeView(meta);
  }

  /** session.setSubagentModel — 手机端改某会话的子代理角色模型（会话级覆盖）。
   *  与桌面同一条主进程链路（meta.subagentOverrides + 空闲挂起生效），不做第二套。
   *  引擎级作用域（opencode/kimi）拒绝：那两个只能在设置页改全局角色表。
   *  响应附带生效真值：setSubagentModel 内部已同步完成「空闲即挂起 / 忙则排队」，
   *  sessionPending 是「本会话这次改动」是否仍在等收尾；applyStatus 是引擎级计数
   *  （供报数）。手机端据此把「操作成功」细分成「已生效 / N 个对话结束后生效」——
   *  只回中性成功，用户无从知道改动有没有落地。
   *  sidechat 分支恒不挂起（留给自身生命周期读新配置）：spawn 级引擎的进程若在跑，
   *  下一条消息仍用旧模型，报「已生效」是谎报 → 不附字段，手机端回落中性文案。
   *  旧桌面整体无这两个字段，手机端同样回落。 */
  private async sessionSetSubagentModel(
    params: Record<string, unknown>,
  ): Promise<{ applyStatus?: SubagentApplyStatus; sessionPending?: boolean }> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSessionOrSidechat(sessions, params.sessionId);
    assertNotUndoing(sessions, meta);
    const cap = subagentCapability(meta.engine);
    if (cap?.scope === 'global') {
      throw new RemoteError(-32602, `invalid_params: ${meta.engine} subagent models are engine-wide`);
    }
    const slug = str(params.slug, 'slug', 64);
    const model = str(params.model, 'model', 256);
    await sessions.setSubagentModel(meta.id, meta.engine, slug, model);
    this.pushRuntime(meta.id);
    if (meta.sidechat && !cap?.hotApply) return {};
    const applyStatus = sessions.subagentApplyStatusSnapshot().find((s) => s.engine === meta.engine);
    return {
      ...(applyStatus ? { applyStatus } : {}),
      sessionPending: sessions.subagentApplyPendingFor(meta.engine, meta.id),
    };
  }

  private async sessionSetMode(params: Record<string, unknown>): Promise<{ mode: string }> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSession(sessions, params.sessionId);
    assertNotUndoing(sessions, meta);
    const mode = str(params.mode, 'mode', 32);
    if (mode !== 'default' && mode !== 'auto' && mode !== 'yolo') throw new RemoteError(-32602, 'invalid_params: mode');
    const effective = await sessions.setMode(meta.id, mode);
    this.pushRuntime(meta.id);
    return { mode: effective };
  }

  private async sessionSetPlanMode(params: Record<string, unknown>): Promise<{ planMode: boolean }> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSession(sessions, params.sessionId);
    assertNotUndoing(sessions, meta);
    if (typeof params.active !== 'boolean') throw new RemoteError(-32602, 'invalid_params: active');
    const planMode = await sessions.setPlanMode(meta.id, params.active);
    this.pushRuntime(meta.id);
    return { planMode };
  }

  /**
   * session.setTower — 手机端开关塔（kimi 原生 `tower_mode`）。
   *
   * **base 恒不传 = 引擎用当前分支**：`SessionManager.assertTowerBaseSafe` 明确
   * 「不给 base = 引擎用当前分支（已存在）→ 安全，无需校验」，与官方 TUI `/tower on`、
   * Web 🗼 同一口径。分支选择器（桌面 `TowerToggle` 的 base 下拉）留在桌面 ——
   * 手机端不引入第二个选择面，改由二次确认把后果讲清（开塔会 `git checkout -b`
   * 切走主检出，属有副作用动作）。
   *
   * **能力门禁不在此硬编码**（契约 200/311）：无原生面的引擎由 `sessions.setTower`
   * 自己抛「引擎 X 不支持原生塔模式」，与桌面 IPC 走同一条通路、同一份判据。
   * 开塔前的 git 前置校验（非仓库 / base 不存在）同样在 `SessionManager` 内完成，
   * 本处只做参数形状校验、业务错误透传与运行时回声。
   */
  private async sessionSetTower(params: Record<string, unknown>): Promise<null> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSession(sessions, params.sessionId);
    if (typeof params.active !== 'boolean') throw new RemoteError(-32602, 'invalid_params: active');
    try {
      await sessions.setTower(meta.id, params.active);
    } catch (err) {
      // 塔的占用 / 实验开关 / 前置校验错误必须到达手机，不能落入统一的 internal_error 掩码。
      throw err instanceof RemoteError ? err : new RemoteError(4000, (err instanceof Error ? err.message : String(err)).slice(0, 500));
    }
    this.pushRuntime(meta.id);
    return null;
  }

  /**
   * session.towerInbox — 塔收件箱（`.tower/comms/inbox/*.md` 的只读投影，最新在前）。
   *
   * **只读红线**：不写盘、**不推进引擎的已读水位线** —— 那只有 `TowerInbox` 工具能做；
   * 代读顺手标已读会绕过 worker 的「未读未清不得 completed」闸门（协议正确性）。
   * 纯读盘，故与 `session.setTower` 不同：**不需要 ensureRuntime**，也不推 runtime。
   */
  private async sessionTowerInbox(params: Record<string, unknown>): Promise<TowerInboxView> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSession(sessions, params.sessionId);
    return sessions.towerInboxFor(meta.id);
  }

  /**
   * session.towerSnapshot — 手机端手动刷新塔看板（重读 `.tower/comms/state.json`）。
   *
   * **只读**：与 `session.towerInbox` 同一条边界 —— 不写盘、不动引擎状态。
   * 与桌面 `session:tower-snapshot` IPC 复用同一个 `refreshTowerSnapshot`。
   *
   * `force` 是必需的：主进程只在**实质变化**时推 `tower.snapshot` 事件
   * （`readAt` 刻意不进比较）。远端没有「IPC 返回值就地回写」那种本地通道 ——
   * 手机端只靠推送更新 runtime，不 force 就等于「用户点了刷新，主进程读过了，
   * 但谁也没收到新 readAt」，年龄不动、看板不响（假死）。
   * 手动刷新是**用户主动动作**，推一帧不构成噪声（自动触发点才需要去重）。
   */
  private async sessionTowerSnapshot(params: Record<string, unknown>): Promise<TowerSnapshot> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSession(sessions, params.sessionId);
    const snap = await sessions.refreshTowerSnapshot(meta.id, { force: true });
    // 会话在读盘期间被删：如实报错，绝不回一个编造的空快照。
    if (!snap) throw new RemoteError(4004, 'session not found');
    return snap;
  }

  /** sidechat.open — 手机端打开（或复用）某会话的只读分支。幂等：同父已有活
   *  分支直接返回（每会话一个分支，移动端语义）；否则 fork 新分支。分支的
   *  plan 隔离与引擎默认思考档由 `SessionManager.fork` 统一落定（与桌面
   *  openSidechat 同一条链），这里不再补写，避免双端各抄一份漂移。 */
  private async sidechatOpen(params: Record<string, unknown>): Promise<SidechatOpenResult> {
    const sessions = this.deps.sessions;
    const parent = requireRemoteSession(sessions, params.parentId);
    let meta = sessions.list().find((s) => s.sidechat && s.parentId === parent.id);
    if (!meta) {
      meta = await sessions.fork(parent.id, { sidechat: true });
      log.info(SCOPE, 'sidechat opened via remote', { sessionId: meta.id, parentId: parent.id });
    }
    // 打开即预热 + 水合思考档目录 + 回推 runtime：手机端选择器立即有可选项。
    await sessions.warmUp(meta.id);
    await this.hydrateEngineCatalog(meta);
    this.pushRuntime(meta.id);
    return { ...toSafeMeta(meta), forkSeedCount: meta.forkSeedCount, forkAnchorText: meta.forkAnchorText };
  }

  /** sidechat.close — 删除分支会话（阅后即焚，同桌面关 tab 语义）。
   *  只放行 sidechat 会话：普通会话的删除能力不开放给手机。 */
  private async sidechatClose(params: Record<string, unknown>): Promise<Record<string, never>> {
    const sessions = this.deps.sessions;
    const sessionId = str(params.sessionId, 'sessionId', 128);
    const meta = sessions.list().find((s) => s.id === sessionId);
    if (!meta || !meta.sidechat) throw new RemoteError(4004, 'session not found');
    await sessions.delete(meta.id);
    log.info(SCOPE, 'sidechat closed via remote', { sessionId: meta.id });
    return {};
  }

  /** session.fork — 手机端创建普通永久分支（与桌面「创建分支」同源）。
   *  新分支会进入首页会话列表，与临时只读的 sidechat 明确区分。 */
  private async sessionFork(params: Record<string, unknown>): Promise<{ sessionId: string; session: SessionSummary }> {
    const sessions = this.deps.sessions;
    const parent = requireRemoteSession(sessions, params.sessionId);
    assertNotUndoing(sessions, parent);
    const created = attachCronRail(sessions, this.deps.cron, await sessions.fork(parent.id), parent.id);
    const session = toSessionSummary(created);
    // 桌面侧栏与其它在线手机端立即看到新分支；创建端通过响应直接跳转。
    this.deps.sessions.notifyMetasChanged();
    this.deps.service.push('session.updated', session);
    log.info(SCOPE, 'session forked via remote', { sessionId: created.id, parentId: parent.id, engine: created.engine });
    return { sessionId: created.id, session };
  }

  /** 切引擎预检（纯测量，无副作用）：与桌面同一真源。手机端据 tier 决定
   *  「直接切 / 切后提示 / 先让用户选有损档」，避免在目标窗口装不下时静默
   *  裁剪或被拒后无从选择。 */
  private async sessionEngineSwitchPlan(params: Record<string, unknown>): Promise<EngineSwitchPlan> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSession(sessions, params.sessionId);
    assertNotUndoing(sessions, meta);
    const engineId = coerceEngineId(str(params.engineId, 'engineId', 64));
    const engines = await this.engineList(false);
    const info = engines.find((e) => e.id === engineId);
    if (!info || !info.available) throw new RemoteError(-32602, 'engine_unavailable');
    return sessions.planEngineSwitch(meta.id, engineId, {
      modelId: optStr(params.modelId, 256),
      effort: optStr(params.effort, 64),
      agentPreset: optStr(params.agentPreset, 64),
    });
  }

  private async sessionForkToEngine(params: Record<string, unknown>): Promise<{ newSessionId: string; session: SessionSummary; inPlace: boolean }> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSession(sessions, params.sessionId);
    assertNotUndoing(sessions, meta);
    const engineId = coerceEngineId(str(params.engineId, 'engineId', 64));
    const engines = await this.engineList(false);
    const info = engines.find((e) => e.id === engineId);
    if (!info || !info.available) throw new RemoteError(-32602, 'engine_unavailable');
    // 交接口径（缺省全量）。远程是信任边界：形状非法一律忽略为缺省档而不是抛错
    // ——手机端旧版本/半破包不该因此切不了引擎。
    const handover = parseHandover(params.handover);
    // modelId/effort/agentPreset 与 planEngineSwitch 同口径透传（预检用它们算窗口，
    // 真切若不带就会「预检按 A 模型、实际切到 B」）。远程是信任边界：形状非法一律
    // 忽略为缺省而不是抛错 —— 手机端旧版本/半破包不该因此切不了引擎。
    // 三个可选值**全空时传 undefined**（而非空对象）：保持既有「缺省 = 不带 opts」
    // 语义，调用方与单测都以 undefined 为「未指定」的判据。
    const modelId = optStr(params.modelId, 256);
    const effort = optStr(params.effort, 64);
    const agentPreset = optStr(params.agentPreset, 64);
    const switchOpts =
      modelId === undefined && effort === undefined && agentPreset === undefined && !handover
        ? undefined
        : { ...(handover ? { handover } : {}), modelId, effort, agentPreset };
    const created = attachCronRail(
      sessions,
      this.deps.cron,
      await sessions.forkToEngine(meta.id, engineId, switchOpts),
      meta.id,
    );
    const inPlace = created.id === meta.id;
    const engineChanged = engineId !== meta.engine;
    // 原地换引擎（空白会话）会返回同一个 id：旧引擎喂给 RemoteService 的
    // models/thinking 缓存必须清掉，并立即按新引擎/新模型水合思考档后重推，
    // 否则手机端会一直停留在 OMP 的旧模型和旧思考深度，直到重新进页才刷新。
    // 切到同一引擎无需清缓存（保留已水合的目录/模式信息）。
    if (engineChanged || !inPlace) {
      this.deps.service.invalidateRuntime(created.id);
      await this.hydrateEngineCatalog(created);
      this.pushRuntime(created.id);
    }
    // 原地换引擎后**目标引擎尚未启动**（fork 路径由新会话挂载期的 session.warmUp
    // 兜底；原地换引擎 sessionId 不变、不重新挂载，挂载期 warmUp 不会重跑）：
    // 不唤醒则 status 停在 closed —— 手机端模型选择器永远只剩兜底单条、无 loading，
    // 输入框也无「引擎启动中」。补一次唤醒（与桌面 selectSession 的选中预热同语义）；
    // fire-and-forget：引擎启动可达秒级，不拖 RPC 回包（warmUp 内部已吞错）。
    if (inPlace) void sessions.warmUp(created.id);
    this.deps.sessions.notifyMetasChanged();
    log.info(SCOPE, 'fork to engine ok', { sessionId: meta.id, engineId, newSessionId: created.id, inPlace, engineChanged });
    return { newSessionId: created.id, session: toSessionSummary(created), inPlace };
  }

  private async approvalRespond(params: Record<string, unknown>): Promise<{ ok: true; alreadyResolved?: boolean }> {
    const sessions = this.deps.sessions;
    const tracker = this.deps.tracker;
    const sessionId = str(params.sessionId, 'sessionId', 128);
    const requestId = str(params.requestId, 'requestId', 256);
    // 超限显式拒收（**不得静默截断**）：批注清单/长自定义回答被截断而 UI 报成功，
    // 是「批注丢了但用户不知道」的最隐蔽形态。上限与 note 语义匹配（8000 字符）。
    const rawNote = typeof params.note === 'string' && params.note.length > 0 ? params.note : undefined;
    if (rawNote && rawNote.length > MAX_APPROVAL_NOTE_CHARS) {
      throw new RemoteError(-32602, `invalid_params: note too long (max ${MAX_APPROVAL_NOTE_CHARS})`);
    }
    const note = rawNote;
    const optionId = params.optionId as string | string[] | null | undefined;

    const card = tracker.get(sessionId, requestId);
    if (!card) {
      // 双端竞态/超时兜底：卡已不在，但 question 通知可能仍挂在通知中心。
      this.deps.notifications.markReadForRequest(sessionId, requestId);
      return { ok: true, alreadyResolved: true };
    }

    // 校验 optionId：
    const validIds = new Set(card.options.map((o) => o.optionId));
    const toolLayer = requestId.startsWith('browser:') || requestId.startsWith('computer:');
    if (Array.isArray(optionId)) {
      if (!card.isQuestion || !card.multiSelect) throw new RemoteError(-32602, 'invalid_params: multiSelect required');
      if (optionId.some((o) => !validIds.has(o))) throw new RemoteError(-32602, 'invalid_params: unknown optionId');
    } else if (typeof optionId === 'string') {
      if (!toolLayer && !validIds.has(optionId) && optionId !== '__back__') {
        throw new RemoteError(-32602, 'invalid_params: unknown optionId');
      }
    } else if (optionId != null) {
      throw new RemoteError(-32602, 'invalid_params: optionId');
    } else if ('optionId' in params) {
      // **显式 null = 取消该提问**（与桌面 IPC 传 `optionId: undefined` 同语义）。
      // 必须用 `'optionId' in params` 而不是 `optionId == null` 来判定：JSON 里
      // 字段缺失与显式 null 都会反序列化成 null，只有键存在性分得开两者。
      // 仅提问卡可取消 —— 审批卡不设取消入口（桌面同规：审批必须明确「允许/拒绝」，
      // 不替用户做沉默的拒绝决定），带 null 到达一律按参数错误拒收。
      if (!card.isQuestion) throw new RemoteError(-32602, 'invalid_params: optionId required');
      // 落到下方 answerPermission(…, optionId ?? undefined)，各引擎适配器的
      // `!optionId` 分支即整批取消（claude 还会把 message 区分为「用户取消」）。
    } else if (!(card.isQuestion && note)) {
      // 自由文本提问允许缺省 optionId 只提交 note；其余必须有选项。
      throw new RemoteError(-32602, 'invalid_params: optionId required');
    }
    sessions.answerPermission(sessionId, requestId, optionId ?? undefined, note);
    // 审片栏/会话内审批完成 = 该 question 通知在源头上已读。
    this.deps.notifications.markReadForRequest(sessionId, requestId);
    return { ok: true };
  }

  private cronTrigger(params: Record<string, unknown>): Record<string, never> {
    const id = str(params.id, 'id', 128);
    const visible = this.cronList().find((t) => t.id === id);
    if (!visible) throw new RemoteError(4004, 'task not found');
    // 仅重跑指定目标（多目标任务「重试失败项」）：非空 string 数组白名单。
    const onlySessionIds = Array.isArray(params.onlySessionIds)
      ? [...new Set(params.onlySessionIds.filter((x): x is string => typeof x === 'string' && !!x.trim()))].slice(0, 50)
      : undefined;
    const bound = [visible.sessionId, ...(visible.sessionIds ?? [])].filter((x): x is string => !!x);
    if (bound.some((sid) => this.deps.sessions.isUndoing(sid))) throw new RemoteError(4009, 'undoing');
    try {
      this.deps.cron.runNow(id, onlySessionIds); // fire-and-forget；不消耗一次性计划
    } catch (err) {
      // 已归档绑定会话等抛错映射为普通 RPC error（文案本地化、不含正文）。
      throw new RemoteError(-32603, err instanceof Error ? err.message.slice(0, 120) : 'cron_run_failed');
    }
    return {};
  }

  /**
   * cron.railAct — 「定时任务去向」rail 表态（手机端与桌面同源语义）。
   * 主进程原子批处理：候选归属实时校验 + 迁移 + 表态落定；resolve 后补推一次
   * session.updated，让其它在线端（桌面/另一台手机）立即收起 rail。
   */
  private async cronRailAct(params: Record<string, unknown>): Promise<CronRailActResult & { session: SessionSummary }> {
    const meta = requireRemoteSession(this.deps.sessions, params.sessionId);
    assertNotUndoing(this.deps.sessions, meta);
    const raw = str(params.decision, 'decision', 16);
    if (raw !== 'move' && raw !== 'copy' && raw !== 'keep') {
      throw new RemoteError(-32602, 'invalid_params: decision');
    }
    const result = actCronRail(this.deps.sessions, this.deps.cron, meta.id, raw);
    const fresh = this.deps.sessions.list().find((m) => m.id === meta.id) ?? meta;
    if (result.resolved && isRemoteVisible(fresh)) this.deps.service.push('session.updated', toSessionSummary(fresh));
    log.info(SCOPE, 'cron rail act via remote', {
      sessionId: meta.id,
      decision: raw,
      applied: result.applied.length,
      remaining: result.remaining.length,
      resolved: result.resolved,
    });
    return { ...result, session: toSessionSummary(fresh) };
  }

  /** skill.proposalSave — 手机端技能提案保存（与桌面 `IPC.skillProposalSave` 同一条
   *  权威链路）。线上只传**定位**（sessionId / messageId / index / targets）：主进程按
   *  `messageId` 从 SessionManager 回读权威消息与提案正文，渲染层传来的 name/skillMd
   *  一律不信任（防视图层被篡改或用陈旧帧覆盖磁盘）。
   *
   *  只允许终态成功（completed 且正文不是错误）的提案写盘；赛马角色会话（无人值守泳道）
   *  只读：明确返回结构化拒绝，不落盘、不投影（UI 侧同样隐藏保存按钮）。
   *  日志只记定位/目标/结果，**绝不记 description / skillMd / evidence**。 */
  private async skillProposalSave(params: Record<string, unknown>): Promise<SkillProposalSaveResult> {
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
    const messageId = typeof params.messageId === 'string' ? params.messageId : '';
    if (!sessionId || !messageId) return skillSaveFailure('invalid-request', 'missing sessionId / messageId');
    const indexRaw = params.index;
    if (typeof indexRaw !== 'number' || !Number.isInteger(indexRaw) || indexRaw < 0) {
      return skillSaveFailure('invalid-request', 'invalid proposal index');
    }
    const index = indexRaw;
    // 赛马角色会话带 raceId：先于会话守卫识别，给出可展示的结构化拒绝（而不是笼统 4004）。
    const rawMeta = this.deps.sessions.list().find((s) => s.id === sessionId);
    if (rawMeta?.raceId) {
      log.info(SCOPE, 'skill proposal save rejected (race lane read-only)', { sessionId, messageId, index });
      return skillSaveFailure('invalid-request', 'race lane is read-only');
    }
    let meta: SessionMeta;
    try {
      // 可见性守卫：archived / 不存在一律按不存在处理；sidechat 放行 —— 桌面 IPC
      // 本来就允许从分支保存，手机端不应成为更窄的策略（双端同策）。
      meta = requireRemoteSessionOrSidechat(this.deps.sessions, sessionId);
    } catch {
      return skillSaveFailure('message-not-found', 'session not found');
    }
    let messages: UnifiedMessage[];
    try {
      messages = this.deps.sessions.getMessages(meta.id);
    } catch {
      return skillSaveFailure('message-not-found', 'session messages are unreadable');
    }
    const msg = messages.find((m) => m.id === messageId);
    if (!msg) return skillSaveFailure('message-not-found', 'proposal message not found');
    if (msg.kind !== 'tool_call' || msg.toolKind !== 'skill_proposal') {
      return skillSaveFailure('not-proposal', 'message is not a skill proposal');
    }
    if (msg.status !== 'completed') {
      return skillSaveFailure('not-completed', 'proposal is not completed successfully');
    }
    if (isErrorToolResultText(msg.content?.text)) {
      return skillSaveFailure('error-result', 'tool result is an error');
    }
    const items = msg.content?.skillProposals?.items ?? [];
    if (index >= items.length) return skillSaveFailure('index-out-of-range', 'proposal index out of range');
    const proposal = validateProposal(items[index]);
    if (!proposal) return skillSaveFailure('invalid-proposal', 'proposal is invalid');
    // expectedHash 只接受 canonical 的 sha256 hex；非法/缺省 = 跳过复核（老客户端兼容）。
    const expectedHash = normalizeExpectedHash(params.expectedHash);
    // targets 只认已知目标（未知值静默丢弃；空 = skillService 默认 claude）。
    const rawTargets = Array.isArray(params.targets) ? params.targets : [];
    const targets: SkillTargetId[] = SKILL_TARGET_IDS.filter((t) => rawTargets.includes(t));
    const svc = this.deps.skillService ?? getSharedSkillService(this.deps.settings);
    let result: SkillProposalSaveResult;
    try {
      result = await svc.saveProposal({
        sessionId: meta.id,
        messageId,
        index,
        targets,
        proposal,
        // 发现技能就地改进：与 slash.list 同源的会话 cwd / engine / 额外根。
        cwd: meta.cwd ?? '',
        engine: meta.engine,
        extraRoots: this.deps.sessions.extraRootsOf(meta.id),
        ...(expectedHash ? { expectedHash } : {}),
      });
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      log.warn(SCOPE, 'skill proposal save threw', { sessionId: meta.id, messageId, index, error });
      // 与桌面 IPC 同口径：写盘后抛错也可能已改 settings，广播是幂等重拉。
      this.broadcastSettings(this.deps.settings.get());
      return skillSaveFailure('io-error', error);
    }
    // 保存会写 settings.skills（注册表 + 投影状态）：只要落过盘就必须显式广播。
    // 判据与桌面 IPC **完全一致**（`result.ok || targets !== undefined || io-error`）：
    // 新技能登记成功但全部 target 冲突（projection-conflict）时 settings 同样已变，
    // 只看「至少一个 target 投影成功」会让手机/桌面停在旧快照（跨端策略分叉）。
    if (result.ok || result.targets !== undefined || result.code === 'io-error') {
      this.broadcastSettings(this.deps.settings.get());
    }
    log.info(SCOPE, 'skill proposal saved via remote', {
      sessionId: meta.id,
      messageId,
      index,
      name: proposal.name,
      kind: proposal.kind,
      targets,
      ok: result.ok,
      ...(result.ok ? { alreadySaved: result.alreadySaved } : { code: result.code }),
    });
    return result;
  }

  /** skill.proposalStatus — 手机端技能提案状态查询（只读，与桌面 IPC 同口径）。
   *  与保存分开：未完成/失败消息返回逐条 unsupported，而不是顶层失败。 */
  private async skillProposalStatus(params: Record<string, unknown>): Promise<SkillProposalStatusResult> {
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
    const messageId = typeof params.messageId === 'string' ? params.messageId : '';
    if (!sessionId || !messageId) {
      return { ok: false, code: 'invalid-request', error: 'missing sessionId / messageId' };
    }
    const rawMeta = this.deps.sessions.list().find((s) => s.id === sessionId);
    if (rawMeta?.raceId) {
      return { ok: false, code: 'invalid-request', error: 'race lane is read-only' };
    }
    let meta: SessionMeta;
    try {
      meta = requireRemoteSessionOrSidechat(this.deps.sessions, sessionId);
    } catch {
      return { ok: false, code: 'message-not-found', error: 'session not found' };
    }
    let messages: UnifiedMessage[];
    try {
      messages = this.deps.sessions.getMessages(meta.id);
    } catch {
      return { ok: false, code: 'message-not-found', error: 'session messages are unreadable' };
    }
    const svc = this.deps.skillService ?? getSharedSkillService(this.deps.settings);
    return skillProposalStatuses(
      svc,
      {
        sessionId: meta.id,
        messageId,
        msg: messages.find((m) => m.id === messageId),
        cwd: meta.cwd ?? '',
        engine: meta.engine,
        extraRoots: this.deps.sessions.extraRootsOf(meta.id),
        skillManager: this.deps.settings.get().skillManager,
      },
      params.indexes,
    );
  }

  /** slash.list — 手机端斜线命令候选（与桌面 IPC.slashList 同口径）。
   *  按 sessionId 取 cwd/engine，无需手机端传路径；pushedCommands 从
   *  SessionManager 记录的 runtimeSnaps 读取（omp/kimi 等引擎推送命令）。 */
  private async slashList(params: Record<string, unknown>): Promise<RemoteSlashItem[]> {
    const meta = requireRemoteSession(this.deps.sessions, params.sessionId);
    // 若未拿到引擎推送命令且引擎进程未常驻，尝试 warmUp 预热（加载 commands.update）
    if (!this.deps.sessions.remoteRuntimeSnapshot(meta.id)?.commands) {
      await this.deps.sessions.warmUp(meta.id).catch(() => undefined);
    }
    const managedRoot = this.deps.settings.get().skillManager
      ? join(app.getPath('userData'), 'skills')
      : undefined;
    const snap = this.deps.sessions.remoteRuntimeSnapshot(meta.id);
    const pushed = snap?.commands ?? [];
    const items = await listSlashItems(
      meta.cwd ?? '',
      meta.engine,
      pushed,
      managedRoot,
      // 额外工作区根（多根会话）：与引擎 spawn 侧同源解析，否则额外根里被引擎
      // 加载的技能查不到来源，会被误标成「引擎」徽标。
      this.deps.sessions.extraRootsOf(meta.id),
    );
    return items.map((it) => ({
      name: it.name,
      description: it.description,
      kind: it.kind,
      scope: it.scope,
    }));
  }

  // ---------------------------------------------------------- STT 语音识别 RPC
  /**
   * stt.getVertexToken — 桌面持 Service Account JSON 签发短期 access_token；
   * 手机拿到后凭 `?access_token=` 直连 Vertex AI Live WebSocket，音频不经过桌面。
   *
   * 真机实测（scripts/probe-vertex-live.mjs，2026-09-25）：Vertex Live 端点接受查询参数
   * 认证（Authorization 头浏览器无法设置，Sec-WebSocket-Protocol 被服务端拒绝），
   * 故这是手机端零中转直连的唯一可行路径。
   *
   * 安全：只回 token 与 project/location，**永不回私钥**；token 不落盘、不复用过期值。
   */
  private async sttGetVertexToken(): Promise<{
    accessToken: string;
    expiresInSec: number;
    projectId: string;
    location: string;
    model: string;
  }> {
    const creds = this.deps.settings.get().stt?.vertex;
    if (!creds?.projectId || !creds?.clientEmail || !creds?.privateKey) {
      log.warn(SCOPE, 'STT Vertex token 被拒：配置不完整', {
        hasProjectId: !!creds?.projectId,
        hasClientEmail: !!creds?.clientEmail,
        hasPrivateKey: !!creds?.privateKey,
      });
      throw new RemoteError(
        -32603,
        'stt_vertex_token_failed: 未完整配置 Vertex AI 服务账号（需 projectId / clientEmail / privateKey，可从 GCP 控制台导出的 Service Account JSON 导入）',
      );
    }
    try {
      const issued = await issueVertexClientToken(creds);
      log.info(SCOPE, 'STT Vertex access_token 已签发', {
        projectId: issued.projectId,
        location: issued.location,
        clientEmail: creds.clientEmail,
        tokenLength: issued.accessToken.length,
      });
      return { ...issued, model: GEMINI_TRANSCRIBE_LIVE_MODEL };
    } catch (err) {
      log.error(SCOPE, 'STT getVertexToken failed', {}, err);
      throw new RemoteError(-32603, `stt_vertex_token_failed: ${(err as Error).message}`);
    }
  }

  /** 手机侧观测上报（device.report）：RTT 分布 / ping 超时 / 断开原因。
   *  手机才知道自己的 RTT 曲线与断开原因，桌面只能看到连接消失 —— 这条把两端观测
   *  并到同一个日志文件，让「局域网延迟高/不稳」的归因不再靠反推。
   *  只落日志、不回存、不参与任何业务判定。 */
  private deviceReport(params: Record<string, unknown>, ctx: RpcCtx): { ok: true } {
    const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    const reasons = Array.isArray(params.reasons)
      ? params.reasons.slice(0, 8).map((r) => {
          const o = (r ?? {}) as Record<string, unknown>;
          // cause = 谁先动的手（客户端判死 / relay 通知 host 下线 / 对端断开）；
          // 关闭码只说明「怎么断的」，两者合起来才够定位。
          const cause = typeof o.cause === 'string' && o.cause ? o.cause.slice(0, 24) : 'remote';
          // 该连接存活期间的 RTT 摘要：断线那一刻手机侧窗口会被清空，
          // 这里是「抖动到多少才断的」这条证据的唯一出口。
          const rttMax = num(o.rttMax);
          const rttP50 = num(o.rttP50);
          return {
            code: num(o.code) ?? 0,
            livedMs: num(o.livedMs) ?? 0,
            cause,
            ...(rttMax !== null ? { rttMax, rttP50 } : {}),
          };
        })
      : [];
    log.info(SCOPE, 'device report', {
      conn: ctx.connId,
      deviceName: ctx.deviceName,
      // 样本所属腿（手机端 relayUrl 的 host）：断线会清空 RTT 窗口，所以同一窗口内
      // 样本必然同腿。缺这个字段时日志里 r0/r1 无法区分，会把两条腿的分位混算。
      relayHost: typeof params.relayHost === 'string' ? params.relayHost.slice(0, 80) : '',
      windowMs: num(params.windowMs),
      samples: num(params.samples),
      rttMin: num(params.rttMin),
      rttP50: num(params.rttP50),
      rttP90: num(params.rttP90),
      rttMax: num(params.rttMax),
      over1500: num(params.over1500),
      pingTimeouts: num(params.pingTimeouts),
      disconnects: num(params.disconnects),
      reasons,
    });
    return { ok: true };
  }

  /** 手机端日志回传（device.logs）：运行期 warn/error 批量 + 上次异常启动的面包屑。
   *
   *  为什么要有这条：手机端 PWA 的现场只有它自己知道，而**启动闪退发生在 auth 完成
   *  之前** —— 实时上报根本来不及发出，只能靠本地同步面包屑 + 下次启动补发。
   *  这条把手机端日志并进桌面日志目录（独立 `mobile-*.jsonl` 分片），
   *  让「打开就闪退」不再只能靠反推。
   *
   *  契约与 device.report 一致：只落日志、不回存、不参与任何业务判定。
   *  设备/连接信息由桌面侧权威覆盖（手机自报不可信）。 */
  private deviceLogs(params: Record<string, unknown>, ctx: RpcCtx): { ok: true; n: number; accepted: string[] } {
    // 运行期日志：形状校验后复用桌面落盘通道（自带脱敏与截断）。
    // **先过滤坏帧再截断** —— 反过来的话坏帧会占掉配额、把后面的好帧挤掉
    //（实测：12 条里 1 条坏帧时，先截后滤只得 7 条有效）。
    const rawEntries = Array.isArray(params.entries) ? params.entries : [];
    const entries: RendererLogEntry[] = [];
    for (const r of rawEntries) {
      if (entries.length >= MAX_DEVICE_LOG_ENTRIES) break;
      const o = (r ?? {}) as Record<string, unknown>;
      if (typeof o.msg !== 'string' || typeof o.scope !== 'string') continue;
      const level = o.level;
      if (level !== 'debug' && level !== 'info' && level !== 'warn' && level !== 'error') continue;
      entries.push({
        ts: typeof o.ts === 'number' && Number.isFinite(o.ts) ? o.ts : Date.now(),
        level,
        scope: o.scope.slice(0, 64),
        msg: o.msg.slice(0, 500),
        ...(o.data && typeof o.data === 'object' ? { data: o.data as LogData } : {}),
        ...(o.err && typeof o.err === 'object' ? { err: o.err as RendererLogEntry['err'] } : {}),
      });
    }
    if (entries.length > 0) writeMobileLogs(entries);

    // 启动面包屑：逐条落成独立日志行（便于按 outcome 聚合统计闪退率）。
    // 同 entries：先过滤无结论的坏帧，再受上限约束。
    const rawBoots = Array.isArray(params.boots) ? params.boots : [];
    let boots = 0;
    /** 实际落盘的 bootId（回传给手机端用于精确 ack，见方法尾注释）。 */
    const acceptedBootIds: string[] = [];
    for (const b of rawBoots) {
      if (boots >= MAX_DEVICE_BOOT_ENTRIES) break;
      const o = (b ?? {}) as Record<string, unknown>;
      const outcome = typeof o.outcome === 'string' ? o.outcome.slice(0, 24) : '';
      if (!outcome) continue;
      boots += 1;
      const bootId = typeof o.bootId === 'string' ? o.bootId.slice(0, 64) : '';
      if (bootId) acceptedBootIds.push(bootId);
      const lastMarkAt = typeof o.lastMarkAt === 'number' && Number.isFinite(o.lastMarkAt) ? o.lastMarkAt : null;
      // 用 warn 级：闪退是需要主动关注的事件，不该淹没在 info 里。
      log.warn(SCOPE, 'mobile boot verdict', {
        conn: ctx.connId,
        deviceId: ctx.deviceId,
        deviceName: ctx.deviceName,
        bootId,
        outcome,
        confidence: typeof o.confidence === 'string' ? o.confidence.slice(0, 8) : '',
        lastMark: typeof o.lastMark === 'string' ? o.lastMark.slice(0, 32) : '',
        lastMarkAt,
        // 存活/内存证据：判定「被系统杀」vs「正常卸载后没建连」的关键。
        // heartbeatAt 由独立定时器每 250ms 刷新（lastMarkAt 只在里程碑更新），
        // heapPeakMb 逼近设备上限即可坐实内存压力回收。
        heartbeatAt: typeof o.heartbeatAt === 'number' && Number.isFinite(o.heartbeatAt) ? o.heartbeatAt : null,
        heartbeats: typeof o.heartbeats === 'number' && Number.isFinite(o.heartbeats) ? o.heartbeats : null,
        heapPeakMb: typeof o.heapPeakMb === 'number' && Number.isFinite(o.heapPeakMb) ? o.heapPeakMb : null,
        deviceMemory: typeof o.deviceMemory === 'number' && Number.isFinite(o.deviceMemory) ? o.deviceMemory : null,
        // hbStopped：心跳为何停止。null/缺失 = 从未走过 pagehide ⇒ 进程被直接终止。
        hbStopped: o.hbStopped === 'unload' || o.hbStopped === 'bfcache' ? o.hbStopped : null,
        // 死因假说（诊断辅助，不参与崩溃分类）：把上面几个数字直接收敛成结论，
        // 免去每次人工比对。判据见 @shared/bootTrace 的 inferDeathHypothesis。
        hypothesis: inferDeathHypothesis({
          heartbeatAt: typeof o.heartbeatAt === 'number' ? o.heartbeatAt : undefined,
          heartbeats: typeof o.heartbeats === 'number' ? o.heartbeats : undefined,
          heapPeakMb: typeof o.heapPeakMb === 'number' ? o.heapPeakMb : undefined,
          deviceMemory: typeof o.deviceMemory === 'number' ? o.deviceMemory : undefined,
          lastMarkAt: lastMarkAt ?? undefined,
          lastMark: typeof o.lastMark === 'string' ? o.lastMark : undefined,
          hbStopped: o.hbStopped === 'unload' || o.hbStopped === 'bfcache' ? o.hbStopped : undefined,
        }),
        navType: typeof o.navType === 'string' ? o.navType.slice(0, 16) : '',
        mode: typeof o.mode === 'string' ? o.mode.slice(0, 16) : '',
        buildAt: typeof o.buildAt === 'string' ? o.buildAt.slice(0, 40) : '',
        reachedAuthOk: o.reachedAuthOk === true,
        // 错误摘要只带前 3 条、message 已由手机端截断（这里再兜一层）。
        errors: Array.isArray(o.errors)
          ? o.errors.slice(0, 3).map((e) => {
              const eo = (e ?? {}) as Record<string, unknown>;
              return {
                scope: typeof eo.scope === 'string' ? eo.scope.slice(0, 40) : '',
                name: typeof eo.name === 'string' ? eo.name.slice(0, 40) : '',
                message: typeof eo.message === 'string' ? eo.message.slice(0, 200) : '',
              };
            })
          : [],
      });
    }

    // SW 侧导航取证：每条记「导航时还有几个同源 window client 存活」，
    // 是判定「新页面顶掉旧页面」的唯一直接证据（桌面日志与页面埋点都拿不到）。
    const rawTrail = Array.isArray(params.navTrail) ? params.navTrail : [];
    let navs = 0;
    for (const t of rawTrail) {
      if (navs >= MAX_DEVICE_NAV_ENTRIES) break;
      const o = (t ?? {}) as Record<string, unknown>;
      const at = typeof o.at === 'number' && Number.isFinite(o.at) ? o.at : null;
      if (at === null) continue;
      navs += 1;
      // assetResult = SW 记录的**静态资源（js/css）加载成败**。
      // 真机已收窄到「HTML 到了、bundle 没执行」，这条是判定「资源下载失败」
      // 与「下载成功但执行失败」的唯一依据（页面侧跑不到，只有 SW 能看到）。
      if (o.kind === 'assetResult') {
        log.warn(SCOPE, 'mobile asset result', {
          conn: ctx.connId,
          deviceId: ctx.deviceId,
          at,
          name: typeof o.name === 'string' ? o.name.slice(0, 80) : '',
          failed: o.failed === true,
          ok: o.ok === true,
          status: typeof o.status === 'number' && Number.isFinite(o.status) ? o.status : null,
          ms: typeof o.ms === 'number' && Number.isFinite(o.ms) ? o.ms : null,
          err: typeof o.err === 'string' ? o.err.slice(0, 120) : '',
        });
        continue;
      }
      // navResult = SW 记录的**导航请求成败**（页面侧唯一看不到的一段）。
      // 与普通导航记录分开落成不同 msg，便于直接聚合「多少次导航请求失败」。
      if (o.kind === 'navResult') {
        log.warn(SCOPE, 'mobile nav result', {
          conn: ctx.connId,
          deviceId: ctx.deviceId,
          at,
          failed: o.failed === true,
          status: typeof o.status === 'number' && Number.isFinite(o.status) ? o.status : null,
          ms: typeof o.ms === 'number' && Number.isFinite(o.ms) ? o.ms : null,
          retried: o.retried === true,
          // 失败原因（两次 fetch 各自）—— 区分「HTML 没拿到」与「拿到但后续失败」。
          err1: typeof o.err1 === 'string' ? o.err1.slice(0, 120) : '',
          err2: typeof o.err2 === 'string' ? o.err2.slice(0, 120) : '',
        });
        continue;
      }
      log.info(SCOPE, 'mobile nav trace', {
        conn: ctx.connId,
        deviceId: ctx.deviceId,
        at,
        // >0 = 导航发生时上一个页面仍存活（新页面顶掉旧页面）。
        aliveClients: typeof o.alive === 'number' && Number.isFinite(o.alive) ? o.alive : null,
        url: typeof o.url === 'string' ? o.url.slice(0, 200) : '',
      });
    }

    log.info(SCOPE, 'device logs', {
      conn: ctx.connId,
      deviceName: ctx.deviceName,
      n: entries.length,
      boots,
      navs,
    });
    // 回传**实际接收**的 bootId 列表（审核 M5）：手机端只能按它 ack ——
    // 若只回 `{ok:true}`，手机端会以为整批都被接受并清库，而坏帧/超限被丢弃的
    // 那几条就永久丢失了（「发了但没到」不得被当成已送达）。
    return { ok: true, n: entries.length, accepted: acceptedBootIds };
  }

  /** stt.getTencentSignedUrl — 桌面只签名（HMAC-SHA1 纯计算，不访问网络）；
   *  手机拿到预签名 URL 后直连腾讯云 ASR WebSocket，音频不经过桌面中转。 */  private sttGetTencentSignedUrl(): unknown {
    const creds = this.deps.settings.get().stt?.tencentAsr;
    if (!creds?.secretId || !creds?.secretKey || !creds.appId?.trim()) {
      log.warn(SCOPE, 'STT 签名被拒：腾讯云配置不完整', {
        hasSecretId: !!creds?.secretId,
        hasSecretKey: !!creds?.secretKey,
        hasAppId: !!creds?.appId?.trim(),
      });
      throw new RemoteError(-32603, 'stt_tencent_url_failed: 未完整配置腾讯云 ASR SecretId / SecretKey / APPID（均为必填，APPID 在腾讯云控制台「账号信息」页获取）');
    }
    try {
      const voiceId = generateTencentVoiceId();
      const wsUrl = buildTencentAsrWsUrl(creds, voiceId);
      log.info(SCOPE, 'STT 腾讯云预签名 URL 已签发', {
        voiceId,
        secretIdPrefix: creds.secretId.slice(0, 8),
        appId: creds.appId.trim(),
        engineModelType: creds.engineModelType ?? '16k_zh',
      });
      return { wsUrl, voiceId };
    } catch (err) {
      log.error(SCOPE, 'STT getTencentSignedUrl failed', {}, err);
      throw new RemoteError(-32603, `stt_tencent_url_failed: ${(err as Error).message}`);
    }
  }

  // ---------------------------------------------------------- 远程终端

  private requireTerminal(): TerminalService {
    const term = this.deps.terminal;
    if (!term) throw new RemoteError(-32603, 'terminal_unavailable');
    return term;
  }

  /** terminal.open — 幂等确保会话的远程 PTY 存在（cwd = 会话工作目录），
   *  返回输出回放供手机端 xterm 重建滚动历史。cols/rows 可选：带上即建后即
   *  resize 到手机实际尺寸（缺省保持桌面同款的 80×24 起步）。 */
  private terminalOpen(params: Record<string, unknown>): RemoteTerminalOpenResult {
    const meta = requireRemoteSession(this.deps.sessions, params.sessionId);
    const term = this.requireTerminal();
    const key = remoteTerminalKey(meta.id);
    const replay = term.create(key, meta.cwd);
    const cols = termDim(params.cols);
    const rows = termDim(params.rows);
    if (cols && rows) term.resize(key, cols, rows);
    return { replay };
  }

  /** terminal.input — 手机端键入 → PTY（data 为原始控制序列文本）。 */
  private terminalInput(params: Record<string, unknown>): { ok: true } {
    const meta = requireRemoteSession(this.deps.sessions, params.sessionId);
    const data = str(params.data, 'data', 64 * 1024);
    if (data) this.requireTerminal().input(remoteTerminalKey(meta.id), data);
    return { ok: true };
  }

  private terminalResize(params: Record<string, unknown>): { ok: true } {
    const meta = requireRemoteSession(this.deps.sessions, params.sessionId);
    const cols = termDim(params.cols);
    const rows = termDim(params.rows);
    if (!cols || !rows) throw new RemoteError(-32602, 'invalid_params: cols/rows');
    this.requireTerminal().resize(remoteTerminalKey(meta.id), cols, rows);
    return { ok: true };
  }

  /** terminal.dispose — 关覆盖层即杀 PTY（同桌面关 tab 语义）；重开走 open 重建。 */
  private terminalDispose(params: Record<string, unknown>): { ok: true } {
    const meta = requireRemoteSession(this.deps.sessions, params.sessionId);
    this.requireTerminal().dispose(remoteTerminalKey(meta.id));
    return { ok: true };
  }

  /** terminal.list — 本会话名下的桌面终端清单（手机端只读查看候选）。 */
  private terminalList(params: Record<string, unknown>): { terminals: RemoteTerminalEntry[] } {
    const meta = requireRemoteSession(this.deps.sessions, params.sessionId);
    return { terminals: this.requireTerminal().listByOwner(meta.id) };
  }

  /** terminal.attach — 附着桌面终端输出流（只读查看；terminal.input 只映射
   *  remote: key，桌面 tab 结构性写不进）。归属未登记（旧版本创建的 tab）或
   *  非本会话的一律按不存在处理 —— 与会话可见性策略同口径，不泄露存在性。 */
  private terminalAttach(params: Record<string, unknown>): RemoteTerminalOpenResult {
    const meta = requireRemoteSession(this.deps.sessions, params.sessionId);
    const term = this.requireTerminal();
    const terminalId = str(params.terminalId, 'terminalId', 128);
    if (terminalId.startsWith(REMOTE_TERMINAL_PREFIX) || term.ownerOf(terminalId) !== meta.id) {
      throw new RemoteError(4004, 'terminal not found');
    }
    this.deps.service.attachTerminal(meta.id, terminalId);
    return { replay: term.replayOf(terminalId) ?? '' };
  }

  /** terminal.detach — 解除附着停止转发（删映射是安全动作，不校验归属）。 */
  private terminalDetach(params: Record<string, unknown>): { ok: true } {
    requireRemoteSession(this.deps.sessions, params.sessionId);
    this.deps.service.detachTerminal(str(params.terminalId, 'terminalId', 128));
    return { ok: true };
  }

  // ---------------------------------------------------------- 画面观测/接管

  private requireHub(): ScreencastHub {
    if (!this.deps.hub) throw new RemoteError(SCREENCAST_ERR.unavailable, 'screencast_unavailable');
    return this.deps.hub;
  }

  /** screencast.subscribe — 幂等；kind 缺省 auto（跟随最近活动源）。可见性守卫与
   *  会话操作同口径：sidechat/赛马/归档会话不可观测。params.binary=true 声明二进
   *  制帧能力（旧客户端无此字段 → 保持 JSON base64，新旧混跑）。 */
  private screencastSubscribe(params: Record<string, unknown>, ctx: RpcCtx): RemoteScreencastSubscribeResult {
    const meta = requireRemoteSession(this.deps.sessions, params.sessionId);
    const kindRaw = params.kind;
    const kind = kindRaw === 'browser' || kindRaw === 'computer' || kindRaw === 'auto' ? kindRaw : 'auto';
    return this.requireHub().subscribe(ctx.connId, ctx.deviceId, meta.id, kind, params.binary === true);
  }

  private screencastUnsubscribe(params: Record<string, unknown>, ctx: RpcCtx): { ok: true } {
    const meta = requireRemoteSession(this.deps.sessions, params.sessionId);
    this.requireHub().unsubscribe(ctx.connId, meta.id);
    return { ok: true };
  }

  /** screencast.snapshot — 手动高质量单帧（下拉刷新兜底）。 */
  private screencastSnapshot(params: Record<string, unknown>): Promise<RemoteScreencastSnapshotResult> {
    const meta = requireRemoteSession(this.deps.sessions, params.sessionId);
    return this.requireHub().snapshot(meta.id);
  }

  /** screencast.input — 触控注入。闸口全在 hub（总开关/源档位/口令放行/坐标反算）；
   *  text 内容绝不进日志。 */
  private screencastInput(params: Record<string, unknown>, ctx: RpcCtx): Promise<{ ok: true }> {
    const meta = requireRemoteSession(this.deps.sessions, params.sessionId);
    return this.requireHub().input(ctx.deviceId, { ...params, sessionId: meta.id });
  }

  /** screencast.unlockInput — 口令验证放行（设备级、固定有效期窗口）。pin 参数
   *  只在内存短暂存在：不落盘、不进日志、不进审计通道。 */
  private screencastUnlockInput(params: Record<string, unknown>, ctx: RpcCtx): RemoteScreencastUnlockResult {
    const hub = this.requireHub();
    const { expiresAt } = hub.unlock.unlock(ctx.deviceId, params.pin);
    return { ok: true, expiresAt };
  }

  /** screencast.stat — 手机端渲染滞后反馈（自适应降级数据源；低频：≥5s/次）。 */
  private screencastStat(params: Record<string, unknown>): { ok: true } {
    const meta = requireRemoteSession(this.deps.sessions, params.sessionId);
    this.requireHub().stat(meta.id, params.behindMs);
    return { ok: true };
  }
}
