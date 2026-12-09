/**
 * AtSessionSheet — 移动端 `@@` 对话引用/委派补全浮层（与 SlashSheet 同款位置与动画）。
 *
 * 手机端无拖拽，全部跨对话关联均由 `@@` 触发：
 * - 行内默认展示目标会话 + 工作区/归档/轮次标签；
 * - 整行点选 = `📖 读`，右侧按钮可一键切 `⚡ 派`（已归档目标禁用派发）。
 */

import { Fragment, useEffect, useState } from 'react';
import { BookOpen, Zap } from 'lucide-react';

import type { SessionLinkCandidate, SessionLinkMode } from '@shared/sessionLink';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { useT } from '../i18n';
import { client } from '../store/remoteStore';
import { BrandSpinner } from './BrandSpinner';
import { EngineIcon } from './EngineIcon';

export interface AtSessionSheetProps {
  sessionId: string;
  query: string | null;
  onPick: (candidate: SessionLinkCandidate, mode: SessionLinkMode) => void;
  onDismiss: () => void;
  inside?: boolean;
}

export function AtSessionSheet({
  sessionId,
  query,
  onPick,
  onDismiss,
  inside = false,
}: AtSessionSheetProps): JSX.Element | null {
  const t = useT();
  const [items, setItems] = useState<SessionLinkCandidate[]>([]);
  const [loading, setLoading] = useState(false);

  const open = query !== null;
  useBackIntercept(open, onDismiss, { modal: 'at-session-sheet' });

  useEffect(() => {
    if (query === null) return;
    let live = true;
    setLoading(true);
    const delay = query.length > 0 ? 80 : 0;
    const timer = setTimeout(() => {
      void client
        .call<{ items?: SessionLinkCandidate[] } | SessionLinkCandidate[]>(
          'sessionLink.listCandidates',
          { hostSessionId: sessionId, query, includeArchived: false },
          15_000,
        )
        .then((res) => {
          if (!live) return;
          const list = Array.isArray(res) ? res : Array.isArray(res?.items) ? res.items : [];
          setItems(list.slice(0, 24));
        })
        .catch(() => live && setItems([]))
        .finally(() => live && setLoading(false));
    }, delay);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [sessionId, query]);

  if (query === null) return null;

  const hasWorkspaceGroups =
    items.some((item) => item.sameWorkspace) && items.some((item) => !item.sameWorkspace);

  return (
    <div
      data-at-session-sheet=""
      className={`view-enter overflow-hidden rounded-2xl shadow-lg ${inside ? 'absolute bottom-14 left-3.5 right-3.5 z-30' : 'mb-1.5'}`}
      style={{ border: '1px solid var(--line)', background: 'var(--bg-input)' }}
    >
      <div className="flex items-center justify-between gap-2 border-b border-line/60 px-3 py-1.5 text-[10.5px] text-ink-faint">
        <span className="truncate font-mono text-accent">@@{query || '*'}</span>
        <span className="shrink-0">{t('sessionLinkMobileMenuHint')}</span>
      </div>
      <div className="no-scrollbar max-h-60 overflow-y-auto py-1">
        {loading && items.length === 0 ? (
          <div className="flex items-center gap-2 px-3 py-3 text-[12.5px] text-ink-faint">
            <BrandSpinner size={12} color="var(--accent)" />
            <span>{t('loading')}</span>
          </div>
        ) : items.length === 0 ? (
          <div className="px-3 py-3 text-[12.5px] text-ink-faint">
            {query ? t('sessionLinkNoMatches') : t('sessionLinkEmptyCandidates')}
          </div>
        ) : (
          items.map((item, i) => {
            const showGroup =
              hasWorkspaceGroups &&
              (i === 0 || Boolean(items[i - 1]?.sameWorkspace) !== Boolean(item.sameWorkspace));
            return (
              <Fragment key={item.sessionId}>
                {showGroup && (
                  <div className="px-3 pb-0.5 pt-1.5 text-[10px] font-medium text-ink-faint">
                    {item.sameWorkspace ? t('sessionLinkSameWorkspace') : t('sessionLinkOtherWorkspace')}
                  </div>
                )}
                <div className="flex items-center gap-1.5 px-2 py-1">
                  <button
                    type="button"
                    onClick={() => onPick(item, 'read')}
                    className="flex min-w-0 flex-1 items-center gap-2 rounded-xl px-1.5 py-1 text-left transition active:opacity-70"
                  >
                    <EngineIcon engine={item.engine} size={14} className="shrink-0 text-ink-soft" />
                    <span className="min-w-0 flex-1">
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">
                          {item.title}
                        </span>
                        {item.archived && (
                          <span className="shrink-0 rounded bg-bg-panel px-1 py-0.5 text-[9.5px] text-ink-faint">
                            {t('sessionLinkArchivedBadge')}
                          </span>
                        )}
                        {!item.sameWorkspace && (
                          <span className="shrink-0 rounded bg-info/10 px-1 py-0.5 text-[9.5px] text-info">
                            {t('sessionLinkCrossWorkspaceBadge')}
                          </span>
                        )}
                      </span>
                      <span className="mt-0.5 block truncate text-[10.5px] text-ink-faint">
                        {t('sessionLinkTurnCount', { n: item.turnCount })}
                      </span>
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => onPick(item, 'read')}
                    aria-label={t('sessionLinkModeReadLabel')}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-info/35 bg-info/10 px-2 py-1 text-[11px] font-medium text-info active:opacity-70"
                  >
                    <BookOpen size={11} />
                    <span>{t('sessionLinkModeRead')}</span>
                  </button>
                  <button
                    type="button"
                    disabled={item.archived}
                    onClick={() => onPick(item, 'dispatch')}
                    aria-label={t('sessionLinkModeDispatchLabel')}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-accent/40 bg-accent/12 px-2 py-1 text-[11px] font-medium text-accent active:opacity-70 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <Zap size={11} />
                    <span>{t('sessionLinkModeDispatch')}</span>
                  </button>
                </div>
              </Fragment>
            );
          })
        )}
      </div>
    </div>
  );
}
