/**
 * TurnOutlineSheet — 手机端对话「回合目录」半屏贴底抽屉。
 *
 * 设计规范对齐：
 *  - 显示门槛与提炼规则同源 `@shared/turnOutline`（`MIN_TURNS = 2`，契约 202）；
 *  - 容器采用 `<Sheet dock portal>` 半屏贴底抽屉（顶角 `20px`，禁下拉拖拽防滚列表误关，契约 42 / 57）；
 *  - `>= 8` 轮才挂载页内筛选框（`rounded-[14px]` 与外层同心圆角，不设 `autoFocus` 防软键盘抢半屏，契约 57）；
 *  - 去嵌套框（契约 2）+ 选中态单一真源（契约 149）：当前视口所在轮次仅左侧点亮品牌金实心圆点与金色序号，
 *    行底保持透明中性，不涂整行彩色底；
 *  - 当本地 `MessageWindow` 尚未加载完全部更早历史时，打开瞬间经 `session.getTurnOutline`
 *    拉取全会话轻量大纲并合并本地未落账乐观提问，保证 `#1 ~ #N` 序号完整不缺失。
 */

import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { ArrowUpDown, Search, X } from 'lucide-react';

import { collectTurnOutline, type TurnOutlineItem } from '@shared/turnOutline';
import type { RemoteMessage, RemoteTurnOutlineItem, RemoteTurnOutlineResult } from '../rpc/protocol';
import { client } from '../store/remoteStore';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { useT } from '../i18n';
import { haptics } from '../services/haptics';
import { BrandSpinner } from './BrandSpinner';
import { Sheet } from './Sheet';

/** 轮数达到该阈值才展示筛选输入框，短对话省出首屏直接看列表。 */
export const TURN_OUTLINE_SEARCH_MIN = 8;

export interface TurnOutlineSheetProps {
  open: boolean;
  onClose: () => void;
  sessionId: string;
  /** 本地已加载消息（含乐观 pending）。 */
  localMessages: RemoteMessage[];
  /** 本地窗口是否仍有未前插的更早消息（true 时走轻量 RPC 取全会话完整目录）。 */
  hasOlder: boolean;
  /** 当前会话是否在途运行中（末轮尚无回复摘要时展示生成中态）。 */
  turnBusy?: boolean;
  /** 对话正文滚动容器：打开瞬间采样一次当前视口所在轮次。 */
  scrollRef: RefObject<HTMLElement | null>;
  /** 选中某轮问答：关闭抽屉并交由宿主定位事务平滑跳转。 */
  onJump: (msgId: string) => void;
}

/** 合并服务端全量回合大纲与本地尚未落账的乐观提问（去重保序，重排 0-based turnIndex）。 */
export function mergeTurnOutlineItems(
  remoteItems: readonly RemoteTurnOutlineItem[] | null,
  localItems: readonly TurnOutlineItem[],
): TurnOutlineItem[] {
  if (!remoteItems) return [...localItems];
  const seenIds = new Set<string>();
  const seenTexts = new Set<string>();
  const merged: TurnOutlineItem[] = [];

  for (const item of remoteItems) {
    seenIds.add(item.id);
    if (item.question) seenTexts.add(item.question);
    merged.push({ ...item, turnIndex: merged.length });
  }
  for (const local of localItems) {
    if (seenIds.has(local.id)) continue;
    if (local.question && seenTexts.has(local.question)) continue;
    merged.push({ ...local, turnIndex: merged.length });
  }
  return merged;
}

function turnNodeTopInScroller(scroller: HTMLElement, node: HTMLElement): number {
  const sr = scroller.getBoundingClientRect();
  const nr = node.getBoundingClientRect();
  if (scroller.clientHeight > 0 && (sr.height > 0 || nr.height > 0 || nr.top !== 0 || sr.top !== 0)) {
    return nr.top - sr.top + scroller.scrollTop;
  }
  return node.offsetTop;
}

/** 按当前滚动视口位置判定「当前所在轮次」的提问消息 id（对齐桌面 TurnRail 35% 阅读线，兼顾贴底短末轮）。 */
export function resolveActiveTurnId(
  scroller: HTMLElement | null,
  turns: readonly TurnOutlineItem[],
): string | null {
  if (turns.length === 0) return null;
  if (!scroller) return turns[turns.length - 1]!.id;

  const nearBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 16;
  if (nearBottom) {
    for (let i = turns.length - 1; i >= 0; i--) {
      const turn = turns[i]!;
      const node = scroller.querySelector(`[data-msg-id="${turn.id}"]`);
      if (node instanceof HTMLElement && turnNodeTopInScroller(scroller, node) <= scroller.scrollTop + scroller.clientHeight - 16) {
        return turn.id;
      }
    }
  }

  const readingLine = scroller.scrollTop + scroller.clientHeight * 0.35;
  let candidate: string | null = null;
  let firstLoadedId: string | null = null;
  for (const turn of turns) {
    const node = scroller.querySelector(`[data-msg-id="${turn.id}"]`);
    if (!(node instanceof HTMLElement)) continue;
    if (firstLoadedId === null) firstLoadedId = turn.id;
    if (turnNodeTopInScroller(scroller, node) <= readingLine) {
      candidate = turn.id;
    } else {
      break;
    }
  }
  return candidate ?? firstLoadedId ?? turns[turns.length - 1]!.id;
}

