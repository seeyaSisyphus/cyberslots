/**
 * RaceAuditCard — 手机端审计卡（与桌面 RaceView.AuditCard 同语义）：
 *  未通过（issues 摘要 + 查看报告 + 人工放行二段确认）/ 通过一行。
 *  **审计进行中（stage='auditing'）本卡不渲染**：实时进展由「裁决与实施」区的
 *  审计角色卡承载（活动行 + 点开执行过程抽屉），避免同屏两张卡播同一会话
 *  （2026-10-27 用户裁决，与 AI 初审同构）。
 *  人工放行按钮窗口与桌面一致：audit 存在 && 未通过 && 未收官 && 未交付。
 *  审计正文经 race.artifact kind='audit' 全屏查看（onViewArtifact）。
 */

import { useEffect, useState } from 'react';

import { useT } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import { BrandSpinner } from './BrandSpinner';
import { MdInline } from './MdBody';
import type { RemoteRaceArtifactKind, RemoteRaceGroup } from '../rpc/protocol';

export default function RaceAuditCard({
  race,
  onViewArtifact,
}: {
  race: RemoteRaceGroup;
  onViewArtifact: (kind: RemoteRaceArtifactKind, title: string) => void;
}): JSX.Element | null {
  const t = useT();
  const overrideRaceAudit = useRemoteStore((s) => s.overrideRaceAudit);
  const showToast = useRemoteStore((s) => s.showToast);
  const [armed, setArmed] = useState(false);
  const [sending, setSending] = useState(false);

  // 二段确认武装态 3s 未确认自动复位（同桌面 EliminateButton 交互）。
  useEffect(() => {
    if (!armed) return;
    const timer = window.setTimeout(() => setArmed(false), 3000);
    return () => window.clearTimeout(timer);
  }, [armed]);

  const audit = race.audit;
  const stage = race.stage;
  // 审计进行中：实时进展**由审计角色卡（裁决与实施区）承载**（活动行 + 点开
  // RaceLaneSheet），本卡只负责结论与动作。这里直接让位，杜绝同屏两张卡播同一
  // 会话（2026-10-27 用户裁决，与 AI 初审同构）。重审窗口同样让位：旧 FAIL 报告
  // 经产物区「审计报告」芯片直达，现场只看角色卡。
  if (stage === 'auditing') return null;
  if (stage !== 'repairing' && !audit && !race.auditOverridden) return null;

  const submitOverride = async (): Promise<void> => {
    if (sending) return;
    setSending(true);
    const ok = await overrideRaceAudit(race.id);
    setSending(false);
    if (!ok) showToast(t('raceDecisionError'));
  };

  return (
    <div className="mb-3 rounded-2xl px-3 py-3" style={{ border: '1px solid var(--line)', background: 'var(--bg-panel)' }}>
      <div className="flex items-center gap-1.5 text-[13px] font-semibold" style={{ color: 'var(--ink)' }}>
        <span>🛡</span> {t('raceStageAuditing')}
        {stage === 'repairing' && (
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
              {audit.issues.length > 5 && audit.hasBody && (
                <button
                  type="button"
                  onClick={() => onViewArtifact('audit', t('raceAuditReport'))}
                  className="text-[11px]"
                  style={{ color: 'var(--accent)' }}
                >
                  {t('raceAuditViewReport')} →
                </button>
              )}
            </div>
          )}
          {/* 人工放行（条件与桌面同：未通过 && 未收官 && 未交付）；二段确认防误触 */}
          {/* 放行门卫：按终局性质放行 —— 「修复预算耗尽未交付」在终态也要能放行
              （旧实现被 stage !== 'done' 挡住，用户点进来零动作）。中止的场次
              在服务端会被同口径门卫拒绝，这里不必重复判。 */}
          {!audit.passed && !race.delivered && (
            <button
              type="button"
              disabled={sending}
              onClick={() => {
                if (armed) {
                  setArmed(false);
                  void submitOverride();
                } else {
                  setArmed(true);
                }
              }}
              className="mt-2 flex h-8 items-center justify-center gap-1.5 rounded-xl px-3 text-[12px] font-semibold transition active:scale-[0.98] disabled:opacity-40"
              style={
                armed
                  ? { background: 'var(--err)', color: '#fff' }
                  : { border: '1px solid var(--line)', background: 'var(--bg-input)', color: 'var(--ink-soft)' }
              }
            >
              {sending && <BrandSpinner size={12} color={armed ? '#fff' : undefined} />}
              {armed ? t('raceAuditOverrideArmed') : t('raceAuditOverride')}
            </button>
          )}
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
