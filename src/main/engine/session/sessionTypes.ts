import { stat as statAsync } from 'node:fs/promises';
import type { Stats } from 'node:fs';

import type {
  AppSettings,
  EngineEvent,
  EngineId,
  EngineSwitchHandoverMode,
  SessionMeta,
  SubagentTranscriptEntry,
} from '@shared/types';
import { L } from '../../i18n';
import { stripMetaForBroadcast, metaNeedsBroadcastStrip } from '../../tower/towerMigration';
import { asCommandCatalogAware, type FacetedEngineAdapter } from '../EngineAdapter';
import type { BackgroundTaskRegistry } from '../backgroundTaskRegistry';
import type { MessageStartupFacts } from '../messageStore';

/** dsh 子代理转录的快照消息窗口（见 dshTranscript 读取口径）。 */
export const DSH_TRANSCRIPT_MAX_MESSAGES = 500;
/** dsh 转录下发的条目上限（与 claude 侧 `TAIL_ENTRIES` 同口径）。 */
export const DSH_TRANSCRIPT_TAIL_ENTRIES = 400;

/** 挂起 → 立刻重 spawn 的串行等待上限：超时兜底放行，绝不把发送悬挂住。 */
export const ADAPTER_DISPOSE_WAIT_MS = 10_000;

/** 首条手输 `/命令` 复核等「首次命令目录落地」的上限（ms；U1T-1 收口，契约 203）。 */
export const COMMAND_CATALOG_READY_CAP_MS = 1_500;

/** 完整历史缓存的目标上限（只服务当前打开的大窗/抽屉）。 */
export const SUBAGENT_TRANSCRIPT_CACHE_MAX = 8;

export interface LiveSession {
  meta: SessionMeta;
  adapter: FacetedEngineAdapter | undefined;
  /** **运行时世代号**（可选，缺省 0）：唯一推进点 = `close()`。 */
  runtimeGen?: number;
  /** **适配器事件世代号**（缺省 0）：sink 在适配器构造时捕获本值，`onEngineEvent` 在入口比对。 */
  adapterEpoch: number;
  /** **用户主动销毁标记**（close/delete 置位，下一次真正 spawn 清除）。 */
  closedByUser?: boolean;
  /** **已退役（预期消亡）的事件世代**。 */
  retiredEpochs?: Set<number>;
  /** 后台启动中的 promise — prompt 等路径据此汇合，避免重复 spawn。 */
  starting?: Promise<void>;
  /** 用户 setModel 在途的期望模型 — 启动完成回推的快照不得覆盖它。 */
  desiredModel?: string;
  /** `adapter.start()` 在途锁定的事件世代：start 成功后再冲刷缓冲的 models/thinking，start 抛错则直接丢弃，防止握手默认模型在 setModel 失败前篡改 meta.modelId 与 UI。 */
  deferStartModelsEpoch?: number;
  pendingStartModelsUpdate?: Extract<EngineEvent, { type: 'models.update' }>;
  pendingStartThinkingUpdate?: Extract<EngineEvent, { type: 'thinking.update' }>;
  /** adapter 最近一次真实使用时间（spawn/prompt/事件），空闲 LRU 淘汰依据。 */
  adapterLastUsedAt: number;
  /** 引擎后台任务账本快照（background.status 镜像）。 */
  bgAlive: number;
  bgPending: number;
  /** 跨引擎后台任务台账（`background.task.*` 事件写入）。 */
  bgTasks?: BackgroundTaskRegistry;
  /** 同一模型连续失败次数：防止无效 slug 无限重试 spawn。 */
  modelFailureCount?: Map<string, number>;
}

/** 每会话最近一次 error 事件（turn.ended(error) 时作为重试判定输入）。 */
export interface TurnErrorEntry {
  turnId: number;
  source: 'client' | 'engine' | 'provider';
  message: string;
  status?: number;
  quotaExhausted?: boolean;
  code?: string;
  transient?: boolean;
  retryText?: string;
  retryDisplayText?: string;
  retryMaxAttempts?: number;
  retryDelayMs?: number;
  explicitRetryDelayMs?: number;
  retryReason?: 'rate-limit' | 'transient';
}

/** task 卡子代理完整历史的增量缓存条目。 */
export interface SubagentTranscriptCacheEntry {
  fromByte: number;
  nextSeq: number;
  entries: SubagentTranscriptEntry[];
  taskPrompt?: string;
  nextByte?: number;
  source: 'file' | 'rpc-fallback';
  sessionFile?: string;
  cursor?: unknown;
  wave?: number;
}

