/**
 * messageStore — 会话消息的**主进程权威存储**：内存数组 + 追加 journal + 降频快照。
 *
 * 为什么存在（2026-09-20 实测事故）：消息持久化此前由渲染层承担——引擎事件经主进程
 * 转发给渲染层，渲染层折叠后每 400ms~2s 把全量数组（大会话 18MB 量级）过 IPC 回传
 * 主进程全量写盘。渲染层一次卡顿/冻结/崩溃，落盘即停摆：引擎与主进程完全健康，
 * 磁盘却停在流式中间快照，手机端轮询读到的就是「截断」。本模块把权威移到主进程：
 * 引擎事件在主进程侧即折叠落库，渲染层只是视图，它的健康状况从此与数据安全无关。
 *
 * 存储模型（每会话两个文件，均在 userData/messages/ 下）：
 *  - `<id>.json`：全量快照（格式与旧版逐字节兼容，所有存量消费方零迁移）；
 *  - `<id>.journal.jsonl`：追加操作日志（一行一个 MessageOp）。
 *
 * 不变量与红线：
 *  1. **未驻留 ⇒ 磁盘快照完整**：淘汰内存前必先快照——磁盘直读方（全局搜索等）
 *     只需看 .json，永远不用追 journal。
 *  2. **快照先于截断**：快照原子写（tmp+rename）完成后才重置 journal，顺序反了
 *     崩溃时 journal 已清而快照是旧的 = 丢数据。
 *  3. **journal 全序可重放**：ops 由 diffMessages 推导（防重排红线在内），加载时
 *     逐行解析、停在首个坏行（容忍崩溃残行）并留证（retainCorruptCopy）。
 *  4. 写路径全部经按会话串行的写链，journal append 与快照永不交错。
 */

