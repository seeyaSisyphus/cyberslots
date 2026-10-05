/**
 * RaceAuditCard — 手机端审计卡（与桌面 RaceView.AuditCard 同语义）：
 *  审计中等待 / 未通过（issues 摘要 + 查看报告 + 人工放行二段确认）/ 通过一行。
 *  人工放行按钮窗口与桌面一致：audit 存在 && 未通过 && 未收官 && 未交付。
 *  审计正文经 race.artifact kind='audit' 全屏查看（onViewArtifact）。
 */

import { useEffect, useState } from 'react';
import { ArrowUpRight } from 'lucide-react';

import { useT } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import { BrandSpinner } from './BrandSpinner';
import { MdInline } from './MdBody';
import type { RemoteRaceArtifactKind, RemoteRaceGroup } from '../rpc/protocol';

export default function RaceAuditCard({
  race,
  onViewArtifact,
  onOpenLane,
}: {
  race: RemoteRaceGroup;
  onViewArtifact: (kind: RemoteRaceArtifactKind, title: string) => void;
  /** 打开该角色的执行过程抽屉（审计实时流的完整视图）。 */
  onOpenLane?: (role: 'auditor') => void;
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
  if (stage !== 'auditing' && stage !== 'repairing' && !audit && !race.auditOverridden) return null;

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

      {/* 现场分支门 = **只看 stage**（不带 `!audit`）：重审窗口（修复后 stage 回到
          'auditing'，而 `race.audit` 仍是打回本轮的那份旧 FAIL）也必须显示实时进展
          —— 否则旧 FAIL 摘要会顶掉现场、且与「新一轮审出 FAIL」在视觉上不可区分。
          与桌面同源（桌面现场恒显示审计员实时泳道）。旧报告仍可经头部「查看报告」
          按钮（`audit?.hasBody` 时）直达。 */}
      {stage === 'auditing' ? (
        // 审计现场必须能看到**实时进展**（2026-09-29 用户报障，与桌面同批）：
        // 此前只有一行静态「审计中…」转圈，用户看不到审计员在干什么。审计是
        // 本流程里唯一完全依赖会话上下文、提示词不自包含的长回合（常跑数分钟）。
        // 手机端形态 = **可点的一行实时活动**（同 `roleViews.auditor.activity`
        // 单一真源），点开即该角色的执行过程抽屉（完整实时流，与主对话同一条
        // 渲染管线）—— 手机无桌面那种并排宽视口，内嵌整条流会把页面撑得过长，
        // 故用「摘要行 + 点开全屏」这一手机惯用形态表达同一件事。
        <button
          type="button"
          onClick={() => onOpenLane?.('auditor')}
          disabled={!onOpenLane}
          className="mt-2 flex w-full items-start gap-1.5 rounded-xl px-1.5 py-1 text-left text-[12px] transition active:bg-bg-hover disabled:opacity-100"
          style={{ color: 'var(--ink-soft)' }}
        >
          <BrandSpinner size={13} color="var(--accent)" />
          <span className="min-w-0 flex-1">
            {t('raceAuditRunning')}
            {race.roleViews.auditor?.activity && (
              <span className="ml-1.5" style={{ color: 'var(--ink-faint)' }}>
                · {race.roleViews.auditor.activity}
              </span>
            )}
          </span>
          {onOpenLane && <ArrowUpRight size={12} className="shrink-0 translate-y-[2px] text-ink-faint" />}
        </button>
      ) : audit ? (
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
