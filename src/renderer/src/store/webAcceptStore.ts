/**
 * webAcceptStore — 内置浏览器批注「验收闭环」（V1.5 §5.6，回合级归因）。
 *
 * 数据流：三条批注类发送路径（单条立即 / 清单合并 / 一键报错）过闸后在此
 * 登记批次快照（内存态，重启丢失可接受）→ 下一个携带新用户消息的
 * turn.started 锚定回合号（FIFO，引擎自发回合无乐观气泡不抢占锚点）并拍
 * 变更台账基线 → 该回合 turn.ended 后延迟重取台账比对：有改动 → 批次转
 * 「待验收」（RightDock changes tab 出引导标记）；无改动 → 静默作废。
 * 不做文件级归因猜测。条目级「复验」= 同 selector 重裁当前元素图，与批注
 * 时原图并排肉眼对比（WebAcceptCompareDialog，零 API）。
 *
 * 独立成 store 的原因同 webSendGateStore：chatStore 与 WebBrowserPanel /
 * RightDock 都要读写，避免与 chatStore 产生循环依赖。
 */

import { create } from 'zustand';

import type { SessionChangeEntry } from '@shared/ipc';
import type { WebAnnotation, WebErrorReport, WebUrlOwnership } from '@shared/webBrowser';

/** 待验收条目快照（发送时刻冻结；box/scroll 缺席的条目不提供复验，如报错反馈）。 */
export interface WebAcceptItem {
  id: string;
  /** 元素 selector（region 框选 / 报错反馈为 ''）。 */
  selector: string;
  framePath?: string[];
  shadowPath?: string[];
  region: boolean;
  box?: WebAnnotation['box'];
  scroll?: WebAnnotation['scroll'];
  instruction: string;
  thumbDataUrl?: string;
  attachmentPath?: string;
}

/** 验收批次：一次发送（单条/清单合并/报错反馈）= 一个批次。 */
export interface WebAcceptBatch {
  id: string;
  sessionId: string;
  createdAt: number;
  kind: 'annotations' | 'errorReport';
  /** 采集时刻页面上下文（批次卡展示用）。 */
  url: string;
  title: string;
  ownership: WebUrlOwnership;
  items: WebAcceptItem[];
  /** 归因锚点：该批次消息触发的回合号（undefined = 待锚定）。 */
  turnId?: number;
  /** 锚定时刻变更台账签名（settle 时重取比对：不同 = 该回合台账有改动）。 */
  baseline?: string;
  /** true = 待验收（归因回合台账有改动）。 */
  pending: boolean;
}

/** 并排对比浮层状态（WebAcceptCompareDialog 数据源）。 */
export interface WebAcceptCompare {
  sessionId: string;
  batchId: string;
  itemId: string;
  /** loading = 重裁在途；stale = selector 失效（UI 给整页截图兜底）；error = 视图不可用/截图失败。 */
  phase: 'loading' | 'ok' | 'stale' | 'error';
  /** 重裁得到的当前图（data URL）。 */
  currentDataUrl?: string;
  /** YIQ 像素差异结果（当有基线图且非全页兜底时计算）。 */
  diffStatus?: 'match' | 'different' | 'dimension-mismatch';
  diffRatio?: number;
  diffPixels?: number;
  totalPixels?: number;
  diffDataUrl?: string;
}

interface WebAcceptStore {
  batches: Record<string, WebAcceptBatch[] | undefined>;
  compare: WebAcceptCompare | null;
  /** 批注类发送（单条/清单合并）过闸后登记批次快照。 */
  recordAnnotations(sessionId: string, items: WebAnnotation[]): void;
  /** 一键报错发送过闸后登记批次（无图条目，仅参与回合归因/待验收转换）。 */
  recordErrorReport(sessionId: string, rep: WebErrorReport): void;
  /** turn.started 锚点：携带新用户消息的回合开始 → 锚定最早一个待锚定批次并拍台账基线。 */
  anchorTurn(sessionId: string, turnId: number, freshUserBubble: boolean): void;
  /** turn.ended 结算：归因回合台账有改动 → 待验收；无改动 → 静默作废。 */
  settleTurn(sessionId: string, turnId: number): void;
  /** 手动移除批次（已看过/不验了）。 */
  removeBatch(sessionId: string, batchId: string): void;
  /** 条目级复验：重裁当前元素图并打开并排对比浮层。 */
  openCompare(sessionId: string, batchId: string, itemId: string): void;
  /** 失效/失败兜底：整视口截图对比。 */
  compareFull(): void;
  closeCompare(): void;
}

