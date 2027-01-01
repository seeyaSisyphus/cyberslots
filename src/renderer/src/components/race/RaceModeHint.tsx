/**
 * RaceModeHint — Composer 内部轻量 1 行推荐条（自包含，零 Composer 分支增量）。
 *
 * 产品红线（v12）：
 *  - 仅在最近一轮存在未实施、非流式 `PlanDoc`，且宿主非归档、非赛马角色、非 sidechat、
 *    无未完成赛马、且宿主空闲时展示；
 *  - 绝不自动切换通用 🏇 按钮默认模式（🏇 始终默认 `full`），仅提供可点击的快捷预填入口
 *    （「多模型审辩」→ `plan_only + sourcePlan`；「执行并审修」→ `build_audit + sourcePlan`）。
 */

import { useMemo } from 'react';

import { hasActiveHostRace } from '@shared/raceM3Ui';
import { sessionPolicyFor } from '@shared/sessionPolicy';
import { useT } from '../../i18n';
import { useChatStore } from '../../store/chatStore';
import { useRaceStore } from '../../store/raceStore';
import { RaceHorse } from '../RaceHorse';

export function RaceModeHint({ sessionId }: { sessionId: string }): JSX.Element | null {
  const t = useT();
  const meta = useChatStore((s) => s.sessions.find((m) => m.id === sessionId));
  const messages = useChatStore((s) => s.ui[sessionId]?.messages);
  const sending = useChatStore((s) => Boolean(s.sending[sessionId] || s.dispatching[sessionId]));
  const races = useRaceStore((s) => s.races);
  const isRaceRole = useRaceStore((s) => s.raceRoleSessionIds.has(sessionId));

  const latestUnimplementedPlan = useMemo(() => {
    if (!messages?.length) return null;
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]!;
      if (m.kind === 'user') break;
      if (m.kind === 'text' && m.planDoc && !m.streaming && !m.planImplemented && m.text.trim()) {
        return { id: m.id, text: m.text };
      }
    }
    return null;
  }, [messages]);

  if (!latestUnimplementedPlan || !meta || meta.archived || meta.sidechat || isRaceRole) return null;
  if (!sessionPolicyFor(meta).allowWriteControlOps) return null;
  if (sending || meta.status === 'running' || meta.status === 'starting') return null;
  if (hasActiveHostRace(Object.values(races), sessionId)) return null;

  return (
    <div
      data-testid="race-mode-hint"
      className="mx-3 mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg bg-bg-hover/55 px-2.5 py-1 text-[11.5px] text-ink-soft"
    >
      <RaceHorse size={12} className="shrink-0 text-ink-faint" />
      <span className="text-ink-faint">{t('raceModeHintText')}</span>
      <button
        type="button"
        onClick={() =>
          useRaceStore.getState().openSetupWithPrefill(
            {
              mode: 'plan_only',
              sourcePlan: latestUnimplementedPlan.text,
              critiqueSourceMessageId: latestUnimplementedPlan.id,
            },
            sessionId,
          )
        }
        className="rounded px-1.5 py-0.5 font-medium text-accent transition hover:bg-bg-active/60"
      >
        {t('raceModeHintCritique')}
      </button>
      <span className="text-ink-faint/60" aria-hidden>·</span>
      <button
        type="button"
        onClick={() =>
          useRaceStore.getState().openSetupWithPrefill(
            {
              mode: 'build_audit',
              sourcePlan: latestUnimplementedPlan.text,
            },
            sessionId,
          )
        }
        className="rounded px-1.5 py-0.5 font-medium text-ink transition hover:bg-bg-active/60"
      >
        {t('raceModeHintBuildAudit')}
      </button>
    </div>
  );
}
