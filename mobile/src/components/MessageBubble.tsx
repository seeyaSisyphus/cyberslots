import { useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

import type { RemoteMessage } from '../rpc/protocol';
import { BrandSpinner } from './BrandSpinner';
import { Lightbox } from './Lightbox';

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
 *  user 消息可带本机预览图（乐观气泡）或 📷 计数徽标（历史投影只回传张数）；
 *  图片（附件预览 / 正文 markdown 图）点击全屏放大查看。 */
export function MessageBubble({ msg, previews }: { msg: RemoteMessage; previews?: string[] }): JSX.Element | null {
  // 图片灯箱：本气泡内任意图（附件预览/markdown 图）共用一个全屏查看器。
  const [zoom, setZoom] = useState<string | null>(null);
  switch (msg.kind) {
    case 'user':
      return (
        <div className="flex justify-end">
          <div className="max-w-[85%] rounded-2xl px-3 py-2 text-[13.5px]" style={{ background: 'var(--accent-soft)', color: 'var(--ink)' }}>
            {msg.steer && <div className="mb-0.5 text-[10px]" style={{ color: 'var(--ink-faint)' }}>steer</div>}
            {previews && previews.length > 0 && (
              <div className="mb-1 flex flex-wrap gap-1">
                {previews.map((u) => (
                  <img
                    key={u}
                    src={u}
                    alt=""
                    onClick={() => setZoom(u)}
                    className="h-16 w-16 cursor-zoom-in rounded-lg object-cover active:opacity-70"
                  />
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
          <Lightbox src={zoom} onClose={() => setZoom(null)} />
        </div>
      );
    case 'text':
      if (msg.planDoc) {
        return (
          <div className="rounded-xl border p-2" style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)' }}>
            <div className="mb-1 text-[10px] uppercase tracking-wide" style={{ color: 'var(--ink-faint)' }}>plan</div>
            <Md text={msg.text} onImage={setZoom} />
            <Lightbox src={zoom} onClose={() => setZoom(null)} />
          </div>
        );
      }
      return (
        <>
          <Md text={msg.text} onImage={setZoom} />
          <Lightbox src={zoom} onClose={() => setZoom(null)} />
        </>
      );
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
        <div className="overflow-hidden rounded-lg border" style={{ borderColor: 'var(--line)' }}>
          <div className="flex flex-col gap-1.5 px-3 py-2.5">
            {msg.entries.map((e, i) => (
              <div key={i} className="flex items-baseline gap-2 text-[13px]">
                {e.status === 'completed' ? (
                  <CircleCheckIcon size={13} style={{ color: 'var(--ink-faint)' }} />
                ) : e.status === 'in_progress' ? (
                  <BrandSpinner size={13} color="var(--accent)" />
                ) : (
                  <CircleIcon size={11} style={{ color: 'var(--ink-faint)' }} />
                )}
                <span
                  style={{
                    color: e.status === 'completed' ? 'var(--ink-soft)' : e.status === 'in_progress' ? 'var(--ink)' : 'var(--ink)',
                    fontWeight: e.status === 'in_progress' ? 500 : undefined,
                  }}
                >
                  {e.content}
                </span>
              </div>
            ))}
          </div>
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

/** 待办圆圈 — 桌面 lucide Circle 同路径。 */
function CircleIcon({ size, style }: { size: number; style?: React.CSSProperties }): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="shrink-0 self-center"
      style={style}
    >
      <circle cx="12" cy="12" r="10" />
    </svg>
  );
}

/** 完成圆圈勾 — 桌面 lucide CircleCheck 同路径。 */
function CircleCheckIcon({ size, style }: { size: number; style?: React.CSSProperties }): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="shrink-0 self-center"
      style={style}
    >
      <circle cx="12" cy="12" r="10" />
      <path d="m9 12 2 2 4-4" />
    </svg>
  );
}


function Md({ text, onImage }: { text: string; onImage: (src: string) => void }): JSX.Element {
  return (
    <div className="md-body">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: (props) => <a {...props} target="_blank" rel="noopener noreferrer" />,
          img: (props) => (
            <img
              {...props}
              onClick={() => typeof props.src === 'string' && onImage(props.src)}
              className="max-w-full cursor-zoom-in rounded-lg"
              style={{ maxHeight: 320, objectFit: 'contain' }}
            />
          ),
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}
