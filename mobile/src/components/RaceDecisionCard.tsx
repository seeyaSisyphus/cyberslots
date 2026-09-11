/**
 * RaceDecisionCard — 手机端赛马裁判决策闭环（与桌面 JudgePanel 同语义）：
 *  - preJudgeReviewing：AI 初审评审中等待卡；
 *  - awaitingDecision：策略 N 选 1（按在场选手动态生成）+ 可选评语 → race.adopt；
 *  - 已采纳待出稿窗口：裁判出方案中提示；
 *  - awaitingFinalize：最终方案（race.artifact 拉取，随版本重拉）+ 批注修订循环 + 定稿执行。
 * 产物正文的全屏查看统一交给 RacePage 的 RaceArtifactSheet（onViewArtifact）。
 */

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Check, Maximize2, PenLine, RefreshCw, RotateCcw, SlidersHorizontal, Undo2 } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import { defaultRemarkPlugins, defaultRehypePlugins } from './mdPlugins';

import { useT } from '../i18n';
import type { MobileMsgKey } from '../i18n/types';
import { useRemoteStore } from '../store/remoteStore';
import { BrandSpinner } from './BrandSpinner';
import { ConfirmDialog } from './ConfirmDialog';
import MdPre from './MdCodeBlock';
import { MdFenceScope } from './mdFence';
import type { RemoteMessage, RemoteRaceAdoptStrategy, RemoteRaceArtifactKind, RemoteRaceGroup } from '../rpc/protocol';

/** 稳定 pre 渲染器：轮询刷新时避免 <pre> 重建丢代码块滚动位置（同 ApprovalCard）。 */
function StableMdPre({ children }: { children?: ReactNode }): JSX.Element {
  return <MdPre>{children}</MdPre>;
}

const STRATEGY_KEY: Record<RemoteRaceAdoptStrategy, MobileMsgKey> = {
  adoptA: 'raceAdoptAdoptA',
  adoptB: 'raceAdoptAdoptB',
  adoptC: 'raceAdoptAdoptC',
  preferA: 'raceAdoptPreferA',
  preferB: 'raceAdoptPreferB',
  preferC: 'raceAdoptPreferC',
};

const RACER_LETTERS = [
  { role: 'racerA', letter: 'A' },
  { role: 'racerB', letter: 'B' },
  { role: 'racerC', letter: 'C' },
] as const;

/** 取 preJudge 最新一条正文/思考内容：与桌面 JudgePanel.AdoptStep 同口径。 */
function latestPreJudgeText(messages: RemoteMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m) continue;
    if (m.kind === 'text' && m.text.trim()) return m.text;
    if (m.kind === 'thinking' && m.text.trim()) return m.text;
  }
  return '';
}

function WaitingCard({ text, preview, action }: { text: string; preview?: string; action?: ReactNode }): JSX.Element {
  const scrollRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [preview]);
  return (
    <div
      className="mb-3 flex flex-col items-center gap-2 rounded-2xl px-3 py-3 text-[12.5px]"
      style={{ border: '1px solid var(--line)', background: 'var(--bg-panel)', color: 'var(--ink-soft)' }}
    >
      <div className="flex items-center justify-center gap-2">
        <BrandSpinner size={14} color="var(--accent)" /> {text}
      </div>
      {preview && (
        <div
          ref={scrollRef}
          className="w-full overflow-y-auto font-mono text-[11px] leading-[16px]"
          style={{ maxHeight: 48, color: 'var(--ink-faint)' }}
        >
          <p className="whitespace-pre-wrap break-all">{preview}</p>
        </div>
      )}
      {action}
    </div>
  );
}

