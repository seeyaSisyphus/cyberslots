/**
 * ShellCard — shell 命令卡叶子（自 `MessageItem.tsx` 逐字搬出；`ShellChip` 随行走）。
 *
 * 单行框：命令文本 + 右侧 Running…/Ran/Exit N/Failed，点击展开输出（运行中实时追底）。
 * 也作为 Shell 组内明细行复用。`ShellChip` 是卡头部的微标签（Shadcn 风格的极简 chip，
 * 尺寸不抢状态标签）。
 * 契约 51：进行态采用微金描边 + 柔焦底衬光晕，严禁叠加 card-sweep 导致底边重影变粗。
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';

import { Check, ChevronDown, ChevronRight, Copy, TerminalSquare } from 'lucide-react';

import { fmtDurationShort } from '@shared/format';
import type { UnifiedMessage } from '@shared/types';

import { useCopyFeedback } from '../../../hooks/useCopyFeedback';
import { useT } from '../../../i18n';
import { BrandSpinner } from '../../brand';
import { Collapsible } from './Collapsible';

/** 命令卡头部的微标签（轻柔中性底衬，去嵌套实线框，契约 2）。 */
function ShellChip({ children }: { children: ReactNode }): JSX.Element {
  return (
    <span className="shrink-0 rounded bg-bg-hover px-1.5 py-0.5 text-[10px] leading-none text-ink-faint">{children}</span>
  );
}

export function ShellCard({ msg }: { msg: Extract<UnifiedMessage, { kind: 'tool_call' }> }): JSX.Element {
  const t = useT();
  const { isCopied, copy } = useCopyFeedback();
  const [open, setOpen] = useState(false);
  const active = msg.status === 'in_progress' || msg.status === 'pending';
  const out = msg.content?.text;
  const exit = msg.content?.exitCode;
  // 原始命令行（标题是清洗后的展示标签）：展开区先给命令原文、再给输出 —— 剥掉包装
  // 只影响卡面标签，不影响「到底怎么执行的」可查性。
  const cmd = msg.content?.command;
  const expandable = !!(cmd || out);
  const outRef = useRef<HTMLPreElement>(null);
  useEffect(() => {
    const el = outRef.current;
    if (open && active && el) el.scrollTop = el.scrollHeight;
  }, [out, open, active]);

  // 进行中已耗时（引擎自报，claude tool_progress）：只在进行中、且 ≥2s 才显示 ——
  // 1s 内的工具闪一下数字比没有更吵；终态不显示（帧值可能早于真实结束，假精度）。
  const elapsed = active ? msg.content?.elapsedMs : undefined;
  const label = active ? (
    /* 契约 356：进行态已有 BrandSpinner 旋转动效与外框微金描边/光晕，
       严禁堆叠同义 Running… 文字；≥2s 时显示耗时数字。 */
    <span className="flex shrink-0 items-center gap-1.5 self-center">
      <BrandSpinner size={12} />
      {elapsed != null && elapsed >= 2000 && (
        <span className="font-mono text-[10.5px] leading-none tabular-nums text-ink-faint">{fmtDurationShort(elapsed)}</span>
      )}
    </span>
  ) : msg.status === 'failed' ? (
    <span className="shrink-0 text-[11.5px] font-medium leading-none text-err">Failed</span>
  ) : msg.status === 'canceled' ? (
    <span className="shrink-0 text-[11.5px] leading-none text-ink-faint">Canceled</span>
  ) : exit != null && exit !== 0 ? (
    <span className="shrink-0 font-mono text-[11.5px] leading-none text-err">Exit {exit}</span>
  ) : (
    <span className="shrink-0 text-[11.5px] leading-none text-ink-faint">Ran</span>
  );
  return (
    <div
      className={`overflow-hidden rounded-lg border transition ${
        active ? 'border-accent/35 shadow-[0_2px_12px_rgba(212,168,83,0.06)]' : 'border-line'
      }`}
    >
      <button
        onClick={() => expandable && setOpen(!open)}
        className={`flex w-full items-baseline gap-2 px-3 py-1.5 text-left ${
          expandable ? 'hover:bg-bg-hover' : 'cursor-default'
        }`}
      >
        <TerminalSquare size={13} className="shrink-0 self-center text-ink-faint" />
        {/* 契约 270：单行 truncate 的纵向裁剪已由全局 .truncate 轴向解耦（overflow-x: clip /
            overflow-y: visible，见 ui-guard U5/U6）物理解除；此处保留紧凑行高且不得同元素混用 overflow-* */}
        <span className="min-w-0 flex-1 truncate font-mono text-[12px] leading-[1.2] text-ink-soft">{msg.title}</span>
        {/* 后台/派发回执微标签（与本卡 Ran/Exit N 同族的内联英文口径，不跟随界面语言）：
            in background = 命令在引擎侧后台跑、真终态由引擎后续事件驱动；
            dispatched   = 卡上这段文本是派发受理回执而非执行结果。 */}
        {msg.content?.background && <ShellChip>in background</ShellChip>}
        {msg.content?.receipt && <ShellChip>dispatched</ShellChip>}
        {label}
        {expandable &&
          (open ? (
            <ChevronDown size={12} className="shrink-0 self-center text-ink-faint" />
          ) : (
            <ChevronRight size={12} className="shrink-0 self-center text-ink-faint" />
          ))}
      </button>
      <Collapsible open={open && expandable}>
        {cmd && (
          <div className="border-t border-line bg-bg-panel px-3 py-2.5">
            {/* 微标签沿用本卡既有内联英文口径（Ran / Exit N 同族）。 */}
            <div className="mb-1.5 flex items-center justify-between">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-ink-faint">Command</span>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  void copy(cmd, 'cmd');
                }}
                className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
                aria-label={t('copyCode')}
              >
                {isCopied('cmd') ? (
                  <>
                    <Check size={11} className="text-ok" />
                    <span className="font-medium text-ok">{t('copied')}</span>
                  </>
                ) : (
                  <>
                    <Copy size={11} />
                    <span>{t('copyCode')}</span>
                  </>
                )}
              </button>
            </div>
            <div className="rounded border border-line/50 bg-bg px-2.5 py-2">
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap font-mono text-[11.5px] leading-5 text-ink [overflow-wrap:anywhere]">
                {cmd}
              </pre>
            </div>
          </div>
        )}
        {out && (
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
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  void copy(out, 'out');
                }}
                className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
                aria-label={t('copyCode')}
              >
                {isCopied('out') ? (
                  <>
                    <Check size={11} className="text-ok" />
                    <span className="font-medium text-ok">{t('copied')}</span>
                  </>
                ) : (
                  <>
                    <Copy size={11} />
                    <span>{t('copyCode')}</span>
                  </>
                )}
              </button>
            </div>
            <pre
              ref={outRef}
              className="max-h-64 overflow-auto whitespace-pre-wrap font-mono text-[11.5px] leading-5 text-ink-soft [overflow-wrap:anywhere]"
            >
              {out}
            </pre>
          </div>
        )}
      </Collapsible>
    </div>
  );
}
