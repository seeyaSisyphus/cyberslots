import { useState } from 'react';
import { Copy, Check, Lightbulb, Play, ChevronRight, ChevronLeft, ChevronDown, SendHorizonal, X } from 'lucide-react';

import type { PendingApproval } from '../rpc/protocol';
import { client, useRemoteStore } from '../store/remoteStore';
import { EngineIcon } from './EngineIcon';
import { Lightbox } from './Lightbox';
import { useT, useI18nStore } from '../i18n';
import { useCopyFeedback } from '../hooks/useCopyFeedback';
import { haptics } from '../services/haptics';
import { KIND_MAIN, isRejectOption } from '@shared/approvalOptions';
import { MdShell } from './MdBody';
import type { OpenLocalFile } from './MobileMdLink';
/** ApprovalCard — 审批/提问卡（规格 §5.4） */
export function ApprovalCard({
  card,
  onDone,
  onClose,
  onSnooze,
  showSession = true,
  dock = false,
  onOpenFile,
}: {
  card: PendingApproval;
  onDone: () => void;
  /**
   * **取消该提问**（与桌面提问卡右上角 ✕「关闭（取消该提问）」同义）：真发应答，
   * 引擎收到「用户取消」。仅提问卡有取消入口 —— 审批卡不设（桌面同规：审批必须
   * 明确「允许/拒绝」，不替用户做沉默的拒绝决定），故传了也不渲染。
   */
  onClose?: () => void;
  /**
   * **收起**（与桌面 ▼「稍后决定」同义）：不答复引擎、引擎保持等待，
   * 从流内 Waiting 行重开。**两种卡都有**。
   */
  onSnooze?: () => void;
  showSession?: boolean;
  dock?: boolean;
  /** 计划正文里的本地文件链接出口（打开会话文件预览）；未传则链接不外跳、不动作。 */
  onOpenFile?: OpenLocalFile;
}): JSX.Element {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [checked, setChecked] = useState<string[]>([]);
  const [note, setNote] = useState('');
  // 复制反馈统一走 useCopyFeedback（成功/失败都有触觉反馈、定时器随卸载清理）。
  const { isCopied, copy } = useCopyFeedback();
  const [answered, setAnswered] = useState<string | null>(null);
  const host = useRemoteStore((s) => s.sessions.find((x) => x.id === card.sessionId));
  const isZh = useI18nStore.getState().locale === 'zh';
  const foundSkip = card.isQuestion ? card.options.find(isRejectOption) : undefined;
  const skipOption = foundSkip && card.options.length > 1 ? foundSkip : undefined;
  const choices = card.isQuestion ? (skipOption ? card.options.filter((o) => o !== skipOption) : card.options) : card.options;
  const isPlan = Boolean(card.planDocument || card.planReview);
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
      <div className="rounded-2xl border border-line bg-bg-panel p-3 opacity-60 shadow-sm">
        <div className="text-[12px] text-ink-faint">
          {t('answered')} {answered}
        </div>
      </div>
    );
  }
  if (isPlan) {
    const allowAlwaysOpt = card.options.find((o) => o.kind === 'allow_always' || o.optionId.includes('always'));
    const rejectOpt = card.options.find(isRejectOption);
    const primaryApproveOpt =
      card.options.find(
        (o) => (KIND_MAIN[o.kind] || /^approve/i.test(o.optionId) || o.optionId === 'true') && o !== allowAlwaysOpt,
      ) ?? card.options.find((o) => KIND_MAIN[o.kind] || /^approve/i.test(o.optionId) || o.optionId === 'true');
    const otherSecondaryOptions = card.options.filter(
      (o) => o !== primaryApproveOpt && o !== allowAlwaysOpt && o !== rejectOpt,
    );

    const primaryBtnText =
      primaryApproveOpt && (primaryApproveOpt.name === '允许' || primaryApproveOpt.name === 'Allow')
        ? (t('planApprovedAndExecute') || (isZh ? '批准并执行' : 'Approve & Execute'))
        : primaryApproveOpt?.name ?? (t('planApprovedAndExecute') || (isZh ? '批准并执行' : 'Approve & Execute'));

    return (
      <div
        className={`flex flex-col transition ${
          dock ? 'h-full min-h-0' : 'max-h-[85vh] rounded-2xl border p-3.5 shadow-sm'
        }`}
        style={{
          borderColor: card.dangerous ? 'var(--err)' : 'var(--line)',
          background: 'var(--bg)',
        }}
      >
        {/* 计划评审专属 Header：去底层方法名噪音，左侧标题+会话徽标，右侧复制+关闭 */}
        <div className="flex shrink-0 items-center justify-between px-4 pt-3.5 pb-2">
          <div className="min-w-0 flex-1 pr-2">
            <div className="flex items-center gap-1.5">
              <Lightbulb size={15} className="shrink-0 text-accent" />
              <span className="truncate text-[14px] font-semibold text-ink">
                {t('planReviewTitle') || (isZh ? '计划评审' : 'Plan Review')}
              </span>
            </div>
            {showSession && host && (
              <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-ink-faint">
                <span className="flex shrink-0 self-center text-accent">
                  <EngineIcon engine={host.engine ?? ''} size={11} />
                </span>
                <span className="truncate max-w-[220px]">{host.title ?? `Session ${card.sessionId.slice(0, 8)}`}</span>
              </div>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {card.body && (
              <button
                type="button"
                onClick={() => void copy(card.body ?? '')}
                className="flex items-center gap-1 rounded-full border border-line bg-bg-panel px-2.5 py-1 text-[11px] text-ink-soft transition hover:bg-bg-hover hover:text-ink active:scale-95"
              >
                {isCopied() ? <Check size={11} className="text-ok" /> : <Copy size={11} />}
                <span>{isCopied() ? t('copied') : t('planCopy')}</span>
              </button>
            )}
            {onSnooze && (
              <button
                type="button"
                disabled={busy}
                onClick={onSnooze}
                aria-label={t('decideLaterHint')}
                className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-90"
              >
                <ChevronDown size={15} />
              </button>
            )}
            {/* ✕ 取消：与桌面同规 —— `planDocument`（opencode plan_exit）**不设**取消
                （桌面该卡只有「按此计划实施」一个动作），`planReview` 才有。 */}
            {!card.planDocument && onClose && (
              <button
                type="button"
                disabled={busy}
                onClick={onClose}
                aria-label={t('dismissQuestion')}
                className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-90"
              >
                <X size={15} />
              </button>
            )}
          </div>
        </div>

        {/* 方案正文区：撑满剩余高度、去嵌套框、无硬线，流畅自然滚动。
            走唯一渲染壳 MdShell（归一在壳内，喂给 MdFenceScope 的必须是归一后文本）。 */}
        {card.body ? (
          <div className="relative flex-1 min-h-0 overflow-y-auto px-4 py-2 overscroll-contain">
            <MdShell
              text={card.body}
              className="md-body text-[12.5px] leading-relaxed select-text"
              onOpenFile={onOpenFile}
            />
          </div>
        ) : (
          <div className="flex flex-1 min-h-0 items-center justify-center px-4 py-6 text-center text-[12px] text-ink-faint">
            {card.title}
          </div>
        )}

        {/* 底部操作区：主次分层，主操作突出全宽，次操作横向双列收纳 */}
        <div className="shrink-0 p-4 pt-2 space-y-2">
          {card.planDocument ? (
            <button
              disabled={busy}
              onClick={() => void respond('Yes')}
              className="flex w-full items-center justify-center gap-2 rounded-full py-2.5 text-[13.5px] font-semibold text-white shadow-sm transition active:scale-[0.99]"
              style={{ background: 'var(--accent)', opacity: busy ? 0.5 : 1 }}
            >
              <Play size={14} fill="currentColor" />
              <span>{t('planImplement')}</span>
            </button>
          ) : (
            <>
              {primaryApproveOpt && (
                <button
                  disabled={busy}
                  onClick={() => void respond(primaryApproveOpt.optionId)}
                  className="flex w-full items-center justify-center gap-2 rounded-full py-2.5 text-[13.5px] font-semibold text-white shadow-sm transition active:scale-[0.99]"
                  style={{ background: 'var(--accent)', opacity: busy ? 0.5 : 1 }}
                >
                  <Play size={14} fill="currentColor" />
                  <span>{primaryBtnText}</span>
                </button>
              )}
              {(rejectOpt || allowAlwaysOpt || otherSecondaryOptions.length > 0) && (
                <div className="flex gap-2">
                  {rejectOpt && (
                    <button
                      disabled={busy}
                      onClick={() => void respond(rejectOpt.optionId)}
                      className="flex-1 rounded-full border border-line bg-bg-panel py-2 text-[12px] font-medium text-ink-soft transition hover:bg-bg-hover hover:text-ink active:scale-[0.99]"
                      style={{ opacity: busy ? 0.5 : 1 }}
                    >
                      {rejectOpt.name}
                    </button>
                  )}
                  {allowAlwaysOpt && (
                    <button
                      disabled={busy}
                      onClick={() => void respond(allowAlwaysOpt.optionId)}
                      className="flex-1 rounded-full border border-line bg-bg-panel py-2 text-[12px] font-medium text-ink-soft transition hover:bg-bg-hover hover:text-ink active:scale-[0.99]"
                      style={{ opacity: busy ? 0.5 : 1 }}
                    >
                      {allowAlwaysOpt.name}
                    </button>
                  )}
                  {otherSecondaryOptions.map((o) => (
                    <button
                      key={o.optionId}
                      disabled={busy}
                      onClick={() => void respond(o.optionId)}
                      className="flex-1 rounded-full border border-line bg-bg-panel py-2 text-[12px] font-medium text-ink-soft transition hover:bg-bg-hover hover:text-ink active:scale-[0.99]"
                      style={{ opacity: busy ? 0.5 : 1 }}
                    >
                      {o.name}
                    </button>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    );
  }


  return (
    <div
      className="rounded-2xl border p-3.5 shadow-sm transition"
      style={{
        borderColor: card.dangerous ? 'var(--err)' : 'var(--line)',
        background: 'var(--bg)',
      }}
    >
      {/* 顶部 Header：会话信息 / 类型标识（左）+ 状态与关闭（右） */}
      <div className="mb-2 flex items-center justify-between gap-2">
        {showSession ? (
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <span className="flex shrink-0 self-center text-accent">
              <EngineIcon engine={host?.engine ?? ''} size={12} />
            </span>
            <span className="min-w-0 truncate text-[11px] font-medium text-ink-soft" title={card.sessionId}>
              {host?.title ?? `Session ${card.sessionId.slice(0, 8)}`}
            </span>
          </div>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-1.5 text-[11px] text-ink-faint">
            {card.dangerous && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-err" />}
            <span className="font-medium text-ink-soft">
              {card.isQuestion ? (isZh ? '模型提问' : 'Question') : (isZh ? '请求授权' : 'Authorization')}
            </span>
          </div>
        )}
        <div className="flex shrink-0 items-center gap-1.5">
          {card.isQuestion && card.canBack && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void respond('__back__')}
              className="flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
              title={isZh ? '上一题' : 'Back'}
            >
              <ChevronLeft size={13} />
              <span>{isZh ? '上一题' : 'Back'}</span>
            </button>
          )}
          <span className="shrink-0 text-[10px] uppercase text-ink-faint">
            {card.origin ?? 'engine'}
          </span>
          {/* ▼ 收起：两种卡都有（与桌面 ▼「稍后决定」同义）—— 不答复引擎、保持等待。 */}
          {onSnooze && (
            <button
              type="button"
              disabled={busy}
              onClick={onSnooze}
              aria-label={t('decideLaterHint')}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
            >
              <ChevronDown size={14} />
            </button>
          )}
          {/* ✕ 取消：**仅提问卡**（与桌面提问卡 ✕「关闭（取消该提问）」同义）。
              审批卡不设 —— 审批必须明确「允许/拒绝」，不替用户做沉默的拒绝决定。 */}
          {card.isQuestion && onClose && (
            <button
              type="button"
              disabled={busy}
              onClick={onClose}
              aria-label={t('dismissQuestion')}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
            >
              <X size={14} />
            </button>
          )}
        </div>
      </div>

      {/* 标题行：独占全宽并支持长 URL / 长单词安全折行，防止溢出或遮挡右上角操作 */}
      <div className="flex items-start gap-1.5">
        {card.dangerous && <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-err" />}
        <span className="min-w-0 flex-1 text-[13.5px] font-semibold leading-snug text-ink break-words [overflow-wrap:anywhere]">
          {card.title}
        </span>
      </div>

      {card.isQuestion ? (
        <div className="mt-1">
          {card.body && (
            <div className="mt-1.5 max-h-36 overflow-y-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded-xl border border-line/60 bg-bg-panel/40 px-3 py-2 text-[12px] leading-relaxed text-ink-soft">
              {card.body}
            </div>
          )}

          {/* 选项列表：每一个选项占用一行，带序号圆圈/复选勾选，与桌面端 QuestionCard 布局结构类似 */}
          <div className="mt-2.5 max-h-[48vh] space-y-1.5 overflow-y-auto pr-0.5">
            {choices.map((o, i) => {
              const isChecked = Boolean(card.multiSelect && checked.includes(o.optionId));
              return (
                <button
                  key={o.optionId}
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    if (card.multiSelect) {
                      setChecked((prev) =>
                        prev.includes(o.optionId)
                          ? prev.filter((x) => x !== o.optionId)
                          : [...prev, o.optionId]
                      );
                    } else {
                      void respond(o.optionId);
                    }
                  }}
                  className={`flex w-full items-start gap-2.5 rounded-xl border px-3 py-2.5 text-left transition active:scale-[0.99] ${
                    isChecked
                      ? 'border-accent/60 bg-accent/10 text-ink shadow-sm'
                      : 'border-line/70 bg-bg-panel/60 text-ink hover:bg-bg-hover active:bg-bg-hover'
                  }`}
                >
                  {card.multiSelect ? (
                    <span
                      className={`mt-[1px] flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] border transition ${
                        isChecked
                          ? 'border-accent bg-accent text-white'
                          : 'border-line bg-bg'
                      }`}
                    >
                      {isChecked && <Check size={11} strokeWidth={3} />}
                    </span>
                  ) : (
                    <span
                      className="flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-full border border-line text-ink-soft bg-bg text-[11.5px] font-medium"
                    >
                      {i + 1}
                    </span>
                  )}
                  <span className="min-w-0 flex-1 text-[13px] font-medium leading-snug text-ink break-words [overflow-wrap:anywhere]">
                    {o.name}
                  </span>
                  {!card.multiSelect && (
                    <ChevronRight size={14} className="mt-0.5 shrink-0 text-ink-faint opacity-60" />
                  )}
                </button>
              );
            })}
          </div>
          {card.multiSelect && (
            <button
              type="button"
              disabled={busy || checked.length === 0}
              onClick={() => {
                const ids = choices.filter((o) => checked.includes(o.optionId)).map((o) => o.optionId);
                void respond(ids);
              }}
              className="mt-2.5 flex w-full items-center justify-center gap-1.5 rounded-full py-2.5 text-[13px] font-semibold text-white shadow-sm transition active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-40"
              style={{ background: 'var(--accent)' }}
            >
              <Check size={14} />
              <span>{t('confirm')}</span>
            </button>
          )}

          {/* 底部输入框与操作按钮（发送 / 跳过 / 多选确认） */}
          <div className="mt-2.5 flex items-center gap-2">
            <input
              value={note}
              onChange={(e) => setNote(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && note.trim()) {
                  void respond(null, note.trim());
                }
              }}
              placeholder={isZh ? '或输入自定义回答…' : 'Or type custom reply…'}
              className="min-w-0 flex-1 rounded-xl border border-line bg-bg-input px-3 py-2 text-[12px] text-ink outline-none shadow-sm placeholder:text-ink-faint focus:border-accent"
            />
            {note.trim() ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => void respond(null, note.trim())}
                className="flex shrink-0 items-center gap-1 rounded-full bg-accent px-3.5 py-2 text-[12px] font-medium text-white shadow-sm transition hover:opacity-90 active:scale-95"
              >
                <SendHorizonal size={12} />
                <span>{t('send')}</span>
              </button>
            ) : (
              <div className="flex shrink-0 items-center gap-1.5">
                {skipOption && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void respond(skipOption.optionId)}
                    className="shrink-0 rounded-full border border-line bg-bg-panel px-3.5 py-2 text-[12px] font-medium text-ink-soft shadow-sm transition hover:bg-bg-hover hover:text-ink active:scale-95"
                  >
                    {skipOption.name || (isZh ? '跳过' : 'Skip')}
                  </button>
                )}
                {!skipOption && !card.multiSelect && (
                  <button
                    type="button"
                    disabled
                    className="shrink-0 rounded-full border border-line bg-bg px-3.5 py-2 text-[12px] text-ink opacity-40"
                  >
                    {t('send')}
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      ) : (
        <>
          {(card.browserAction || card.computerAction) && <ActionPreview card={card} />}

          {card.body && !card.browserAction && !card.computerAction && (
            <p className="mt-1.5 line-clamp-4 whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-[11.5px] text-ink-soft">
              {card.body}
            </p>
          )}

          <div className="mt-2 flex flex-wrap gap-1.5">
            {card.options.map((o) => {
              const main = Boolean(KIND_MAIN[o.kind]);
              return (
                <button
                  key={o.optionId}
                  disabled={busy}
                  onClick={() => void respond(o.optionId)}
                  className={`flex-1 rounded-full px-3 py-1.5 text-[12.5px] font-medium shadow-sm transition active:scale-[0.99] ${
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

          {card.canBack && (
            <button
              disabled={busy}
              onClick={() => void respond('__back__')}
              className="mt-1.5 w-full rounded-full py-1 text-[11.5px] text-ink-faint hover:text-ink-soft"
            >
              ← {isZh ? '上一题' : 'Back'}
            </button>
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
      <Lightbox srcs={zoom ? [zoom] : []} index={zoom ? 0 : null} onIndexChange={() => {}} onClose={() => setZoom(null)} />
    </div>
  );
}
