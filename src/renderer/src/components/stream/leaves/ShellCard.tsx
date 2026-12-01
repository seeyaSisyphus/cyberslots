/**
 * ShellCard — shell 命令卡叶子（桌面端与手机端同构）：
 *  - 普通命令：单行紧凑框（命令文本 + 状态 + chevron），点击展开 Command / Output；
 *  - 后台命令卡（`background` 运行中或 `receipt` 派发回执）：向 TaskCard 家族对齐，
 *    采用 24px 圆槽图标 + 双行卡头（标题独占首行，次行承载「后台/已派发」微标、短任务号与耗时）；
 *  - 展开区去内嵌实线框（去 Box-in-Box），自动剥除引擎后台回执样板并提取日志路径，复制按钮仅图标。
 *  契约 51：进行态采用微金描边 + 柔焦底衬光晕，严禁叠加 card-sweep 导致底边重影变粗。
 */
import { useEffect, useMemo, useRef, useState } from 'react';

import { Check, ChevronDown, ChevronRight, Copy, TerminalSquare } from 'lucide-react';

import { fmtDurationShort } from '@shared/format';
import { parseShellBackgroundReceipt, resolveShellBackgroundState } from '@shared/shellBackground';
import { isToolCallActive } from '@shared/toolCallActivity';
import type { UnifiedMessage } from '@shared/types';

import { useCopyFeedback } from '../../../hooks/useCopyFeedback';
import { useT } from '../../../i18n';
import { AgentOrbitRing } from '../../AgentOrbitRing';
import { Tip } from '../../Tip';
import { BrandSpinner } from '../../brand';
import { Collapsible } from './Collapsible';
import { useFoldDefaults } from '../StreamFoldContext';

