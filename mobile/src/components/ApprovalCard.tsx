import { useState } from 'react';

import type { PendingApproval } from '../rpc/protocol';
import { client, useRemoteStore } from '../store/remoteStore';
import { EngineIcon } from './EngineIcon';
import { Lightbox } from './Lightbox';

const KIND_MAIN = new Set(['allow_once', 'allow_always']);

/** ApprovalCard — 审批/提问卡（规格 §5.4）：
 *  - 头部显示所属会话（引擎图标 + 标题）——审批 tab 多任务并行时先看清是哪个活；
 *  - 单选：按 options[].kind 渲染主/次按钮；
 *  - multiSelect：复选框 + 提交；canBack 出「上一题」（__back__）；
 *  - isQuestion 自由文本（proj1）：只提交 note；
 *  - planDocument=true：全文展示计划，唯一「按此计划实施」按钮（optionId='Yes'），无拒绝。
 *  showSession=false（会话页内弹卡，标题就在页头）时省去所属行。 */
export function ApprovalCard({ card, onDone, showSession = true }: { card: PendingApproval; onDone: () => void; showSession?: boolean }): JSX.Element {
  const [busy, setBusy] = useState(false);
  const [checked, setChecked] = useState<string[]>([]);
  const [note, setNote] = useState('');
  const [answered, setAnswered] = useState<string | null>(null);
  // 所属会话：从台账按 sessionId 解析（审批只来自手机可见会话，正常必命中；
  // 列表滞后等边界回退短 id 显示）。
  const host = useRemoteStore((s) => s.sessions.find((x) => x.id === card.sessionId));

  const respond = async (optionId: string | string[] | null, withNote?: string): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      await client.call('approval.respond', { sessionId: card.sessionId, requestId: card.requestId, optionId, note: withNote });
      setAnswered(Array.isArray(optionId) ? optionId.join('+') : (withNote && !optionId ? `✎ ${withNote}` : optionId ?? ''));
      onDone();
    } catch {
      /* 失败保持卡片可重试 */
    } finally {
      setBusy(false);
    }
  };

  if (answered !== null) {
    return (
      <div className="rounded-xl border p-3" style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)', opacity: 0.6 }}>
        <div className="text-[12px]" style={{ color: 'var(--ink-faint)' }}>
          已处理 {answered}
        </div>
      </div>
    );
  }

  return (
    <div
      className={`rounded-xl border p-3 ${card.dangerous ? '' : ''}`}
      style={{ borderColor: card.dangerous ? 'var(--err)' : 'var(--line)', background: 'var(--bg-panel)' }}
    >
      {showSession && (
        <div className="mb-1 flex items-center gap-1.5">
          <span className="flex shrink-0 self-center" style={{ color: 'var(--accent)' }}>
            <EngineIcon engine={host?.engine ?? ''} size={12} />
          </span>
          <span className="min-w-0 flex-1 truncate text-[11px] font-medium" style={{ color: 'var(--ink-soft)' }} title={card.sessionId}>
            {host?.title ?? `会话 ${card.sessionId.slice(0, 8)}`}
          </span>
        </div>
      )}
      <div className="flex items-baseline gap-2">
        {card.dangerous && <span className="h-1.5 w-1.5 shrink-0 self-center rounded-full" style={{ background: 'var(--err)' }} />}
        <span className="min-w-0 flex-1 text-[13px] font-medium">{card.title}</span>
        <span className="shrink-0 text-[10px] uppercase" style={{ color: 'var(--ink-faint)' }}>
          {card.origin ?? 'engine'}
        </span>
      </div>

      {/* planDocument 卡：计划全文 + 唯一「按此计划实施」，无拒绝按钮 */}
      {card.planDocument ? (
        <>
          {card.body && (
            <pre className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap rounded-lg p-2 text-[11px]" style={{ background: 'var(--bg-active)', color: 'var(--ink-soft)' }}>
              {card.body}
            </pre>
          )}
          <button
            disabled={busy}
            onClick={() => void respond('Yes')}
            className="mt-2 w-full rounded-lg py-1.5 text-[13px] font-medium text-white"
            style={{ background: 'var(--accent)', opacity: busy ? 0.5 : 1 }}
          >
            按此计划实施
          </button>
        </>
      ) : (
        <>
          {/* 工具层动作回放摘要 */}
          {(card.browserAction || card.computerAction) && <ActionPreview card={card} />}

          {card.body && !card.browserAction && !card.computerAction && (
            <p className="mt-1 line-clamp-4 whitespace-pre-wrap text-[11.5px]" style={{ color: 'var(--ink-soft)' }}>
              {card.body}
            </p>
          )}

          {/* 多选提问：复选框 + 提交 */}
          {card.isQuestion && card.multiSelect ? (
            <div className="mt-2 space-y-1.5">
              {card.options.map((o) => (
                <label key={o.optionId} className="flex items-baseline gap-2 text-[13px]">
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
                className="w-full rounded-lg py-1.5 text-[13px] font-medium text-white"
                style={{ background: 'var(--accent)', opacity: busy || checked.length === 0 ? 0.4 : 1 }}
              >
                提交所选
              </button>
            </div>
          ) : (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {card.options.map((o) => {
                const main = KIND_MAIN.has(o.kind);
                return (
                  <button
                    key={o.optionId}
                    disabled={busy}
                    onClick={() => void respond(o.optionId)}
                    className={`flex-1 rounded-lg px-2 py-1.5 text-[12.5px] font-medium transition ${
                      main ? 'text-white' : ''
                    }`}
                    style={
                      main
                        ? { background: o.kind === 'allow_always' ? '#8a7a52' : 'var(--accent)', opacity: busy ? 0.5 : 1 }
                        : { border: '1px solid var(--line)', color: 'var(--ink-soft)' }
                    }
                  >
                    {o.name}
                  </button>
                );
              })}
            </div>
          )}

          {/* 回上一题 */}
          {card.canBack && (
            <button
              disabled={busy}
              onClick={() => void respond('__back__')}
              className="mt-1.5 w-full rounded-lg py-1 text-[11.5px]"
              style={{ color: 'var(--ink-faint)' }}
            >
              ← 上一题
            </button>
          )}

          {/* 提问自由文本：只提交 note */}
          {card.isQuestion && (
            <div className="mt-2 flex gap-1.5">
              <input
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="或输入自定义回答…"
                className="min-w-0 flex-1 rounded-lg px-2 py-1.5 text-[12px] outline-none"
                style={{ background: 'var(--bg-input)', border: '1px solid var(--line)', color: 'var(--ink)' }}
              />
              <button
                disabled={busy || !note.trim()}
                onClick={() => void respond(null, note.trim())}
                className="shrink-0 rounded-lg px-3 py-1.5 text-[12px]"
                style={{ border: '1px solid var(--line)', opacity: !note.trim() ? 0.4 : 1 }}
              >
                仅提交文本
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
  // 审批截图（browser/computer 实时卡带 data URL）：点击全屏放大看清目标区域。
  const [zoom, setZoom] = useState<string | null>(null);
  return (
    <div className="mt-1.5 space-y-1">
      {a?.previewImage && (
        <img
          src={a.previewImage}
          alt=""
          onClick={() => setZoom(a.previewImage!)}
          className="max-h-40 w-full cursor-zoom-in rounded-lg object-cover active:opacity-80"
        />
      )}
      {c?.previewImage && (
        <img
          src={c.previewImage}
          alt=""
          onClick={() => setZoom(c.previewImage!)}
          className="max-h-40 w-full cursor-zoom-in rounded-lg object-cover active:opacity-80"
        />
      )}
      <div className="text-[11px] leading-relaxed" style={{ color: 'var(--ink-soft)' }}>
        {a && (
          <>
            <div>
              🌐 {a.tool} · {a.tier} — {a.summary}
            </div>
            {a.selector && <div style={{ fontFamily: 'monospace' }}>target: {a.selector}</div>}
            {typeof a.x === 'number' && typeof a.y === 'number' && (
              <div>
                click @ ({a.x}, {a.y})
              </div>
            )}
            {a.sensitive && <div style={{ color: 'var(--err)' }}>⚠ 敏感字段输入</div>}
            {a.dataAccess && (
              <div style={{ color: 'var(--warn)' }}>
                ⚠ 数据访问：{a.dataAccess.category} · {a.dataAccess.title}
                {a.dataAccess.values || a.dataAccess.includeBody ? '（含内容值，恒审批）' : ''}
              </div>
            )}
          </>
        )}
        {c && (
          <>
            <div>
              🖥️ {c.tool} · {c.tier} — {c.summary}
            </div>
            {c.targetApp && <div>目标窗口：{c.targetApp}</div>}
            {typeof c.x === 'number' && typeof c.y === 'number' && (
              <div>
                坐标 ({c.x}, {c.y})
              </div>
            )}
          </>
        )}
        {(a?.outbound || c?.outbound) && (
          <div style={{ color: 'var(--ink-faint)' }}>
            外发知悉：{(a?.outbound ?? c?.outbound)?.captures} → {(a?.outbound ?? c?.outbound)?.endpoint}
          </div>
        )}
      </div>
      <Lightbox src={zoom} onClose={() => setZoom(null)} />
    </div>
  );
}
