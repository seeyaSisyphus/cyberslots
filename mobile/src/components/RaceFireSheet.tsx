/**
 * RaceFireSheet — 手机端发起赛马（简化版 P2）：
 * - 六个角色可选引擎/模型/思考深度（默认来自桌面 settings.race）
 * - 任务附件 = 图片 + 非图片文档：图片复用 addImageFiles（默认 6 张 / ≤5MB；任一
 *   收图选手为 omp 时收口到 5 张），文档走 attachments 服务（不压缩、按共享策略
 *   白名单/张数/体积校验），发令时文档随 race.create 的 attachments 上送
 * - 信任/上下文由桌面 race.create 自动处理，手机无开关
 * - 无草稿：每次打开都从默认配置重新初始化，关闭即丢弃
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, CircleHelp, ImagePlus, Lock, Mic, Paperclip, Square, X } from 'lucide-react';

import {
  SEED_EXCLUDED_ROLES,
  buildSeedItems,
  classifySeedText,
  defaultSeedChecked,
  seedReceiverRoles,
  serializeContextSeed,
  type RaceSeedItem,
  type RaceSeedItemKind,
} from '@shared/raceSeed';
import { useLocale, useT, type MobileMsgKey } from '../i18n';
import { claudeModelLabel } from '@shared/claudeModelLabels';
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
import { Segmented } from './Segmented';
import { SelectSheet, type SelectOption } from './SelectSheet';
import { Sheet } from './Sheet';
import { VoiceInputOverlay } from './VoiceInputOverlay';
import { resolveLiveOptions, VoiceClientHolder } from '../services/stt/voiceClient';
import { spliceVoiceText, sentenceDedupeKey, type TextSelection } from '../services/stt/sttInsert';
import { haptics } from '../services/haptics';
import type {
  EngineInfo,
  RemoteEngineSettingsCatalog,
  RemoteRaceAdoptStrategy,
  RemoteRaceDefaults,
  RemoteRacePreJudgeMode,
  RemoteMessage,
  RemoteRaceRole,
  RemoteRaceRoleConfig,
} from '../rpc/protocol';

type SeedKind = Exclude<RaceSeedItemKind, 'normal'>;

/** 非正式要求的原因标签（normal 不展示）。 */
const SEED_KIND_KEY: Record<SeedKind, MobileMsgKey> = {
  ack: 'raceSeedKindAck',
  op: 'raceSeedKindOp',
  vague: 'raceSeedKindVague',
  dup: 'raceSeedKindDup',
};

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
  messages,
  historyIncomplete,
}: {
  open: boolean;
  onClose: () => void;
  sessionId: string;
  /** 宿主对话已加载的消息（摘录条目来源：只取 kind === 'user'）。 */
  messages?: RemoteMessage[];
  /** 宿主对话还有更早的消息未加载 —— 摘录只覆盖已加载部分，面板需如实提示。 */
  historyIncomplete?: boolean;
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
  // 摘录「携带我历次的要求」：条目可勾选/编辑，发令时序列化随 race.create 上传。
  const [seedItems, setSeedItems] = useState<RaceSeedItem[]>([]);
  const [withContext, setWithContext] = useState(true);
  const [seedExpanded, setSeedExpanded] = useState(false);
  const [seedEditingId, setSeedEditingId] = useState<string | null>(null);
  const [seedTipOpen, setSeedTipOpen] = useState(false);
  const seedTouched = useRef<Set<string>>(new Set());
  const [picker, setPicker] = useState<{ role: RemoteRaceRole; field: RoleField } | null>(null);
  // 只读 DSH 附翼的 ⓘ 原因说明展开态（按角色互斥，同一时间最多展开一行）。
  const [presetWhyRole, setPresetWhyRole] = useState<RemoteRaceRole | null>(null);
  const [strategyOpen, setStrategyOpen] = useState(false);
  const [engines, setEngines] = useState<EngineInfo[]>([]);
  const [catalog, setCatalog] = useState<RemoteEngineSettingsCatalog>({});
  const [defaultsApplied, setDefaultsApplied] = useState(false);
  const [loading, setLoading] = useState(true);

  // ── STT 语音识别状态机 ──
  const [sttActive, setSttActive] = useState(false);
  const [sttReady, setSttReady] = useState(false);
  const [sttFinalText, setSttFinalText] = useState('');
  const [sttInterim, setSttInterim] = useState('');
  const [sttVolume, setSttVolume] = useState(0);
  const sttClientRef = useRef<VoiceClientHolder | null>(null);
  const sttEpochRef = useRef(0);
  const sttActiveRef = useRef(false);
  /** 收尾冲刷在途：stop() 已发出、等待服务端回冲最后稳态结果（onStopped/兜底超时结算）。 */
  const sttFinishingRef = useRef(false);
  const sttFlushTimerRef = useRef<number | null>(null);
  /** 新分句开始时被提升结算的 interim 文本（服务端漏发 final 的兜底），用于迟到 final 去重。 */
  const sttLastPromotedRef = useRef('');
  const sttFinalTextRef = useRef('');
  const sttInterimRef = useRef('');
  const sttSelectionRef = useRef<TextSelection | null>(null);
  const promptInputRef = useRef<HTMLTextAreaElement>(null);
  const promptRef = useRef(prompt);
  promptRef.current = prompt;

  // 打开即按宿主对话重建摘录条目（每次发令都是新的一场，手动痕迹清空）。
  useEffect(() => {
    if (!open) return;
    seedTouched.current = new Set();
    setSeedItems(buildSeedItems(messages ?? [], ''));
    setWithContext(true);
    setSeedExpanded(false);
    setSeedEditingId(null);
    setSeedTipOpen(false);
  }, [open]);

  // 任务书变化 → 重算条目分类与默认勾选态（用户手动碰过的条目保持不动）。
  useEffect(() => {
    if (!open) return;
    setSeedItems((prev) => {
      let changed = false;
      const next = prev.map((it) => {
        const kind = classifySeedText(it.text, prompt);
        const checked = seedTouched.current.has(it.id) ? it.checked : defaultSeedChecked(kind);
        if (kind === it.kind && checked === it.checked) return it;
        changed = true;
        return { ...it, kind, checked };
      });
      return changed ? next : prev;
    });
  }, [open, prompt]);

  const toggleSeedItem = (id: string): void => {
    seedTouched.current.add(id);
    setSeedItems((prev) => prev.map((it) => (it.id === id ? { ...it, checked: !it.checked } : it)));
  };
  /** 编辑只改摘录条目，绝不回写宿主对话的原消息。 */
  const editSeedItem = (id: string, text: string): void => {
    seedTouched.current.add(id);
    setSeedItems((prev) => prev.map((it) => (it.id === id ? { ...it, text } : it)));
  };
  const toggleAllSeedItems = (checked: boolean): void => {
    seedTouched.current = new Set(seedItems.map((it) => it.id));
    setSeedItems((prev) => prev.map((it) => ({ ...it, checked })));
  };

  const recordSelection = useCallback((targetEl?: HTMLTextAreaElement | null) => {
    const el = targetEl ?? promptInputRef.current;
    if (el) {
      sttSelectionRef.current = {
        start: el.selectionStart,
        end: el.selectionEnd,
      };
    }
  }, []);

  const sttLiveText = useMemo(() => {
    const parts = [sttFinalText.trim(), sttInterim.trim()].filter(Boolean);
    return parts.join(' ');
  }, [sttFinalText, sttInterim]);

  /** 结算语音输入：收集已识别分句与 interim 文本（含收尾冲刷窗口内迟到的稳态结果），
   *  插入至光标所在位置并恢复光标。幂等——文本已清空后重复调用退化为原样返回。 */
  const completeVoiceFinish = useCallback((explicitBase?: string): string => {
    sttEpochRef.current += 1;
    sttActiveRef.current = false;
    sttFinishingRef.current = false;
    if (sttFlushTimerRef.current !== null) {
      clearTimeout(sttFlushTimerRef.current);
      sttFlushTimerRef.current = null;
    }
    // 同步结算路径（发令/关闭抽屉/卸载）客户端可能仍在录音：必须停止采集释放麦克风。
    // 冲刷在途时为无害重入（stop 幂等，迟到的 onStopped 已被上方 epoch 封死）。
    sttClientRef.current?.stop();
    const voiceParts = [sttFinalTextRef.current.trim(), sttInterimRef.current.trim()].filter(Boolean);
    const voiceText = voiceParts.join(' ');
    const base = explicitBase !== undefined ? explicitBase : promptRef.current;
    let next = base;

    if (voiceText) {
      const spliceRes = spliceVoiceText(base, sttSelectionRef.current, voiceText);
      next = spliceRes.text;
      promptRef.current = next;
      setPrompt(next);
      const nextCursor = spliceRes.cursor;
      sttSelectionRef.current = { start: nextCursor, end: nextCursor };

      const targetEl = promptInputRef.current;
      if (targetEl) {
        try {
          targetEl.setSelectionRange(nextCursor, nextCursor);
        } catch { /* ignore */ }
      }
    }

    setSttActive(false);
    setSttReady(false);
    setSttFinalText('');
    setSttInterim('');
    setSttVolume(0);
    sttFinalTextRef.current = '';
    sttInterimRef.current = '';
    sttLastPromotedRef.current = '';

    return next;
  }, []);

  const completeVoiceFinishRef = useRef(completeVoiceFinish);
  completeVoiceFinishRef.current = completeVoiceFinish;

  /** 结束语音输入：通知客户端 stop() 并进入最长 ~600ms 的收尾冲刷窗口——期间浮层保持展示，
   *  服务端回冲的最后稳态结果仍计入 refs；窗口结束（onStopped/兜底定时器）或再次点按时由
   *  completeVoiceFinish 一次性结算落框。杜绝旧实现「先封 epoch 再 stop」把句尾冲刷结果
   *  整段丢弃，以及快速重开录音被旧 stop 定时器静默杀死的问题。 */
  const finishVoiceInput = useCallback((explicitBase?: string): string => {
    if (sttFinishingRef.current || !sttActiveRef.current) {
      // 冲刷中再点（或防御性调用）= 立即结算
      return completeVoiceFinish(explicitBase);
    }
    sttActiveRef.current = false;
    sttFinishingRef.current = true;
    sttClientRef.current?.stop();
    // onStopped 可能已同步结算（防御）；仍在冲刷中才挂兜底定时器
    if (sttFinishingRef.current) {
      // 兜底：死会话/异常下 onStopped 不会到达，窗口结束后必须强制结算
      sttFlushTimerRef.current = window.setTimeout(() => {
        sttFlushTimerRef.current = null;
        completeVoiceFinishRef.current();
      }, 800);
    }
    return explicitBase !== undefined ? explicitBase : promptRef.current;
  }, [completeVoiceFinish]);

  const stopVoiceInput = useCallback((): void => {
    finishVoiceInput();
    haptics.impact('light');
  }, [finishVoiceInput]);

  const startVoiceInput = useCallback(async (): Promise<void> => {
    if (sttActiveRef.current) return;
    if (sttFinishingRef.current) {
      // 上一轮收尾冲刷未完成：先同步结算（上轮文本立即落框）再开新录音，杜绝快速重开丢字
      completeVoiceFinish();
    }
    sttActiveRef.current = true;
    const targetEl = promptInputRef.current;
    if (targetEl) {
      sttSelectionRef.current = {
        start: targetEl.selectionStart,
        end: targetEl.selectionEnd,
      };
    }
    // 本组件常驻挂载（只靠 open 属性控显隐，不随开合卸载），没有重挂载自愈的机会：
    // 必须读 store 最新 settings 并按 provider 键控实例，否则切换识别服务后静默沿用旧服务商。
    const liveStt = useRemoteStore.getState().settings?.stt;
    if (!sttClientRef.current) sttClientRef.current = new VoiceClientHolder();
    const clientInstance = sttClientRef.current.acquire(liveStt?.provider);
    const epoch = ++sttEpochRef.current;
    setSttActive(true);
    setSttReady(false);
    setSttFinalText('');
    setSttInterim('');
    setSttVolume(0);
    sttFinalTextRef.current = '';
    sttInterimRef.current = '';
    sttLastPromotedRef.current = '';
    haptics.impact('light');

    try {
      await clientInstance.start(sessionId, {
        onReady: () => {
          if (epoch !== sttEpochRef.current) return;
          setSttReady(true);
          haptics.selection();
        },
        onInterim: (text: string, sliceType?: number) => {
          if (epoch !== sttEpochRef.current) return;
          // 新分句开始但上一分句的 final 未到达（服务端/网络漏发 slice_type=2）：
          // 先把未结算 interim 提升为 final，防止整句被新分句替换后蒸发
          if (sliceType === 0 && sttInterimRef.current.trim()) {
            const promoted = sttInterimRef.current.trim();
            sttLastPromotedRef.current = promoted;
            const prevFinal = sttFinalTextRef.current.trim();
            const nextFinal = prevFinal ? `${prevFinal} ${promoted}` : promoted;
            sttFinalTextRef.current = nextFinal;
            setSttFinalText(nextFinal);
          }
          // 服务端空文本中间帧（slice_type=1）绝不擦除已识别文本：保留最后一次非空 interim，
          // 直到 final 到达或结算落框，杜绝「识别文字凭空消失」
          if (sliceType !== 0 && !text.trim() && sttInterimRef.current.trim()) return;
          sttInterimRef.current = text;
          setSttInterim(text);
        },
        onFinal: (text: string) => {
          if (epoch !== sttEpochRef.current) return;
          const trimmed = text.trim();
          if (!trimmed) return;
          // 与刚提升结算的分句同句（服务端迟到的 final）：去重防双份
          const promoted = sttLastPromotedRef.current;
          sttLastPromotedRef.current = '';
          if (promoted && sentenceDedupeKey(trimmed) === sentenceDedupeKey(promoted)) {
            // 迟到 final 归属上一分句，当前分句的 interim 必须原样保留
            return;
          }
          const prev = sttFinalTextRef.current.trim();
          const next = prev ? `${prev} ${trimmed}` : trimmed;
          sttFinalTextRef.current = next;
          setSttFinalText(next);
          sttInterimRef.current = '';
          setSttInterim('');
          haptics.notification('success');
        },
        onError: (err: Error) => {
          if (epoch !== sttEpochRef.current) return;
          showToast(err.message || '语音识别出错');
          haptics.notification('error');
          completeVoiceFinish();
        },
        onVolume: (level: number) => {
          if (epoch !== sttEpochRef.current) return;
          setSttVolume(level);
        },
        onStopped: () => {
          if (epoch !== sttEpochRef.current) return;
          // 收尾冲刷窗口结束（final=1/连接关闭/600ms 到点）：结算全部识别结果落框
          completeVoiceFinish();
        },
      },
      // 仅 Vertex provider 消费（腾讯云忽略该参数）
      resolveLiveOptions(liveStt),
      );
    } catch (err) {
      if (epoch !== sttEpochRef.current) return;
      showToast(err instanceof Error ? err.message : '语音识别出错');
      haptics.notification('error');
      sttActiveRef.current = false;
      setSttActive(false);
      setSttReady(false);
      setSttFinalText('');
      setSttInterim('');
      setSttVolume(0);
      sttFinalTextRef.current = '';
      sttInterimRef.current = '';
      sttLastPromotedRef.current = '';
    }
  }, [sessionId, completeVoiceFinish, showToast]);

  const toggleVoiceInput = useCallback((): void => {
    if (sttFinishingRef.current) {
      // 收尾冲刷中再点 = 立即结算落框
      completeVoiceFinish();
    } else if (sttActiveRef.current) {
      stopVoiceInput();
    } else {
      void startVoiceInput();
    }
  }, [completeVoiceFinish, startVoiceInput, stopVoiceInput]);

  useEffect(() => {
    return () => {
      // 卸载前先把在途识别（含收尾冲刷窗口）同步结算落框，杜绝整段丢弃
      completeVoiceFinishRef.current();
      sttEpochRef.current += 1;
      sttClientRef.current?.abort();
      sttActiveRef.current = false;
    };
  }, []);

  const fileRef = useRef<HTMLInputElement>(null);
  /** 文档选择器（与图片选择器分离：accept 白名单不同，共用会互相污染）。 */
  const docRef = useRef<HTMLInputElement>(null);

  // 每次打开：不保存草稿，重置为桌面默认（raceDefaults 尚未拉到时用内置兜底）。
  useEffect(() => {
    if (!open) {
      // 关闭抽屉前先把在途识别（含收尾冲刷窗口）同步结算，杜绝整段丢弃
      completeVoiceFinishRef.current();
      sttClientRef.current?.abort();
      setSttActive(false);
      setSttReady(false);
      setSttFinalText('');
      setSttInterim('');
      setSttVolume(0);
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
    const claudeLabels = catalog.claude?.modelLabels;
    const opts: SelectOption[] = models.map((m) => ({
      value: m.value,
      label: cfg.engine === 'claude' ? claudeModelLabel(m.value, claudeLabels?.[m.value], locale) : m.label,
    }));
    if (cfg.modelId && !opts.some((o) => o.value === cfg.modelId)) {
      opts.push({
        value: cfg.modelId,
        label: cfg.engine === 'claude' ? claudeModelLabel(cfg.modelId, claudeLabels?.[cfg.modelId], locale) : cfg.modelId,
      });
    }
    return opts;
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
    if (sttActiveRef.current || sttFinishingRef.current) {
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
        contextSeed: (messages?.length ?? 0) > 0 ? (withContext ? serializeContextSeed(seedItems, locale) : '') : undefined,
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

  const seedCheckedCount = seedItems.filter((it) => it.checked).length;
  const seedChars = serializeContextSeed(seedItems, locale).length;
  /** 说明图标的收件人清单取自共享契约表（后端改分发时 UI 自动跟随）。 */
  const roleLabel = (role: string): string => t(`raceRole${role[0]!.toUpperCase()}${role.slice(1)}` as MobileMsgKey);
  const seedRecipients = seedReceiverRoles({ racerC, preJudge: preJudgeMode === 'suggest' || preJudgeMode === 'auto' });
  const receiverLabels = {
    to: seedRecipients.map(roleLabel).join(' · '),
    not: SEED_EXCLUDED_ROLES.map((r) => roleLabel(r)).join(' · '),
  };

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

          {/* 摘录：携带我历次的要求（只带用户原话；逐条勾选 / 就地编辑） */}
          {seedItems.length > 0 && (
            <div className="mt-3 rounded-xl" style={{ border: '1px solid var(--line)', background: 'var(--bg-panel)' }}>
              <div className="flex items-center gap-2 px-3 py-2">
                <label className="flex items-center gap-2 text-[12px]" style={{ color: 'var(--ink-soft)' }}>
                  <input type="checkbox" checked={withContext} onChange={(e) => setWithContext(e.target.checked)} />
                  {t('raceWithContext')}
                </label>
                {/* 说明图标：纯 CSS 上下文锚定 + 显式锚定角（契约 175），零运行时测量 */}
                <div className="relative shrink-0">
                  <button
                    type="button"
                    onClick={() => setSeedTipOpen((v) => !v)}
                    aria-label={t('raceSeedTipTitle')}
                    className="flex items-center transition active:scale-90"
                    style={{ color: 'var(--ink-faint)' }}
                  >
                    <CircleHelp size={13} />
                  </button>
                  {seedTipOpen && (
                    <div
                      className="absolute bottom-full left-0 z-40 mb-1 space-y-1.5 rounded-xl p-2.5 text-[11px] shadow-lg"
                      style={{
                        width: 'min(280px, calc(100vw - 59px))',
                        transformOrigin: 'bottom left',
                        background: 'var(--bg-panel)',
                        border: '1px solid var(--line)',
                      }}
                    >
                      <div className="font-medium" style={{ color: 'var(--ink)' }}>{t('raceSeedTipTitle')}</div>
                      <div style={{ color: 'var(--ink-soft)' }}>✓ {receiverLabels.to}</div>
                      <div style={{ color: 'var(--ink-soft)' }}>✕ {receiverLabels.not}</div>
                      <div className="leading-relaxed" style={{ color: 'var(--ink-faint)' }}>{t('raceSeedTipWhy')}</div>
                    </div>
                  )}
                </div>
                <span className="text-[11px]" style={{ color: 'var(--ink-faint)' }}>
                  {t('raceSeedCount', { n: seedCheckedCount, total: seedItems.length })}
                  {withContext && seedCheckedCount > 0 ? ` · ${t('raceSeedChars', { n: seedChars })}` : ''}
                </span>
                <button
                  type="button"
                  onClick={() => setSeedExpanded((v) => !v)}
                  aria-label={t('raceSeedExpand')}
                  className="ml-auto flex items-center transition active:scale-90"
                  style={{ color: 'var(--ink-faint)' }}
                >
                  <ChevronDown
                    size={14}
                    style={{ transform: seedExpanded ? 'rotate(180deg)' : undefined, transition: 'transform 200ms' }}
                  />
                </button>
              </div>
              {/* 覆盖范围提示：手机只持有已加载窗口，未加载的早期提问不在列表里，
                  而本机生成的是权威载荷（服务端不兜底）—— 必须常驻可见，不能只在展开区。 */}
              {historyIncomplete && (
                <div className="px-3 pb-1.5 text-[10.5px]" style={{ color: 'var(--warn)' }}>
                  · {t('raceSeedHistoryPartial')}
                </div>
              )}
              {seedExpanded && (
                <div className="px-3 py-2" style={{ borderTop: '1px solid var(--line)' }}>
                  <div className="mb-1 flex items-center gap-3 text-[11px]" style={{ color: 'var(--ink-faint)' }}>
                    <button type="button" onClick={() => toggleAllSeedItems(true)}>{t('raceSeedSelectAll')}</button>
                    <button type="button" onClick={() => toggleAllSeedItems(false)}>{t('raceSeedSelectNone')}</button>
                    <span className="ml-auto truncate">{t('raceSeedEditHint')}</span>
                  </div>
                  <div className={`max-h-56 overflow-y-auto ${withContext ? '' : 'opacity-50'}`}>
                    {seedItems.map((it) => (
                      <div key={it.id} className="flex items-start gap-2 py-1">
                        <input
                          type="checkbox"
                          className="mt-1.5 shrink-0"
                          checked={it.checked}
                          disabled={!withContext}
                          onChange={() => toggleSeedItem(it.id)}
                        />
                        <div className="min-w-0 flex-1">
                          {seedEditingId === it.id ? (
                            <textarea
                              autoFocus
                              value={it.text}
                              rows={3}
                              onChange={(e) => editSeedItem(it.id, e.target.value)}
                              onBlur={() => setSeedEditingId(null)}
                              className="w-full resize-none rounded-lg px-2 py-1 text-[12px] leading-snug outline-none"
                              style={{ border: '1px solid var(--line)', background: 'var(--bg-input)', color: 'var(--ink)' }}
                            />
                          ) : (
                            <button
                              type="button"
                              onClick={() => setSeedEditingId(it.id)}
                              className="block w-full text-left text-[12px] leading-snug"
                              style={{ color: 'var(--ink)' }}
                            >
                              <span className="line-clamp-2">{it.text}</span>
                            </button>
                          )}
                          {it.kind !== 'normal' && seedEditingId !== it.id && (
                            <span
                              className="mt-0.5 inline-block rounded px-1.5 py-0.5 text-[10.5px]"
                              style={{ background: 'var(--bg-hover)', color: 'var(--ink-faint)' }}
                            >
                              {t(SEED_KIND_KEY[it.kind as SeedKind])}
                            </span>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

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
