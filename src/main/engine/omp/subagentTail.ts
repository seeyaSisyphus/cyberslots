/**
 * subagentTail — omp 子代理**存活信号 + 过程流**采集器（每个子代理一个实例）。
 *
 * 背景（2026-10-04 用户报障「子代理卡死没响应」）：omp 经 ACP 只发一次
 * `Running background task X...` 回执，之后整段静默 —— 卡片只剩一行永不变的字，
 * 用户无从判断子代理是在推进还是已经死了。实测它活着（19 分钟 38 轮、单轮 max 思考
 * 最长 104s），只是界面无法证明。
 *
 * 唯一的实时来源是**子代理自己的转写文件**（`<父会话 artifacts>/<agentId>.jsonl`，
 * 与 `./subagentUsage` 采 token 的是同一份文件）。实证的写入形态：
 *   · assistant 消息在**模型响应完整结束后**整条落盘（思考/正文/工具调用同一条）——
 *     所以「等模型」期间文件不动，这是**正常**的，不是卡死；
 *   · 每个工具开跑时写一行 `custom/tool_execution_start`，结果回来写 `toolResult`。
 * 据此得出 `phase`：有未收结果的工具调用 = `tool`；否则 = `model`（等模型）。
 *
 * 产出（经 `poll`，一次一帧，帧内已合并本轮所有新条目）：
 *   · `line`      进度行（最近工具调用的意图 / 最近一句正文）；
 *   · `transcript` 过程流增量条目（走共享件 `SubagentStream` —— 契约 150/154：按 seq
 *                  整体替换、不计大小全文、结构事件先冲刷尾条）；
 *   · `activity`  存活快照（判据在 `@shared/subagentLiveness`，本模块只给事实）；
 *   · `stats`     工具调用数 / 累计 token / 已用时（卡面「用量」面板同源）。
 * 只在**文件有新写入**（或首帧）时出帧：静默期不发帧，「已静默多久」由消费端按
 * `activity.at` 自行计时，不靠主进程心跳刷屏。
 *
 * 容错：文件不存在 / 读失败 / 坏行一律静默跳过（目录与文件都是惰性落盘，下次再试）；
 * 半行（写入未完成）留待下次，offset 只推进到最后一个换行。
 */

import type { SubagentActivity, SubagentPhase } from '@shared/subagentLiveness';
import type { SubagentTranscriptEntry } from '@shared/types';
import { lastLine, SubagentStream, type SubagentProgressFrame } from '../subagentStream';
import { readRange, statSafe } from './subagentUsage';

/** 一次 `poll` 的产出。 */
export interface SubagentTailFrame {
  /** 进度行（空串 = 尚无行源，调用方保留旧行，绝不用空串冲掉）。 */
  line: string;
  /** 本帧新增/变化的过程流条目（按 seq 升序；整体替换语义，见契约 154）。 */
  transcript: SubagentTranscriptEntry[];
  activity: SubagentActivity;
  stats: { totalTokens: number; totalToolUseCount: number; totalDurationMs: number };
  /** 本帧是否来自文件的**真实新写入**（`false` = 仅「启动中」占位帧）。调用方据此续命后台账。 */
  grew: boolean;
}

/** omp 工具名 → 卡面 toolKind（未命中交给渲染层的 `other` 兜底）。 */
const TOOL_KIND: Record<string, string> = {
  bash: 'execute',
  read: 'read',
  edit: 'edit',
  write: 'edit',
  ast_edit: 'edit',
  grep: 'search',
  find: 'search',
  glob: 'search',
  ast_grep: 'search',
  web_search: 'fetch',
  fetch: 'fetch',
};

/** 工具调用的进度行：`名: 意图`。意图取入参里的 `i`（omp 的 intent 字段），缺省退到最
 *  有信息量的常见入参；都没有就只给工具名。 */
function describeToolCall(name: string, args: unknown): string {
  const a = args && typeof args === 'object' ? (args as Record<string, unknown>) : {};
  for (const key of ['i', 'command', 'path', 'pattern', 'query', 'url']) {
    const v = a[key];
    if (typeof v === 'string' && v.trim()) return `${name}: ${v.trim().replace(/\s+/g, ' ')}`;
  }
  return name;
}

function textOfContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    const b = block as { type?: unknown; text?: unknown };
    if (b?.type === 'text' && typeof b.text === 'string') parts.push(b.text);
  }
  return parts.join('\n');
}

export class OmpSubagentTail {
  private offset = 0;
  private readonly stream: SubagentStream;
  /** 未收结果的工具调用（toolCallId → 工具名；插入序 = 调用序，末项即「最近」）。 */
  private readonly pending = new Map<string, string>();
  private phase: SubagentPhase = 'starting';
  private toolCount = 0;
  private totalTokens = 0;
  private startedAt: number | undefined;
  private lastAt: number;
  private announcedStart = false;
  /** 本轮 poll 内收集的帧碎片（共享件 emit 的落点）。 */
  private frameTx = new Map<number, SubagentTranscriptEntry>();
  private frameLine = '';

  constructor(
    private readonly file: string,
    now: number = Date.now(),
  ) {
    this.lastAt = now;
    this.stream = new SubagentStream({ emit: (f) => this.collect(f) });
  }

  private collect(frame: SubagentProgressFrame): void {
    if (frame.line) this.frameLine = frame.line;
    for (const e of frame.transcript ?? []) this.frameTx.set(e.seq, e);
  }