import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { appendFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { foldMessages, type FoldCtx } from '@shared/messageFold';
import { applyOps, applyOpsTolerant, diffMessages, messagesDigest, type MessageOp } from '@shared/messageOps';
import type { EngineEvent, UnifiedMessage } from '@shared/types';

import { log } from '../log/logger';
import { retainCorruptCopy, writeFileAtomic } from '../util/atomicFile';

/** journal 攒批冲刷间隔（流式期的崩溃丢失窗口上限）。 */
const JOURNAL_FLUSH_MS = 250;
/** 快照触发阈值：journal 未快照部分超过该体量即压缩（防长回合 journal 无限增长）。 */
const SNAPSHOT_OPS_THRESHOLD = 2000;
const SNAPSHOT_BYTES_THRESHOLD = 1 * 1024 * 1024;

interface SessionState {
  messages: UnifiedMessage[];
  /** 修订号：每次变更 +1（缓存失效与对账的单调键）。 */
  rev: number;
  /** 内容最后变更的墙钟时间（用量聚合按时间短路等消费方用——不能把 rev 当时间用）。 */
  lastMutatedAt: number;
  /** 有未落入快照的变更（journal 里还有有效内容）。 */
  dirty: boolean;
  /** 已产生但尚未写进 journal 文件的 ops。 */
  pendingOps: MessageOp[];
  /** 自上次快照以来 journal 累计的 op 数与估算字节（阈值压缩用）。 */
  journalOps: number;
  journalBytes: number;
  flushTimer?: ReturnType<typeof setTimeout>;
  /** 按会话串行的写链：journal append 与 snapshot 统一排队，保证顺序。 */
  chain: Promise<void>;
}

/** 加载期整理钩子（孤儿 streaming 收敛、碎段合并等），由 SessionManager 注入；
 *  读路径不再回写磁盘——整理结果标 dirty，随下次快照落地。 */
export type MessageLoadReconcile = (messages: UnifiedMessage[], sessionId: string) => UnifiedMessage[];

export class MessageStore {
  constructor(
    private readonly dir: () => string,
    private readonly reconcile?: MessageLoadReconcile,
  ) {}

  private readonly states = new Map<string, SessionState>();

  // ------------------------------------------------------------ 读取

  /** 会话消息（懒加载；返回副本，调用方不得据引用修改内部状态）。 */
  get(sessionId: string): UnifiedMessage[] {
    return this.state(sessionId).messages.slice();
  }

  revOf(sessionId: string): number {
    return this.state(sessionId).rev;
  }

  /** 内容最后变更的墙钟时间（驻留会话的 mtime 等价物）。 */
  mutatedAtOf(sessionId: string): number {
    return this.state(sessionId).lastMutatedAt;
  }

  /** 轻量对账摘要（count:lastId:totalChars）：委托 @shared/messageOps
   *  单一真源（渲染层视图对账用同一实现，防口径分叉）。 */
  digestOf(sessionId: string): string {
    return messagesDigest(this.state(sessionId).messages);
  }

  /** 是否已在内存（SessionManager 的淘汰/统计判定用）。 */
  isResident(sessionId: string): boolean {
    return this.states.has(sessionId);
  }

  // ------------------------------------------------------------ 折叠与直写

  /** 折叠一条事件进权威数组，返回产出的 ops（供随事件下发渲染层视图）。 */
  fold(sessionId: string, event: EngineEvent, ctx?: FoldCtx): MessageOp[] {
    const st = this.state(sessionId);
    const next = foldMessages(st.messages, event, ctx);
    if (next === st.messages) return [];
    const ops = diffMessages(st.messages, next);
    st.messages = next;
    st.rev += 1;
    st.lastMutatedAt = Date.now();
    this.queueJournal(sessionId, st, ops);
    return ops;
  }

  /** 直写：尾部追加一条消息（系统公告、用户消息、赛马结果卡等）。
   *  **按 id 幂等**：同 id 已存在 = 原位替换（announceUser 回显与 prompt 落库
   *  双通道以同一 messageId 到达是合法形态），绝不重复入列。 */
  append(sessionId: string, msg: UnifiedMessage): void {
    const st = this.state(sessionId);
    const existing = st.messages.findIndex((m) => m.id === msg.id);
    if (existing >= 0) {
      if (st.messages[existing] === msg) return;
      const arr = st.messages.slice();
      arr[existing] = msg;
      st.messages = arr;
      st.rev += 1;
    st.lastMutatedAt = Date.now();
      this.queueJournal(sessionId, st, [{ op: 'put', id: msg.id, afterId: null, msg }]);
      return;
    }
    const last = st.messages[st.messages.length - 1];
    const op: MessageOp = { op: 'put', id: msg.id, afterId: last?.id ?? null, msg };
    st.messages = [...st.messages, msg];
    st.rev += 1;
    st.lastMutatedAt = Date.now();
    this.queueJournal(sessionId, st, [op]);
  }

  /** 直写：按 id 删除一条（goal 设置失败回滚乐观气泡等）。不存在 = false。 */
  remove(sessionId: string, id: string): boolean {
    const st = this.state(sessionId);
    const idx = st.messages.findIndex((m) => m.id === id);
    if (idx < 0) return false;
    st.messages = st.messages.filter((m) => m.id !== id);
    st.rev += 1;
    st.lastMutatedAt = Date.now();
    this.queueJournal(sessionId, st, [{ op: 'remove', id }]);
    return true;
  }

  /** 直写：按 id 原位更新（审批应答回填、planImplemented 标记等）。找不到 = no-op。 */
  patch(sessionId: string, id: string, updater: (m: UnifiedMessage) => UnifiedMessage): boolean {
    const st = this.state(sessionId);
    const idx = st.messages.findIndex((m) => m.id === id);
    if (idx < 0) return false;
    const next = updater(st.messages[idx]!);
    if (next === st.messages[idx]) return false;
    const arr = st.messages.slice();
    arr[idx] = next;
    st.messages = arr;
    st.rev += 1;
    st.lastMutatedAt = Date.now();
    this.queueJournal(sessionId, st, [{ op: 'put', id, afterId: null, msg: next }]);
    return true;
  }

  /** 直写：截断到指定消息（含）之后全部删除（undo 形态）。找不到锚 = false。 */
  truncateAfter(sessionId: string, afterId: string): boolean {
    const st = this.state(sessionId);
    const idx = st.messages.findIndex((m) => m.id === afterId);
    if (idx < 0) return false;
    st.messages = st.messages.slice(0, idx + 1);
    st.rev += 1;
    st.lastMutatedAt = Date.now();
    this.queueJournal(sessionId, st, [{ op: 'truncate', afterId }]);
    return true;
  }

  /** 整包替换（fork/切引擎的历史复制：新会话直接落全量快照，无 journal 积压）。 */
  replaceAll(sessionId: string, messages: UnifiedMessage[]): void {
    const st = this.state(sessionId);
    st.messages = messages.slice();
    st.rev += 1;
    st.lastMutatedAt = Date.now();
    st.dirty = true;
    this.enqueue(sessionId, st, async () => {
      await this.writeSnapshot(sessionId, st.messages);
      await this.resetJournal(sessionId);
      st.dirty = false;
      st.journalOps = 0;
      st.journalBytes = 0;
      st.pendingOps = [];
    });
  }

  // ------------------------------------------------------------ 落盘

  /** 立即冲刷该会话 journal（turn.ended / 退出前等关键节点）。 */
  flush(sessionId: string): void {
    const st = this.states.get(sessionId);
    if (!st) return;
    this.flushJournalNow(sessionId, st);
  }

  /** 等该会话的写链落地（直写点需要「写完了再应答」语义时用）。 */
  whenIdle(sessionId: string): Promise<void> {
    return this.states.get(sessionId)?.chain ?? Promise.resolve();
  }

  /** 全量冲刷 + 等写链落地（应用退出前调用）。
   *  刻意**不**顺手快照：journal 本身就是完整的崩溃恢复体（重放可还原），
   *  退出时逐会话快照会让大历史会话拖慢退出；快照由 turn.ended/淘汰/阈值负责。 */
  async flushAll(): Promise<void> {
    for (const [id, st] of this.states) this.flushJournalNow(id, st);
    await Promise.allSettled([...this.states.values()].map((st) => st.chain));
  }

  /** 全量快照（原子写 .json 完成后才重置 journal —— 顺序红线），串行链尾执行。 */
  async snapshot(sessionId: string): Promise<void> {
    const st = this.states.get(sessionId);
    if (!st) return;
    this.flushJournalNow(sessionId, st);
    this.enqueue(sessionId, st, async () => {
      await this.writeSnapshot(sessionId, st.messages);
      await this.resetJournal(sessionId);
      st.dirty = false;
      st.journalOps = 0;
      st.journalBytes = 0;
    });
    await st.chain.catch(() => undefined);
  }

  /** 淘汰内存驻留（快照先行，不变量 1；仅在会话不忙时由 SessionManager 调用）。
   *  返回写链 promise —— 调用方/测试需要等落盘完成时可 await。 */
  evict(sessionId: string): Promise<void> {
    const st = this.states.get(sessionId);
    if (!st) return Promise.resolve();
    if (st.flushTimer) {
      clearTimeout(st.flushTimer);
      st.flushTimer = undefined;
    }
    if (st.dirty) {
      this.flushJournalNow(sessionId, st);
      this.enqueue(sessionId, st, async () => {
        await this.writeSnapshot(sessionId, st.messages);
        await this.resetJournal(sessionId);
        st.dirty = false;
        st.journalOps = 0;
        st.journalBytes = 0;
      });
    }
    // 写链自持引用，淘汰只是摘掉内存表；后续访问按磁盘快照重新懒加载。
    this.states.delete(sessionId);
    return st.chain;
  }

  /** 删除会话：连快照、journal 与 undo 备份一起清（修复 .undo-bak 孤儿残留）。 */
  async delete(sessionId: string): Promise<void> {
    const st = this.states.get(sessionId);
    if (st) {
      if (st.flushTimer) clearTimeout(st.flushTimer);
      st.pendingOps = [];
      st.dirty = false;
      await st.chain.catch(() => undefined);
      this.states.delete(sessionId);
    }
    const base = this.snapshotFile(sessionId).replace(/\.json$/, '');
    for (const f of [`${base}.json`, `${base}.journal.jsonl`, `${base}.undo-bak.json`]) {
      try {
        await rm(f, { force: true });
      } catch (err) {
        log.warn('messageStore', 'delete file failed', { file: f, err: String(err) });
      }
    }
  }

  // ------------------------------------------------------------ 内部实现

  private snapshotFile(sessionId: string): string {
    return join(this.dir(), `${sessionId}.json`);
  }

  private journalFile(sessionId: string): string {
    return join(this.dir(), `${sessionId}.journal.jsonl`);
  }

  /** 懒加载：快照 + journal 重放 + 加载期整理（同步读盘，与旧 getMessages 同形态）。 */
  private state(sessionId: string): SessionState {
    const hit = this.states.get(sessionId);
    if (hit) return hit;
    const st = this.load(sessionId);
    this.states.set(sessionId, st);
    return st;
  }

  private load(sessionId: string): SessionState {
    let messages: UnifiedMessage[] = [];
    let snapshotCorrupt = false;
    const snapFile = this.snapshotFile(sessionId);
    if (existsSync(snapFile)) {
      try {
        const parsed = JSON.parse(readFileSync(snapFile, 'utf8')) as unknown;
        if (Array.isArray(parsed)) messages = parsed as UnifiedMessage[];
      } catch (err) {
        // 快照损坏：留证后从空快照起放 journal —— 注意 journal 里快照后的增量
        // （appendText/原位替换）锚在快照内容上，只能宽容重放、能捞多少捞多少。
        snapshotCorrupt = true;
        log.error('messageStore', 'snapshot corrupt, keep evidence and replay journal', { sessionId }, err);
        retainCorruptCopy(snapFile);
      }
    }
    const jrnFile = this.journalFile(sessionId);
    if (existsSync(jrnFile)) {
      let badTail = false;
      try {
        const lines = readFileSync(jrnFile, 'utf8').split('\n');
        const ops: MessageOp[] = [];
        for (const line of lines) {
          const t = line.trim();
          if (!t) continue;
          try {
            ops.push(JSON.parse(t) as MessageOp);
          } catch {
            // 崩溃残行/损坏行：停在这里，之前已解析的 ops 仍是合法前缀。
            badTail = true;
            break;
          }
        }
        if (ops.length > 0) {
          if (snapshotCorrupt) {
            messages = applyOpsTolerant(messages, ops);
          } else {
            // 快照完好 + 锚丢失 = 中间丢 op 的真损坏： strict 重放，抛错则保快照。
            try {
              messages = applyOps(messages, ops);
            } catch (err) {
              badTail = true;
              log.error('messageStore', 'journal strict replay failed; keep snapshot only', { sessionId }, err);
            }
          }
        }
      } catch (err) {
        log.error('messageStore', 'journal read failed', { sessionId }, err);
      }
      if (badTail) {
        log.warn('messageStore', 'journal has corrupt tail/anchor; evidence retained', { sessionId });
        retainCorruptCopy(jrnFile);
      }
    }
    let reconciled = false;
    if (this.reconcile) {
      try {
        const next = this.reconcile(messages, sessionId);
        if (next !== messages) {
          messages = next;
          reconciled = true;
        }
      } catch (err) {
        log.error('messageStore', 'load reconcile failed', { sessionId }, err);
      }
    }
    return {
      messages,
      rev: 0,
      lastMutatedAt: Date.now(),
      // 整理若有改动 → 标 dirty 随下次快照落地（读路径不回写磁盘：此处只标脏，
      // 真正落盘交给随后的 turn.ended / 淘汰 / 阈值快照）。
      // ⚠ 必须如实标脏：恒 false 会让整理结果**永不落盘**（`evict` 只在 dirty
      // 时快照），于是每次加载都重跑同一份整理 —— 对幂等格无碍，对
      // 「累计口径 → 逐回合增量」这类**依赖原始形态**的修复则是灾难：
      // 内存已是增量、磁盘仍是累计，修复按磁盘原始形态重跑一次，磁盘值被
      // 当成「本次的累计快照」再差分一遍（值被连乘削掉）。见
      // `claude/cumulativeUsageRepair`。
      dirty: reconciled,
      pendingOps: [],
      journalOps: 0,
      journalBytes: 0,
      chain: Promise.resolve(),
    };
  }

  /** ops 入队：先进内存缓冲（250ms 攒批冲刷），过阈值顺手调度快照压缩。 */
  private queueJournal(sessionId: string, st: SessionState, ops: MessageOp[]): void {
    if (ops.length === 0) return;
    st.pendingOps.push(...ops);
    st.dirty = true;
    st.journalOps += ops.length;
    for (const op of ops) st.journalBytes += JSON.stringify(op).length + 1;
    if (!st.flushTimer) {
      st.flushTimer = setTimeout(() => this.flushJournalNow(sessionId, st), JOURNAL_FLUSH_MS);
      st.flushTimer.unref?.();
    }
    if (st.journalOps > SNAPSHOT_OPS_THRESHOLD || st.journalBytes > SNAPSHOT_BYTES_THRESHOLD) {
      void this.snapshot(sessionId);
    }
  }

  /** 立即把缓冲 ops 追加进 journal 文件（串行链尾）。 */
  private flushJournalNow(sessionId: string, st: SessionState): void {
    if (st.flushTimer) {
      clearTimeout(st.flushTimer);
      st.flushTimer = undefined;
    }
    if (st.pendingOps.length === 0) return;
    const lines = st.pendingOps.map((op) => JSON.stringify(op)).join('\n') + '\n';
    st.pendingOps = [];
    this.enqueue(sessionId, st, async () => {
      mkdirSync(this.dir(), { recursive: true });
      await appendFile(this.journalFile(sessionId), lines, 'utf8');
    });
  }

  private enqueue(sessionId: string, st: SessionState, run: () => Promise<void>): void {
    const next = st.chain.then(run, run);
    st.chain = next;
    next.catch((err) => {
      // 落盘失败只记日志（与旧 saveMessages 同口径：best-effort，不炸引擎事件流）。
      log.error('messageStore', 'persist failed', { sessionId }, err);
    });
  }

  private async writeSnapshot(sessionId: string, messages: UnifiedMessage[]): Promise<void> {
    mkdirSync(this.dir(), { recursive: true });
    await writeFileAtomic(this.snapshotFile(sessionId), JSON.stringify(messages));
  }

  private async resetJournal(sessionId: string): Promise<void> {
    await rm(this.journalFile(sessionId), { force: true });
  }
}