export function ShellCard({ msg }: { msg: Extract<UnifiedMessage, { kind: 'tool_call' }> }): JSX.Element {
  const t = useT();
  const { isCopied, copy } = useCopyFeedback();
  const fold = useFoldDefaults();
  // 「默认值 + 用户覆盖」：标准档折叠；详细过程档默认展开。用户点过即听用户。
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const open = userOpen ?? fold.cardOpen;
  const fallbackSettled = msg.content?.bgFallbackSettled === true;
  const statusActive = msg.status === 'in_progress' || msg.status === 'pending';
  const active = isToolCallActive(msg);
  const out = msg.content?.text;
  const exit = msg.content?.exitCode;
  const rawCmd = msg.content?.command;
  const bgState = resolveShellBackgroundState({
    active: statusActive,
    background: msg.content?.background,
    receipt: msg.content?.receipt,
    fallbackSettled,
  });
  const bgReceipt = useMemo(() => parseShellBackgroundReceipt(out), [out]);
  // 原始命令行（标题是清洗后的展示标签）：展开区先给命令原文、再给输出；缺省时回落回执里的描述命令。
  const cmd = rawCmd ?? bgReceipt.descriptionCommand;
  const realOut = bgReceipt.isReceipt ? bgReceipt.outputText : out;
  const showBgNotice = (bgState.isBgCard || bgReceipt.isReceipt) && (bgReceipt.isReceipt || !realOut || !!bgReceipt.logPath);
  const expandable = !!(cmd || realOut || showBgNotice || fallbackSettled);
  const outRef = useRef<HTMLPreElement>(null);
  useEffect(() => {
    const el = outRef.current;
    if (open && active && el) el.scrollTop = el.scrollHeight;
  }, [realOut, open, active]);

  // 进行中已耗时（引擎自报，claude tool_progress）：只在进行中、且 ≥2s 才显示 ——
  // 1s 内的工具闪一下数字比没有更吵；终态不显示（帧值可能早于真实结束，假精度）。
  const elapsed = active ? msg.content?.elapsedMs : undefined;
  const label = fallbackSettled ? (
    <span className="shrink-0 text-[11.5px] leading-none text-ink-faint">{t('subagentMemberUnknown')}</span>
  ) : active ? (
    bgState.isBgCard ? (
      elapsed != null && elapsed >= 2000 ? (
        <span className="shrink-0 font-mono text-[10.5px] leading-none tabular-nums text-ink-faint">{fmtDurationShort(elapsed)}</span>
      ) : null
    ) : (
      /* 契约 356：进行态已有 BrandSpinner 旋转动效与外框微金描边/光晕，
         严禁堆叠同义 Running… 文字；≥2s 时显示耗时数字。 */
      <span className="flex shrink-0 items-center gap-1.5 self-center">
        <BrandSpinner size={12} />
        {elapsed != null && elapsed >= 2000 && (
          <span className="font-mono text-[10.5px] leading-none tabular-nums text-ink-faint">{fmtDurationShort(elapsed)}</span>
        )}
      </span>
    )
  ) : msg.status === 'failed' ? (
    <span className="shrink-0 text-[11.5px] font-medium leading-none text-err">Failed</span>
  ) : msg.status === 'canceled' ? (
    <span className="shrink-0 text-[11.5px] leading-none text-ink-faint">Canceled</span>
  ) : exit != null && exit !== 0 ? (
    <span className="shrink-0 font-mono text-[11.5px] leading-none text-err">Exit {exit}</span>
  ) : (
    <span className="shrink-0 text-[11.5px] leading-none text-ink-faint">Ran</span>
  );
  const chevron = expandable ? (
    open ? (
      <ChevronDown size={12} className="shrink-0 self-center text-ink-faint" />
    ) : (
      <ChevronRight size={12} className="shrink-0 self-center text-ink-faint" />
    )
  ) : null;
  return (
    <div
      className={`overflow-hidden rounded-lg border transition ${
        active
          ? `border-accent/35 shadow-[0_2px_12px_rgba(212,168,83,0.06)] ${bgState.isBgCard ? 'bg-bg-panel/40' : ''}`
          : `border-line ${bgState.isBgCard ? 'bg-bg-panel/30' : ''}`
      }`}
    >
      {bgState.isBgCard ? (
        <button
          onClick={() => expandable && setUserOpen(!open)}
          className={`flex w-full items-center gap-2.5 px-3 py-2 text-left ${
            expandable ? 'hover:bg-bg-hover' : 'cursor-default'
          }`}
        >
          <span
            className={`relative flex h-6 w-6 shrink-0 self-center items-center justify-center rounded-full transition-colors ${
              active
                ? 'bg-accent/10 text-accent ring-1 ring-accent/35'
                : msg.status === 'failed'
                  ? 'bg-err/10 text-err'
                  : 'bg-bg-hover text-ink-faint'
            }`}
            aria-hidden
          >
            <TerminalSquare size={12} />
            {active && <AgentOrbitRing />}
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex min-h-5 items-center gap-2">
              {/* 契约 270：单行 truncate 的纵向裁剪已由全局 .truncate 轴向解耦（U5/U6），不得同元素混用 overflow-* */}
              <span className="min-w-0 flex-1 truncate font-mono text-[12.5px] font-medium leading-[1.2] text-ink">
                {msg.title}
              </span>
              {chevron}
            </div>
            <div className="mt-1 flex items-center gap-1.5 font-mono text-[10px] text-ink-soft">
              {bgState.isBgRunning && (
                <Tip content={t('subagentBackgroundTip')}>
                  <span
                    data-badge="shell-bg"
                    data-badge-kind="bg-running"
                    className="inline-flex shrink-0 items-center whitespace-nowrap rounded bg-accent/10 px-1.5 py-0.5 font-sans leading-none text-accent ring-1 ring-inset ring-accent/25"
                  >
                    {t('subagentBackground')}
                  </span>
                </Tip>
              )}
              {bgState.isDispatched && (
                <Tip content={t('shellDispatchedTip')}>
                  <span
                    data-badge="shell-receipt"
                    className="inline-flex shrink-0 items-center whitespace-nowrap rounded bg-bg-hover px-1.5 py-0.5 font-sans leading-none text-ink-soft"
                  >
                    {t('shellDispatched')}
                  </span>
                </Tip>
              )}
              {bgReceipt.shortTaskId && (
                <span className="min-w-0 truncate font-mono text-[10.5px] leading-none text-ink-faint">
                  #{bgReceipt.shortTaskId}
                </span>
              )}
              <span className="min-w-0 flex-1" />
              {label}
            </div>
          </div>
        </button>
      ) : (
        <button
          onClick={() => expandable && setUserOpen(!open)}
          className={`flex w-full items-baseline gap-2 px-3 py-1.5 text-left ${
            expandable ? 'hover:bg-bg-hover' : 'cursor-default'
          }`}
        >
          <TerminalSquare size={13} className="shrink-0 self-center text-ink-faint" />
          {/* 契约 270：单行 truncate 的纵向裁剪已由全局 .truncate 轴向解耦（overflow-x: clip /
              overflow-y: visible，见 ui-guard U5/U6）物理解除；此处保留紧凑行高且不得同元素混用 overflow-* */}
          <span className="min-w-0 flex-1 truncate font-mono text-[12px] leading-[1.2] text-ink-soft">{msg.title}</span>
          {label}
          {chevron}
        </button>
      )}
      <Collapsible open={open && expandable}>
        {fallbackSettled && !showBgNotice && (
          <div className="border-t border-line bg-bg-panel/60 px-3 py-2 text-[11.5px] leading-5 text-ink-soft">
            {t('subagentFallbackSettled')}
          </div>
        )}
        {showBgNotice && (
          <div className="border-t border-line bg-bg-panel/60 px-3 py-2">
            {(fallbackSettled || bgReceipt.isReceipt || !realOut) && (
              <div className="text-[11.5px] leading-5 text-ink-soft">
                {fallbackSettled ? t('subagentFallbackSettled') : active ? t('shellBgRunningNote') : t('shellBgReceiptEmpty')}
              </div>
            )}
            {bgReceipt.logPath && (
              <div className={`${fallbackSettled || bgReceipt.isReceipt || !realOut ? 'mt-1 ' : ''}flex items-center gap-2 text-[11px] leading-5`}>
                <span className="shrink-0 text-ink-faint">{t('shellLogLabel')}</span>
                <span className="min-w-0 flex-1 truncate font-mono text-ink-soft">{bgReceipt.logPath}</span>
                <Tip content={isCopied('log') ? t('copied') : t('shellCopyLog')}>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      void copy(bgReceipt.logPath!, 'log');
                    }}
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
                    aria-label={isCopied('log') ? t('copied') : t('shellCopyLog')}
                  >
                    {isCopied('log') ? <Check size={12} className="text-ok" /> : <Copy size={12} />}
                  </button>
                </Tip>
              </div>
            )}
          </div>
        )}
        {cmd && (
          <div className="border-t border-line bg-bg-panel px-3 py-2.5">
            {/* 微标签沿用本卡既有内联英文口径（Ran / Exit N 同族）。 */}
            <div className="mb-1.5 flex items-center justify-between">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-ink-faint">Command</span>
              <Tip content={isCopied('cmd') ? t('copied') : t('copyCode')}>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    void copy(cmd, 'cmd');
                  }}
                  className="flex h-6 w-6 items-center justify-center rounded-md text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
                  aria-label={isCopied('cmd') ? t('copied') : t('copyCode')}
                >
                  {isCopied('cmd') ? <Check size={12} className="text-ok" /> : <Copy size={12} />}
                </button>
              </Tip>
            </div>
            <div className="rounded-lg bg-bg/85 px-2.5 py-2">
              <pre className="max-h-36 overflow-auto whitespace-pre-wrap font-mono text-[11.5px] leading-5 text-ink scroll-quiet [overflow-wrap:anywhere]">
                {cmd}
              </pre>
            </div>
          </div>
        )}
        {realOut && (
          <div className="border-t border-line bg-bg-panel px-3 py-2.5">
            <div className="mb-1.5 flex items-center justify-between">
              <div className="flex items-center gap-1.5">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-ink-faint">Output</span>
                {exit != null && exit !== 0 ? (
                  <span className="rounded bg-err/10 px-1 py-0.5 font-mono text-[9.5px] font-medium leading-none text-err">
                    Exit {exit}
                  </span>
                ) : msg.status === 'failed' ? (
                  <span className="rounded bg-err/10 px-1 py-0.5 text-[9.5px] font-medium leading-none text-err">
                    Failed
                  </span>
                ) : null}
              </div>
              <Tip content={isCopied('out') ? t('copied') : t('copyCode')}>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    void copy(realOut, 'out');
                  }}
                  className="flex h-6 w-6 items-center justify-center rounded-md text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
                  aria-label={isCopied('out') ? t('copied') : t('copyCode')}
                >
                  {isCopied('out') ? <Check size={12} className="text-ok" /> : <Copy size={12} />}
                </button>
              </Tip>
            </div>
            <pre
              ref={outRef}
              className="max-h-64 overflow-auto whitespace-pre-wrap font-mono text-[11.5px] leading-5 text-ink-soft scroll-quiet [overflow-wrap:anywhere]"
            >
              {realOut}
            </pre>
          </div>
        )}
      </Collapsible>
    </div>
  );
}
