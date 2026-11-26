/**
 * RaceSetup — 发起赛马的配置对话框：任务描述 + 5 个角色（选手A/B、裁判、
 * Builder、审计）各自独立配置引擎/模型/思考档。发令后立即创建并开跑。
 *
 * 模型为下拉选择并预选各引擎默认值、思考深度默认最大档 —— 目录数据源
 * 见共用 hook `useEngineCatalogs`（与重试调参弹窗 RoleTuneDialog 共用）。
 * 工作目录取当前激活会话的 cwd（work 模式）；纯聊天会话则各角色走草稿目录。
 */

import { AlertTriangle, CopyPlus, Flag, Paperclip, X } from 'lucide-react';

import { BrandSpinner } from '../brand';
import { ImageThumb, Lightbox, draftLightboxSlots } from '../attachments';
import { FileTypeIcon } from '../MessageItem';
import { RaceHorse } from '../RaceHorse';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import type { EngineId } from '@shared/types';
import type { RaceAdoptStrategy, RaceMaxRepairRounds, RacePreJudgeMode, RaceRole, RaceRoleConfigs } from '@shared/race';
import {
  DEFAULT_MAX_REPAIR_ROUNDS,
  RACE_MAX_REPAIR_OPTIONS,
  RACE_ROLES,
  sameCwdActiveRaces,
  sanitizeRaceMaxRepairRounds,
} from '@shared/race';
import {
  availableDesignateStrategies,
  isRaceHostConflictError,
  normalizeDesignateStrategy,
} from '@shared/raceM3Ui';
import { engineSupportsAgentPreset } from '@shared/engineCapabilities';
import { sanitizeRaceRoleAgentPreset } from '@shared/raceSettings';
import {
  seedReceiverRoles,
  serializeContextSeed,
  type SeedSourceMessage,
} from '@shared/raceSeed';
import { useRaceSeedController } from '@shared-ui/hooks/useRaceSeedController';
import { buildRaceContextRecipe } from '@shared/raceContext';
import { adoptStrategyLabel, useT } from '../../i18n';
import { useChatStore } from '../../store/chatStore';
import { showToast } from '../../store/toastStore';
import { useRaceStore } from '../../store/raceStore';
import { useEngineOrder } from '../EngineIcon';
import ContextSeedEditor from './ContextSeedEditor';
import { RaceRoleColumns, RaceRoleRows, type RaceRoleRowValue } from './RaceRoleRows';
import { useAttachmentDraftPipeline } from '../../hooks/useAttachmentDraftPipeline';
import { useEngineRoleSelection } from '../../hooks/useEngineRoleSelection';
import { useEscClose } from '../../hooks/useEscClose';
import { useOverlayTransition, MODAL_DURATION } from '../../hooks/useOverlayTransition';
import { IconButton } from '../IconButton';
import OverlaySurface from '../OverlaySurface';
import OnboardingTipBanner from '../onboarding/OnboardingTipBanner';

interface RoleDraft {
  engine: EngineId;
  modelId: string;
  effort: string;
  /** dsh agent preset（仅 builder 行可选；选手/裁判/审计由主进程硬编码 standard）。 */
  agentPreset?: string;
}

/** modelId/effort 先留空，目录快照到达后由补默认 effect 填入默认模型 + 最大思考档。 */
const DEFAULT_ROLES: Record<RaceRole, RoleDraft> = {
  racerA: { engine: 'codex', modelId: '', effort: '' },
  racerB: { engine: 'kimi', modelId: '', effort: '' },
  racerC: { engine: 'opencode', modelId: '', effort: '' },
  judge: { engine: 'codex', modelId: '', effort: '' },
  builder: { engine: 'codex', modelId: '', effort: '' },
  auditor: { engine: 'codex', modelId: '', effort: '' },
  // 编排器内部临时角色（AI 初审），复用 judge 配置；不在配置 UI 展示。
  preJudge: { engine: 'codex', modelId: '', effort: '' },
};

/** 摘录（contextSeed）状态机与增删改收归 `@shared-ui/hooks/useRaceSeedController`。 */
const EMPTY_SEED_MESSAGES: readonly SeedSourceMessage[] = [];

