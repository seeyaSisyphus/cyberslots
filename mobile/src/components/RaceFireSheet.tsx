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
import { ChevronRight, CircleHelp, ImagePlus, Lock, Mic, Paperclip, Square, X } from 'lucide-react';

import {
  buildSeedItems,
  editSeedItemText,
  hasSeedAssistantContext,
  mergeSeedItems,
  reclassifySeedItems,
  seedReceiverRoles,
  serializeContextSeed,
  setAllSeedItemsChecked,
  toggleSeedItem,
  toggleSeedItemAssistant,
  type RaceSeedItem,
  type RaceSeedMode,
} from '@shared/raceSeed';
import { useLocale, useT } from '../i18n';
import { claudeModelLabel } from '@shared/claudeModelLabels';
import { modelDisplayLabel, modelOptionsFromWire } from '@shared/modelCatalog';
import { engineLabel as getEngineLabel, type EngineId } from '@shared/types';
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
import { EngineIcon } from './EngineIcon';
import MobileContextSeedEditor from './MobileContextSeedEditor';
import { Segmented } from './Segmented';
import { SelectSheet, type SelectOption } from './SelectSheet';
import { Sheet } from './Sheet';
import { VoiceInputOverlay } from './VoiceInputOverlay';
import { useVoiceInput } from '../hooks/useVoiceInput';
import type {
  EngineInfo,
  RemoteEngineSettingsCatalog,
  RemoteRaceAdoptStrategy,
  RemoteRaceDefaults,
  RemoteRacePreJudgeMode,
  RemoteRaceRole,
  RemoteRaceRoleConfig,
} from '../rpc/protocol';

import { raceSeedHistory, type MessageWindow } from '../pages/messageWindow';
import { buildRaceContextRecipe } from '@shared/raceContext';

type RoleField = 'engine' | 'model' | 'effort';

