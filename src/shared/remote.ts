/**
 * 远程控制协议类型 SSOT（docs/远程控制实施规格.md §3.7）。
 *
 * 桌面主进程与手机端共用此文件定义的线上形态；mobile/ 侧维护一份
 * 同构精简拷贝（无 Electron/Node 依赖）。持久化形态 RemoteDeviceRecord
 * 落在 ./types（AppSettings 所在文件），此处只做类型再导出，避免循环依赖。
 */

import type { SessionReadOnlyPolicyView } from './engines/readOnlySpec';
import type {
  AntigravityWarmupAccountStatus,
  AntigravityWarmupChannelConfig,
  AntigravityWarmupChannelOutcome,
  AntigravityWarmupChannelPatch,
  AntigravityWarmupChannelResult,
  AntigravityWarmupChannelsConfig,
  AntigravityWarmupSettings,
  AntigravityWarmupSettingsPatch,
  AntigravityWarmupStatus,
} from './antigravityWarmup';
import type { RemoteSyncEnvelopeMeta } from './remoteSync';
import type { ChangeGitState } from './changesVisibility';
import type { ComposerLayout, ComposerLayoutPatch } from './composerLayout';
import type { XAgentDispatchSpec } from './xagentDispatch';
import {
  SESSION_LINK_PROTOCOL_VERSION,
  type SessionLinkCandidate,
  type SessionLinkDraftItem,
  type SessionLinkLoopAlert,
  type SessionLinkOutlineResponse,
  type SessionLinkPromptMeta,
  type SessionLinkRecordView,
  type SessionLinkSettings,
  type SessionLinkSystemNotice,
  type SessionLinkUiStateSnapshot,
} from './sessionLink';
import { cutText } from './text';
import {
  MODEL_VISIBILITY_SPEC_LIST,
  type HiddenModelField,
  type HiddenModelsDeltaField,
  type WireVisibilityRow,
} from './modelCatalog';
export type { RemoteSyncEnvelopeMeta };
export { SESSION_LINK_PROTOCOL_VERSION };
export type {
  SessionLinkCandidate,
  SessionLinkDraftItem,
  SessionLinkLoopAlert,
  SessionLinkOutlineResponse,
  SessionLinkPromptMeta,
  SessionLinkRecordView,
  SessionLinkSettings,
  SessionLinkSystemNotice,
  SessionLinkUiStateSnapshot,
};
export type {
  AntigravityWarmupAccountStatus,
  AntigravityWarmupChannelConfig,
  AntigravityWarmupChannelOutcome,
  AntigravityWarmupChannelPatch,
  AntigravityWarmupChannelResult,
  AntigravityWarmupChannelsConfig,
  AntigravityWarmupSettings,
  AntigravityWarmupSettingsPatch,
  AntigravityWarmupStatus,
};
import type {
  AnnotationSelection,
  AppSettings,
  BrowserActionPreview,
  ChatSelection,
  CodeSelection,
  CronRailState,
  DeviceMonitorSettings,
  ComputerActionPreview,
  EngineId,
  ErrorRetryRateLimitPolicy,
  EngineSwitchFit,
  EngineSwitchHandover,
  EngineSwitchPlan,
  PartialEngineMap,
  GoalInfo,
  NotificationKind,
  OmpAccountQuota,
  OmpModelFamily,
  OmpQuota,
  OmpQuotaWindow,
  PermissionMode,
  PermissionOptionView as PermissionOptionViewFull,
  PlanEntry,
  ProviderQuotaInfo,
  QuotaTierInfo,
  RaceArtifactSelection,
  RemoteProviderOptionValue,
  RemoteProviderSetting,
  RemoteSettings,
  ReviewFindings,
  SessionCapabilities,
  ShadowRefusal,
  SessionMeta,
  SessionStatus,
  SkillTargetId,
  SubagentApplyStatus,
  SubagentRole,
  TerminalSelection,
  ToolCallStatus,
  TowerInboxMessage,
  TowerInboxView,
  WebDebugCard,
  WorkflowAgentTranscript,
  WorkflowAgentView,
  WorkflowPhaseView,
  WorkflowRunView,
} from './types';
export type {
  AnnotationSelection,
  ChatSelection,
  CodeSelection,
  TerminalSelection,
  WebDebugCard,
};
import type { AntigravityAccountSlotId } from './antigravity';
import type {
  RaceAdoptStrategy,
  RaceMaxRepairRounds,
  RaceOutcome,
  RacePreJudgeMode,
  RaceRole,
  RaceStage,
  RaceStats,
} from './race';
import type { ErrorDetail } from './errorDetail';
import type { RemoteSubagentActivity } from './subagentLiveness';
import type { BackgroundTaskKind, BackgroundTaskStatus } from './backgroundTask';
import type { PublicSTTSettings, STTProviderType } from './stt';
import type {
  CronRailActResult as SharedCronRailActResult,
  RendererLogPayload,
  SkillProposalConflictCode,
  SkillProposalSaveRequest,
  SkillProposalState,
  SkillProposalStatusRequest,
  SkillProposalUnsupportedReason,
  WorktreeMergeApplyResult,
  WorktreeMergeFinalizeResult,
  WorktreeMergePrecheck,
} from './ipc';
import type { BootVerdict } from './bootTrace';
import type { XAgentSettings, XAgentTaskPublicView } from './xagent';
import type { WorktreeIsolateIneligibleReason, WorktreeIsolatePrecheck } from './worktreeIsolate';
export * from './stt';
export type { XAgentSettings, XAgentTaskPublicView };
export type { WorktreeIsolateIneligibleReason, WorktreeIsolatePrecheck };

export interface RemoteEngineModelOption {
  value: string;
  /** 预拼长名（`provider / 展示名`）—— **语义保持不变**（旧 PWA bundle 读新桌面时
   *  逐字节不变）。手机端用 `@shared/modelCatalog.modelOptionsFromWire` 在消费侧
   *  剥成短名；`provider`/`providerLabel` 是给分组与组头用的加法字段。 */
  label: string;
  efforts: string[];
  /** 模型级默认思考档位（若目录/引擎有声明）。 */
  defaultEffort?: string;
  /** 引擎权威 provider id（分组键）。缺省 = 该引擎无 provider 概念（codex/claude）。 */
  provider?: string;
  /** provider 友好名（组头文案）。缺省回落 provider。 */
  providerLabel?: string;
}

/** 模型展示管理行（`visibility.rows`）：与桌面设置页的 `VisibilityRow` 同形同源。
 *
 *  `label` 是**裸展示名**（`displayName ?? modelID`），不是 `models[].label` 那种
 *  「provider / 模型」预拼串 —— provider 分组靠 `providerID`/`providerName`，
 *  **严禁切分 label**（展示名本身可能含 " / "，切了就把模型名劈成两半）。 */
export type RemoteVisibilityRow = WireVisibilityRow;

/** 单个引擎的设置页模型/思考深度目录条目（桌面与移动端字段单源）。 */
export type RemoteEngineSettingsCatalogEntry = {
  models: RemoteEngineModelOption[];
  /** 目录降级（如 KAP/DSH 拉取失败）：models 可能只含配置兜底，消费端须提示失败与重试。 */
  modelsDegraded?: true;
  /** 引擎当前默认模型 ID（未在 settings.engineDefaults 配置时的目录/配置回退值）。 */
  defaultModelId?: string;
  /** 引擎当前默认思考档位（对应 defaultModelId 的默认档位）。 */
  defaultEffort?: string;
  /** 未选具体模型时的引擎级兜底思考档位（codex/omp/claude 有；
   *  空数组 = 必须先选模型，kimi/opencode/dsh 同桌面口径）。 */
  defaultEfforts?: string[];
  /** 别名槽位 → 展示名（claude：ANTHROPIC_DEFAULT_<SLOT>_MODEL_NAME 或实际模型 id）。
   *  用途：内置代理文案「固定 opus 槽位 → {actual}」两端同口径显示真实模型名，
   *  与桌面 claudeModelLabels 同源同值（同一个 readClaudeAliasModelMap）。 */
  modelLabels?: Record<string, string>;
  /** agent preset 清单（仅 dsh 有；与模型目录各自降级）。
   *  手机端设置页的「默认模式」与新建页的模式选择据此渲染。
   *  `isDefault` = 引擎侧 roster 默认（本程序未配时实际生效的那个）。
   *  `label`/`description` 只有**用户自建** preset 才有（dsh 内置四档在 roster
   *  里不带这两项）—— 展示名走 `@shared/dshPresets` 按 id 解析，两端同源。 */
  presets?: Array<{ id: string; label?: string; description?: string; isDefault?: true }>;
  /** preset 拉取失败原因（非空 = 清单可能不全，UI 可提示）。 */
  presetsDegraded?: string;
  /** 模型展示管理行（**未过滤**黑名单的全量目录，仅支持模型展示管理的引擎有）。
   *
   *  为什么必须另开一份而**不能**直接读 `models`：`models` 是给选择器用的，
   *  已经滤掉黑名单 —— 手机端若拿它渲染「隐藏模型管理」，刚隐藏的模型当场从
   *  列表里消失，用户再也点不回来（无法取消隐藏）。故管理面走这份全量行，
   *  选择面继续走 `models`（六处既有消费点零改动）。
   *
   *  缺省（不下发该键）= 该引擎无展示管理面，或桌面版本较旧 —— 手机端据此
   *  隐藏入口而不是显示一个空列表。 */
  visibility?: { rows: RemoteVisibilityRow[] };
};

/** 引擎设置页模型/思考深度目录（settings 引擎分类用）。 */
export type RemoteEngineSettingsCatalog = PartialEngineMap<RemoteEngineSettingsCatalogEntry>;

export { type PairedDevicePublic, type RemoteDeviceRecord } from './types';
export type { OmpAccountQuota, OmpModelFamily, OmpQuota, OmpQuotaWindow, ProviderQuotaInfo, QuotaTierInfo };

export const REMOTE_PROTOCOL_VERSION = 1;
/** Tailscale Serve 通道固定使用的本机回环与外部 HTTPS 端口（避开 443 与 LAN 9190）。 */
export const TAILSCALE_RELAY_PORT = 9191;
/** 内置局域网自签 wss 中继固定端口（避开手动部署常用的 9090）。 */
export const LAN_RELAY_PORT = 9190;
/** 手动自建 VPS relay 默认本机监听端口。 */
export const VPS_RELAY_DEFAULT_PORT = 9090;
/** Relay ⇄ Host 协议单帧解压后硬上限（MiB，与 relay.js / relayLeg.ts 同口径）。 */
export const RELAY_MAX_PAYLOAD_MIB = 32;

/** 远程传输通道归属类型：内置类型 + 开放 string 扩展（新增通道无需改枚举即可透传）。 */
export type RelayTransportKind = 'primary' | 'tailscale' | 'lan' | 'extra' | (string & {});

const PROVIDER_ID_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const PROTO_POLLUTE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** 校验远程通道 id 格式（防原型链污染与非法键）。 */
export function isValidRemoteProviderId(id: string): boolean {
  return PROVIDER_ID_RE.test(id) && !PROTO_POLLUTE_KEYS.has(id);
}

/**
 * 读取指定通道是否启用（单一真源）：
 * 优先读取 `settings.remote.providers[id].enabled`，未显式配置时回落兼容旧版顶层布尔字段。
 */
export function isRemoteProviderEnabled(
  remote: Pick<RemoteSettings, 'providers' | 'lanRelayEnabled' | 'tailscaleRelayEnabled'> | undefined,
  providerId: string,
): boolean {
  if (!remote || !isValidRemoteProviderId(providerId)) return false;
  const entry = remote.providers && Object.prototype.hasOwnProperty.call(remote.providers, providerId)
    ? remote.providers[providerId]
    : undefined;
  if (entry && typeof entry.enabled === 'boolean') return entry.enabled;
  if (providerId === 'lan') return remote.lanRelayEnabled === true;
  if (providerId === 'tailscale') return remote.tailscaleRelayEnabled === true;
  return false;
}

/** 消毒单个通道 options 对象；无有效键值时返回 undefined。 */
export function sanitizeRemoteProviderOptions(raw: unknown): Record<string, RemoteProviderOptionValue> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, RemoteProviderOptionValue> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!isValidRemoteProviderId(k)) continue;
    if (typeof v === 'string') {
      out[k] = cutText(v, 512);
      count += 1;
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = v;
      count += 1;
    } else if (typeof v === 'boolean') {
      out[k] = v;
      count += 1;
    }
    if (count >= 16) break;
  }
  return count > 0 ? out : undefined;
}

/** 消毒 `settings.remote.providers` 映射；全空则返回 undefined。 */
export function sanitizeRemoteProvidersMap(raw: unknown): Record<string, RemoteProviderSetting> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, RemoteProviderSetting> = {};
  let count = 0;
  for (const [id, entryRaw] of Object.entries(raw as Record<string, unknown>)) {
    if (!isValidRemoteProviderId(id)) continue;
    if (!entryRaw || typeof entryRaw !== 'object' || Array.isArray(entryRaw)) continue;
    const rec = entryRaw as Record<string, unknown>;
    const hasBoolEnabled = typeof rec.enabled === 'boolean';
    const options = sanitizeRemoteProviderOptions(rec.options);
    if (!hasBoolEnabled && !options) continue;
    out[id] = {
      ...(hasBoolEnabled ? { enabled: rec.enabled as boolean } : {}),
      ...(options ? { options } : {}),
    };
    count += 1;
    if (count >= 16) break;
  }
  return count > 0 ? out : undefined;
}

/** `remote:configure` 提交的单个通道配置补丁形态（与 `RemoteConfigureRequest.providers` 对齐）。 */
export interface RemoteProviderPatchInput {
  enabled?: boolean;
  options?: Record<string, string | number | boolean | null>;
}

/**
 * 合并可扩展通道配置补丁与兼容布尔开关（`lanRelayEnabled` / `tailscaleRelayEnabled`）：
 * 保持新旧两套写入字段与 `isRemoteProviderEnabled` 单一真源始终一致；
 * 同一请求冲突时显式 `providers[id].enabled` 优先，legacy 字段只补丁未覆盖的通道。
 */
export function applyRemoteProviderConfigPatch(
  current: Pick<RemoteSettings, 'providers' | 'lanRelayEnabled' | 'tailscaleRelayEnabled'>,
  patch: {
    providers?: Record<string, RemoteProviderPatchInput | null>;
    lanRelayEnabled?: boolean;
    tailscaleRelayEnabled?: boolean;
  },
): Pick<RemoteSettings, 'providers' | 'lanRelayEnabled' | 'tailscaleRelayEnabled'> {
  const nextProviders: Record<string, RemoteProviderSetting> = current.providers
    ? Object.fromEntries(
        Object.entries(current.providers).map(([k, v]) => [
          k,
          { ...v, ...(v.options ? { options: { ...v.options } } : {}) },
        ]),
      )
    : {};
  let lanRelayEnabled = current.lanRelayEnabled === true ? true : undefined;
  let tailscaleRelayEnabled = current.tailscaleRelayEnabled === true ? true : undefined;
  const explicitEnabledProviders = new Set<string>();

  if (patch.providers !== undefined) {
    if (!patch.providers || typeof patch.providers !== 'object' || Array.isArray(patch.providers)) {
      throw new Error('invalid providers');
    }
    for (const [id, entryPatch] of Object.entries(patch.providers)) {
      if (!isValidRemoteProviderId(id)) throw new Error('invalid provider id');
      if (entryPatch === null) {
        explicitEnabledProviders.add(id);
        delete nextProviders[id];
        if (id === 'lan') lanRelayEnabled = undefined;
        if (id === 'tailscale') tailscaleRelayEnabled = undefined;
        continue;
      }
      if (!entryPatch || typeof entryPatch !== 'object' || Array.isArray(entryPatch)) {
        throw new Error('invalid provider config');
      }
      if (entryPatch.enabled !== undefined && typeof entryPatch.enabled !== 'boolean') {
        throw new Error('invalid provider enabled');
      }
      const prev = Object.prototype.hasOwnProperty.call(nextProviders, id) ? nextProviders[id]! : {};
      const mergedOptionsRaw: Record<string, unknown> = { ...(prev.options ?? {}) };
      if (entryPatch.options !== undefined) {
        if (!entryPatch.options || typeof entryPatch.options !== 'object' || Array.isArray(entryPatch.options)) {
          throw new Error('invalid provider options');
        }
        for (const [ok, ov] of Object.entries(entryPatch.options)) {
          if (!isValidRemoteProviderId(ok)) throw new Error('invalid provider option key');
          if (ov === null) delete mergedOptionsRaw[ok];
          else mergedOptionsRaw[ok] = ov;
        }
      }
      const cleanOptions = sanitizeRemoteProviderOptions(mergedOptionsRaw);
      const nextEnabled = typeof entryPatch.enabled === 'boolean' ? entryPatch.enabled : prev.enabled;
      if (nextEnabled === undefined && !cleanOptions) {
        delete nextProviders[id];
      } else {
        nextProviders[id] = {
          ...(nextEnabled !== undefined ? { enabled: nextEnabled } : {}),
          ...(cleanOptions ? { options: cleanOptions } : {}),
        };
      }
      if (typeof entryPatch.enabled === 'boolean') {
        explicitEnabledProviders.add(id);
        if (id === 'lan') lanRelayEnabled = entryPatch.enabled ? true : undefined;
        if (id === 'tailscale') tailscaleRelayEnabled = entryPatch.enabled ? true : undefined;
      }
    }
  }

  if (patch.lanRelayEnabled !== undefined && !explicitEnabledProviders.has('lan')) {
    lanRelayEnabled = patch.lanRelayEnabled === true ? true : undefined;
    const existing = Object.prototype.hasOwnProperty.call(nextProviders, 'lan') ? nextProviders.lan : undefined;
    if (existing) {
      if (existing.options) nextProviders.lan = { ...existing, enabled: patch.lanRelayEnabled === true };
      else delete nextProviders.lan;
    }
  }
  if (patch.tailscaleRelayEnabled !== undefined && !explicitEnabledProviders.has('tailscale')) {
    tailscaleRelayEnabled = patch.tailscaleRelayEnabled === true ? true : undefined;
    const existing = Object.prototype.hasOwnProperty.call(nextProviders, 'tailscale') ? nextProviders.tailscale : undefined;
    if (existing) {
      if (existing.options) nextProviders.tailscale = { ...existing, enabled: patch.tailscaleRelayEnabled === true };
      else delete nextProviders.tailscale;
    }
  }

  const sanitizedProviders = sanitizeRemoteProvidersMap(nextProviders);
  return {
    ...(sanitizedProviders ? { providers: sanitizedProviders } : {}),
    ...(lanRelayEnabled ? { lanRelayEnabled: true } : {}),
    ...(tailscaleRelayEnabled ? { tailscaleRelayEnabled: true } : {}),
  };
}

