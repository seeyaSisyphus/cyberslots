/**
 * RaceFireSheet — 手机端发起赛马（简化版 P2）：
 * - 六个角色可选引擎/模型/思考深度（默认来自桌面 settings.race）
 * - 任务附件 = 图片 + 非图片文档：图片复用 addImageFiles（默认 6 张 / ≤5MB；任一
 *   收图选手为 omp 时收口到 5 张），文档走 attachments 服务（不压缩、按共享策略
 *   白名单/张数/体积校验），发令时文档随 race.create 的 attachments 上送
 * - 摘录由手机本机生成（默认 user-only；有助手产出时可切「完整对话脉络」），
 *   服务端仅在参数缺席（老客户端）时按旧口径兜底
 * - 静默草稿：任意方式关闭均自动保存当前表单快照（文本/配置持久化，附件纯内存），
 *   下次打开自动恢复（无「有草稿」徽标或恢复横幅）；发令成功后清空
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, CopyPlus, FileText, Flag, ImagePlus, Mic, Paperclip, Square, X } from 'lucide-react';

import {
  DEFAULT_MAX_REPAIR_ROUNDS,
  RACE_MAX_REPAIR_OPTIONS,
  participatingRoles,
  sanitizeRaceMaxRepairRounds,
  type RaceMaxRepairRounds,
  type RaceWorkflowMode,
} from '@shared/race';
import {
  AUDITOR_ROLES,
  DEFAULT_BUILTIN_AUDIT_PRESET_ID,
  assignAuditPresetOrdinals,
  auditRolePresetDisplayName,
  buildAuditRolePresetOptions,
  canPickAuditRolePreset,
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
import {
  seedReceiverRoles,
  serializeContextSeed,
} from '@shared/raceSeed';
import { useRaceSeedController } from '@shared-ui/hooks/useRaceSeedController';
import { useRaceDistillController, type RaceDistillTransport } from '@shared-ui/hooks/useRaceDistillController';
import { engineSupportsAgentPreset } from '@shared/engineCapabilities';
import { sanitizeRaceRoleAgentPreset } from '@shared/raceSettings';
import { useLocale, useT } from '../i18n';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { client, useRemoteStore, type DraftDocument, type LocalImage } from '../store/remoteStore';
import {
  clearRaceFireDraft,
  getRaceFireDraft,
  saveRaceFireDraft,
  type RaceFireAuditorOverride,
} from '../store/raceFireDraftStore';
import { onRaceDistillEvent } from '../store/distillEventBus';
import { RaceDistillReceipt } from './MobileRaceDistillReceipt';
import type { RaceDistillJobSnapshot } from '@shared/raceDistill';
import { haptics } from '../services/haptics';
import { addImageFiles, triggerImagePicker } from '../services/images';
import {
  addDocumentFiles,
  attachmentSendErrorMessage,
  attachmentTotalIssue,
  DRAFT_DOCUMENT_ACCEPT,
  documentDraftIssue,
  documentIssueText,
  draftDocumentsToPayload,
  triggerDocumentPicker,
} from '../services/attachments';
import { imageDraftIssue, RACE_IMAGE_BASE64_MAX, raceImageLimitForEngines } from '@shared/mobileImagePolicy';
import AttachmentChip from './AttachmentChip';
import { HiddenAttachmentInput } from './AttachmentDraftRow';
import { BrandHero } from './BrandHero';
import MobileContextSeedEditor from './MobileContextSeedEditor';
import { MobileAuditRoleManagerSheet } from './race/MobileAuditRoleManagerSheet';
import { RaceRoleConfigList, type RaceAuditRolePickerConfig } from './race/RaceRoleConfigList';
import { materializeRoleCatalogDefaults, type RaceRoleValue } from './race/raceRoleModel';
import { SelectSheet, type SelectOption } from './SelectSheet';
import { Segmented } from './Segmented';
import { Sheet } from './Sheet';
import { VoiceInputOverlay } from './VoiceInputOverlay';
import { useVoiceInput } from '../hooks/useVoiceInput';
import { useMobileRaceSeedCandidates } from '../hooks/useMobileRaceSeedCandidates';
import type {
  EngineInfo,
  RemoteRaceAdoptStrategy,
  RemoteRaceDefaults,
  RemoteRacePreJudgeMode,
  RemoteRaceRole,
  RemoteRaceRoleConfig,
} from '../rpc/protocol';

import { raceSeedHistory, type MessageWindow } from '../pages/messageWindow';
import { buildRaceContextRecipe } from '@shared/raceContext';
import { EngineCatalogDegradedNotice } from './EngineCatalogDegradedNotice';
import { refreshEngineSettingsCatalog, useEngineSettingsCatalogState } from '../hooks/useEngineSettingsCatalog';
import { PromptTextInsertButton } from './PromptTextInsertButton';
import { MobileComposerBarExpandButton } from './ComposerExpandShell';
import { RaceSourcePlanBar } from './RaceSourcePlanBar';
import { RaceHorse } from './RaceHorse';
import { Toggle } from './SettingRow';
import { RaceRepairRoundStepper } from './RaceRepairRoundStepper';
import { EngineIcon } from './EngineIcon';
import { deriveEngineTargetModel } from './engineTargetModel';
import { effortLabel } from '@shared/format';
import { stepDownEffort } from '@shared/raceRequirementContext';


/** running 行引擎图标插槽（模块级稳定引用：不随渲染换身份，避免击穿回执条 memo）。 */
const renderDistillEngineIcon = (engine: string): JSX.Element => <EngineIcon engine={engine} size={13} />;

const FALLBACK_DEFAULTS: RemoteRaceDefaults = {
  enableRacerC: false,
  defaultPreJudgeMode: 'off',
  defaultMaxRepairRounds: DEFAULT_MAX_REPAIR_ROUNDS,
  roles: {
    racerA: { engine: 'codex', modelId: '', effort: '' },
    racerB: { engine: 'kimi', modelId: '', effort: '' },
    racerC: { engine: 'opencode', modelId: '', effort: '' },
    judge: { engine: 'codex', modelId: '', effort: '' },
    builder: { engine: 'codex', modelId: '', effort: '' },
    auditor: { engine: 'codex', modelId: '', effort: '' },
    auditor2: { engine: 'kimi', modelId: '', effort: '' },
    auditor3: { engine: 'opencode', modelId: '', effort: '' },
  },
};

const NON_AUDITOR_ROLE_ORDER: RemoteRaceRole[] = ['racerA', 'racerB', 'racerC', 'judge', 'builder'];
const ALL_ROLES: RemoteRaceRole[] = [...NON_AUDITOR_ROLE_ORDER, ...AUDITOR_ROLES, 'preJudge'];

function roleDefaults(defaults: RemoteRaceDefaults, role: RemoteRaceRole): RemoteRaceRoleConfig {
  const d =
    role === 'preJudge'
      ? defaults.roles.preJudge ?? defaults.roles.judge
      : role === 'auditor2' || role === 'auditor3'
        ? defaults.roles[role] ?? defaults.roles.auditor
        : defaults.roles[role];
  const engine = d?.engine ?? 'codex';
  const preset = sanitizeRaceRoleAgentPreset(role, engine, d?.agentPreset);
  return {
    engine,
    modelId: d?.modelId ?? '',
    effort: d?.effort || '',
    ...(role === 'builder' && engineSupportsAgentPreset(engine) ? { agentPreset: preset ?? 'standard' } : {}),
  };
}