export function TurnOutlineSheet({
  open,
  onClose,
  sessionId,
  localMessages,
  hasOlder,
  turnBusy = false,
  scrollRef,
  onJump,
}: TurnOutlineSheetProps): JSX.Element | null {
  const t = useT();
  const [query, setQuery] = useState('');
  const [desc, setDesc] = useState(false);
  const [remoteItems, setRemoteItems] = useState<RemoteTurnOutlineItem[] | null>(null);
  const [loadingRemote, setLoadingRemote] = useState(false);
  const [activeId, setActiveId] = useState<string | null>(null);

  const listContainerRef = useRef<HTMLDivElement>(null);
  const activeRowRef = useRef<HTMLButtonElement | null>(null);

  const handleClose = useCallback((): void => {
    setQuery('');
    onClose();
  }, [onClose]);

  useBackIntercept(open, handleClose, { modal: 'turn-outline' });

  // 切会话时清空上一会话的远端缓存
  useEffect(() => {
    setRemoteItems(null);
    setLoadingRemote(false);
  }, [sessionId]);

  const localTurns = useMemo(() => collectTurnOutline(localMessages), [localMessages]);

  // 打开抽屉且本地历史未完整时，拉一次全量轻量目录；本地已完整则无需发请求。
  useEffect(() => {
    if (!open) return;
    if (!hasOlder) {
      setRemoteItems(null);
      setLoadingRemote(false);
      return;
    }
    let alive = true;
    setLoadingRemote(true);
    void client
      .call<RemoteTurnOutlineResult>('session.getTurnOutline', { sessionId })
      .then((res) => {
        if (!alive) return;
        if (Array.isArray(res?.items)) setRemoteItems(res.items);
      })
      .catch(() => {
        /* 离线或旧桌面不支持时静默回退本地已加载窗口 */
      })
      .finally(() => {
        if (alive) setLoadingRemote(false);
      });
    return () => {
      alive = false;
    };
  }, [open, hasOlder, sessionId]);

  const turns = useMemo(
    () => mergeTurnOutlineItems(hasOlder ? remoteItems : null, localTurns),
    [hasOlder, remoteItems, localTurns],
  );

  // 打开瞬间（及全量目录返回后）采样当前视口所在轮次，并把列表自动居中到当前轮。
  useEffect(() => {
    if (!open) return;
    const id = resolveActiveTurnId(scrollRef.current, turns);
    setActiveId(id);
    const raf = requestAnimationFrame(() => {
      const box = listContainerRef.current;
      const row = activeRowRef.current;
      if (!box || !row) return;
      const targetTop = row.offsetTop - (box.clientHeight - row.offsetHeight) / 2;
      box.scrollTop = Math.max(0, targetTop);
    });
    return () => cancelAnimationFrame(raf);
  }, [open, turns, desc, scrollRef]);

  const displayed = useMemo(() => {
    const q = query.trim().toLowerCase();
    const base = desc ? [...turns].reverse() : turns;
    if (!q) return base;
    return base.filter((item) => {
      const idxLabel = `#${item.turnIndex + 1}`;
      return (
        idxLabel.includes(q) ||
        item.question.toLowerCase().includes(q) ||
        (item.heading ? item.heading.toLowerCase().includes(q) : false) ||
        (item.snippet ? item.snippet.toLowerCase().includes(q) : false)
      );
    });
  }, [turns, desc, query]);

  const lastTurnId = turns.length > 0 ? turns[turns.length - 1]!.id : null;
  const showSearch = turns.length >= TURN_OUTLINE_SEARCH_MIN;

  const handlePick = (msgId: string): void => {
    haptics.selection();
    setQuery('');
    onClose();
    onJump(msgId);
  };

  return (
    <Sheet
      open={open}
      onClose={handleClose}
      dock
      portal
      cardClassName="bg-bg text-ink flex max-h-[78vh] flex-col"
    >
      {/* 顶栏：无硬分割线（契约 1 / 234），展示标题 + 轮数微标 + 正倒序切换 + 正圆关闭钮 */}
      <div className="flex items-center justify-between px-4 pb-2 pt-3">
        <div className="flex min-w-0 items-center gap-2">
          <h3 className="truncate text-[15px] font-semibold tracking-tight text-ink">
            {t('turnOutline')}
          </h3>
          {turns.length > 0 && (
            <span className="shrink-0 font-mono text-[12px] tabular-nums text-ink-faint">
              {turns.length}
            </span>
          )}
          {loadingRemote && <BrandSpinner size={12} color="var(--accent)" />}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => {
              haptics.selection();
              setDesc((v) => !v);
            }}
            aria-label={desc ? t('turnOutlineOrderDesc') : t('turnOutlineOrderAsc')}
            className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
            style={desc ? { color: 'var(--accent)' } : undefined}
          >
            <ArrowUpDown size={15} />
          </button>
          <button
            type="button"
            onClick={() => {
              haptics.impact('light');
              handleClose();
            }}
            aria-label={t('close')}
            className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
          >
            <X size={16} />
          </button>
        </div>
      </div>

      {/* 按需搜索框：>= 8 轮才出现，rounded-[14px] 与 20px 抽屉顶角同心（契约 57），禁 autoFocus */}
      {showSearch && (
        <div className="px-4 pb-2 pt-1">
          <div className="relative flex items-center">
            <Search size={14} className="pointer-events-none absolute left-3 text-ink-faint" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('turnOutlineSearch')}
              className="w-full rounded-[14px] border border-line bg-bg-input py-2 pl-9 pr-8 text-[12.5px] text-ink outline-none transition focus:border-accent"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery('')}
                aria-label={t('close')}
                className="absolute right-2.5 flex h-5 w-5 items-center justify-center rounded-full text-ink-faint active:text-ink"
              >
                <X size={12} />
              </button>
            )}
          </div>
        </div>
      )}

      {/* 回合列表：no-scrollbar 零槽位抖动（契约 96 / 357），去嵌套框（契约 2） */}
      <div
        ref={listContainerRef}
        className="no-scrollbar min-h-0 flex-1 divide-y divide-line/30 overflow-y-auto px-3 pb-6 pt-1"
      >
        {displayed.length === 0 ? (
          <div className="py-8 text-center text-[12.5px] text-ink-faint">
            {t('turnOutlineEmpty')}
          </div>
        ) : (
          displayed.map((turn) => {
            const isCurrent = turn.id === activeId;
            const isPendingLast = turn.id === lastTurnId && turnBusy && !turn.heading && !turn.snippet;
            const subText =
              turn.heading && turn.snippet
                ? `${turn.heading} · ${turn.snippet}`
                : turn.heading || turn.snippet || (isPendingLast ? t('turnRailPending') : '');

            return (
              <button
                key={turn.id}
                ref={isCurrent ? activeRowRef : undefined}
                type="button"
                data-turn-outline-row={turn.id}
                data-turn-active={isCurrent ? '1' : undefined}
                onClick={() => handlePick(turn.id)}
                className="flex w-full items-start gap-2.5 rounded-xl px-2.5 py-2.5 text-left transition active:scale-[0.99] active:bg-bg-hover"
              >
                {/* 左槽：当前轮金色圆点 / 在途末轮 Spinner + 等宽序号（契约 149：不涂整行彩底） */}
                <span className="flex shrink-0 items-center gap-1.5 pt-0.5">
                  <span className="flex h-3.5 w-2.5 shrink-0 items-center justify-center">
                    {isPendingLast ? (
                      <BrandSpinner size={10} color="var(--accent)" />
                    ) : isCurrent ? (
                      <span
                        data-turn-active-dot=""
                        className="h-1.5 w-1.5 rounded-full bg-accent"
                      />
                    ) : null}
                  </span>
                  <span
                    className={`min-w-[24px] font-mono text-[11px] leading-5 tabular-nums ${
                      isCurrent ? 'font-semibold text-accent' : 'text-ink-faint'
                    }`}
                  >
                    #{turn.turnIndex + 1}
                  </span>
                </span>

                {/* 主列：第 1 行用户提问（最多 2 行，安全行高防切降部），第 2 行 AI 标题/摘要 */}
                <span className="min-w-0 flex-1">
                  <span className="block line-clamp-2 text-[13px] font-medium leading-normal text-ink">
                    {turn.question || t('pinnedQuestionImage')}
                  </span>
                  {subText && (
                    <span className="mt-0.5 block truncate text-[11.5px] leading-5 text-ink-faint">
                      {subText}
                    </span>
                  )}
                </span>
              </button>
            );
          })
        )}
      </div>
    </Sheet>
  );
}
