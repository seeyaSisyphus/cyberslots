/**
 * RaceArtifactSheet — 赛马产物正文查看器（方案 / 反驳 / 最终方案）。
 * 投影只外发存在性位图，正文经 race.artifact 按需拉取并缓存（raceArtifacts）。
 * 关闭离场动画期间保留最后一份正文/标题（ref 兜底），避免内容闪成加载态。
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { MessageSquarePlus, X } from 'lucide-react';

import { engineRoleModelLabel, raceModelDisplayLabelForPair } from '@shared/claudeModelLabels';
import { resolveAuditRoleLabels, type AuditorRole } from '@shared/raceAuditRoles';
import type { RaceViewModel, RaceViewRoleConfig } from '@shared/raceViewModel';
import { useI18nStore, useT } from '../i18n';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { useEnterLeave } from '../hooks/useEnterLeave';
import { MOBILE_Z_CLASS } from '../layers/zIndex';
import { raceArtifactCacheKey } from '../store/raceArtifactActions';
import { useRemoteStore } from '../store/remoteStore';
import { BrandSpinner } from './BrandSpinner';
import { MdShell } from './MdBody';
import type { OpenLocalFile } from './MobileMdLink';
import { EngineIcon } from './EngineIcon';
import { Sheet } from './Sheet';
import type { RemoteRaceArtifactKind } from '../rpc/protocol';

function RaceArtifactDialog({
  open,
  label,
  onClose,
  children,
}: {
  open: boolean;
  label: string;
  onClose: () => void;
  children: ReactNode;
}): JSX.Element | null {
  const { mounted, leaving } = useEnterLeave(open, 160);
  useBackIntercept(open, onClose, { modal: 'race-artifact-dialog' });
  if (!mounted) return null;

  return createPortal(
    <div
      data-testid="race-artifact-dialog"
      role="dialog"
      aria-modal="true"
      aria-label={label || undefined}
      className={`fixed inset-0 ${MOBILE_Z_CLASS.highSheet} flex items-center justify-center bg-black/45 px-4 py-6 backdrop-blur-sm ${leaving ? 'overlay-out' : 'overlay-in'}`}
      style={leaving ? { pointerEvents: 'none' } : undefined}
    >
      <div
        className={`flex h-[78dvh] max-h-[780px] w-full max-w-md flex-col overflow-hidden rounded-[22px] border border-line/60 shadow-2xl ${leaving ? 'pop-out' : 'pop-in'}`}
        style={{ background: 'var(--bg)' }}
      >
        {children}
      </div>
    </div>,
    document.body,
  );
}

export default function RaceArtifactSheet({
  raceId,
  kind,
  initialSubRole,
  round,
  title,
  roleConfig,
  modelLabels,
  fallbackText,
  onClose,
  onOpenFile,
  race,
  onQuote,
  presentation = 'sheet',
}: {
  raceId: string;
  kind: RemoteRaceArtifactKind | null;
  /** 多路审计初始选中的子审计槽位；未传时默认汇总视图。 */
  initialSubRole?: AuditorRole;
  /** 可选审计轮次（按 `(raceId, kind, subRole, round)` 缓存）。 */
  round?: number;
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
  /** rail 使用居中弹窗；赛马页保持贴底抽屉。 */
  presentation?: 'sheet' | 'dialog';
}): JSX.Element {
  const t = useT();
  const locale = useI18nStore((s) => s.locale);
  const auditRolePresets = useRemoteStore((s) => s.settings?.race?.auditRolePresets);
  const [activeKind, setActiveKind] = useState<RemoteRaceArtifactKind | null>(kind);
  const [activeSubRole, setActiveSubRole] = useState<AuditorRole | undefined>(initialSubRole);

  useEffect(() => {
    setActiveKind(kind);
    setActiveSubRole(kind === 'audit' ? initialSubRole : undefined);
  }, [kind, initialSubRole]);

  const availableTabs = useMemo(() => {
    if (!race) return [];
    interface ArtifactTabItem {
      kind: RemoteRaceArtifactKind;
      label: string;
      roleConfig?: RaceViewRoleConfig<string> | null;
    }
    const list: ArtifactTabItem[] = [];
    if (race.hasFinalPlan) {
      list.push({
        kind: 'finalPlan',
        label: `${t('raceFinalPlanTitle')}${race.finalPlanVersion ? ` v${race.finalPlanVersion}` : ''}`,
        roleConfig: race.roles?.judge,
      });
    }
    if (race.hasSourcePlan) {
      list.push({
        kind: 'sourcePlan',
        label: t('raceArtifactSourcePlan'),
        roleConfig: null,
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
      list.push({ kind: 'preJudgeDetail', label: t('racePreJudgeDetail'), roleConfig: race.roles?.preJudge ?? race.roles?.judge });
    }
    if (race.hasContextSeed) {
      list.push({
        kind: 'contextSeed',
        label: race.contextSeedCount ? t('raceSeedReadback', { n: race.contextSeedCount }) : t('raceContextSeedTab'),
        roleConfig: null,
      });
    }
    if (race.hasStagedContext) {
      list.push({
        kind: 'stagedContext',
        label: t('raceStagedContextTab'),
        roleConfig: null,
      });
    }
    return list;
  }, [race, t]);

  const effectiveKind = activeKind ?? kind;
  const effectiveSubRole = effectiveKind === 'audit' ? activeSubRole : undefined;
  const auditSubTabs = useMemo(() => {
    if (!race || effectiveKind !== 'audit') return [];
    const subs = race.audit?.subAudits;
    if (!subs || subs.length <= 1) return [];
    const labels = resolveAuditRoleLabels(
      subs.map((s) => s.role),
      race.auditRoleBindings,
      locale,
      auditRolePresets,
    );
    return [
      { id: 'summary' as const, subRole: undefined as AuditorRole | undefined, label: t('raceAuditTabSummary') },
      ...subs.map((s) => ({
        id: s.role,
        subRole: s.role as AuditorRole | undefined,
        label: s.label || labels[s.role] || s.role,
        passed: s.passed,
        faulted: Boolean(s.fault),
      })),
    ];
  }, [auditRolePresets, effectiveKind, locale, race, t]);
  const activeTab = availableTabs.find((x) => x.kind === effectiveKind);
  const effectiveTitle = activeTab ? activeTab.label : title;
  const effectiveRoleConfig =
    effectiveKind === 'audit' && effectiveSubRole && race?.roles?.[effectiveSubRole]
      ? race.roles[effectiveSubRole]
      : activeTab?.roleConfig !== undefined
        ? activeTab.roleConfig
        : roleConfig;

  const artifactOpts = useMemo(
    () =>
      effectiveSubRole || round !== undefined
        ? { ...(effectiveSubRole ? { subRole: effectiveSubRole } : {}), ...(round !== undefined ? { round } : {}) }
        : undefined,
    [effectiveSubRole, round],
  );
  const lastKeyRef = useRef('');
  const lastTitleRef = useRef('');
  const lastRoleConfigRef = useRef<RaceViewRoleConfig<string> | null>(null);
  if (effectiveKind) {
    lastKeyRef.current = raceArtifactCacheKey(raceId, effectiveKind, artifactOpts);
    lastTitleRef.current = effectiveTitle;
    if (effectiveRoleConfig !== undefined) lastRoleConfigRef.current = effectiveRoleConfig;
  }
  const currentCfg = lastRoleConfigRef.current;
  const currentKey = effectiveKind ? raceArtifactCacheKey(raceId, effectiveKind, artifactOpts) : lastKeyRef.current;
  const cachedText = useRemoteStore((s) => (currentKey ? s.raceArtifacts[currentKey] : undefined));
  /** 服务端正文为空串时回落到本地摘要；undefined 表示结果尚未回来（≠ 空正文）。 */
  const text = cachedText || (effectiveSubRole ? undefined : fallbackText);
  const loaded = cachedText !== undefined;
  const loadRaceArtifact = useRemoteStore((s) => s.loadRaceArtifact);
  const [failed, setFailed] = useState(false);
  // 请求序号：重试可能并发多个请求，只有最后一次的结果允许改写失败态。
  const seqRef = useRef(0);

  const scrollRef = useRef<HTMLDivElement>(null);
  const [hasScrolledTop, setHasScrolledTop] = useState(false);
  const prevArtifactKeyRef = useRef('');
  useEffect(() => {
    if (!kind || !effectiveKind) {
      prevArtifactKeyRef.current = '';
      return;
    }
    const nextKey = raceArtifactCacheKey(raceId, effectiveKind, artifactOpts);
    if (prevArtifactKeyRef.current !== nextKey) {
      prevArtifactKeyRef.current = nextKey;
      if (scrollRef.current) scrollRef.current.scrollTop = 0;
      setHasScrolledTop(false);
    }
  }, [kind, raceId, effectiveKind, artifactOpts]);

  // 每次打开都重拉：冻结产物（plan/rebuttal）不变，finalPlan 随版本更替；
  // 新鲜度由「打开动作」保证；失败置 failed 走重试态（有本地摘要时保留摘要并提示）。
  const fetchArtifact = useCallback(() => {
    if (!effectiveKind) return;
    const seq = ++seqRef.current;
    setFailed(false);
    const req = artifactOpts
      ? loadRaceArtifact(raceId, effectiveKind, artifactOpts)
      : loadRaceArtifact(raceId, effectiveKind);
    void req.then((ok) => {
      if (seqRef.current === seq && !ok) setFailed(true);
    });
  }, [raceId, effectiveKind, artifactOpts, loadRaceArtifact]);

  useEffect(() => {
    fetchArtifact();
    // 关闭/切换产物时作废在途回调，避免旧请求把新面板打成失败态。
    return () => {
      seqRef.current += 1;
    };
  }, [fetchArtifact]);

  const content = (
    <>
      {/* 顶栏：去硬线规范，依赖自然留白与字阶过渡；shrink-0 防止长正文挤压顶栏 */}
      <div className="flex shrink-0 items-center justify-between px-5 pt-3.5 pb-1">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span className="shrink-0 text-[14px] font-semibold leading-none text-ink">{lastTitleRef.current}</span>
          {currentCfg && (
            <span
              className="inline-flex h-5 min-w-0 max-w-[220px] items-center gap-1 rounded-md px-1.5 font-mono text-[10.5px] text-ink-soft"
              style={{ background: 'var(--bg-hover)', border: '1px solid var(--line)' }}
            >
              <EngineIcon engine={currentCfg.engine} size={12} className="shrink-0" />
              <span className="truncate leading-[1.2]">
                {(race
                  ? raceModelDisplayLabelForPair(race, currentCfg.engine, currentCfg.modelId, locale, { short: true })
                  : engineRoleModelLabel(currentCfg.engine, currentCfg.modelId, modelLabels, locale, { short: true })) || currentCfg.engine}
              </span>
            </span>
          )}
        </div>
        <button type="button" onClick={onClose} className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink" aria-label={t('close')}>
          <X size={15} />
        </button>
      </div>
      {/* 多产物切换 Tab：shrink-0 防止带 overflow-x-auto 的容器在 flex-col 下被压缩裁切标签底缘；
          pb-3 为下方正文滚动保留充足视觉呼吸边距 */}
      {availableTabs.length > 1 && (
        <div
          data-testid="race-artifact-tabs"
          className={`flex shrink-0 items-center gap-1.5 overflow-x-auto px-5 pt-2 ${auditSubTabs.length > 0 ? 'pb-1.5' : 'pb-3'} no-scrollbar`}
        >
          {availableTabs.map((tab) => (
            <button
              key={tab.kind}
              type="button"
              onClick={() => {
                setActiveKind(tab.kind);
                if (tab.kind !== 'audit') setActiveSubRole(undefined);
              }}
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
      {auditSubTabs.length > 0 && (
        <div
          data-testid="race-artifact-audit-subtabs"
          className="flex shrink-0 items-center gap-1.5 overflow-x-auto px-5 pt-1 pb-2.5 no-scrollbar"
        >
          {auditSubTabs.map((sub) => {
            const active = (sub.subRole ?? undefined) === (effectiveSubRole ?? undefined);
            return (
              <button
                key={sub.id}
                type="button"
                data-audit-subtab={sub.id}
                onClick={() => setActiveSubRole(sub.subRole)}
                className={`shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-medium transition active:scale-95 ${
                  active
                    ? 'bg-accent-soft text-accent ring-1 ring-inset ring-accent/40'
                    : 'bg-bg-panel text-ink-soft active:bg-bg-hover'
                }`}
              >
                {sub.label}
              </button>
            );
          })}
        </div>
      )}
      {/* min-h-0 flex-1 接管剩余空间并内部滚动（替代 max-h-[72vh] 挤占兄弟高度）；
          滚动后挂载顶部 24px 羽化渐变遮罩，消除标签底边硬切字头的断裂感（契约 106）；
          pt-4 + px-5：首标题即使被清 margin-top 也有呼吸间距（契约 255）。 */}
      <div
        ref={scrollRef}
        data-testid="race-artifact-scroll"
        onScroll={(e) => {
          const scrolled = e.currentTarget.scrollTop > 2;
          if (scrolled !== hasScrolledTop) setHasScrolledTop(scrolled);
        }}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pt-4 pb-8"
        style={{
          WebkitMaskImage: hasScrolledTop
            ? 'linear-gradient(to bottom, transparent 0px, #000 24px, #000 100%)'
            : undefined,
          maskImage: hasScrolledTop
            ? 'linear-gradient(to bottom, transparent 0px, #000 24px, #000 100%)'
            : undefined,
        }}
      >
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
            <MdShell text={text} className="md-body text-[12.5px] leading-relaxed" onOpenFile={onOpenFile} onOpenFileRef={onOpenFile} />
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
          className="flex shrink-0 items-center justify-between px-5 py-2.5 bg-bg-panel/90 backdrop-blur-lg border-t border-[color-mix(in_srgb,var(--line)_35%,transparent)]"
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
    </>
  );

  return presentation === 'dialog' ? (
    <RaceArtifactDialog open={!!kind} label={effectiveTitle} onClose={onClose}>
      {content}
    </RaceArtifactDialog>
  ) : (
    <Sheet open={!!kind} onClose={onClose} dock>
      {content}
    </Sheet>
  );
}