export default function RaceFireSheet({
  open,
  onClose,
  sessionId,
  historyWindow,
  hostChanges,
}: {
  open: boolean;
  onClose: () => void;
  sessionId: string;
  /** 宿主对话已加载消息窗口（消息 / start / gap 同源，缺口用于防止跨轮错配）。 */
  historyWindow?: MessageWindow;
  /** 宿主会话未提交改动状态（由 SessionPage → SessionOverlays 透传，零重复 RPC）。 */
  hostChanges?: { ready: boolean; hasChanges: boolean };
}): JSX.Element | null {
  const t = useT();
  const [locale] = useLocale();
  const raceDefaults = useRemoteStore((s) => s.raceDefaults);
  const cloneSource = useRemoteStore((s) => s.raceFireClone);
  const setRaceFireClone = useRemoteStore((s) => s.setRaceFireClone);
  const raceFirePrefill = useRemoteStore((s) => s.raceFirePrefill);
  const setRaceFirePrefill = useRemoteStore((s) => s.setRaceFirePrefill);
  const sessions = useRemoteStore((s) => s.sessions);
  const refreshRaceDefaults = useRemoteStore((s) => s.refreshRaceDefaults);
  const updateSettings = useRemoteStore((s) => s.updateSettings);
  const fireRace = useRemoteStore((s) => s.fireRace);
  const showToast = useRemoteStore((s) => s.showToast);
  const settings = useRemoteStore((s) => s.settings);
  const connState = useRemoteStore((s) => s.connState);
  const hostSession = sessions?.find((s) => s.id === sessionId);
  const hostCwd = hostSession?.cwd ?? cloneSource?.cwd ?? '';

  const wasOpenRef = useRef(false);
  const draftReadyRef = useRef(false);
  const submittedSuccessRef = useRef(false);
  const configCustomizedRef = useRef(false);
  const activeSessionIdRef = useRef(sessionId);
  const persistCurrentDraftRef = useRef<() => void>(() => undefined);

  const [prompt, setPrompt] = useState('');
  const [userPromptForSeed, setUserPromptForSeed] = useState('');
  const [distillProbeReady, setDistillProbeReady] = useState(false);
  const [distillResyncToken, setDistillResyncToken] = useState(0);
  const prevConnStateRef = useRef(connState);
  useEffect(() => {
    const prev = prevConnStateRef.current;
    prevConnStateRef.current = connState;
    if (open && prev !== 'ready' && connState === 'ready') {
      setDistillResyncToken((n) => n + 1);
    }
  }, [connState, open]);
  const [roles, setRoles] = useState<Record<RemoteRaceRole, RemoteRaceRoleConfig>>(
      () => Object.fromEntries(ALL_ROLES.map((r) => [r, roleDefaults(FALLBACK_DEFAULTS, r)])) as Record<RemoteRaceRole, RemoteRaceRoleConfig>,
  );
  const [racerC, setRacerC] = useState(false);
  const launch = useRaceLaunchController({ includeC: racerC });
  const [preJudgeMode, setPreJudgeMode] = useState<RemoteRacePreJudgeMode>('off');
  const [designateStrategy, setDesignateStrategy] = useState<RemoteRaceAdoptStrategy | ''>('');
  const [designateComment, setDesignateComment] = useState('');
  const [maxRepairRounds, setMaxRepairRounds] = useState<RaceMaxRepairRounds>(DEFAULT_MAX_REPAIR_ROUNDS);
  const [images, setImages] = useState<LocalImage[]>([]);
  /** 非图片任务附件（PDF / Office / 文本 / 代码）：与图片同生命周期，发令后丢弃。 */
  const [docs, setDocs] = useState<DraftDocument[]>([]);
  const [sending, setSending] = useState(false);
  const [sourcePlanExpanded, setSourcePlanExpanded] = useState(false);
  const [promptExpanded, setPromptExpanded] = useState(false);
  const [auditGenericDefectOnly, setAuditGenericDefectOnly] = useState(false);
  const seedHistory = useMemo(() => raceSeedHistory(historyWindow), [historyWindow]);
  const {
    prebuiltItems: remoteSeedItems,
    historyIncomplete,
    seedInitialLoading,
  } = useMobileRaceSeedCandidates({
    open,
    sessionId,
    incomplete: seedHistory.incomplete,
    historyWindow,
    lang: locale,
    resyncToken: distillResyncToken,
  });
  const {
    withContext,
    setWithContext,
    seedItems,
    seedMode,
    setSeedMode,
    assistantPolicy,
    defaultIsolatedCount,
    checkedTurnIds,
    onToggleSeedItem: handleToggleSeed,
    onEditSeedItem: handleEditSeed,
    onToggleAllSeedItems: handleToggleAllSeeds,
    onToggleSeedAssistant: handleToggleSeedAssistant,
    onIncludeAllAssistant: handleIncludeAllAssistant,
  } = useRaceSeedController({
    open,
    hostSessionId: sessionId || undefined,
    sourceMessages: seedHistory.messages,
    gapIndex: seedHistory.gapIndex,
    prebuiltItems: remoteSeedItems,
    lang: locale,
    prompt,
    userAuthoredPrompt: userPromptForSeed,
    workflowMode: launch.mode,
    hasSourcePlan: launch.hasSourcePlan,
  });
  const distillTransport = useMemo<RaceDistillTransport>(
    () => ({
      start: (req) =>
        client.call<{ taskId: string }>(
          'race.distillStart',
          {
            hostSessionId: req.hostSessionId,
            mode: req.mode,
            launchRunId: req.launchRunId,
            ...(req.inheritedImageLimit !== undefined ? { inheritedImageLimit: req.inheritedImageLimit } : {}),
            ...(req.contextRecipe !== undefined ? { contextRecipe: req.contextRecipe } : {}),
            ...(req.userPrefix !== undefined ? { userPrefix: req.userPrefix } : {}),
            ...(req.previousDraft !== undefined ? { previousDraft: req.previousDraft } : {}),
            ...(req.userEdits !== undefined ? { userEdits: req.userEdits } : {}),
            ...(req.engine !== undefined ? { engine: req.engine } : {}),
            ...(req.modelId !== undefined ? { modelId: req.modelId } : {}),
            ...(req.effort !== undefined ? { effort: req.effort } : {}),
          },
          30_000,
        ),
      cancel: (hostSessionId, taskId) =>
        client.call<{ cancelled: boolean }>('race.distillCancel', { hostSessionId, ...(taskId ? { taskId } : {}) }, 15_000),
      get: (hostSessionId, taskId) =>
        client.call<RaceDistillJobSnapshot | null>(
          'race.distillGet',
          { hostSessionId, ...(taskId ? { taskId } : {}) },
          15_000,
        ),
      subscribe: onRaceDistillEvent,
    }),
    [],
  );
  const distill = useRaceDistillController({
    open,
    probeReady: distillProbeReady,
    resyncToken: distillResyncToken,
    hostSessionId: sessionId || undefined,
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
  const distillInvalidateAnchorRef = useRef(distill.invalidateAnchor);
  distillInvalidateAnchorRef.current = distill.invalidateAnchor;
  const [rolePickerOpen, setRolePickerOpen] = useState(false);
  const [auditManagerOpen, setAuditManagerOpen] = useState(false);
  const [auditManagerTargetId, setAuditManagerTargetId] = useState<string | null>(null);
  const [strategyOpen, setStrategyOpen] = useState(false);
  const [engines, setEngines] = useState<EngineInfo[]>([]);
  const { catalog, loading: catalogLoading, error: catalogError } = useEngineSettingsCatalogState(open);
  const [defaultsApplied, setDefaultsApplied] = useState(false);
  const [loading, setLoading] = useState(true);

  const rawAuditPresets = settings?.race?.auditRolePresets ?? raceDefaults?.auditRolePresets;
  const resolvedAuditPresets = useMemo(
    () => resolveEffectiveAuditRolePresets(rawAuditPresets, locale),
    [rawAuditPresets, locale],
  );
  const engineOrder = useMemo(
    () => (engines.length > 0 ? engines.map((e) => e.id) : (['codex', 'kimi', 'opencode', 'claude'] as const)),
    [engines],
  );
  const auditorAvailability = useMemo(
    () => (engines.length > 0 ? Object.fromEntries(engines.map((e) => [e.id, true])) : null),
    [engines],
  );
  const auditorFallback = useMemo(
    () => ({
      engine: (raceDefaults?.roles.auditor?.engine ?? FALLBACK_DEFAULTS.roles.auditor?.engine ?? 'codex') as import('@shared/types').EngineId,
      modelId: raceDefaults?.roles.auditor?.modelId ?? '',
      effort: raceDefaults?.roles.auditor?.effort ?? '',
    }),
    [raceDefaults?.roles.auditor],
  );
  const auditorCtrl = useRaceAuditorSelectionController({
    presets: resolvedAuditPresets,
    fallback: auditorFallback,
    engineOrder: engineOrder as unknown as readonly import('@shared/types').EngineId[],
    availability: auditorAvailability,
    allowDuplicates: true,
    initialPresetIds: [DEFAULT_BUILTIN_AUDIT_PRESET_ID],
  });

  const promptInputRef = useRef<HTMLTextAreaElement>(null);
  // ── STT 语音识别状态机（共享 hook：与 SessionPage 同一套收尾冲刷/防丢字逻辑）──
  const {
    sttActive,
    sttReady,
    sttVolume,
    sttLiveText,
    toggleVoiceInput,
    stopVoiceInput,
    completeVoiceFinish,
    recordSelection,
    resetVoiceInput,
    isVoiceBusy,
  } = useVoiceInput({
    sessionId,
    // 发令输入框是本地 state：长驻回调读最新渲染值，结算写回 setPrompt。
    getBaseText: () => prompt,
    commitText: (_ownerSessionId, next, cursor) => {
      distillInvalidateAnchorRef.current();
      setPrompt(next);
      const targetEl = promptInputRef.current;
      if (targetEl) {
        try {
          targetEl.setSelectionRange(cursor, cursor);
        } catch {
          // ignore
        }
      }
    },
    getSelection: () => {
      const el = promptInputRef.current;
      return el ? { start: el.selectionStart, end: el.selectionEnd } : null;
    },
    onError: (message) => {
      showToast(message || t('sttError'));
    },
    // 常驻挂载（只靠 open 控显隐）：会话切换不复位，关闭时由下面的 open 效应结算。
    resetOnSessionChange: false,
    // 停止录音补一次轻触觉（既有行为）。
    hapticOnStop: true,
  });

  const fileRef = useRef<HTMLInputElement>(null);
  /** 文档选择器（与图片选择器分离：accept 白名单不同，共用会互相污染）。 */
  const docRef = useRef<HTMLInputElement>(null);

  // 始终把最新表单快照同步到 ref，供关闭或直接卸载时静默落草稿（不触发额外渲染）。
  persistCurrentDraftRef.current = () => {
    const targetSessionId = activeSessionIdRef.current;
    if (!targetSessionId || !draftReadyRef.current || submittedSuccessRef.current) return;
    const auditorOverrides: Partial<Record<AuditorRole, RaceFireAuditorOverride>> = {};
    for (const slot of auditorCtrl.slots) {
      auditorOverrides[slot.role] = {
        engine: slot.engine,
        modelId: slot.modelId,
        effort: slot.effort,
        presetId: slot.presetId,
      };
    }
    saveRaceFireDraft(
      targetSessionId,
      {
        mode: launch.mode,
        prompt,
        sourcePlan: launch.sourcePlan,
        roles,
        racerC,
        preJudgeMode,
        designateStrategy,
        designateComment,
        maxRepairRounds,
        auditorPresetIds: auditorCtrl.slots.map((s) => s.presetId),
        auditorOverrides,
        configCustomized: configCustomizedRef.current,
        savedAt: Date.now(),
      },
      { images, docs },
    );
  };

  useEffect(() => {
    return () => {
      if (wasOpenRef.current && draftReadyRef.current && !submittedSuccessRef.current) {
        persistCurrentDraftRef.current();
      }
    };
  }, []);

  // 打开时按优先级初始化：显式 prefill > cloneSource > 本会话草稿（静默自动恢复）> 桌面默认。
  // 关闭时（任意方式）静默存草稿；发令成功时已清空并跳过回存。
  useEffect(() => {
    const wasOpen = wasOpenRef.current;
    const prevSessionId = activeSessionIdRef.current;
    if (wasOpen && (!open || prevSessionId !== sessionId)) {
      if (!submittedSuccessRef.current) {
        persistCurrentDraftRef.current();
      }
      submittedSuccessRef.current = false;
      draftReadyRef.current = false;
      if (!open) {
        // 只在打开后关闭时清零：SessionPage 首帧挂载 open=false 会早于父级自动打开效应执行，
        // 直接判断 !open 会在 RacePage -> #session/<host> 跳转时把刚写入的 raceFireClone 抹掉。
        if (cloneSource) setRaceFireClone(null);
        if (raceFirePrefill) setRaceFirePrefill(null);
      }
    }
    wasOpenRef.current = open;
    if (!open) {
      // 关闭抽屉前先把在途识别（含收尾冲刷窗口）同步结算并中止客户端，杜绝整段丢弃
      resetVoiceInput();
      setDistillProbeReady(false);
      setPromptExpanded(false);
      return;
    }
    activeSessionIdRef.current = sessionId;
    submittedSuccessRef.current = false;
    const defaults = raceDefaults ?? FALLBACK_DEFAULTS;
    const savedDraft = !raceFirePrefill && !cloneSource ? getRaceFireDraft(sessionId) : null;
    const restored = savedDraft?.persisted ?? null;
    const mergedPrefill = raceFirePrefill
      ? raceFirePrefill
      : cloneSource
        ? {
            mode: cloneSource.mode,
            sourcePlan: cloneSource.sourcePlan,
            cloneFromBundleRef: cloneSource.cloneFromBundleRef,
            cloneHasTextBasis: cloneSource.cloneHasTextBasis,
            promptDerived: cloneSource.promptDerived,
          }
        : restored
          ? {
              mode: restored.mode,
              sourcePlan: restored.sourcePlan,
            }
          : null;
    launch.resetFromPrefill(mergedPrefill);
    setDistillProbeReady(true);
    setSourcePlanExpanded(false);
    setPrompt(restored ? restored.prompt : '');
    setUserPromptForSeed(restored ? restored.prompt : '');
    if (cloneSource) {
      configCustomizedRef.current = true;
      const cr = cloneSource.roles;
      const clonedRoles = Object.fromEntries(
        ALL_ROLES.map((r) => {
          if (!cr[r]) return [r, roleDefaults(defaults, r)];
          const cfg = cr[r]!;
          const preset = sanitizeRaceRoleAgentPreset(r, cfg.engine, cfg.agentPreset);
          return [
            r,
            {
              engine: cfg.engine,
              modelId: cfg.modelId ?? '',
              effort: cfg.effort ?? '',
              ...(r === 'builder' && engineSupportsAgentPreset(cfg.engine) ? { agentPreset: preset ?? 'standard' } : {}),
            },
          ];
        }),
      ) as Record<RemoteRaceRole, RemoteRaceRoleConfig>;
      setRoles(clonedRoles);
      setRacerC(cloneSource.includeC);
      setPreJudgeMode(cloneSource.preJudgeMode);
      setDesignateStrategy(cloneSource.designateStrategy ?? '');
      setDesignateComment(cloneSource.designateComment ?? '');
      setMaxRepairRounds(sanitizeRaceMaxRepairRounds(cloneSource.maxRepairRounds));
      const clonedSlots = AUDITOR_ROLES.filter((r) => Boolean(cr[r] || cloneSource.auditRoleBindings?.[r]));
      const clonedPresetIds = sanitizeAuditorPresetIds(
        clonedSlots.map((r) => cloneSource.auditRoleBindings?.[r]?.presetId ?? DEFAULT_BUILTIN_AUDIT_PRESET_ID),
        rawAuditPresets,
        { allowDuplicates: true },
      );
      const clonedOverrides: Partial<Record<AuditorRole, RaceFireAuditorOverride>> = {};
      clonedSlots.forEach((r, idx) => {
        const cfg = cr[r] ?? clonedRoles[r];
        if (cfg) {
          clonedOverrides[AUDITOR_ROLES[idx]!] = {
            engine: cfg.engine as import('@shared/types').EngineId,
            modelId: cfg.modelId,
            effort: cfg.effort,
            presetId: cloneSource.auditRoleBindings?.[r]?.presetId,
          };
        }
      });
      auditorCtrl.reset(clonedPresetIds, clonedOverrides);
      setImages([]);
      setDocs([]);
    } else if (restored) {
      configCustomizedRef.current = Boolean(restored.configCustomized);
      const restoredRoles = Object.fromEntries(
        ALL_ROLES.map((r) => {
          const cfg = restored.roles[r];
          if (!cfg || typeof cfg.engine !== 'string' || !cfg.engine.trim()) {
            return [r, roleDefaults(defaults, r)];
          }
          const preset = sanitizeRaceRoleAgentPreset(r, cfg.engine, cfg.agentPreset);
          return [
            r,
            {
              engine: cfg.engine,
              modelId: typeof cfg.modelId === 'string' ? cfg.modelId : '',
              effort: typeof cfg.effort === 'string' ? cfg.effort : '',
              ...(r === 'builder' && engineSupportsAgentPreset(cfg.engine) ? { agentPreset: preset ?? 'standard' } : {}),
            },
          ];
        }),
      ) as Record<RemoteRaceRole, RemoteRaceRoleConfig>;
      setRoles(restoredRoles);
      setRacerC(restored.racerC);
      setPreJudgeMode(restored.preJudgeMode);
      setDesignateStrategy(restored.designateStrategy);
      setDesignateComment(restored.designateComment);
      setMaxRepairRounds(sanitizeRaceMaxRepairRounds(restored.maxRepairRounds));
      const sanitizedIds = sanitizeAuditorPresetIds(restored.auditorPresetIds, rawAuditPresets, {
        allowDuplicates: true,
      });
      const restoredOverrides: Partial<Record<AuditorRole, RaceFireAuditorOverride>> = {};
      sanitizedIds.forEach((pid, idx) => {
        const slotRole = AUDITOR_ROLES[idx]!;
        const ov = restored.auditorOverrides[slotRole];
        if (ov && typeof ov.engine === 'string' && ov.engine.trim()) {
          restoredOverrides[slotRole] = {
            engine: ov.engine,
            modelId: ov.modelId,
            effort: ov.effort,
            presetId: ov.presetId ?? pid,
          };
        }
      });
      auditorCtrl.reset(sanitizedIds, restoredOverrides);
      setImages(savedDraft?.media.images ?? []);
      setDocs(savedDraft?.media.docs ?? []);
    } else {
      configCustomizedRef.current = Boolean(raceFirePrefill);
      setRoles(Object.fromEntries(ALL_ROLES.map((r) => [r, roleDefaults(defaults, r)])) as Record<RemoteRaceRole, RemoteRaceRoleConfig>);
      setRacerC(defaults.enableRacerC);
      setPreJudgeMode(defaults.defaultPreJudgeMode);
      setDesignateStrategy(defaults.defaultDesignateStrategy ?? '');
      setDesignateComment('');
      setMaxRepairRounds(sanitizeRaceMaxRepairRounds(defaults.defaultMaxRepairRounds));
      const defaultIds = sanitizeAuditorPresetIds(defaults.defaultAuditorPresetIds, rawAuditPresets, {
        allowDuplicates: true,
      });
      auditorCtrl.reset(defaultIds);
      setImages([]);
      setDocs([]);
    }
    draftReadyRef.current = true;
    setSending(false);
    setRolePickerOpen(false);
    setAuditManagerOpen(false);
    setStrategyOpen(false);
    setDefaultsApplied(Boolean(cloneSource || restored || raceDefaults));
    setLoading(true);
    // 等 defaults / 引擎列表 / 模型目录全部收口后再展示表单，避免选项闪动。
    let cancelled = false;
    void Promise.allSettled([
      refreshRaceDefaults(),
      client.call<EngineInfo[]>('engine.listAvailable', {}, 30_000)
        .then((list) => {
          if (!cancelled) setEngines(Array.isArray(list) ? list : []);
        })
        .catch(() => undefined),
    ]).finally(() => {
      if (!cancelled) setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [open, sessionId, cloneSource, raceFirePrefill]);

  const visibleNonAuditorRoles = useMemo(
    () => launch.visibleNonAuditorRoles as RemoteRaceRole[],
    [launch.visibleNonAuditorRoles],
  );
  const auditorSlotValues = useMemo<Partial<Record<RemoteRaceRole, RaceRoleValue>>>(() => {
    const out: Partial<Record<RemoteRaceRole, RaceRoleValue>> = {};
    for (const slot of auditorCtrl.slots) {
      out[slot.role] = {
        engine: slot.engine,
        modelId: slot.modelId,
        effort: slot.effort,
      };
    }
    return out;
  }, [auditorCtrl.slots]);
  const auditorLabelOverrides = useMemo<Partial<Record<RemoteRaceRole, string>>>(() => {
    const out: Partial<Record<RemoteRaceRole, string>> = {};
    auditorCtrl.slots.forEach((slot, idx) => {
      out[slot.role] = t('raceAuditorSlotTitle', { n: idx + 1 });
    });
    return out;
  }, [auditorCtrl.slots, t]);
  const auditorOrdinals = useMemo(
    () => assignAuditPresetOrdinals(auditorCtrl.slots.map((s) => s.presetId)),
    [auditorCtrl.slots],
  );
  const incompleteAuditorPreset = launch.showAuditorSection
    ? auditorCtrl.slots
        .map((slot) => resolvedAuditPresets.find((p) => p.id === slot.presetId))
        .find((preset) => preset && !isAuditRolePresetComplete(preset))
    : undefined;
  const auditRolePickers = useMemo<Partial<Record<RemoteRaceRole, RaceAuditRolePickerConfig>>>(() => {
    const out: Partial<Record<RemoteRaceRole, RaceAuditRolePickerConfig>> = {};
    auditorCtrl.slots.forEach((slot, idx) => {
      const preset = resolvedAuditPresets.find((p) => p.id === slot.presetId) ?? resolvedAuditPresets[0];
      const baseName = auditRolePresetDisplayName(preset, t('raceAuditRoleUnnamed'), slot.presetId);
      const ord = auditorOrdinals[idx];
      out[slot.role] = {
        value: slot.presetId,
        label: ord ? `${baseName} #${ord}` : baseName,
        incomplete: Boolean(preset && !isAuditRolePresetComplete(preset)),
        options: buildAuditRolePresetOptions(resolvedAuditPresets, {
          currentId: slot.presetId,
          unnamedLabel: t('raceAuditRoleUnnamed'),
          incompleteBadge: t('raceAuditRoleIncompleteBadge'),
        }),
        onChange: (nextPresetId) => {
          if (!canPickAuditRolePreset(resolvedAuditPresets, slot.presetId, nextPresetId)) return;
          configCustomizedRef.current = true;
          auditorCtrl.setPreset(slot.role, nextPresetId);
        },
      };
    });
    return out;
  }, [auditorCtrl, auditorOrdinals, resolvedAuditPresets, t]);
  const degradedEngineIds = useMemo(
    () => [
      ...visibleNonAuditorRoles.map((role) => roles[role]?.engine),
      ...auditorCtrl.slots.map((s) => s.engine),
      ...(preJudgeMode === 'suggest' || preJudgeMode === 'auto' ? [roles.preJudge?.engine] : []),
    ],
    [roles, visibleNonAuditorRoles, auditorCtrl.slots, preJudgeMode],
  );

  // race.defaults 异步到达后的补种：面板已打开且尚未应用过真实默认时才回填，
  // 不会覆盖用户随后做的选择。
  useEffect(() => {
    if (!open || !raceDefaults || defaultsApplied) return;
    setRoles(Object.fromEntries(ALL_ROLES.map((r) => [r, roleDefaults(raceDefaults, r)])) as Record<RemoteRaceRole, RemoteRaceRoleConfig>);
    setRacerC(raceDefaults.enableRacerC);
    setPreJudgeMode(raceDefaults.defaultPreJudgeMode);
    setDesignateStrategy(raceDefaults.defaultDesignateStrategy ?? '');
    setMaxRepairRounds(sanitizeRaceMaxRepairRounds(raceDefaults.defaultMaxRepairRounds));
    const defaultIds = sanitizeAuditorPresetIds(raceDefaults.defaultAuditorPresetIds, raceDefaults.auditRolePresets, {
      allowDuplicates: true,
    });
    auditorCtrl.reset(defaultIds);
    setDefaultsApplied(true);
  }, [open, raceDefaults, defaultsApplied]);

  // 目录或引擎默认配置到达后把空模型/思考深度物化为具体快照。
  useEffect(() => {
    if (!open) return;
    setRoles((prev) => materializeRoleCatalogDefaults(prev, catalog, settings?.engineDefaults));
    auditorCtrl.reconcile((slot) => {
      const mat = materializeRoleCatalogDefaults(
        { [slot.role]: { engine: slot.engine, modelId: slot.modelId, effort: slot.effort } },
        catalog,
        settings?.engineDefaults,
      )[slot.role];
      if (!mat || (mat.modelId === slot.modelId && mat.effort === slot.effort)) return slot;
      return { ...slot, modelId: mat.modelId ?? '', effort: mat.effort ?? '' };
    });
  }, [open, catalog, settings?.engineDefaults]);

  // 系统返回：自包含 LIFO 栈帧（契约 59；子弹层 SelectSheet / EnginePickerSheet 自带独立栈帧）。
  useBackIntercept(open, onClose, { modal: 'race-fire-sheet' });
  useBackIntercept(open && promptExpanded, () => setPromptExpanded(false), { modal: 'race-fire-prompt-expand' });
  useBackIntercept(open && sttActive, stopVoiceInput, { modal: 'race-fire-voice' });

  const adoptOptions = useMemo<SelectOption<RemoteRaceAdoptStrategy>[]>(() => {
    const allowed = new Set(launch.validDesignateStrategies);
    return (
      [
        { value: 'adoptA', label: t('raceAdoptAdoptA'), group: t('raceAdoptGroupDirect') },
        { value: 'adoptB', label: t('raceAdoptAdoptB'), group: t('raceAdoptGroupDirect') },
        { value: 'adoptC', label: t('raceAdoptAdoptC'), group: t('raceAdoptGroupDirect') },
        { value: 'adoptSource', label: t('raceAdoptAdoptSource'), group: t('raceAdoptGroupDirect') },
        { value: 'preferA', label: t('raceAdoptPreferA'), group: t('raceAdoptGroupMerge') },
        { value: 'preferB', label: t('raceAdoptPreferB'), group: t('raceAdoptGroupMerge') },
        { value: 'preferC', label: t('raceAdoptPreferC'), group: t('raceAdoptGroupMerge') },
        { value: 'preferSource', label: t('raceAdoptPreferSource'), group: t('raceAdoptGroupMerge') },
      ] as SelectOption<RemoteRaceAdoptStrategy>[]
    ).filter((o) => allowed.has(o.value));
  }, [t, launch.validDesignateStrategies]);

  const imagesReady = images.every((im) => im.dataBase64.length > 0);
  // 与服务端 assertBucketLimits 共用参与角色真源，覆盖初审、执行者与全部审计槽位。
  const imageQuotaRoleConfigs = { ...roles, ...auditorSlotValues };
  const imageQuotaEngines = participatingRoles({
    mode: launch.mode,
    roles: {
      ...imageQuotaRoleConfigs,
      racerC: racerC ? imageQuotaRoleConfigs.racerC : undefined,
    },
    preJudgeMode: launch.showPreJudgeSection ? preJudgeMode : 'off',
  }).map((role) => imageQuotaRoleConfigs[role]?.engine);
  const raceImageLimit = raceImageLimitForEngines(imageQuotaEngines);
  const stagedImageLimit = raceImageLimit;
  const remainingImageLimit = Math.max(0, stagedImageLimit - images.length);
  const validDesignateStrategy =
    designateStrategy && launch.validDesignateStrategies.includes(designateStrategy as import('@shared/race').RaceAdoptStrategy)
      ? (designateStrategy as RemoteRaceAdoptStrategy)
      : undefined;
  const hasCwdTarget = Boolean(hostCwd || cloneSource?.cwdGroupId || sessionId);
  const voiceInFlight = sttActive || isVoiceBusy();
  const sheetLoading = loading || catalogLoading || seedInitialLoading;
  const checkedUserCount = useMemo(
    () =>
      seedItems.reduce(
        (acc, it) => (it.checked && (!it.isRaceResult || Boolean(it.hasRaceFinalPlan)) ? acc + 1 : acc),
        0,
      ),
    [seedItems],
  );
  useEffect(() => {
    setAuditGenericDefectOnly(false);
  }, [open, sessionId, launch.mode]);
  const readiness = launch.evaluateReadiness({
    prompt: voiceInFlight ? '__voice__' : prompt,
    preJudgeMode,
    designateStrategy: validDesignateStrategy,
    checkedContextCount: checkedTurnIds.length,
    checkedUserCount,
    auditGenericDefectOnly,
    hostChanges,
    hasCwd: hasCwdTarget,
  });
  const canFire =
    distill.status !== 'running' &&
    !incompleteAuditorPreset &&
    !sending &&
    !sheetLoading &&
    readiness.canSubmit;

  const submit = async (): Promise<void> => {
    if (sending || sheetLoading || distill.status === 'running') return;
    if (incompleteAuditorPreset) {
      showToast(
        t('raceAuditRoleLaunchIncompleteHint', {
          name: incompleteAuditorPreset.name.trim() || t('raceAuditRoleUnnamed'),
        }),
      );
      return;
    }
    let promptText = prompt.trim();
    if (isVoiceBusy()) {
      // 录音中（含收尾冲刷窗口）直接发令：同步结算全部识别文本后组装 payload
      promptText = completeVoiceFinish().trim();
    }
    const submitReadiness = launch.evaluateReadiness({
      prompt: promptText,
      preJudgeMode,
      designateStrategy: validDesignateStrategy,
      checkedContextCount: checkedTurnIds.length,
      checkedUserCount,
      auditGenericDefectOnly,
      hostChanges,
      hasCwd: hasCwdTarget,
    });
    if (!submitReadiness.canSubmit) {
      if (submitReadiness.reason === 'confirm_generic_audit_only') {
        showToast(t('raceAuditGenericConfirm'));
      } else if (
        launch.showPreJudgeSection &&
        preJudgeMode === 'designate' &&
        !validDesignateStrategy
      ) {
        showToast(t('raceDesignateNeedsReselect'));
      } else {
        showToast(t('raceFireNeedPrompt'));
      }
      return;
    }
    if (!imagesReady) {
      showToast(t('raceFireImageProcessing'));
      return;
    }
    // 赛马图片配额（张数/体积）：超限时保留草稿、不发令。
    const raceDraftIssue = imageDraftIssue(images, undefined, { limit: raceImageLimit, byteLimit: RACE_IMAGE_BASE64_MAX });
    if (raceDraftIssue === 'count') {
      showToast(locale === 'zh' ? `赛马图片最多 ${raceImageLimit} 张` : `Max ${raceImageLimit} race images`);
      return;
    }
    if (raceDraftIssue === 'bytes') {
      showToast(locale === 'zh' ? '图片总体积过大，请移除部分图片' : 'Images are too large — remove some');
      return;
    }
    // 文档附件判据（共享策略：张数 → 处理中 → 类型 → 体积）：超限时同样保留草稿、不发令。
    // 文档额度与 race.create 服务端口径同源（10 张 / 10MiB），不在此处另立更严的假闸；
    // issue → 文案只走共享 `documentIssueText`（契约 202：不留第二份四出口映射）。
    const docIssue = documentDraftIssue(docs);
    if (docIssue) {
      showToast(documentIssueText(docIssue));
      return;
    }
    // 图片 + 文档合计整帧预算（分桶各自通过仍可能合计超限）。
    if (attachmentTotalIssue(images, docs)) {
      showToast(t('attachmentTooLarge'));
      return;
    }
    setSending(true);
    try {
      const payloadRoles: Partial<Record<RemoteRaceRole, RemoteRaceRoleConfig>> = {};
      for (const role of visibleNonAuditorRoles) {
        payloadRoles[role] = roles[role];
      }
      if (launch.showAuditorSection) {
        for (const slot of auditorCtrl.slots) {
          payloadRoles[slot.role] = {
            engine: slot.engine,
            modelId: slot.modelId.trim(),
            effort: slot.effort,
          };
        }
      }
      if (launch.showPreJudgeSection && (preJudgeMode === 'suggest' || preJudgeMode === 'auto')) {
        payloadRoles.preJudge = roles.preJudge;
      }
      const auditRoleBindings = launch.showAuditorSection
        ? buildAuditRoleBindingsMap(auditorCtrl.slots, rawAuditPresets, locale)
        : undefined;
      const seedMessages = raceSeedHistory(historyWindow).messages;
      const hasSeedHistory = seedMessages.length > 0 || seedItems.length > 0;
      const effectiveDesignateCheck =
        launch.showPreJudgeSection && preJudgeMode === 'designate'
          ? launch.convergeDesignateStrategy(validDesignateStrategy)
          : undefined;
      if (
        launch.showPreJudgeSection &&
        preJudgeMode === 'designate' &&
        effectiveDesignateCheck?.status !== 'valid'
      ) {
        showToast(t('raceDesignateNeedsReselect'));
        setSending(false);
        return;
      }
      const effectiveDesignateStrategy =
        effectiveDesignateCheck?.status === 'valid' ? effectiveDesignateCheck.strategy : undefined;
      let contextRecipe =
        hasSeedHistory || !withContext || seedMode === 'conversation'
          ? buildRaceContextRecipe(seedItems, withContext, seedMode, { assistantPolicy })
          : undefined;
      if (contextRecipe && launch.critiqueSourceMessageId && launch.hasSourcePlan && seedMessages.length > 0) {
        const msgIdx = seedMessages.findIndex((m) => m.id === launch.critiqueSourceMessageId);
        if (msgIdx > 0) {
          for (let j = msgIdx - 1; j >= 0; j--) {
            if (seedMessages[j]!.kind === 'user') {
              const turnUserId = seedMessages[j]!.id;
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
      const result = await fireRace({
        parentSessionId: sessionId,
        prompt: promptText,
        roles: payloadRoles,
        racerC: launch.showRacerCToggle ? racerC : false,
        auditRoleBindings,
        maxRepairRounds: launch.showRepairBudgetSection ? maxRepairRounds : 0,
        preJudgeMode: launch.showPreJudgeSection ? preJudgeMode : 'off',
        designateStrategy: effectiveDesignateStrategy,
        designateComment: launch.showPreJudgeSection && preJudgeMode === 'designate' && designateComment.trim() ? designateComment.trim() : undefined,
        images: images.map((im) => ({ mime: im.mime, dataBase64: im.dataBase64 })),
        // 文档走独立字段（服务端与旧 images 合并后统一校验落盘；空数组不下发）。
        documents: docs.length > 0 ? draftDocumentsToPayload(docs) : undefined,
        // 摘要载荷：宿主消息在手上时**总是**带上（关掉 = 空串，服务端以参数存在
        // 为准，不回落自动生成）；手里没有消息时才缺席，交服务端按同口径兜底。
        contextSeed: hasSeedHistory ? (withContext ? serializeContextSeed(seedItems, locale, seedMode) : '') : undefined,
        contextRecipe,
        ...createExtras,
      });
      submittedSuccessRef.current = true;
      clearRaceFireDraft(activeSessionIdRef.current || sessionId);
      onClose();
      showToast(t('raceFireSuccess'));
      // 发起成功直达赛马页（投影已就地入 store，页面立即可渲染）。
      if (result) location.hash = `race/${result.raceId}`;
    } catch (err) {
      if (isRaceHostConflictError(err)) {
        showToast(t('raceHostActiveConflictToast'));
      } else {
        const reason = err instanceof Error ? err.message : '';
        showToast(reason.includes('attachment') ? attachmentSendErrorMessage(reason) : (err instanceof Error ? err.message : t('raceFireError')));
      }
    } finally {
      setSending(false);
    }
  };

  /** 本场实际收件人（按选手 C / AI 初审动态推导），摘录编辑器据此渲染说明。 */
  const seedRecipients = seedReceiverRoles({
    racerC: launch.showRacerCToggle && racerC,
    preJudge: launch.showPreJudgeSection && (preJudgeMode === 'suggest' || preJudgeMode === 'auto'),
  });

  const plannerRoles = visibleNonAuditorRoles.filter((r) => r === 'racerA' || r === 'racerB' || r === 'racerC');
  const hasJudgeRole = visibleNonAuditorRoles.includes('judge');
  const hasBuilderRole = visibleNonAuditorRoles.includes('builder');
  const showPlanSection = plannerRoles.length > 0 || launch.showRacerCToggle;
  const showReviewJudgeSection = launch.showPreJudgeSection || hasJudgeRole;
  const showBuildAuditSection = hasBuilderRole || launch.showAuditorSection || launch.showRepairBudgetSection;
  const sourcePlanLabel =
    launch.mode === 'build_audit' ? t('raceSourcePlanBuildLabel') : t('raceSourcePlanCritiqueLabel');

  // 提炼器身份锚点：优先使用服务端快照（running/done 真值），idle 预展宿主引擎/模型 + 同口径降档思考档
  const distillSnapshot = distill.snapshot;
  const distillTargetEngine = distillSnapshot?.engine ?? hostSession?.engine;
  const distillTargetModelId = distillSnapshot?.engine ? distillSnapshot.modelId : hostSession?.modelId;
  const distillRunningMeta = useMemo(() => {
    if (!distillTargetEngine) return undefined;
    const modelState = deriveEngineTargetModel({
      engine: distillTargetEngine,
      target: distillTargetModelId ? { modelId: distillTargetModelId } : undefined,
      catalog,
      locale,
    });
    const label = distillTargetModelId ? modelState.modelShortText || distillTargetModelId : undefined;
    let effort: string | undefined;
    if (distillSnapshot?.engine) {
      effort = distillSnapshot.effort?.trim() || undefined;
    } else {
      const supported = modelState.efforts.map((o) => o.value);
      effort = supported.length > 0 ? stepDownEffort(supported, hostSession?.effort) : undefined;
    }
    return {
      engine: distillTargetEngine as import('@shared/types').EngineId,
      ...(label ? { modelLabel: label } : {}),
      ...(effort ? { effortLabel: effortLabel(effort) } : {}),
    };
  }, [
    distillTargetEngine,
    distillTargetModelId,
    distillSnapshot?.engine,
    distillSnapshot?.effort,
    hostSession?.effort,
    catalog,
    locale,
  ]);
  const distillRunning = distill.status === 'running';
  const distillShowTrigger = !launch.hasSourcePlan && checkedTurnIds.length > 0;
  const distillSlotVisible =
    Boolean(sessionId) &&
    (Boolean(distill.pendingOffer) ||
      distill.status === 'running' ||
      distill.status === 'done' ||
      distill.status === 'error' ||
      distill.status === 'contaminated' ||
      distillShowTrigger);
  /** 全部提炼状态统一提升到含语音按钮的外层工具容器正下方（右缘与主输入框齐平、零挤窄换行）。 */
  const distillReceiptNode = sessionId ? (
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
      disabled={sending || sttActive || isVoiceBusy()}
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
  ) : null;

  return (
    <>
      <Sheet
        open={open}
        onClose={sending ? () => undefined : onClose}
        dock
        fullHeight
        dismissable={!sending && !rolePickerOpen && !strategyOpen && !auditManagerOpen}
        cardClassName="h-[100dvh] flex flex-col"
      >
        <EngineCatalogDegradedNotice
          catalog={catalog}
          engineIds={degradedEngineIds}
          onRetry={refreshEngineSettingsCatalog}
          loading={catalogLoading}
          failed={catalogError}
        />
        <div
          className="flex shrink-0 items-center justify-between px-4 py-3 select-none z-10"
          style={{
            background: 'color-mix(in srgb, var(--bg) 88%, transparent)',
            backdropFilter: 'blur(20px)',
            WebkitBackdropFilter: 'blur(20px)',
          }}
        >
          <span className="inline-flex items-center gap-2 text-[16px] font-semibold tracking-tight" style={{ color: 'var(--ink)' }}>
            <RaceHorse size={18} className="shrink-0 text-accent" />
            <span>{t('raceFireTitle')}</span>
          </span>
          <div className="flex shrink-0 items-center gap-1">
            {promptExpanded && (
              <button
                type="button"
                onPointerDown={(e) => e.preventDefault()}
                onClick={() => {
                  haptics.impact('light');
                  setPromptExpanded(false);
                }}
                className="inline-flex h-7 items-center rounded-full bg-bg-panel/85 px-2.5 text-[11.5px] font-medium text-ink-soft transition active:scale-95 active:bg-bg-hover active:text-ink"
              >
                {t('collapse')}
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              disabled={sending}
              className="flex h-8 w-8 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink disabled:pointer-events-none"
              aria-label={t('close')}
            >
              <X size={17} />
            </button>
          </div>
        </div>
          <div
            className={
              promptExpanded
                ? 'relative flex min-h-0 flex-1 flex-col overflow-hidden px-4 pb-3 pt-1'
                : 'relative min-h-0 flex-1 overflow-y-auto px-4 pb-3 pt-1'
            }
          >
          {sheetLoading ? (
            <div className="flex h-full min-h-[360px] flex-col items-center justify-center gap-2">
              <div className="hero-in">
                <BrandHero size={56} />
              </div>
              <span className="hero-in text-[12px]" style={{ color: 'var(--ink-faint)', animationDelay: '120ms' }}>
                {t('loading')}
              </span>
            </div>
          ) : (
            <>
          <div className={promptExpanded ? 'hidden' : undefined}>
          {/* 4 档工作流模式选择器 */}
          <div className="mb-3">
            <Segmented
              fullWidth
              className="w-full"
              value={launch.mode}
              options={[
                { id: 'full', label: t('raceModeFull') },
                { id: 'plan_only', label: t('raceModePlanOnly') },
                { id: 'build_audit', label: t('raceModeBuildAudit') },
                { id: 'audit_repair', label: t('raceModeAuditRepair') },
              ]}
              onChange={(id) => {
                configCustomizedRef.current = true;
                launch.setMode(id as RaceWorkflowMode);
              }}
            />
            <p className="mt-1 px-0.5 text-[11px]" style={{ color: 'var(--ink-faint)' }}>
              {t(
                launch.mode === 'plan_only'
                  ? 'raceModeHintPlanOnly'
                  : launch.mode === 'build_audit'
                    ? 'raceModeHintBuildAudit'
                    : launch.mode === 'audit_repair'
                      ? 'raceModeHintAuditRepair'
                      : 'raceModeHintFull',
              )}
            </p>
          </div>
          </div>

          {/* 一体化输入卡：正文 + 底部合一工具条（图片 / 文件 / 提示词 / 放大 / 提炼需求胶囊 / 语音）；放大态占满主体高 */}
          <div
            data-race-prompt-card=""
            className={`relative rounded-2xl ${promptExpanded ? 'flex min-h-0 flex-1 flex-col' : ''}`}
            style={{ border: '1px solid var(--line)', background: 'var(--bg-input)' }}
          >
            <VoiceInputOverlay
              active={sttActive}
              ready={sttReady}
              interimText={sttLiveText}
              volume={sttVolume}
              onComplete={stopVoiceInput}
            />
            <textarea
              ref={promptInputRef}
              value={prompt}
              onChange={(e) => {
                distill.handlePromptChange(e.target.value);
                recordSelection(e.currentTarget);
              }}
              onCompositionStart={distill.onCompositionStart}
              onCompositionEnd={(e) => distill.onCompositionEnd(e.currentTarget.value)}
              onSelect={(e) => recordSelection(e.currentTarget)}
              onClick={(e) => recordSelection(e.currentTarget)}
              onKeyUp={(e) => recordSelection(e.currentTarget)}
              rows={3}
              placeholder={
                launch.mode === 'plan_only'
                  ? t('racePromptPlaceholderPlanOnly')
                  : launch.mode === 'build_audit'
                    ? t('racePromptPlaceholderBuildAudit')
                    : launch.mode === 'audit_repair'
                      ? t('racePromptPlaceholderAuditRepair')
                      : t('raceFirePromptPlaceholder')
              }
              className={`no-scrollbar w-full resize-none overflow-y-auto bg-transparent px-3.5 pb-1.5 pt-3 text-[13.5px] leading-relaxed outline-none ${
                promptExpanded ? 'min-h-0 flex-1' : 'min-h-[78px] max-h-[168px]'
              }`}
              style={{ color: 'var(--ink)' }}
            />
            {/* 附件预览条（紧贴输入框内） */}
            {(images.length > 0 || docs.length > 0) && (
              <div className="space-y-1.5 px-3 pb-1">
                {images.length > 0 && (
                  <div className="flex gap-1.5 overflow-x-auto py-0.5 no-scrollbar">
                    {images.map((im) => (
                      <div key={im.previewUrl} className="relative shrink-0 pt-1.5 pr-1.5">
                        <img src={im.previewUrl} alt="" className="h-14 w-14 rounded-lg object-cover" style={{ border: '1px solid var(--line)' }} />
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            if (im.previewUrl.startsWith('blob:')) {
                              try { URL.revokeObjectURL(im.previewUrl); } catch { /* ignore */ }
                            }
                            setImages((list) => list.filter((x) => x.previewUrl !== im.previewUrl));
                          }}
                          className="absolute right-0 top-0 flex h-4 w-4 items-center justify-center rounded-full text-white shadow-sm transition active:scale-90"
                          style={{ background: 'var(--err)' }}
                          aria-label={t('removeImage')}
                        >
                          <X size={10} strokeWidth={2.5} />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
                {docs.length > 0 && (
                  <div className="flex gap-1.5 overflow-x-auto py-0.5 no-scrollbar">
                    {docs.map((doc) => (
                      <AttachmentChip
                        key={doc.key}
                        name={doc.name}
                        mime={doc.mime}
                        size={doc.size}
                        compact
                        onRemove={() => setDocs((prev) => prev.filter((item) => item.key !== doc.key))}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}
            <div className={`flex items-center justify-between gap-1 px-2 pt-1 ${distillSlotVisible ? 'pb-1.5' : 'pb-2'}`}>
              <div className="flex min-w-0 flex-wrap items-center gap-0.5">
                <button
                  type="button"
                  onClick={() => triggerImagePicker(fileRef.current)}
                  aria-label={t('raceFireAddImage')}
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-soft transition active:scale-90 active:bg-bg-hover active:text-ink"
                >
                  <ImagePlus size={15} />
                </button>
                <button
                  type="button"
                  onClick={() => triggerDocumentPicker(docRef.current)}
                  aria-label={t('raceFireAddFile')}
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-soft transition active:scale-90 active:bg-bg-hover active:text-ink"
                >
                  <Paperclip size={15} />
                </button>
                <PromptTextInsertButton
                  value={prompt}
                  targetRef={promptInputRef}
                  onChange={distill.handlePromptChange}
                  onToast={showToast}
                  disabled={sending || sttActive || isVoiceBusy()}
                />
                <MobileComposerBarExpandButton
                  isOverThreeLines
                  expanded={promptExpanded}
                  visible
                  onToggle={() => setPromptExpanded((v) => !v)}
                />
              </div>
              {settings?.stt?.enabled !== false && (
                <button
                  type="button"
                  onClick={toggleVoiceInput}
                  aria-label={sttActive ? t('voiceTapToStop') : t('sttTitle')}
                  aria-pressed={sttActive}
                  className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition-all duration-150 active:scale-90 ${
                    sttActive ? 'voice-recording-active text-white' : 'bg-bg-hover/85 text-ink-soft'
                  }`}
                  style={{
                    background: sttActive ? 'var(--err)' : undefined,
                    boxShadow: sttActive ? '0 0 12px rgba(220, 38, 38, 0.4)' : 'none',
                  }}
                >
                  {sttActive ? <Square size={11} fill="currentColor" /> : <Mic size={14} />}
                </button>
              )}
            </div>
            {/* 提炼需求满宽状态条：统一提升到含语音按钮的外层工具容器正下方，右缘与主输入框齐平 */}
            {distillSlotVisible && (
              <div
                className="px-2 pb-2"
                data-testid={distillRunning ? 'mobile-race-distill-running-slot' : 'mobile-race-distill-slot'}
              >
                {distillReceiptNode}
              </div>
            )}
            {/* 隐藏选择器统一走共享 HiddenAttachmentInput（契约 202 / 358） */}
            <HiddenAttachmentInput
              inputRef={fileRef}
              accept="image/*"
              onFiles={(files) => addImageFiles(files, images, setImages, showToast, { limit: raceImageLimit, byteLimit: RACE_IMAGE_BASE64_MAX })}
            />
            <HiddenAttachmentInput
              inputRef={docRef}
              accept={DRAFT_DOCUMENT_ACCEPT}
              onFiles={(files) =>
                addDocumentFiles(files, docs, setDocs, showToast, {
                  imageTarget: { images, setImages, limit: raceImageLimit, byteLimit: RACE_IMAGE_BASE64_MAX },
                })
              }
            />
          </div>

          <div className={promptExpanded ? 'hidden' : undefined}>
          {cloneSource && (
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 px-0.5 text-[11px]" style={{ color: 'var(--ink-faint)' }}>
              <span>{t('raceClonePrefillHint')}</span>
              {cloneSource.prompt.trim() && prompt !== cloneSource.prompt && (
                <button
                  type="button"
                  onClick={() => {
                    distill.invalidateAnchor();
                    setPrompt(cloneSource.prompt);
                  }}
                  className="inline-flex items-center gap-1 rounded-full bg-bg-panel/80 px-2.5 py-0.5 text-[11px] font-medium text-ink-soft transition active:scale-95"
                >
                  <CopyPlus size={11} />
                  <span>{t('raceCloneFillLastPrompt')}</span>
                </button>
              )}
            </div>
          )}

          {/* 独立可选方案区（无左侧黄条，空态收成单行入口） */}
          {launch.showSourcePlanInput && (
            <div className="mt-2.5 space-y-1.5">
              {launch.hasSourcePlan ? (
                <RaceSourcePlanBar
                  label={sourcePlanLabel}
                  summary={`${launch.sourcePlan.trim().slice(0, 40)}${launch.sourcePlan.trim().length > 40 ? '…' : ''}`}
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
                  data-testid="mobile-race-fire-source-plan-toggle"
                  onClick={() => setSourcePlanExpanded(true)}
                  className="flex h-10 w-full items-center gap-2 rounded-2xl bg-bg-panel/75 px-3 text-left text-[12px] text-ink-soft transition active:bg-bg-hover"
                >
                  <FileText size={14} className="shrink-0 text-ink-faint" />
                  <span className="min-w-0 flex-1 truncate">{sourcePlanLabel}</span>
                  <span className="shrink-0 text-[11px] text-ink-faint">+ {t('raceSourcePlanPasteBtn')}</span>
                </button>
              ) : null}
              {sourcePlanExpanded && (
                <div className="overflow-hidden rounded-2xl bg-bg-panel/75">
                  {!launch.hasSourcePlan && (
                    <div className="flex items-center justify-between gap-2 px-3 pt-2 text-[11.5px] text-ink-soft">
                      <span className="truncate font-medium">{sourcePlanLabel}</span>
                      <button
                        type="button"
                        onClick={() => setSourcePlanExpanded(false)}
                        className="shrink-0 text-[11px] text-ink-faint"
                      >
                        {t('raceSourcePlanCollapse')}
                      </button>
                    </div>
                  )}
                  <textarea
                    data-testid="mobile-race-fire-source-plan"
                    value={launch.sourcePlan}
                    onChange={(e) => launch.setSourcePlan(e.target.value)}
                    rows={4}
                    placeholder={
                      launch.mode === 'build_audit'
                        ? t('raceSourcePlanBuildPlaceholder')
                        : t('raceSourcePlanPlaceholder')
                    }
                    className="no-scrollbar w-full resize-none bg-transparent px-3 py-2 font-mono text-[12px] leading-relaxed text-ink outline-none placeholder:text-ink-faint"
                  />
                </div>
              )}
            </div>
          )}

          {/* 摘录：全 4 模式按需展示 */}
          <MobileContextSeedEditor
            items={seedItems}
            enabled={withContext}
            open={open}
            mode={seedMode}
            recipients={
              launch.participatesInPlanning
                ? seedRecipients
                : (['builder', ...auditorCtrl.slots.map((s) => s.role)] as import('@shared/race').RaceRole[])
            }
            lang={locale}
            historyIncomplete={historyIncomplete}
            onToggleEnabled={setWithContext}
            onModeChange={setSeedMode}
            onToggle={handleToggleSeed}
            onEdit={handleEditSeed}
            onToggleAll={handleToggleAllSeeds}
            onToggleAssistant={handleToggleSeedAssistant}
            defaultIsolatedCount={defaultIsolatedCount}
            onIncludeAllAssistant={handleIncludeAllAssistant}
            onStartDistill={sessionId && !launch.hasSourcePlan ? () => void distill.startDistill() : undefined}
            distillBusy={distill.status === 'running'}
          />

          {/* 阶段 1：规划竞速（单行四列，去行间线） */}
          {showPlanSection && (
          <div className="mt-3.5">
            <div className="mb-1.5 flex items-center justify-between px-1">
              <span className="text-[11px] font-semibold tracking-wide text-ink-faint">
                {t('raceStagePlanGroup')}
              </span>
              {launch.showRacerCToggle && (
                <div className="flex items-center gap-2 text-[11.5px] text-ink-soft">
                  <span>{t('raceRacerCShortToggle')}</span>
                  <Toggle
                    checked={racerC}
                    ariaLabel={t('raceFireRacerC')}
                    onChange={(next) => {
                      configCustomizedRef.current = true;
                      setRacerC(next);
                    }}
                  />
                </div>
              )}
            </div>
            {plannerRoles.length > 0 && (
              <RaceRoleConfigList
                noDividers
                roles={plannerRoles}
                values={roles}
                engines={engines}
                catalog={catalog}
                engineDefaults={settings?.engineDefaults}
                allowEmptyDefault={false}
                showAgentPreset
                active={open && !auditManagerOpen}
                onPickerOpenChange={setRolePickerOpen}
                onChangeRole={(role, patch) => {
                  configCustomizedRef.current = true;
                  setRoles((prev) => ({ ...prev, [role]: { ...prev[role], ...(patch as Partial<RemoteRaceRoleConfig>) } }));
                }}
              />
            )}
          </div>
          )}

          {/* 阶段 2：初审与定稿（AI 初审与采纳策略紧邻在裁判前，一体化分组卡） */}
          {showReviewJudgeSection && (
          <div className="mt-3.5">
            <div className="mb-1.5 px-1 text-[11px] font-semibold tracking-wide text-ink-faint">
              {t('raceStageJudgeGroup')}
            </div>
            <div className="overflow-hidden rounded-2xl bg-bg-panel/75">
              {launch.showPreJudgeSection && (
                <div className="space-y-2 px-3 py-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="shrink-0 text-[12px] text-ink-soft">{t('raceFirePreJudgeLabel')}</span>
                    <Segmented
                      size="sm"
                      value={preJudgeMode}
                      options={(['off', 'suggest', 'designate', 'auto'] as RemoteRacePreJudgeMode[]).map((mode) => ({
                        id: mode,
                        label: t(`raceFirePreJudge${mode[0].toUpperCase()}${mode.slice(1)}` as never),
                      }))}
                      onChange={(mode) => {
                        configCustomizedRef.current = true;
                        const nextMode = mode as RemoteRacePreJudgeMode;
                        setPreJudgeMode(nextMode);
                        if (nextMode === 'designate') {
                          setDesignateStrategy((cur) => {
                            const check = launch.convergeDesignateStrategy(
                              (cur || undefined) as import('@shared/race').RaceAdoptStrategy | undefined,
                            );
                            return check.status === 'valid' ? check.strategy : '';
                          });
                        }
                      }}
                    />
                  </div>
                  {(preJudgeMode === 'suggest' || preJudgeMode === 'auto') && (
                    <div className="-mx-3">
                      <RaceRoleConfigList
                        embedded
                        noDividers
                        roles={['preJudge']}
                        values={roles}
                        engines={engines}
                        catalog={catalog}
                        engineDefaults={settings?.engineDefaults}
                        allowEmptyDefault={false}
                        showAgentPreset
                        active={open}
                        onPickerOpenChange={setRolePickerOpen}
                        onChangeRole={(role, patch) => {
                          configCustomizedRef.current = true;
                          setRoles((prev) => ({ ...prev, [role]: { ...prev[role], ...(patch as Partial<RemoteRaceRoleConfig>) } }));
                        }}
                      />
                    </div>
                  )}
                  {preJudgeMode === 'designate' && (
                    <div className="space-y-2">
                      <button
                        type="button"
                        onClick={() => setStrategyOpen(true)}
                        className="flex w-full items-center justify-between gap-2 py-0.5 text-[12px] transition active:opacity-70"
                        style={{ color: 'var(--ink-soft)' }}
                      >
                        <span className="shrink-0">{t('raceFireDesignateStrategy')}</span>
                        <span className="inline-flex min-w-0 items-center gap-0.5 font-normal">
                          <span
                            className="truncate"
                            style={{ color: validDesignateStrategy ? 'var(--ink)' : 'var(--warn)' }}
                          >
                            {validDesignateStrategy
                              ? (adoptOptions.find((o) => o.value === validDesignateStrategy)?.label ?? validDesignateStrategy)
                              : t('raceDesignateNeedsReselect')}
                          </span>
                          <ChevronDown size={12} className="shrink-0 text-ink-faint" />
                        </span>
                      </button>
                      <textarea
                        value={designateComment}
                        onChange={(e) => setDesignateComment(e.target.value)}
                        rows={1}
                        placeholder={t('raceFireDesignateCommentPlaceholder')}
                        className="no-scrollbar min-h-[34px] w-full resize-none rounded-xl bg-bg-input/65 px-3 py-2 text-[12px] text-ink outline-none transition placeholder:text-ink-faint focus:ring-1 focus:ring-accent/40"
                      />
                    </div>
                  )}
                </div>
              )}
              {hasJudgeRole && (
                <div style={launch.showPreJudgeSection ? { borderTop: '1px solid color-mix(in srgb, var(--line) 40%, transparent)' } : undefined}>
                  <RaceRoleConfigList
                    embedded
                    noDividers
                    roles={['judge']}
                    values={roles}
                    engines={engines}
                    catalog={catalog}
                    engineDefaults={settings?.engineDefaults}
                    allowEmptyDefault={false}
                    showAgentPreset
                    active={open && !auditManagerOpen}
                    onPickerOpenChange={setRolePickerOpen}
                    onChangeRole={(role, patch) => {
                      configCustomizedRef.current = true;
                      setRoles((prev) => ({ ...prev, [role]: { ...prev[role], ...(patch as Partial<RemoteRaceRoleConfig>) } }));
                    }}
                  />
                </div>
              )}
            </div>
          </div>
          )}

          {/* 阶段 3：执行与审计（单行四列直显职责名、无灰胶囊、无黄字、底部完整 6 字「最大修复轮次」） */}
          {showBuildAuditSection && (
          <div className="mt-3.5">
            <div className="mb-1.5 flex items-center justify-between gap-2 px-1">
              <span className="text-[11px] font-semibold tracking-wide text-ink-faint">
                {t('raceStageBuildAuditGroup')}
              </span>
              {launch.showAuditorSection && (
                <div className="flex shrink-0 items-center gap-2">
                  <div className="flex items-center gap-1.5">
                    <span className="text-[11px] text-ink-faint">{t('raceAuditorGroupShort')}</span>
                    <Segmented
                      size="sm"
                      value={String(auditorCtrl.count)}
                      options={[1, 2, 3].map((n) => ({
                        id: String(n),
                        label: t('raceAuditorCountOption', { n }),
                      }))}
                      onChange={(id) => {
                        configCustomizedRef.current = true;
                        auditorCtrl.setCount(Number(id) as 1 | 2 | 3);
                      }}
                    />
                  </div>
                  <button
                    type="button"
                    data-mobile-fire-manage-audit-roles=""
                    onClick={() => setAuditManagerOpen(true)}
                    className="inline-flex items-center gap-0.5 text-[11px] text-ink-soft transition active:opacity-70"
                  >
                    <span>{t('raceAuditorManagePresets')}</span>
                    <ChevronRight size={12} />
                  </button>
                </div>
              )}
            </div>
            <div className="overflow-hidden rounded-2xl bg-bg-panel/75">
              {(hasBuilderRole || launch.showAuditorSection) && (
                <RaceRoleConfigList
                  embedded
                  noDividers
                  inlineAuditRole={launch.showAuditorSection}
                  roles={[
                    ...(hasBuilderRole ? (['builder'] as RemoteRaceRole[]) : []),
                    ...(launch.showAuditorSection ? auditorCtrl.slots.map((s) => s.role) : []),
                  ]}
                  values={launch.showAuditorSection ? { ...roles, ...auditorSlotValues } : roles}
                  engines={engines}
                  catalog={catalog}
                  engineDefaults={settings?.engineDefaults}
                  allowEmptyDefault={false}
                  showAgentPreset
                  active={open && !auditManagerOpen}
                  roleLabelOverrides={launch.showAuditorSection ? auditorLabelOverrides : undefined}
                  auditRolePicker={launch.showAuditorSection ? auditRolePickers : undefined}
                  onPickerOpenChange={setRolePickerOpen}
                  onChangeRole={(role, patch) => {
                    if (role === 'builder') {
                      setRoles((prev) => ({
                        ...prev,
                        [role]: { ...prev[role], ...(patch as Partial<RemoteRaceRoleConfig>) },
                      }));
                      return;
                    }
                    const slot = auditorCtrl.slots.find((s) => s.role === role);
                    if (!slot) return;
                    const nextEngine = (patch.engine ?? slot.engine) as import('@shared/types').EngineId;
                    const nextModelId =
                      patch.modelId !== undefined ? patch.modelId : nextEngine === slot.engine ? slot.modelId : '';
                    const nextEffort =
                      patch.effort !== undefined ? patch.effort : nextEngine === slot.engine ? slot.effort : '';
                    configCustomizedRef.current = true;
                    auditorCtrl.patchConfig(role as AuditorRole, {
                      engine: nextEngine,
                      modelId: nextModelId,
                      effort: nextEffort,
                    });
                  }}
                />
              )}
              {incompleteAuditorPreset && (
                <div
                  data-mobile-fire-audit-incomplete=""
                  className="mx-3 mb-2 flex items-center justify-between gap-2 rounded-xl bg-warn/10 px-3 py-2 text-[11.5px] text-warn"
                >
                  <span className="min-w-0 truncate">
                    {t('raceAuditRoleLaunchIncompleteHint', {
                      name: incompleteAuditorPreset.name.trim() || t('raceAuditRoleUnnamed'),
                    })}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      haptics.impact('light');
                      setAuditManagerTargetId(incompleteAuditorPreset.id);
                      setAuditManagerOpen(true);
                    }}
                    className="shrink-0 whitespace-nowrap rounded-lg bg-bg/75 px-2 py-1 text-[11px] font-medium text-warn transition active:scale-95"
                  >
                    {t('raceAuditRoleGoComplete')}
                  </button>
                </div>
              )}
              {launch.showRepairBudgetSection && (
                <div
                  className="flex items-center justify-between gap-2 px-3 py-2"
                  style={
                    hasBuilderRole || launch.showAuditorSection
                      ? { borderTop: '1px solid color-mix(in srgb, var(--line) 40%, transparent)' }
                      : undefined
                  }
                >
                  <span className="text-[12px] text-ink-soft">{t('raceRepairBudgetLabel')}</span>
                  <RaceRepairRoundStepper
                    options={RACE_MAX_REPAIR_OPTIONS}
                    value={maxRepairRounds}
                    onChange={(rounds) => {
                      configCustomizedRef.current = true;
                      setMaxRepairRounds(sanitizeRaceMaxRepairRounds(rounds));
                    }}
                    ariaLabel={t('raceRepairBudgetLabel')}
                    formatValue={(rounds) => t('raceRepairRoundOption', { n: rounds })}
                  />
                </div>
              )}
            </div>
          </div>
          )}

          <div className="mt-3 px-1 text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
            · {t('raceFireAutoTrust')}
          </div>
          </div>
            </>
          )}
        </div>

        <div
          className="shrink-0 px-4 pb-3.5 pt-2"
          style={{
            background: 'color-mix(in srgb, var(--bg) 88%, transparent)',
            backdropFilter: 'blur(20px)',
            WebkitBackdropFilter: 'blur(20px)',
          }}
        >
          {(readiness.reason === 'confirm_generic_audit_only' || (auditGenericDefectOnly && launch.mode === 'audit_repair' && !prompt.trim() && checkedTurnIds.length === 0 && Boolean(hostChanges?.ready && hostChanges?.hasChanges))) && (
            <label className="mb-2 flex cursor-pointer items-center gap-2 rounded-xl bg-warn/10 px-3 py-2 text-[11.5px] text-ink-soft">
              <input
                type="checkbox"
                checked={auditGenericDefectOnly}
                onChange={(e) => setAuditGenericDefectOnly(e.target.checked)}
                className="h-3.5 w-3.5 shrink-0 accent-[var(--accent)]"
              />
              <span>{t('raceAuditGenericConfirm')}</span>
            </label>
          )}
          <button
            type="button"
            disabled={!canFire}
            onClick={() => void submit()}
            className={`flex h-10 w-full items-center justify-center gap-1.5 rounded-xl text-[13.5px] font-semibold transition active:scale-[0.99] ${
              canFire ? 'bg-accent text-white shadow-sm' : 'bg-bg-panel text-ink-faint'
            }`}
          >
            {!sheetLoading && !sending && <Flag size={13} />}
            <span>{sheetLoading ? t('loading') : sending ? t('raceFireFiring') : t('raceFireSubmit')}</span>
          </button>
        </div>
      </Sheet>

      {/* designate 策略选择器 */}
      <SelectSheet
        open={strategyOpen}
        onClose={() => setStrategyOpen(false)}
        title={t('raceFireDesignateStrategy')}
        value={(validDesignateStrategy ?? '') as RemoteRaceAdoptStrategy}
        options={adoptOptions}
        onChange={(v) => {
          configCustomizedRef.current = true;
          setDesignateStrategy(v);
        }}
      />

      <MobileAuditRoleManagerSheet
        open={open && auditManagerOpen}
        onClose={() => {
          setAuditManagerOpen(false);
          setAuditManagerTargetId(null);
        }}
        rawPresets={rawAuditPresets}
        lang={locale}
        engines={engines}
        catalog={catalog}
        engineDefaults={settings?.engineDefaults}
        initialPresetId={auditManagerTargetId}
        onCommit={(patch) => {
          void updateSettings({ race: patch }).then(() => refreshRaceDefaults());
        }}
      />
    </>
  );
}
