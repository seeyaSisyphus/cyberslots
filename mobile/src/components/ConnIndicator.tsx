import { useRemoteStore } from '../store/remoteStore';
import { useT, t, type MobileMsgKey } from '../i18n';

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
 *  - compact=false (默认，首页底部导航右侧): 已连=绿实心 + 「已连接 · Nms」
 *  - compact=true (会话页输入框下方细小位置): 已连=绿实心 + 「Nms」
 */
export function ConnIndicator({ compact }: { compact?: boolean }): JSX.Element {
  const tLocal = useT();
  const connState = useRemoteStore((s) => s.connState);
  const latencyMs = useRemoteStore((s) => s.latencyMs);
  const v = connDotView(connState, latencyMs);
  const labelText = tLocal(v.labelKey);
  let label = labelText;
  if (connState === 'ready' && latencyMs != null) {
    label = compact ? `${latencyMs}ms` : `${labelText} · ${latencyMs}ms`;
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
        <span>{label}</span>
      </span>
    );
  }
  return (
    <span
      className="flex select-none items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11px] font-medium tabular-nums shadow-sm"
      style={{
        color: 'var(--ink-soft)',
        background: 'color-mix(in srgb, var(--bg-panel) 85%, transparent)',
        border: '1px solid color-mix(in srgb, var(--line) 60%, transparent)',
      }}
    >
      <span className={v.breathing ? 'breathe' : undefined} style={{ color: v.color }}>
        {v.glyph}
      </span>
      <span>{label}</span>
    </span>
  );
}
