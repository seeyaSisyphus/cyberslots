/**
 * ServerSelectSheet — 移动端连接服务器选择器抽屉。
 *
 * 当连接服务器数量大于 1 时，由首页右下角的延迟卡片点击唤起，
 * 支持在多条链路（局域网地址、中继地址等）之间立即切换。
 */

import { useMemo } from 'react';
import { createPortal } from 'react-dom';
import { Server, X } from 'lucide-react';
import { useRemoteStore } from '../store/remoteStore';
import { useT } from '../i18n';
import { haptics } from '../services/haptics';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { Sheet } from './Sheet';

/** 规范化并去重候选服务器列表 */
export function getRelayCandidates(relayUrl: string, relayCandidates?: string[]): string[] {
  const list = [relayUrl, ...(relayCandidates || [])]
    .map((u) => (typeof u === 'string' ? u.trim() : ''))
    .filter((u) => u.length > 0);
  return Array.from(new Set(list));
}

export interface ServerSelectSheetProps {
  open: boolean;
  onClose: () => void;
}

export function ServerSelectSheet({ open, onClose }: ServerSelectSheetProps): JSX.Element | null {
  const t = useT();
  const relayUrl = useRemoteStore((s) => s.relayUrl);
  const relayCandidates = useRemoteStore((s) => s.relayCandidates);
  const switchRelay = useRemoteStore((s) => s.switchRelay);
  const showToast = useRemoteStore((s) => s.showToast);

  useBackIntercept(open, onClose, { modal: 'server-select' });

  const candidates = useMemo(() => getRelayCandidates(relayUrl, relayCandidates), [relayUrl, relayCandidates]);

  if (!open && typeof document === 'undefined') return null;

  const content = (
    <Sheet open={open} onClose={onClose} dock={false} cardClassName="bg-bg text-ink max-w-sm">
      {/* 顶部标题栏：去硬线，通过自然留白和徽标展现层级 */}
      <div className="flex items-center justify-between pb-3">
        <div className="flex items-center gap-2">
          <div
            className="flex h-6 w-6 items-center justify-center rounded-lg text-accent"
            style={{ background: 'var(--accent-soft)' }}
          >
            <Server size={13} strokeWidth={2.2} />
          </div>
          <h3 className="text-[14px] font-semibold tracking-tight text-ink">
            {t('relaySwitchTitle')}
          </h3>
        </div>
        <button
          type="button"
          onClick={() => {
            haptics.impact('light');
            onClose();
          }}
          className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
          aria-label={t('close')}
        >
          <X size={15} />
        </button>
      </div>

      {/* 候选服务器列表 */}
      <div className="no-scrollbar max-h-[50vh] space-y-1.5 overflow-y-auto">
        {candidates.map((url) => {
          const active = url === relayUrl;
          return (
            <button
              key={url}
              type="button"
              disabled={active}
              onClick={() => {
                haptics.impact('light');
                switchRelay(url);
                showToast(t('relaySwitchDone'));
                onClose();
              }}
              className={`flex w-full items-center gap-2.5 rounded-xl px-3 py-2.5 text-left transition ${
                active
                  ? 'cursor-default'
                  : 'hover:bg-bg-hover active:bg-bg-hover active:scale-[0.99]'
              }`}
              style={
                active
                  ? {
                      background: 'color-mix(in srgb, var(--bg-panel) 90%, transparent)',
                      border: '1px solid color-mix(in srgb, var(--line) 60%, transparent)',
                    }
                  : undefined
              }
            >
              <span
                className={`h-2 w-2 shrink-0 rounded-full ${
                  active ? 'bg-ok' : 'bg-ink-faint'
                }`}
              />
              <span
                className={`min-w-0 flex-1 truncate font-mono text-[12px] ${
                  active ? 'font-medium text-ink' : 'text-ink-soft'
                }`}
              >
                {url}
              </span>
              {active && (
                <span
                  className="shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium leading-[14px]"
                  style={{
                    background: 'var(--bg-active)',
                    color: 'var(--ink-soft)',
                  }}
                >
                  {t('relayActiveBadge')}
                </span>
              )}
            </button>
          );
        })}
      </div>

    </Sheet>
  );

  if (typeof document === 'undefined') return content;
  return createPortal(content, document.body);
}