/** 设备信任窗口（滑动，按小时计）：距上次成功认证/活跃超过该时长后，
 *  该设备令牌自动过期并从台账移除，手机需重新扫码。 */
export const DEVICE_TRUST_HOURS_MIN = 1;
export const DEVICE_TRUST_HOURS_MAX = 24 * 365; // 最长 1 年，按小时配置
export const DEFAULT_DEVICE_TRUST_HOURS = 168; // 默认 7 天

export function sanitizeDeviceTrustHours(raw: unknown): number {
  const n = typeof raw === 'number' && Number.isFinite(raw) ? Math.round(raw) : NaN;
  if (!Number.isFinite(n)) return DEFAULT_DEVICE_TRUST_HOURS;
  return Math.max(DEVICE_TRUST_HOURS_MIN, Math.min(DEVICE_TRUST_HOURS_MAX, n));
}

/** 手机 Web Push 订阅（浏览器 PushSubscription.toJSON() 形态）。
 *  桌面只存 endpoint + 两个公钥字段；endpoint 是推送服务侧秘密句柄。 */
export interface WebPushSubscription {
  endpoint: string;
  expirationTime?: number | null;
  keys: { p256dh: string; auth: string };
}

/** push.config RPC 响应：publicKey = 桌面 VAPID 公钥（url-safe base64）。 */
export interface WebPushConfig {
  supported: boolean;
  publicKey: string;
}

/** 手机 Web Push 系统通知 payload（service worker push 事件消费）。 */
export interface WebPushPayload {
  title: string;
  body: string;
  /** 点击通知后打开的 hash 路由，如 #session/<id>。 */
  url: string;
  /** 同一 tag 的通知在系统托盘互相替换。 */
  tag: string;
}

/** 推送订阅设备管理视图（桌面设置页 + 手机设置页共用）。 */
export interface RemotePushDeviceView {
  deviceId: string;
  deviceName: string;
  /** 只展示 endpoint 主机，不泄露完整订阅句柄。 */
  endpointHost: string;
  createdAt: number;
  updatedAt: number;
  /** 设备台账最近活跃时间（0 = 当前无设备台账，仅用于状态点）。 */
  lastSeenAt?: number;
}

/** 手机可见会话 = 桌面侧栏普通会话，不含归档/赛马角色/sidechat/隐藏派生子会话。 */
export function isRemoteVisible(m: Pick<SessionMeta, 'archived' | 'sidechat' | 'raceId' | 'derivedKind'>): boolean {
  return !m.archived && !m.sidechat && !m.raceId && m.derivedKind !== 'xagent';
}

/** 事件推送可见性 = 非归档、非赛马、非隐藏派生子会话（**放行 sidechat 分支**）。sidechat 不进
 *  手机会话列表（防幻影条目），但手机 SideChatOverlay 需要它的 stream /
 *  invalidate / turnEnded / runtime 事件 —— 仅供事件门槛使用，列表投影
 *  仍用 isRemoteVisible。 */
export function isRemoteEventVisible(m: Pick<SessionMeta, 'archived' | 'raceId' | 'derivedKind'>): boolean {
  return !m.archived && !m.raceId && m.derivedKind !== 'xagent';
}

/** 模型展示黑名单是否真的变了。集合顺序不参与比较，避免无意义地重推全部会话 runtime。 */
export function hiddenModelsChanged(
  before: HiddenModelsCarrier,
  after: HiddenModelsCarrier,
): boolean {
  for (const spec of MODEL_VISIBILITY_SPEC_LIST) {
    if (!sameStringSet(before[spec.field], after[spec.field])) return true;
  }
  return false;
}

/** 所有已声明引擎的黑名单读字段；读投影与写合并共用同一映射。 */
export type HiddenModelsCarrier = Partial<Record<HiddenModelField, string[]>>;

/** 模型展示黑名单的**增量写形态**：`add` / `remove` 两组 slug。
 *
 *  为什么需要增量而不是整表（这是跨端同步正确性的关键，勿改回整表）：
 *  用户的动作是「点某一行的眼睛」，他**从未检视**数组里另外那几百项。整表写入等于
 *  替他没看过的每一项都做了断言 —— 一旦另一台设备（或桌面）在此期间改了别的 slug，
 *  这次整表就把对方的改动静默抹掉，且**两端会一致地显示错误结果**（主进程是权威、
 *  两端都忠实投影它），任何「比对两端快照是否相等」的验收都抓不到。
 *
 *  整表写入还必然夹带**派生元素**：桌面 `ModelVisibility.persist()` 会拿本地目录对
 *  整个全局数组做「清理不在目录里的残留」，而本地目录**可以是残缺的**
 *  （`loadOpencodeCatalog` 把失败也缓存成 `{models: []}`）—— 目录一缺，别人的隐藏项
 *  就被顺手 GC 掉。增量写不碰没被点过的 slug，这个放大通道从根上不存在。
 *
 *  `remove` 必须能表达，且清空结果要如实为 `[]` 而非 `undefined`：黑名单是**两态**
 *  （「一个都不隐藏」≠「未配置」），与 `builtinAgentSwitches` 那个「空 = 不注入」的
 *  三态字段语义不同，**不可照抄它的 `length ? out : undefined` 收敛**。 */
export interface HiddenModelsDelta {
  add?: string[];
  remove?: string[];
}

/** `(当前值 \ remove) ∪ add`：主进程侧对**权威当前值**做合并，写者未触碰的 slug 原样保留。
 *
 *  顺序稳定（先保留原序、再追加新增），便于比对与测试。
 *
 *  同一 slug 同时出现在 `add` 与 `remove` 时 **remove 胜出**（矛盾的载荷只可能来自有 bug
 *  的客户端）：两个方向里「显示」是**可恢复**的那个 —— 模型可见而本不该可见，用户随时能
 *  再点一次隐藏；模型被错误隐藏则从列表里消失，用户可能根本不会注意到。失败模式取更安全的
 *  一侧。 */
export function mergeHiddenModelsDelta(
  current: readonly string[] | undefined,
  delta: HiddenModelsDelta,
  max = 2000,
): string[] {
  const remove = new Set((delta.remove ?? []).filter((s): s is string => typeof s === 'string' && s.length > 0));
  const currentList: string[] = [];
  const currentSeen = new Set<string>();
  for (const s of current ?? []) {
    if (typeof s !== 'string' || s.length === 0 || currentSeen.has(s) || remove.has(s)) continue;
    currentSeen.add(s);
    currentList.push(s);
  }
  const addList: string[] = [];
  const addSeen = new Set<string>();
  for (const s of delta.add ?? []) {
    if (typeof s !== 'string' || s.length === 0 || remove.has(s) || currentSeen.has(s) || addSeen.has(s)) continue;
    addSeen.add(s);
    addList.push(s);
  }
  // 到达上限时优先保留本次新增：旧实现从尾部 slice 会把刚加的 slug 静默丢弃。
  const cappedAdd = addList.length > max ? addList.slice(0, max) : addList;
  const currentRoom = Math.max(0, max - cappedAdd.length);
  return [...currentList.slice(0, currentRoom), ...cappedAdd];
}

function assertHiddenModelsDeltaShape(value: unknown): asserts value is HiddenModelsDelta {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Invalid hidden models delta');
  }
  const record = value as Record<string, unknown>;
  for (const side of ['add', 'remove'] as const) {
    const entries = record[side];
    if (entries === undefined) continue;
    if (!Array.isArray(entries) || entries.some((entry) => typeof entry !== 'string')) {
      throw new TypeError(`Invalid hidden models delta.${side}`);
    }
  }
}

/** 单个 slug 的开关 → 增量（双端 UI 共用，避免各自手写一份 delta 拼装）。 */
export function hiddenModelsDeltaForToggle(slug: string, hidden: boolean): HiddenModelsDelta {
  return hidden ? { remove: [slug] } : { add: [slug] };
}

/** 模型展示黑名单的**增量命令字段**（写形态，绝不落盘）。读投影是当前全量，
 *  写入只描述本次改动，避免覆盖另一端并发修改。 */
export type HiddenModelsDeltaPatch = Partial<Record<HiddenModelsDeltaField, HiddenModelsDelta>> & {
  /** 退役引擎 id 的 delta 键（`omp-rpc` 时代；旧手机端仍会发）：只承认并**剥离**，
   *  绝不落盘。值语义与 `ompHiddenModelsDelta` 相同，两者同到时当前键优先。 */
  ompRpcHiddenModelsDelta?: HiddenModelsDelta;
};

/** 按 manifest 声明构造单引擎增量写，双端不再维护字段 → patch 的复制表。 */
export function hiddenModelsDeltaWrite(field: HiddenModelsDeltaField, delta: HiddenModelsDelta): HiddenModelsDeltaPatch {
  return { [field]: delta };
}

/** 桌面 `IPC.settingsSet` / `saveSettings` 的写入形态：设置字段 + 增量命令字段。
 *
 *  **命令字段必须先落成最终数组、再从 patch 里剥离**才可交给 `SettingsStore.set` ——
 *  后者是 `{...this.get(), ...clean}` 展开，残留的 delta 键会当成设置项写进 settings.json。
 *  收口在 `resolveHiddenModelsDeltaPatch`（唯一实现，两条写入路径共用）。 */
export type SettingsWritePatch = Omit<Partial<AppSettings>, 'composerLayout' | HiddenModelField> &
  HiddenModelsDeltaPatch & { composerLayout?: ComposerLayoutPatch };

export type ResolvedSettingsWritePatch = Omit<SettingsWritePatch, keyof HiddenModelsDeltaPatch> & HiddenModelsCarrier;

/** 把 `*Delta` 命令字段落成最终数组，并**从 patch 中剥离**（命令字段绝不落盘）。
 *
 *  两条写入路径共用这一份实现：桌面 `IPC.settingsSet`（渲染层直写）与手机
 *  `settings.update`（RPC，先经 sanitize 校验形状再调本函数）。少接一条就会出现
 *  「一端改了、另一端静默不生效」，或 delta 键漏进 settings.json 污染持久化。
 *
 *  合并基准是 `before`（主进程权威当前值），**不是**任何端传来的快照：端侧快照可能
 *  陈旧（离线漏推 / 写窗口），拿它合并就把另一端刚改的又盖回去。
 *
 *  未携带 delta 键时该字段不出现在返回值里 —— 保持 `SettingsStore.set` 的
 *  「未提供 = 保留旧值」既有语义。 */
export function resolveHiddenModelsDeltaPatch<P extends object>(
  before: HiddenModelsCarrier,
  rawPatch: P & HiddenModelsDeltaPatch,
): Omit<P, keyof HiddenModelsDeltaPatch> & HiddenModelsCarrier {
  const rest = { ...rawPatch };
  delete (rest as { ompRpcHiddenModels?: unknown }).ompRpcHiddenModels;
  const out = rest as unknown as Omit<P, keyof HiddenModelsDeltaPatch> & HiddenModelsCarrier;
  const commands = rest as HiddenModelsDeltaPatch;
  for (const spec of MODEL_VISIBILITY_SPEC_LIST) {
    const ownDelta = rawPatch[spec.deltaField];
    const legacyDelta = spec.legacyDeltaField ? rawPatch[spec.legacyDeltaField] : undefined;
    const delta = ownDelta !== undefined ? ownDelta : legacyDelta;
    delete commands[spec.deltaField];
    if (spec.legacyDeltaField) delete commands[spec.legacyDeltaField];
    delete (rest as HiddenModelsCarrier)[spec.field];
    if (delta !== undefined) {
      assertHiddenModelsDeltaShape(delta);
      out[spec.field] = mergeHiddenModelsDelta(before[spec.field], delta);
    }
  }
  return out;
}

