/**
 * 子代理首次开卡的历史补种（REST 分页；live 由 ingress 有界缓冲按序回放）。
 *
 * 从 KimiKapAdapter 原样搬出：宿主只注入「取视图 / 发 REST / 推通知 /
 * 标记历史就绪 / 审计 / 会话 id」六个窄口，不持有适配器内部状态。
 * 分页/大小上限与截断提示见 spec §6.4（5 页 / 500 turn / 8MiB）。
 */

import { pickStructuredEditPayload } from '@shared/subagentEditExtract';
import { L } from '../../i18n';
import { errorMessage, stringifyOutputFull, type KapAuditSummary } from './kapCommon';
import { kapRecord } from './dialect/wireParse';
import { safeJsonKey } from './kapTranscriptIngressBase';
import { displaySummary, displayViewCore } from './kapToolView';

type Json = Record<string, unknown>;

/** 历史补种只依赖视图的流写入面（与 SubagentStream 结构兼容）。 */
export interface KapSubagentHistoryView {
  historyIncomplete?: boolean;
  recordToolCall?: (toolCallId: string | undefined, toolName: string) => void;
  stream: {
    pushText(delta: string, opts?: { kind?: 'text' | 'think' }): void;
    pushNotice(text: string, level?: 'info' | 'warning' | 'error'): void;
    setLine(text: string, opts?: { force?: boolean }): void;
    pushToolCall(input: {
      toolCallId?: string;
      toolName?: string;
      text?: string;
      input?: string;
      toolKind?: string;
      locations?: string[];
      diff?: { path: string; oldText?: string; newText?: string };
      patch?: string;
      changeKind?: 'add' | 'modify' | 'delete';
      additions?: number;
      deletions?: number;
    }): void;
    pushToolResult(input: {
      toolCallId?: string;
      toolName?: string;
      text?: string;
      output?: string;
      ok?: boolean;
      locations?: string[];
      diff?: { path: string; oldText?: string; newText?: string };
      patch?: string;
      changeKind?: 'add' | 'modify' | 'delete';
      additions?: number;
      deletions?: number;
    }): void;
  };
}

export interface KapSubagentHistoryHost {
  /** 取子代理卡视图（未开卡时 undefined）。 */
  getView(agentId: string): KapSubagentHistoryView | undefined;
  /** 发一页 REST 请求（adapter 注入已鉴权的 api）。 */
  api(method: string, path: string): Promise<Json>;
  /** 往视图的卡内流推一条系统行。 */
  pushNotice(view: KapSubagentHistoryView, text: string, level: 'info' | 'warning'): void;
  /** 历史就绪（ingress 据此刻回放缓冲的 live 帧）；附发起时的 view/代次供陈旧请求防串代。 */
  markHistoryReady(
    agentId: string,
    context?: { view: KapSubagentHistoryView; generation?: number },
  ): void;
  audit(kind: string, summary: KapAuditSummary): void;
  sessionId(): string;
  /** 当前协议代次（断线重连换代时陈旧补种必须静默作废）。 */
  generation?(): number;
  /** 单页 REST 超时（缺省 `HISTORY_PAGE_TIMEOUT_MS`；测试注入用）。 */
  pageTimeoutMs?: number;
}

const MAX_HISTORY_PAGES = 5;
const MAX_HISTORY_TURNS = 500;
const MAX_HISTORY_BYTES = 8 * 1024 * 1024;
/** 单页超时：补种期间 live 帧都在缓冲里（并有 2000 条上限会丢头部），REST 卡死会让子代理过程流
 *  一直空白。超时按失败处理（提示 + 放行 live），迟到的响应被丢弃，不会乱序混入。 */
