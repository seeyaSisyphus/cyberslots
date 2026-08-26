import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

import type { RemoteMessage } from '../rpc/protocol';

const STATUS_LABEL: Record<string, string> = {
  pending: '排队',
  in_progress: '执行中',
  completed: '完成',
  failed: '失败',
  canceled: '已取消',
  proposed: '提议',
};

/** MessageBubble — RemoteMessage 全类型渲染（规格 §5.4）：
 *  tool_call 只渲染标题+状态+耗时（不渲染 content/diff/patch）；
 *  历史 permission/ask_user 锁卡；markdown 走 react-markdown（默认转义 HTML）；
 *  user 消息可带本机预览图（乐观气泡）或 📷 计数徽标（历史投影只回传张数）。 */
export function MessageBubble({ msg, previews }: { msg: RemoteMessage; previews?: string[] }): JSX.Element | null {
  switch (msg.kind) {
    case 'user':
      return (
        <div className="flex justify-end">
          <div className="max-w-[85%] rounded-2xl rounded-br-md px-3 py-2 text-[13.5px]" style={{ background: 'var(--accent-soft)', color: 'var(--ink)' }}>
            {msg.steer && <div className="mb-0.5 text-[10px]" style={{ color: 'var(--ink-faint)' }}>steer</div>}
            {previews && previews.length > 0 && (
              <div className="mb-1 flex flex-wrap gap-1">
                {previews.map((u) => (
                  <img key={u} src={u} alt="" className="h-16 w-16 rounded-lg object-cover" />
                ))}
              </div>
            )}
            {!previews?.length && !!msg.imageCount && (
              <div className="mb-0.5 text-[11px]" style={{ color: 'var(--ink-faint)' }}>
                📷 {msg.imageCount} 张图片
              </div>
            )}
            <div className="whitespace-pre-wrap">{msg.text}</div>
          </div>
        </div>
      );
    case 'text':
      if (msg.planDoc) {
        return (
          <div className="rounded-xl border p-2" style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)' }}>
            <div className="mb-1 text-[10px] uppercase tracking-wide" style={{ color: 'var(--ink-faint)' }}>plan</div>
            <Md text={msg.text} />
          </div>
        );
      }
      return <Md text={msg.text} />;
    case 'thinking':
      return (
        <details className="rounded-lg px-2 py-1 text-[11.5px]" style={{ background: 'var(--bg-active)', color: 'var(--ink-faint)' }}>
          <summary>💭 思考{msg.durationMs ? ` · ${(msg.durationMs / 1000).toFixed(1)}s` : ''}</summary>
          <div className="mt-1 whitespace-pre-wrap">{msg.text}</div>
        </details>
      );
    case 'tool_call': {
      const color =
        msg.status === 'completed' ? 'var(--ok)' : msg.status === 'failed' || msg.status === 'canceled' ? 'var(--err)' : 'var(--warn)';
      return (
        <div className="flex items-baseline gap-2 rounded-lg border px-2 py-1.5 text-[11.5px]" style={{ borderColor: 'var(--line)' }}>
          <span style={{ color }}>●</span>
          <span className="min-w-0 flex-1 truncate">{msg.title || msg.toolName || msg.toolKind}</span>
          <span style={{ color: 'var(--ink-faint)' }}>{STATUS_LABEL[msg.status] ?? msg.status}</span>
          {msg.durationMs != null && (
            <span style={{ color: 'var(--ink-faint)' }}>{msg.durationMs >= 1000 ? `${(msg.durationMs / 1000).toFixed(1)}s` : `${msg.durationMs}ms`}</span>
          )}
        </div>
      );
    }
    case 'plan':
      return (
        <div className="rounded-xl border p-2" style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)' }}>
          {msg.entries.map((e, i) => (
            <div key={i} className="flex gap-1.5 text-[12px]">
              <span>{e.status === 'completed' ? '☑' : e.status === 'in_progress' ? '◐' : '○'}</span>
              <span style={{ color: e.status === 'completed' ? 'var(--ink-faint)' : undefined }}>{e.content}</span>
            </div>
          ))}
        </div>
      );
    case 'error':
      return (
        <div className="rounded-lg px-3 py-2 text-[12px]" style={{ background: 'color-mix(in srgb, var(--err) 10%, transparent)', color: 'var(--err)' }}>
          ✗ {msg.message}
        </div>
      );
    case 'system':
      return (
        <div className="text-center text-[11px]" style={{ color: 'var(--ink-faint)' }}>
          — {msg.text} —
        </div>
      );
    default:
      // turn_end 由 TurnStats 渲染（SessionPage 管线分流），不经过本组件。
      return null;
  }
}

function Md({ text }: { text: string }): JSX.Element {
  return (
    <div className="md-body">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: (props) => <a {...props} target="_blank" rel="noopener noreferrer" />,
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}