export default function RaceSetup(): JSX.Element | null {
  const t = useT();
  const open = useRaceStore((s) => s.setupOpen);
  const cloneSource = useRaceStore((s) => s.setupCloneSource);
  const races = useRaceStore((s) => s.races);
  const closeSetup = useRaceStore((s) => s.closeSetup);
  const startRace = useRaceStore((s) => s.startRace);
  const activeMeta = useChatStore((s) => s.sessions.find((m) => m.id === s.activeSessionId));
  const parentMessages = useChatStore((s) => (s.activeSessionId ? s.ui[s.activeSessionId]?.messages : undefined));
  const raceDefaults = useChatStore((s) => s.settings?.race);
  const availability = useChatStore((s) => s.engineAvailability);
  const engineOrder = useEngineOrder();
  const [prompt, setPrompt] = useState('');
  const [roles, setRoles] = useState<Record<RaceRole, RoleDraft>>(DEFAULT_ROLES);
  const [includeC, setIncludeC] = useState(false);
  const watchedEngines = useMemo(() => Object.values(roles).map((r) => r.engine), [roles]);
  const {
    snap,
    ocCatalog,
    dshCatalog,
    piModels,
    modelOptions,
    effortOptions,
    applyConcreteRoleChange,
    reconcileConcreteDrafts,
  } = useEngineRoleSelection({ enabled: open, engines: watchedEngines });
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
  const {
    withContext,
    setWithContext,
    seedItems,
    seedMode,
    setSeedMode,
    onToggleSeedItem,
    onEditSeedItem,
    onToggleAllSeedItems,
    onToggleSeedAssistant,
  } = useRaceSeedController({
    open,
    sourceMessages: parentMessages ?? EMPTY_SEED_MESSAGES,
    lang,
    prompt,
  });
  const [preJudgeMode, setPreJudgeMode] = useState<RacePreJudgeMode>('off');
  const [designateStrategy, setDesignateStrategy] = useState<RaceAdoptStrategy | undefined>(undefined);
  const [designateComment, setDesignateComment] = useState('');
  const [maxRepairRounds, setMaxRepairRounds] = useState<RaceMaxRepairRounds>(DEFAULT_MAX_REPAIR_ROUNDS);
  const [starting, setStarting] = useState(false);
  // 任务附件（图片缩略图 + 文件胶囊）：粘贴/拖放/系统选文件三条链路，
  // 与 Composer 同款；发令时随双选手规划回合发给引擎。
  const {
    attachments,
    addFiles,
    onDrop,
    onPaste,
    removeAttachment,
    clear: clearAttachments,
  } = useAttachmentDraftPipeline({
    revokeOnUnmount: true,
    pastedImageLabel: t('pastedImage'),
  });
  const [lightbox, setLightbox] = useState<number | null>(null);
  // 图片附件（画廊顺序与缩略图一致）。
  const imageAtts = attachments.filter((a) => a.isImage);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // AI 初审滑动胶囊：测量选中按钮位置，用 transform/宽度过渡实现平移而非瞬移（同新会话页引擎切换）。
  const preJudgeTabRefs = useRef<Partial<Record<RacePreJudgeMode, HTMLButtonElement | null>>>({});
  const [preJudgePill, setPreJudgePill] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  useLayoutEffect(() => {
    const el = preJudgeTabRefs.current[preJudgeMode];
    if (!el) return;
    setPreJudgePill({ left: el.offsetLeft, top: el.offsetTop, width: el.offsetWidth, height: el.offsetHeight });
  }, [preJudgeMode]);

  // 打开时从「设置 → 赛马」预填各角色默认（空模型/空档位由下方
  // 补默认 effect 接管 → 引擎默认模型 + 最大思考档），C 开关也跟设置。
  useEffect(() => {
    if (!open) return;
    const nextIncludeC = cloneSource ? cloneSource.includeC : (raceDefaults?.enableRacerC ?? false);
    const nextPreJudgeMode = cloneSource ? cloneSource.preJudgeMode : (raceDefaults?.defaultPreJudgeMode ?? 'off');
    const rawStrategy = cloneSource ? cloneSource.designateStrategy : raceDefaults?.defaultDesignateStrategy;
    const validStrategies = availableDesignateStrategies(nextIncludeC);
    const nextStrategy =
      rawStrategy && validStrategies.includes(rawStrategy)
        ? rawStrategy
        : rawStrategy || nextPreJudgeMode === 'designate'
          ? normalizeDesignateStrategy(rawStrategy, { hasRacerC: nextIncludeC })
          : undefined;
    setIncludeC(nextIncludeC);
    setPreJudgeMode(nextPreJudgeMode);
    setDesignateStrategy(nextStrategy);
    setDesignateComment(cloneSource?.designateComment ?? '');
    setMaxRepairRounds(
      cloneSource
        ? sanitizeRaceMaxRepairRounds(cloneSource.maxRepairRounds)
        : sanitizeRaceMaxRepairRounds(raceDefaults?.defaultMaxRepairRounds),
    );
    if (cloneSource) setPrompt('');
    // 每场赛马任务不同 —— 重开面板时清空上一场的附件草稿。
    clearAttachments();
    const rs = cloneSource ? cloneSource.roles : (raceDefaults?.roles ?? {});
    setRoles(() => {
      const next = { ...DEFAULT_ROLES };
      for (const r of [...RACE_ROLES, 'preJudge'] as RaceRole[]) {
        const d = rs[r];
        if (d) {
          const preset = sanitizeRaceRoleAgentPreset(r, d.engine, d.agentPreset);
          next[r] = {
            engine: d.engine,
            modelId: d.modelId ?? '',
            effort: d.effort ?? '',
            ...(r === 'builder' && engineSupportsAgentPreset(d.engine) ? { agentPreset: preset ?? 'standard' } : {}),
          };
        }
      }
      return next;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, cloneSource]);

  // 目录到达后补默认：只填「尚未选择」的模型；思考档无效/为空时取最大档。
  useEffect(() => {
    if (!open) return;
    setRoles((prev) => reconcileConcreteDrafts(prev, [...RACE_ROLES, 'preJudge'] as RaceRole[]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, snap, ocCatalog, dshCatalog, piModels]);

  useEscClose(open, closeSetup);
  const { mounted, stage } = useOverlayTransition(open, MODAL_DURATION);

  if (!mounted) return null;
  const cwd = activeMeta?.chatMode === 'work' ? activeMeta.cwd : (cloneSource?.cwd ?? '');
  const sameCwdRaces = sameCwdActiveRaces(Object.values(races), cwd);
  // 用户此前没有提问 → 不展示摘录选项（没有可带的东西）。
  const hasUserMessages = !!parentMessages?.some((m) => m.kind === 'user');
  // A/B 必选；C 可选（行内开关控制是否参赛）。
  const visibleRoles = RACE_ROLES.filter((r) => r !== 'racerC' || includeC);
  const validDesignateStrategies = availableDesignateStrategies(includeC);
  const convergedDesignateStrategy =
    designateStrategy && validDesignateStrategies.includes(designateStrategy) ? designateStrategy : undefined;

  /** 共用行组件的字段变更入口：引擎/模型要连带重算默认模型与思考档。 */
  const onRowChange = (role: RaceRole, p: Partial<RaceRoleRowValue>): void =>
    setRoles((prev) => ({
      ...prev,
      [role]: applyConcreteRoleChange(role, prev[role], p, {
        editablePreset: true,
        preserveLockedPreset: false,
      }),
    }));

  const fire = async (): Promise<void> => {
    const text = prompt.trim();
    if (!text || starting) return;
    setStarting(true);
    try {
      const cfg = Object.fromEntries(
        visibleRoles.map((r) => [
          r,
          {
            engine: roles[r].engine,
            modelId: roles[r].modelId.trim(),
            effort: roles[r].effort || undefined,
            // dsh agent preset（仅 builder 有 UI 可选；选手/裁判/审计留空，
            // 由主进程 resolveRoleMode 硬编码 standard）。逐字段重建 —— 漏了
            // 则桌面发令时 builder 的模式静默丢失。
            ...(roles[r].agentPreset ? { agentPreset: roles[r].agentPreset } : {}),
          },
        ]),
      ) as unknown as RaceRoleConfigs;
      // AI 初审开启时携带 preJudge 角色配置（独立于 judge，避免上下文污染）
      if (preJudgeMode === 'suggest' || preJudgeMode === 'auto') {
        cfg.preJudge = { engine: roles.preJudge.engine, modelId: roles.preJudge.modelId.trim(), effort: roles.preJudge.effort || undefined };
      }
      // 摘录 = 用户勾选并编辑后的条目（空 → undefined，后端不会拼出空标题）。
      const seed = withContext ? serializeContextSeed(seedItems, lang, seedMode) : '';
      // 与手机同口径：user-only 空窗口省略配方，保留主进程旧兜底；其余选择权威。
      const contextRecipe = (parentMessages?.length ?? 0) > 0 || !withContext || seedMode === 'conversation'
        ? buildRaceContextRecipe(seedItems, withContext, seedMode)
        : undefined;
      const paths = attachments.map((a) => a.path);
      await startRace(text, cwd, cfg, activeMeta?.id, seed || undefined, preJudgeMode, preJudgeMode === 'designate' ? convergedDesignateStrategy : undefined, preJudgeMode === 'designate' ? designateComment.trim() || undefined : undefined, paths.length ? paths : undefined, contextRecipe, maxRepairRounds);
      setPrompt('');
      clearAttachments();
    } catch (err) {
      // 主进程拒绝（选择失效/快照不可用/单宿主并发冲突等）必须可见，不能只剩一次按钮闪烁。
      showToast(
        isRaceHostConflictError(err)
          ? t('raceHostActiveConflictToast')
          : err instanceof Error
            ? err.message
            : String(err),
      );
    } finally {
      setStarting(false);
    }
  };

  return (
    /* 编辑类弹窗：点击空白处不关闭（防误触丢失填了一半的发令配置） */
    <OverlaySurface
      mode="window"
      z="z-40"
      source="race.setup"
      className={`flex items-center justify-center modal-backdrop ${stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in'}`}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className={`flex max-h-[86vh] w-[720px] flex-col rounded-modal border border-line bg-bg p-5 shadow-2xl ${stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in'}`}
      >
        <div className="mb-3 flex shrink-0 items-center justify-between">
          <span className="flex items-center gap-2 text-sm font-semibold"><RaceHorse size={16} className="shrink-0" />{t('raceSetupTitle')}</span>
          <button onClick={closeSetup} className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink">
            <X size={16} />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto pr-1">
        <OnboardingTipBanner
          storageKey="cyberslots:race-tip-dismissed"
          text={t('onboardingTipRace')}
          className="mb-3"
          testId="race-setup-onboarding-tip"
        />

        <div
          onDrop={onDrop}
          onDragOver={(e) => {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
          }}
        >
          {/* 附件条：图片缩略图（点击放大，悬停 × 移除）+ 文件胶囊 */}
          {attachments.length > 0 && (
            <div className="mb-2 flex flex-wrap gap-2">
              {attachments.map((a) =>
                a.isImage ? (
                  <ImageThumb key={a.path} att={a} onOpen={() => setLightbox(imageAtts.indexOf(a))} onRemove={() => removeAttachment(a.path)} />
                ) : (
                  <span
                    key={a.path}
                    className="inline-flex max-w-52 items-center gap-1.5 rounded-lg border border-line bg-bg-panel px-2 py-1 text-[11.5px] text-ink-soft"
                  >
                    <FileTypeIcon name={a.name} size={12} />
                    <span className="truncate" title={a.path}>{a.name}</span>
                    <IconButton
                      bare
                      label={t('removeAttachment')}
                      onClick={() => removeAttachment(a.path)}
                      className="flex shrink-0 items-center justify-center rounded-full p-0.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                    >
                      <X size={10} />
                    </IconButton>
                  </span>
                ),
              )}
            </div>
          )}
          <textarea
            autoFocus
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onPaste={onPaste}
            placeholder={t('raceSetupPromptPlaceholder')}
            className="no-scrollbar mb-2 min-h-24 w-full resize-y rounded-xl border border-line bg-bg-input px-3 py-2.5 text-[13px] text-ink outline-none transition placeholder:text-ink-faint focus:border-accent"
          />
          {cloneSource && (
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2 px-0.5 text-[11px] text-ink-faint">
              <span>{t('raceClonePrefillHint')}</span>
              {cloneSource.prompt.trim() && prompt !== cloneSource.prompt && (
                <button
                  type="button"
                  onClick={() => setPrompt(cloneSource.prompt)}
                  className="inline-flex items-center gap-1 rounded-full border border-line bg-bg-panel px-2.5 py-0.5 text-[11px] font-medium text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                >
                  <CopyPlus size={11} />
                  <span>{t('raceCloneFillLastPrompt')}</span>
                </button>
              )}
            </div>
          )}
        </div>

        <div>
          <RaceRoleColumns />
          <RaceRoleRows
            roles={visibleRoles}
            values={roles}
            modelOptions={modelOptions}
            effortOptions={effortOptions}
            engineOrder={engineOrder}
            availability={availability}
            mode="concrete"
            onChange={onRowChange}
          />
        </div>

        <label className="mt-2 flex cursor-pointer select-none items-center gap-2 text-[12px] text-ink-soft">
          <input
            type="checkbox"
            checked={includeC}
            onChange={(e) => {
              const checked = e.target.checked;
              setIncludeC(checked);
              if (!checked) {
                setDesignateStrategy((prev) =>
                  prev ? normalizeDesignateStrategy(prev, { hasRacerC: false }) : prev,
                );
              }
            }}
          />
          {t('raceEnableRacerC')}
        </label>

        {hasUserMessages && seedItems.length > 0 && (
          <ContextSeedEditor
            items={seedItems}
            enabled={withContext}
            recipients={seedReceiverRoles({
              racerC: includeC,
              preJudge: preJudgeMode === 'suggest' || preJudgeMode === 'auto',
            })}
            lang={lang}
            mode={seedMode}
            onToggleEnabled={setWithContext}
            onModeChange={setSeedMode}
            onToggle={onToggleSeedItem}
            onEdit={onEditSeedItem}
            onToggleAll={onToggleAllSeedItems}
            onToggleAssistant={onToggleSeedAssistant}
          />
        )}

        {/* 工作目录 + 最大修复轮次 */}
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-ink-faint" title={cwd || t('raceDraftDir')}>
            {t('raceCwdLabel')}{cwd || t('raceCwdNone')}
          </span>
          <div className="flex shrink-0 items-center gap-2">
            <span className="text-[11.5px] font-medium text-ink-soft">{t('raceRepairBudgetLabel')}</span>
            <div
              role="radiogroup"
              aria-label={t('raceRepairBudgetLabel')}
              className="inline-flex items-center gap-0.5 rounded-lg border border-line bg-bg-panel p-0.5"
            >
              {RACE_MAX_REPAIR_OPTIONS.map((rounds) => {
                const active = maxRepairRounds === rounds;
                return (
                  <button
                    key={rounds}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    data-race-repair-option={rounds}
                    onClick={() => setMaxRepairRounds(rounds)}
                    className={`rounded-md px-2 py-0.5 text-[11px] transition ${
                      active ? 'bg-bg font-semibold text-ink shadow-sm' : 'text-ink-soft hover:text-ink'
                    }`}
                  >
                    {t('raceRepairRoundOption', { n: rounds })}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {sameCwdRaces.length > 0 && (
          <div
            data-testid="race-setup-cwd-notice"
            className="mt-2 flex items-start gap-2 rounded-xl border border-warn/35 bg-warn/10 px-3 py-1.5 text-[11.5px] text-ink-soft"
          >
            <AlertTriangle size={13} className="mt-0.5 shrink-0 text-warn" />
            <span>{t('raceCwdActiveNotice', { n: sameCwdRaces.length })}</span>
          </div>
        )}

        {/* AI 初审 —— 引擎选项卡风格（同新会话页引擎切换动效）+ preJudge 配置行（开启时显示）。
            放最底部紧贴发令按钮，主从关系由分段自然表达。 */}
        <div className="mt-3">
          <div className="mb-2 text-[12px] font-medium text-ink-soft">{t('racePreJudgeLabel')}</div>
          <div className="seg-track relative flex items-center gap-1 rounded-xl border border-line bg-bg-panel p-1">
            {preJudgePill && (
              <div
                className="seg-pill pointer-events-none absolute rounded-lg bg-bg shadow-sm transition-all duration-200 ease-spring"
                style={{ left: preJudgePill.left, top: preJudgePill.top, width: preJudgePill.width, height: preJudgePill.height }}
              />
            )}
            {(['off', 'suggest', 'designate', 'auto'] as const).map((mode) => (
              <button
                key={mode}
                ref={(el) => { preJudgeTabRefs.current[mode] = el; }}
                data-active={preJudgeMode === mode}
                title={t(`racePreJudgeTooltip_${mode}`)}
                onClick={() => {
                  setPreJudgeMode(mode);
                  if (mode === 'designate') {
                    setDesignateStrategy((prev) =>
                      prev && !availableDesignateStrategies(includeC).includes(prev)
                        ? normalizeDesignateStrategy(prev, { hasRacerC: includeC })
                        : prev,
                    );
                  }
                }}
                className={`relative flex-1 rounded-lg px-4 py-1.5 text-[12px] transition ${preJudgeMode === mode
                  ? 'font-semibold text-ink'
                  : 'text-ink-soft hover:text-ink'
                  }`}
              >
                <span className="grid">
                  <span aria-hidden className="invisible whitespace-nowrap font-semibold [grid-area:1/1]">{t(`racePreJudgeMode_${mode}`)}</span>
                  <span className="whitespace-nowrap [grid-area:1/1]">{t(`racePreJudgeMode_${mode}`)}</span>
                </span>
              </button>
            ))}
          </div>
          {/* preJudge 角色配置行（仅 suggest/auto 显示）—— 与主角色表同一行组件，
              dsh 引擎下自动带只读「标准模式」附翼（契约 261 含初审）。 */}
          {(preJudgeMode === 'suggest' || preJudgeMode === 'auto') && (
            <div className="mt-2">
              <RaceRoleRows
                roles={['preJudge']}
                values={roles}
                modelOptions={modelOptions}
                effortOptions={effortOptions}
                engineOrder={engineOrder}
                availability={availability}
                mode="concrete"
                onChange={onRowChange}
              />
            </div>
          )}
          {preJudgeMode === 'designate' && (
            <div className="mt-2">
              <div className="mb-1.5 text-[12px] font-medium text-ink-soft">{t('raceDesignateStrategyLabel')}</div>
              <div className={`mb-2 grid gap-2 ${includeC ? 'grid-cols-3' : 'grid-cols-2'}`}>
                {validDesignateStrategies.map((st) => (
                  <button
                    key={st}
                    onClick={() => setDesignateStrategy(st)}
                    className={`rounded-xl border px-3 py-2 text-[12px] transition ${
                      convergedDesignateStrategy === st
                        ? 'border-accent bg-accent-soft font-semibold text-accent'
                        : 'border-line bg-bg-input text-ink-soft hover:bg-bg-hover hover:text-ink'
                    }`}
                  >
                    {adoptStrategyLabel(t, st)}
                  </button>
                ))}
              </div>
              <textarea
                value={designateComment}
                onChange={e => setDesignateComment(e.target.value)}
                placeholder={t('raceDesignateCommentPlaceholder')}
                className="min-h-12 w-full resize-y rounded-xl border border-line bg-bg-input px-3 py-2 text-[12px] text-ink outline-none transition placeholder:text-ink-faint focus:border-accent"
              />
            </div>
          )}
        </div>
        </div>

        <div className="mt-3 flex shrink-0 items-center justify-between">
          {/* 附件入口：系统选文件（粘贴/拖放进输入区同链路） */}
          <div className="flex items-center gap-1.5">
            <IconButton
              bare
              label={t('addFiles')}
              onClick={() => fileInputRef.current?.click()}
              className="flex items-center justify-center rounded-lg p-1.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
            >
              <Paperclip size={14} />
            </IconButton>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={(e) => {
                const list = Array.from(e.target.files ?? []);
                if (list.length) addFiles(list);
                e.target.value = '';
              }}
            />
          </div>
          <button
            disabled={!prompt.trim() || starting || (preJudgeMode === 'designate' && !convergedDesignateStrategy)}
            onClick={() => void fire()}
            className="flex items-center gap-1.5 rounded-xl bg-accent px-5 py-2 text-[12.5px] font-semibold text-white transition hover:opacity-90 disabled:opacity-30"
          >
            {starting ? <BrandSpinner size={13} color="#fff" /> : <Flag size={13} />} {starting ? t('raceFiring') : t('raceFire')}
          </button>
        </div>
        <Lightbox
          srcs={draftLightboxSlots(imageAtts)}
          index={lightbox}
          onIndexChange={setLightbox}
          onClose={() => setLightbox(null)}
        />
      </div>
    </OverlaySurface>
  );
}