/** 台账签名：路径 + 行数统计（故意不含 status —— 用户中途点「接受」不该误报改动）。 */
function changesSig(entries: SessionChangeEntry[]): string {
  return entries.map((e) => `${e.path}:${e.adds}:${e.dels}`).sort().join('|');
}

/** settle 延迟定时器（batchId → timer）：批次被手动移除时取消，防误结算。 */
const settleTimers = new Map<string, ReturnType<typeof setTimeout>>();

export const useWebAcceptStore = create<WebAcceptStore>((set, get) => ({
  batches: {},
  compare: null,

  recordAnnotations(sessionId, items) {
    if (!items.length) return;
    const first = items[0]!;
    const batch: WebAcceptBatch = {
      id: crypto.randomUUID(),
      sessionId,
      createdAt: Date.now(),
      kind: 'annotations',
      url: first.url,
      title: first.title,
      ownership: first.ownership,
      items: items.map((a) => ({
        id: a.id,
        selector: a.selector,
        framePath: a.framePath,
        shadowPath: a.shadowPath,
        region: a.region === true,
        box: a.box,
        scroll: a.scroll,
        instruction: a.instruction,
        thumbDataUrl: a.thumbDataUrl,
        attachmentPath: a.attachmentPath,
      })),
      pending: false,
    };
    set((s) => ({ batches: { ...s.batches, [sessionId]: [...(s.batches[sessionId] ?? []), batch] } }));
  },

  recordErrorReport(sessionId, rep) {
    const batch: WebAcceptBatch = {
      id: crypto.randomUUID(),
      sessionId,
      createdAt: Date.now(),
      kind: 'errorReport',
      url: rep.url,
      title: rep.title,
      ownership: rep.ownership,
      items: [{ id: crypto.randomUUID(), selector: '', region: false, instruction: rep.consoleErrors[0] ?? rep.netErrors[0] ?? '' }],
      pending: false,
    };
    set((s) => ({ batches: { ...s.batches, [sessionId]: [...(s.batches[sessionId] ?? []), batch] } }));
  },

  anchorTurn(sessionId, turnId, freshUserBubble) {
    // 引擎自发回合（goal/compact/后台接续）没有待回填的乐观用户气泡，
    // 不抢占锚点 —— 批次等真正携带它那条消息的回合。
    if (!freshUserBubble) return;
    const list = get().batches[sessionId] ?? [];
    const target = list.find((b) => !b.pending && b.turnId === undefined);
    if (!target) return;
    set((s) => ({
      batches: {
        ...s.batches,
        [sessionId]: (s.batches[sessionId] ?? []).map((b) => (b.id === target.id ? { ...b, turnId } : b)),
      },
    }));
    // 锚定时刻拍变更台账基线，settle 时重取比对（= 该回合是否有文件改动）。
    void window.cyberslots.sessionChangesList(sessionId).then((entries) => {
      const sig = changesSig(entries);
      set((s) => ({
        batches: {
          ...s.batches,
          [sessionId]: (s.batches[sessionId] ?? []).map((b) => (b.id === target.id ? { ...b, baseline: sig } : b)),
        },
      }));
    }).catch(() => undefined);
  },

  settleTurn(sessionId, turnId) {
    const hit = (get().batches[sessionId] ?? []).filter((b) => !b.pending && b.turnId === turnId);
    for (const b of hit) {
      // shell 命令改动由主进程在 turn.ended 后异步 git 扫尾登记（~百毫秒），
      // 延迟重取兜底（与 useChangedFiles 同口径）。
      const timer = setTimeout(() => {
        settleTimers.delete(b.id);
        void window.cyberslots.sessionChangesList(sessionId).then((entries) => {
          const sig = changesSig(entries);
          set((s) => {
            const cur = (s.batches[sessionId] ?? []).find((x) => x.id === b.id);
            if (!cur || cur.pending) return {};
            // 基线缺失（锚定拍基线的 IPC 未回）按「有改动」处理：误报一张
            // 待验收卡（用户可移除）好过漏掉验收。
            const changed = cur.baseline === undefined || sig !== cur.baseline;
            if (changed) {
              return {
                batches: {
                  ...s.batches,
                  [sessionId]: (s.batches[sessionId] ?? []).map((x) => (x.id === b.id ? { ...x, pending: true } : x)),
                },
              };
            }
            // 静默作废：归因回合台账无改动 → 不进待验收
            return { batches: { ...s.batches, [sessionId]: (s.batches[sessionId] ?? []).filter((x) => x.id !== b.id) } };
          });
        }).catch(() => undefined);
      }, 900);
      settleTimers.set(b.id, timer);
    }
  },

  removeBatch(sessionId, batchId) {
    const timer = settleTimers.get(batchId);
    if (timer) { clearTimeout(timer); settleTimers.delete(batchId); }
    set((s) => ({
      batches: { ...s.batches, [sessionId]: (s.batches[sessionId] ?? []).filter((b) => b.id !== batchId) },
      compare: s.compare?.batchId === batchId ? null : s.compare,
    }));
  },

  openCompare(sessionId, batchId, itemId) {
    const item = (get().batches[sessionId] ?? []).find((b) => b.id === batchId)?.items.find((i) => i.id === itemId);
    if (!item?.box) return;
    set({ compare: { sessionId, batchId, itemId, phase: 'loading' } });
    const resolveBaseline = async (): Promise<string | undefined> => {
      if (item.thumbDataUrl) return item.thumbDataUrl;
      if (!item.attachmentPath || !window.cyberslots.attachmentDataUrl) return undefined;
      return (await window.cyberslots.attachmentDataUrl(item.attachmentPath).catch(() => null)) ?? undefined;
    };
    void resolveBaseline().then((baselineDataUrl) => {
      const active = get().compare;
      if (!active || active.itemId !== itemId) return;
      return window.cyberslots.webRecapture({
        sessionId,
        selector: item.selector || undefined,
        framePath: item.framePath,
        shadowPath: item.shadowPath,
        region: item.region,
        box: item.box,
        scroll: item.scroll ?? { x: 0, y: 0 },
        ...(baselineDataUrl ? { baselineDataUrl } : {}),
      }).then((res) => {
        // 期间用户已关闭/切换对比目标 → 丢弃回包
        const cur = get().compare;
        if (!cur || cur.itemId !== itemId) return;
        if (res.ok && res.dataUrl) {
          set({
            compare: {
              ...cur,
              phase: 'ok',
              currentDataUrl: res.dataUrl,
              diffStatus: res.diffStatus,
              diffRatio: res.diffRatio,
              diffPixels: res.diffPixels,
              totalPixels: res.totalPixels,
              diffDataUrl: res.diffDataUrl,
            },
          });
        } else {
          set({ compare: { ...cur, phase: res.reason === 'stale' ? 'stale' : 'error' } });
        }
      });
    }).catch(() => {
      const cur = get().compare;
      if (cur?.itemId === itemId) set({ compare: { ...cur, phase: 'error' } });
    });
  },

  compareFull() {
    const cur = get().compare;
    if (!cur) return;
    set({ compare: { ...cur, phase: 'loading' } });
    void window.cyberslots.webRecapture({ sessionId: cur.sessionId, full: true }).then((res) => {
      const now = get().compare;
      if (!now || now.itemId !== cur.itemId) return;
      if (res.ok && res.dataUrl) set({ compare: { ...now, phase: 'ok', currentDataUrl: res.dataUrl } });
      else set({ compare: { ...now, phase: 'error' } });
    }).catch(() => {
      const now = get().compare;
      if (now?.itemId === cur.itemId) set({ compare: { ...now, phase: 'error' } });
    });
  },

  closeCompare() {
    set({ compare: null });
  },
}));