  /** 采一轮。无新写入且已发过首帧返回 undefined。 */
  poll(): SubagentTailFrame | undefined {
    const st = statSafe(this.file);
    if (!st) {
      // 文件还没落盘：发一次「启动中」占位（`at` = 采集器建立时刻），之后静默等待。
      if (this.announcedStart) return undefined;
      this.announcedStart = true;
      return this.build(false);
    }
    if (st.size < this.offset) this.offset = 0; // 文件被截断/重建：从头读（不会发生于引擎正常写入）
    let consumed = 0;
    let lines = 0;
    if (st.size > this.offset) {
      const chunk = readRange(this.file, this.offset, st.size);
      if (chunk && chunk.text) {
        const end = chunk.text.lastIndexOf('\n');
        if (end >= 0) {
          const complete = chunk.text.slice(0, end + 1);
          consumed = Buffer.byteLength(complete, 'utf8');
          for (const raw of complete.split('\n')) {
            if (this.ingest(raw)) lines += 1;
          }
        }
      }
    }
    this.offset += consumed;
    if (lines === 0 && this.announcedStart) return undefined;
    this.announcedStart = true;
    if (lines > 0) this.lastAt = Math.max(this.lastAt, st.mtimeMs);
    else this.lastAt = st.mtimeMs; // 首次挂上已有文件：以真实 mtime 起算静默时长
    this.stream.flushIfDirty();
    return this.build(lines > 0);
  }

  /** 收尾：补采最后一截并冲刷过程流尾条。返回最终帧（无事可发则 undefined）。 */
  finish(): SubagentTailFrame | undefined {
    const last = this.poll();
    this.stream.close();
    if (this.frameTx.size === 0) return last;
    const tail = this.build(false);
    return last ? { ...tail, transcript: [...new Map([...last.transcript, ...tail.transcript].map((e) => [e.seq, e])).values()] } : tail;
  }

  /** 解析一行并喂给过程流；返回该行是否为可识别的转写行（用于「有新写入」判定）。 */
  private ingest(raw: string): boolean {
    const text = raw.trim();
    if (!text) return false;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return false; // 坏行：丢这一行，不连累整份采集
    }
    switch (entry.type) {
      case 'session': {
        const t = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : NaN;
        if (Number.isFinite(t)) this.startedAt = t;
        return true;
      }
      case 'custom': {
        if (entry.customType !== 'tool_execution_start') return true;
        const data = entry.data as { toolName?: unknown; toolCallId?: unknown } | undefined;
        if (typeof data?.toolName === 'string' && typeof data.toolCallId === 'string') {
          this.pending.set(data.toolCallId, data.toolName);
          this.syncPhase();
        }
        return true;
      }
      case 'message': {
        this.ingestMessage(entry.message as Record<string, unknown> | undefined);
        return true;
      }
      default:
        return false;
    }
  }

  private ingestMessage(msg: Record<string, unknown> | undefined): void {
    if (!msg) return;
    if (msg.role === 'assistant') {
      let line: string | undefined;
      const blocks = Array.isArray(msg.content) ? (msg.content as Array<Record<string, unknown>>) : [];
      for (const b of blocks) {
        if (b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.trim()) {
          this.stream.pushThink(b.thinking, { line: false });
          line = lastLine(b.thinking) ?? line;
        } else if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
          this.stream.pushText(b.text, { line: false });
          line = lastLine(b.text) ?? line;
        } else if (b.type === 'toolCall' && typeof b.id === 'string' && typeof b.name === 'string') {
          this.stream.pushToolCall({
            toolCallId: b.id,
            toolName: b.name,
            input: JSON.stringify(b.arguments ?? {}),
            toolKind: TOOL_KIND[b.name],
          });
          this.pending.set(b.id, b.name);
          this.toolCount += 1;
          line = describeToolCall(b.name, b.arguments);
        }
      }
      const usage = msg.usage as { totalTokens?: unknown } | undefined;
      if (typeof usage?.totalTokens === 'number' && Number.isFinite(usage.totalTokens)) this.totalTokens += usage.totalTokens;
      if (line) this.stream.setLine(line, { force: true });
      this.syncPhase();
      return;
    }
    if (msg.role === 'toolResult' && typeof msg.toolCallId === 'string') {
      this.stream.pushToolResult({
        toolCallId: msg.toolCallId,
        toolName: typeof msg.toolName === 'string' ? msg.toolName : undefined,
        output: textOfContent(msg.content),
        ok: msg.isError !== true,
      });
      this.pending.delete(msg.toolCallId);
      this.syncPhase();
      return;
    }
    // user 行（任务书 / 注入）：开始等第一轮模型响应。
    if (msg.role === 'user') this.syncPhase();
  }

  /** 有未收结果的工具调用 = tool，否则 = model（任何有效写入后都已脱离 starting）。 */
  private syncPhase(): void {
    this.phase = this.pending.size > 0 ? 'tool' : 'model';
  }

  private build(grew: boolean): SubagentTailFrame {
    const transcript = [...this.frameTx.values()].sort((a, b) => a.seq - b.seq);
    this.frameTx = new Map();
    const tool = this.phase === 'tool' ? [...this.pending.values()].at(-1) : undefined;
    return {
      line: this.stream.line || this.frameLine,
      transcript,
      activity: { at: this.lastAt, phase: this.phase, ...(tool ? { tool } : {}) },
      stats: {
        totalTokens: this.totalTokens,
        totalToolUseCount: this.toolCount,
        totalDurationMs: this.startedAt === undefined ? 0 : Math.max(0, this.lastAt - this.startedAt),
      },
      grew,
    };
  }
}