const FALLBACK_DEFAULTS: RemoteRaceDefaults = {
  enableRacerC: false,
  defaultPreJudgeMode: 'off',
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
  return {
    engine: d?.engine ?? 'codex',
    modelId: d?.modelId ?? '',
    effort: d?.effort || '',
    ...(role === 'builder' && d?.engine === 'dsh' ? { agentPreset: 'standard' } : {}),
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
  const refreshRaceDefaults = useRemoteStore((s) => s.refreshRaceDefaults);
  const fireRace = useRemoteStore((s) => s.fireRace);
  const showToast = useRemoteStore((s) => s.showToast);
  const settings = useRemoteStore((s) => s.settings);

  const [prompt, setPrompt] = useState('');
  const [roles, setRoles] = useState<Record<RemoteRaceRole, RemoteRaceRoleConfig>>(
      () => Object.fromEntries(ALL_ROLES.map((r) => [r, roleDefaults(FALLBACK_DEFAULTS, r)])) as Record<RemoteRaceRole, RemoteRaceRoleConfig>,
  );
  const [racerC, setRacerC] = useState(false);
  const [preJudgeMode, setPreJudgeMode] = useState<RemoteRacePreJudgeMode>('off');
  const [designateStrategy, setDesignateStrategy] = useState<RemoteRaceAdoptStrategy | ''>('');
  const [designateComment, setDesignateComment] = useState('');
  const [images, setImages] = useState<LocalImage[]>([]);
  /** 非图片任务附件（PDF / Office / 文本 / 代码）：与图片同生命周期，发令后丢弃。 */
  const [docs, setDocs] = useState<DraftDocument[]>([]);
  const [sending, setSending] = useState(false);
  // 摘录「携带本对话上下文」：条目可勾选/编辑，发令时序列化随 race.create 上传。
  const [seedItems, setSeedItems] = useState<RaceSeedItem[]>([]);
  const [withContext, setWithContext] = useState(true);
  /** 摘录模式：仅我的要求（默认，防锚定）/ 完整对话脉络（含助手分析与文件定位）。 */
  const [seedMode, setSeedMode] = useState<RaceSeedMode>('user-only');
  const seedTouched = useRef<Set<string>>(new Set());
  /** 本次打开是否已经建过摘录（区分「首次打开重建」与「打开期间消息更新合并」）。 */
  const seedOpened = useRef(false);
  /** 供消息更新 effect 读取最新任务书，避免把 prompt 放进依赖导致每次输入重扫消息。 */
  const promptRef = useRef('');
  promptRef.current = prompt;
  const [picker, setPicker] = useState<{ role: RemoteRaceRole; field: RoleField } | null>(null);
  // 只读 DSH 附翼的 ⓘ 原因说明展开态（按角色互斥，同一时间最多展开一行）。
  const [presetWhyRole, setPresetWhyRole] = useState<RemoteRaceRole | null>(null);
  const [strategyOpen, setStrategyOpen] = useState(false);
  const [engines, setEngines] = useState<EngineInfo[]>([]);
  const [catalog, setCatalog] = useState<RemoteEngineSettingsCatalog>({});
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
      showToast(message || '语音识别出错');
    },
    // 常驻挂载（只靠 open 控显隐）：会话切换不复位，关闭时由下面的 open 效应结算。
    resetOnSessionChange: false,
    // 停止录音补一次轻触觉（既有行为）。
    hapticOnStop: true,
  });

  // 打开即按宿主对话重建摘录条目（每次发令都是新的一场，手动痕迹与模式清空）。
  useEffect(() => {
    if (!open) return;
    seedTouched.current = new Set();
    setWithContext(true);
    setSeedMode('user-only');
  }, [open]);

  // 摘录条目：首次打开重建；打开期间宿主对话仍在流式完成 / 窗口补拉时，
  // 按消息 ID 合并最新助手素材，保留用户已编辑文本、勾选态与单轮助手开关。
  useEffect(() => {
    if (!open) {
      seedOpened.current = false;
      return;
    }
    // 先捕获本次是否为「更新合并」：updater 可能在后续 render 才执行，
    // 若在 setSeedItems 之后再改 ref，重开时会误走 merge 而沿用上一场编辑。
    const shouldMerge = seedOpened.current;
    const history = raceSeedHistory(historyWindow);
    const fresh = buildSeedItems(history.messages, '', locale, history.gapIndex);
    setSeedItems((prev) => {
      const merged = shouldMerge ? mergeSeedItems(prev, fresh) : fresh;
      return reclassifySeedItems(merged, promptRef.current, seedTouched.current);
    });
    seedOpened.current = true;
  }, [open, historyWindow, locale]);

  const historyIncomplete = raceSeedHistory(historyWindow).incomplete;

  // 助手素材消失时，已选的完整脉络必须退回仅我的要求（同桌面）。
  useEffect(() => {
    if (!open) return;
    if (seedMode === 'conversation' && !hasSeedAssistantContext(seedItems)) setSeedMode('user-only');
  }, [open, seedMode, seedItems]);

  // 任务书变化 → 重算条目分类与默认勾选态（共享实现；用户手动碰过的条目保持不动）。
  useEffect(() => {
    if (!open) return;
    setSeedItems((prev) => reclassifySeedItems(prev, prompt, seedTouched.current));
  }, [open, prompt]);

  const handleToggleSeed = (id: string): void => {
    seedTouched.current.add(id);
    setSeedItems((prev) => toggleSeedItem(prev, id));
  };
  /** 编辑只改摘录条目，绝不回写宿主对话的原消息。 */
  const handleEditSeed = (id: string, text: string): void => {
    seedTouched.current.add(id);
    setSeedItems((prev) => editSeedItemText(prev, id, text));
  };
  const handleToggleAllSeeds = (checked: boolean): void => {
    seedTouched.current = new Set(seedItems.map((it) => it.id));
    setSeedItems((prev) => setAllSeedItemsChecked(prev, checked));
  };
  /** 单轮助手分析开关：只影响 conversation 模式的序列化，不动勾选态。 */
  const handleToggleSeedAssistant = (id: string): void => {
    setSeedItems((prev) => toggleSeedItemAssistant(prev, id));
  };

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
    setRoles(Object.fromEntries(ALL_ROLES.map((r) => [r, roleDefaults(defaults, r)])) as Record<RemoteRaceRole, RemoteRaceRoleConfig>);
    setRacerC(defaults.enableRacerC);
    setPreJudgeMode(defaults.defaultPreJudgeMode);
    setDesignateStrategy(defaults.defaultDesignateStrategy ?? 'adoptA');
    setDesignateComment('');
    setImages([]);
    setDocs([]);
    setSending(false);
    setPicker(null);
    setPresetWhyRole(null);
    setStrategyOpen(false);
    setDefaultsApplied(!!raceDefaults);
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
  }, [open, sessionId]);

  // race.defaults 异步到达后的补种：面板已打开且尚未应用过真实默认时才回填，
  // 不会覆盖用户随后做的选择。
  useEffect(() => {
    if (!open || !raceDefaults || defaultsApplied) return;
    setRoles(Object.fromEntries(ALL_ROLES.map((r) => [r, roleDefaults(raceDefaults, r)])) as Record<RemoteRaceRole, RemoteRaceRoleConfig>);
    setRacerC(raceDefaults.enableRacerC);
    setPreJudgeMode(raceDefaults.defaultPreJudgeMode);
    setDesignateStrategy(raceDefaults.defaultDesignateStrategy ?? 'adoptA');
    setDefaultsApplied(true);
  }, [open, raceDefaults, defaultsApplied]);

  // 目录到达后把空模型/思考深度物化为实际值（不再显示「引擎默认」）。
  useEffect(() => {
    if (!open || Object.keys(catalog).length === 0) return;
    setRoles((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const role of ALL_ROLES) {
        const cfg = next[role];
        const models = catalog[cfg.engine]?.models ?? [];
        if (!cfg.modelId && models[0]) {
          next[role] = { ...cfg, modelId: models[0].value };
          changed = true;
        }
        const model = models.find((m) => m.value === next[role].modelId);
        if (!next[role].effort && model?.efforts?.[0]) {
          next[role] = { ...next[role], effort: model.efforts[0] };
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [open, catalog]);

  // 系统返回：先关语音、策略/字段选择器，再关整个发令 sheet。
  useBackIntercept(open && sttActive, stopVoiceInput, { modal: 'race-fire-voice' });
  useBackIntercept(open && !sttActive && strategyOpen, () => setStrategyOpen(false), { modal: 'race-fire-strategy' });
  useBackIntercept(open && !sttActive && !!picker, () => setPicker(null), { modal: 'race-fire-picker' });
  useBackIntercept(open && !sttActive && !picker && !strategyOpen, onClose, { modal: 'race-fire-sheet' });

  const engineOptionsFor = (_role: RemoteRaceRole): SelectOption[] =>
    (Array.isArray(engines) ? engines : []).map((e) => ({
      value: e.id,
      label: e.label,
    }));

  const adoptOptions = useMemo<SelectOption<RemoteRaceAdoptStrategy>[]>(
    () => [
      { value: 'adoptA', label: t('raceAdoptAdoptA') },
      { value: 'adoptB', label: t('raceAdoptAdoptB') },
      { value: 'adoptC', label: t('raceAdoptAdoptC') },
      { value: 'preferA', label: t('raceAdoptPreferA') },
      { value: 'preferB', label: t('raceAdoptPreferB') },
      { value: 'preferC', label: t('raceAdoptPreferC') },
    ],
    [t],
  );

  const modelOptionsFor = (role: RemoteRaceRole): SelectOption[] => {
    const cfg = roles[role];
    const models = catalog[cfg.engine]?.models ?? [];
    // claude 别名槽位的行标签按网关映射改写（与桌面 useRoleCatalogs 同源同形）：
    // 服务端目录里的 label 只是槽位友好名（Claude Sonnet），配了 ANTHROPIC_DEFAULT_*
    // 转接时要显示「真实模型名（槽位）」——否则选完仍不知跑的是哪个模型。
    // 判定「是否需要别名改写」只看 wire 数据（`modelLabels` 是 claude 段独有字段），
    // 不在本文件新增引擎字面量比较（契约 311 棘轮）。
    const claudeLabels = catalog[cfg.engine]?.modelLabels;
    const claudeLabelOf = (value: string): string =>
      modelDisplayLabel(value, { claudeAliases: claudeLabels, lang: locale });
    return modelOptionsFromWire(
      models.map((m) => (claudeLabels ? { ...m, label: claudeLabelOf(m.value) } : m)),
      // 当前值兜底：目录刷新后已选的 modelId 可能不在目录里（隐藏/改名），
      // 共享 `withCurrent` 补一条可读行，避免选择器回显空值。
      { current: cfg.modelId, labelFor: claudeLabels ? claudeLabelOf : undefined },
    );
  };

  const effortOptionsFor = (role: RemoteRaceRole): SelectOption[] => {
    const cfg = roles[role];
    const model = catalog[cfg.engine]?.models?.find((m) => m.value === cfg.modelId);
    const efforts = model?.efforts ?? [];
    const opts: SelectOption[] = efforts.map((e) => ({ value: e, label: e }));
    if (cfg.effort && !opts.some((o) => o.value === cfg.effort)) {
      opts.push({ value: cfg.effort, label: cfg.effort });
    }
    return opts;
  };

  const engineLabel = (engine: string): string => (Array.isArray(engines) ? engines : []).find((e) => e.id === engine)?.label ?? engine;
  const engineShortLabel = (engine: string): string => getEngineLabel(engine as EngineId, { short: true });
  const modelLabel = (cfg: RemoteRaceRoleConfig): string => {
    if (!cfg.modelId) return '' ;
    // claude 优先走别名映射（与桌面 modelOptions 同口径）；其余引擎回落目录 label。
    if (cfg.engine === 'claude') return claudeModelLabel(cfg.modelId, catalog.claude?.modelLabels?.[cfg.modelId], locale);
    return catalog[cfg.engine]?.models?.find((m) => m.value === cfg.modelId)?.label ?? cfg.modelId;
  };
  // 取角色配置里的原始档位 id（与 @shared/format 的展示标签 effortLabel 不同语义，故另名）。
  const roleEffort = (cfg: RemoteRaceRoleConfig): string => cfg.effort || '' ;
  const setRole = (role: RemoteRaceRole, patch: Partial<RemoteRaceRoleConfig>): void => {
    setRoles((prev) => ({ ...prev, [role]: { ...prev[role], ...patch } }));
  };

  const pickEngine = (value: string): void => {
    if (!picker) return;
    const models = catalog[value]?.models ?? [];
    const modelId = models[0]?.value ?? '';
    const effort = models[0]?.efforts?.[0] ?? '';
    setRole(picker.role, {
      engine: value,
      modelId,
      effort,
      ...(picker.role === 'builder' && value === 'dsh'
        ? { agentPreset: roles.builder.agentPreset ?? 'standard' }
        : {}),
    });
  };
  const pickModel = (value: string): void => {
    if (!picker) return;
    const model = catalog[roles[picker.role].engine]?.models?.find((m) => m.value === value);
    setRole(picker.role, { modelId: value, effort: model?.efforts?.[0] ?? '' });
  };
  const pickEffort = (value: string): void => {
    if (!picker) return;
    setRole(picker.role, { effort: value });
  };
  // dsh 模式附翼原地分段切换（仅 builder 行且仅 dsh 引擎渲染，免次级抽屉）。
  const pickPreset = (value: string): void => {
    setRole('builder', { agentPreset: value });
  };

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
    if (sending) return;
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
      const result = await fireRace({
        parentSessionId: sessionId,
        prompt: promptText,
        roles: payloadRoles,
        racerC,
        preJudgeMode,
        designateStrategy: preJudgeMode === 'designate' && designateStrategy ? designateStrategy : undefined,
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
      const reason = err instanceof Error ? err.message : '';
      showToast(reason.includes('attachment') ? attachmentSendErrorMessage(reason) : (err instanceof Error ? err.message : t('raceFireError')));
    } finally {
      setSending(false);
    }
  };

  /** 本场实际收件人（选手 C / AI 初审按当场配置出现），摘录编辑器据此渲染说明。 */
  const seedRecipients = seedReceiverRoles({ racerC, preJudge: preJudgeMode === 'suggest' || preJudgeMode === 'auto' });

  const visibleRoles = [...ROLE_ORDER.filter((r) => r !== 'racerC' || racerC), ...(preJudgeMode === 'suggest' || preJudgeMode === 'auto' ? (['preJudge'] as RemoteRaceRole[]) : [])];
  const pickerRole = picker?.role;
  const pickerField = picker?.field;

  return (
    <>
      <Sheet
        open={open}
        onClose={sending ? () => undefined : onClose}
        dock
        fullHeight
        dismissable={!sending && !picker && !strategyOpen}
        cardClassName="h-[100dvh] flex flex-col"
      >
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
            {loading && (
              <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2" style={{ background: 'var(--bg)' }}>
                <BrandHero size={44} />
                <span className="text-[12px]" style={{ color: 'var(--ink-faint)' }}>{t('loading')}</span>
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
              onFiles={(files) => addDocumentFiles(files, docs, setDocs, showToast)}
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
                      aria-label="移除图片"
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
                  onChange={(e) => setRacerC(e.target.checked)}
                />
                {t('raceFireRacerC')}
              </label>
            </div>
            <div className="space-y-1.5">
              {visibleRoles.map((role) => {
                const cfg = roles[role];
                const effortOpts = effortOptionsFor(role);
                const hasEffort = effortOpts.length > 0;
                const roleName = t(`raceRole${role[0].toUpperCase()}${role.slice(1)}` as never);
                const curModelLabel = modelLabel(cfg);
                const showPreset = role === 'builder' && cfg.engine === 'dsh';
                // 只读角色（选手/裁判/审计/初审）配 DSH 时渲染只读附翼：preset 由主进程
                // resolveRoleAgentPreset 硬编码 standard，附翼如实告知，无可点档位。
                const showPresetReadonly = role !== 'builder' && cfg.engine === 'dsh';
                return (
                  <div
                    key={role}
                    className="overflow-hidden rounded-xl border"
                    style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)' }}
                  >
                    <div className="flex items-center gap-1.5 px-2 py-1.5">
                      <EngineIcon engine={cfg.engine} size={14} />
                      <span className="w-14 shrink-0 text-[11.5px] font-semibold" style={{ color: 'var(--ink)' }}>{roleName}</span>
                      <button
                        type="button"
                        onClick={() => setPicker({ role, field: 'engine' })}
                        className="min-w-0 flex-1 truncate rounded-md px-1.5 py-1 text-left text-[11px]"
                        style={{ color: 'var(--ink-soft)' }}
                      >
                        {engineShortLabel(cfg.engine)}
                      </button>
                      <button
                        type="button"
                        onClick={() => setPicker({ role, field: 'model' })}
                        className="min-w-0 flex-1 truncate rounded-md px-1.5 py-1 text-left text-[11px]"
                        style={{ color: curModelLabel ? 'var(--ink-soft)' : 'var(--ink-faint)' }}
                      >
                        {curModelLabel || t('raceFireModelEmpty')}
                      </button>
                      <button
                        type="button"
                        onClick={() => hasEffort && setPicker({ role, field: 'effort' })}
                        disabled={!hasEffort}
                        className={`min-w-0 flex-1 truncate rounded-md px-1.5 py-1 text-left text-[11px] ${
                          !hasEffort ? 'opacity-40 pointer-events-none cursor-default' : ''
                        }`}
                        style={{ color: 'var(--ink-soft)' }}
                      >
                        {hasEffort ? (roleEffort(cfg) || t('raceFireEffortDefault')) : '—'}
                      </button>
                      <ChevronRight size={12} style={{ color: 'var(--ink-faint)' }} />
                    </div>

                    {/* DSH 模式附翼（仅 Builder 行、仅 dsh 引擎）：
                        首行已有引擎图标，附翼内去重复图标；左侧 14px 占位对齐首行图标，
                        「模式」定宽 56px 与角色名对齐，Segmented 滑块与上方「引擎」列同轴贯通对齐。 */}
                    {showPreset && (
                      <div
                        className="flex flex-wrap items-center gap-1.5 px-2 py-1.5"
                        style={{
                          borderTop: '1px solid color-mix(in srgb, var(--line) 40%, transparent)',
                        }}
                      >
                        <div className="w-3.5 shrink-0" aria-hidden="true" />
                        <span className="w-14 shrink-0 text-[11.5px] font-medium" style={{ color: 'var(--ink-soft)' }}>
                          {t('agentPreset')}
                        </span>
                        <Segmented
                          size="sm"
                          value={cfg.agentPreset ?? 'standard'}
                          options={[
                            { id: 'standard', label: t('agentPresetStandard') },
                            { id: 'minimal', label: t('agentPresetMinimal') },
                          ]}
                          onChange={(v) => pickPreset(v)}
                          className="shrink-0"
                        />
                      </div>
                    )}

                    {/* DSH 模式只读附翼（非 Builder 行、仅 dsh 引擎）：与 Builder 附翼同位同几何，
                        静态胶囊 + 锁形与上方「引擎」列同轴贯通对齐，替代可点 Segmented ——
                        「执行者可选、其他角色锁定」靠形态差传达；点 ⓘ 就地展开原因说明。 */}
                    {showPresetReadonly && (
                      <div
                        className="flex flex-wrap items-center gap-1.5 px-2 py-1.5"
                        style={{
                          borderTop: '1px solid color-mix(in srgb, var(--line) 40%, transparent)',
                        }}
                      >
                        <div className="w-3.5 shrink-0" aria-hidden="true" />
                        <span className="w-14 shrink-0 text-[11.5px] font-medium" style={{ color: 'var(--ink-soft)' }}>
                          {t('agentPreset')}
                        </span>
                        <span
                          className="flex shrink-0 select-none items-center gap-1 rounded-md px-2 py-0.5 text-[11px]"
                          style={{ color: 'var(--ink-faint)', border: '1px solid var(--line)' }}
                        >
                          {t('agentPresetStandard')}
                          <Lock size={10} strokeWidth={2.5} />
                        </span>
                        <button
                          type="button"
                          onClick={() => setPresetWhyRole((v) => (v === role ? null : role))}
                          aria-expanded={presetWhyRole === role}
                          aria-label={t('raceDshPresetLockedWhy')}
                          className="flex shrink-0 items-center transition active:scale-90"
                          style={{ color: 'var(--ink-faint)' }}
                        >
                          <CircleHelp size={13} />
                        </button>
                        {presetWhyRole === role && (
                          <div
                            className="w-full pl-5 pt-0.5 text-[10.5px] leading-snug"
                            style={{ color: 'var(--ink-faint)' }}
                          >
                            {t('raceDshPresetLockedWhy')}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* AI 初审 */}
          <div className="mt-3">
            <span className="text-[11.5px]" style={{ color: 'var(--ink-faint)' }}>{t('raceFirePreJudgeLabel')}</span>
            <div className="mt-1.5 grid grid-cols-4 gap-1">
              {(['off', 'suggest', 'auto', 'designate'] as RemoteRacePreJudgeMode[]).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => setPreJudgeMode(mode)}
                  className={`rounded-lg px-1 py-1.5 text-[11px] transition ${preJudgeMode === mode ? 'font-semibold' : ''}`}
                  style={{
                    background: preJudgeMode === mode ? 'var(--accent-soft)' : 'var(--bg-panel)',
                    color: preJudgeMode === mode ? 'var(--accent)' : 'var(--ink-soft)',
                    border: '1px solid var(--line)',
                  }}
                >
                  {t(`raceFirePreJudge${mode[0].toUpperCase()}${mode.slice(1)}` as never)}
                </button>
              ))}
            </div>
            {preJudgeMode === 'designate' && (
              <div className="mt-2 space-y-1.5">
                <button
                  type="button"
                  onClick={() => setStrategyOpen(true)}
                  className="flex w-full items-center justify-between rounded-lg border px-2.5 py-1.5 text-[11.5px]"
                  style={{ borderColor: 'var(--line)', color: 'var(--ink-soft)' }}
                >
                  <span>{t('raceFireDesignateStrategy')}</span>
                  <span>{adoptOptions.find((o) => o.value === designateStrategy)?.label ?? designateStrategy}</span>
                </button>
                <textarea
                  value={designateComment}
                  onChange={(e) => setDesignateComment(e.target.value)}
                  rows={2}
                  placeholder={t('raceFireDesignateCommentPlaceholder')}
                  className="w-full resize-none rounded-lg px-2.5 py-1.5 text-[12px] outline-none"
                  style={{ border: '1px solid var(--line)', background: 'var(--bg-input)', color: 'var(--ink)' }}
                />
              </div>
            )}
          </div>

          <div className="mt-3 space-y-1 text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
            <div>· {t('raceFireAutoTrust')}</div>
          </div>
        </div>

        <div className="shrink-0 border-t px-4 py-2.5" style={{ borderColor: 'var(--line)' }}>
          <button
            type="button"
              disabled={sending || loading}
            onClick={() => void submit()}
            className="flex h-9 w-full items-center justify-center rounded-xl text-[13px] font-semibold text-white transition active:scale-[0.99] disabled:opacity-50"
            style={{ background: 'var(--accent)' }}
          >
            {loading ? t('loading') : sending ? t('raceFireFiring') : t('raceFireSubmit')}
          </button>
        </div>
      </Sheet>

      {/* 角色字段选择器 */}
      {pickerRole && pickerField && (
        <>
          <SelectSheet
            open={pickerField === 'engine'}
            onClose={() => setPicker(null)}
            title={`${t(`raceRole${pickerRole[0].toUpperCase()}${pickerRole.slice(1)}` as never)} · ${t('engine')}`}
            value={roles[pickerRole].engine}
            options={engineOptionsFor(pickerRole)}
            searchable={false}
            onChange={(v) => pickEngine(v)}
          />
          <SelectSheet
            open={pickerField === 'model'}
            onClose={() => setPicker(null)}
            title={`${t(`raceRole${pickerRole[0].toUpperCase()}${pickerRole.slice(1)}` as never)} · ${t('model')}`}
            value={roles[pickerRole].modelId ?? ''}
            options={modelOptionsFor(pickerRole)}
            emptyText={t('raceFireModelEmpty')}
            listStyle="model"
            onChange={(v) => pickModel(v)}
          />
          <SelectSheet
            open={pickerField === 'effort'}
            onClose={() => setPicker(null)}
            title={`${t(`raceRole${pickerRole[0].toUpperCase()}${pickerRole.slice(1)}` as never)} · ${t('thinking')}`}
            value={roles[pickerRole].effort || ''}
            options={effortOptionsFor(pickerRole)}
            emptyText={t('raceFireEffortUnsupported')}
            onChange={(v) => pickEffort(v)}
          />
        </>
      )}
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
