import { useMemo, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { useDisplayConnState } from '../hooks/useConnStateGrace';
import { useRemoteStore } from '../store/remoteStore';
import { useT, t, type MobileMsgKey } from '../i18n';
import { haptics } from '../services/haptics';
import { ServerSelectSheet, getRelayCandidates } from './ServerSelectSheet';

/** 连接小圆点视图：已连=实心圆点（延迟分级：<=1500ms 绿，1500~3000ms 黄，>3000ms 红），重连中=琥珀空心呼吸，
 *  连接中=灰空心，未连接（掉线且未在重试）=红空心；文字统一 ink-faint。 */
export function connDotView(
  connState: string,
  latencyMs?: number | null,
): { glyph: string; color: string; labelKey: MobileMsgKey; breathing?: boolean } {
  if (connState === 'ready') {
    let color = 'var(--ok)';
    if (latencyMs != null) {
      if (latencyMs > 3000) {
        color = 'var(--err)';
      } else if (latencyMs > 1500) {
        color = 'var(--warn)';
      }
    }
    return { glyph: '●', color, labelKey: 'connConnected' };
  }
  if (connState === 'reconnecting') return { glyph: '◌', color: 'var(--warn)', labelKey: 'connReconnecting', breathing: true };
  if (connState === 'disconnected') return { glyph: '○', color: 'var(--err)', labelKey: 'connDisconnected' };
  return { glyph: '◌', color: 'var(--ink-faint)', labelKey: 'connConnecting' };
}

/** 统一连接与延迟指示器：
 *  - compact=false (默认，首页底部导航右侧): 已连=绿实心 + 「Nms」（多服务器时可点击弹出选择器）
 *  - compact=true (会话页输入框下方细小位置): 已连=绿实心 + 「Nms」
 */
export function ConnIndicator({ compact }: { compact?: boolean }): JSX.Element {
  const tLocal = useT();
  const connState = useDisplayConnState();
  const latencyMs = useRemoteStore((s) => s.latencyMs);
  const relayUrl = useRemoteStore((s) => s.relayUrl);
  const relayCandidates = useRemoteStore((s) => s.relayCandidates);
  const [sheetOpen, setSheetOpen] = useState(false);

  const candidates = useMemo(() => getRelayCandidates(relayUrl, relayCandidates), [relayUrl, relayCandidates]);
  const canSwitch = candidates.length > 1 && !compact;

  const v = connDotView(connState, latencyMs);
  const labelText = tLocal(v.labelKey);
  let label = labelText;
  if (connState === 'ready') {
    label = latencyMs != null ? `${latencyMs}ms` : '';
  }
  if (compact) {
    return (
      <span
        className="inline-flex select-none items-center gap-1 text-[9.5px] tabular-nums leading-none"
        style={{ color: 'var(--ink-faint)' }}
      >
        <span
          className={`h-1.5 w-1.5 shrink-0 rounded-full ${v.breathing ? 'breathe' : ''}`}
          style={{
            background: connState === 'disconnected' ? 'transparent' : v.color,
            border: connState === 'disconnected' ? `1px solid ${v.color}` : 'none',
          }}
        />
        {label ? <span>{label}</span> : null}
      </span>
    );
  }
  if (canSwitch) {
    return (
      <>
        <button
          type="button"
          onClick={() => {
            haptics.impact('light');
            setSheetOpen(true);
          }}
          className="flex select-none items-center gap-1.5 rounded-full px-3 py-1 text-[11.5px] font-medium tabular-nums transition-all duration-150 active:scale-95 cursor-pointer"
          style={{
            color: 'var(--ink-soft)',
            background: 'color-mix(in srgb, var(--bg-panel) 75%, transparent)',
            border: '1px solid color-mix(in srgb, var(--line) 30%, transparent)',
          }}
          aria-label={tLocal('relaySwitchTitle')}
        >
          <span className={v.breathing ? 'breathe' : undefined} style={{ color: v.color }}>
            {v.glyph}
          </span>
          {label ? <span>{label}</span> : null}
          <ChevronDown
            size={11}
            className={`shrink-0 text-ink-faint transition-transform duration-150 ${sheetOpen ? 'rotate-180' : ''}`}
          />
        </button>
        <ServerSelectSheet open={sheetOpen} onClose={() => setSheetOpen(false)} />
      </>
    );
  }
  return (
    <span
      className="flex select-none items-center gap-1.5 rounded-full px-3 py-1 text-[11.5px] font-medium tabular-nums"
      style={{
        color: 'var(--ink-soft)',
        background: 'color-mix(in srgb, var(--bg-panel) 75%, transparent)',
        border: '1px solid color-mix(in srgb, var(--line) 30%, transparent)',
      }}
    >
      <span className={v.breathing ? 'breathe' : undefined} style={{ color: v.color }}>
        {v.glyph}
      </span>
      {label ? <span>{label}</span> : null}
    </span>
  );
}
