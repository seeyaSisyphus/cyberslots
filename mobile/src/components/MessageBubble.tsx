import { isValidElement, useState, type ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

import type { RemoteMessage } from '../rpc/protocol';
import { BrandSpinner } from './BrandSpinner';
import { Lightbox } from './Lightbox';
import { ThinkingBlock } from './TurnParts';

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
      return <ThinkingBlock msg={msg} />;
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
      return <TodoCard entries={msg.entries} />;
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

/** 待办卡片 — 桌面 TodoCard / PlanWidget 像素移植：折叠箭头 + 待办标题 + 进度计数 Header。 */
function TodoCard({ entries }: { entries: Extract<RemoteMessage, { kind: 'plan' }>['entries'] }): JSX.Element | null {
  const [open, setOpen] = useState(true);
  if (!entries || entries.length === 0) return null;
  const done = entries.filter((e) => e.status === 'completed').length;
  const total = entries.length;

  return (
    <div className="overflow-hidden rounded-lg border text-[13px] transition" style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)' }}>
      <button
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left"
      >
        <ChevronRight
          size={12}
          className={`shrink-0 transition-transform ${open ? 'rotate-90' : ''}`}
          style={{ color: 'var(--ink-faint)' }}
        />
        <span className="shrink-0 font-medium" style={{ color: 'var(--ink)' }}>
          待办
        </span>
        <span className="flex-1" />
        <span className="shrink-0 font-mono text-[11.5px] tabular-nums" style={{ color: 'var(--ink-faint)' }}>
          {done}/{total}
        </span>
      </button>
      {open && (
        <div className="flex flex-col gap-1.5 border-t px-3 py-2.5" style={{ borderColor: 'var(--line)' }}>
          {entries.map((e, i) => (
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
      )}
    </div>
  );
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


function nodeText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join('');
  if (isValidElement(node)) return nodeText((node.props as { children?: ReactNode }).children);
  return '';
}

function Md({ text, onImage }: { text: string; onImage: (src: string) => void }): JSX.Element {
  return (
    <div className="md-body">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          pre: (props) => {
            // 空代码块（裸围栏碎片）没有可读内容，不渲染成灰块/空白卡。
            if (!nodeText(props.children).trim()) return null;
            return <pre>{props.children}</pre>;
          },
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
