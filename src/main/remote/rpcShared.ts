/**
 * rpcShared — 远端 RPC 域共享契约、会话守卫与附件工具函数。
 */
import { join } from 'node:path';
import { app } from 'electron';
import { BUILT_IN_ENGINE_IDS, isCustomAcpEngine } from '@shared/engines';
import type { AnnotationSelection, AppSettings, ChatSelection, EngineId, EngineSwitchHandover, SessionMeta, UnifiedMessage } from '@shared/types';
import type { XAgentRemotePort } from './xagentRpc';
import { extractFileChips } from '@shared/fileChips';
import { canSessionTriggerXAgent, isXAgentDispatchUnavailableError, sanitizeXAgentDispatch, type XAgentDispatchSpec } from '@shared/xagentDispatch';
import {
  extractSelections,
  fromSelectionArtifactKind,
  isAnnotationSelection,
  isCodeSelection,
  isRaceArtifactSelection,
  isTerminalSelection,
  selectionChipLabeler,
  toSelectionArtifactKind,
} from '@shared/selectionChips';
import { generateTitle } from '../titleGen';
import { isHiddenDerivedSession } from '@shared/sessionPolicy';
import { isRemoteVisible, type RemoteMessageBody, type RemoteRaceArtifactKind, type RemoteSyncEnvelopeMeta } from '@shared/remote';
import type { RemoteSyncLane } from '@shared/remoteSync';
import type { SettingsStore } from '../config/settings';
import { toRemoteError } from '../app/appResult';
import type { DomainEventBus } from '../app/domainEventBus';
import { RACE_ARTIFACT_KINDS, readRaceArtifactBody } from '../app/raceControl';
import type { OpencodeServerHost } from '../engine/opencode/OpencodeServerHost';
import type { DshCatalogService } from '../engine/dsh/DshCatalog';
import type { KapServerHost } from '../engine/kimi/KapServerHost';
import type { SessionManager } from '../engine/SessionManager';
import type { RaceManager } from '../race/RaceManager';
import type { CronService } from '../cron/CronService';
import type { NotificationCenter } from '../notify/NotificationCenter';
import type { ApplicationServices } from '../composition/application';
import type { SkillService } from '../extension/skillService';
import { DeviceRegistry, RemoteError } from './deviceRegistry';
import type { ApprovalTracker } from './approvalTracker';
import type { RemoteService } from './remoteService';
import type { WebPushService } from './webPushService';
import { planRemoteAttachments, saveRemoteAttachments, type AttachmentIngestLimits } from './attachmentStore';
import { resolveSessionReadFs } from './remoteFs';
import { toRemoteMessageBody } from './settingsProjection';
import { defaultColdReadScheduler } from './coldReadScheduler';
import { readMessageStampForRemote } from './sessionRuntimeMirror';
import type { DirectUsageRecorder } from '../usage/directUsage';
import type { TerminalService } from '../terminal/TerminalService';
import { REMOTE_TERMINAL_PREFIX } from '../terminal/terminalAgentTypes';
import { log } from '../log/logger';
import type { ScreencastHub } from './screencastHub';

export { RACE_ARTIFACT_KINDS, readRaceArtifactBody };

export const SCOPE = 'remote.rpc';
export const REMOTE_ENGINE_IDS = [...BUILT_IN_ENGINE_IDS] as EngineId[];

/** 将应用层 / 领域层异常转为传输层 RemoteError 抛出。 */
export function throwAsRemoteError(err: unknown): never {
  if (isXAgentDispatchUnavailableError(err)) throw new RemoteError(4012, 'xagent_dispatch_unavailable');
  if (err instanceof RemoteError) throw err;
  const spec = toRemoteError(err);
  throw new RemoteError(spec.code, spec.message, spec.data);
}

/** 同步委托应用层并将领域错误映射为 RemoteError。 */
export function wrapAppRpcSync<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    throwAsRemoteError(err);
  }
}

/** 异步委托应用层并将领域错误映射为 RemoteError。 */
export async function wrapAppRpc<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throwAsRemoteError(err);
  }
}

/** device.logs 单帧上限（有界：手机端已自限，这里是信任边界上的兜底）。
 *  注意三处循环都是**先过滤坏帧再计数** —— 先按下标截断会让坏帧占掉配额、
 *  把后面的好帧挤掉。 */
export const MAX_DEVICE_LOG_ENTRIES = 100;