export default function RaceDecisionCard({
  race,
  onViewArtifact,
  onTune,
}: {
  race: RemoteRaceGroup;
  onViewArtifact: (kind: RemoteRaceArtifactKind, title: string) => void;
  onTune: () => void;
}): JSX.Element | null {
  const t = useT();
  const adoptRace = useRemoteStore((s) => s.adoptRace);
  const reviseRace = useRemoteStore((s) => s.reviseRace);
  const finalizeRace = useRemoteStore((s) => s.finalizeRace);
  const acceptPreJudge = useRemoteStore((s) => s.acceptPreJudge);
  const dismissPreJudge = useRemoteStore((s) => s.dismissPreJudge);
  const restartRacePlanning = useRemoteStore((s) => s.restartRacePlanning);
  const rerunRaceJudge = useRemoteStore((s) => s.rerunRaceJudge);
  const revokeRaceAdopt = useRemoteStore((s) => s.revokeRaceAdopt);
  const loadRaceArtifact = useRemoteStore((s) => s.loadRaceArtifact);
  const showToast = useRemoteStore((s) => s.showToast);
  const planText = useRemoteStore((s) => s.raceArtifacts[`${race.id}:finalPlan`]);
  const raceMessages = useRemoteStore((s) => s.raceMessages);
  const loadRaceMessages = useRemoteStore((s) => s.loadRaceMessages);

  const [strategy, setStrategy] = useState<RemoteRaceAdoptStrategy | null>(null);
  const [comment, setComment] = useState('');
  const [note, setNote] = useState('');
  const [sending, setSending] = useState(false);
  const [pendingRevise, setPendingRevise] = useState(false);
  const [pendingRework, setPendingRework] = useState(false);
  const [confirmRestart, setConfirmRestart] = useState(false);
  const [restartBusy, setRestartBusy] = useState(false);
  const [seenVersion, setSeenVersion] = useState(race.finalPlanVersion);

  // AI 初审推荐到达时自动选中推荐策略（用户可改；与桌面 AdoptStep 同行为）。
  const preJudgeStrategy = race.preJudgeRecommendation?.strategy;
  useEffect(() => {
    if (preJudgeStrategy && !strategy) setStrategy(preJudgeStrategy);
  }, [preJudgeStrategy, strategy]);

  // AI 初审评审中：2s 拉取 preJudge 消息尾巴，播放一行正在输出的正文/思考。
  // 会话尚未创建或旧桌面不支持 preJudge 消息时，降级用投影里的 activity 摘要。
  const preJudgeMessages = raceMessages[`${race.id}:preJudge`] ?? [];
  const preJudgePreview = useMemo(() => latestPreJudgeText(preJudgeMessages), [preJudgeMessages]);
  useEffect(() => {
    if (!race.preJudgeReviewing) return;
    void loadRaceMessages(race.id, 'preJudge');
    const timer = window.setInterval(() => void loadRaceMessages(race.id, 'preJudge'), 2000);
    return () => window.clearInterval(timer);
  }, [race.id, race.preJudgeReviewing, loadRaceMessages]);

  // 定稿评审卡：按版本拉取/重拉最终方案正文。
  useEffect(() => {
    if (race.awaitingFinalize) void loadRaceArtifact(race.id, 'finalPlan');
  }, [race.id, race.awaitingFinalize, race.finalPlanVersion, loadRaceArtifact]);

  // 修订/重出等待态解除：版本号前进（新方案到达）/ 裁判出错 / 赛马被打断。
  const judgeStatus = race.roleViews.judge?.status;
  useEffect(() => {
    if (race.finalPlanVersion !== seenVersion) {
      setSeenVersion(race.finalPlanVersion);
      setPendingRevise(false);
      setPendingRework(false);
    }
  }, [race.finalPlanVersion, seenVersion]);
  useEffect(() => {
    if (judgeStatus === 'error' || race.interrupted) {
      setPendingRevise(false);
      setPendingRework(false);
    }
  }, [judgeStatus, race.interrupted]);

  if (race.stage !== 'judging' || race.interrupted) return null;
  if (race.preJudgeReviewing) {
    const preview = preJudgePreview || race.roleViews.preJudge?.activity;
    return <WaitingCard text={t('racePreJudgeReviewing')} preview={preview} />;
  }

  // ④a 采纳决策
  if (race.awaitingDecision) {
    const letters = RACER_LETTERS.filter((r) => !!race.roles[r.role] && !race.eliminated?.includes(r.role)).map((r) => r.letter);
    const strategies: RemoteRaceAdoptStrategy[] = [
      ...letters.map((l) => `adopt${l}` as RemoteRaceAdoptStrategy),
      ...letters.map((l) => `prefer${l}` as RemoteRaceAdoptStrategy),
    ];
    const submitAdopt = async (): Promise<void> => {
      if (!strategy || sending) return;
      setSending(true);
      const ok = await adoptRace(race.id, strategy, comment.trim() || undefined);
      setSending(false);
      if (!ok) showToast(t('raceDecisionError'));
    };
    const submitAcceptPreJudge = async (): Promise<void> => {
      if (sending) return;
      setSending(true);
      const ok = await acceptPreJudge(race.id);
      setSending(false);
      if (!ok) showToast(t('raceDecisionError'));
    };
    const submitDismissPreJudge = async (): Promise<void> => {
      if (sending) return;
      setSending(true);
      const ok = await dismissPreJudge(race.id);
      setSending(false);
      if (!ok) showToast(t('raceDecisionError'));
    };
    const preJudge = race.preJudgeRecommendation;
    const submitRestartPlanning = async (): Promise<void> => {
      if (restartBusy) return;
      setRestartBusy(true);
      const ok = await restartRacePlanning(race.id);
      setRestartBusy(false);
      setConfirmRestart(false);
      if (!ok) showToast(t('raceDecisionError'));
    };
    return (
      <div className="mb-3 rounded-2xl px-3 py-3" style={{ border: '1px solid var(--line)', background: 'var(--bg-panel)' }}>
        <div className="text-[13px] font-semibold" style={{ color: 'var(--ink)' }}>{t('raceDecisionTitle')}</div>
        <div className="mt-0.5 text-[11px] leading-relaxed" style={{ color: 'var(--ink-faint)' }}>{t('raceDecisionDesc')}</div>

        {/* AI 初审推荐横幅（与桌面 AdoptStep 同语义）：结论一行 + 详情 / 采纳 / 忽略 */}
        {preJudge && (
          <div
            className="mt-2 flex items-center gap-1.5 rounded-xl px-2.5 py-2 text-[11.5px]"
            style={{ border: '1px solid color-mix(in srgb, var(--accent) 35%, transparent)', background: 'var(--accent-soft)' }}
          >
            <span className="shrink-0 text-[12px]">⚡</span>
            <span className="min-w-0 flex-1 truncate" style={{ color: 'var(--ink-soft)' }}>
              <span className="font-medium" style={{ color: 'var(--ink)' }}>{t('racePreJudgeRec')}：</span>
              {t(STRATEGY_KEY[preJudge.strategy])}
              {preJudge.summary ? <span style={{ color: 'var(--ink-faint)' }}> · {preJudge.summary}</span> : null}
            </span>
            <button
              type="button"
              onClick={() => onViewArtifact('preJudgeDetail', t('racePreJudgeDetail'))}
              className="shrink-0 rounded-lg px-1.5 py-0.5 text-[10.5px]"
              style={{ border: '1px solid var(--line)', color: 'var(--ink-soft)' }}
            >
              {t('racePreJudgeExpand')}
            </button>
            <button
              type="button"
              disabled={sending}
              onClick={() => void submitAcceptPreJudge()}
              className="shrink-0 rounded-lg px-2 py-0.5 text-[10.5px] font-semibold text-white disabled:opacity-40"
              style={{ background: 'var(--accent)' }}
            >
              {t('racePreJudgeAccept')}
            </button>
            <button
              type="button"
              disabled={sending}
              onClick={() => void submitDismissPreJudge()}
              className="shrink-0 rounded-lg px-1 py-0.5 text-[10.5px] disabled:opacity-40"
              style={{ color: 'var(--ink-faint)' }}
              aria-label={t('close')}
            >
              ✕
            </button>
          </div>
        )}
        <div className="mt-2 grid grid-cols-2 gap-1.5">
          {strategies.map((st) => {
            const selected = strategy === st;
            return (
              <button
                key={st}
                type="button"
                onClick={() => setStrategy(st)}
                className={`rounded-xl px-2 py-2 text-[12px] transition ${selected ? 'font-semibold' : ''}`}
                style={{
                  border: `1px solid ${selected ? 'var(--accent)' : 'var(--line)'}`,
                  background: selected ? 'var(--accent-soft)' : 'var(--bg-input)',
                  color: selected ? 'var(--accent)' : 'var(--ink-soft)',
                }}
              >
                {t(STRATEGY_KEY[st])}
              </button>
            );
          })}
        </div>
        <textarea
          value={comment}
          onChange={(e) => setComment(e.target.value)}
          rows={2}
          placeholder={t('raceDecisionCommentPh')}
          className="mt-2 w-full resize-none rounded-xl px-2.5 py-1.5 text-[12.5px] outline-none"
          style={{ border: '1px solid var(--line)', background: 'var(--bg-input)', color: 'var(--ink)' }}
        />
        <button
          type="button"
          disabled={!strategy || sending}
          onClick={() => void submitAdopt()}
          className="mt-2 flex h-9 w-full items-center justify-center gap-1.5 rounded-xl text-[13px] font-semibold text-white transition active:scale-[0.99] disabled:opacity-40"
          style={{ background: 'var(--accent)' }}
        >
          {sending && <BrandSpinner size={13} color="#fff" />}
          {t('raceDecisionSubmit')}
        </button>

        {/* 次级操作：对方案不满意可重跑规划（确认后清空方案/反驳回炉）；或先调整选手再决策 */}
        <div className="mt-2 flex gap-2">
          <button
            type="button"
            disabled={sending}
            onClick={() => setConfirmRestart(true)}
            className="flex h-8 flex-1 items-center justify-center gap-1 rounded-xl text-[11.5px] transition active:scale-[0.98] disabled:opacity-40"
            style={{ border: '1px solid color-mix(in srgb, var(--warn) 30%, var(--line))', background: 'var(--bg-input)', color: 'var(--warn)' }}
          >
            <RotateCcw size={12} /> {t('raceRestartPlanning')}
          </button>
          <button
            type="button"
            disabled={sending}
            onClick={onTune}
            className="flex h-8 flex-1 items-center justify-center gap-1 rounded-xl text-[11.5px] transition active:scale-[0.98] disabled:opacity-40"
            style={{ border: '1px solid var(--line)', background: 'var(--bg-input)', color: 'var(--ink-soft)' }}
          >
            <SlidersHorizontal size={12} /> {t('raceTuneAdjust')}
          </button>
        </div>

        <ConfirmDialog
          open={confirmRestart}
          title={t('raceRestartPlanningConfirmTitle')}
          message={t('raceRestartPlanningConfirmMsg')}
          confirmLabel={t('raceRestartPlanning')}
          busy={restartBusy}
          onClose={() => setConfirmRestart(false)}
          onConfirm={() => void submitRestartPlanning()}
        />
      </div>
    );
  }

  // ④c 方案评审：批注修订循环 + 定稿
  if (race.awaitingFinalize) {
    const submitRevise = async (): Promise<void> => {
      const annotation = note.trim();
      if (!annotation || sending) return;
      setSending(true);
      const ok = await reviseRace(race.id, annotation);
      setSending(false);
      if (!ok) {
        showToast(t('raceDecisionError'));
        return;
      }
      setNote('');
      setPendingRevise(true);
    };
    const submitFinalize = async (): Promise<void> => {
      if (sending) return;
      setSending(true);
      const ok = await finalizeRace(race.id);
      setSending(false);
      if (!ok) showToast(t('raceDecisionError'));
    };
    // 重新出方案：按既定策略白纸重出（v+1 覆盖），等待新版本号到达解除等待态。
    const submitRerunJudge = async (): Promise<void> => {
      if (sending) return;
      setSending(true);
      const ok = await rerunRaceJudge(race.id);
      setSending(false);
      if (!ok) {
        showToast(t('raceDecisionError'));
        return;
      }
      setPendingRework(true);
    };
    return (
      <div className="mb-3 rounded-2xl px-3 py-3" style={{ border: '1px solid var(--line)', background: 'var(--bg-panel)' }}>
        <div className="flex items-center gap-1.5">
          <span className="text-[13px] font-semibold" style={{ color: 'var(--ink)' }}>{t('raceFinalPlanTitle')}</span>
          <span className="rounded-md px-1.5 py-0.5 font-mono text-[10px]" style={{ border: '1px solid var(--line)', color: 'var(--ink-faint)' }}>
            v{race.finalPlanVersion}
          </span>
          {race.adoptStrategy && (
            <span className="min-w-0 flex-1 truncate text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
              {t('raceStrategyLabel', { strategy: t(STRATEGY_KEY[race.adoptStrategy]) })}
            </span>
          )}
          <button
            type="button"
            onClick={() => onViewArtifact('finalPlan', t('raceFinalPlanTitle'))}
            className="ml-auto flex h-6 w-6 items-center justify-center rounded-lg"
            style={{ color: 'var(--ink-faint)' }}
            aria-label={t('raceFinalPlanTitle')}
          >
            <Maximize2 size={13} />
          </button>
        </div>

        <div className="mt-2 max-h-56 overflow-y-auto rounded-xl px-2.5 py-2" style={{ background: 'var(--bg-input)' }}>
          {planText ? (
            <MdFenceScope text={planText}>
              <div className="md-body text-[12px] leading-relaxed">
                <ReactMarkdown
                  remarkPlugins={defaultRemarkPlugins}
                  rehypePlugins={defaultRehypePlugins}
                  components={{
                    pre: StableMdPre,
                    a: (props) => <a {...props} target="_blank" rel="noopener noreferrer" />,
                  }}
                >
                  {planText}
                </ReactMarkdown>
              </div>
            </MdFenceScope>
          ) : (
            <div className="flex justify-center py-4">
              <BrandSpinner size={16} color="var(--accent)" />
            </div>
          )}
        </div>

        {race.lastAnnotation && !pendingRevise && (
          <div
            className="mt-2 rounded-r-lg px-2.5 py-1.5 text-[11.5px]"
            style={{ borderLeft: '2px solid var(--warn)', background: 'var(--bg-input)', color: 'var(--ink-soft)' }}
          >
            {race.lastAnnotation}
          </div>
        )}

        {pendingRevise || pendingRework ? (
          <div className="mt-2 flex items-center justify-center gap-1.5 py-1 text-[12px]" style={{ color: 'var(--ink-soft)' }}>
            <BrandSpinner size={13} color="var(--accent)" /> {pendingRevise ? t('raceRevising') : t('raceRerunJudgeWorking')}
          </div>
        ) : (
          <>
            <textarea
              value={note}
              onChange={(e) => setNote(e.target.value)}
              rows={2}
              placeholder={t('raceAnnotatePh')}
              className="mt-2 w-full resize-none rounded-xl px-2.5 py-1.5 text-[12.5px] outline-none"
              style={{ border: '1px solid var(--line)', background: 'var(--bg-input)', color: 'var(--ink)' }}
            />
            <div className="mt-2 flex gap-2">
              <button
                type="button"
                disabled={!note.trim() || sending}
                onClick={() => void submitRevise()}
                className="flex h-9 flex-1 items-center justify-center gap-1 rounded-xl text-[12.5px] transition active:scale-[0.99] disabled:opacity-40"
                style={{ border: '1px solid var(--line)', background: 'var(--bg-input)', color: 'var(--ink-soft)' }}
              >
                <PenLine size={13} /> {t('raceReviseSubmit')}
              </button>
              <button
                type="button"
                disabled={sending}
                onClick={() => void submitFinalize()}
                className="flex h-9 flex-1 items-center justify-center gap-1 rounded-xl text-[12.5px] font-semibold text-white transition active:scale-[0.99] disabled:opacity-40"
                style={{ background: 'var(--accent)' }}
              >
                <Check size={14} /> {t('raceFinalizeSubmit')}
              </button>
            </div>
            {/* 次级操作：不满意方案可让裁判白纸重出（v+1 覆盖）；或先调整裁判/选手再重出 */}
            <div className="mt-2 flex gap-2">
              <button
                type="button"
                disabled={sending}
                onClick={() => void submitRerunJudge()}
                className="flex h-8 flex-1 items-center justify-center gap-1 rounded-xl text-[11.5px] transition active:scale-[0.98] disabled:opacity-40"
                style={{ border: '1px solid var(--line)', background: 'var(--bg-input)', color: 'var(--ink-soft)' }}
              >
                <RefreshCw size={12} /> {t('raceRerunJudge')}
              </button>
              <button
                type="button"
                disabled={sending}
                onClick={onTune}
                className="flex h-8 flex-1 items-center justify-center gap-1 rounded-xl text-[11.5px] transition active:scale-[0.98] disabled:opacity-40"
                style={{ border: '1px solid var(--line)', background: 'var(--bg-input)', color: 'var(--ink-soft)' }}
              >
                <SlidersHorizontal size={12} /> {t('raceTuneAdjust')}
              </button>
            </div>
          </>
        )}
      </div>
    );
  }

  // 已采纳待出稿窗口（裁判回合进行中）：lane 卡也在播，但给一张明确的等待卡；
  // 附上「重选策略」反悔入口（撤回采纳回到选策略关口，仅裁判尚未出方案时可用）。
  if (race.adoptStrategy && !race.hasFinalPlan) {
    const submitRevokeAdopt = async (): Promise<void> => {
      if (sending) return;
      setSending(true);
      const ok = await revokeRaceAdopt(race.id);
      setSending(false);
      if (!ok) showToast(t('raceDecisionError'));
    };
    return (
      <WaitingCard
        text={t('raceJudgeWorkingMobile')}
        action={
          <button
            type="button"
            disabled={sending}
            onClick={() => void submitRevokeAdopt()}
            className="mt-0.5 flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] transition active:scale-[0.97] disabled:opacity-40"
            style={{ border: '1px solid var(--line)', color: 'var(--ink-faint)' }}
          >
            {sending ? <BrandSpinner size={11} color="var(--ink-faint)" /> : <Undo2 size={11} />}
            {t('raceRevokeAdopt')}
          </button>
        }
      />
    );
  }
  return null;
}
