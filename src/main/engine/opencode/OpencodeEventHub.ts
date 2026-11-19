/**
 * OpencodeEventHub — 共享 SSE 事件枢纽（**v2 信封**）。
 *
 * 每个 directory 一条上游 `/api/event` 连接（opencode 的 event 是 directory
 * 级全流），按事件里的会话键分发到各 adapter 的 listener。
 *
 * **v1→v2 信封变更（探针 v2.0.20 原始帧实测）**：
 *   v1: `{ type, properties: { sessionID, … } }`
 *   v2: `{ id, created, type, data: { sessionID, … }, location?, durable? }`
 * 会话键从 `properties.sessionID` 搬到 **`data.sessionID`**。这不是可选兼容项：
 * 旧写法在 v2 上恒 undefined，**全部事件会被静默丢弃**（回合挂到看门狗超时）。
 *
 * 事件按是否携带 `data.sessionID` 分两类（118 个事件类型实测分类）：
 *   · **会话事件**（69 个，如 session.text.delta / session.tool.success）→ 按 id 派发；
 *   · **全局事件**（49 个，如 agent.updated / vcs.branch.updated / server.connected）
 *     → 无会话键，**不丢弃**，交给目录级监听者（模型/命令/agent 目录刷新需要它们）。
 *     v1 在这里是无条件丢弃，v2 必须放宽 —— 否则目录刷新永远不触发。
 *
 * 重连：250ms 退避 + 20s stall 超时。仅在 host 仍在跑时重连 —— host
 * 进程退出由 host.onExit 通知 adapter，hub 不负责懒重启 server。
 */

import { compatAudit } from '../compatAudit';
import { log } from '../../log/logger';
import type { OpencodeServerHost } from './OpencodeServerHost';
import { opencodeFetch } from './opencodeHttp';
import { OC_V2_ROUTES } from './opencodeProtocol';
import { parseOpencodeSsePayload } from './dialect/wireParse';

/** v2 事件信封（会话键在 `data.sessionID`，全局事件无该字段）。 */
export interface OpencodeSseEvent {
  /** 事件 id（`evt_…`）——v2 新增，可用于去重/续传。 */
  id?: string;
  type: string;
  /** 事件创建时间（epoch ms）——v2 新增。 */
  created?: number;
  data: Record<string, unknown>;
  /** 事件所属 location（全局事件也带）。 */
  location?: { directory?: string };
  /** durable 事件的重放坐标（aggregateID/seq/version）。 */
  durable?: { aggregateID: string; seq: number; version: number };
}

type Listener = (evt: OpencodeSseEvent) => void;
/** 目录级监听者：收**全部**事件（含无会话键的全局事件，v2 目录刷新依赖它）。 */
type DirListener = (evt: OpencodeSseEvent) => void;

const STALL_TIMEOUT_MS = 20_000;
const RECONNECT_DELAY_MS = 250;

/**
 * 从 v2 信封里取会话键（v1 的 `properties.sessionID` 已不存在）。
 *
 * **`data.form.sessionID` 回落（2026-10-01 真机实证）**：v2 的 `form.created` 把会话键
 * 嵌在载荷里，顶层**没有** `sessionID` ——
 *   `data = { form: { id, sessionID, … } }`（真机抓帧：`Object.keys(data) === ['form']`，
 *   `data.sessionID === undefined`，`data.form.sessionID === 'ses_…'`）。
 * 只读顶层的后果不是「少一条事件」，而是**整条提问链路失效**：本函数返回 undefined →
 * 派发处判为「全局事件」→ 只投给目录级监听者 → 适配器 `case 'form.created'`（负责弹
 * 模型提问卡 / 无人值守自动取消）**永不执行**，模型提问永不弹窗、回合一直挂到 30 分钟
 * 看门狗才收尾。故这里必须回落进载荷取会话键。
 */
export function sessionIdOf(evt: OpencodeSseEvent): string | undefined {
  const d = evt.data as { sessionID?: unknown; form?: { sessionID?: unknown } } | undefined;
  const v = d?.sessionID ?? d?.form?.sessionID;
  return typeof v === 'string' && v ? v : undefined;
}

/**
 * 去重台账上限（每个 directory 一份）：
 *   · durable 按 `aggregateID + version + seq` 三元组精确记账；
 *   · 无有效 durable 的事件按 `id` 记账。
 * 两张表都是有界 LRU，超过上限淘汰最久未使用的键。
 */
export const MAX_DEDUP_DURABLE_KEYS = 8192;
export const MAX_DEDUP_EVENT_IDS = 4096;

const DEDUP_KEY_SEP = '\u0000';

/**
 * durable 判重键：`aggregateID\0version\0seq`。
 *
 * **不能按 aggregate 记高水位**：真实 opencode v2.2.6 的 `durable.version` 是
 * schema 代际常量、`seq` 是 aggregate 序列，两者拼成的坐标才是事件身份。
 * 高水位会把 `(agg,V2,10) → (agg,V1,1) 重放` 之后的记账改写成 V1，于是
 * `(agg,V2,10)` 再来一次会被当成新坐标放行。精确元组只认「这个坐标投递过」，
 * 旧代际重放不会反写新代际的记账。
 *
 * 字段缺失/非法（空 aggregateID、非整数或负的 seq/version）→ 返回 undefined，
 * 由调用方回落到 `id` 判重。
 */
