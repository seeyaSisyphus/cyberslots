/**
 * RaceSetup — 发起赛马的配置对话框：任务描述 + 5 个角色（选手A/B、裁判、
 * Builder、审计）各自独立配置引擎/模型/思考档。发令后立即创建并开跑。
 *
 * 模型与思考深度优先加载 `settings.engineDefaults`，缺失时回退目录默认 —— 目录数据源
 * 见共用 hook `useEngineCatalogs`（与重试调参弹窗 RoleTuneDialog 共用）。
 * 工作目录取当前激活会话的 cwd（work 模式）；纯聊天会话则各角色走草稿目录。
 */

import { ChevronRight, CopyPlus, FileText, Flag, Folder, Paperclip, X } from 'lucide-react';

import { BrandSpinner } from '../brand';
import { ImageThumb, Lightbox, draftLightboxSlots } from '../attachments';
import { FileTypeIcon } from '../MessageItem';
import { RaceHorse } from '../RaceHorse';
import { RaceRepairRoundStepper } from './RaceRepairRoundStepper';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import type { EngineId } from '@shared/types';
import type { RaceAdoptStrategy, RaceMaxRepairRounds, RacePreJudgeMode, RaceRole, RaceRoleConfigs } from '@shared/race';
import {
  DEFAULT_MAX_REPAIR_ROUNDS,
  RACE_MAX_REPAIR_OPTIONS,
  RACE_ROLES,
  participatingRoles,
  sanitizeRaceMaxRepairRounds,
} from '@shared/race';
import {
  AUDITOR_ROLES,
  DEFAULT_BUILTIN_AUDIT_PRESET_ID,
  assignAuditPresetOrdinals,
  isAuditRolePresetComplete,
  resolveEffectiveAuditRolePresets,
  sanitizeAuditorPresetIds,
  type AuditorRole,
} from '@shared/raceAuditRoles';
import {
  buildAuditRoleBindingsMap,
  useRaceAuditorSelectionController,
} from '@shared-ui/hooks/useRaceAuditorSelectionController';
import { useRaceLaunchController } from '@shared-ui/hooks/useRaceLaunchController';
import { isRaceHostConflictError } from '@shared/raceM3Ui';
import { engineSupportsAgentPreset } from '@shared/engineCapabilities';
import { effortLabel } from '@shared/format';
import { raceImageLimitForEngines } from '@shared/mobileImagePolicy';
import { stepDownEffort } from '@shared/raceRequirementContext';
import { sanitizeRaceRoleAgentPreset } from '@shared/raceSettings';
import {
  seedReceiverRoles,
  serializeContextSeed,
  type SeedSourceMessage,
} from '@shared/raceSeed';
import { useRaceSeedController } from '@shared-ui/hooks/useRaceSeedController';
import { useRaceDistillController, type RaceDistillTransport } from '@shared-ui/hooks/useRaceDistillController';
import { buildRaceContextRecipe } from '@shared/raceContext';
import { useT } from '../../i18n';
import { useChangedFiles } from '../workspace/useChangedFiles';
import { RaceSourcePlanBar } from './RaceSourcePlanBar';
import { RaceDistillReceipt } from './RaceDistillReceipt';
import { RaceAdoptStrategySelect } from './RaceAdoptStrategySelect';
import { useChatStore } from '../../store/chatStore';
import { showToast } from '../../store/toastStore';
import { useRaceStore } from '../../store/raceStore';
import { EngineIcon, useEngineOrder } from '../EngineIcon';
import ContextSeedEditor from './ContextSeedEditor';
import AuditRoleManagerDialog from './AuditRoleManagerDialog';
import AuditRolePicker from './AuditRolePicker';
import { RaceRoleRows, type RaceRoleRowValue } from './RaceRoleRows';
import { useAttachmentDraftPipeline } from '../../hooks/useAttachmentDraftPipeline';
import { useEngineRoleSelection } from '../../hooks/useEngineRoleSelection';
import { useEngineModelLabel } from '../../hooks/useEngineCatalogs';
import { MODAL_DURATION } from '../../hooks/useOverlayTransition';
import { useLayerTransition } from '../../layers/useLayerTransition';
import { IconButton } from '../IconButton';
import { Toggle } from '../SettingRow';
import { Tip } from '../Tip';
import OverlaySurface from '../OverlaySurface';
import OnboardingTipBanner from '../onboarding/OnboardingTipBanner';
import { ComposerCornerExpandButton } from '../ComposerExpandShell';
import { PromptTextInsertButton } from '../composer/PromptTextInsertButton';

interface RoleDraft {
  engine: EngineId;
  modelId: string;
  effort: string;
  /** dsh agent preset（仅 builder 行可选；选手/裁判/审计由主进程硬编码 standard）。 */
  agentPreset?: string;
}

/** modelId/effort 先留空，目录或引擎设置到达后由 reconcileConcreteDrafts 补齐。 */
const DEFAULT_ROLES: Record<RaceRole, RoleDraft> = {
  racerA: { engine: 'codex', modelId: '', effort: '' },
  racerB: { engine: 'kimi', modelId: '', effort: '' },
  racerC: { engine: 'opencode', modelId: '', effort: '' },
  judge: { engine: 'codex', modelId: '', effort: '' },
  builder: { engine: 'codex', modelId: '', effort: '' },
  auditor: { engine: 'codex', modelId: '', effort: '' },
  auditor2: { engine: 'kimi', modelId: '', effort: '' },
  auditor3: { engine: 'dsh', modelId: '', effort: '' },
  // 编排器内部临时角色（AI 初审），复用 judge 配置；不在配置 UI 展示。
  preJudge: { engine: 'codex', modelId: '', effort: '' },
};

/** running 行引擎图标插槽（模块级稳定引用：不随渲染换身份，避免击穿回执条 memo）。 */
const renderDistillEngineIcon = (engine: EngineId): JSX.Element => <EngineIcon engine={engine} size={13} />;

/** 摘录（contextSeed）状态机与增删改收归 `@shared-ui/hooks/useRaceSeedController`。 */
const EMPTY_SEED_MESSAGES: readonly SeedSourceMessage[] = [];
const IDLE_HOST_CHANGES = { ready: false, hasChanges: false } as const;

/** 条件挂载的只读变更探针：仅在弹窗打开且存在真实会话 id 时调用 `useChangedFiles`，避免关闭期发空 IPC。 */
function RaceHostChangesProbe({
  sessionId,
  onChange,
}: {
  sessionId: string;
  onChange: (next: { ready: boolean; hasChanges: boolean }) => void;
}): null {
  const result = useChangedFiles(sessionId);
  useEffect(() => {
    onChange({
      ready: !result.loading,
      hasChanges: result.entries.some((e) => e.gitState !== 'committed' && e.gitState !== 'ignored' && e.confidence !== 'suspected'),
    });
  }, [onChange, result.entries, result.loading]);
  return null;
}

