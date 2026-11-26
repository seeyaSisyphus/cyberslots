/**
 * RaceArtifactSheet — 赛马产物正文查看器（方案 / 反驳 / 最终方案）。
 * 投影只外发存在性位图，正文经 race.artifact 按需拉取并缓存（raceArtifacts）。
 * 关闭离场动画期间保留最后一份正文/标题（ref 兜底），避免内容闪成加载态。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MessageSquarePlus, X } from 'lucide-react';

import { engineRoleModelLabel } from '@shared/claudeModelLabels';
import type { RaceViewModel, RaceViewRoleConfig } from '@shared/raceViewModel';
import { useI18nStore, useT } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import { BrandSpinner } from './BrandSpinner';
import { MdShell } from './MdBody';
import type { OpenLocalFile } from './MobileMdLink';
import { EngineIcon } from './EngineIcon';
import { Sheet } from './Sheet';
import type { RemoteRaceArtifactKind } from '../rpc/protocol';
export default function RaceArtifactSheet({
  raceId,
  kind,
  title,
  roleConfig,
  modelLabels,
  fallbackText,
  onClose,
  onOpenFile,
  race,
  onQuote,
}: {
  raceId: string;
  kind: RemoteRaceArtifactKind | null;
  title: string;
  roleConfig?: RaceViewRoleConfig<string> | null;
  /** claude 别名槽位 → 展示名（race.modelLabels 投影）：把 sonnet 等槽位别名
   *  显示为网关转接后的真实模型名，无映射回落内置友好名。 */
  modelLabels?: Record<string, string>;
  /** 兜底正文（本地已有摘要时首帧呈现，避免网络在途或失败时空屏） */
  fallbackText?: string;
  onClose: () => void;
  /** 产物正文里的本地文件链接出口（宿主会话文件预览）；未传则链接不外跳、不动作。 */
  onOpenFile?: OpenLocalFile;
  race?: RaceViewModel<string> | null;
  /** 「引用到对话」回调（可选；传入时底部显示引用条，携带正文、标题与产物类别）。 */
  onQuote?: (text: string, title: string, kind?: RemoteRaceArtifactKind) => void;
}): JSX.Element {
  const t = useT();
  const locale = useI18nStore((s) => s.locale);
  const [activeKind, setActiveKind] = useState<RemoteRaceArtifactKind | null>(kind);

  useEffect(() => {
    setActiveKind(kind);
  }, [kind]);

  const availableTabs = useMemo(() => {
    if (!race) return [];
    interface ArtifactTabItem {
      kind: RemoteRaceArtifactKind;
      label: string;
      roleConfig?: RaceViewRoleConfig<string> | null;
    }
    const list: ArtifactTabItem[] = [];
    if (race.hasFinalPlan || (race.finalPlanVersion ?? 0) > 0) {
      list.push({
        kind: 'finalPlan',
        label: `${t('raceFinalPlanTitle')}${race.finalPlanVersion ? ` v${race.finalPlanVersion}` : ''}`,
        roleConfig: race.roles?.judge,
      });
    }
    if (race.artifacts?.planA) {
      list.push({ kind: 'planA', label: t('raceArtifactPlan', { letter: 'A' }), roleConfig: race.roles?.racerA });
    }
    if (race.artifacts?.planB) {
      list.push({ kind: 'planB', label: t('raceArtifactPlan', { letter: 'B' }), roleConfig: race.roles?.racerB });
    }
    if (race.artifacts?.planC && race.roles?.racerC) {
      list.push({ kind: 'planC', label: t('raceArtifactPlan', { letter: 'C' }), roleConfig: race.roles?.racerC });
    }
    if (race.artifacts?.rebuttalA) {
      list.push({ kind: 'rebuttalA', label: t('raceArtifactRebuttal', { letter: 'A' }), roleConfig: race.roles?.racerA });
    }
    if (race.artifacts?.rebuttalB) {
      list.push({ kind: 'rebuttalB', label: t('raceArtifactRebuttal', { letter: 'B' }), roleConfig: race.roles?.racerB });
    }
    // 三选手的 C 位反驳（与 planC 同构：C 在场才有意义；词条与 RacePage 产物 chips 一致）。
    if (race.artifacts?.rebuttalC && race.roles?.racerC) {
      list.push({ kind: 'rebuttalC', label: t('raceArtifactRebuttal', { letter: 'C' }), roleConfig: race.roles?.racerC });
    }
    if (race.audit?.hasBody || race.audit?.issues?.length) {
      list.push({ kind: 'audit', label: t('raceStageAuditing'), roleConfig: race.roles?.auditor });
    }
    if (race.preJudgeRecommendation) {
      list.push({ kind: 'preJudgeDetail', label: t('racePreJudgeDetail'), roleConfig: race.roles?.preJudge });
    }
    if (race.hasContextSeed) {
      list.push({
        kind: 'contextSeed',
        label: race.contextSeedCount ? t('raceSeedReadback', { n: race.contextSeedCount }) : t('raceContextSeedTab'),
        roleConfig: null,
      });
    }
    return list;
  }, [race, t]);

  const effectiveKind = activeKind ?? kind;
  const activeTab = availableTabs.find((x) => x.kind === effectiveKind);
  const effectiveTitle = activeTab ? activeTab.label : title;
  const effectiveRoleConfig = activeTab?.roleConfig !== undefined ? activeTab.roleConfig : roleConfig;

  const lastKeyRef = useRef('');
  const lastTitleRef = useRef('');
  const lastRoleConfigRef = useRef<RaceViewRoleConfig<string> | null>(null);
  if (effectiveKind) {
    lastKeyRef.current = `${raceId}:${effectiveKind}`;
    lastTitleRef.current = effectiveTitle;
    if (effectiveRoleConfig !== undefined) lastRoleConfigRef.current = effectiveRoleConfig;
  }
  const currentCfg = lastRoleConfigRef.current;
  const currentKey = effectiveKind ? `${raceId}:${effectiveKind}` : lastKeyRef.current;
  const cachedText = useRemoteStore((s) => (currentKey ? s.raceArtifacts[currentKey] : undefined));
  /** 服务端正文为空串时回落到本地摘要；undefined 表示结果尚未回来（≠ 空正文）。 */
  const text = cachedText || fallbackText;
  const loaded = cachedText !== undefined;
  const loadRaceArtifact = useRemoteStore((s) => s.loadRaceArtifact);
  const [failed, setFailed] = useState(false);
  // 请求序号：重试可能并发多个请求，只有最后一次的结果允许改写失败态。
  const seqRef = useRef(0);

  // 每次打开都重拉：冻结产物（plan/rebuttal）不变，finalPlan 随版本更替；
  // 新鲜度由「打开动作」保证；失败置 failed 走重试态（有本地摘要时保留摘要并提示）。
  const fetchArtifact = useCallback(() => {
    if (!effectiveKind) return;
    const seq = ++seqRef.current;
    setFailed(false);
    void loadRaceArtifact(raceId, effectiveKind).then((ok) => {
      if (seqRef.current === seq && !ok) setFailed(true);
    });
  }, [raceId, effectiveKind, loadRaceArtifact]);

  useEffect(() => {
    fetchArtifact();
    // 关闭/切换产物时作废在途回调，避免旧请求把新面板打成失败态。
    return () => {
      seqRef.current += 1;
    };
  }, [fetchArtifact]);

  return (
    <Sheet open={!!kind} onClose={onClose} dock>
      {/* 顶栏：去硬线规范，依赖自然留白与字阶过渡 */}
      <div className="flex items-center justify-between px-5 pt-3.5 pb-1">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span className="shrink-0 text-[14px] font-semibold leading-none text-ink">{lastTitleRef.current}</span>
          {currentCfg && (
            <span
              className="inline-flex h-5 min-w-0 max-w-[220px] items-center gap-1 rounded-md px-1.5 font-mono text-[10.5px] text-ink-soft"
              style={{ background: 'var(--bg-hover)', border: '1px solid var(--line)' }}
            >
              <EngineIcon engine={currentCfg.engine} size={12} className="shrink-0" />
              <span className="truncate leading-[1.2]">
                {engineRoleModelLabel(currentCfg.engine, currentCfg.modelId, modelLabels, locale, { short: true }) || currentCfg.engine}
              </span>
            </span>
          )}
        </div>
        <button type="button" onClick={onClose} className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink" aria-label={t('close')}>
          <X size={15} />
        </button>
      </div>
      {/* 多产物切换 Tab：去满宽硬线，无下划实线，自然留白 */}
      {availableTabs.length > 1 && (
        <div className="flex items-center gap-1.5 overflow-x-auto px-5 py-2 no-scrollbar">
          {availableTabs.map((tab) => (
            <button
              key={tab.kind}
              type="button"
              onClick={() => setActiveKind(tab.kind)}
              className={`shrink-0 rounded-lg px-2.5 py-1 text-[11.5px] font-medium transition active:scale-95 ${
                effectiveKind === tab.kind
                  ? 'bg-accent text-white shadow-xs'
                  : 'bg-bg-panel text-ink-soft hover:bg-bg-hover active:bg-bg-hover'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      )}
      {/* pt-4 + px-5：大抽屉充裕留白（契约 1 去硬线 + 留白通透），首标题即使被清 margin-top 也有呼吸间距 */}
      <div data-testid="race-artifact-scroll" className="max-h-[72vh] overflow-y-auto px-5 pt-4 pb-8">
        {text ? (
          <>
            {failed && (
              <div
                className="mb-2 flex items-center gap-2 rounded-lg px-2 py-1 text-[11px]"
                style={{ border: '1px solid var(--line)', color: 'var(--ink-soft)' }}
              >
                <span className="min-w-0 flex-1">{t('raceArtifactLoadFailed')}</span>
                <button
                  type="button"
                  onClick={() => fetchArtifact()}
                  className="shrink-0 rounded-md px-1.5 py-0.5"
                  style={{ color: 'var(--accent)' }}
                >
                  {t('raceRetry')}
                </button>
              </div>
            )}
            <MdShell text={text} className="md-body text-[12.5px] leading-relaxed" onOpenFile={onOpenFile} />
          </>
        ) : failed ? (
          <div className="flex flex-col items-center justify-center gap-2 py-10 text-center text-[12px]" style={{ color: 'var(--ink-faint)' }}>
            <span>{t('raceArtifactLoadFailed')}</span>
            <button
              type="button"
              onClick={() => fetchArtifact()}
              className="rounded-lg border px-3 py-1 text-[11px] text-ink transition active:bg-bg-hover"
              style={{ borderColor: 'var(--line)' }}
            >
              {t('raceRetry')}
            </button>
          </div>
        ) : loaded ? (
          <div className="py-10 text-center text-[12px]" style={{ color: 'var(--ink-faint)' }}>{t('raceArtifactEmpty')}</div>
        ) : (
          <div className="flex justify-center py-10">
            <BrandSpinner size={18} color="var(--brand-star)" />
          </div>
        )}
      </div>
      {text && onQuote && (
        <div
          className="flex items-center justify-between px-5 py-2.5 bg-bg-panel/90 backdrop-blur-lg border-t border-[color-mix(in_srgb,var(--line)_35%,transparent)]"
          style={{ paddingBottom: 'max(10px, env(safe-area-inset-bottom, 0px))' }}
        >
          <span className="text-[11px] text-ink-faint truncate max-w-[180px]">
            {lastTitleRef.current}
          </span>
          <button
            type="button"
            onClick={() => {
              onQuote(text, lastTitleRef.current, effectiveKind ?? undefined);
              onClose();
            }}
            className="flex items-center gap-1.5 rounded-xl bg-accent px-3 py-1.5 text-[12px] font-semibold text-white transition active:scale-95 shadow-sm"
          >
            <MessageSquarePlus size={13} />
            <span>{t('raceQuoteToChat')}</span>
          </button>
        </div>
      )}
    </Sheet>
  );
}