function durableKey(evt: OpencodeSseEvent): string | undefined {
  const d = evt.durable;
  if (!d) return undefined;
  if (typeof d.aggregateID !== 'string' || !d.aggregateID) return undefined;
  if (typeof d.seq !== 'number' || !Number.isInteger(d.seq) || d.seq < 0) return undefined;
  if (typeof d.version !== 'number' || !Number.isInteger(d.version) || d.version < 0) return undefined;
  return `${d.aggregateID}${DEDUP_KEY_SEP}${d.version}${DEDUP_KEY_SEP}${d.seq}`;
}

/** 可参与 `id` 判重的非空事件 id（空串不记账）。 */
function eventIdOf(evt: OpencodeSseEvent): string | undefined {
  return typeof evt.id === 'string' && evt.id.length > 0 ? evt.id : undefined;
}

/**
 * dispatch 入口去重台账（**每个 directory 一份**，跨断线重连保留）。
 *
 * 判重口径：
 *   · 有合法 `durable` → 按精确三元组查存在性（不同 version/seq 是不同坐标）；
 *   · durable 缺失/非法 → 回落 `id` 精确判重；
 *   · id 为空串或两者都不可用 → **不参与去重**（无锚点帧保持原样重复投递）；
 *   · durable 与 id 并存 → 判重**只看 durable**。首投投递完成后两者都记账：
 *     同 id 但丢了 durable 的重放仍能兜住，而换了 durable 坐标的同 id 帧不会被
 *     id 误杀。
 *
 * 两张表都是有界 LRU：命中与记账都 `delete + set` 刷新次序 —— 命中不刷新会让
 * 热点键被后续无关事件过早淘汰，重放再次放行。
 *
 * 判重与记账分离：`isDuplicate` 只在入口判，`remember` 必须等 dir/session 两组
 * listener 都投递完再调用 —— 先记账会把后投递的那组挡掉，首投就成了「半投递」。
 */
class EventDeduper {
  private readonly durableKeys = new Map<string, true>();
  private readonly seenIds = new Map<string, true>();

  isDuplicate(evt: OpencodeSseEvent): boolean {
    const dk = durableKey(evt);
    if (dk !== undefined) return this.hit(this.durableKeys, dk, MAX_DEDUP_DURABLE_KEYS);
    const id = eventIdOf(evt);
    return id !== undefined && this.hit(this.seenIds, id, MAX_DEDUP_EVENT_IDS);
  }

  remember(evt: OpencodeSseEvent): void {
    const dk = durableKey(evt);
    if (dk !== undefined) this.touch(this.durableKeys, dk, MAX_DEDUP_DURABLE_KEYS);
    const id = eventIdOf(evt);
    if (id !== undefined) this.touch(this.seenIds, id, MAX_DEDUP_EVENT_IDS);
  }

  /** 命中即刷新 LRU 次序（重放帧也保持热点，避免被无关事件挤出后再次放行）。 */
  private hit(map: Map<string, true>, key: string, max: number): boolean {
    if (!map.has(key)) return false;
    this.touch(map, key, max);
    return true;
  }

  private touch(map: Map<string, true>, key: string, max: number): void {
    map.delete(key);
    map.set(key, true);
    this.trim(map, max);
  }

  private trim(map: Map<string, true>, max: number): void {
    while (map.size > max) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) return;
      map.delete(oldest);
    }
  }
}

interface DirChannel {
  /** sessionID → listeners（同一会话可能有多个订阅方）。 */
  listeners: Map<string, Set<Listener>>;
  /** 目录级监听者（收全部事件，含全局事件）。 */
  dirListeners: Set<DirListener>;
  abort: AbortController | undefined;
  running: boolean;
  /** dispatch 入口去重台账（同一 directory 的上游流，跨重连保留）。 */
  dedup: EventDeduper;
}

export class OpencodeEventHub {
  private readonly channels = new Map<string, DirChannel>();

  constructor(private readonly host: OpencodeServerHost) {
    // server 进程更替 → 掐断全部旧连接（adapter 重订阅时按新代次重连）。
    host.onExit(() => {
      for (const ch of this.channels.values()) ch.abort?.abort();
    });
  }

  /** 订阅某 directory 下指定 engine sessionID 的事件流；返回退订函数。 */
  subscribe(directory: string, sessionID: string, fn: Listener): () => void {
    const ch = this.channel(directory);
    let set = ch.listeners.get(sessionID);
    if (!set) {
      set = new Set();
      ch.listeners.set(sessionID, set);
    }
    set.add(fn);
    if (!ch.running) void this.runChannel(directory, ch);
    return () => {
      set!.delete(fn);
      if (set!.size === 0) ch.listeners.delete(sessionID);
      this.reapIfIdle(directory, ch);
    };
  }