export default function RaceSetup(): JSX.Element | null {
  const t = useT();
  const open = useRaceStore((s) => s.setupOpen);
  const cloneSource = useRaceStore((s) => s.setupCloneSource);
  const setupPrefill = useRaceStore((s) => s.setupPrefill);
  const setupHostSessionId = useRaceStore((s) => s.setupHostSessionId);
  const closeSetup = useRaceStore((s) => s.closeSetup);
  const startRace = useRaceStore((s) => s.startRace);
  const activeMeta = useChatStore((s) => {
    const hostId = setupHostSessionId ?? s.activeSessionId;
    return hostId ? s.sessions.find((m) => m.id === hostId) : undefined;
  });
  const parentMessages = useChatStore((s) => {
    const hostId = setupHostSessionId ?? s.activeSessionId;
    return hostId ? s.ui[hostId]?.messages : undefined;
  });
  const raceDefaults = useChatStore((s) => s.settings?.race);
  const availability = useChatStore((s) => s.engineAvailability);
  const engineOrder = useEngineOrder();
  const [prompt, setPrompt] = useState('');
  const [userPromptForSeed, setUserPromptForSeed] = useState('');
  const [distillProbeReady, setDistillProbeReady] = useState(false);
  const [roles, setRoles] = useState<Record<RaceRole, RoleDraft>>(DEFAULT_ROLES);
  const [includeC, setIncludeC] = useState(false);
  const launch = useRaceLaunchController({ includeC });
  const watchedEngines = useMemo(
    () => [...Object.values(roles).map((r) => r.engine), activeMeta?.engine],
    [roles, activeMeta?.engine],
  );
  const {
    modelOptions,
    effectiveModelOptions,
    effortOptions,
    resolveTarget,
    applyConcreteRoleChange,
    reconcileConcreteDrafts,
  } = useEngineRoleSelection({ enabled: open, engines: watchedEngines });
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
  const [sourcePlanExpanded, setSourcePlanExpanded] = useState(false);
  const [promptExpanded, setPromptExpanded] = useState(false);
  const [hostChanges, setHostChanges] = useState<{ ready: boolean; hasChanges: boolean }>(IDLE_HOST_CHANGES);
  const [auditGenericDefectOnly, setAuditGenericDefectOnly] = useState(false);
  const probeSessionId = open && activeMeta?.id ? activeMeta.id : undefined;
  useEffect(() => {
    if (!probeSessionId) setHostChanges(IDLE_HOST_CHANGES);
  }, [probeSessionId]);
  useEffect(() => {
    setAuditGenericDefectOnly(false);
  }, [open, activeMeta?.id]);
  const {
    withContext,
    setWithContext,
    seedItems,
    seedMode,
    setSeedMode,
    assistantPolicy,
    defaultIsolatedCount,
    checkedTurnIds,
    onToggleSeedItem,
    onEditSeedItem,
    onToggleAllSeedItems,
    onToggleSeedAssistant,
    onIncludeAllAssistant,
  } = useRaceSeedController({
    open,
    hostSessionId: activeMeta?.id,
    sourceMessages: parentMessages ?? EMPTY_SEED_MESSAGES,
    lang,
    prompt,
    userAuthoredPrompt: userPromptForSeed,
    workflowMode: launch.mode,
    hasSourcePlan: launch.hasSourcePlan,
  });
  const distillTransport = useMemo<RaceDistillTransport>(
    () => ({
      start: (req) =>
        typeof window.cyberslots?.raceDistillStart === 'function'
          ? window.cyberslots.raceDistillStart(req)
          : Promise.reject(new Error('race_distill_unavailable')),
      cancel: (hostSessionId, taskId) =>
        typeof window.cyberslots?.raceDistillCancel === 'function'
          ? window.cyberslots.raceDistillCancel(hostSessionId, taskId)
          : Promise.resolve({ cancelled: false }),
      get: (hostSessionId, taskId) =>
        typeof window.cyberslots?.raceDistillGet === 'function'
          ? window.cyberslots.raceDistillGet(hostSessionId, taskId)
          : Promise.resolve(null),
      subscribe: (listener) =>
        typeof window.cyberslots?.onRaceDistillEvent === 'function'
          ? window.cyberslots.onRaceDistillEvent(listener)
          : () => {},
    }),
    [],
  );
  const distill = useRaceDistillController({
    open,
    probeReady: distillProbeReady,
    hostSessionId: activeMeta?.id,
    mode: launch.mode,
    launchRunId: launch.launchRunId,
    hasSourcePlan: launch.hasSourcePlan,
    hasCloneSource: Boolean(cloneSource),
    prompt,
    onPromptChange: setPrompt,
    onProgrammaticPromptWrite: setPrompt,
    getContextRecipe: () => {
      const recipe = buildRaceContextRecipe(seedItems, withContext, seedMode, { assistantPolicy });
      return recipe ? JSON.stringify(recipe) : undefined;
    },
    getWithContext: () => withContext,
    getSeedMode: () => seedMode,
    getCheckedTurnIds: () => checkedTurnIds,
    getInheritedImageLimit: () => remainingImageLimit,
    setContextState: ({ withContext: wc, seedMode: sm }) => {
      setWithContext(wc);
      setSeedMode(sm);
    },
    transport: distillTransport,
  });
  useEffect(() => {
    setUserPromptForSeed(distill.userAuthoredPrefix);
  }, [distill.userAuthoredPrefix]);
  // 提炼器身份锚点：优先使用服务端快照（running/done 真值），idle 预展宿主引擎/模型 + 同口径降档思考档
  const engineModelLabel = useEngineModelLabel();
  const distillSnapshot = distill.snapshot;
  const distillTargetEngine = distillSnapshot?.engine ?? activeMeta?.engine;
  const distillTargetModelId = distillSnapshot?.engine ? distillSnapshot.modelId : activeMeta?.modelId;
  const distillRunningMeta = useMemo(() => {
    if (!distillTargetEngine) return undefined;
    const label = distillTargetModelId
      ? engineModelLabel(distillTargetEngine, distillTargetModelId) || distillTargetModelId
      : undefined;
    let effort: string | undefined;
    if (distillSnapshot?.engine) {
      effort = distillSnapshot.effort?.trim() || undefined;
    } else {
      const supported = effortOptions(distillTargetEngine, distillTargetModelId ?? '');
      effort = supported.length > 0 ? stepDownEffort(supported, activeMeta?.effort) : undefined;
    }
    return {
      engine: distillTargetEngine,
      ...(label ? { modelLabel: label } : {}),
      ...(effort ? { effortLabel: effortLabel(effort) } : {}),
    };
  }, [
    distillTargetEngine,
    distillTargetModelId,
    distillSnapshot?.engine,
    distillSnapshot?.effort,
    activeMeta?.effort,
    engineModelLabel,
    effortOptions,
  ]);
  const distillShowTrigger = !launch.hasSourcePlan && checkedTurnIds.length > 0;
  const distillSlotVisible =
    Boolean(activeMeta?.id) &&
    (Boolean(distill.pendingOffer) ||
      distill.status === 'running' ||
      distill.status === 'done' ||
      distill.status === 'error' ||
      distill.status === 'contaminated' ||
      distillShowTrigger);
  const [preJudgeMode, setPreJudgeMode] = useState<RacePreJudgeMode>('off');
  const [designateStrategy, setDesignateStrategy] = useState<RaceAdoptStrategy | undefined>(undefined);
  const [designateComment, setDesignateComment] = useState('');
  const [maxRepairRounds, setMaxRepairRounds] = useState<RaceMaxRepairRounds>(DEFAULT_MAX_REPAIR_ROUNDS);
  const [starting, setStarting] = useState(false);
  const [presetManagerOpen, setPresetManagerOpen] = useState(false);
  const [presetManagerTargetId, setPresetManagerTargetId] = useState<string | null>(null);
  const rawAuditPresets = raceDefaults?.auditRolePresets;
  const effectiveAuditPresets = useMemo(
    () => resolveEffectiveAuditRolePresets(rawAuditPresets, lang),
    [rawAuditPresets, lang],
  );
  const auditorFallback = useMemo(() => {
    const base = raceDefaults?.roles?.auditor;
    return {
      engine: base?.engine ?? engineOrder[0] ?? 'codex',
      modelId: base?.modelId ?? '',
      effort: base?.effort,
    };
  }, [raceDefaults?.roles?.auditor, engineOrder]);
  const auditorCtrl = useRaceAuditorSelectionController({
    presets: effectiveAuditPresets,
    fallback: auditorFallback,
    engineOrder,
    availability,
    allowDuplicates: true,
    initialPresetIds: raceDefaults?.rememberedAuditorPresetIds ?? raceDefaults?.defaultAuditorPresetIds ?? [DEFAULT_BUILTIN_AUDIT_PRESET_ID],
  });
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
  // useLayerTransition 离场期间不卸载子树：每次重新打开递增 key 重置 ContextSeedEditor 局部展开/编辑态。
  const [seedEditorKey, setSeedEditorKey] = useState(0);
  // 图片附件（画廊顺序与缩略图一致）。
  const imageAtts = attachments.filter((a) => a.isImage);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const promptInputRef = useRef<HTMLTextAreaElement>(null);
  // AI 初审滑动胶囊：测量选中按钮位置，用 transform/宽度过渡实现平移而非瞬移（同新会话页引擎切换）。
  const preJudgeTabRefs = useRef<Partial<Record<RacePreJudgeMode, HTMLButtonElement | null>>>({});
  const [preJudgePill, setPreJudgePill] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  useLayoutEffect(() => {
    const el = preJudgeTabRefs.current[preJudgeMode];
    if (!el) return;
    setPreJudgePill({ left: el.offsetLeft, top: el.offsetTop, width: el.offsetWidth, height: el.offsetHeight });
  }, [preJudgeMode]);

  // 打开时从「设置 → 赛马」预填各角色默认（空模型/空档位由下方
  // 补默认 effect 接管 → 引擎设置默认 → 目录默认 → 可选最高档），C 开关也跟设置。
  useEffect(() => {
    if (!open) {
      setDistillProbeReady(false);
      setPromptExpanded(false);
      return;
    }
    setSeedEditorKey((k) => k + 1);
    const mergedPrefill = setupPrefill
      ? setupPrefill
      : cloneSource
        ? {
            mode: cloneSource.mode,
            sourcePlan: cloneSource.sourcePlan,
            cloneFromBundleRef: cloneSource.cloneFromBundleRef,
            cloneHasTextBasis: cloneSource.cloneHasTextBasis,
            promptDerived: cloneSource.promptDerived,
          }
        : null;
    launch.resetFromPrefill(mergedPrefill);
    setDistillProbeReady(true);
    setSourcePlanExpanded(false);
    const nextIncludeC = cloneSource ? cloneSource.includeC : (raceDefaults?.enableRacerC ?? false);
    const nextPreJudgeMode = cloneSource ? cloneSource.preJudgeMode : (raceDefaults?.defaultPreJudgeMode ?? 'off');
    const rawStrategy = cloneSource ? cloneSource.designateStrategy : raceDefaults?.defaultDesignateStrategy;
    setIncludeC(nextIncludeC);
    setPreJudgeMode(nextPreJudgeMode);
    setDesignateStrategy(rawStrategy);
    setDesignateComment(cloneSource?.designateComment ?? '');
    setMaxRepairRounds(
      cloneSource
        ? sanitizeRaceMaxRepairRounds(cloneSource.maxRepairRounds)
        : sanitizeRaceMaxRepairRounds(raceDefaults?.defaultMaxRepairRounds),
    );
    setPrompt('');
    setUserPromptForSeed('');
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
    const cloneAuditorRoles = cloneSource
      ? AUDITOR_ROLES.filter((r) => Boolean(cloneSource.roles[r]))
      : [];
    if (cloneSource && cloneAuditorRoles.length > 0) {
      const overrides: Partial<Record<AuditorRole, { engine: EngineId; modelId?: string; effort?: string; presetId?: string }>> = {};
      const ids: string[] = [];
      for (const ar of cloneAuditorRoles) {
        const cfg = cloneSource.roles[ar];
        const binding = cloneSource.auditRoleBindings?.[ar];
        const pid = binding?.presetId ?? DEFAULT_BUILTIN_AUDIT_PRESET_ID;
        ids.push(pid);
        if (cfg) {
          overrides[ar] = {
            engine: cfg.engine,
            modelId: cfg.modelId ?? '',
            effort: cfg.effort ?? '',
            presetId: pid,
          };
        }
      }
      auditorCtrl.reset(ids, overrides);
    } else {
      const preferredIds = sanitizeAuditorPresetIds(
        raceDefaults?.rememberedAuditorPresetIds ?? raceDefaults?.defaultAuditorPresetIds,
        rawAuditPresets,
        { allowDuplicates: true, minCount: 1, maxCount: 3, fallbackToGeneral: true },
      );
      auditorCtrl.reset(preferredIds);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, cloneSource, setupPrefill, setupHostSessionId]);

  // 同步审计槽位草稿到 roles（保持 modelId/effort 默认物化走同一套 reconcileConcreteDrafts）。
  useEffect(() => {
    if (!open) return;
    setRoles((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const slot of auditorCtrl.slots) {
        const cur = next[slot.role];
        if (cur.engine !== slot.engine || cur.modelId !== slot.modelId || cur.effort !== slot.effort) {
          next[slot.role] = { engine: slot.engine, modelId: slot.modelId, effort: slot.effort };
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [open, auditorCtrl.slots]);

  // 目录或引擎默认配置到达后补默认：按「引擎设置默认 → 目录默认」物化。
  useEffect(() => {
    if (!open) return;
    const activeRoles = [...RACE_ROLES, ...auditorCtrl.slots.map((s) => s.role), 'preJudge'] as RaceRole[];
    setRoles((prev) => reconcileConcreteDrafts(prev, [...new Set(activeRoles)]));
  }, [open, reconcileConcreteDrafts, auditorCtrl.slots]);

  const cwd = activeMeta?.chatMode === 'work' ? activeMeta.cwd : (cloneSource?.cwd ?? '');

  const { mounted, stage } = useLayerTransition(open, MODAL_DURATION);

  if (!mounted) return null;
  // 用户此前没有提问 → 不展示摘录选项（没有可带的东西）。
  const hasUserMessages = !!parentMessages?.some((m) => m.kind === 'user');
  // 仅展示当前工作流模式实际参与的角色（规划系在 build_audit/audit_repair 隐藏，执行/审计在 plan_only 隐藏）。
  const activeAuditorRolesList = launch.showAuditorSection ? auditorCtrl.slots.map((s) => s.role) : [];
  const plannerRoles = launch.visibleNonAuditorRoles.filter((r) => r === 'racerA' || r === 'racerB' || r === 'racerC');
  const hasJudgeRole = launch.visibleNonAuditorRoles.includes('judge');
  const hasBuilderRole = launch.visibleNonAuditorRoles.includes('builder');
  const visibleRoles = [...launch.visibleNonAuditorRoles, ...activeAuditorRolesList];
  const imageQuotaRoleConfigs = {
    ...roles,
    ...Object.fromEntries(auditorCtrl.slots.map((slot) => [slot.role, { engine: slot.engine }])),
  };
  const imageQuotaEngines = participatingRoles({
    mode: launch.mode,
    roles: {
      ...imageQuotaRoleConfigs,
      racerC: includeC ? imageQuotaRoleConfigs.racerC : undefined,
    },
    preJudgeMode: launch.showPreJudgeSection ? preJudgeMode : 'off',
  }).map((role) => imageQuotaRoleConfigs[role]?.engine);
  const stagedImageLimit = raceImageLimitForEngines(imageQuotaEngines);
  const remainingImageLimit = Math.max(0, stagedImageLimit - imageAtts.length);
  const auditorOrdinals = assignAuditPresetOrdinals(auditorCtrl.slots.map((s) => s.presetId));
  const auditorRoleInlines: Partial<Record<RaceRole, JSX.Element>> = {};
  auditorCtrl.slots.forEach((slot, idx) => {
    const label = activeAuditorRolesList.length === 1 ? t('raceRoleAuditor') : t('raceAuditorSlotTitle', { n: idx + 1 });
    auditorRoleInlines[slot.role] = (
      <AuditRolePicker
        inlineRole
        ordinal={auditorOrdinals[idx]}
        value={slot.presetId}
        presets={effectiveAuditPresets}
        ariaLabel={label}
        onChange={(nextPresetId) => {
          auditorCtrl.setPreset(slot.role, nextPresetId);
        }}
      />
    );
  });
  const showPlanSection = plannerRoles.length > 0 || launch.showRacerCToggle;
  const showReviewJudgeSection = launch.showPreJudgeSection || hasJudgeRole;
  const showBuildAuditSection = hasBuilderRole || launch.showAuditorSection || launch.showRepairBudgetSection;
  const validDesignateStrategies = launch.validDesignateStrategies;
  const convergedDesignateStrategy =
    designateStrategy && validDesignateStrategies.includes(designateStrategy) ? designateStrategy : undefined;
  const incompleteAuditorPreset = launch.showAuditorSection
    ? auditorCtrl.slots
        .map((slot) => effectiveAuditPresets.find((p) => p.id === slot.presetId))
        .find((preset) => preset && !isAuditRolePresetComplete(preset))
    : undefined;
  const checkedUserCount = seedItems.reduce(
    (acc, it) => (it.checked && (!it.isRaceResult || Boolean(it.hasRaceFinalPlan)) ? acc + 1 : acc),
    0,
  );
  const readiness = launch.evaluateReadiness({
    prompt,
    preJudgeMode,
    designateStrategy: convergedDesignateStrategy,
    checkedContextCount: checkedTurnIds.length,
    checkedUserCount,
    auditGenericDefectOnly,
    hostChanges,
    hasCwd: Boolean(cwd || activeMeta?.id),
  });
  const canSubmitFire =
    distill.status !== 'running' &&
    !incompleteAuditorPreset &&
    !starting &&
    readiness.canSubmit;
  const sourcePlanLabel =
    launch.mode === 'build_audit' ? t('raceSourcePlanBuildLabel') : t('raceSourcePlanCritiqueLabel');

  /** 共用行组件的字段变更入口：引擎/模型要连带重算默认模型与思考档。 */
  const onRowChange = (role: RaceRole, p: Partial<RaceRoleRowValue>): void => {
    const nextRoleDraft = applyConcreteRoleChange(role, roles[role], p, {
      editablePreset: true,
      preserveLockedPreset: false,
    });
    setRoles((prev) => ({
      ...prev,
      [role]: nextRoleDraft,
    }));
    if (AUDITOR_ROLES.includes(role as AuditorRole)) {
      auditorCtrl.patchConfig(role as AuditorRole, {
        engine: nextRoleDraft.engine,
        modelId: nextRoleDraft.modelId,
        effort: nextRoleDraft.effort,
      });
    }
  };

  const fire = async (): Promise<void> => {
    const text = prompt.trim();
    if (distill.status === 'running' || incompleteAuditorPreset) {
      return;
    }
    if (
      !launch.canSubmit({
        prompt: text,
        preJudgeMode,
        designateStrategy: convergedDesignateStrategy,
        checkedContextCount: checkedTurnIds.length,
        checkedUserCount,
        auditGenericDefectOnly,
        hostChanges,
        hasCwd: Boolean(cwd || activeMeta?.id),
        busy: starting,
      })
    ) {
      return;
    }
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
      if (launch.showPreJudgeSection && (preJudgeMode === 'suggest' || preJudgeMode === 'auto')) {
        cfg.preJudge = { engine: roles.preJudge.engine, modelId: roles.preJudge.modelId.trim(), effort: roles.preJudge.effort || undefined };
      }
      // 摘录 = 用户勾选并编辑后的条目（空 → undefined，后端不会拼出空标题）。
      const seed = withContext ? serializeContextSeed(seedItems, lang, seedMode) : '';
      // 与手机同口径：user-only 空窗口省略配方，保留主进程旧兜底；其余选择权威。
      const baseRecipe = (parentMessages?.length ?? 0) > 0 || !withContext || seedMode === 'conversation'
        ? buildRaceContextRecipe(seedItems, withContext, seedMode, { assistantPolicy })
        : undefined;
      // PlanDoc「多模型审辩」进入且保留 sourcePlan 时，从上下文配方剥离该原方案对应回合的助手文本防双注。
      let contextRecipe = baseRecipe;
      if (contextRecipe && launch.critiqueSourceMessageId && launch.hasSourcePlan && parentMessages?.length) {
        const msgIdx = parentMessages.findIndex((m) => m.id === launch.critiqueSourceMessageId);
        if (msgIdx > 0) {
          for (let j = msgIdx - 1; j >= 0; j--) {
            if (parentMessages[j]!.kind === 'user') {
              const turnUserId = parentMessages[j]!.id;
              const prevStrip = contextRecipe.stripAssistantIds ?? [];
              const nextInclude = contextRecipe.includeAssistantIds?.filter((id) => id !== turnUserId);
              const nextDefaultStrip = contextRecipe.defaultStrippedIds?.filter((id) => id !== turnUserId);
              contextRecipe = {
                ...contextRecipe,
                ...(prevStrip.includes(turnUserId) ? {} : { stripAssistantIds: [...prevStrip, turnUserId] }),
                ...(nextInclude && nextInclude.length ? { includeAssistantIds: nextInclude } : { includeAssistantIds: undefined }),
                ...(nextDefaultStrip && nextDefaultStrip.length ? { defaultStrippedIds: nextDefaultStrip } : { defaultStrippedIds: undefined }),
              };
              if (!contextRecipe.includeAssistantIds) delete contextRecipe.includeAssistantIds;
              if (!contextRecipe.defaultStrippedIds) delete contextRecipe.defaultStrippedIds;
              break;
            }
          }
        }
      }
      const paths = attachments.map((a) => a.path);
      const auditRoleBindings = launch.showAuditorSection
        ? buildAuditRoleBindingsMap(
            auditorCtrl.slots.map((slot) => ({
              ...slot,
              engine: roles[slot.role].engine,
              modelId: roles[slot.role].modelId,
              effort: roles[slot.role].effort,
            })),
            rawAuditPresets,
            lang,
          )
        : undefined;
      const baseExtras = launch.buildCreateExtras(
        auditGenericDefectOnly ? { auditGenericDefectOnly: true } : undefined,
      );
      const createExtras =
        distill.inheritedAttachmentTurnIds !== undefined
          ? {
              ...baseExtras,
              inheritedAttachmentTurnIds: [...distill.inheritedAttachmentTurnIds],
              ...(distill.inheritedAttachmentTurnIds.length > 0 && distill.inheritedImageMode === 'latest'
                ? { inheritedImageLimit: remainingImageLimit }
                : {}),
            }
          : baseExtras;
      await startRace(
        text,
        cwd,
        cfg,
        activeMeta?.id,
        seed || undefined,
        launch.showPreJudgeSection ? preJudgeMode : 'off',
        launch.showPreJudgeSection && preJudgeMode === 'designate' ? convergedDesignateStrategy : undefined,
        launch.showPreJudgeSection && preJudgeMode === 'designate' ? designateComment.trim() || undefined : undefined,
        paths.length ? paths : undefined,
        contextRecipe,
        launch.showRepairBudgetSection ? maxRepairRounds : 0,
        auditRoleBindings,
        createExtras,
      );
      setPrompt('');
      setUserPromptForSeed('');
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
      active={open}
      mounted={mounted}
      leaving={stage === 'leaving'}
      onEscape={promptExpanded ? () => setPromptExpanded(false) : closeSetup}
      source="race.setup"
      className={`flex items-center justify-center modal-backdrop ${stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in'}`}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && canSubmitFire) {
            e.preventDefault();
            void fire();
          }
        }}
        className={`flex ${promptExpanded ? 'h-[88vh]' : 'max-h-[88vh]'} w-[min(680px,94vw)] flex-col overflow-hidden rounded-[22px] border border-line bg-bg shadow-2xl ${stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in'}`}
      >
        {/* 对称三列顶栏（A6）：左跃马标题 + 居中 4 档模式切换 + 右正圆关闭钮 */}
        <div
          data-symmetric-header=""
          className="grid shrink-0 grid-cols-[minmax(0,1fr)_minmax(0,auto)_minmax(0,1fr)] items-center gap-3 border-b border-line/50 px-5 py-3"
        >
          <span className="flex min-w-0 items-center gap-2 text-[13.5px] font-semibold tracking-tight text-ink">
            <RaceHorse size={17} className="shrink-0" />
            <span className="truncate">{t(`raceMode_${launch.mode}`)}</span>
          </span>
          <div
            role="radiogroup"
            aria-label={t('raceModeLabel')}
            data-surface-role="segmented"
            className="seg-track inline-flex items-center gap-0.5 rounded-[10px] border border-line/60 p-0.5"
          >
            {launch.modes.map((m) => {
              const active = launch.mode === m;
              return (
                <Tip key={m} content={t(`raceModeHint_${m}`)} side="bottom" maxWidth={360}>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={active}
                    data-active={active}
                    data-race-mode-option={m}
                    onClick={() => launch.setMode(m)}
                    className={`whitespace-nowrap rounded-[7.5px] px-3 py-1 text-[12px] transition ${
                      active ? 'seg-pill font-semibold text-ink' : 'text-ink-soft hover:text-ink'
                    }`}
                  >
                    {t(`raceMode_${m}`)}
                  </button>
                </Tip>
              );
            })}
          </div>
          <div className="flex justify-end">
            <button
              type="button"
              onClick={closeSetup}
              aria-label={t('close')}
              className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink"
            >
              <X size={15} />
            </button>
          </div>
        </div>

        {/* 单列发令台：任务输入 → 上下文 → 角色配置自上而下统一滚动；放大态占满主体高且保留单 textarea 实例 */}
        <div className={promptExpanded ? 'flex min-h-0 flex-1 flex-col overflow-hidden bg-bg' : 'min-h-0 flex-1 overflow-y-auto bg-bg'}>
          {/* 任务输入区：有界输入框 + 可选源方案 + 状态提示 */}
          <div
            data-race-prompt-card
            onDrop={onDrop}
            onDragOver={(e) => {
              e.preventDefault();
              e.dataTransfer.dropEffect = 'copy';
            }}
            className={promptExpanded ? 'flex min-h-0 flex-1 flex-col bg-bg px-5 pb-4 pt-4' : 'bg-bg px-5 pb-4 pt-4'}
          >
            <div className={promptExpanded ? 'hidden' : undefined}>
              {launch.mode === 'full' && (
                <OnboardingTipBanner
                  storageKey="cyberslots:race-tip-dismissed"
                  text={t('onboardingTipRace')}
                  className="mb-3"
                  testId="race-setup-onboarding-tip"
                />
              )}
              <div className="mb-2.5 text-[11.5px] leading-relaxed text-ink-faint">
                {t(`raceModeHint_${launch.mode}`)}
              </div>
            </div>

            <div className={`${promptExpanded ? 'flex min-h-0 flex-1 flex-col ' : ''}rounded-xl border border-line bg-bg-input transition-colors focus-within:border-accent/80`}>
              {attachments.length > 0 && (
                <div className="flex flex-wrap gap-2 px-3.5 pt-3">
                  {attachments.map((a) =>
                    a.isImage ? (
                      <ImageThumb key={a.path} att={a} onOpen={() => setLightbox(imageAtts.indexOf(a))} onRemove={() => removeAttachment(a.path)} />
                    ) : (
                      <span
                        key={a.path}
                        className="inline-flex max-w-52 items-center gap-1.5 rounded-lg bg-bg-panel/85 px-2 py-1 text-[11.5px] text-ink-soft"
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
                ref={promptInputRef}
                autoFocus
                value={prompt}
                onChange={(e) => distill.handlePromptChange(e.target.value)}
                onCompositionStart={distill.onCompositionStart}
                onCompositionEnd={(e) => distill.onCompositionEnd(e.currentTarget.value)}
                onPaste={onPaste}
                placeholder={
                  launch.mode === 'full'
                    ? t('raceSetupPromptPlaceholder')
                    : t(`racePromptPlaceholder_${launch.mode}`)
                }
                className={`no-scrollbar w-full overflow-y-auto bg-transparent px-3.5 pb-1 pt-2.5 text-[13.5px] leading-[1.65] text-ink outline-none placeholder:text-ink-faint/80 ${
                  promptExpanded ? 'min-h-0 flex-1 resize-none' : 'min-h-[108px] max-h-[260px] resize-y'
                }`}
              />

              {/* 一体化写作底栏：附件 / 提示词 / 展开（幽灵态，避免框内套框） */}
              <div className={`flex flex-wrap items-center gap-1 px-2 pt-0.5 ${distillSlotVisible ? 'pb-1.5' : 'pb-2'}`}>
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  aria-label={t('addFiles')}
                  className="inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-[11.5px] text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                >
                  <Paperclip size={13} />
                  <span>{t('raceAttachShort')}</span>
                </button>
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
                <PromptTextInsertButton
                  value={prompt}
                  targetRef={promptInputRef}
                  onChange={distill.handlePromptChange}
                  disabled={starting}
                  allowManage={false}
                />
                <ComposerCornerExpandButton
                  visible
                  expanded={promptExpanded}
                  archived={false}
                  onToggle={() => setPromptExpanded((v) => !v)}
                />
              </div>
              {/* 提炼需求满宽状态条（位于工具栏正下方，右缘与输入框齐平） */}
              {distillSlotVisible && (
                <div className="px-2 pb-2" data-testid="race-distill-slot">
                  <RaceDistillReceipt
                    status={distill.status}
                    showTrigger={distillShowTrigger}
                    hasPendingOffer={Boolean(distill.pendingOffer)}
                    canUndo={distill.canUndo}
                    confirmRedistillPending={distill.confirmRedistillPending}
                    pendingConfirmCount={distill.pendingConfirmCount}
                    inheritedImages={
                      distill.rawInheritedImageCount > 0
                        ? {
                            count: distill.rawInheritedImageCount,
                            limit: stagedImageLimit,
                            remaining: remainingImageLimit,
                            mode: distill.inheritedImageMode,
                            onChangeMode: distill.setInheritedImageMode,
                          }
                        : undefined
                    }
                    error={distill.error}
                    disabled={starting}
                    runningMeta={distillRunningMeta}
                    streamPreview={distillSnapshot?.streamPreview}
                    renderEngineIcon={renderDistillEngineIcon}
                    onStart={() => void distill.startDistill()}
                    onConfirmRedistill={() => void distill.startDistill({ confirmOverwrite: true })}
                    onDismissConfirmRedistill={distill.dismissConfirmRedistill}
                    onCancel={() => void distill.cancelDistill()}
                    onUndo={distill.undoDistill}
                    onApplyOffer={distill.applyOffer}
                    onDismissOffer={distill.dismissOffer}
                    onJumpPendingConfirm={
                      distill.pendingConfirmRange
                        ? () => {
                            const range = distill.pendingConfirmRange;
                            const el = promptInputRef.current;
                            if (!range || !el) return;
                            el.focus();
                            try {
                              el.setSelectionRange(range.start, range.end);
                              const ratio = range.start / Math.max(1, el.value.length);
                              el.scrollTop = Math.max(0, Math.floor(el.scrollHeight * ratio - el.clientHeight * 0.25));
                            } catch {
                              /* ignore */
                            }
                          }
                        : undefined
                    }
                  />
                </div>
              )}
            </div>

              {/* 可选源方案独立区（彻底移出主输入框）：空态收成单行，已带入呈中性文档条（无左侧黄条） */}
              <div className={promptExpanded ? 'hidden' : undefined}>
              {launch.showSourcePlanInput && (
                <div className="mt-3 space-y-1.5">
                  {launch.hasSourcePlan ? (
                    <RaceSourcePlanBar
                      label={sourcePlanLabel}
                      summary={`${launch.sourcePlan.trim().slice(0, 48)}${launch.sourcePlan.trim().length > 48 ? '…' : ''}`}
                      expanded={sourcePlanExpanded}
                      body={launch.sourcePlan}
                      onToggleExpand={() => setSourcePlanExpanded((v) => !v)}
                      onRemove={() => {
                        launch.setSourcePlan('');
                        setSourcePlanExpanded(false);
                      }}
                    />
                  ) : !sourcePlanExpanded ? (
                    <button
                      type="button"
                      data-testid="race-setup-source-plan-toggle"
                      onClick={() => setSourcePlanExpanded(true)}
                      className="flex h-9 w-full items-center gap-2 rounded-xl bg-bg-panel/60 px-3 text-left text-[12px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                    >
                      <FileText size={13} className="shrink-0 text-ink-faint" />
                      <span className="min-w-0 flex-1 truncate">{sourcePlanLabel}</span>
                      <span className="shrink-0 text-[11px] text-ink-faint">+ {t('raceSourcePlanPasteBtn')}</span>
                    </button>
                  ) : null}

                  {sourcePlanExpanded && (
                    <div className="overflow-hidden rounded-xl bg-bg-panel/60">
                      {!launch.hasSourcePlan && (
                        <div className="flex items-center justify-between gap-2 px-3 pt-2 text-[11.5px] text-ink-soft">
                          <span className="truncate font-medium">{sourcePlanLabel}</span>
                          <button
                            type="button"
                            onClick={() => setSourcePlanExpanded(false)}
                            className="shrink-0 text-[11px] text-ink-faint transition hover:text-ink"
                          >
                            {t('raceSourcePlanCollapse')}
                          </button>
                        </div>
                      )}
                      <textarea
                        data-testid="race-setup-source-plan"
                        value={launch.sourcePlan}
                        onChange={(e) => launch.setSourcePlan(e.target.value)}
                        placeholder={
                          launch.mode === 'build_audit'
                            ? t('raceSourcePlanBuildPlaceholder')
                            : t('raceSourcePlanPlaceholder')
                        }
                        rows={4}
                        className="no-scrollbar w-full resize-y bg-transparent px-3 py-2 font-mono text-[12px] leading-relaxed text-ink outline-none placeholder:text-ink-faint"
                      />
                    </div>
                  )}
                </div>
              )}

              {cloneSource && (
                <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-bg-panel/55 px-3 py-2 text-[11px] text-ink-faint">
                  <span>{t('raceClonePrefillHint')}</span>
                  {cloneSource.prompt.trim() && prompt !== cloneSource.prompt && (
                    <button
                      type="button"
                      onClick={() => {
                        distill.invalidateAnchor();
                        setPrompt(cloneSource.prompt);
                      }}
                      className="inline-flex items-center gap-1 rounded-full bg-bg-hover/80 px-2.5 py-0.5 text-[11px] font-medium text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                    >
                      <CopyPlus size={11} />
                      <span>{t('raceCloneFillLastPrompt')}</span>
                    </button>
                  )}
                </div>
              )}

              </div>
          </div>

          <div className={promptExpanded ? 'hidden' : undefined}>
          {hasUserMessages && seedItems.length > 0 && (
            <ContextSeedEditor
              key={seedEditorKey}
              embedded
              items={seedItems}
              enabled={withContext}
              recipients={
                launch.participatesInPlanning
                  ? seedReceiverRoles({
                      racerC: includeC,
                      preJudge: launch.showPreJudgeSection && (preJudgeMode === 'suggest' || preJudgeMode === 'auto'),
                    })
                  : (['builder', ...activeAuditorRolesList] as RaceRole[])
              }
              lang={lang}
              mode={seedMode}
              onToggleEnabled={setWithContext}
              onModeChange={setSeedMode}
              onToggle={onToggleSeedItem}
              onEdit={onEditSeedItem}
              onToggleAll={onToggleAllSeedItems}
              onToggleAssistant={onToggleSeedAssistant}
              defaultIsolatedCount={defaultIsolatedCount}
              onIncludeAllAssistant={onIncludeAllAssistant}
              onStartDistill={activeMeta?.id && !launch.hasSourcePlan ? () => void distill.startDistill() : undefined}
              distillBusy={distill.status === 'running'}
            />
          )}

          {/* 角色与流程配置：严格按真实执行流水线自上而下排布（规划竞速 → 初审与定稿 → 执行与审计） */}
          <div className="border-t border-line/50 bg-bg-panel/35 px-5 py-4">
            {/* 阶段 1：规划竞速 */}
            {showPlanSection && (
              <section className="pb-3">
                <div className="mb-1.5 flex items-center justify-between gap-2 px-1.5">
                  <span className="text-[11px] font-semibold tracking-wide text-ink-faint">
                    {t('raceStagePlanGroup')}
                  </span>
                  {launch.showRacerCToggle && (
                    <div className="flex shrink-0 items-center gap-2 text-[11.5px] text-ink-soft">
                      <span>{t('raceRacerCShortToggle')}</span>
                      <Toggle
                        checked={includeC}
                        ariaLabel={t('raceEnableRacerC')}
                        onChange={setIncludeC}
                      />
                    </div>
                  )}
                </div>
                {plannerRoles.length > 0 && (
                  <RaceRoleRows
                    variant="spec"
                    roles={plannerRoles}
                    values={roles}
                    modelOptions={modelOptions}
                    effectiveModelOptions={effectiveModelOptions}
                    resolveTarget={resolveTarget}
                    engineOrder={engineOrder}
                    availability={availability}
                    onChange={onRowChange}
                  />
                )}
              </section>
            )}

            {/* 阶段 2：初审与定稿（AI 初审与策略紧邻在裁判前） */}
            {showReviewJudgeSection && (
              <section className={showPlanSection ? 'border-t border-line/50 py-3' : 'pb-3'}>
                <div className="mb-1.5 px-1.5 text-[11px] font-semibold tracking-wide text-ink-faint">
                  {t('raceStageJudgeGroup')}
                </div>
                {launch.showPreJudgeSection && (
                  <div className="space-y-1.5 px-1.5 pb-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2 py-0.5">
                      <span className="text-[11.5px] text-ink-soft">{t('racePreJudgeLabel')}</span>
                      <div
                        data-surface-role="segmented"
                        className="seg-track relative inline-flex items-center gap-0.5 rounded-[9px] border border-line/60 p-0.5"
                      >
                        {preJudgePill && (
                          <div
                            className="seg-pill pointer-events-none absolute rounded-[6.5px] transition-all duration-200 ease-spring"
                            style={{ left: preJudgePill.left, top: preJudgePill.top, width: preJudgePill.width, height: preJudgePill.height }}
                          />
                        )}
                        {(['off', 'suggest', 'designate', 'auto'] as const).map((mode) => (
                          <button
                            key={mode}
                            type="button"
                            ref={(el) => { preJudgeTabRefs.current[mode] = el; }}
                            data-active={preJudgeMode === mode}
                            title={t(`racePreJudgeTooltip_${mode}`)}
                            onClick={() => {
                              setPreJudgeMode(mode);
                              if (mode === 'designate') {
                                setDesignateStrategy((prev) => {
                                  const check = launch.convergeDesignateStrategy(prev);
                                  return check.status === 'valid' ? check.strategy : undefined;
                                });
                              }
                            }}
                            className={`relative rounded-[6.5px] px-2.5 py-1 text-[11px] transition ${
                              preJudgeMode === mode ? 'font-semibold text-ink' : 'text-ink-soft hover:text-ink'
                            }`}
                          >
                            <span className="grid">
                              <span aria-hidden className="invisible whitespace-nowrap font-semibold [grid-area:1/1]">{t(`racePreJudgeMode_${mode}`)}</span>
                              <span className="whitespace-nowrap [grid-area:1/1]">{t(`racePreJudgeMode_${mode}`)}</span>
                            </span>
                          </button>
                        ))}
                      </div>
                    </div>
                    {(preJudgeMode === 'suggest' || preJudgeMode === 'auto') && (
                      <div className="-mx-1.5">
                        <RaceRoleRows
                          variant="spec"
                          roles={['preJudge']}
                          values={roles}
                          modelOptions={modelOptions}
                          effectiveModelOptions={effectiveModelOptions}
                          resolveTarget={resolveTarget}
                          engineOrder={engineOrder}
                          availability={availability}
                          onChange={onRowChange}
                        />
                      </div>
                    )}
                    {preJudgeMode === 'designate' && (
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between gap-2 py-0.5">
                          <span className="shrink-0 text-[11.5px] text-ink-soft">{t('raceDesignateStrategyLabel')}</span>
                          <RaceAdoptStrategySelect
                            value={designateStrategy}
                            strategies={validDesignateStrategies}
                            racerEngines={roles}
                            onChange={setDesignateStrategy}
                          />
                        </div>
                        <textarea
                          value={designateComment}
                          onChange={(e) => setDesignateComment(e.target.value)}
                          rows={1}
                          placeholder={t('raceDesignateCommentPlaceholder')}
                          className="no-scrollbar min-h-[30px] w-full resize-y rounded-lg bg-bg-input/65 px-2.5 py-1.5 text-[11.5px] text-ink outline-none transition placeholder:text-ink-faint/80 focus:bg-bg-input focus:ring-1 focus:ring-accent/35"
                        />
                      </div>
                    )}
                  </div>
                )}
                {hasJudgeRole && (
                  <RaceRoleRows
                    variant="spec"
                    roles={['judge']}
                    values={roles}
                    modelOptions={modelOptions}
                    effectiveModelOptions={effectiveModelOptions}
                    resolveTarget={resolveTarget}
                    engineOrder={engineOrder}
                    availability={availability}
                    onChange={onRowChange}
                  />
                )}
              </section>
            )}

            {/* 阶段 3：执行与审计（审计行直接单行展示预设职责名，底行完整 6 字「最大修复轮次」） */}
            {showBuildAuditSection && (
              <section className={showPlanSection || showReviewJudgeSection ? 'border-t border-line/50 pt-3' : ''}>
                <div className="mb-1.5 flex items-center justify-between gap-2 px-1.5">
                  <span className="text-[11px] font-semibold tracking-wide text-ink-faint">
                    {t('raceStageBuildAuditGroup')}
                  </span>
                  {launch.showAuditorSection && (
                    <div data-race-setup-secondary-controls className="flex shrink-0 items-center gap-2.5">
                      <div className="flex items-center gap-1.5">
                        <span className="text-[11px] text-ink-faint">{t('raceAuditorGroupShort')}</span>
                        <div
                          role="radiogroup"
                          aria-label={t('raceAuditorCountLabel')}
                          data-surface-role="segmented"
                          className="seg-track inline-flex items-center gap-0.5 rounded-[8px] border border-line/60 p-0.5"
                        >
                          {([1, 2, 3] as const).map((n) => {
                            const active = auditorCtrl.count === n;
                            return (
                              <button
                                key={n}
                                type="button"
                                role="radio"
                                aria-checked={active}
                                data-active={active}
                                data-race-auditor-count={n}
                                onClick={() => auditorCtrl.setCount(n)}
                                className={`min-w-[22px] rounded-[5.5px] px-1.5 py-0.5 text-[11px] tabular-nums transition ${
                                  active ? 'seg-pill font-semibold text-ink' : 'text-ink-soft hover:text-ink'
                                }`}
                              >
                                {t('raceAuditorCountOption', { n })}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setPresetManagerTargetId(null);
                          setPresetManagerOpen(true);
                        }}
                        data-race-setup-manage-presets=""
                        className="inline-flex shrink-0 items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[11px] text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                      >
                        <span>{t('raceAuditorManagePresets')}</span>
                        <ChevronRight size={11} />
                      </button>
                    </div>
                  )}
                </div>
                {(hasBuilderRole || activeAuditorRolesList.length > 0) && (
                  <RaceRoleRows
                    variant="spec"
                    roles={[...(hasBuilderRole ? (['builder'] as RaceRole[]) : []), ...activeAuditorRolesList]}
                    values={roles}
                    modelOptions={modelOptions}
                    effectiveModelOptions={effectiveModelOptions}
                    resolveTarget={resolveTarget}
                    engineOrder={engineOrder}
                    availability={availability}
                    roleInline={auditorRoleInlines}
                    onChange={onRowChange}
                  />
                )}
                {incompleteAuditorPreset && (
                  <div
                    data-race-setup-audit-incomplete=""
                    className="mt-2 flex items-center justify-between gap-2 rounded-xl bg-warn/10 px-3 py-2 text-[11.5px] text-warn"
                  >
                    <span className="min-w-0 truncate">
                      {t('raceAuditRoleLaunchIncompleteHint', {
                        name: incompleteAuditorPreset.name.trim() || t('raceAuditRoleUnnamed'),
                      })}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setPresetManagerTargetId(incompleteAuditorPreset.id);
                        setPresetManagerOpen(true);
                      }}
                      data-race-setup-complete-preset=""
                      className="shrink-0 whitespace-nowrap rounded-lg bg-bg/75 px-2 py-1 text-[11px] font-medium text-warn transition hover:bg-bg"
                    >
                      {t('raceAuditRoleGoComplete')}
                    </button>
                  </div>
                )}
                {launch.showRepairBudgetSection && (
                  <div className="mt-2 flex items-center justify-between gap-2 border-t border-line/50 px-1.5 pt-2.5">
                    <span className="text-[11.5px] text-ink-soft">{t('raceRepairBudgetLabel')}</span>
                    <RaceRepairRoundStepper
                      options={RACE_MAX_REPAIR_OPTIONS}
                      value={maxRepairRounds}
                      onChange={(rounds) => setMaxRepairRounds(sanitizeRaceMaxRepairRounds(rounds))}
                      ariaLabel={t('raceRepairBudgetLabel')}
                      formatValue={(rounds) => t('raceRepairRoundOption', { n: rounds })}
                    />
                  </div>
                )}
              </section>
            )}
          </div>
          </div>
        </div>

        {(readiness.reason === 'confirm_generic_audit_only' || (auditGenericDefectOnly && launch.mode === 'audit_repair' && !prompt.trim() && checkedTurnIds.length === 0 && hostChanges.ready && hostChanges.hasChanges)) && (
          <label className="flex shrink-0 cursor-pointer items-center gap-2 border-t border-line/40 bg-warn/5 px-5 py-2 text-[11.5px] text-ink-soft">
            <input
              type="checkbox"
              data-race-audit-generic-confirm=""
              checked={auditGenericDefectOnly}
              onChange={(e) => setAuditGenericDefectOnly(e.target.checked)}
              className="h-3.5 w-3.5 accent-[var(--accent)]"
            />
            <span>{t('raceAuditGenericConfirm')}</span>
          </label>
        )}
        {/* 底部操作栏：左 cwd，右发令主按钮（中性灰禁用态） */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-t border-line/50 bg-bg px-5 py-3">
          <div className="flex min-w-0 items-center gap-1.5 text-[11.5px] text-ink-faint">
            {cwd ? (
              <>
                <Folder size={12} className="shrink-0" />
                <span className="truncate font-mono">{cwd}</span>
              </>
            ) : null}
          </div>
          <button
            type="button"
            disabled={!canSubmitFire}
            onClick={() => void fire()}
            className="inline-flex h-[34px] shrink-0 items-center gap-1.5 rounded-[10px] bg-accent px-4 text-[12.5px] font-semibold text-white shadow-sm transition hover:opacity-90 disabled:cursor-not-allowed disabled:bg-bg-panel disabled:text-ink-faint disabled:shadow-none"
          >
            {starting ? <BrandSpinner size={13} color="currentColor" /> : <Flag size={13} />}
            <span>{starting ? t('raceFiring') : t('raceFire')}</span>
          </button>
        </div>
        <Lightbox
          srcs={draftLightboxSlots(imageAtts)}
          index={lightbox}
          onIndexChange={setLightbox}
          onClose={() => setLightbox(null)}
        />
        {probeSessionId && <RaceHostChangesProbe sessionId={probeSessionId} onChange={setHostChanges} />}
        <AuditRoleManagerDialog
          open={presetManagerOpen}
          onClose={() => {
            setPresetManagerOpen(false);
            setPresetManagerTargetId(null);
          }}
          rawPresets={rawAuditPresets}
          lang={lang}
          availability={availability}
          initialPresetId={presetManagerTargetId}
          onCommit={(patch) => {
            const cur = useChatStore.getState().settings;
            const curRace = cur?.race ?? { enableRacerC: false, roles: {} };
            void useChatStore.getState().saveSettings({
              race: {
                ...curRace,
                ...(patch.auditRolePresets ? { auditRolePresets: patch.auditRolePresets } : {}),
                ...(patch.deleteAuditRolePresetIds?.length
                  ? { deleteAuditRolePresetIds: patch.deleteAuditRolePresetIds }
                  : {}),
              } as unknown as NonNullable<typeof cur>['race'],
            });
          }}
        />
      </div>
    </OverlaySurface>
  );
}