function sameStringSet(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const x = [...(a ?? [])].sort();
  const y = [...(b ?? [])].sort();
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

// ─── 远程画面观测（screencast：手机观测/接管浏览器与桌面）───

/** 观测源类别：browser = 受管/日常/内置浏览器页；computer = Windows 主屏桌面。 */
export type RemoteScreencastKind = 'browser' | 'computer';
/** 订阅目标：auto = 跟随最近活动源（并列时 browser 优先，无活动源挂起等待）。 */
export type RemoteScreencastDesired = 'auto' | RemoteScreencastKind;

/** 帧元数据（坐标反算与标题展示用；全部可缺省——poll 兜底模式可能缺几何字段）。 */
export interface RemoteScreencastFrameMeta {
  /** 网页标题 / 前台窗口提示。 */
  title?: string;
  /** 脱敏 URL（origin+path，剥 query/hash；对齐 get_console 既有口径）。 */
  url?: string;
  /** browser：CSS 视口尺寸（cssX = shotX * deviceWidth / width 反算注入坐标）。 */
  deviceWidth?: number;
  deviceHeight?: number;
  /** computer：屏幕尺寸（screenX = shotX * screenWidth / width 反算注入坐标）。 */
  screenWidth?: number;
  screenHeight?: number;
}

/** screencast.frame 推送载荷：data 为 base64 JPEG（无前缀）；width/height = 帧像素
 *  尺寸。timestamp 供手机端丢弃滞后帧（>1.5s 直接弃，跳帧追实时自愈弱网积压）。
 *  二进制通道（screencastBinary 线格式）下手机端解码后把 data 填为本地 blob: URL
 *  并以 blob=true 标记（随用随 revoke，不可持久化）。 */
export interface RemoteScreencastFrame {
  sessionId: string;
  frameId: number;
  timestamp: number;
  kind: RemoteScreencastKind;
  data: string;
  blob?: boolean;
  /** 客户端内存专用的二进制 JPEG 原始字节（不上线；按需解码，避免未消费帧提前创建 blob: URL 泄漏）。 */
  jpeg?: Uint8Array<ArrayBuffer>;
  width: number;
  height: number;
  metadata?: RemoteScreencastFrameMeta;
}

export type RemoteScreencastPauseReason =
  /** 窗口最小化/面板收起，产帧挂起（等待恢复，手机端展示暂停态）。 */
  | 'occluded'
  /** 桌面锁屏：computer 源停止推帧（隐私底线）。 */
  | 'locked'
  /** 请求的源当前不可用（开关未开/无活动页），auto 订阅挂起等待中。 */
  | 'unavailable'
  | 'error';

/** screencast.state 推送：源切换/暂停/恢复/观测者计数变化。 */
export interface RemoteScreencastState {
  sessionId: string;
  /** 当前实际推帧源；null = 无活动源（挂起等待）。缺省 = 未变化。 */
  activeKind?: RemoteScreencastKind | null;
  paused?: boolean;
  reason?: RemoteScreencastPauseReason;
  /** degraded=true 表示处于 poll 兜底档（cast 停流后的低帧率续命模式）。 */
  degraded?: boolean;
  /** 当前订阅设备数。 */
  observers?: number;
  message?: string;
}

/** session.toolActivity 推送：browser/computer 工具 acting 的会话级投影
 * （LivePill 数据源；summary 复用源头已脱敏动作摘要，绝不新造文案）。 */
export interface RemoteToolActivity {
  sessionId: string;
  kind: RemoteScreencastKind;
  acting: boolean;
  /** 该会话名下仍在执行的工具数（>0 即 acting）。 */
  running: number;
  /** 最近动作摘要（源头已脱敏）。 */
  summary?: string;
  at: number;
}

/** screencast.activity 返回：单会话工具活动全量快照（1-RTT 恢复 / 轮询防黏连）。 */
export interface RemoteToolActivitySnapshot {
  sessionId: string;
  activities: RemoteToolActivity[];
}

/** screencast.subscribe 返回：activeKind=null 表示当前无活动源、订阅已挂起等待。 */
export interface RemoteScreencastSubscribeResult {
  ok: true;
  activeKind: RemoteScreencastKind | null;
  /** 桌面确认启用端到端解码确认流控（老桌面缺省 → 新手机自动回落旧统计上报）。 */
  ack?: boolean;
  /** 桌面可选能力协商（老桌面缺省 → 新手机保持向后兼容口径）。 */
  caps?: {
    /** 支持标准 DOM WheelEvent 滚轮方向与横向 deltaX（browser/computer 方向统一）。 */
    wheelDom?: boolean;
  };
}

/** screencast.snapshot 返回：手动高质量单帧（无可用帧时 frame=null）。 */
export interface RemoteScreencastSnapshotResult {
  frame: { kind: RemoteScreencastKind; data: string; width: number; height: number; timestamp?: number } | null;
}

/** screencast.unlockInput 返回：固定有效期窗口（不滑动）的到期时刻。 */
export interface RemoteScreencastUnlockResult {
  ok: true;
  expiresAt: number;
}

/** 远程接管口令有效期档位（分钟）：固定窗口、不滑动；默认 30，上限 8 小时。 */
export const SCREENCAST_PIN_TTL_MIN = 5;
export const SCREENCAST_PIN_TTL_MAX = 480;
export const SCREENCAST_PIN_TTL_DEFAULT = 30;

export function sanitizeScreencastPinTtlMin(raw: unknown): number {
  const n = typeof raw === 'number' && Number.isFinite(raw) ? Math.round(raw) : NaN;
  if (!Number.isFinite(n)) return SCREENCAST_PIN_TTL_DEFAULT;
  return Math.max(SCREENCAST_PIN_TTL_MIN, Math.min(SCREENCAST_PIN_TTL_MAX, n));
}

// ─── relay 信封 ───

/** relay 信封 — relay 只消费 conn/relay，不解读 rpc 业务字段 */
export interface RelayEnvelope {
  v: 1;
  /** 仅 relay 控制帧为 true；业务帧不得设置 */
  relay?: boolean;
  /** client→host 由 relay 注入；host→client 有值=单播该 client，无值=广播全部 */
  conn?: string;
  rpc: RpcRequest | RpcResponse | RpcEvent;
}

export interface RpcRequest {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params?: unknown;
}
export interface RpcResponse {
  jsonrpc: '2.0';
  id: number;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
  sync?: RemoteSyncEnvelopeMeta;
}
export interface RpcEvent {
  jsonrpc: '2.0';
  method: string;
  params: unknown;
  sync?: RemoteSyncEnvelopeMeta;
}

// ─── 数据投影 ───

export { mergeSessionListTitles, mergeSessionTitle } from './sessionTitle';

export interface SessionSummary {
  id: string;
  engine: EngineId;
  title: string;
  titleUpdatedAt?: number;
  cwd: string;
  /** 命名多目录工作区实体 id（普通项目/聊天会话缺省）——手机端首页按工作区聚合分组，
   *  不随 active 目录切换而分裂；实体已删（孤儿）时消费侧按 cwd 回落项目分组。 */
  workspaceId?: string;
  /** 会话级多根工作区（普通项目会话缺省）；列表卡显示「cwd 基名 +N」。 */
  workspaceRoots?: string[];
  status: SessionStatus;
  chatMode: SessionMeta['chatMode'];
  modelId: string;
  effort?: string;
  permissionMode: PermissionMode;
  planMode: boolean;
  /** dsh 会话的 agent preset（仅 dsh 有值）；渲染层据此显示当前模式。 */
  agentPreset?: string;
  /** Antigravity 多账号会话绑定的账号槽位（非 antigravity 会话缺省）。 */
  antigravityAccountSlot?: AntigravityAccountSlotId;
  /** 会话级绑定的 Codex Provider ID（缺省跟随 ~/.codex/config.toml 默认）。 */
  codexProviderId?: string;
  unread?: boolean;
  pinned: boolean;
  /** 锁定对话：锁定时禁止归档，手机端归档入口需据此禁用/提示。 */
  locked?: boolean;
  updatedAt: number;
  /** 创建时刻（可选：旧桌面版本不下发，手机端消费处一律 `?? updatedAt` 回退）。 */
  createdAt?: number;
  archivedAt?: number;
  completedAt?: number;
  interrupted?: { at: number };
  /** 父会话 ID（fork 或切引擎产生）。 */
  parentId?: string;
  /** 切换引擎接管标记（forkToEngine 产物）。 */
  chained?: boolean;
  /** 「定时任务去向」rail 状态（fork/切引擎产物的子会话；表态后 decision 落定）。 */
  cronRail?: CronRailState;
  /** 隔离 worktree 任务分支名（非 worktree 会话缺省）——手机端徽标展示用。 */
  worktreeBranch?: string;
  /** worktree 会话的用户侧源目录（cwd 反映射；普通会话缺省）——手机端项目名/分组键用，
   *  内部检出路径（userData\worktrees\…）不对用户展示。 */
  worktreeSource?: string;
  /** 隔离检出 → 源仓库的逐条目映射（非 worktree 会话缺省）——工作区管理把检出路径
   *  换回用户可读的源项目名/路径展示（多仓会话各条目源仓库可能不同，单个
   *  worktreeSource 表达不了）。 */
  worktreeEntries?: { path: string; sourceRepo: string }[];
  lastMessagePreview?: string; // MVP 留空（Phase 2 尾消息缓存）
  readOnlyPolicy?: SessionReadOnlyPolicyView;
}

/** 白名单投影；新增 SessionMeta 内部字段默认不外泄（Pick 的 key 不写 ?，可选性由原类型保留） */
export type SafeSessionMeta = Pick<
  SessionMeta,
  | 'id'
  | 'engine'
  | 'title'
  | 'titleUpdatedAt'
  | 'cwd'
  | 'chatMode'
  | 'modelId'
  | 'effort'
  | 'permissionMode'
  | 'planMode'
  | 'agentPreset'
  | 'antigravityAccountSlot'
  | 'codexProviderId'
  | 'status'
  | 'createdAt'
  | 'updatedAt'
  | 'completedAt'
  | 'pinned'
    | 'locked'
  | 'unread'
  | 'archivedAt'
  | 'interrupted'
  | 'capabilities'
  | 'parentId'
  | 'workspaceId'
  | 'workspaceRoots'
  | 'chained'
  | 'cronRail'
> & {
  /** 隔离检出 → 源仓库映射（非 worktree 会话缺省）：同 SessionSummary.worktreeEntries，
   *  getMeta/workspaceUpdate 返回路径也要带（手机端工作区管理展示源项目名）。 */
  worktreeEntries?: { path: string; sourceRepo: string }[];
  /** 只读策略视图（sidechat 分支锁定只读；普通会话 read-write）。 */
  readOnlyPolicy?: SessionReadOnlyPolicyView;
};

/** sidechat.open 响应：分支 meta 投影 + fork 锚点信息（手机端据此切片种子
 *  历史、展示分叉缝）。forkSeedCount 为 fork 时从父会话继承的历史条数。 */
export type SidechatOpenResult = SafeSessionMeta & {
  forkSeedCount?: number;
  forkAnchorText?: string;
  /** 只读策略视图（含引擎保障等级与实际工具模式 / Pi 回落全关工具）。 */
  readOnlyPolicy?: SessionReadOnlyPolicyView;
};

/** 历史消息中的工具审批预览：剥 previewImage（历史截图体积大且手机回看价值低） */
export type RemoteBrowserActionPreview = Omit<BrowserActionPreview, 'previewImage'>;
export type RemoteComputerActionPreview = Omit<ComputerActionPreview, 'previewImage'>;

/** session.send 的附件载荷（图片或文档，base64；主进程落盘后走既有附件管线）。
 *  图片走 png/jpeg/webp/gif；文档按 `@shared/mobileAttachmentPolicy` 的白名单
 *  （pdf / office / 文本 / 代码）归一后落盘。单帧总 base64 上限由 rpcHandler 校验。 */
export interface RemoteUserAttachment {
  /** 原始文件名（可选；落盘时保留清洗后的名字，展示时剥 uuid 前缀）。 */
  name?: string;
  mime: string;
  dataBase64: string;
}

/** 定时任务附件：桌面已有路径（string）或手机新上传的图片载荷（base64）。 */
export type RemoteCronAttachment = string | RemoteUserAttachment;


/** project.list 条目 — 与桌面 NewSessionView useProjects 同口径（工作目录去重）。 */
export interface RemoteProjectEntry {
  cwd: string;
  name: string;
}

/** 跨平台路径比较键：正斜杠 + 去尾 slash + 小写（Windows 不区分大小写）。
 *  分组/谓词对 cwd 与 worktree repoRoot 混用时必须经此归一 —— cwd 来自
 *  realpath 规范化（反斜杠），repoRoot 来自 git 输出（正斜杠）。 */
export function pathKey(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/** 会话的项目分组键：隔离 worktree 会话归进源仓库主工作区根（不另立项目组），
 *  普通会话 = cwd。所有按目录推导项目组的点位统一走这里。 */
export function sessionProjectKey(meta: Pick<SessionMeta, 'cwd' | 'worktree'>): string {
  return meta.worktree?.entries[0]?.repoRoot ?? meta.cwd;
}

/** 路径显示基名：先剥尾分隔符再取末段（Windows 反斜杠 / POSIX 斜杠通吃）。
 *  侧栏项目组名 / 会话归属名 / 文件树根名等展示位统一走这里，禁止再手写
 *  split(/[\\/]/).pop() ?? p 这类写法 —— 磁盘根（C:\）与任何带尾分隔符的
 *  路径末段都是空串，而「??」兜不住空串（空串不是 nullish），会渲染成
 *  没有标题的空行。末段为空时回退到剥离后的路径本身：C:\ → C:、/ → /。 */
export function pathBaseName(p: string): string {
  let s = p;
  while (s.length > 1 && (s.endsWith('/') || s.endsWith('\\'))) s = s.slice(0, -1);
  const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  return (i >= 0 ? s.slice(i + 1) : s) || s;
}

/** workspace.list 条目 — 多目录工作区。`folders` 是工作区成员的**显示名**（路径末段，
 *  如 `alpha`）：手机端「N 目录」胶囊点开要能看到成员清单，而完整绝对路径属桌面磁盘
 *  结构，永不下发（隐私边界与既有「路径不外发」一致）。 */
export interface RemoteWorkspaceEntry {
  id: string;
  name: string;
  folderCount: number;
  folders?: string[];
}

/** workspace.create 返回 — 只投影名称与目录数；reused=true 表示该目录集合
 *  已存在同名工作区实体，桌面侧直接复用（不产生重复实体）。 */
export interface RemoteWorkspaceCreateResult {
  workspace: RemoteWorkspaceEntry;
  reused: boolean;
}

/** fs.browse 条目 — 目录浏览器条目（只列子目录，不含文件）。 */
export interface RemoteFsEntry {
  name: string;
  path: string;
  /** 修改时间戳（毫秒） */
  mtime?: number;
}

/** fs.browse 返回 — path='' 表示根层（Windows 盘符列表）；parent 缺省 = 无上级。 */
export interface RemoteFsListing {
  path: string;
  parent?: string;
  dirs: RemoteFsEntry[];
  truncated?: boolean;
}

/** fs.tree 条目 — 手机端只读文件树节点（目录 + 文件）。 */
export interface RemoteFsNode {
  name: string;
  path: string;
  dir: boolean;
}

/** fs.resolve 返回 — 相对文件引用解析出的工作区内绝对路径。手机端在打开预览前
 *  调用一次，后续 fs.read / fs.gitBase / fs.exists 全部用解析结果。 */
export interface RemoteFsResolveResult {
  path: string;
}

/** fs.tree 返回 — 单层条目超过 5000 时截断（防巨型目录撑破手机 RPC/渲染）。 */
export interface RemoteFsTreeResult {
  nodes: RemoteFsNode[];
  truncated?: boolean;
}

/** fs.read 返回 — 手机端文件预览/编辑读取（预览读 ≤2MB 整篇、>2MB 只回前 2MB；full=true 全量读，
 *  超 FS_EDIT_MAX_BYTES 拒回 file_too_large）。imageUrl 命中时优先渲染图片。 */
export interface RemoteFileContent {
  path: string;
  text: string;
  /** 超过预览读上限（2MB）被截断，只回了文件前 2MB。 */
  truncated: boolean;
  /** 小写扩展名（不含点），供语法高亮/预览路由。 */
  ext: string;
  /** 文件字节数。 */
  size: number;
  /** 首 8KB 含 NUL 等非文本标记；图片走 imageUrl 时也可能为 true。 */
  binary?: boolean;
  /** 白名单图片（png/jpeg/gif/webp）的小文件 data URL；超大图不内联。 */
  imageUrl?: string;
}

/** fs.gitBase 返回 — 文件相对 HEAD 的基准内容与状态（预览 git gutter 用）。 */
export interface RemoteGitBaseContent {
  base: string | null;
  status: string;
}

/** fs.gitStatus 返回 — 各根合并后的叶文件状态（path → A/M/D/U/R）+ 被忽略
 *  路径清单（文件树置灰）。ignored 目录整条折叠、叶子文件逐条（桌面同源）。 */
export interface RemoteGitStatusResult {
  status: Record<string, string>;
  ignored: string[];
  truncated?: boolean;
}

export interface RemoteSessionChangeEntry {
  path: string;
  name: string;
  adds: number;
  dels: number;
  status: 'modified' | 'added' | 'deleted' | 'accepted';
  sessions: number;
  tracked?: boolean;
  /** 归属证据强度：confirmed = 有回合归因；suspected = 仅工具窗口 mtime（E4
   *  疑似轨）；legacy = 旧台账或只有 touched、无回合记录。 */
  confidence?: 'confirmed' | 'suspected' | 'legacy';
  /** 回合落账后磁盘又被回合外改动（UI 可提示「外部修改」）。 */
  externalModified?: boolean;
  /** 回合统计里的「纯格式」增删近似（缺省 = 语言不安全或无法分解）。 */
  formatting?: { adds: number; dels: number; only: boolean };
  /** 相对真实 Git 仓库 HEAD 的提交态（与 status 正交；非 Git 仓 / 空仓 / 未知时省略）。 */
  gitState?: ChangeGitState;
}

/** 单个变更文件的编辑前/后内容（null = 不存在）。 */
export interface RemoteSessionChangeDiff {
  path: string;
  before: string | null;
  after: string | null;
  /** before/after 单侧超 512KB 时截断（防超大 diff 撑破手机 WebSocket）。 */
  truncated?: boolean;
}

/** 「回退到某提问」预览投影（session.undoPreview）。 */
/** 回退预览里「不会回退」的逐文件原因（与桌面 `UndoSkipReason` 同形）。 */
export type RemoteUndoSkipReason =
  | 'shared-no-attribution'
  | 'external-after-claim'
  | 'git-invisible'
  | 'suspect-only'
  | 'merge-conflict';

export interface RemoteUndoPreview {
  files: RemoteSessionChangeEntry[];
  unattributed: number;
  /** 回合落账后又被外部改写的绝对路径（仅提示，不阻断）。 */
  stale?: string[];
  /** 无法判断是否被外部改写的绝对路径（不是 stale）。 */
  unknown?: string[];
  /** 本次回退会主动跳过的文件 → 原因（仅提示，不阻断）。 */
  skipped?: Record<string, RemoteUndoSkipReason>;
  /** 该提问属于进行中的回合（steer）：回退会一并撤销本回合更早的编辑。 */
  sharedTurn?: boolean;
}

/** session.undo 返回（被移除的提问文本与附件，供输入框回填）。 */
export interface RemoteUndoResult {
  text: string;
  /** 被移除提问携带的单次跨引擎委派目标；回填时剥离旧 dispatchId。 */
  xagentDispatch?: XAgentDispatchSpec;
  /** 被移除提问携带的跨对话引用胶囊（供回填恢复）。 */
  sessionLinks?: SessionLinkDraftItem[];
  /** 桌面磁盘路径 —— 仅桌面端可直接用；手机端用 images 字段回填。 */
  attachments?: string[];
  /** 被移除提问携带的选区引用快照（桌面端回填输入框用；手机端无选区胶囊概念，忽略即可）。 */
  selections?: ChatSelection[];
  /** 附件中白名单图片（≤2MB）转成的 data URL，供手机端输入框回填缩略图。 */
  images?: string[];
  /** 附件中手机上传的非图片文档（remote-upload 路径，单条合计 base64 ≤ 10MiB），
   *  供手机端输入框回填文件草稿；工作区文件引用不在此列。 */
  documents?: RemoteUserAttachment[];
  /** 被移除的提问是作为 Goal 发送的：回填后重发必须恢复目标模式（goal 编辑语义）。 */
  sentAsGoal?: boolean;
}

/** slash.list 返回 — 斜线命令候选投影（手机端只需名称/描述/类别/来源）。 */
export interface RemoteSlashItem {
  name: string;
  description: string;
  kind: 'skill' | 'command' | 'builtin';
  scope: 'global' | 'project';
}


/** session.workspaceUpdate 返回 — meta 走 SafeSessionMeta 投影；
 *  ambiguous/untrusted 语义与桌面 SessionWorkspaceUpdateResult 一致。 */
export interface RemoteSessionWorkspaceUpdateResult {
  meta: SafeSessionMeta;
  /** 同目录集合命中多个工作区实体：调用方让用户选择后带 workspaceId 重试。 */
  ambiguous?: RemoteWorkspaceEntry[];
  /** 新根未过信任门（workspaceAutoTrust 关时）：确认后走 trust.confirm 再重试。 */
  untrusted?: { engine: EngineId; cwd: string };
}

/** 子代理任务卡过程事件（SubagentProgressEvent 的手机宽化投影，kind 用
 *  字符串避免联合类型拷贝牵连 —— 同 RemoteNotificationItem 先例）。 */
export interface RemoteSubagentEvent {
  kind: string;
  title: string;
  detail?: string;
}

/** 子代理过程流条目（SubagentTranscriptEntry 的远端同构投影）。
 *  **投影层不再截断任何内容**（2026-09-23：条数窗口 120 与单条刀口 4096/1024/4096 已全删）——
 *  进程流的唯一条数上限在上游的环形窗口（`subagentStream.SUBAGENT_TRANSCRIPT_MAX`）。 */
export interface RemoteTranscriptEntry {
  seq: number;
  kind: 'text' | 'think' | 'tool_call' | 'tool_result' | 'notice' | 'user';
  text?: string;
  input?: string;
  output?: string;
  toolCallId?: string;
  toolKind?: string;
  /** 引擎原始工具名（与展示目标 `text` 分离；旧数据缺省时按 `text` 兜底）。 */
  toolName?: string;
  /** 工具执行中增量输出标记：true 时即使已有 output 仍为 in_progress。 */
  streaming?: boolean;
  /** notice 条目的严重级别。 */
  noticeLevel?: 'info' | 'warning' | 'error';
  /** tool_call 的受影响文件路径（与 RemoteMessage.locations 同口径）。 */
  locations?: string[];
  /** tool_call 的结构化文件 diff（供 EditCard 行数统计与内联 DiffView）。 */
  diff?: { path: string; oldText?: string; newText?: string };
  /** tool_call 的 unified diff patch 原文（供 EditCard PatchView 与多块编辑）。 */
  patch?: string;
  /** 文件变更性质（仅在引擎显式上报时写入，契约 110）。 */
  changeKind?: 'add' | 'modify' | 'delete';
  /** 编辑新增/删除行数（仅在引擎显式上报时写入）。 */
  additions?: number;
  deletions?: number;
  ok?: boolean;
  ts: number;
}

/** session.taskProgress 推送：子代理 / 工作流卡的轻量进度增量（300ms 节流合并；终态立即冲刷）。 */
export interface RemoteTaskProgressEvent {
  sessionId: string;
  messageId: string;
  status: ToolCallStatus;
  runEpoch?: number;
  /** 原卡多波次续跑代次（Wave >= 2 下发；用于清空旧结果摘要并保留既有转录）。 */
  wave?: number;
  line?: string;
  transcriptReset?: boolean;
  transcript?: RemoteTranscriptEntry[];
  transcriptIds?: string[];
  activity?: RemoteSubagentActivity;
  workflow?: WorkflowRunView;
  /** 随帧同步的最新卡级/终态元信息（消除终态冲刷到 session.invalidate 间的 1.5s 空窗）。 */
  durationMs?: number;
  receipt?: boolean;
  bgTracking?: 'live' | 'detached';
  bgFallbackSettled?: boolean;
  subagent?: {
    model?: string;
    name?: string;
    modelSource?: 'engine' | 'inherited' | 'configured';
    modelsUsed?: string[];
    configured?: string;
    drift?: boolean;
    stats?: { totalTokens?: number; totalDurationMs?: number; totalToolUseCount?: number };
    resultSource?: 'output' | 'preview' | 'merge';
  };
}

/** Claude Code Monitor 工具的监控任务视图（桌面 MonitorTaskView 同构投影）。
 *  手机端只读展示：目标、有界事件尾部、状态、超时。`target` 是命令原文/URL；
 *  `events` 原样下发（主进程已按 50 条有界，数据层不截断）。
 *  **不带 startedAt**：耗时一律用主进程算好的 `elapsedMs`（契约 347，禁止跨机时钟）。 */
export interface RemoteMonitorView {
  kind: 'command' | 'ws';
  target: string;
  timeoutMs: number;
  elapsedMs?: number;
  eventCount?: number;
  lastEvent?: string;
  events?: string[];
  exitCode?: number;
  timedOut?: boolean;
}

/** 技能提案条目（桌面 `SkillProposalItem` 的同构投影）。
 *
 *  `skillMd` 是**完整 SKILL.md 原文**（契约 225：数据层永不截断）：随帧内联或按需下发，
 *  只取决于传输时机。元数据（name/kind/target/description/evidence）恒内联 —— 手机端
 *  列表行不依赖 `skillMd`；只有展开 Preview/Source 才需要正文。 */
export interface RemoteSkillProposalItem {
  /** kebab-case slug（与桌面同名同判据）。 */
  name: string;
  kind: 'new' | 'improvement';
  /** improvement 的覆盖目标（与 name 相同才允许保存）。 */
  target?: string;
  description: string;
  /** 证据（memory 文件路径，仅展示）。 */
  evidence?: string[];
  /** 完整 SKILL.md；`skillMdDeferred` 置位时缺省，展开时经 `session.messageBody` 取回。 */
  skillMd?: string;
  /** skillMd 未随帧下发（truthy-only）：终态且超 `REMOTE_BODY_INLINE_MAX`。
   *  **标记 ≠ 内容被截断** —— 数据层仍是全文，只是把传输时机挪到展开时。 */
  skillMdDeferred?: true;
}

/** 一次工具调用的技能提案视图（按引擎上报顺序，1–3 条）。 */
export interface RemoteSkillProposalsView {
  items: RemoteSkillProposalItem[];
}

/** session.messageBody 返回 —— 单条工具调用的**全文正文**（按需拉取，替代随帧下发）。
 *  投影只带「未下发」标记时，手机端展开卡片前用本方法取回。
 *  **恒回全文、永不截断**（数据层 2026-09-23 去截断原则）；handler 内不做 defer 判断，幂等。
 *  形状与投影同源：整形复用 settingsProjection 的 toRemoteEvent / transcript 映射，单源不漂移。 */
export interface RemoteMessageBody {
  detail?: string;
  command?: string;
  patch?: string;
  diff?: { path: string; oldText?: string; newText?: string };
  progress?: { events?: RemoteSubagentEvent[]; tail?: string[]; transcript?: RemoteTranscriptEntry[] };
  /** 技能提案全文（含被投影层 defer 的 `skillMd`）。 */
  skillProposals?: RemoteSkillProposalsView;
  /** 拆卡 runEpoch / 原卡 wave / 结果来源：延迟正文取回时用于判断 body 是否属于旧 run 或旧波次。 */
  subagent?: { runEpoch?: number; wave?: number; resultSource?: 'output' | 'preview' | 'merge' };
}

/** 子代理任务卡视图（桌面 TaskCard 同构投影）：仅 task 类工具调用携带
 *  （toolName='task' / toolKind='task' / 带 progress），普通工具不投影。
 *  结果摘要复用既有 detail 字段（桌面 TaskCard 的 summary 同源 c.text）。 */
export interface RemoteTaskCardView {
  /** 原始派发任务，与回执/结果分开保留。 */
  taskPrompt?: string;
  taskPromptTruncated?: boolean;
  /** 引擎未下发任务书（中性占位；与 taskPrompt 互斥）。 */
  taskPromptMissing?: boolean;
  /** omp headless 子代理强制免审批标（原样透传）。 */
  autoApproved?: boolean;
  /** 派发回执标记（原样透传）：detail 为派发 ack 而非执行结果，标签正名。 */
  receipt?: boolean;
  /** 后台子代理标记（与 ToolCallContent.background 同源）：
   *  跨回合在引擎侧后台运行，真终态由引擎后续事件驱动。 */
  background?: boolean;
  /** 跟踪能力（源 ToolCallContent.bgTracking）：detached = 引擎无逐任务终态事件，
   *  手机端据此渲染中性「已派发 · 不再跟踪」微标（与桌面同判据，见 @shared/taskExecBadge）。 */
  bgTracking?: 'live' | 'detached';
  /** 兜底收尾标记（源 ToolCallContent.bgFallbackSettled）：回合结束兜底收敛，
   *  手机端据此渲染「可能仍在引擎侧继续」的中性说明（后续引擎帧到达即由折叠层擦除）。 */
  bgFallbackSettled?: boolean;
  /** 后台任务等待卡标记（原样透传，源 UnifiedMessage.content.bgWait）：卡头图标
   *  用沙漏而非子代理星环 —— 这张卡是引擎「等后台任务」工具调用，不是子代理。 */
  wait?: boolean;
  /** 进度流：最新进度行 + 尾部输出（尾截）+ 过程事件（只留尾部）+ 过程流。 */
  /** `activity` = 子代理存活信号（`@shared/subagentLiveness`；`at` 已折算成 `idleMs`，手机端不见桌面时钟）。 */
  progress?: {
    line?: string;
    tail?: string[];
    events?: RemoteSubagentEvent[];
    transcript?: RemoteTranscriptEntry[];
    activity?: RemoteSubagentActivity;
  };
  /** 大正文「未随帧下发」标记（truthy-only，只发 true；缺省即已内联）：
   *  终态且估算长超 `REMOTE_BODY_INLINE_MAX` 的字段不随投影下发，手机端展开时经
   *  `session.messageBody` 取回全文。**标记 ≠ 内容被截断**：数据层仍是全文（2026-09-23
   *  去截断原则不变），只是把传输时机从「进会话」挪到「展开」—— 局域网整段加载不再
   *  被大会话的工具正文撑爆。消费端判据一律 `!!值 || !!标记`，永不感知阈值。 */
  eventsDeferred?: true;
  tailDeferred?: true;
  transcriptDeferred?: true;
  /** 当 task 卡的 `detail` 因超阈值被延迟下发时，标注原 `detail` 是否与 `taskPrompt` 等值（保住 `briefOnly` 判定不因 defer 击穿）。 */
  detailMatchesTaskPrompt?: true;
  /** 子代理实际模型与执行统计。 */
  subagent?: {
    model?: string;
    /** 引擎侧同级唯一子代理名（与 ToolCallContent.subagent.name 同源；旧引擎缺省）。 */
    name?: string;
    /** 模型来源（与 ToolCallContent.subagent.modelSource 同源）：engine = 引擎自报权威值；
     *  inherited = 引擎未回报、按继承主模型推断 —— 手机端据此渲染 ≈ 前缀，杜绝与实测同形。 */
    modelSource?: 'engine' | 'inherited' | 'configured';
    modelsUsed?: string[];
    /** 本应用为该角色配置的模型 + 是否发生漂移（与桌面 ToolCallContent.subagent 同源）。 */
    configured?: string;
    drift?: boolean;
    /** 子代理类别（各引擎派发入参的类别名，卡头徽标数据源）。 */
    agentType?: string;
    /** 引擎侧子代理 id（单独取消的寻址键；不是展示字段）。批量派发一张卡多个 id。 */
    ids?: string[];
    /** 该卡全部成员 id（含已终态；完整历史按 [0] 寻址）。 */
    transcriptIds?: string[];
    stats?: { totalTokens?: number; totalDurationMs?: number; totalToolUseCount?: number };
    /** 拆卡重试代次（仅拆卡路径；折叠层据此 reset 旧 run 的转录/正文）。 */
    runEpoch?: number;
    /** 原卡多波次续跑代次（Wave >= 2 下发；清旧波次结论、保留前序转录并失效前端 body 缓存）。 */
    wave?: number;
    /** 结果正文来源（preview 时卡面显示「预览」中性标注）。 */
    resultSource?: 'output' | 'preview' | 'merge';
  };
}

/** 赛马结果汇报投影（桌面 UnifiedMessage.raceResult 的同构精简版）：
 *  手机端据此渲染「赛马完成 · 最终方案」卡片，而非普通用户气泡。 */
export interface RemoteRaceResult {
  raceId: string;
  prompt: string;
  finalPlan: string;
  version: number;
  delivered: boolean;
  /** §4.1b 从未交付状态续修重新打开，尚未二次完结前为 true。 */
  reopened?: boolean;
  /** 审计未通过但用户人工放行交付（显示「人工放行」而非普通已交付）。 */
  overridden?: boolean;
  auditPassed: boolean;
  repairRound: number;
}

/** 选区引用魔法贴的手机端投影（marker 由桌面主进程按共享 selectionChips 预计算，
 *  手机端直接用作切分锚点——语言/格式零漂移；快照正文不出主机，点击查看时经
 *  session.selectionSnapshot 按需拉取）。 */
export interface RemoteSelectionRef {
  id: string;
  kind: 'code' | 'terminal' | 'annotation' | 'race_artifact';
  /** 序列化进正文的完整标记字面量（与桌面 ChipInput 逐字节一致）。 */
  marker: string;
  /** 胶囊主标签（文件名 / 终端名 / 批注文案）。 */
  name: string;
  /** 胶囊副标签（`#L1-10` / ` N 行`）；批注无。 */
  rangeLabel?: string;
  /** 出处：code=文件绝对路径；terminal=cwd；annotation=页面 url。 */
  path: string;
  /** 代码/终端选区正文超 MAX_SELECTION_CHARS 截断时的标记（仅截断为 true 时附带）。 */
  truncated?: boolean;
  /** 批注指令原文（仅 annotation 选区附带）。 */
  instruction?: string;
  /** 批注元素选择器（仅 annotation 且存在 selector 时附带）。 */
  selector?: string;
}

/** session.selectionSnapshot 返回：选区完整快照 + 可选批注元素截图 data URL。 */
export interface RemoteSelectionSnapshotResult {
  selection: ChatSelection;
  screenshotDataUrl?: string;
}

/** session.removeQueued 返回：移除结果；若桌面被删队列项带有选区，一并回带供手机端恢复。 */
export interface RemoteRemoveQueuedResult {
  ok: true;
  selections?: ChatSelection[];
  xagentDispatch?: XAgentDispatchSpec;
  sessionLinks?: SessionLinkDraftItem[];
}

/** 手机可渲染消息投影：剥附件本体/选区正文与工具正文（图片只给 imageCount，
 *  手机上传的文档只给 documentCount / documentNames（去 uuid 前缀的展示名）；
 *  文件引用路径以 fileAttachments 保留供魔法贴切分）；webDebugCard 元信息按需透传；
 *  raceResult 以 RemoteRaceResult 精简投影保留（赛马结果卡在手机端同构呈现）。 */
export type RemoteMessage =
  | { kind: 'user'; id: string; turnId: number; text: string; createdAt: number; steer?: boolean; sentAsGoal?: boolean; xagentDispatch?: XAgentDispatchSpec; sessionLinks?: SessionLinkDraftItem[]; sessionLink?: SessionLinkPromptMeta; imageCount?: number; documentCount?: number; documentNames?: string[]; fileAttachments?: string[]; selections?: RemoteSelectionRef[]; webDebugCard?: WebDebugCard; raceResult?: RemoteRaceResult }
  | { kind: 'text'; id: string; turnId: number; text: string; streaming: boolean; createdAt: number; planDoc?: boolean; planImplemented?: boolean; planExitRequestId?: string; continuedAfterStop?: 'todo_reminder' }
  | { kind: 'thinking'; id: string; turnId: number; text: string; streaming: boolean; createdAt: number; durationMs?: number }
  | {
      kind: 'tool_call';
      id: string;
      turnId: number;
      title: string;
      toolKind: string;
      toolName?: string;
      status: ToolCallStatus;
      durationMs?: number;
      createdAt: number;
      /** 展开明细（手机端 ToolLine/ShellCard 展开瀑布流，桌面同款）：输出正文：≤`REMOTE_BODY_INLINE_MAX` 全文内联，超限终态走 `detailDeferred` 按需取回（不再尾截）。 */
      detail?: string;
      /** 明细未随帧下发（终态且超 `REMOTE_BODY_INLINE_MAX`）：展开时经 `session.messageBody` 取回全文（task 卡同样按需下发，配合 `detailMatchesTaskPrompt` 保住 `briefOnly`）。 */
      detailDeferred?: true;
      /** 命令原文未随帧下发（同上；展开时经 `session.messageBody` 取回全文）。 */
      commandDeferred?: true;
      /** grep/glob 等搜索类命中数（行尾 N results 位）。 */
      matches?: number;
      /** shell 退出码（非 0 显 Exit N）。 */
      exitCode?: number;
      /** 命令卡的原始命令行（与展开区输出同源下发；卡面 title 是清洗后的展示标签）。 */
      command?: string;
      /** read 对象位取首个路径显文件名（同桌面 toolLabel）。 */
      locations?: string[];
      /** 子代理任务卡视图（桌面 TaskCard 同构）：仅 task 类调用投影，普通工具缺省。 */
      task?: RemoteTaskCardView;
      /** 编辑类工具文件变更性质（A/M/D 徽章）。 */
      changeKind?: 'add' | 'modify' | 'delete';
      /** 行数变更统计（+N / -N 徽章）。 */
      additions?: number;
      deletions?: number;
      /** Unified patch 文本片段。 */
      patch?: string;
      /** 结构化 diff 片段。 */
      diff?: { path: string; oldText?: string; newText?: string };
      /** Unified patch 未随帧下发（终态且超 `REMOTE_BODY_INLINE_MAX`；展开时经 `messageBody` 取回全文）。 */
      patchDeferred?: true;
      /** 结构化 diff 正文未随帧下发（保留 `diff.path` 与预计算的 `additions`/`deletions`，展开时经 `messageBody` 取回全文）。 */
      diffDeferred?: true;
      /** 进行中已耗时（引擎自报；手机端同样只在进行中、≥2s 显示）。 */
      elapsedMs?: number;
      /** 子代理模型调用重试微标（中性色：重试 ≠ 失败）。 */
      retry?: { attempt: number; maxRetries: number; delayMs?: number };
      /** 引擎对一批工具调用的一行摘要（折叠工具组头第二行；模型原文）。 */
      groupSummary?: string;
      /** 代码评审结论（claude ReportFindings）：结构化条目供移动端评审卡渲染。 */
      findings?: ReviewFindings;
      /** 后台命令卡：跨回合在引擎侧后台运行，真终态由引擎后续事件驱动 ——
       *  手机端卡头显「in background」而非「已结束」。 */
      background?: boolean;
      /** 兜底收尾标记：原始状态可能仍是 in_progress，但手机端不得再显示实时运行。 */
      bgFallbackSettled?: boolean;
      /** 派发回执：卡上 detail 是后台派发的受理回执而不是执行结果，
       *  手机端卡头显「dispatched receipt」正名（无终态事件的通道「派发即终态」）。 */
      receipt?: boolean;
      /** 动态工作流聚合视图（桌面 WorkflowCard 同构投影，契约 76 范式）：
       *  仅 Claude Code 的 Workflow 工具调用携带（toolKind/toolName='workflow'）。
       *  phases/agents 内嵌为普通对象（已剥除 transcriptDir）。 */
      workflow?: RemoteWorkflowRunView;
      /** Claude Code Monitor 工具的监控任务视图（桌面同构投影）。 */
      monitor?: RemoteMonitorView;
      /** 技能提案（Claude Code `ProposeSkills`）：结构化条目供双端审核卡渲染。
       *  数据在场即分派（不按引擎名硬编码）；`skillMd` 超阈值时按需取回。 */
      skillProposals?: RemoteSkillProposalsView;
    }
  | { kind: 'plan'; id: string; turnId: number; entries: PlanEntry[]; createdAt: number; sessionLevel?: boolean }
  | {
      kind: 'permission';
      id: string;
      turnId: number;
      /** 对应 PendingApproval.requestId：流内记录行点击精确打开审批卡。 */
      requestId: string;
      title: string;
      body?: string;
      toolCallId?: string;
      options: PermissionOptionViewLite[];
      origin?: 'engine' | 'browser' | 'computer';
      browserAction?: RemoteBrowserActionPreview;
      computerAction?: RemoteComputerActionPreview;
      /** 是否后台非阻塞 / 存活维度（缺省：前台 turn 级）。 */
      background?: boolean;
      blocking?: boolean;
      persistence?: 'turn' | 'session';
      answeredOptionId?: string;
      /** 审批作答时刻（手机端用量里的独立审批等待计时与桌面端一致）。 */
      resolvedAt?: number;
      createdAt: number;
    }
  | {
      kind: 'ask_user';
      id: string;
      turnId: number;
      /** 对应 PendingApproval.requestId：流内提问卡点击精确打开应答卡。 */
      requestId: string;
      question: string;
      body?: string;
      /** 引擎声明的计划评审意图（dsh）：纯呈现位（批注 UI / 大抽屉），不参与 planDoc 合成。 */
      planReviewIntent?: boolean;
      options: PermissionOptionViewLite[];
      multiSelect?: boolean;
      canBack?: boolean;
      defaultSelected?: string[];
      background?: boolean;
      /** 是否阻塞前台回合 / 存活维度（缺省：前台 turn 级）。 */
      blocking?: boolean;
      persistence?: 'turn' | 'session';
      answeredOptionId?: string;
      answeredOptionIds?: string[];
      answeredNote?: string;
      /** 提问作答时刻（手机端用量里的独立提问等待计时与桌面端一致）。 */
      resolvedAt?: number;
      createdAt: number;
    }
  | {
      kind: 'error';
      id: string;
      turnId: number;
      message: string;
      createdAt: number;
      /** 分层诊断信息（来源/错误码/HTTP 状态/脱敏原文摘录）；旧消息与无诊断信息缺省。
       *  形状单一真源在 `@shared/errorDetail`（与桌面同口径，双端同构渲染）。 */
      detail?: ErrorDetail;
      /** 回合级自动重试脚注（与桌面 UnifiedMessage.retry 同构）。 */
      retry?: {
        attempt?: number;
        maxAttempts?: number;
        nextAt?: number;
        exhausted?: boolean;
        recovered?: boolean;
        cancelled?: boolean;
        reason?: 'rate-limit' | 'transient';
        canRetryNow?: boolean;
      };
    }
  | {
      kind: 'system';
      id: string;
      turnId: number;
      text: string;
      createdAt: number;
      notice?: { type: 'bgDone'; names: string[]; count: number } | SessionLinkSystemNotice;
      /** 切换引擎等系统分割线的明细说明（点击 ⓘ 弹出查看）。 */
      detail?: string;
    }
  | {
      kind: 'turn_end';
      id: string;
      turnId: number;
      stopReason: string;
      /** 回合收尾时是否仍有后台工作未消停（与桌面同义；旧消息缺省）。 */
      backgroundPending?: boolean;
      /** background 回合细分：'task' / 'goal-idle' 表示引擎不会再自起下一轮；
       *  'compact' 为压缩回合；缺省 = goal 活跃续跑。 */
      backgroundKind?: 'compact' | 'goal-idle' | 'task';
      /** 主进程权威用户停止盖章（与桌面同义；旧消息缺省）。 */
      userStopped?: boolean;
      durationMs?: number;
      apiDurationMs?: number;
      outputDurationMs?: number;
      /** 本回合派生模型流（异步子代理等）实测生成时长（ms）：手机端面板 genMs 口径依赖。 */
      subagentDurationMs?: number;
      createdAt: number;
      /** 回合统计（手机端统计行同桌面 TurnStats）：原始 usage 白名单投影。 */
      usage?: {
        inputTokens?: number;
        outputTokens?: number;
        cachedInputTokens?: number;
        contextUsed?: number;
        apiCalls?: number;
        /** true = apiCalls 是工具循环估算值（omp ACP 无逐 API 调用信号），UI 据此显示 ≈。 */
        apiCallsEstimated?: boolean;
        approx?: boolean;
        toolCalls?: number;
        /** 本回合未计时的下行 token 总量 / 派生流子集（供手机端面板扣出速率集合）。 */
        untimedOutputTokens?: number;
        untimedSubagentOutputTokens?: number;
      };
      /** 引擎/模型/思考深度快照（回答信息卡；旧消息缺省回退会话当前值）。 */
      engine?: EngineId;
      modelId?: string;
      effort?: string;
    };

/** 手机侧选项视图与桌面 PermissionOptionView 同构（独立命名避免 mobile 拷贝牵连）。 */
export type PermissionOptionViewLite = PermissionOptionViewFull;

/** 塔（Tower）只读快照 —— 桌面 `TowerSnapshot` 的同构拷贝（契约：RPC 投影
 *  **不含任何绝对路径**；`worktree` 只给相对名）。字段与桌面逐项对齐，
 *  `check-reuse.mjs` 的 R3 parity 会校验两侧声明一致。 */
export interface RemoteTowerSnapshot {
  status: 'ok' | 'not-initialized' | 'unowned-legacy' | 'owned-by-other-session' | 'version-mismatch' | 'malformed' | 'unreadable';
  base?: string;
  mode?: string;
  createdAt?: string;
  missions: Array<{
    id: string;
    title: string;
    kind: string;
    status: string;
    branch: string;
    worktree: string;
    owner?: string;
    deps: string[];
    tasksDone: number;
    tasksTotal: number;
    tasksDropped: number;
    blocker?: string;
    blockerCount: number;
  }>;
  roster: Array<{
    name: string;
    kind: string;
    missionId?: string;
    reviewTarget?: string;
    died: boolean;
    stoppedByUser: boolean;
    deathStatus?: string;
  }>;
  reviewGate: Array<{ target: string; round: number; status: string; merge: string }>;
  inboxCount: number;
  findingsCount: number;
  readAt: number;
}

export type {
  SwarmBoardPost as RemoteSwarmBoardPost,
  SwarmBoardView as RemoteSwarmBoardView,
  SwarmMemberView as RemoteSwarmMemberView,
  SwarmPlanThreadView as RemoteSwarmPlanThreadView,
  SwarmPlanView as RemoteSwarmPlanView,
  SwarmSnapshot as RemoteSwarmSnapshot,
} from './swarmRail';

/** 跨引擎后台任务台账的远程投影（`SessionRuntimeView.backgroundTasks` 元素）。
 *  字段名与 `@shared/backgroundTask` 的 `BackgroundTaskView` 保持同构，仅把
 *  `link.toolCallId/messageId` 摊平、裁掉桌面专用的 outputTail/detail/lastEvent
 *  等重字段 —— 手机 rail 只需要「还在跑 / 已结算」与一行摘要。
 *  **不是** `bg` 计数（alive/pending）的替代：两者来源不同、口径不同，
 *  后者是旧式「后台运行中」徽标，前者是任务级台账。 */
export interface RemoteBackgroundTask {
  id: string;
  kind: BackgroundTaskKind;
  status: BackgroundTaskStatus;
  title: string;
  subtitle?: string;
  startedAt?: number;
  updatedAt: number;
  /** 主进程在**投影时刻**现算的已流逝毫秒（活跃任务）或最终耗时（终态任务）。
   *  消费端以收帧时刻为锚点本地外推，**绝不本地时钟减远端时间戳**（契约 347/44）。 */
  elapsedMs?: number;
  /** 终态任务在**投影时刻**已结算多久（ms）。消费端以收帧锚点本地外推保留窗，
   *  不拿本地时钟减 `updatedAt`（双端时钟不对齐，契约 44）。 */
  settledAgoMs?: number;
  progressText?: string;
  eventCount?: number;
  exitCode?: number;
  error?: string;
  timedOut?: boolean;
  cancellable: boolean;
  tracking: 'live' | 'detached' | 'unknown';
  owner?: 'engine' | 'host';
  toolCallId?: string;
  messageId?: string;
}

export interface SessionRuntimeView {
  /** 只读策略视图（sidechat 锁定只读 + 引擎保障等级 + 实际工具模式）。 */
  readOnlyPolicy?: SessionReadOnlyPolicyView;
  /** labels：`模型 id/slug → 展示名`。claude 为别名槽位映射（缺省时客户端使用
   *  友好别名，不猜版本）；目录型引擎（codex/omp/opencode/dsh）为引擎目录的
   *  displayName —— 展示名只在目录里，不投影则客户端只能显示原始 slug。
   *  选择/下发真值恒为 current/available，labels 只影响显示。
   *  pending：`available` 是**启动期暂定兜底**（引擎握手未完成、目录尚未回推，
   *  主进程只能拿 meta.modelId 顶一条）—— 手机端不持引擎目录，缺此标记时
   *  启动期会把兜底列表当真、显示成「该引擎只有一个模型」。缺省 = 权威列表。 */
  models: {
    current: string;
    available: string[];
    labels?: Record<string, string>;
    /** providers：`模型 id → 引擎权威 provider`（当前仅 kimi 投影 KAP 目录的
     *  `provider`）。kimi 的模型 id 是 config.toml 的用户别名键（`GLM 5.3` 这类
     *  可无 `/` 前缀），手机端按 id 前缀分组会把同一 provider 拆成「无组头的中间
     *  块」；有本表时分组以它为准，缺条目才回落 slug 前缀。值域 = 当前可见集合
     *  （控帧体积）。缺省 = 引擎未提供（其余引擎 slug 自带 provider 前缀，无需投影）。 */
    providers?: Record<string, string>;
    /** providerNames：`provider id → 友好名`（**按 provider 键**，值域 = 当前可见
     *  provider 集合，帧增量 ~5~20 条）。opencode 的 `providerName`（`Google AI
     *  Studio`）与 `providerID`（`google`）不同名，只靠 slug 前缀会在同一台手机上
     *  出现「设置页显示友好名、抽屉显示技术 id」两种组头。缺省 = 无友好名。 */
    providerNames?: Record<string, string>;
    /** providerBaseUrls：`provider id → 脱敏公开 origin`（按可见 provider 键投影，仅 `scheme://host[:port]`，绝不含凭据或路径）。 */
    providerBaseUrls?: Record<string, string>;
    /** modelBaseUrls：`模型 slug → 脱敏公开 origin`（仅当模型级端点与所属 provider 不一致或同组混排时稀疏下发，按可见模型过滤）。 */
    modelBaseUrls?: Record<string, string>;
    /** 当前会话自定义端点脱敏 origin（如 Claude 非官方 `ANTHROPIC_BASE_URL`）。 */
    endpointBaseUrl?: string;
    /** 三态权威判据：true = 实际多 provider；false = 实际单 provider；undefined = 元数据未就绪或旧宿主。 */
    multiProvider?: boolean;
    pending?: boolean;
  };
  /** 会话级 Provider 作用域投影（Codex 多 `[model_providers.*]`，与模型级 `models.providers` 正交）。 */
  providerScope?: import('./codexProvider').SessionProviderScope;
  /** 引擎后台任务计数（bgAlive/bgPending）：手机端「后台运行中」徽标与输入占位
   *  的数据源，与桌面 chatStore.bgPending 同源投影。缺省 = 无后台任务。 */
  bg?: { alive: number; pending: number };
  /** 跨引擎后台任务台账（`background.tasks` 事件投影）：手机端 BackgroundRailPill
   *  的数据源。与 `bg` 计数**互不替代** —— 这是任务级明细（kind/status/摘要），
   *  `bg` 是旧式聚合计数。**缺省 = 该会话无权威台账**（引擎未上报过任务，消费端
   *  可回落消息派生）；空数组 = 权威「没有任务」，不得回落派生。 */
  backgroundTasks?: RemoteBackgroundTask[];
  /** 当前会话的引擎本身是否写入过后台任务台账（排除仅 XAgent 宿主任务写入的情形）。
   *  仅在 `backgroundTasks` 含宿主任务但引擎尚无任务级台账时显式下发 `false`；缺省时按既有语义处理。 */
  hasEngineBackgroundLedger?: boolean;
  /** 本轮执行已流逝毫秒（主进程 `SessionManager` 盖章的回合起点算起；无活跃
   *  回合/旧桌面缺省）。手机端顶栏「执行中」胶囊据此显示时长 —— **不裸减
   *  对方时钟**（契约 44）：消费侧以收帧时刻为锚点本地外推，本字段只作对表基准。 */
  turnElapsedMs?: number;
  /** 回合身份（与 `turnElapsedMs` 同一次采样配对下发；无活跃回合缺省）。
   *  跨端链路**乱序可达**：断线窗口排队的旧帧会在重连后补投，消费侧据此判定
   *  「同一回合只前进不后退（丢弃迟到旧帧）、id 变化 = 换回合可回表」——
   *  没有它，补投的旧锚点会让已跑很久的计时**倒流**（2026-10-06 真机报障）。 */
  turnClockId?: string;
  /** 影子 git 判拒（工作区级能力状态：该工作区改动无法回退）。手机端
   *  ShadowGitPill 的数据源；缺省 = 未拒用。与 bg 同源：事件喂值 + 冷启动
   *  回落 SessionManager 的进程内记忆（事件在连接之前发生过也能补上）。 */
  shadowRefusal?: ShadowRefusal;
  /** Swarm 模式开关（kimi 原生；swarm.update 事件喂值）。缺省 = 未开启。 */
  swarm?: boolean;
  /** 塔（Tower）开关（kimi 原生；tower.update 事件喂值）。缺省 = 未开塔。 */
  tower?: boolean;
  /** 塔只读快照（手机端 TowerPill 数据源）。与 bg / shadowRefusal 同源：
   *  事件喂值 + 冷启动回落主进程快照缓存。
   *  **已剥除绝对路径**（快照本身只含 worktree 相对名）。 */
  towerSnapshot?: RemoteTowerSnapshot;
  /** 塔的实时在跑成员数（tower.members 事件喂值）。语言无关的计数真源。缺省 = 0。 */
  towerRunning?: number;
  /** Antigravity 原生 Swarm 只读快照（手机端 SwarmPill 数据源；不含任何本地绝对路径）。 */
  swarmSnapshot?: import('./swarmRail').SwarmSnapshot;
  /** Swarm 后台台账中的实时在跑业务成员数（弥补磁盘落盘间隙，缺省 = 0）。 */
  swarmRunning?: number;
  /** 思考档位值域；model = 值域所属模型（omp 随模型变化，见 effort 解析口径）。 */
  thinking?: { current: string; available: string[]; model?: string };
  modes: { current: PermissionMode; available: PermissionMode[]; planMode: boolean };
  capabilities?: SessionCapabilities;
  /** 上下文占用（ContextRing 数据源）：usage.update 事件投影；无事件时由主进程
   *  buildRuntimeView 回落消息库种子（usageSeedFromMessages，重启后免跑回合即有值）。 */
  usage?: { used: number; size: number };
  /** 引擎原生 Goal 状态投影（goal.update 事件喂值；complete/clear 后为 null）。
   *  恒携带（null = 无活跃 goal），手机端 GoalStatusPill 数据源；事件未到达前
   *  （远程服务重启/开关重开窗口）退化为 null，与桌面渲染层同口径。 */
  goal?: GoalInfo | null;
  /** 回合级自动重试状态（客户端 turnRetry 与 omp 引擎内重试统一投影）。
   *  缺省 = 无在途重试。`nextAt` 为「重试将发生」的 epoch ms（消费端以收帧时刻
   *  为锚点本地外推倒计时，不裸减对方时钟——同 turnElapsedMs 口径，契约 44）。
   *  `phase:'exhausted'` 为终态展示（重试链已耗尽）。 */
  retry?: {
    turnId?: number;
    attempt: number;
    maxAttempts: number;
    phase: 'waiting' | 'running' | 'exhausted';
    message?: string;
    nextAt?: number;
    remainingMs?: number;
    reason?: 'rate-limit' | 'transient';
    canRetryNow?: boolean;
  } | null;
  /** 本会话的子代理模型（会话级覆盖 ⊕ 全局角色表，已折叠 inherit）；
   *  appliesOnSuspend=true 表示改动要等引擎挂起才生效（codex/omp）。
   *  引擎无逐角色能力 / 无角色时缺省。 */
  subagents?: {
    rows: Array<{ slug: string; displayName: string; icon?: string; description?: string; model?: string }>;
    /** 会话级覆盖（仅该引擎 per-role 且非 global 作用域时有意义）。 */
    overrides?: Record<string, string>;
    /** unified 引擎（kimi）的统一子代理模型：无逐角色语义，对话内只读展示 +
     *  引导去引擎设置页（与桌面 Composer 的 kimi 卡同构）。 */
    unified?: { model: string; force: boolean };
    appliesOnSuspend?: boolean;
  };
  /** 跨引擎子代理 ask 模式下待手动回传的终态任务数（缺省/0 = 无待回传）。 */
  xagentAskReturnCount?: number;
  /** 服务端最新运行时序号游标（`session.getRuntime` 返回时携带，防覆盖更新的实时推送）。 */
  producerEpoch?: number;
  runtimeSeq?: number;
}

/** 赛马角色配置投影：只给手机端展示字段（引擎/模型/思考档/agent preset），不泄露权限配置。
 *  `agentPreset` 是**双向**的：手机发令面板选中后随 race.create 回传，主进程从线上读取
 *  （见 rpcHandler 的 role()），缺字段则 builder 静默跑 standard。 */
export interface RemoteRaceRoleConfig {
  engine: EngineId;
  modelId?: string;
  effort?: string;
  /** dsh agent preset（仅 builder 行可选；选手/裁判/审计由主进程硬编码 standard）。 */
  agentPreset?: string;
}

/** 赛马角色实时视图投影：由桌面 race.list 聚合 SessionManager 状态与消息尾部。 */
export interface RemoteRaceRoleView {
  /** 角色会话状态；会话尚未创建时缺省。 */
  status?: SessionStatus;
  /** 角色会话虽回 idle，但主进程 awaitingBgDrain 或后台子代理/任务仍在运行（双端仍按运行中展示）。 */
  backgroundPending?: boolean;
  /** 当前阶段链正在前置准备该角色回合（如二审 changesDigest 窗口），尚未向引擎发 prompt。 */
  preparing?: boolean;
  /** 最新活动摘要（工具/正文/思考，截 60 字）；无消息缺省。 */
  activity?: string;
  /** 该角色当前阶段产物已落盘（冲线判定与桌面 RacePitWall 同口径）。 */
  finished: boolean;
  /** 该角色在当前实际阶段是否处于工作态（用于区分等待 vs 停止）。 */
  active: boolean;
  /** 该角色以失败收场（目前仅 AI 初审降级：已收场无推荐）→ 手机端显示停止态而非冲线。 */
  failed?: boolean;
  /** 历史回合累计 token（kimi 无真实 token 时缺省）。 */
  inputTokens?: number;
  outputTokens?: number;
  /** 该角色会话累计估算费用（USD；费率表恒在主进程，未匹配费率的回合不计入，
   *  故缺省 = 无法估价而非免费）。与 `session.usageCost` 同一算价口径。 */
  costUsd?: number;
  /** 费用为**下限**（该角色有模型未匹配费率）。展示加 `≥`，不得谎报确定值。 */
  costPartial?: boolean;
  /** 完整对话脉络的实际交接回执；user-only / builder / auditor 缺省。 */
  contextHandover?: import('./raceContext').RaceHandoverReceipt;
  /** 角色当前在飞回合已流逝时长（ms，由主进程 TurnClock 采样；无活跃回合缺省）。 */
  turnElapsedMs?: number;
  /** 活跃回合身份键（与 `turnElapsedMs` 配对用于跨端单调时钟去重/防倒流）。 */
  turnClockId?: string;
  /** 角色在当前工作阶段已累计的总 AI 用时（ms：已落账 + 当前在飞；无纪录缺省）。 */
  stageRoleDurationMs?: number;
  /** 待引擎读取、本轮后追加或未读取已退回的补充指令（仅远程投影用，不含本机路径）。 */
  pendingSteers?: import('./race').RacePendingSteer[];
  /** 当前角色引擎/会话是否支持原生回合内 steer。 */
  steerNative?: boolean;
  /** 仅 `builder` 在执行/修复/审计/未交付终态附带的文件改动摘要。 */
  builderChangeSummary?: import('./race').RaceBuilderChangeSummary;
}

/** 手机端 race.setPreJudgeMode 请求载荷（P0-1：切入 suggest/auto 时可选原子更新 preJudge 配置）。 */
export interface RemoteRaceSetPreJudgeModeOptions {
  mode: RacePreJudgeMode;
  designateStrategy?: RaceAdoptStrategy;
  designateComment?: string;
  preJudgeConfig?: RemoteRaceRoleConfig;
}

/** 手机可渲染的赛马组投影（race.list 响应）。普通 session.list 仍排除角色会话。 */
export interface RemoteRaceGroup {
  id: string;
  prompt: string;
  stage: RaceStage;
  /** 当前阶段 **AI 运行窗起点**（无 AI 在跑时缺省 = 停表：等用户决策/批注/
   *  审核、阶段间隙、故障待处理）。手机端走针据此起停，与桌面同口径。 */
  stageAt?: number;
  /** 当前阶段主进程采样的累计总用时（ms = 已落账 + 当前运行窗）；
   *  与 `stageClockId` 配对供手机端走单调外推（契约 347），避免跨机时钟差/乱序倒退。 */
  stageElapsedMs?: number;
  /** 当前阶段时钟身份键（`raceId:stage`）；切阶段时换键重锚。 */
  stageClockId?: string;
  interrupted?: boolean;
  revertingBuilder?: boolean;
  error?: string;
  repairRound: number;
  parentSessionId?: string;
  /** 归一化工作目录的不透明分组哈希（P0-3）：供同目录并发赛马提示匹配，不泄露宿主机真实路径。 */
  cwdGroupId?: string;
  eliminated?: RaceRole[];
  roles: Partial<Record<RaceRole, RemoteRaceRoleConfig>>;
  sessions: Partial<Record<RaceRole, string>>;
  roleViews: Partial<Record<RaceRole, RemoteRaceRoleView>>;
  /** 阶段产物是否存在的位图（只外发存在性，不外发方案全文）。 */
  artifacts?: Partial<Record<'planA' | 'planB' | 'planC' | 'rebuttalA' | 'rebuttalB' | 'rebuttalC', boolean>>;
  /** 是否存在发令上下文摘录（contextSeed）；正文按需经 race.artifact 拉取。 */
  hasContextSeed?: boolean;
  /** 发令上下文摘录条目数（纯数字元信息）。 */
  contextSeedCount?: number;
  finalPlanVersion: number;
  hasFinalPlan: boolean;
  /** judging 且等待用户选采纳策略（桌面 raceAwaitingDecision 同口径）。 */
  awaitingDecision: boolean;
  /** judging 且最终方案已出、等待用户批注/定稿。 */
  awaitingFinalize: boolean;
  /** AI 初审正在评审中（不是等待用户决策）。 */
  preJudgeReviewing: boolean;
  /** 当前 AI 初审模式（含赛中切换后保持权威一致）。 */
  preJudgeMode?: RacePreJudgeMode;
  /** designate 模式下用户赛前指定的采纳策略（目标选手被剔除时清除）。 */
  designateStrategy?: RaceAdoptStrategy;
  /** designate 目标选手被剔除后回退人工选策略的标记。 */
  designateFallbackReason?: 'eliminated';
  /** 用户已选定的采纳策略（judging 决策后；未采纳时缺省）。 */
  adoptStrategy?: RaceAdoptStrategy;
  /** 最近一条批注（judging 修订循环展示用；无批注时缺省）。 */
  lastAnnotation?: string;
  /** 最新审计结论摘要（issues 外发；正文经 race.artifact kind='audit' 拉取）。 */
  audit?: { passed: boolean; issues: string[]; issuesTruncated?: boolean; hasBody: boolean };
  /** 审计未通过但用户已人工放行交付。 */
  auditOverridden?: boolean;
  /** claude 别名槽位 → 展示名（`ANTHROPIC_DEFAULT_<SLOT>_MODEL_NAME` 或实际模型
   *  id；来源与桌面 `claudeModelLabels` 同为 `readClaudeAliasModelMap`）。
   *  赛马角色行/产物芯片的「引擎 · 模型」位必须据此把 sonnet/opus 等槽位别名
   *  显示为转接后的真实模型名；无映射时回落内置友好名。仅角色里有 claude 时下发。 */
  modelLabels?: Record<string, string>;
  /** 各阶段累计用时/token/费用（纯数字摘要，无内容外发）。 */
  stats?: RaceStats;
  /** AI 初审推荐一行结论（detail 经 race.artifact kind='preJudgeDetail' 拉取）。 */
  preJudgeRecommendation?: { strategy: RaceAdoptStrategy; summary: string };
  /** 审计↔修复回环上限（配合 repairRound 展示「修复 n/N」）。 */
  maxRepairRounds: number;
  delivered?: boolean;
  /** 终局性质（与桌面 RaceGroup.outcome 同值域）：'undelivered' = 修复预算
   *  耗尽未交付（需要人决策），'aborted' = 用户中止/宿主收敛。跨版本中继时
   *  旧桌面不发本字段 → 手机端走 @shared/race 的 raceOutcome() 回落分支。 */
  outcome?: RaceOutcome;
  createdAt: number;
  updatedAt: number;
  /** 角色会话最大 updatedAt（服务端聚合）。赛马角色会话不进手机端 session.list
   *  （`isRemoteVisible` 一律滤掉），客户端因此缺了「宿主后代」的活动信号 ——
   *  家族时间戳冒泡断链，赛马在跑的宿主会按自身旧时间沉底。客户端据此合成家族
   *  节点补全链路，口径与桌面「角色会话挂接宿主」的冒泡严格同源（契约 250：
   *  只用真实活动时间，不改写任何会话的 updatedAt）。无角色会话时缺省。 */
  activeAt?: number;
  /** 主进程权威只读视图模型（远程口径：`includeBodies: false`）。 */
  viewModel?: import('./raceViewModel').RaceViewModel;
  /** 单调有序快照信封元信息（旧版桌面不下发，手机端兼容回落）。 */
  producerEpoch?: number;
  seq?: number;
  revision?: number;
}

/** `race.updated` 推送负载：含可选版本化投影，缺省时手机端自动回落全量拉取。 */
export interface RemoteRaceUpdatedEvent {
  raceId: string;
  event?: import('./race').RaceEvent;
  producerEpoch?: number;
  seq?: number;
  revision?: number;
  viewModel?: import('./raceViewModel').RaceViewModel;
  race?: RemoteRaceGroup;
}

/** 手机端赛马默认配置（race.defaults 响应与 settings 公开投影共用）。 */
export interface RemoteRaceRoleDefault {
  engine: EngineId;
  modelId: string;
  effort?: string;
  /** 执行者（builder）默认 agent preset（'standard' | 'minimal'；仅支持 preset 的引擎下发）。 */
  agentPreset?: string;
}

export interface RemoteRaceDefaults {
  enableRacerC: boolean;
  defaultPreJudgeMode: RacePreJudgeMode;
  defaultDesignateStrategy?: RaceAdoptStrategy;
  defaultMaxRepairRounds?: RaceMaxRepairRounds;
  roles: Partial<Record<RaceRole, RemoteRaceRoleDefault>>;
}

/** race.create 返回：raceId + 可直接插入手机 store 的投影。 */
export interface RemoteRaceCreateResult {
  raceId: string;
  race: RemoteRaceGroup;
}

/** 赛马产物类别（race.artifact 按需拉取；投影只外发存在性位图，正文走这里）。
 *  与桌面 RaceArtifactSelection.artifactKind 词汇表独立：'preJudgeDetail' 对应其
 *  'preJudge'；两侧不可直接互传，跨侧使用必须显式映射（见 types.ts）。 */
export type RemoteRaceArtifactKind =
  | 'planA'
  | 'planB'
  | 'planC'
  | 'rebuttalA'
  | 'rebuttalB'
  | 'rebuttalC'
  | 'finalPlan'
  | 'audit'
  | 'preJudgeDetail'
  | 'contextSeed';

/** race.artifact 响应：kind 回显 + 正文（尚未产出时 text 为空串）。 */
export interface RemoteRaceArtifact {
  kind: RemoteRaceArtifactKind;
  text: string;
}

/** 会话摘要投影（session.digests 批量拉取；手机首页卡片 = 总控台同款驾驶舱）：
 *  上下文占用环 / todo 计划进度 / 当前执行内容一行文字。全部字段可缺省
 * （无消息/无 usage 事件的会话不投影对应项，手机端按缺省隐藏）。 */
export interface SessionDigest {
  id: string;
  /** 上下文占用（RemoteService runtime 缓存，usage.update 喂入；桌面重启后首轮前缺省）。 */
  usage?: { used: number; size: number };
  /** 引擎后台任务计数：首页会话行的「后台运行中」徽标数据源。digest 的陈旧判据是
   *  消息文件签名，而 bg 变化不写消息 —— 服务端必须在 if/else 之后统一 overlay，
   *  否则「后台任务启动之后才连上手机的会话」永远看不到徽标。 */
  bg?: { alive: number; pending: number };
  /** 后台任务台账存在非终态工作（含 XAgent 宿主任务与引擎台账任务，不污染 bg 计数以守契约 502）。 */
  bgActive?: boolean;
  /** 引擎后台任务原子活跃位（与 xagentActive 正交；旧桌面缺省时消费侧按 bgActive && xagentActive===false 推导）。 */
  engineBgActive?: boolean;
  /** 宿主派生 XAgent 实时活跃位（true = 仍有非终态 XAgent 任务；false = 明确无活跃 XAgent；缺省 = 旧桌面未下发）。 */
  xagentActive?: boolean;
  /** 宿主派生 XAgent 子任务最近活动时间（含未回传/已结算留存时间，纯排序期冒泡用）。 */
  xagentAt?: number;
  /** 最新计划完成度（todo done/total；无 plan 消息缺省）。 */
  plan?: { done: number; total: number };
  /** 当前执行内容一行文字（按状态语义从消息尾部扫出；换行折空格、截 160 字）。
   *  running=正在做的工具/正文行、awaiting=待答问题标题、error=错误首行、
   *  interrupted=进行到哪一步、idle/closed=最终成果摘要首行。 */
  activity?: string;
}

export interface EngineInfo {
  id: EngineId;
  label: string;
  available: boolean;
}

export interface PendingApproval {
  sessionId: string;
  /** browser:/computer: 前缀即工具层审批；opencode plan_exit 用 questionRequestId */
  requestId: string;
  isQuestion: boolean;
  multiSelect?: boolean;
  canBack?: boolean;
  planReview?: boolean;
  /** 引擎声明的计划评审意图（dsh）：纯呈现位，不参与 planDoc 合成。 */
  planReviewIntent?: boolean;
  /** 请求级自由文本能力位；false 明确禁自由文本，缺省兼容回落引擎级能力。 */
  allowFreeText?: boolean;
  /** 后台非阻塞提问：跨 turn.ended 存活至显式作答或取消。 */
  background?: boolean;
  /** 是否阻塞前台回合（缺省 true）；与 background 同轴，任一后台语义即 false。 */
  blocking?: boolean;
  /** 存活维度（二维模型）：turn = 回合末取消；session = 跨回合等待作答。 */
  persistence?: 'turn' | 'session';
  /** opencode plan_exit 拦截产物：body=计划全文，只提供一个「按此计划实施」动作（无拒绝按钮，同桌面） */
  planDocument?: boolean;
  title: string;
  body?: string;
  /** 引擎扩展 UI `input` 的输入占位提示（Pi `extension_ui_request.placeholder`）——
   *  提问卡自由输入行的占位文案；缺省 = 客户端默认文案（旧卡/其它引擎不带）。 */
  placeholder?: string;
  /** 引擎扩展 UI `editor` 的预填正文（Pi `extension_ui_request.prefill`）——
   *  提问卡自由输入行的初始值；缺省 = 空（旧卡/其它引擎不带）。 */
  prefill?: string;
  /** 预选选项 id 集（OpenCode Form `default`：多选初始勾选、单选默认高亮）。 */
  defaultSelected?: string[];
  toolCallId?: string;
  options: { optionId: string; name: string; kind: string; description?: string }[];
  origin?: 'engine' | 'browser' | 'computer';
  browserAction?: BrowserActionPreview;
  computerAction?: ComputerActionPreview;
  /** 高风险 = 工具层 write/navigate 审批、敏感字段、localStorage values、network body */
  dangerous: boolean;
  createdAt: number;
}

/** 通知中心条目外发视图：kind 用字符串宽化，避免手机拷贝牵连联合类型。 */
export interface RemoteNotificationItem {
  id: string;
  sessionId?: string;
  kind: NotificationKind;
  title: string;
  body: string;
  createdAt: number;
  read: boolean;
  /** question 通知对应的 permission.request 请求 id（用于审批完成时精确已读）。 */
  requestId?: string;
}

/** 桌面排队队列外发投影（session.queued 推送 / session.getQueued 拉取）：
 *  手机端 synced 镜像的权威数据源 —— 桌面队列是唯一权威，派发/删除/编辑/
 *  拖拽/steer 确认全部经快照推送实时到达手机。附件只给数量（图片字节不出主机）。 */
export interface RemoteQueuedItem {
  id: string;
  text: string;
  imageCount?: number;
  /** 手机上传的非图片附件张数（remote-attachments 文档；手机端队列行徽标）。 */
  documentCount?: number;
  /** 文件引用路径（非图片附件）：手机端魔法贴气泡/编辑回填切分用。 */
  fileAttachments?: string[];
  /** 选区/赛马产物魔法贴投影（marker 预计算供手机端队列预览与编辑回填，不含快照正文）。 */
  selections?: RemoteSelectionRef[];
  /** 内置浏览器调试数据魔法贴元数据（供队列行展示摘要，不含原文重复拷贝）。 */
  webDebugCard?: WebDebugCard;
  /** 本队列项挂载的单次跨引擎委派目标。 */
  xagentDispatch?: XAgentDispatchSpec;
  /** 随消息排队的跨对话引用胶囊（仅元信息）。 */
  sessionLinks?: SessionLinkDraftItem[];
  /** 引导已注入、等待引擎消费（user.echo）——手机行内显示「引导中」。 */
  steering?: boolean;
  /** steer 是否已被引擎受理：false = 仍在途/尚未受理（手机端只显示 spinner，
   *  不显示撤回入口）；缺省（旧快照）= 已受理，与既有 steering 语义兼容。 */
  steerAcked?: boolean;
  /** 该队列项按 Goal 提交（回合结束后桌面派发走 setGoal 而非普通回合）。 */
  goal?: boolean;
}

export type RemoteSteerQueuedOutcome = 'steered' | 'held' | 'rejected';

export interface RemoteSteerQueuedResult {
  ok: true;
  steered?: boolean;
  /** 显式区分已受理 / 因停止扣留（原位保留不移队首） / 引擎不支持或拒绝（可降级队首）。 */
  outcome?: RemoteSteerQueuedOutcome;
  /** 渲染层回执超窗，原操作仍未决；迟到回执不翻案，客户端以队列快照对账。 */
  pending?: boolean;
}

/** 队列项被派发消费的外发通知（remote:queue-consumed → session.queueConsumed 推送）：
 *  只有 dispatchNextQueued 消费（回合结束自动派发）才发，与「手动删除/编辑出队」精确
 *  区分——手机端据此把消失的队列行桥接成消息流 pending 气泡，消除「队列行已消失、
 *  气泡尚未落账」空窗里只剩 Working… 的顺序倒置。 */
export interface RemoteQueueConsumedItem {
  id: string;
  text: string;
  imageCount?: number;
  /** 手机上传的非图片附件张数（桥接 pending 气泡显示文档徽标）。 */
  documentCount?: number;
  /** 文件引用路径（非图片附件）：桥接 pending 气泡的魔法贴切分用。 */
  fileAttachments?: string[];
  /** 选区/赛马产物魔法贴投影（桥接 pending 气泡切分胶囊，不出正文）。 */
  selections?: RemoteSelectionRef[];
  /** 内置浏览器调试数据魔法贴元数据（桥接 pending 气泡保留卡片摘要）。 */
  webDebugCard?: WebDebugCard;
  /** 被消费队列项携带的单次跨引擎委派目标。 */
  xagentDispatch?: XAgentDispatchSpec;
  /** 被消费队列项携带的跨对话引用胶囊。 */
  sessionLinks?: SessionLinkDraftItem[];
  /** 该队列项按 Goal 派发（手机桥接气泡带 sentAsGoal 语义）。 */
  goal?: boolean;
}

// ─── 远程终端 ───

/** terminal.open 返回：replay = 既有 PTY 的原始输出回放（新建 PTY 时为空串），
 *  手机端 xterm 据此重建滚动历史。事件流走 terminal.data（{ sessionId, data, terminalId? }：
 *  terminalId 存在 = 桌面 tab 只读附着源的输出，缺省 = 手机自己的 remote 终端）。 */
export interface RemoteTerminalOpenResult {
  replay: string;
}

/** terminal.list 返回的桌面终端条目（手机端只读查看候选；id = 桌面 PTY key，
 *  attach/detach 回传用）。 */
export interface RemoteTerminalEntry {
  id: string;
  cwd: string;
}

// ─── worktree 合流（手机端面板）───

/** worktree.mergePrecheck 响应：precheck 为 null = 非 worktree 会话。
 *  lastRef = 当前会话是隔离区最后一个引用（旧版 fork/换引擎分支仍共享时为
 *  false，手机端据此禁用「合并后删除隔离区」勾选）。 */
export interface WorktreeMergePrecheckRpcResult {
  precheck: WorktreeMergePrecheck | null;
  lastRef: boolean;
}

export interface RemoteWorktreeBranchResult {
  session: SessionSummary;
  warnings: string[];
}

export interface RemoteWorktreeImplementPlanResult {
  session: SessionSummary;
  warnings: string[];
  stage: 'dispatched' | 'prompt-failed';
  promptError?: string;
}

/** worktree.mergeDispatch 请求：主进程按 settings.worktreePrompts 模板 + 语言
 *  构建 AI 派发提示词（提交脏仓 / 解决冲突），经 session.send 同链路投递。 */
export type {
  WorktreeMergeApplyResult,
  WorktreeMergeDispatchRequest,
  WorktreeMergeDispatchResult,
  WorktreeMergeFinalizeResult,
  WorktreeMergePrecheck,
  WorktreePendingSummary,
  WorktreeQuickCommitResult,
} from './ipc';

export interface PublicSettings extends HiddenModelsCarrier {
  /** 宿主性能日志环境开关的运行时只读投影；缺省 = 旧宿主未关闭。 */
  perfLogEnabled?: boolean;
  /** 宿主支持的结构化 XAgent UI 委派协议版本；缺省 = 旧宿主不支持。 */
  xagentDispatchVersion?: number;
  /** 宿主支持的 SessionLink 协议版本；缺省 = 旧宿主不支持。 */
  sessionLinkProtocolVersion?: number;
  themeMode: string;
  language: string;
  closeBehavior: 'quit' | 'tray';
  defaultPermissionMode: PermissionMode;
  defaultPlanMode: boolean;
  engineOrder: EngineId[];
  /** 赛马默认阵容与角色配置；与 race.defaults 共用同一白名单投影。 */
  race: RemoteRaceDefaults;
  /** 命名多目录工作区实体（id/名称/目录数；目录路径不外发）——手机端首页工作区
   *  分组与创建抽屉共用，桌面改名/移除经 settings.updated 实时同步。 */
  workspaces: RemoteWorkspaceEntry[];
  /** 硬件高负载提醒阈值（CPU/内存百分比 + 持续秒数）。 */
  deviceMonitor?: DeviceMonitorSettings;
  notifications: { taskComplete: boolean; question: boolean; error: boolean };
  /** 历史只读兼容字段（视觉转写子系统已移除）：恒 false，仅为仍在缓存里的旧版
   *  手机包保留 —— 旧 JS 会读 `settings.vision.enabled`，删字段会让其设置页白屏
   *  （契约 99 / 04-125）。新代码不得读取或写入。 */
  vision: { enabled: boolean };
  browserUse: { enabled: boolean; mode: string };
  computerUse: boolean;
  computerUseMode: string;
  antigravityAutoSwitch?: boolean;
  antigravityWarmup?: AntigravityWarmupSettings;
    engineTurnTimeoutMin: number;
    /** 每引擎新会话默认（模型/思考深度/系统提示词/agent preset） 设置页引擎分类用。
     *  注意：这是**内联类型**（非引用 EngineDefaults）—— 加字段时两处都要改，
     *  否则手机端设置通道在类型层就被拒绝（见 engineDefaults.ts 的合并口径）。 */
    engineDefaults: PartialEngineMap<{ modelId?: string; effort?: string; systemPrompt?: string; agentPreset?: string }>;
    /** 子代理角色表（每引擎；引擎级作用域设置，手机端设置页引擎分类用）。
     *  与桌面 settings.subagentRoles 同源同形 —— 含 prompt/description 等全部字段，
     *  手机端只呈现「模型覆盖」部分，其余字段原样回传不丢。 */
    subagentRoles: PartialEngineMap<SubagentRole[]>;
    kimiSubagentModel?: { model: string; force: boolean };
    /** 引擎内置代理的引擎侧开关集（键形如 `claude:Explore`）：手机端设置页据此渲染
     *  勾选态并原样回传；空/缺省 = 不注入任何变量（与桌面 settings 同源同形）。 */
    builtinAgentSwitches?: string[];
    /** 引擎内置代理的同名接管启用集（键形如 `claude:Explore`；空/缺省 = 不接管）。 */
    builtinAgentTakeovers?: string[];
    /** 用量统计展示币种/汇率（旧桌面可能不下发，手机端回退 usd/7.2）。 */
  displayCurrency?: 'usd' | 'cny';
  cnyRate?: number;
  /** 用量「按渠道自动合并模型」只读状态（手机端只显示 chip，不可写；
   *  规则/标签永不下发）。缺省 = 旧桌面没有该功能（按关闭处理）。 */
  usageGrouping?: { enabled: boolean };
  /** 手机端首选主题（dark 深色 | light 浅色纯白 | system 跟随系统；缺省 = dark）。 */
  mobileTheme?: 'dark' | 'light' | 'system';
  /** 手机端首选语言（zh 简体中文 | en English | auto 跟随系统/桌面；缺省 = zh）。 */
  mobileLanguage?: 'zh' | 'en' | 'auto';
    /** 手机端整段加载延迟阈值（ms）；缺省 200，50-2000。 */
    fullLoadRttMs?: number;
  /** AI 回答中代码块自动折叠行数阈值（0 = 不折叠；默认 20）。 */
  codeCollapseThreshold?: number;
  /** 详细过程（CLI 风格）· 手机端独立开关：按引擎（`true` = 过程默认展开）。
   *
   *  **恒下发**（缺省 `?? {}`）：手机端用 `undefined` 判定「桌面版本较旧、不支持」，
   *  用 `{}` / 具体表判定「支持、当前关」。写成条件展开会让旧桌面 + 新手机端永久
   *  隐藏整卡。桌面的 `verboseTranscript` 是桌面显示偏好，**永不**下发、也永不回写。 */
  mobileVerboseTranscript?: PartialEngineMap<boolean>;
  /** HTML 实时预览总开关（桌面 SSOT 投影；缺省 true）。 */
  htmlPreviewEnabled?: boolean;
  /** 预览默认允许外部资源（https）与联网（缺省 false，只放行 https）。 */
  htmlPreviewExternalResources?: boolean;
  /** 语音转文字（STT / Voice Input）公开设置。 */
  stt?: PublicSTTSettings;
  /** 远程画面观测/接管公开投影（口令本体与 hash 永不下发，只给 pinSet 布尔）。 */
  screencast?: PublicScreencastSettings;
  /** 回合级错误自动重试（无人值守档）：投影开关、次数与 429 策略，退避细节留桌面。 */
  errorRetry?: { enabled: boolean; maxAttempts: number; rateLimitPolicy?: ErrorRetryRateLimitPolicy };
  /** 打开未信任项目/工作区时自动信任（手机端建会话不再被信任门打断）。 */
  workspaceAutoTrust?: boolean;
  /** 并行定时任务派发并发窗口（1–20，缺省 5；手机端在定时任务编辑表单就地调）。 */
  cronParallelConcurrency?: number;
  /* 模型展示黑名单由 HiddenModelsCarrier 注入：新宿主恒下发数组，旧宿主缺键 = 只读。
   * 写入只接受对应 *HiddenModelsDelta，由主进程对权威当前值合并。 */
  /** 双端 Composer 动作位置偏好：新宿主无偏好也恒下发 `{}`，旧宿主缺键 = undefined，
   *  手机端据此区分「不支持自定义」与「支持但尚未自定义」。 */
  composerLayout?: ComposerLayout;
  /** 跨引擎子代理（cyberslots-agents MCP）配置。 */
  xagent?: XAgentSettings;
  /** 对话间互读与委派（SessionLink）配置。 */
  sessionLink?: SessionLinkSettings;
}

/** 手机端观测能力投影（settings.getPublic 下发）：LivePill 显隐与触控档位文案用。 */
export interface PublicScreencastSettings {
  /** browser use 已开启（browser 源可观测）。 */
  browserEnabled: boolean;
  /** computer use 已开启且当前平台/会话支持（win32 / Linux X11；不支持的桌面不下发死入口）。 */
  computerEnabled: boolean;
  /** 触控接管总开关。 */
  inputEnabled: boolean;
  /** 桌面端已设置接管口令（未设置时手机端提示先回电脑设置）。 */
  pinSet: boolean;
  /** 放行有效期（分钟，固定窗口）。 */
  ttlMin: number;
  /** 日常浏览器接管档位（off = 禁止；pin = 口令放行）。 */
  everydayInput: 'off' | 'pin';
  /** 桌面键鼠接管档位（off = 禁止；pin = 口令放行）。 */
  computerInput: 'off' | 'pin';
}

export interface RemoteCronTask {
  id: string;
  name: string;
  cron: string;
  crons?: string[];
  /** 触发时发送的 prompt（手机端新建/编辑定时任务需要回传；列表也展示摘要）。 */
  prompt?: string;
  engine: EngineId;
  cwd?: string;
  modelId?: string;
  effort?: string;
  workspaceId?: string;
  attachments?: RemoteCronAttachment[];
  enabled: boolean;
  sessionId?: string;
  /** 多绑对话（批量任务）；与 sessionId 单绑字段并存，读取时合并去重。 */
  sessionIds?: string[];
  /** 多目标依次执行；缺省 = 并行。 */
  serial?: boolean;
  /** 串行时出错即停；缺省 = 跳过继续。 */
  stopOnError?: boolean;
  /** 派发前把每个目标切到该引擎（lazy fork + 绑定自动迁移）；缺省 = 跟随各对话。 */
  switchEngine?: EngineId;
  /** dsh agent preset（仅 dsh 消费）。 */
  agentPreset?: string;
  /** 自动换引擎时的上下文交接策略（桌面 CronTask.handover 同构）：auto（缺省）=
   *  全量装得下则全量、装不下走「正文全留」（keep-prose）并留账；full-or-fail = 装不下即
   *  item 失败。**历史值 `{recent:N}` 已于 2026-09-27 删除**（归一化为 auto）。 */
  handover?: 'auto' | 'full-or-fail';
  onceAt?: number;
  onceAfter?: 'disable' | 'delete';
  createdAt: number;
  lastRunAt?: number;
  lastResult?: 'ok' | 'error';
  lastSessionId?: string;
  /** 绑定会话全部已归档导致的调度暂停标记（还原归档时恢复）；手机端据此呈现暂停态。 */
  pausedByArchive?: boolean;
}

/** 用量统计查询（远程 RPC `usage.stats`）。与桌面 UsageStatsQuery 同构。 */
export interface RemoteUsageStatsQuery {
  startTs: number;
  endTs: number;
  /** 省略 = 全部引擎。 */
  engine?: string;
}

/** 单个时间桶的用量聚合（跨度 ≤24h 按小时桶，否则按本地日历天）。 */
export interface RemoteUsageBucket {
  ts: number;
  questions: number;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd: number;
}

/** 单个模型名的聚合用量（跨引擎同名合并）。 */
export interface RemoteModelUsageRow {
  model: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd: number;
  /** 「自动合并」开启时才有：整组无命中费率 → 渲染「—」。 */
  unpriced?: boolean;
  /** 「自动合并」开启时才有：有价+无价混存 → 渲染「≥」。 */
  costPartial?: boolean;
}

/** 单个引擎的聚合用量。 */
export interface RemoteEngineUsageRow {
  engine: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd: number;
}

/** 用量统计结果（远程 RPC `usage.stats`）。 */
export interface RemoteUsageStatsResult {
  bucketMs: number;
  buckets: RemoteUsageBucket[];
  totals: {
    questions: number;
    requests: number;
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    totalTokens: number;
    costUsd: number;
    costPartial: boolean;
  };
  byModel: RemoteModelUsageRow[];
  byEngine: RemoteEngineUsageRow[];
}

/** 单回合预估费用（远程 RPC `session.turnUsageCosts`）。与桌面
 *  `TurnUsageCost` 同口径：费率表与算价代码恒留在主进程，手机端只取结果。 */
export interface RemoteTurnUsageCost {
  /** turn_end 消息 id（结果按它回填）。 */
  messageId: string;
  /** 原币金额（单位与 currency 一致）。 */
  cost: number;
  /** 费率条目原币。 */
  currency: 'usd' | 'cny';
}

export interface PairingOffer {
  v: 1;
  protocolVersion: 1;
  relay: string; // wss://relay.example.com/ws
  /** 全部候选中继（含主地址，多归）；缺省时手机端回退 [relay]。 */
  relays?: string[];
  hostId: string;
  invite: string; // 一次性邀请令牌，10 分钟
  expiresAt: number;
  hostName: string;
}

export interface RemoteResumeCursor {
  hostEpoch: string;
  seq: number;
}

export interface RemoteReplayEvent {
  method: string;
  params: unknown;
  sync?: RemoteSyncEnvelopeMeta;
}

export interface RemoteAuthResume {
  status: 'up-to-date' | 'replayed' | 'stale';
  hostEpoch: string;
  seq: number;
  events?: RemoteReplayEvent[];
}

export interface RemoteVisibilityResult {
  ok: true;
  hostEpoch: string;
  seq: number;
  dirtySessionIds: string[];
}

/** auth 成功响应载荷（deviceToken 仅 type='invite' 返回一次） */
export interface AuthResult {
  ok: true;
  protocolVersion: number;
  deviceId: string;
  deviceName: string;
  hostName: string;
  appVersion: string;
  deviceToken?: string;
  /** 桌面当前生效的全部中继候选（多归；手机端刷新地址切换列表）。 */
  relays?: string[];
  /** 1-RTT 游标增量恢复结果（旧桌面缺省）。 */
  resume?: RemoteAuthResume;
}

/** 单个内置局域网中继端点（多网卡按优先度排序）。 */
export interface LanRelayEndpoint {
  ip: string;
  iface?: string;
  url: string;
  pwaUrl: string;
  virtual?: boolean;
}

/** 内置局域网中继状态视图（设置页卡片数据源）。 */
export interface LanRelayView {
  enabled: boolean;
  running: boolean;
  /** 手机端应使用的 wss 地址（优先物理局域网 IPv4）；未运行/无局域网地址为 null。 */
  url: string | null;
  /** 手机浏览器打开内置 PWA 的 https 地址（优先物理局域网 IPv4）；未运行为 null/省略。 */
  pwaUrl?: string | null;
  /** 本机全部可用私网端点（物理网卡优先，虚拟网卡降权）。 */
  endpoints?: LanRelayEndpoint[];
  error?: string;
}

export type TailscaleRelayState =
  | 'disabled'
  | 'checking'
  | 'running'
  | 'not_installed'
  | 'not_running'
  | 'magicdns_disabled'
  | 'serve_disabled'
  | 'permission_denied'
  | 'error';

/** Tailscale Serve 免费加密通道状态视图（设置页卡片数据源）。 */
export interface TailscaleRelayView {
  enabled: boolean;
  running: boolean;
  state: TailscaleRelayState;
  /** 手机端 wss 地址（wss://<dnsName>:9191）；未就绪为 null。 */
  url: string | null;
  /** 手机浏览器打开 PWA 的 https 地址（https://<dnsName>:9191）；未就绪为 null。 */
  pwaUrl: string | null;
  /** 本机 Tailscale MagicDNS 域名（去尾点）。 */
  dnsName?: string;
  /** 若 Tailnet 尚未开启 Serve / HTTPS，CLI 返回的控制台开启链接。 */
  actionUrl?: string;
  /** true = 正在 120s 授权等待窗口内，网页批准后自动绿灯；省略/false = 已结束需重试。 */
  awaitingApproval?: boolean;
  error?: string;
}

/** 通用可扩展通道状态视图（未来新通道自动生成设置卡片，无需强耦合修改 RemoteStatusView 顶层字段）。 */
export interface RemoteRelayProviderView {
  id: string;
  kind: RelayTransportKind;
  /** 通道展示名（UI 兜底标签）。 */
  label?: string;
  /** 通道说明文案。 */
  hint?: string;
  enabled: boolean;
  running: boolean;
  state?: string;
  /** 手机端可用接入 wss 地址（首个）；未就绪为 null。 */
  url: string | null;
  /** 手机浏览器访问 PWA 的 https 地址（若有）。 */
  pwaUrl?: string | null;
  /** 需要用户在外部网页授权的链接（若有）。 */
  actionUrl?: string;
  error?: string;
  /** 通用卡片交互能力声明。 */
  capabilities?: {
    qr?: boolean;
    retry?: boolean;
  };
}

/** 单条 relay 出站连接（腿）的状态视图：多归时每条地址一腿。 */
export interface RemoteRelayLegView {
  url: string;
  /** 腿所属通道类型（由注册表提供，UI 直接消费、不再按端口号反推）。 */
  kind?: RelayTransportKind;
  /** 通道可读展示名（未来新通道可直接声明标签）。 */
  label?: string;
  connected: boolean;
  reconnectAttempt: number;
  lastError?: string;
}

/** desktop → renderer 的远程状态推送 / remote:get-status 返回体 */
export interface RemoteStatusView {
  enabled: boolean;
  /** 任一腿连通即 true（聚合在线）。 */
  connected: boolean;
  relayUrl: string;
  /** 已配置的额外中继地址（设置页列表数据源）。 */
  relayExtraUrls: string[];
  /** 每腿连接状态明细（含主地址腿）。 */
  relays: RemoteRelayLegView[];
  /** 内置局域网中继状态（设置页专卡）。 */
  lanRelay: LanRelayView;
  /** Tailscale Serve 加密通道状态（设置页专卡）。 */
  tailscaleRelay: TailscaleRelayView;
  /** 已注册的传输通道摘要列表（供扩展通道通用 UI 与诊断统一读取）。 */
  relayProviders?: RemoteRelayProviderView[];
  /** 是否存在任一可用于生成配对码的通道（主进程裁决单一真源）。 */
  canGeneratePairing?: boolean;
  hostId: string;
  /** hostSecret 是否已生成（渲染层据此启用「显示」按钮；值本身永不外发）。 */
  hostSecretPresent: boolean;
  devices: { deviceId: string; deviceName: string; pairedAt: number; lastSeenAt: number }[];
  /** 设备信任窗口（小时）。滑动过期：超过该时长未成功认证/活跃的 token 自动失效。 */
  deviceTrustHours: number;
  /** 手机端首选主题（dark 深色 | light 浅色纯白 | system 跟随系统）。 */
  mobileTheme?: 'dark' | 'light' | 'system';
  /** 手机端首选语言（zh 简体中文 | en English | auto 跟随系统/桌面）。 */
  mobileLanguage?: 'zh' | 'en' | 'auto';
  lastError?: string;
  protocolVersion: number;
  reconnectAttempt: number;
  safeStorageAvailable: boolean;
  /** 画面观测接管配置视图（设置页卡片数据源；口令本体/hash 永不外发）。 */
  screencastInput: RemoteScreencastInputView;
}

/** 远程接管配置视图（桌面设置页 + remoteScreencastInput* IPC 返回体）。 */
export interface RemoteScreencastInputView {
  /** 触控接管总开关。 */
  enabled: boolean;
  /** 已设置接管口令。 */
  pinSet: boolean;
  /** 放行有效期（分钟，固定窗口不滑动）。 */
  ttlMin: number;
  /** 日常浏览器接管档位。 */
  everyday: 'off' | 'pin';
  /** 桌面键鼠接管档位。 */
  computer: 'off' | 'pin';
  /** 当前持有有效放行的设备数（吊销按钮旁展示）。 */
  unlockedCount: number;
}

/** session.getTurnOutline 单条回合目录投影（全量历史轻量摘要，不含工具调用大报文）。 */
export interface RemoteTurnOutlineItem {
  id: string;
  turnIndex: number;
  msgIndex: number;
  question: string;
  imageOnly?: boolean;
  documentCount?: number;
  documentNames?: string[];
  heading?: string;
  snippet?: string;
}

/** session.getTurnOutline 返回体。 */
export interface RemoteTurnOutlineResult {
  totalMessages: number;
  items: RemoteTurnOutlineItem[];
}

// ── Wire 投影与跨端共享 RPC 载荷（mobile/src/rpc/protocol.ts 统一从此再导出）──

/** relay 控制帧（手机只关心 host 的生死）。 */
export interface RelayControlFrame {
  v: 1;
  relay: true;
  rpc: { jsonrpc: '2.0'; method: string; params: Record<string, unknown> };
}

export type Envelope = { v: 1; rpc: RpcResponse | RpcEvent | RpcRequest };

/** screencast.input 载荷：x/y 为帧像素坐标（桌面侧按帧元数据反算注入坐标）。 */
export interface RemoteScreencastInputRequest {
  sessionId: string;
  kind: 'click' | 'rightClick' | 'wheel' | 'key' | 'text';
  x?: number;
  y?: number;
  deltaX?: number;
  deltaY?: number;
  /** 滚轮方向口径：'dom' = 标准 DOM WheelEvent（正值向下/向右）；缺省兼容老手机口径。 */
  wheelMode?: 'dom';
  key?: string;
  text?: string;
}

export type RemoteSessionSummaryWire = Omit<SessionSummary, 'engine'> & { engine: string };

/** cron.railAct 响应：主进程权威的表态结果 + 表态后的本会话投影。 */
export interface CronRailActResult<TSession = RemoteSessionSummaryWire> extends SharedCronRailActResult {
  session: TSession;
}

/** session.create 响应：桌面直接回传新会话投影。 */
export interface SessionCreateResult<TSession = RemoteSessionSummaryWire> {
  sessionId: string;
  session?: TSession;
}

/** session.fork 响应：普通永久分支会话。 */
export interface ForkChatResult<TSession = RemoteSessionSummaryWire> {
  sessionId: string;
  session: TSession;
}

/** sidechat.promote 响应：将只读 Sidechat 转正为挂在原父会话下的正式分支（保留原 Sidechat）。 */
export type SidechatPromoteResult<TSession = RemoteSessionSummaryWire> = ForkChatResult<TSession>;

/** session.forkToEngine 响应：返回新会话投影与是否原地换引擎。 */
export interface SessionForkResult<TSession = RemoteSessionSummaryWire> {
  newSessionId: string;
  session?: TSession;
  inPlace?: boolean;
}

export type RemoteEngineSwitchHandover = EngineSwitchHandover;
export type RemoteEngineSwitchFit = EngineSwitchFit;
export type RemoteEngineSwitchPlan = EngineSwitchPlan;
export type RemoteSubagentApplyStatus = Omit<SubagentApplyStatus, 'engine'> & { engine: string };

export type RemoteWorkflowAgentView = WorkflowAgentView;
export type RemoteWorkflowPhaseView = WorkflowPhaseView;
/** 动态工作流聚合视图（桌面 WorkflowRunView 去内路径后的 wire 同构投影）。 */
export type RemoteWorkflowRunView = Omit<WorkflowRunView, 'transcriptDir'>;
/** session.workflowTranscript 返回 —— Workflow 子代理逐字转录（wire 投影）。 */
export type RemoteWorkflowAgentTranscript = Omit<WorkflowAgentTranscript, 'entries'> & {
  entries: RemoteTranscriptEntry[];
};

export type RemoteSkillProposalSaveRequest = SkillProposalSaveRequest;
export type RemoteSkillProposalTargetOutcome =
  | { target: SkillTargetId; status: 'projected'; method?: string }
  | { target: SkillTargetId; status: 'conflict'; path: string }
  | { target: SkillTargetId; status: 'error'; error: string };
export type RemoteSkillProposalSaveResult =
  | {
      ok: true;
      targets: RemoteSkillProposalTargetOutcome[];
      alreadySaved: boolean;
      inPlace?: {
        name: string;
        path: string;
        scope: 'project' | 'global';
        engine?: string;
      };
    }
  | {
      ok: false;
      code: string;
      error: string;
      targets?: RemoteSkillProposalTargetOutcome[];
    };
export type RemoteSkillProposalState = SkillProposalState;
export interface RemoteSkillProposalTargetInfo {
  kind: 'managed' | 'discovered';
  name: string;
  scope?: 'project' | 'global';
  engine?: string;
  path?: string;
}
export type RemoteSkillProposalConflictCode = SkillProposalConflictCode;
export type RemoteSkillProposalUnsupportedReason = SkillProposalUnsupportedReason;
export type RemoteSkillProposalItemStatus =
  | { index: number; state: 'ready'; target: RemoteSkillProposalTargetInfo; currentHash: string }
  | {
      index: number;
      state: 'saved';
      target: RemoteSkillProposalTargetInfo;
      currentHash: string;
      savedAt?: number;
    }
  | {
      index: number;
      state: 'drifted';
      target: RemoteSkillProposalTargetInfo;
      currentHash: string;
      savedAt: number;
      reason: 'content-changed';
    }
  | {
      index: number;
      state: 'conflict';
      code: RemoteSkillProposalConflictCode;
      message: string;
      target?: RemoteSkillProposalTargetInfo;
    }
  | {
      index: number;
      state: 'unsupported';
      reason: RemoteSkillProposalUnsupportedReason;
      message: string;
    }
  | { index: number; state: 'unknown'; message: string };
export type RemoteSkillProposalStatusRequest = SkillProposalStatusRequest;
export type RemoteSkillProposalStatusResult =
  | { ok: true; items: RemoteSkillProposalItemStatus[] }
  | { ok: false; code: string; error: string; items?: RemoteSkillProposalItemStatus[] };

export type RemoteCodeSelection = CodeSelection;
export type RemoteTerminalSelection = TerminalSelection;
export type RemoteAnnotationSelection = Omit<AnnotationSelection, 'attachmentPaths' | 'recording' | 'evidence'>;
export type RemoteChatSelection =
  | RemoteCodeSelection
  | RemoteTerminalSelection
  | RemoteAnnotationSelection
  | RaceArtifactSelection;

export type RemoteGoalView = GoalInfo;
export type RemoteTowerInboxMessage = TowerInboxMessage;
export type RemoteTowerInboxView = TowerInboxView;

export interface RemoteFsExistsResult {
  exists: boolean;
}

export interface WebPushStatus {
  registered: boolean;
}

export interface SessionLocateResult {
  found: boolean;
  reason?: 'archived' | 'race' | 'sidechat';
}

export interface PublicEngineDefaults {
  modelId?: string;
  effort?: string;
  systemPrompt?: string;
  agentPreset?: string;
}

export interface PublicSTTSettingsPatch {
  enabled?: boolean;
  provider?: STTProviderType;
  languageCodes?: string[];
  customVocabulary?: string[];
  vertex?: {
    projectId?: string;
    location?: string;
    clientEmail?: string;
    privateKey?: string;
    serviceAccountJson?: string;
  };
  tencentAsr?: {
    secretId?: string;
    secretKey?: string;
    appId?: string;
    engineModelType?: string;
    hotwordId?: string;
  };
}

export interface PublicRaceSettingsPatch {
  enableRacerC?: boolean;
  defaultPreJudgeMode?: RemoteRaceDefaults['defaultPreJudgeMode'];
  defaultDesignateStrategy?: RemoteRaceDefaults['defaultDesignateStrategy'] | null;
  defaultMaxRepairRounds?: RaceMaxRepairRounds;
  roles?: Partial<Record<keyof RemoteRaceDefaults['roles'], Partial<RemoteRaceRoleDefault>>>;
}

export type PublicSettingsPatch = Partial<
  Omit<
    PublicSettings,
    | 'perfLogEnabled'
    | 'engineOrder'
    | 'notifications'
    | 'vision'
    | 'browserUse'
    | 'engineDefaults'
    | 'antigravityWarmup'
    | 'stt'
    | 'errorRetry'
    | 'workspaces'
    | 'screencast'
    | 'deviceMonitor'
    | HiddenModelField
    | 'usageGrouping'
    | 'race'
    | 'xagent'
    | 'sessionLink'
    | 'composerLayout'
  >
> & HiddenModelsDeltaPatch & {
  engineOrder?: string[];
  race?: PublicRaceSettingsPatch;
  errorRetry?: Partial<{ enabled: boolean; maxAttempts: number; rateLimitPolicy: ErrorRetryRateLimitPolicy }>;
  notifications?: Partial<PublicSettings['notifications']>;
  browserUse?: Partial<PublicSettings['browserUse']>;
  engineDefaults?: Partial<Record<string, Partial<PublicEngineDefaults>>>;
  stt?: PublicSTTSettingsPatch;
  deviceMonitor?: Partial<DeviceMonitorSettings>;
  antigravityWarmup?: import('./antigravityWarmup').AntigravityWarmupSettingsPatch;
  xagent?: Partial<XAgentSettings>;
  sessionLink?: Partial<SessionLinkSettings>;
  /** 按设备/引擎/动作增量；引擎或动作 null = 清除对应覆盖。 */
  composerLayout?: ComposerLayoutPatch;
};

export interface DeviceTransferCode {
  v: 1;
  relay: string;
  relays?: string[];
  hostId: string;
  ticket: string;
  expiresAt: number;
}

export type SessionExportFormat = 'markdown' | 'json' | 'text';

export interface SessionExportDataRequest {
  sessionId: string;
  format?: SessionExportFormat;
  includeThinking?: boolean;
  includeTools?: boolean;
}

export interface SessionExportDataResult {
  content: string;
  fileName: string;
  size: number;
  format: SessionExportFormat;
  defaultHostDir: string;
  messageCount: number;
  totalTurns: number;
}

export interface SessionExportToHostRequest {
  sessionId: string;
  targetDir: string;
  fileName: string;
  content: string;
}

export interface SessionExportToHostResult {
  ok: boolean;
  path?: string;
  bytes?: number;
}

export type RemoteLogEntry = RendererLogPayload;

export interface RemoteStreamSnapshot {
  turnId: number;
  text: string;
  /** 活跃思考段在主进程落盘消息中的权威 id（存在时手机端复用同 id，避免 refetch 替换重挂）。 */
  messageId?: string;
}

export interface RemoteRaceLaneSubscribeResult {
  ok: true;
  sessionId: string | null;
  stream?: RemoteStreamSnapshot;
  thinking?: RemoteStreamSnapshot;
}

export interface RemoteBootVerdict extends BootVerdict {
  bootId: string;
  lastMark?: string;
  lastMarkAt?: number;
  navType?: string;
  mode?: string;
  buildAt?: string;
  hash?: string;
  startedAt?: number;
  endedAt?: number;
  reachedAuthOk?: boolean;
  errors?: { scope: string; name?: string; message: string }[];
}
