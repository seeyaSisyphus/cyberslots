/**
 * RaceFireSheet — 手机端发起赛马（简化版 P2）：
 * - 六个角色可选引擎/模型/思考深度（默认来自桌面 settings.race）
 * - 任务附件 = 图片 + 非图片文档：图片复用 addImageFiles（默认 6 张 / ≤5MB；任一
 *   收图选手为 omp 时收口到 5 张），文档走 attachments 服务（不压缩、按共享策略
 *   白名单/张数/体积校验），发令时文档随 race.create 的 attachments 上送
 * - 摘录由手机本机生成（默认 user-only；有助手产出时可切「完整对话脉络」），
 *   服务端仅在参数缺席（老客户端）时按旧口径兜底
 * - 无草稿：每次打开都从默认配置重新初始化，关闭即丢弃
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, CopyPlus, ImagePlus, Mic, Paperclip, Square, X } from 'lucide-react';

import {
  DEFAULT_MAX_REPAIR_ROUNDS,
  RACE_MAX_REPAIR_OPTIONS,
  availableDesignateStrategies,
  normalizeDesignateStrategy,
  sameCwdActiveRaces,
  sanitizeRaceMaxRepairRounds,
  type RaceCwdConflictTarget,
  type RaceMaxRepairRounds,
} from '@shared/race';
import { isRaceHostConflictError } from '@shared/raceM3Ui';
import {
  seedReceiverRoles,
  serializeContextSeed,
} from '@shared/raceSeed';
import { useRaceSeedController } from '@shared-ui/hooks/useRaceSeedController';
import { engineSupportsAgentPreset } from '@shared/engineCapabilities';
import { sanitizeRaceRoleAgentPreset } from '@shared/raceSettings';
import { useLocale, useT } from '../i18n';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { client, useRemoteStore, type DraftDocument, type LocalImage } from '../store/remoteStore';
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
import { RaceRoleConfigList } from './race/RaceRoleConfigList';
import { materializeRoleCatalogDefaults } from './race/raceRoleModel';
import { SelectSheet, type SelectOption } from './SelectSheet';
import { Segmented } from './Segmented';
import { Sheet } from './Sheet';
import { VoiceInputOverlay } from './VoiceInputOverlay';
import { useVoiceInput } from '../hooks/useVoiceInput';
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
  },
};

const ROLE_ORDER: RemoteRaceRole[] = ['racerA', 'racerB', 'racerC', 'judge', 'builder', 'auditor'];
const ALL_ROLES: RemoteRaceRole[] = [...ROLE_ORDER, 'preJudge'];

function roleDefaults(defaults: RemoteRaceDefaults, role: RemoteRaceRole): RemoteRaceRoleConfig {
  const d = role === 'preJudge' ? defaults.roles.preJudge ?? defaults.roles.judge : defaults.roles[role];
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
}: {
  open: boolean;
  onClose: () => void;
  sessionId: string;
  /** 宿主对话已加载消息窗口（消息 / start / gap 同源，缺口用于防止跨轮错配）。 */
  historyWindow?: MessageWindow;
}): JSX.Element | null {
  const t = useT();
  const [locale] = useLocale();
  const raceDefaults = useRemoteStore((s) => s.raceDefaults);
  const cloneSource = useRemoteStore((s) => s.raceFireClone);
  const setRaceFireClone = useRemoteStore((s) => s.setRaceFireClone);
  const races = useRemoteStore((s) => s.races);
  const raceViewModels = useRemoteStore((s) => s.raceViewModels);
  const sessions = useRemoteStore((s) => s.sessions);
  const refreshRaceDefaults = useRemoteStore((s) => s.refreshRaceDefaults);
  const fireRace = useRemoteStore((s) => s.fireRace);
  const showToast = useRemoteStore((s) => s.showToast);
  const settings = useRemoteStore((s) => s.settings);
  const hostCwd = sessions?.find((s) => s.id === sessionId)?.cwd ?? cloneSource?.cwd ?? '';
  const cwdTarget = hostCwd || (cloneSource?.cwdGroupId ? { cwdGroupId: cloneSource.cwdGroupId } : '');
  const raceCandidates: readonly RaceCwdConflictTarget[] =
    Array.isArray(races) && races.length > 0 ? races : Object.values(raceViewModels ?? {});
  const sameCwdRaces = sameCwdActiveRaces(raceCandidates, cwdTarget);

  const wasOpenRef = useRef(false);
  useEffect(() => {
    const wasOpen = wasOpenRef.current;
    wasOpenRef.current = open;
    // 只在打开后关闭时清零：SessionPage 首帧挂载 open=false 会早于父级自动打开效应执行，
    // 直接判断 !open 会在 RacePage -> #session/<host> 跳转时把刚写入的 raceFireClone 抹掉。
    if (wasOpen && !open && cloneSource) {
      setRaceFireClone(null);
    }
  }, [open, cloneSource, setRaceFireClone]);

  const [prompt, setPrompt] = useState('');
  const [roles, setRoles] = useState<Record<RemoteRaceRole, RemoteRaceRoleConfig>>(
      () => Object.fromEntries(ALL_ROLES.map((r) => [r, roleDefaults(FALLBACK_DEFAULTS, r)])) as Record<RemoteRaceRole, RemoteRaceRoleConfig>,
  );
  const [racerC, setRacerC] = useState(false);
  const [preJudgeMode, setPreJudgeMode] = useState<RemoteRacePreJudgeMode>('off');
  const [designateStrategy, setDesignateStrategy] = useState<RemoteRaceAdoptStrategy | ''>('');
  const [designateComment, setDesignateComment] = useState('');
  const [maxRepairRounds, setMaxRepairRounds] = useState<RaceMaxRepairRounds>(DEFAULT_MAX_REPAIR_ROUNDS);
  const [images, setImages] = useState<LocalImage[]>([]);
  /** 非图片任务附件（PDF / Office / 文本 / 代码）：与图片同生命周期，发令后丢弃。 */
  const [docs, setDocs] = useState<DraftDocument[]>([]);
  const [sending, setSending] = useState(false);
  const seedHistory = useMemo(() => raceSeedHistory(historyWindow), [historyWindow]);
  const {
    withContext,
    setWithContext,
    seedItems,
    seedMode,
    setSeedMode,
    onToggleSeedItem: handleToggleSeed,
    onEditSeedItem: handleEditSeed,
    onToggleAllSeedItems: handleToggleAllSeeds,
    onToggleSeedAssistant: handleToggleSeedAssistant,
  } = useRaceSeedController({
    open,
    sourceMessages: seedHistory.messages,
    gapIndex: seedHistory.gapIndex,
    lang: locale,
    prompt,
  });
  const historyIncomplete = seedHistory.incomplete;
  const [rolePickerOpen, setRolePickerOpen] = useState(false);
  const [strategyOpen, setStrategyOpen] = useState(false);
  const [engines, setEngines] = useState<EngineInfo[]>([]);
  const { catalog, loading: catalogLoading, error: catalogError } = useEngineSettingsCatalogState(open);
  const [defaultsApplied, setDefaultsApplied] = useState(false);
  const [loading, setLoading] = useState(true);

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

  // 每次打开：不保存草稿，重置为桌面默认（raceDefaults 尚未拉到时用内置兜底）。
  useEffect(() => {
    if (!open) {
      // 关闭抽屉前先把在途识别（含收尾冲刷窗口）同步结算并中止客户端，杜绝整段丢弃
      resetVoiceInput();
      return;
    }
    const defaults = raceDefaults ?? FALLBACK_DEFAULTS;
    setPrompt('');
    if (cloneSource) {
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
      setDesignateStrategy(
        normalizeDesignateStrategy(cloneSource.designateStrategy, {
          hasRacerC: cloneSource.includeC,
          fallback: 'adoptA',
        }) ?? 'adoptA',
      );
      setDesignateComment(cloneSource.designateComment ?? '');
      setMaxRepairRounds(sanitizeRaceMaxRepairRounds(cloneSource.maxRepairRounds));
    } else {
      setRoles(Object.fromEntries(ALL_ROLES.map((r) => [r, roleDefaults(defaults, r)])) as Record<RemoteRaceRole, RemoteRaceRoleConfig>);
      setRacerC(defaults.enableRacerC);
      setPreJudgeMode(defaults.defaultPreJudgeMode);
      setDesignateStrategy(
        normalizeDesignateStrategy(defaults.defaultDesignateStrategy, {
          hasRacerC: defaults.enableRacerC,
          fallback: 'adoptA',
        }) ?? 'adoptA',
      );
      setDesignateComment('');
      setMaxRepairRounds(sanitizeRaceMaxRepairRounds(defaults.defaultMaxRepairRounds));
    }
    setImages([]);
    setDocs([]);
    setSending(false);
    setRolePickerOpen(false);
    setStrategyOpen(false);
    setDefaultsApplied(Boolean(cloneSource || raceDefaults));
    setLoading(true);
    // 等 defaults / 引擎列表 / 模型目录全部收口后再展示表单，避免选项闪动。
    void Promise.allSettled([
      refreshRaceDefaults(),
      client.call<EngineInfo[]>('engine.listAvailable', {}, 30_000).then((list) => setEngines(Array.isArray(list) ? list : [])).catch(() => undefined),
      client
        .call<RemoteEngineSettingsCatalog>('engine.settingsCatalog', { force: false })
        .then((cat) => setCatalog(cat ?? {}))
        .catch(() => undefined),
    ]).finally(() => setLoading(false));
  }, [open, sessionId, cloneSource]);

  const visibleRoles = useMemo(() => ROLE_ORDER.filter((role) => role !== 'racerC' || racerC), [racerC]);
  const degradedEngineIds = useMemo(
    () => [
      ...visibleRoles,
      ...(preJudgeMode === 'suggest' || preJudgeMode === 'auto' ? ['preJudge' as const] : []),
    ].map((role) => roles[role]?.engine),
    [roles, visibleRoles, preJudgeMode],
  );

  // race.defaults 异步到达后的补种：面板已打开且尚未应用过真实默认时才回填，
  // 不会覆盖用户随后做的选择。
  useEffect(() => {
    if (!open || !raceDefaults || defaultsApplied) return;
    setRoles(Object.fromEntries(ALL_ROLES.map((r) => [r, roleDefaults(raceDefaults, r)])) as Record<RemoteRaceRole, RemoteRaceRoleConfig>);
    setRacerC(raceDefaults.enableRacerC);
    setPreJudgeMode(raceDefaults.defaultPreJudgeMode);
    setDesignateStrategy(
      normalizeDesignateStrategy(raceDefaults.defaultDesignateStrategy, {
        hasRacerC: raceDefaults.enableRacerC,
        fallback: 'adoptA',
      }) ?? 'adoptA',
    );
    setMaxRepairRounds(sanitizeRaceMaxRepairRounds(raceDefaults.defaultMaxRepairRounds));
    setDefaultsApplied(true);
  }, [open, raceDefaults, defaultsApplied]);

  // 目录或引擎默认配置到达后把空模型/思考深度物化为具体快照。
  useEffect(() => {
    if (!open) return;
    setRoles((prev) => materializeRoleCatalogDefaults(prev, catalog, settings?.engineDefaults));
  }, [open, catalog, settings?.engineDefaults]);

  // 系统返回：自包含 LIFO 栈帧（契约 59；子弹层 SelectSheet / EnginePickerSheet 自带独立栈帧）。
  useBackIntercept(open, onClose, { modal: 'race-fire-sheet' });
  useBackIntercept(open && sttActive, stopVoiceInput, { modal: 'race-fire-voice' });

  const adoptOptions = useMemo<SelectOption<RemoteRaceAdoptStrategy>[]>(() => {
    const allowed = new Set(availableDesignateStrategies(racerC));
    return (
      [
        { value: 'adoptA', label: t('raceAdoptAdoptA') },
        { value: 'adoptB', label: t('raceAdoptAdoptB') },
        { value: 'adoptC', label: t('raceAdoptAdoptC') },
        { value: 'preferA', label: t('raceAdoptPreferA') },
        { value: 'preferB', label: t('raceAdoptPreferB') },
        { value: 'preferC', label: t('raceAdoptPreferC') },
      ] as SelectOption<RemoteRaceAdoptStrategy>[]
    ).filter((o) => allowed.has(o.value));
  }, [t, racerC]);

  const imagesReady = images.every((im) => im.dataBase64.length > 0);
  // 赛马图片只随规划回合下发给**选手**（RaceOrchestrator 的 runPreJudge/runTurn 均不带
  // attachments —— 已核源码；racerC 未启用时不算）。任一收图选手为 omp 时按 5 张收口，
  // 其余保持 6 张（与服务端 race.create 的 raceImageLimitForEngines 同源，不引入更严的假闸）。
  const raceReceivers = [
    roles.racerA.engine,
    roles.racerB.engine,
    ...(racerC ? [roles.racerC.engine] : []),
  ];
  const raceImageLimit = raceImageLimitForEngines(raceReceivers);
  const submit = async (): Promise<void> => {
    if (sending || loading || catalogLoading) return;
    let promptText = prompt.trim();
    if (isVoiceBusy()) {
      // 录音中（含收尾冲刷窗口）直接发令：同步结算全部识别文本后组装 payload
      promptText = completeVoiceFinish().trim();
    }
    if (!promptText) {
      showToast(t('raceFireNeedPrompt'));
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
        for (const role of ROLE_ORDER) {
          if (role === 'racerC' && !racerC) continue;
          payloadRoles[role] = roles[role];
        }
        if (preJudgeMode === 'suggest' || preJudgeMode === 'auto') {
          payloadRoles.preJudge = roles.preJudge;
        }
      const hasSeedHistory = raceSeedHistory(historyWindow).messages.length > 0;
      const effectiveDesignateStrategy =
        preJudgeMode === 'designate'
          ? normalizeDesignateStrategy(designateStrategy, { hasRacerC: racerC, fallback: 'adoptA' })
          : undefined;
      const result = await fireRace({
        parentSessionId: sessionId,
        prompt: promptText,
        roles: payloadRoles,
        racerC,
        maxRepairRounds,
        preJudgeMode,
        designateStrategy: effectiveDesignateStrategy,
        designateComment: preJudgeMode === 'designate' && designateComment.trim() ? designateComment.trim() : undefined,
        images: images.map((im) => ({ mime: im.mime, dataBase64: im.dataBase64 })),
        // 文档走独立字段（服务端与旧 images 合并后统一校验落盘；空数组不下发）。
        documents: docs.length > 0 ? draftDocumentsToPayload(docs) : undefined,
        // 摘要载荷：宿主消息在手上时**总是**带上（关掉 = 空串，服务端以参数存在
        // 为准，不回落自动生成）；手里没有消息时才缺席，交服务端按同口径兜底。
        contextSeed: hasSeedHistory ? (withContext ? serializeContextSeed(seedItems, locale, seedMode) : '') : undefined,
        // user-only + 空窗口继续走旧服务端兜底；conversation/none 的选择始终权威。
        contextRecipe: hasSeedHistory || !withContext || seedMode === 'conversation' ? buildRaceContextRecipe(seedItems, withContext, seedMode) : undefined,
      });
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

  /** 本场实际收件人（选手 C / AI 初审按当场配置出现），摘录编辑器据此渲染说明。 */
  const seedRecipients = seedReceiverRoles({ racerC, preJudge: preJudgeMode === 'suggest' || preJudgeMode === 'auto' });

  return (
    <>
      <Sheet
        open={open}
        onClose={sending ? () => undefined : onClose}
        dock
        fullHeight
        dismissable={!sending && !rolePickerOpen && !strategyOpen}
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
          <span className="text-[16px] font-semibold tracking-tight" style={{ color: 'var(--ink)' }}>
            🏇 {t('raceFireTitle')}
          </span>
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
          <div className="relative min-h-0 flex-1 overflow-y-auto px-4 py-3">
          {loading || catalogLoading ? (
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
          {sameCwdRaces.length > 0 && (
            <div
              data-testid="mobile-race-fire-cwd-notice"
              className="mb-3 flex items-start gap-2 rounded-xl px-3 py-2 text-[11.5px]"
              style={{
                border: '1px solid color-mix(in srgb, var(--warn) 40%, transparent)',
                background: 'color-mix(in srgb, var(--warn) 10%, var(--bg-panel))',
                color: 'var(--ink-soft)',
              }}
            >
              <AlertTriangle size={13} className="mt-0.5 shrink-0" style={{ color: 'var(--warn)' }} />
              <span>{t('raceCwdActiveNotice', { n: sameCwdRaces.length })}</span>
            </div>
          )}
          {/* 提示词输入区域 + 语音转写 */}
          <div className="relative">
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
                setPrompt(e.target.value);
                recordSelection(e.currentTarget);
              }}
              onSelect={(e) => recordSelection(e.currentTarget)}
              onClick={(e) => recordSelection(e.currentTarget)}
              onKeyUp={(e) => recordSelection(e.currentTarget)}
              rows={4}
              placeholder={t('raceFirePromptPlaceholder')}
              className="no-scrollbar w-full resize-none rounded-xl px-3 py-2 pr-10 text-[13px] outline-none"
              style={{ border: '1px solid var(--line)', background: 'var(--bg-input)', color: 'var(--ink)' }}
            />
            {settings?.stt?.enabled !== false && (
              <button
                type="button"
                onClick={toggleVoiceInput}
                aria-label={sttActive ? t('voiceTapToStop') : t('sttTitle')}
                aria-pressed={sttActive}
                className={`absolute bottom-2.5 right-2 flex h-7 w-7 items-center justify-center rounded-full transition-all duration-150 active:scale-90 ${
                  sttActive ? 'voice-recording-active text-white' : 'text-ink-soft'
                }`}
                style={{
                  background: sttActive ? 'var(--err)' : 'color-mix(in srgb, var(--bg-panel) 85%, transparent)',
                  boxShadow: sttActive ? '0 0 12px rgba(220, 38, 38, 0.4)' : 'none',
                }}
              >
                {sttActive ? <Square size={11} fill="currentColor" /> : <Mic size={14} />}
              </button>
            )}
          </div>
          <div className="mt-1.5 flex items-center">
            <PromptTextInsertButton
              value={prompt}
              targetRef={promptInputRef}
              onChange={setPrompt}
              onToast={showToast}
              disabled={sending || sttActive || isVoiceBusy()}
            />
          </div>
          {cloneSource && (
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11px]" style={{ color: 'var(--ink-faint)' }}>
              <span>{t('raceClonePrefillHint')}</span>
              {cloneSource.prompt.trim() && prompt !== cloneSource.prompt && (
                <button
                  type="button"
                  onClick={() => setPrompt(cloneSource.prompt)}
                  className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium transition active:scale-95"
                  style={{ border: '1px solid var(--line)', background: 'var(--bg-panel)', color: 'var(--ink-soft)' }}
                >
                  <CopyPlus size={11} />
                  <span>{t('raceCloneFillLastPrompt')}</span>
                </button>
              )}
            </div>
          )}

          {/* 任务附件：图片（压缩 + 收图选手额度）与非图片文档（不压缩，共享策略白名单） */}
          <div className="mt-3">
            <div className="mb-1.5 flex items-center justify-between text-[11.5px]" style={{ color: 'var(--ink-faint)' }}>
              <span>{t('raceFireAttachments')}</span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => triggerImagePicker(fileRef.current)}
                  className="flex items-center gap-1 rounded-md px-2 py-0.5"
                  style={{ color: 'var(--accent)' }}
                >
                  <ImagePlus size={12} /> {t('raceFireAddImage')}
                </button>
                <button
                  type="button"
                  onClick={() => triggerDocumentPicker(docRef.current)}
                  className="flex items-center gap-1 rounded-md px-2 py-0.5"
                  style={{ color: 'var(--accent)' }}
                >
                  <Paperclip size={12} /> {t('raceFireAddFile')}
                </button>
              </div>
            </div>
            {/* 隐藏选择器统一走共享 HiddenAttachmentInput（契约 202：不再手写第二份
                屏幕外 input；相册/文件两通道同一派发纪律，契约 358）。 */}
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
            {images.length > 0 && (
              <div className="flex gap-1.5 overflow-x-auto py-1 no-scrollbar">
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
              <div className="flex gap-1.5 overflow-x-auto py-1 no-scrollbar">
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

          {/* 摘录：携带本对话上下文（逐条勾选 / 就地编辑；有助手产出时可选完整脉络） */}
          <MobileContextSeedEditor
            items={seedItems}
            enabled={withContext}
            open={open}
            mode={seedMode}
            recipients={seedRecipients}
            lang={locale}
            historyIncomplete={historyIncomplete}
            onToggleEnabled={setWithContext}
            onModeChange={setSeedMode}
            onToggle={handleToggleSeed}
            onEdit={handleEditSeed}
            onToggleAll={handleToggleAllSeeds}
            onToggleAssistant={handleToggleSeedAssistant}
          />

          {/* 角色配置 */}
          <div className="mt-3">
            <div className="mb-1.5 flex items-center justify-between">
              <span className="text-[11.5px]" style={{ color: 'var(--ink-faint)' }}>{t('raceFireRoles')}</span>
              <label className="flex items-center gap-1.5 text-[11px]" style={{ color: 'var(--ink-soft)' }}>
                <input
                  type="checkbox"
                  checked={racerC}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setRacerC(checked);
                    if (!checked) {
                      setDesignateStrategy((cur) =>
                        normalizeDesignateStrategy(cur, { hasRacerC: false, fallback: 'adoptA' }) ?? 'adoptA',
                      );
                    }
                  }}
                />
                {t('raceFireRacerC')}
              </label>
            </div>
            <RaceRoleConfigList
              roles={visibleRoles}
              values={roles}
              engines={engines}
              catalog={catalog}
              engineDefaults={settings?.engineDefaults}
              allowEmptyDefault={false}
              showAgentPreset
              active={open}
              onPickerOpenChange={setRolePickerOpen}
              onChangeRole={(role, patch) =>
                setRoles((prev) => ({ ...prev, [role]: { ...prev[role], ...(patch as Partial<RemoteRaceRoleConfig>) } }))
              }
            />
          </div>

          {/* 最大修复轮次 */}
          <div className="mt-3">
            <span className="text-[11.5px]" style={{ color: 'var(--ink-faint)' }}>{t('raceRepairBudgetLabel')}</span>
            <Segmented
              fullWidth
              className="mt-1.5 w-full"
              value={String(maxRepairRounds)}
              options={RACE_MAX_REPAIR_OPTIONS.map((rounds) => ({
                id: String(rounds),
                label: t('raceRepairRoundOption', { n: rounds }),
              }))}
              onChange={(id) => setMaxRepairRounds(Number(id) as RaceMaxRepairRounds)}
            />
          </div>

          {/* AI 初审 */}
          <div className="mt-3">
            <span className="text-[11.5px]" style={{ color: 'var(--ink-faint)' }}>{t('raceFirePreJudgeLabel')}</span>
            <Segmented
              fullWidth
              className="mt-1.5 w-full"
              value={preJudgeMode}
              options={(['off', 'suggest', 'designate', 'auto'] as RemoteRacePreJudgeMode[]).map((mode) => ({
                id: mode,
                label: t(`raceFirePreJudge${mode[0].toUpperCase()}${mode.slice(1)}` as never),
              }))}
              onChange={(mode) => {
                const nextMode = mode as RemoteRacePreJudgeMode;
                setPreJudgeMode(nextMode);
                if (nextMode === 'designate') {
                  setDesignateStrategy((cur) =>
                    normalizeDesignateStrategy(cur, { hasRacerC: racerC, fallback: 'adoptA' }) ?? 'adoptA',
                  );
                }
              }}
            />
            {(preJudgeMode === 'suggest' || preJudgeMode === 'auto') && (
              <div className="mt-2">
                <RaceRoleConfigList
                  roles={['preJudge']}
                  values={roles}
                  engines={engines}
                  catalog={catalog}
                  engineDefaults={settings?.engineDefaults}
                  allowEmptyDefault={false}
                  showAgentPreset
                  active={open}
                  onPickerOpenChange={setRolePickerOpen}
                  onChangeRole={(role, patch) =>
                    setRoles((prev) => ({ ...prev, [role]: { ...prev[role], ...(patch as Partial<RemoteRaceRoleConfig>) } }))
                  }
                />
              </div>
            )}
            {preJudgeMode === 'designate' && (
              <div className="mt-2 space-y-2">
                <button
                  type="button"
                  onClick={() => setStrategyOpen(true)}
                  className="flex w-full items-center justify-between rounded-xl bg-bg-panel/75 px-3 py-2 text-[12px] transition active:bg-bg-hover"
                  style={{ color: 'var(--ink-soft)' }}
                >
                  <span>{t('raceFireDesignateStrategy')}</span>
                  <span className="font-medium" style={{ color: 'var(--ink)' }}>
                    {adoptOptions.find((o) => o.value === designateStrategy)?.label ?? designateStrategy}
                  </span>
                </button>
                <textarea
                  value={designateComment}
                  onChange={(e) => setDesignateComment(e.target.value)}
                  rows={2}
                  placeholder={t('raceFireDesignateCommentPlaceholder')}
                  className="no-scrollbar w-full resize-none rounded-xl bg-bg-panel/75 px-3 py-2 text-[12px] text-ink outline-none transition placeholder:text-ink-faint focus:ring-1 focus:ring-accent/40"
                />
              </div>
            )}
          </div>

          <div className="mt-3 space-y-1 text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
            <div>· {t('raceFireAutoTrust')}</div>
          </div>
            </>
          )}
        </div>

        <div
          className="shrink-0 px-4 pb-3 pt-2"
          style={{
            background: 'color-mix(in srgb, var(--bg) 88%, transparent)',
            backdropFilter: 'blur(20px)',
            WebkitBackdropFilter: 'blur(20px)',
          }}
        >
          <button
            type="button"
              disabled={sending || loading || catalogLoading}
            onClick={() => void submit()}
            className="flex h-9 w-full items-center justify-center rounded-xl text-[13px] font-semibold text-white transition active:scale-[0.99] disabled:opacity-50"
            style={{ background: 'var(--accent)' }}
          >
            {loading || catalogLoading ? t('loading') : sending ? t('raceFireFiring') : t('raceFireSubmit')}
          </button>
        </div>
      </Sheet>

      {/* designate 策略选择器 */}
      <SelectSheet
        open={strategyOpen}
        onClose={() => setStrategyOpen(false)}
        title={t('raceFireDesignateStrategy')}
        value={designateStrategy || 'adoptA'}
        options={adoptOptions}
        onChange={(v) => setDesignateStrategy(v)}
      />
    </>
  );
}
