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

interface DirChannel {
  /** sessionID → listeners（同一会话可能有多个订阅方）。 */
  listeners: Map<string, Set<Listener>>;
  /** 目录级监听者（收全部事件，含全局事件）。 */
  dirListeners: Set<DirListener>;
  abort: AbortController | undefined;
  running: boolean;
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
      ch = { listeners: new Map(), dirListeners: new Set(), abort: undefined, running: false };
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
    let evt: OpencodeSseEvent;
    try {
      evt = JSON.parse(data) as OpencodeSseEvent;
    } catch {
      // SSE data 帧解不动 = server 版本换了输出格式，留账后丢弃。
      compatAudit.record('opencode', 'parse-error', 'sse-malformed-json', data);
      return;
    }
    if (!evt || typeof evt.type !== 'string') return;

    // 目录级监听者先收（含全局事件）—— 目录刷新不能依赖会话键。
    for (const fn of [...ch.dirListeners]) {
      try {
        fn(evt);
      } catch (err) {
        log.error('host.opencode', 'event hub dir-listener error', undefined, err);
      }
    }

    const sessionID = sessionIdOf(evt);
    if (!sessionID) return; // 全局事件：已交给目录级监听者，不属任何会话
    const set = ch.listeners.get(sessionID);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn(evt);
      } catch (err) {
        log.error('host.opencode', 'event hub listener error', undefined, err);
      }
    }
  }
}
