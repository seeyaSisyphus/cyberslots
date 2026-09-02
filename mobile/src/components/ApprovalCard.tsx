import { useState, type ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Copy, Check, Lightbulb, Play } from 'lucide-react';

import type { PendingApproval } from '../rpc/protocol';
import { client, useRemoteStore } from '../store/remoteStore';
import { EngineIcon } from './EngineIcon';
import { Lightbox } from './Lightbox';
import { useT, useI18nStore } from '../i18n';
import { haptics } from '../services/haptics';
import { MdFenceScope } from './mdFence';
import MdPre from './MdCodeBlock';


/** 稳定 pre 渲染器：审批卡刷新时避免 ReactMarkdown 因 inline 组件函数身份变化
 *  而重建 <pre>，导致代码块横向滚动位置归零。 */
function StableMdPre({ children }: { children?: ReactNode }): JSX.Element {
  return <MdPre>{children}</MdPre>;
}
const KIND_MAIN: Record<string, true> = { allow_once: true, allow_always: true };
/** ApprovalCard — 审批/提问卡（规格 §5.4） */
export function ApprovalCard({ card, onDone, showSession = true }: { card: PendingApproval; onDone: () => void; showSession?: boolean }): JSX.Element {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [checked, setChecked] = useState<string[]>([]);
  const [note, setNote] = useState('');
  const [copied, setCopied] = useState(false);
  const [answered, setAnswered] = useState<string | null>(null);
  const host = useRemoteStore((s) => s.sessions.find((x) => x.id === card.sessionId));
  const respond = async (optionId: string | string[] | null, withNote?: string): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      await client.call('approval.respond', {
        sessionId: card.sessionId,
        requestId: card.requestId,
        optionId,
        note: withNote,
      });
      setAnswered(Array.isArray(optionId) ? optionId.join(', ') : optionId ?? withNote ?? t('confirm'));
      if (typeof optionId === 'string' && (optionId.includes('deny') || optionId.includes('reject') || optionId.includes('cancel'))) {
        haptics.notification('warning');
      } else {
        haptics.notification('success');
      }
      onDone();
    } catch {
      /* 失败保持卡片可重试 */
    } finally {
      setBusy(false);
    }
  };

  if (answered !== null) {
    return (
      <div className="rounded-xl border border-line bg-bg-panel p-3 opacity-60 shadow-sm">
        <div className="text-[12px] text-ink-faint">
          {t('answered')} {answered}
        </div>
      </div>
    );
  }

  return (
    <div
      className="rounded-xl border p-3.5 shadow-sm transition"
      style={{
        borderColor: card.dangerous ? 'var(--err)' : 'var(--line)',
        background: 'var(--bg)',
      }}
    >
      {showSession && (
        <div className="mb-1 flex items-center gap-1.5">
          <span className="flex shrink-0 self-center text-accent">
            <EngineIcon engine={host?.engine ?? ''} size={12} />
          </span>
          <span className="min-w-0 flex-1 truncate text-[11px] font-medium text-ink-soft" title={card.sessionId}>
            {host?.title ?? `Session ${card.sessionId.slice(0, 8)}`}
          </span>
        </div>
      )}
      <div className="flex items-baseline gap-2">
        {card.dangerous && <span className="h-1.5 w-1.5 shrink-0 self-center rounded-full bg-err" />}
        <span className="min-w-0 flex-1 text-[13px] font-medium text-ink">{card.title}</span>
        <span className="shrink-0 text-[10px] uppercase text-ink-faint">
          {card.origin ?? 'engine'}
        </span>
      </div>

      {card.planDocument || card.planReview ? (
        <div className="mt-2 space-y-2.5">
          {card.body && (
            <div className="relative overflow-hidden rounded-xl border border-line bg-bg-panel p-3">
              <div className="mb-1.5 flex items-center justify-between border-b border-line pb-1.5 text-[11px] text-ink-faint">
                <span className="flex items-center gap-1 font-medium text-ink-soft">
                  <Lightbulb size={12} className="text-accent" />
                  <span>{t('planReviewTitle')}</span>
                </span>
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard.writeText(card.body ?? '').then(() => {
                      setCopied(true);
                      setTimeout(() => setCopied(false), 1500);
                    });
                  }}
                  className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] text-ink-soft transition hover:bg-bg-hover hover:text-ink active:scale-95"
                >
                  {copied ? <Check size={11} className="text-ok" /> : <Copy size={11} />}
                  <span>{copied ? t('copied') : t('planCopy')}</span>
                </button>
              </div>
              <div className="max-h-60 overflow-y-auto pr-1 text-[12px]">
                <MdFenceScope text={card.body}>
                  <div className="md-body text-[12px] leading-relaxed">
                    <ReactMarkdown
                      remarkPlugins={[remarkGfm]}
                      components={{
                          pre: StableMdPre,
                        a: (props) => <a {...props} target="_blank" rel="noopener noreferrer" />,
                      }}
                    >
                      {card.body}
                    </ReactMarkdown>
                  </div>
                </MdFenceScope>
              </div>
            </div>
          )}

          {card.planDocument ? (
            <button
              disabled={busy}
              onClick={() => void respond('Yes')}
              className="flex w-full items-center justify-center gap-2 rounded-xl py-2.5 text-[13px] font-semibold text-white shadow-sm transition active:scale-[0.99]"
              style={{ background: 'var(--accent)', opacity: busy ? 0.5 : 1 }}
            >
              <Play size={14} fill="currentColor" />
              <span>{t('planImplement')}</span>
            </button>
          ) : (
            <div className="space-y-1.5 pt-0.5">
              {(() => {
                const primaryOptions = card.options.filter((o) => KIND_MAIN[o.kind] || /^approve/i.test(o.optionId) || o.optionId === 'true');
                const secondaryOptions = card.options.filter((o) => !KIND_MAIN[o.kind] && !/^approve/i.test(o.optionId) && o.optionId !== 'true');
                return (
                  <>
                    {primaryOptions.map((o) => (
                      <button
                        key={o.optionId}
                        disabled={busy}
                        onClick={() => void respond(o.optionId)}
                        className="flex w-full items-center justify-center gap-2 rounded-xl py-2.5 text-[13px] font-semibold text-white shadow-sm transition active:scale-[0.99]"
                        style={{ background: 'var(--accent)', opacity: busy ? 0.5 : 1 }}
                      >
                        <Play size={14} fill="currentColor" />
                        <span>{o.name}</span>
                      </button>
                    ))}
                    {secondaryOptions.length > 0 && (
                      <div className="flex gap-2">
                        {secondaryOptions.map((o) => (
                          <button
                            key={o.optionId}
                            disabled={busy}
                            onClick={() => void respond(o.optionId)}
                            className="flex-1 rounded-xl border border-line bg-bg-panel py-2 text-[12px] font-medium text-ink-soft transition hover:bg-bg-hover hover:text-ink active:scale-[0.99]"
                            style={{ opacity: busy ? 0.5 : 1 }}
                          >
                            {o.name}
                          </button>
                        ))}
                      </div>
                    )}
                  </>
                );
              })()}
            </div>
          )}
        </div>
      ) : (
        <>
          {(card.browserAction || card.computerAction) && <ActionPreview card={card} />}

          {card.body && !card.browserAction && !card.computerAction && (
            <p className="mt-1 line-clamp-4 whitespace-pre-wrap text-[11.5px] text-ink-soft">
              {card.body}
            </p>
          )}

          {card.isQuestion && card.multiSelect ? (
            <div className="mt-2 space-y-1.5">
              {card.options.map((o) => (
                <label key={o.optionId} className="flex items-baseline gap-2 text-[13px] text-ink">
                  <input
                    type="checkbox"
                    checked={checked.includes(o.optionId)}
                    onChange={(e) => setChecked(e.target.checked ? [...checked, o.optionId] : checked.filter((x) => x !== o.optionId))}
                  />
                  <span>{o.name}</span>
                </label>
              ))}
              <button
                disabled={busy || checked.length === 0}
                onClick={() => void respond(checked)}
                className="w-full rounded-lg py-1.5 text-[13px] font-medium text-white shadow-sm transition active:scale-[0.99]"
                style={{ background: 'var(--accent)', opacity: busy || checked.length === 0 ? 0.4 : 1 }}
              >
                {t('confirm')}
              </button>
            </div>
          ) : (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {card.options.map((o) => {
                const main = Boolean(KIND_MAIN[o.kind]);
                return (
                  <button
                    key={o.optionId}
                    disabled={busy}
                    onClick={() => void respond(o.optionId)}
                    className={`flex-1 rounded-lg px-2 py-1.5 text-[12.5px] font-medium shadow-sm transition active:scale-[0.99] ${
                      main ? 'text-white' : 'border border-line bg-bg-panel text-ink-soft hover:bg-bg-hover'
                    }`}
                    style={
                      main
                        ? { background: o.kind === 'allow_always' ? '#8a7a52' : 'var(--accent)', opacity: busy ? 0.5 : 1 }
                        : undefined
                    }
                  >
                    {o.name}
                  </button>
                );
              })}
            </div>
          )}

          {card.canBack && (
            <button
              disabled={busy}
              onClick={() => void respond('__back__')}
              className="mt-1.5 w-full rounded-lg py-1 text-[11.5px] text-ink-faint hover:text-ink-soft"
            >
              ← {useI18nStore.getState().locale === 'zh' ? '上一题' : 'Back'}
            </button>
          )}

          {card.isQuestion && (
            <div className="mt-2 flex gap-1.5">
              <input
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder={useI18nStore.getState().locale === 'zh' ? '或输入自定义回答…' : 'Or type custom reply…'}
                className="min-w-0 flex-1 rounded-lg border border-line bg-bg-input px-2.5 py-1.5 text-[12px] text-ink outline-none shadow-sm"
              />
              <button
                disabled={busy || !note.trim()}
                onClick={() => void respond(null, note.trim())}
                className="shrink-0 rounded-lg border border-line bg-bg px-3 py-1.5 text-[12px] text-ink shadow-sm hover:bg-bg-hover"
                style={{ opacity: !note.trim() ? 0.4 : 1 }}
              >
                {t('send')}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function ActionPreview({ card }: { card: PendingApproval }): JSX.Element {
  const a = card.browserAction;
  const c = card.computerAction;
  const [zoom, setZoom] = useState<string | null>(null);
  return (
    <div className="mt-1.5 space-y-1 text-ink-soft">
      {a && (
        <div className="rounded-lg border border-line bg-bg-panel p-2 text-[11.5px]">
          <div className="flex items-center gap-1 font-semibold text-ink">
            <span className="uppercase">{a.tool}</span>
            {a.selector && <span className="truncate font-mono text-[10.5px] text-ink-faint">{a.selector}</span>}
            {a.x != null && a.y != null && (
              <span className="font-mono text-[10.5px] text-ink-faint">({a.x}, {a.y})</span>
            )}
          </div>
          {a.summary && <div className="line-clamp-2 text-[11px]">{a.summary}</div>}
          {a.previewImage && (
            <img
              src={a.previewImage}
              alt="preview"
              onClick={() => setZoom(a.previewImage!)}
              className="mt-1.5 max-h-36 cursor-pointer rounded border border-line object-contain"
            />
          )}
        </div>
      )}
      {c && (
        <div className="rounded-lg border border-line bg-bg-panel p-2 text-[11.5px]">
          <div className="flex items-center gap-1 font-semibold text-ink">
            <span className="uppercase">{c.tool}</span>
            {c.x != null && c.y != null && (
              <span className="font-mono text-[10.5px] text-ink-faint">({c.x}, {c.y})</span>
            )}
          </div>
          {c.summary && <div className="line-clamp-2 text-[11px]">{c.summary}</div>}
          {c.previewImage && (
            <img
              src={c.previewImage}
              alt="preview"
              onClick={() => setZoom(c.previewImage!)}
              className="mt-1.5 max-h-36 cursor-pointer rounded border border-line object-contain"
            />
          )}
        </div>
      )}
      {zoom && <Lightbox src={zoom} onClose={() => setZoom(null)} />}
    </div>
  );
}
