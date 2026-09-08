/**
 * LiveScreenPill — 输入框上方 rails 行条：browser/computer 工具活动（acting）时浮现，
 * 整行点按打开实时画面观测层。数据源 = store.toolActivity（session.toolActivity 推送，
 * 桌面按会话过滤投影）；无活动时整行消失（纯活动驱动，不做常驻入口——常驻入口在
 * 标题 ⋯ 菜单「画面观测」）。
 *
 * 样式遵循 rails 行条范式（GoalStatusPill 同款）：20px 定宽图标槽 + gap-1.5，
 * acting = BrandSpinner（会话状态图标统一映射：执行中一律 Lv1）。
 */
import { Globe, Monitor } from 'lucide-react';

import { useRemoteStore } from '../store/remoteStore';
import { BrandSpinner } from './BrandSpinner';
import { haptics } from '../services/haptics';
import { useT } from '../i18n';

export function LiveScreenPill({
  sessionId,
  separator,
  onOpen,
}: {
  sessionId: string;
  /** 上方还有别的行条时补分隔线（与 GoalStatusPill 的 separator 约定一致）。 */
  separator: boolean;
  onOpen: () => void;
}): JSX.Element | null {
  const t = useT();
  const act = useRemoteStore((s) => s.toolActivity[sessionId]);
  const browser = act?.browser?.acting ? act.browser : undefined;
  const computer = act?.computer?.acting ? act.computer : undefined;
  if (!browser && !computer) return null;
  // 并列时 browser 优先（与桌面 hub 的 auto 源选择同口径）。
  const kind = browser ? 'browser' : 'computer';
  const summary = (browser ?? computer)?.summary;
  return (
    <div
      className="bg-bg-panel"
      style={separator ? { borderTop: '1px solid color-mix(in srgb, var(--line) 40%, transparent)' } : undefined}
    >
      <button
        onClick={() => {
          haptics.impact('light');
          onOpen();
        }}
        className="flex w-full items-center gap-1.5 px-3 py-1 text-left text-[11.5px] active:bg-bg-hover"
        style={{ color: 'var(--ink-faint)' }}
      >
        <span className="flex h-5 w-5 shrink-0 items-center justify-center">
          {kind === 'browser' ? (
            <Globe size={12} style={{ color: 'var(--accent)' }} />
          ) : (
            <Monitor size={12} style={{ color: 'var(--accent)' }} />
          )}
        </span>
        <BrandSpinner size={11} />
        <span className="shrink-0 font-medium" style={{ color: 'var(--ink)' }}>
          {kind === 'browser' ? t('livePillBrowser') : t('livePillComputer')}
        </span>
        {summary && (
          <span className="min-w-0 flex-1 truncate text-[11px]" style={{ color: 'var(--ink-soft)' }}>
            {summary}
          </span>
        )}
        <span className="ml-auto shrink-0 font-medium" style={{ color: 'var(--accent)' }}>
          {t('livePillOpen')}
        </span>
      </button>
    </div>
  );
}

export default LiveScreenPill;
