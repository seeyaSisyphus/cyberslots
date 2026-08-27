import { useRemoteStore } from '../store/remoteStore';

/** 连接小圆点视图：已连=绿实心，重连中=琥珀空心呼吸，
 *  连接中=灰空心，未连接（掉线且未在重试）=红空心；文字统一 ink-faint。 */
export function connDotView(connState: string): { glyph: string; color: string; label: string; breathing?: boolean } {
  if (connState === 'ready') return { glyph: '●', color: 'var(--ok)', label: '已连接' };
  if (connState === 'reconnecting') return { glyph: '◌', color: 'var(--warn)', label: '重连中…', breathing: true };
  if (connState === 'disconnected') return { glyph: '○', color: 'var(--err)', label: '未连接' };
  return { glyph: '◌', color: 'var(--ink-faint)', label: '连接中…' };
}

/** 统一连接与延迟指示器：
 *  - compact=false (默认，首页底部导航右侧): 已连=绿实心 + 「已连接 · Nms」
 *  - compact=true (会话页输入框下方细小位置): 已连=绿实心 + 「Nms」
 */
export function ConnIndicator({ compact }: { compact?: boolean }): JSX.Element {
  const connState = useRemoteStore((s) => s.connState);
  const latencyMs = useRemoteStore((s) => s.latencyMs);
  const v = connDotView(connState);
  let label = v.label;
  if (connState === 'ready' && latencyMs != null) {
    label = compact ? `${latencyMs}ms` : `${v.label} · ${latencyMs}ms`;
  }
  if (compact) {
    return (
      <span
        className="inline-flex items-center gap-1 select-none text-[9.5px] leading-none tabular-nums"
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
      className="flex items-center gap-1 text-[11px] tabular-nums select-none"
      style={{ color: 'var(--ink-faint)' }}
    >
      <span className={v.breathing ? 'breathe' : undefined} style={{ color: v.color }}>
        {v.glyph}
      </span>
      <span>{label}</span>
    </span>
  );
}