export const MAX_DEVICE_BOOT_ENTRIES = 8;

export const MAX_DEVICE_NAV_ENTRIES = 48;

/** 远程终端 PTY key 前缀（领域常量 re-export，保持公开名）：与桌面 tab 的 uuid 隔离；同会话幂等复用同一 PTY。 */
export { REMOTE_TERMINAL_PREFIX };

export function remoteTerminalKey(sessionId: string): string {
  return REMOTE_TERMINAL_PREFIX + sessionId;
}

/** session.send 系 fileAttachments（文件魔法贴路径）上限：单条消息最多引用 20 个文件。 */
export const MAX_FILE_ATTACHMENTS = 20;

export interface RpcCtx {
  connId: string;
  deviceId: string;
  deviceName?: string;
  /** 慢调用成因诊断（可选出参）：需要归因的 handler 把阶段耗时/规模写进来，
   *  慢调用时由 RemoteService 打进 `rpc slow` 日志。缺省 undefined —— 不写不收费，
   *  不影响其它 handler。写入约定：只放**低基数**数字/短字符串（便于聚合），
   *  不要塞路径列表或 payload。 */
  diag?: Record<string, unknown>;
  /** 响应帧可选单调因果版本元数据（由 handler 读状态前通过 `stampSync` 签章）。 */
  sync?: RemoteSyncEnvelopeMeta;
  /** 由 RemoteService 注入：在读取宿主权威状态前为响应签发 `(producerEpoch, revision)`。 */
  stampSync?: (lane: RemoteSyncLane, key?: string, authoritative?: boolean) => RemoteSyncEnvelopeMeta;
  /** 连接断连取消信号（ConnState 专属 AbortController）。 */
  signal?: AbortSignal;
}

/** 目录条目 → 模型展示名表（`slug → displayName`）。与 slug 逐字相同的展示名
 *  不投影：手机端的回落本就是原始 slug，多传一份纯冗余（omp 目录里两者相同的
 *  条目实测占比极高）。唯一真源在引擎目录，这里只做形状归一。 */
export function modelLabelsFrom(entries: ReadonlyArray<{ slug: string; displayName?: string }>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of entries) {
    if (e.displayName && e.displayName !== e.slug) out[e.slug] = e.displayName;
  }
  return out;
}

/** 会话守卫：存在且满足可见性策略（非 archived/sidechat/race）；隐藏会话按不存在处理。 */
export function requireRemoteSession(sessions: SessionManager, sessionId: unknown): SessionMeta {
  if (typeof sessionId !== 'string' || !sessionId) throw new RemoteError(-32602, 'invalid_params');
  const m = sessions.list().find((s) => s.id === sessionId);
  if (!m || !isRemoteVisible(m)) throw new RemoteError(4004, 'session not found');
  return m;
}

/** 会话守卫（sidechat 放行版）：手机 SideChatOverlay 显式按 id 操作分支会话
 *  （sidechat.open 返回的 id 走 send/历史/模型切换），archived/race 仍按不存在
 *  处理。列表类投影（session.list/digests）不用它 —— sidechat 永不进列表。 */
export function requireRemoteSessionOrSidechat(sessions: SessionManager, sessionId: unknown): SessionMeta {
  if (typeof sessionId !== 'string' || !sessionId) throw new RemoteError(-32602, 'invalid_params');
  const m = sessions.list().find((s) => s.id === sessionId);
  if (!m || m.archived || m.raceId || isHiddenDerivedSession(m) || isCustomAcpEngine(m.engine)) {
    throw new RemoteError(4004, 'session not found');
  }
  return m;
}

/** 会话守卫（sidechat + 归档放行版）：读历史/图片/运行时等只读投影用；race / 隐藏派生 / custom-acp 仍拒绝。 */
export function requireRemoteSessionOrSidechatAllowArchived(sessions: SessionManager, sessionId: unknown): SessionMeta {
  if (typeof sessionId !== 'string' || !sessionId) throw new RemoteError(-32602, 'invalid_params');
  const m = sessions.list().find((s) => s.id === sessionId);
  if (!m || m.raceId || isHiddenDerivedSession(m) || isCustomAcpEngine(m.engine)) {
    throw new RemoteError(4004, 'session not found');
  }
  return m;
}

