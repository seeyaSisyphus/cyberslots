/**
 * RaceAuditCard — 手机端审计卡（与桌面 RaceView.AuditCard 同语义）：
 *  未通过（issues 摘要 + 查看报告 + 人工放行二段确认）/ 通过一行。
 *  **审计进行中（stage='auditing'）本卡不渲染**：实时进展由「裁决与实施」区的
 *  审计角色卡承载（活动行 + 点开执行过程抽屉），避免同屏两张卡播同一会话
 *  （2026-10-27 用户裁决，与 AI 初审同构）。
 *  人工放行按钮窗口与桌面一致：audit 存在 && 未通过 && 未收官 && 未交付。
 *  审计正文经 race.artifact kind='audit' 全屏查看（onViewArtifact）。
 */

import { useState } from 'react';

import { RACE_CONFIRM_ARMED_TIMEOUT_MS } from '@shared/raceSpec';
import { DEFAULT_REOPEN_ADD_ROUNDS } from '@shared/race';
import { resolveRaceSurfaceActions, type RaceViewModel } from '@shared/raceViewModel';
import { useArmedConfirm } from '@shared-ui/hooks/useArmedConfirm';
import { useT } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import { BrandSpinner } from './BrandSpinner';
import { MdInline } from './MdBody';
import { MobileCwdConflictNotice, MobileReopenRoundStepper } from './RaceM3Controls';
import type { RemoteRaceArtifactKind } from '../rpc/protocol';

