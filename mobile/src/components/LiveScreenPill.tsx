/**
 * LiveScreenPill — 输入框上方 rails 行条：browser/computer 工具活动（acting）时浮现，
 * 整行点按打开实时画面观测层。数据源 = store.toolActivity（session.toolActivity 推送，
 * 桌面按会话过滤投影）。acting 是秒级瞬逝信号，父级经 useLinger 驻留挂载：结束后
 * 行条转为「操作了浏览器/电脑」定格态（BrandSpinner 定格）继续可点，倒计时结束才
 * 卸载；常驻入口另在标题 ⋯ 菜单「画面观测」。
 *
 * 样式遵循 rails 行条范式（GoalStatusPill 同款）：20px 定宽图标槽 + gap-1.5，
 * acting = BrandSpinner（会话状态图标统一映射：执行中一律 Lv1）。
 */
import { ChevronRight, Globe, Monitor } from 'lucide-react';

import { useRemoteStore } from '../store/remoteStore';
import type { RemoteToolActivity } from '../rpc/protocol';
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
  const browser = act?.browser;
  const computer = act?.computer;
  if (!browser && !computer) return null;
  // 源选择：acting 优先（双源并列时 browser 优先，与桌面 hub auto 源选择同口径）；
  // 双源均静默（驻留态）时取最近一次活动源。
  const pick: RemoteToolActivity = browser?.acting
    ? browser
    : computer?.acting
      ? computer
      : browser && computer
        ? (browser.at ?? 0) >= (computer.at ?? 0)
          ? browser
          : computer
        : (browser ?? computer)!;
  const acting = !!pick.acting;
  const kind = pick.kind;
  const label = acting
    ? kind === 'browser'
      ? t('livePillBrowser')
      : t('livePillComputer')
    : kind === 'browser'
      ? t('livePillBrowserRecent')
      : t('livePillComputerRecent');
  return (
    <div
      className="bg-transparent"
      style={separator ? { borderTop: '1px solid color-mix(in srgb, var(--line) 40%, transparent)' } : undefined}
    >
      <button
        onClick={() => {
          haptics.impact('light');
          onOpen();
        }}
        className="flex min-h-[34px] w-full items-center gap-1.5 px-3 py-1.5 text-left text-[11.5px] transition active:bg-ink/[0.04]"
        style={{ color: 'var(--ink-faint)' }}
      >
        <span className="flex h-5 w-5 shrink-0 items-center justify-center">
          {kind === 'browser' ? (
            <Globe size={12} style={{ color: 'var(--accent)' }} />
          ) : (
            <Monitor size={12} style={{ color: 'var(--accent)' }} />
          )}
        </span>
        <BrandSpinner size={11} color={acting ? 'var(--accent)' : 'var(--ink-faint)'} spinning={acting} />
        <span className="shrink-0 font-medium" style={{ color: 'var(--ink)' }}>
          {label}
        </span>
        {pick.summary && (
          <span className="min-w-0 flex-1 truncate text-[11px]" style={{ color: 'var(--ink-soft)' }}>
            {pick.summary}
          </span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-1.5 font-medium" style={{ color: 'var(--accent)' }}>
          <span className="shrink-0">{t('livePillOpen')}</span>
          <span className="flex h-5 w-5 shrink-0 items-center justify-center text-accent">
            <ChevronRight size={12} className="shrink-0" />
          </span>
        </span>
      </button>
    </div>
  );
}

export default LiveScreenPill;