export const HISTORY_PAGE_TIMEOUT_MS = 15_000;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`history page timeout ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

export class KapSubagentHistory {
  constructor(private readonly host: KapSubagentHistoryHost) {}

  async seed(agentId: string): Promise<void> {
    const view = this.host.getView(agentId);
    if (!view) {
      this.host.markHistoryReady(agentId);
      return;
    }
    const startGen = this.host.generation?.();
    const isStale = (): boolean =>
      this.host.getView(agentId) === undefined ||
      (startGen !== undefined &&
        (this.host.generation?.() !== startGen || this.host.getView(agentId) !== view));
    const safeAgent = encodeURIComponent(agentId);
    let pages = 0;
    let turnsCount = 0;
    let bytes = 0;
    let beforeOrdinal: number | undefined;
    let hasMore = false;
    let capped = false;
    const collectedPages: Json[][] = [];
    try {
      for (; pages < MAX_HISTORY_PAGES; pages += 1) {
        const query =
          `page_size=100` +
          (beforeOrdinal === undefined ? '' : `&before_ordinal=${encodeURIComponent(String(beforeOrdinal))}`);
        const data = await withTimeout(
          this.host.api('GET', `/sessions/${this.host.sessionId()}/agents/${safeAgent}/turns?${query}`),
          this.host.pageTimeoutMs ?? HISTORY_PAGE_TIMEOUT_MS,
        );
        if (isStale()) return;
        const turnsList = Array.isArray(data.turns) ? (data.turns as Json[]) : [];
        const acceptedTurns: Json[] = [];
        for (const turn of turnsList) {
          turnsCount += 1;
          bytes += Buffer.byteLength(safeJsonKey(turn), 'utf8');
          acceptedTurns.push(turn);
          if (turnsCount >= MAX_HISTORY_TURNS || bytes >= MAX_HISTORY_BYTES) {
            capped = true;
            break;
          }
        }
        collectedPages.push(acceptedTurns);
        hasMore = data.has_more === true;
        if (capped || !hasMore || pages + 1 >= MAX_HISTORY_PAGES) {
          if (hasMore && pages + 1 >= MAX_HISTORY_PAGES) capped = true;
          break;
        }
        const earliest = turnsList[0];
        const ordinal = earliest === undefined ? undefined : earliest.ordinal;
        if (typeof ordinal !== 'number' || !Number.isFinite(ordinal)) {
          if (hasMore) capped = true;
          break;
        }
        beforeOrdinal = ordinal;
      }
      if (isStale()) return;
      for (const pageTurns of collectedPages.reverse()) {
        for (const turn of pageTurns) {
          const items = Array.isArray(turn.items) ? (turn.items as Json[]) : [];
          for (const item of items) pushSeedItem(view, item);
        }
      }
      if (capped) view.historyIncomplete = true;
      if (hasMore && capped) {
        this.host.pushNotice(
          view,
          L('更早的子代理历史未载入（引擎分页上限）', 'Earlier subagent history not loaded (page cap)'),
          'info',
        );
        this.host.audit('subagent-history-capped', { agentId, count: turnsCount, bytes });
      }
    } catch (err) {
      if (isStale()) return;
      view.historyIncomplete = true;
      this.host.pushNotice(
        view,
        L('子代理历史读取失败，live 流继续', 'Subagent history read failed; live stream continues'),
        'warning',
      );
      this.host.audit('subagent-history-failed', { agentId, code: errorMessage(err) });
    } finally {
      if (!isStale()) {
        this.host.markHistoryReady(agentId, {
          view,
          ...(startGen === undefined ? {} : { generation: startGen }),
        });
      }
    }
  }
}

/** Conversation v1 单条 item 历史 → 卡内流条目（user_message 不补种）。 */
export function pushSeedItem(view: KapSubagentHistoryView, item: Json): void {
  const type = String(item.type ?? '');
  if (type === 'assistant_message') {
    const text = String(item.text ?? '');
    if (text) view.stream.pushText(text, { kind: 'text' });
    return;
  }
  if (type === 'reasoning') {
    const text = String(item.text ?? '');
    if (text) view.stream.pushText(text, { kind: 'think' });
    return;
  }
  if (type === 'tool_call') {
    const toolCallId = String(item.item_id ?? '');
    const toolName = String(item.name ?? 'tool');
    if (toolName === 'TodoList') return;
    view.recordToolCall?.(toolCallId || undefined, toolName);
    const display = kapRecord(item.display);
    const viewData = displayViewCore(display);
    const target =
      display === undefined ? toolName : displaySummary(item.display) || toolName;
    const editPayload = pickStructuredEditPayload({
      locations: viewData.locations,
      ...viewData.content,
    });
    view.stream.pushToolCall({
      toolCallId,
      toolName,
      text: target,
      ...(item.input_text !== undefined
        ? { input: String(item.input_text) }
        : item.input === undefined
          ? {}
          : { input: stringifyOutputFull(item.input) }),
      toolKind: viewData.toolKind ?? (String(display?.kind ?? '') || 'other'),
      ...editPayload,
    });
    if (String(item.status ?? '') === 'ended') {
      const outcome = String(item.outcome ?? '');
      const isError = outcome === 'failed' || outcome === 'interrupted';
      const rawOut = isError ? item.error ?? item.output : item.output;
      view.stream.pushToolResult({
        toolCallId,
        toolName,
        output: stringifyOutputFull(rawOut),
        ok: !isError,
      });
    }
  }
}

/** @deprecated 保留导出名：按 item_id 转发 Conversation v1 条目，兼容旧入口调用。 */
export function pushSeedFrame(view: KapSubagentHistoryView, frame: Json): void {
  if (typeof frame.item_id === 'string') {
    pushSeedItem(view, frame);
  }
}

/** 子代理通知行（ingress 的 `subagent.notice`）。返回是否已消费。 */
export function pushSubagentNotice(view: KapSubagentHistoryView, p: Json): boolean {
  const text = String(p.message ?? p.text ?? '');
  if (!text) return false;
  view.stream.pushNotice(
    text,
    p.level === 'error' ? 'error' : p.level === 'warning' ? 'warning' : 'info',
  );
  return true;
}

/** 子代理工具进度行（`tool.progress`）：只取最后一行，避免把长 stdout 塞进进度行。 */
export function pushSubagentProgress(view: KapSubagentHistoryView, p: Json): boolean {
  const line = String(((p.update ?? {}) as Json).text ?? '');
  if (!line) return false;
  view.stream.setLine(`⚙ ${line.split(/\r?\n/).pop() ?? line}`, { force: true });
  return true;
}

/** 子代理正文/思考增量。 */
export function pushSubagentText(
  view: KapSubagentHistoryView,
  type: 'assistant.delta' | 'thinking.delta',
  p: Json,
): void {
  const delta = String(p.delta ?? '');
  view.stream.pushText(delta, { kind: type === 'assistant.delta' ? 'text' : 'think' });
}

/** 子代理逐步 usage：只在 task 整份兜底尚未入账时并入回合账。 */
export function pushSubagentUsage(
  view: { usageSteps?: number; usageTakenByTask?: boolean },
  p: Json,
  addUsage: (usage: Json, calls: number) => void,
): boolean {
  const u = p.usage as Json | undefined;
  if (!u || view.usageTakenByTask) return false;
  addUsage(u, Number(p.calls ?? 1));
  view.usageSteps = (view.usageSteps ?? 0) + 1;
  return true;
}