  /**
   * 订阅某 directory 的**全流**（含无会话键的全局事件）；返回退订函数。
   *
   * 为什么需要：v2 的目录刷新（`agent.updated` / `command.updated` /
   * `skill.updated` / `model.updated` / `vcs.branch.updated` …）**不带会话键**，
   * 走不了按会话派发；这些正是 `commands.update` / `models.update` 的数据源。
   */
  subscribeDirectory(directory: string, fn: DirListener): () => void {
    const ch = this.channel(directory);
    ch.dirListeners.add(fn);
    if (!ch.running) void this.runChannel(directory, ch);
    return () => {
      ch.dirListeners.delete(fn);
      this.reapIfIdle(directory, ch);
    };
  }

  private channel(directory: string): DirChannel {
    let ch = this.channels.get(directory);
    if (!ch) {
      ch = {
        listeners: new Map(),
        dirListeners: new Set(),
        abort: undefined,
        running: false,
        dedup: new EventDeduper(),
      };
      this.channels.set(directory, ch);
    }
    return ch;
  }

  private reapIfIdle(directory: string, ch: DirChannel): void {
    if (ch.listeners.size === 0 && ch.dirListeners.size === 0) {
      ch.abort?.abort(); // 引用计数归零 → 关连接
      this.channels.delete(directory);
    }
  }

  /** 单 directory 的连接循环：断线重连直到无订阅者或 server 不在跑。 */
  private async runChannel(directory: string, ch: DirChannel): Promise<void> {
    ch.running = true;
    try {
      while (ch.listeners.size > 0 || ch.dirListeners.size > 0) {
        if (!this.host.running) return; // server 挂了 — 等 adapter 走懒重启路径重订阅
        const abort = new AbortController();
        ch.abort = abort;
        try {
          await this.readStream(directory, ch, abort);
        } catch {
          /* 断线 → 退避重连 */
        }
        if (ch.listeners.size === 0 && ch.dirListeners.size === 0) return;
        await new Promise((r) => setTimeout(r, RECONNECT_DELAY_MS));
      }
    } finally {
      ch.running = false;
      if (ch.listeners.size === 0 && ch.dirListeners.size === 0) this.channels.delete(directory);
    }
  }

  private async readStream(directory: string, ch: DirChannel, abort: AbortController): Promise<void> {
    const res = await opencodeFetch(`${this.host.url}${OC_V2_ROUTES.event}`, {
      headers: {
        Accept: 'text/event-stream',
        'Cache-Control': 'no-cache',
        ...this.host.headers(directory),
      },
      signal: abort.signal,
    });
    if (!res.ok || !res.body) throw new Error(`SSE ${OC_V2_ROUTES.event} → ${res.status}`);

    // stall 看门狗：超过 20s 无任何数据（v2 心跳为 `: heartbeat` 注释帧）判定僵死。
    let stallTimer: NodeJS.Timeout | undefined;
    const resetStall = (): void => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => abort.abort(), STALL_TIMEOUT_MS);
    };
    resetStall();

    try {
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        resetStall();
        buf += dec.decode(value, { stream: true }).replace(/\r\n/g, '\n');
        let idx: number;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          this.dispatch(ch, block);
        }
      }
    } finally {
      if (stallTimer) clearTimeout(stallTimer);
    }
  }

  private dispatch(ch: DirChannel, block: string): void {
    // 纯注释帧（v2 心跳 `: heartbeat`）无 data 行，直接跳过、不计入审计。
    const data = block
      .split('\n')
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trim())
      .join('');
    if (!data) return;
    let evt: OpencodeSseEvent | undefined;
    try {
      evt = parseOpencodeSsePayload(data);
    } catch {
      // SSE data 帧解不动 = server 版本换了输出格式，留账后丢弃。
      compatAudit.record('opencode', 'parse-error', 'sse-malformed-json', data);
      return;
    }
    if (!evt || typeof evt.type !== 'string') return;

    // 重放去重（SSE 重连/服务端补档可能重复投递同一帧）。
    if (ch.dedup.isDuplicate(evt)) {
      log.debug('host.opencode', 'duplicate sse event dropped', {
        type: evt.type,
        id: evt.id,
        durable: evt.durable,
      });
      return;
    }

    // 目录级监听者先收（含全局事件）—— 目录刷新不能依赖会话键。
    for (const fn of [...ch.dirListeners]) {
      try {
        fn(evt);
      } catch (err) {
        log.error('host.opencode', 'event hub dir-listener error', undefined, err);
      }
    }

    // 全局事件（无会话键）到此为止，但同样要记账：重放时目录级也只收一次。
    const sessionID = sessionIdOf(evt);
    if (sessionID) {
      const set = ch.listeners.get(sessionID);
      if (set) {
        for (const fn of [...set]) {
          try {
            fn(evt);
          } catch (err) {
            log.error('host.opencode', 'event hub listener error', undefined, err);
          }
        }
      }
    }

    // 两组 listener 都投递完才记账：保证 dir 与 session 各收一次首投。
    ch.dedup.remember(evt);
  }
}