/** 会话守卫（已归档专用）：只允许操作真实处于归档态的普通会话。 */
export function requireArchivedRemoteSession(sessions: SessionManager, sessionId: unknown): SessionMeta {
  if (typeof sessionId !== 'string' || !sessionId) throw new RemoteError(-32602, 'invalid_params');
  const m = sessions.list().find((s) => s.id === sessionId);
  if (!m || !m.archived || m.sidechat || m.raceId || isHiddenDerivedSession(m) || isCustomAcpEngine(m.engine)) {
    throw new RemoteError(4004, 'session not found');
  }
  return m;
}

/**
 * 注意：「closed」在桌面语义里是内部懒挂起标记（forkToEngine 空会话切换 /
 * undo 等场景设置，首次 prompt 自动复活），不是用户可见终态 —— 桌面
 * Composer 对其零特殊处理。远程侧同样按普通可聊状态对待，不再拦截写动作。
 */

export function assertNotUndoing(sessions: SessionManager, meta: SessionMeta): void {
  if (sessions.isUndoing(meta.id)) throw new RemoteError(4009, 'undoing');
}

export function str(v: unknown, name: string, max = 4096): string {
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
export const RACE_PROMPT_MAX_CHARS = 50_000;

/** 可选字符串参数（信任边界口径）：非字符串/超长/空串一律当没传，不抛错。 */
export function optStr(v: unknown, max = 256): string | undefined {
  return typeof v === 'string' && v && v.length <= max ? v : undefined;
}

/** 切引擎交接口径的入参消毒（信任边界：非法形状忽略为 undefined = 缺省全量档，
 *  绝不因脏入参抛错；`turns` 参数已随 recent 档一并删除，来什么都不看）。 */
export function parseHandover(v: unknown): EngineSwitchHandover | undefined {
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

/** 终端行列参数：合法（有限整数 1..500）则返回，非法/缺省返回 undefined 由调用方兜底。 */
export function termDim(v: unknown): number | undefined {
  if (typeof v !== 'number' || !Number.isFinite(v)) return undefined;
  const n = Math.floor(v);
  return n >= 1 && n <= 500 ? n : undefined;
}

export const NONCE_RE = /^[A-Za-z0-9_-]{8,64}$/;

export const META_FLAG_OPS = {
  pinned: { fn: 'setPinned', on: 'session pinned via remote', off: 'session unpinned via remote' },
  locked: { fn: 'setLocked', on: 'session locked via remote', off: 'session unlocked via remote' },
} as const;

/** RpcHandler 依赖容器类型（由各远端 RPC 域模块共享）。 */
export interface RpcDeps {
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
    kapHost?: KapServerHost;
    /** 画面观测/接管枢纽（缺省 = screencast.* 回 screencast_unavailable）。 */
    hub?: ScreencastHub;
    /** 可选：公开设置变更后的通知（主进程 → 桌面渲染层跟手）。 */
    onSettingsChanged?: (settings: AppSettings) => void;
    /** 可选：技能管理器（skill.proposalSave/status 与桌面 IPC 共用同一入口）。
     *  缺省时回落到 getSharedSkillService(settings) 的同一单例（串行保存队列 +
     *  回执 ledger 的唯一性由它承载）；桌面主进程正常路径应注入该单例。 */
    skillService?: SkillService;
    /** 可选：应用服务层实例（桌面 IPC 与手机 RPC 共用同一业务实现）。
     *  缺省时经 composition 唯一工厂兜底（测试/容错构造），不复制业务逻辑；
     *  生产入口 `main/index.ts` 显式注入同一实例。 */
    application?: ApplicationServices;
    xagent?: XAgentRemotePort;
    /** 可选：领域事件总线（独立测试未注入时 RpcHandler 自建兜底总线）。 */
    domainEvents?: DomainEventBus;
    /** 为 true 时设置广播与隐藏模型派生副作用由 SettingsStore.onChanged 驱动，跳过 handler 手工双推。 */
    managedSettingsBroadcast?: boolean;
    }

/** 消息投影语言：选区/批注标记按桌面设置语言复原字面量（发送时即以此语言烘焙）。 */
export function msgLang(deps: RpcDeps): 'zh' | 'en' {
  return deps.settings.get().language === 'en' ? 'en' : 'zh';
}

/** 异步非驻留冷读会话完整消息（受 `defaultColdReadScheduler` 双优先级并发调度保护）。 */
export async function readMessagesForRemote(
  sessions: RpcDeps['sessions'],
  sessionId: string,
  priority: 'foreground' | 'background' = 'foreground',
  signal?: AbortSignal,
): Promise<{ messages: UnifiedMessage[]; degraded: boolean }> {
  if (typeof sessions.readMessagesColdAsync === 'function') {
    const res = await defaultColdReadScheduler.schedule(
      priority,
      () => sessions.readMessagesColdAsync!(sessionId),
      { signal },
    );
    return { messages: res.messages, degraded: Boolean(res.degraded) };
  }
  return { messages: sessions.getMessages(sessionId), degraded: false };
}

/** 异步读取会话消息版本戳（用于冷读前后防跨拍错位对账）。 */
export async function readStampAsyncForRemote(sessions: RpcDeps['sessions'], meta: SessionMeta): Promise<string> {
  if (typeof sessions.readMessagesStampAsync === 'function') {
    return (await sessions.readMessagesStampAsync(meta.id)) ?? `${meta.updatedAt}`;
  }
  return readMessageStampForRemote(sessions, meta.id) ?? `${meta.updatedAt}`;
}

/** 按 id 取单条 tool_call / user 的全文正文（两个 RPC 共用；守卫由调用方各自把关）。
 *  真实运行时优先走 `sessions.readMessageBody` 冷感知全异步侧车路径（零同步读盘、零常驻污染）；
 *  仅当单测替身未挂载 `readMessageBody` 时回落同步路径。 */
export function messageBodyOf(
  deps: RpcDeps,
  sessionId: string,
  messageIdRaw: unknown,
): RemoteMessageBody | Promise<RemoteMessageBody> {
  const messageId = str(messageIdRaw, 'messageId', 64);
  if (typeof deps.sessions.readMessageBody === 'function') {
    return (async (): Promise<RemoteMessageBody> => {
      const bodyRes = await deps.sessions.readMessageBody(sessionId, messageId);
      if (!bodyRes || (bodyRes.kind !== 'tool_call' && bodyRes.kind !== 'user')) {
        throw new RemoteError(4000, 'message_not_found');
      }
      if (bodyRes.kind === 'user') {
        return bodyRes.body.selections?.length ? { selections: bodyRes.body.selections } : {};
      }
      // 读取结构化元数据（events/tail/skillProposals/subagent）并叠加已无损水合的侧车正文；
      // 驻留态零 IO，冷会话走单条字节切片冷读（零常驻污染、绝不丢 skillProposals/events/tail/subagent）。
      const resident = deps.sessions.peekCachedMessages?.(sessionId);
      let rawMsg = resident?.find(
        (m): m is Extract<UnifiedMessage, { kind: 'tool_call' }> => m.kind === 'tool_call' && m.id === messageId,
      );
      if (!rawMsg && typeof deps.sessions.readMessageColdAwareAsync === 'function') {
        const coldSingle = await deps.sessions.readMessageColdAwareAsync(sessionId, messageId);
        if (coldSingle?.kind === 'tool_call') rawMsg = coldSingle;
      }
      if (rawMsg) {
        const merged: Extract<UnifiedMessage, { kind: 'tool_call' }> = {
          ...rawMsg,
          content: {
            ...rawMsg.content,
            ...(bodyRes.body.diff ? { diff: bodyRes.body.diff } : {}),
            ...(bodyRes.body.text !== undefined ? { text: bodyRes.body.text } : {}),
            ...(bodyRes.body.command !== undefined ? { command: bodyRes.body.command } : {}),
            ...(bodyRes.body.patch !== undefined ? { patch: bodyRes.body.patch } : {}),
            ...(bodyRes.body.input !== undefined ? { input: bodyRes.body.input } : {}),
            ...(bodyRes.body.taskPrompt !== undefined ? { taskPrompt: bodyRes.body.taskPrompt } : {}),
            ...(bodyRes.body.skillProposals?.items?.length ? { skillProposals: bodyRes.body.skillProposals } : {}),
            ...(bodyRes.body.transcript?.length || bodyRes.body.events?.length || bodyRes.body.tail?.length
              ? {
                  progress: {
                    ...rawMsg.content?.progress,
                    ...(bodyRes.body.transcript?.length ? { transcript: bodyRes.body.transcript } : {}),
                    ...(bodyRes.body.events?.length ? { events: bodyRes.body.events } : {}),
                    ...(bodyRes.body.tail?.length ? { tail: bodyRes.body.tail } : {}),
                  },
                }
              : {}),
          },
        };
        return toRemoteMessageBody(merged);
      }
      const synthetic: Extract<UnifiedMessage, { kind: 'tool_call' }> = {
        kind: 'tool_call',
        id: messageId,
        turnId: 0,
        toolCallId: messageId,
        title: '',
        toolKind: '',
        status: 'completed',
        createdAt: 0,
        content: {
          ...(bodyRes.body.diff ? { diff: bodyRes.body.diff } : {}),
          ...(bodyRes.body.text !== undefined ? { text: bodyRes.body.text } : {}),
          ...(bodyRes.body.command !== undefined ? { command: bodyRes.body.command } : {}),
          ...(bodyRes.body.patch !== undefined ? { patch: bodyRes.body.patch } : {}),
          ...(bodyRes.body.input !== undefined ? { input: bodyRes.body.input } : {}),
          ...(bodyRes.body.taskPrompt !== undefined ? { taskPrompt: bodyRes.body.taskPrompt } : {}),
          ...(bodyRes.body.skillProposals?.items?.length ? { skillProposals: bodyRes.body.skillProposals } : {}),
          ...(bodyRes.body.transcript?.length || bodyRes.body.events?.length || bodyRes.body.tail?.length
            ? {
                progress: {
                  ...(bodyRes.body.transcript?.length ? { transcript: bodyRes.body.transcript } : {}),
                  ...(bodyRes.body.events?.length ? { events: bodyRes.body.events } : {}),
                  ...(bodyRes.body.tail?.length ? { tail: bodyRes.body.tail } : {}),
                },
              }
            : {}),
        },
      };
      return toRemoteMessageBody(synthetic);
    })();
  }
  const msg = deps.sessions
    .getMessages(sessionId)
    .find(
      (m): m is Extract<UnifiedMessage, { kind: 'tool_call' | 'user' }> =>
        (m.kind === 'tool_call' || m.kind === 'user') && m.id === messageId,
    );
  if (!msg) throw new RemoteError(4000, 'message_not_found');
  if (msg.kind === 'user') {
    if (msg.selectionsRef && !msg.selections?.length) {
      const hydrated = deps.sessions.readUserSelectionsSync?.(sessionId, msg);
      if (hydrated && hydrated.length > 0) {
        return toRemoteMessageBody({ ...msg, selections: hydrated });
      }
    }
    return toRemoteMessageBody(msg);
  }
  const progress = msg.content?.progress;
  let effectiveMsg = msg;
  if (progress?.transcriptRef && !progress.transcript?.length) {
    const hydrated = deps.sessions.readMessageTranscriptSync?.(sessionId, messageId);
    if (hydrated && hydrated.length > 0) {
      effectiveMsg = {
        ...effectiveMsg,
        content: {
          ...effectiveMsg.content,
          progress: { ...progress, transcript: hydrated },
        },
      };
    }
  }
  const content = effectiveMsg.content;
  if (
    (content?.diffRef && content.diff?.oldText === undefined && content.diff?.newText === undefined) ||
    (content?.textRef && content.text === undefined) ||
    (content?.patchRef && content.patch === undefined) ||
    (content?.inputRef && content.input === undefined) ||
    (content?.taskPromptRef && content.taskPrompt === undefined)
  ) {
    const blobs = deps.sessions.readMessageToolBlobsSync?.(sessionId, messageId);
    if (blobs) {
      effectiveMsg = {
        ...effectiveMsg,
        content: {
          ...content,
          ...(blobs.diff ? { diff: blobs.diff } : {}),
          ...(blobs.text !== undefined ? { text: blobs.text } : {}),
          ...(blobs.patch !== undefined ? { patch: blobs.patch } : {}),
          ...(blobs.input !== undefined ? { input: blobs.input } : {}),
          ...(blobs.taskPrompt !== undefined ? { taskPrompt: blobs.taskPrompt } : {}),
        },
      };
    }
  }
  return toRemoteMessageBody(effectiveMsg);
}

/** 首条消息自动命名（远端路径补齐）：桌面渲染层在 sendPromptTo 里做这件事，
 *  手机 session.send 直达主进程不经渲染层 —— 这里同口径复刻（chatStore.
 *  autoTitleSession）：仍是默认标题哨兵（新会话 / New chat）时命名；设置为
 *  AI 生成的等 AI 结果一次性落名（不先落截取式，避免「哨兵→截取→AI」两跳
 *  闪烁），失败/未配置回退截取式，期间被改名（标题离开哨兵）则放弃，
 *  绝不阻塞发送。rename 走 sessions.rename → touch，标题经 session.updated
 *  / listChanged 推回手机。 */
export function autoTitleRemote(
  deps: RpcDeps,
  sessionId: string,
  text: string,
  stripFileRefPaths?: readonly string[],
  stripSelections?: readonly ChatSelection[],
): void {
  const sessions = deps.sessions;
  const meta = sessions.list().find((s) => s.id === sessionId);
  // 分支（fork / 切引擎）不自动命名：标题继承自源会话，首条消息不该覆盖它。
  if (!meta || meta.parentId || !(meta.title === '新会话' || meta.title === 'New chat')) return;
  const startTitle = meta.title;
  // 魔法贴标记前置的消息：命名时先剥掉已知文件引用与选区标记，防标题变成
  // 「main.ts(D:/proj/mai…」或「最终方案 v1 (裁判)(race:…」；剥空回退可读名称或原文。
  let titleText = stripFileRefPaths?.length ? extractFileChips(text, stripFileRefPaths).text : text;
  if (stripSelections?.length) {
    titleText = extractSelections(titleText, stripSelections, selectionChipLabeler(msgLang(deps))).text;
  }
  if (!titleText.trim()) {
    const firstSel = stripSelections?.[0];
    if (firstSel) {
      if (isRaceArtifactSelection(firstSel)) titleText = firstSel.title;
      else if (isAnnotationSelection(firstSel)) titleText = firstSel.instruction;
      else if (isCodeSelection(firstSel) || isTerminalSelection(firstSel)) titleText = firstSel.fileName;
    }
    if (!titleText.trim()) titleText = text;
  }
  const fallback = titleText.trim().slice(0, 24) || startTitle;
  const applyFallback = (): void => {
    const cur = sessions.list().find((s) => s.id === sessionId);
    if (cur && cur.title === startTitle && fallback !== startTitle) sessions.rename(sessionId, fallback);
  };
  const tg = deps.settings.get().titleGen;
  if (!tg || tg.mode !== 'ai' || !titleText.trim() || !deps.directUsage) {
    applyFallback();
    return;
  }
  void generateTitle(tg, titleText, deps.directUsage)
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
/** 附件根目录（userData/remote-attachments）。 */
export function attachmentRoot(_deps: RpcDeps): string {
  return join(app.getPath('userData'), 'remote-attachments');
}

/** 手机端附件（图片 + 文档）校验 + 落盘。缺省/空数组 → []；非法即抛 RemoteError。
 *
 *  类型 / 张数 / 体积判据全部收口在 `@shared/mobileAttachmentPolicy` 的
 *  `planAttachments`（经 `./attachmentStore` 的 `planRemoteAttachments` 映射错误码），
 *  这里只保留「先校验、后落盘」的顺序：拒绝必须先于任何落盘与消息落账。
 *  `root` 只给 cron 用（中转目录 `remote-attachments/cron-upload`），默认会话根。 */
export async function ingestAttachments(
  deps: RpcDeps,
  sessionId: string,
  raw: unknown,
  limits: AttachmentIngestLimits = {},
  root: string = attachmentRoot(deps),
): Promise<string[]> {
  const items = planRemoteAttachments(raw, limits);
  try {
    return await saveRemoteAttachments(root, sessionId, items);
  } catch (err) {
    log.warn(SCOPE, 'attachment save failed', { sessionId }, err instanceof Error ? err : undefined);
    throw new RemoteError(-32603, 'attachment_save_failed');
  }
}

/** session.send 系 fileAttachments（手机端文件魔法贴路径）校验：必须为绝对路径且
 *  落在会话 workspace 根之一（resolveSessionFs 词法边界，与 fs.* 同闸口），
 *  防手机端越权把任意磁盘文件引为 prompt 附件；返回归一化路径。
 *  失败时在 data.path 回带**是哪一条引用**出错：手机端发送失败提示要点名该胶囊，
 *  否则用户面对多条引用无从判断该删哪个。 */
function resolveReadableAcrossMetas(metas: readonly SessionMeta[], rawPath: string): string {
  let lastErr: unknown;
  for (const candidate of metas) {
    try {
      return resolveSessionReadFs(candidate, rawPath).target;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr ?? new Error('path_outside_workspace');
}

export function ingestFileAttachments(
  _deps: RpcDeps,
  meta: SessionMeta | readonly SessionMeta[],
  raw: unknown,
): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new RemoteError(-32602, 'invalid_params: fileAttachments');
  if (raw.length > MAX_FILE_ATTACHMENTS) throw new RemoteError(-32602, 'invalid_params: too many file attachments');
  const metas = Array.isArray(meta) ? meta : [meta];
  return raw.map((p) => {
    const s = str(p, 'fileAttachments[]', 1024);
    try {
      return resolveReadableAcrossMetas(metas, s);
    } catch {
      throw new RemoteError(-32602, 'invalid_params: file_attachment', { path: s });
    }
  });
}

export function ingestXAgentDispatch(
  raw: unknown,
  meta: SessionMeta,
  settings: SettingsStore,
): XAgentDispatchSpec | undefined {
  if (raw === undefined) return undefined;
  const spec = sanitizeXAgentDispatch(raw);
  if (!spec) throw new RemoteError(-32602, 'invalid_params: xagentDispatch');
  if (!canSessionTriggerXAgent({ ...meta, xagentEnabled: settings.get().xagent?.enabled })) {
    throw new RemoteError(4012, 'xagent_dispatch_unavailable');
  }
  return spec;
}

/** session.send 系 selections（4 类魔法贴选区）边界校验。
 *  放行 race_artifact / annotation / TerminalSelection / CodeSelection，约束总数 ≤ MAX_FILE_ATTACHMENTS、
 *  正文 ≤ MAX_SEND_TEXT_CHARS；CodeSelection 强制校验工作区边界，annotation 剥离客户端传入的本地附件路径；
 *  race_artifact 缺正文时尝试从当前赛马权威群组读取兜底。 */
export async function ingestSelections(
  deps: RpcDeps,
  raw: unknown,
  meta?: SessionMeta | readonly SessionMeta[],
): Promise<ChatSelection[]> {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new RemoteError(-32602, 'invalid_params: selections');
  if (raw.length > MAX_FILE_ATTACHMENTS) throw new RemoteError(-32602, 'invalid_params: too many selections');
  const validKinds = RACE_ARTIFACT_KINDS as readonly string[];
  const selections: ChatSelection[] = [];
  const parseSelection = async (item: unknown): Promise<ChatSelection> => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new RemoteError(-32602, 'invalid_params: selections[]');
    }
    const o = item as Record<string, unknown>;
    if (o.kind === 'race_artifact') {
      const id = str(o.id, 'selections[].id', 128);
      const raceId = str(o.raceId, 'selections[].raceId', 128);
      const rawKind = str(o.artifactKind, 'selections[].artifactKind', 32);
      if (rawKind !== 'preJudge' && !validKinds.includes(rawKind)) {
        throw new RemoteError(-32602, 'invalid_params: selections[].artifactKind');
      }
      const artifactKind = rawKind === 'preJudge' ? 'preJudge' : toSelectionArtifactKind(rawKind as RemoteRaceArtifactKind);
      const title = str(o.title, 'selections[].title', 256);
      const roleLabel = optStr(o.roleLabel, 128);
      let text: string;
      if (typeof o.text === 'string') {
        if (o.text.length > MAX_SEND_TEXT_CHARS) throw new RemoteError(-32602, 'invalid_params: selections[].text too long');
        text = o.text;
      } else if (o.text === undefined) {
        text = '';
      } else {
        throw new RemoteError(-32602, 'invalid_params: selections[].text');
      }
      if (!text) {
        const group = deps.race?.get(raceId);
        const mappedKind = fromSelectionArtifactKind(artifactKind);
        if (group) {
          const stagedContextBody = mappedKind === 'stagedContext' ? await deps.race?.readStagedContext(raceId) : undefined;
          text = readRaceArtifactBody(group, mappedKind, { stagedContextBody });
        }
      }
      return {
        id,
        kind: 'race_artifact' as const,
        raceId,
        artifactKind,
        title,
        ...(roleLabel ? { roleLabel } : {}),
        text,
      };
    }
    if (o.kind === 'annotation') {
      const id = str(o.id, 'selections[].id', 128);
      if (!id) throw new RemoteError(-32602, 'invalid_params: selections[].id');
      const instruction = str(o.instruction, 'selections[].instruction', MAX_SEND_TEXT_CHARS);
      const url = str(o.url, 'selections[].url', 2048);
      const selector = optStr(o.selector, 1024);
      const componentPath = optStr(o.componentPath, 1024);
      const componentSource = optStr(o.componentSource, 1024);
      let box: AnnotationSelection['box'];
      if (o.box !== undefined) {
        if (!o.box || typeof o.box !== 'object' || Array.isArray(o.box)) {
          throw new RemoteError(-32602, 'invalid_params: selections[].box');
        }
        const b = o.box as Record<string, unknown>;
        if (
          typeof b.x !== 'number' || !Number.isFinite(b.x) ||
          typeof b.y !== 'number' || !Number.isFinite(b.y) ||
          typeof b.width !== 'number' || !Number.isFinite(b.width) ||
          typeof b.height !== 'number' || !Number.isFinite(b.height)
        ) {
          throw new RemoteError(-32602, 'invalid_params: selections[].box');
        }
        box = { x: b.x, y: b.y, width: b.width, height: b.height };
      }
      // 显式忽略并剥离客户端传入的 attachmentPath / attachmentPaths，防止越权读取主机任意文件。
      return {
        id,
        kind: 'annotation' as const,
        instruction,
        url,
        ...(selector ? { selector } : {}),
        ...(componentPath ? { componentPath } : {}),
        ...(componentSource ? { componentSource } : {}),
        ...(box ? { box } : {}),
      };
    }
    if (o.kind === undefined && 'termId' in o) {
      const id = str(o.id, 'selections[].id', 128);
      if (!id) throw new RemoteError(-32602, 'invalid_params: selections[].id');
      const termId = str(o.termId, 'selections[].termId', 128);
      if (!termId) throw new RemoteError(-32602, 'invalid_params: selections[].termId');
      const cwd = str(o.cwd, 'selections[].cwd', 1024);
      if (cwd.includes('\0')) throw new RemoteError(-32602, 'invalid_params: selections[].cwd');
      const fileName = str(o.fileName, 'selections[].fileName', 256);
      if (typeof o.text !== 'string') throw new RemoteError(-32602, 'invalid_params: selections[].text');
      if (o.text.length > MAX_SEND_TEXT_CHARS) throw new RemoteError(-32602, 'invalid_params: selections[].text too long');
      return {
        id,
        termId,
        cwd,
        fileName,
        text: o.text,
      };
    }
    if (o.kind === undefined && 'path' in o && 'startLine' in o) {
      const id = str(o.id, 'selections[].id', 128);
      if (!id) throw new RemoteError(-32602, 'invalid_params: selections[].id');
      const rawPath = str(o.path, 'selections[].path', 1024);
      let path = rawPath;
      const metas = meta ? (Array.isArray(meta) ? meta : [meta]) : undefined;
      if (metas && metas.length > 0) {
        try {
          path = resolveReadableAcrossMetas(metas, rawPath);
        } catch {
          throw new RemoteError(-32602, 'invalid_params: selection_path', { path: rawPath });
        }
      } else if (!rawPath || rawPath.includes('\0')) {
        throw new RemoteError(-32602, 'invalid_params: selection_path', { path: rawPath });
      }
      const fileName = str(o.fileName, 'selections[].fileName', 256);
      const ext = typeof o.ext === 'string' ? str(o.ext, 'selections[].ext', 32) : '';
      if (typeof o.startLine !== 'number' || !Number.isInteger(o.startLine) || o.startLine < 1) {
        throw new RemoteError(-32602, 'invalid_params: selections[].startLine');
      }
      if (typeof o.endLine !== 'number' || !Number.isInteger(o.endLine) || o.endLine < o.startLine) {
        throw new RemoteError(-32602, 'invalid_params: selections[].endLine');
      }
      if (typeof o.text !== 'string') throw new RemoteError(-32602, 'invalid_params: selections[].text');
      if (o.text.length > MAX_SEND_TEXT_CHARS) throw new RemoteError(-32602, 'invalid_params: selections[].text too long');
      return {
        id,
        path,
        fileName,
        ext,
        startLine: o.startLine,
        endLine: o.endLine,
        text: o.text,
      };
    }
    throw new RemoteError(-32602, 'invalid_params: selections[].kind');
  };
  for (const item of raw) selections.push(await parseSelection(item));
  return selections;
}
