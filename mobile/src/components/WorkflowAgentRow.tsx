import { memo } from 'react';
import { Circle, CircleAlert, CircleCheck, Maximize2 } from 'lucide-react';

import { fmtDurationShort, fmtTokens } from '@shared/format';
import type { RemoteWorkflowAgentView } from '../rpc/protocol';
import { useT } from '../i18n';
import { BrandSpinner } from './BrandSpinner';

export type WorkflowAgentRowProps = {
  agent: RemoteWorkflowAgentView;
  active: boolean;
  nowTick: number;
  open: boolean;
  onToggle: (agentId: string, open: boolean) => void;
  onOpenProcess: (agentId: string, label: string) => void;
};

export const WorkflowAgentRow = memo(function WorkflowAgentRow({
  agent,
  active,
  nowTick,
  open,
  onToggle,
  onOpenProcess,
}: WorkflowAgentRowProps): JSX.Element {
  const t = useT();
  const durText =
    agent.state === 'running' && agent.startedAt != null && agent.lastProgressAt != null
      ? fmtDurationShort(
          Math.max(
            0,
            (active ? nowTick : agent.lastProgressAt) - agent.startedAt,
          ),
        )
      : agent.durationMs != null
        ? fmtDurationShort(agent.durationMs)
        : '';
  const expandable = !!(agent.promptPreview || agent.resultPreview);

  return (
    <div className="group">
      {/* 放大按钮只占首行；绝对定位避免纵向贯穿并吃掉次行宽度（契约 381）。 */}
      <div className="relative flex items-stretch rounded-lg">
        <button
          type="button"
          onClick={() => {
            if (!expandable) return;
            onToggle(agent.id, !open);
          }}
          aria-expanded={expandable ? open : undefined}
          className={`min-w-0 flex-1 text-left py-1.5 pr-2 ${expandable ? 'cursor-pointer' : 'cursor-default'}`}
        >
          {/* 首行：状态图标与阶段箭头同列；行尾不挂重复展开箭头。
              min-h-5 + pr-5 与按钮 pr-2 合计为 ⤢ 的 28px 热区让位，次行不让位。 */}
          <div className="flex min-h-5 items-center gap-2 min-w-0 pr-5">
            <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center self-center text-ink-faint">
              {active && agent.state === 'running' ? (
                <BrandSpinner size={11} />
              ) : agent.state === 'done' ? (
                <CircleCheck size={11} className="text-ink-faint" />
              ) : agent.state === 'failed' ? (
                <CircleAlert size={11} className="text-err" />
              ) : (
                <Circle size={9} className="text-ink-faint" />
              )}
            </span>
            <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-ink">
              {agent.label}
            </span>
            {agent.error && (
              <span className="shrink-0 max-w-[90px] truncate text-[9.5px] text-err font-medium">{agent.error}</span>
            )}
          </div>

          {/* 次行对齐文字首列；身份在左弹性截断，Tokens 与耗时在右恒对齐。 */}
          <div className="mt-1 flex items-center justify-between gap-1.5 pl-[22px] font-mono text-[9.5px] text-ink-faint">
            <div className="min-w-0 flex-1 flex items-center gap-1.5 overflow-hidden">
              {agent.agentType && (
                <span className="shrink-0 rounded bg-bg-active/80 px-1 py-px text-[9px] text-ink-soft font-mono -ml-1">
                  {agent.agentType}
                </span>
              )}
              {agent.model && (
                <span className="min-w-0 flex-1 truncate text-ink-soft font-mono">
                  {agent.model}
                </span>
              )}
              {agent.cached && (
                <span className="shrink-0 text-accent font-sans">{t('workflowCached')}</span>
              )}
            </div>

            {(agent.tokens != null && agent.tokens > 0 || durText) && (
              <div className="shrink-0 flex items-center gap-1.5 tabular-nums">
                {agent.tokens != null && agent.tokens > 0 && (
                  <span>{fmtTokens(agent.tokens)}</span>
                )}
                {durText && (
                  <span className="text-right min-w-[32px]">{durText}</span>
                )}
              </div>
            )}
          </div>
        </button>

        {/* 与行按钮平级，点击直达全屏过程抽屉；命中盒 28×30，不侵入次行。 */}
        <button
          type="button"
          aria-label={t('workflowViewProcess')}
          onClick={(e) => {
            e.stopPropagation();
            onOpenProcess(agent.id, agent.label);
          }}
          className="absolute right-0 top-0 flex h-[30px] w-7 items-center justify-center pt-0.5 text-ink-faint active:text-accent active:scale-95"
        >
          <Maximize2 size={11} className="shrink-0" data-ic="maximize" />
        </button>
      </div>

      {/* 结构化展开卡片（契约 43 几何同心圆角）。 */}
      {open && expandable && (
        <div className="ml-5 my-2 space-y-2 rounded-2xl border border-line/50 bg-bg-canvas/50 p-2">
          {agent.promptPreview && (
            <div>
              <div className="mb-1 flex items-center gap-1.5 text-[9px] font-semibold uppercase tracking-wider text-ink-faint">
                <span className="h-1.5 w-1.5 rounded-full bg-accent/70" />
                {t('workflowShowPrompt')}
              </div>
              <div className="rounded-lg border border-line/20 bg-bg-panel/80 p-2 text-[11px] font-sans leading-relaxed text-ink-soft whitespace-pre-wrap max-h-36 overflow-y-auto scroll-quiet">
                {agent.promptPreview}
              </div>
            </div>
          )}
          {agent.resultPreview && (
            <div>
              <div className="mb-1 flex items-center gap-1.5 text-[9px] font-semibold uppercase tracking-wider text-ink-faint">
                <span className="h-1.5 w-1.5 rounded-full bg-ok/70" />
                {t('workflowShowResult')}
              </div>
              <div className="rounded-lg border border-line/20 bg-bg-panel/80 p-2 text-[11px] font-sans leading-relaxed text-ink-soft whitespace-pre-wrap max-h-36 overflow-y-auto scroll-quiet">
                {agent.resultPreview}
              </div>
            </div>
          )}
          <div className="flex items-center justify-between pt-0.5">
            <span className="font-mono text-[9px] text-ink-faint/60 truncate max-w-[120px]">
              {agent.id}
            </span>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onOpenProcess(agent.id, agent.label);
              }}
              className="flex items-center gap-1 rounded-lg border border-line bg-bg-panel px-2 py-0.5 text-[10px] font-medium text-ink active:scale-95"
            >
              <Maximize2 size={10} className="shrink-0" data-ic="maximize" />
              {t('workflowViewProcess')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
});