export default function RaceAuditCard({
  race,
  review = false,
  onViewArtifact,
  onSwapBuilder,
}: {
  race: RaceViewModel<string>;
  review?: boolean;
  onViewArtifact: (kind: RemoteRaceArtifactKind, title: string) => void;
  onSwapBuilder?: (rounds: number) => void;
}): JSX.Element | null {
  const t = useT();
  const overrideRaceAudit = useRemoteStore((s) => s.overrideRaceAudit);
  const reopenRace = useRemoteStore((s) => s.reopenRace);
  const showToast = useRemoteStore((s) => s.showToast);
  const [sending, setSending] = useState(false);
  const [reopenRounds, setReopenRounds] = useState(DEFAULT_REOPEN_ADD_ROUNDS);
  const [reopenConflict, setReopenConflict] = useState(false);

  const audit = race.audit;
  const stage = race.stage;
  const surface = resolveRaceSurfaceActions(race, { platform: 'mobile' });

  const submitOverride = async (): Promise<void> => {
    if (sending) return;
    setSending(true);
    const ok = await overrideRaceAudit(race.id);
    setSending(false);
    if (!ok) showToast(t('raceDecisionError'));
  };

  const { armed, trigger: triggerOverride } = useArmedConfirm({
    timeoutMs: RACE_CONFIRM_ARMED_TIMEOUT_MS,
    confirmMode: surface.stageBody.overrideConfirmMode,
    resetKey: `${race.id}:${stage}:${race.interrupted ? 1 : 0}`,
    disabled: review || !surface.stageBody.canOverrideAudit,
    busy: sending,
    onConfirm: submitOverride,
  });

  // 契约 271 平台不对称：手机 `auditing` 阶段 auditCardMode === 'hidden'（让位给审计角色卡）；
  // 回看模式（review=true）不受现场让位门限制，只要存在历史结论/豁免/修复信息即呈现只读结论卡。
  if (review) {
    if (!audit && !race.auditOverridden && stage !== 'repairing') return null;
  } else if (surface.stageBody.auditCardMode === 'hidden') {
    return null;
  }

  return (
    <div className="mb-3 rounded-2xl px-3 py-3" style={{ border: '1px solid var(--line)', background: 'var(--bg-panel)' }}>
      <div className="flex items-center gap-1.5 text-[13px] font-semibold" style={{ color: 'var(--ink)' }}>
        <span>🛡</span> {t('raceStageAuditing')}
        {!review && stage === 'repairing' && (
          <span className="text-[10.5px] font-normal" style={{ color: 'var(--warn)' }}>
            {t('raceAuditRepairing', { n: race.repairRound, max: race.maxRepairRounds })}
          </span>
        )}
        {audit?.hasBody && (
          <button
            type="button"
            onClick={() => onViewArtifact('audit', t('raceAuditReport'))}
            className="ml-auto rounded-lg px-1.5 py-0.5 text-[10.5px]"
            style={{ border: '1px solid var(--line)', color: 'var(--ink-soft)' }}
          >
            {t('raceAuditViewReport')}
          </button>
        )}
      </div>

      {/* 审计进行中已在函数顶部让位（实时进展归审计角色卡）。本卡只呈现结论与
          动作：PASS/FAIL 摘要、issues、查看报告、人工放行。 */}
      {audit ? (
        <>
          <div className="mt-1.5 text-[12.5px] font-semibold" style={{ color: audit.passed ? 'var(--accent)' : 'var(--err)' }}>
            {audit.passed ? t('racePageAuditPassed') : t('raceAuditFailedN', { n: audit.issues.length })}
          </div>
          {!audit.passed && audit.issues.length > 0 && (
            <div className="mt-1.5 space-y-1">
              {audit.issues.slice(0, 5).map((issue, i) => (
                <div
                  key={i}
                  className="flex items-start gap-1 text-[11.5px] leading-relaxed"
                  style={{ color: 'var(--ink-soft)' }}
                >
                  <span className="shrink-0 select-none" aria-hidden>·</span>
                  {/* 条目是审计正文的列表项，含行内代码/加粗等 markdown ——
                      必须走行内渲染管线，严禁纯文本直出（否则用户看到裸反引号）。 */}
                  <div className="min-w-0 flex-1">
                    <MdInline text={issue} />
                  </div>
                </div>
              ))}
            </div>
          )}
          {/* 未交付显式追加续修 + 换执行者续修 + 人工放行（严格控制 ≤2 排按钮，契约 66） */}
          {!review && (surface.stageBody.canReopen || surface.stageBody.canOverrideAudit) && (() => {
            const submitReopen = async (forceConcurrentWrite = false): Promise<void> => {
              if (sending) return;
              setSending(true);
              const ok = await reopenRace(race.id, {
                addRounds: reopenRounds,
                ...(forceConcurrentWrite ? { forceConcurrentWrite: true } : {}),
              });
              setSending(false);
              if (ok) {
                setReopenConflict(false);
              } else {
                const conflict = useRemoteStore.getState().raceLastCwdConflict;
                if (conflict?.raceId === race.id && conflict.action === 'reopen') {
                  setReopenConflict(true);
                } else {
                  showToast(t('raceReopenError'));
                }
              }
            };
            return (
              <div className="mt-2.5 space-y-2 border-t pt-2.5" style={{ borderColor: 'var(--line)' }}>
                {surface.stageBody.canReopen && (
                  <div className="flex items-center gap-2">
                    <MobileReopenRoundStepper rounds={reopenRounds} onChange={setReopenRounds} disabled={sending} />
                    <button
                      type="button"
                      disabled={sending}
                      onClick={() => void submitReopen(false)}
                      className="flex h-8 flex-1 items-center justify-center gap-1.5 rounded-xl px-3 text-[12px] font-semibold text-white transition active:scale-[0.98] disabled:opacity-40"
                      style={{ background: 'var(--accent)' }}
                    >
                      {sending && <BrandSpinner size={12} color="#fff" />}
                      {t('raceReopenResumeBtn', { n: reopenRounds })}
                    </button>
                  </div>
                )}
                <div className={surface.stageBody.canReopen ? 'flex items-center justify-center gap-4 pt-0.5' : 'flex items-center gap-2'}>
                  {surface.stageBody.canReopen && onSwapBuilder && (
                    <button
                      type="button"
                      disabled={sending}
                      onClick={() => onSwapBuilder(reopenRounds)}
                      className="flex h-7 items-center justify-center rounded-lg px-2 text-[11.5px] font-medium transition active:scale-[0.98] disabled:opacity-40"
                      style={{ color: 'var(--ink-soft)' }}
                    >
                      {t('raceReopenSwapBuilderBtn')}
                    </button>
                  )}
                  {surface.stageBody.canReopen && onSwapBuilder && surface.stageBody.canOverrideAudit && (
                    <span className="text-[11px]" style={{ color: 'var(--ink-faint)' }} aria-hidden>
                      ·
                    </span>
                  )}
                  {surface.stageBody.canOverrideAudit && (
                    <button
                      type="button"
                      disabled={sending}
                      onClick={() => triggerOverride()}
                      className={
                        surface.stageBody.canReopen
                          ? 'flex h-7 items-center justify-center gap-1 rounded-lg px-2 text-[11.5px] font-semibold transition active:scale-[0.98] disabled:opacity-40'
                          : 'flex h-8 flex-1 items-center justify-center gap-1.5 rounded-xl px-3 text-[12px] font-semibold transition active:scale-[0.98] disabled:opacity-40'
                      }
                      style={
                        armed
                          ? { background: 'var(--err)', color: '#fff' }
                          : surface.stageBody.canReopen
                            ? { color: 'var(--ink-soft)' }
                            : { border: '1px solid var(--line)', background: 'var(--bg-input)', color: 'var(--ink-soft)' }
                      }
                    >
                      {sending && <BrandSpinner size={12} color={armed ? '#fff' : undefined} />}
                      {armed ? t('raceAuditOverrideArmed') : t('raceAuditOverride')}
                    </button>
                  )}
                </div>
                {reopenConflict && (
                  <MobileCwdConflictNotice
                    busy={sending}
                    onWait={() => setReopenConflict(false)}
                    onProceed={() => void submitReopen(true)}
                  />
                )}
              </div>
            );
          })()}
        </>
      ) : null}
      {race.auditOverridden && (
        <div className="mt-1.5 text-[11.5px]" style={{ color: 'var(--warn)' }}>
          {t('raceAuditOverriddenRow')}
        </div>
      )}
    </div>
  );
}