/** 切引擎交接的**瞬时回执**：forkToEngineInner 写入，首条 prompt 投递成功即清。 */
export interface EngineHandoverReceipt {
  mode: EngineSwitchHandoverMode;
  turns: number;
  droppedTurns: number;
  truncated: boolean;
  seedChars: number;
  native: boolean;
  nativeStats?: { toolCalls: number; images: number; imagesSkipped: number };
  keptToolOutputs?: number;
  droppedToolOutputs?: number;
  keptSubagentOutputs?: number;
}

/** 会话工作目录缺失（被删除/重命名/盘符离线）时 spawn 前的类型化错误。 */
export class WorkspaceMissingError extends Error {
  constructor(
    readonly cwd: string,
    readonly reason: 'missing' | 'file',
  ) {
    super(
      reason === 'file'
        ? L(
            `工作目录路径被文件占用（不是文件夹）：${cwd}`,
            `Working directory path is occupied by a file (not a folder): ${cwd}`,
          )
        : L(
            `工作目录不存在（可能已删除或移动）：${cwd}`,
            `Working directory does not exist (deleted or moved?): ${cwd}`,
          ),
    );
    this.name = 'WorkspaceMissingError';
  }
}

/** 上限计时器（`awaitFirstCommandCatalog` 的兜底；unref 不拖住进程退出）。 */
function commandCatalogReadyCap(): Promise<void> {
  return new Promise<void>((resolve) => {
    const t = setTimeout(resolve, COMMAND_CATALOG_READY_CAP_MS);
    if (typeof t.unref === 'function') t.unref();
  });
}

/** 等首次命令目录落地（U1T-1 收口，契约 203）—— 首条手输 `/命令` 的复核闸门。 */
export async function awaitFirstCommandCatalog(
  ensureRuntime: Promise<void>,
  s: Pick<LiveSession, 'adapter'>,
): Promise<void> {
  try {
    await ensureRuntime;
  } catch {
    return;
  }
  const ready = asCommandCatalogAware(s.adapter)?.commandsReady;
  if (!ready) return;
  await Promise.race([ready, commandCatalogReadyCap()]);
}

/** spawn 前的工作目录预检（会话级、全引擎统一闸口）。 */
export async function assertSpawnCwd(cwd: string): Promise<void> {
  let st: Stats;
  try {
    st = await statAsync(cwd);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new WorkspaceMissingError(cwd, 'missing');
    return;
  }
  if (!st.isDirectory()) throw new WorkspaceMissingError(cwd, 'file');
}

/** 会话 meta 的**广播**投影：剥掉 contextSeed 与协议级交接待注入标记，并过滤内部 XAgent 子会话。 */
export function projectMetasForBroadcast(metas: SessionMeta[]): SessionMeta[] {
  return metas
    .filter((m) => m.derivedKind !== 'xagent')
    .map((m) => (metaNeedsBroadcastStrip(m) ? stripMetaForBroadcast(m) : m));
}

export interface EngineManagerSharedDeps {
  getSettings: () => AppSettings;
  userDataDir: string;
}

export type EngineIdKeyed = EngineId;

/** 渲染端广播目标结构契约（结构化兼容 Electron WebContents，隔离 electron 包依赖）。 */
export interface RenderTarget {
  isDestroyed(): boolean;
  send(channel: string, ...args: unknown[]): void;
}

/** 捕获 `adapter.start()` 在途的 `models.update` / `thinking.update` 事件；若命中当前锁定世代则缓冲并合并非空目录，待 start 成功后统一冲刷。 */
export function captureDeferredStartEvent(
  live: LiveSession | undefined,
  event: EngineEvent,
  adapterEpoch?: number,
): boolean {
  if (!live || live.deferStartModelsEpoch === undefined) return false;
  const effectiveEpoch = adapterEpoch ?? (live.adapterEpoch ?? 0);
  if (effectiveEpoch !== live.deferStartModelsEpoch) return false;
  if (event.type === 'models.update') {
    const prev = live.pendingStartModelsUpdate;
    const catalog = event.catalog ?? prev?.catalog;
    live.pendingStartModelsUpdate = {
      ...event,
      available: event.available.length ? event.available : (prev?.available ?? []),
      ...(catalog === undefined ? {} : { catalog }),
    };
    return true;
  }
  if (event.type === 'thinking.update') {
    live.pendingStartThinkingUpdate = event;
    return true;
  }
  return false;
}

export interface SessionManagerClock {
  now(): number;
  setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout;
}

export interface AdapterFactoryContext {
  meta: SessionMeta;
  sink: (event: EngineEvent) => void;
  resumeSessionId?: string;
  startupFacts?: MessageStartupFacts;
  adapterEpoch: number;
}

export interface SessionManagerOptions {
  adapterFactory?: (
    engine: EngineId,
    sessionId: string,
    ctx: AdapterFactoryContext,
  ) => FacetedEngineAdapter | Promise<FacetedEngineAdapter>;
  clock?: SessionManagerClock;
  idGenerator?: () => string;
}
