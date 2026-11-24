/**
 * RaceLaneSheet - 单角色执行过程抽屉（赛马泳道「实时输出」查看器）。
 *
 * 渲染口径与主对话完全一致：消息流走 StreamItems 同一条管线（buildStream -> 
 * foldFinishedTurns -> ThinkingBlock / ActivityGroup / ToolStandalone / MessageBubble），
 * 不再把 thinking / tool 拍平成纯文字行（桌面 RaceLane 复用 MessageList 的同构决策）。
 * 赛马泳道不显示 turn_end 统计行，token 汇总收进抽屉头部（与桌面 RaceLane 口径一致）。
 *
 * 数据源 = remoteStore.raceMessages（raceId:role 键）。本组件负责：
 *  - 打开期 2s 轮询该角色消息 tail 窗口，关闭即停；首次失败给可重试错误态，
 *    后续轮询失败保留旧缓存（近实时链路抖动不该把已读过程清空）；
 *  - 流式贴底跟随 + 上划解锁 + 「回到底部」悬浮钮；
 *  - 进离场动画期间沿用最后一份角色/消息渲染，抽屉内容不闪空；
 *  - 引擎等待审批时角色会话不可从侧栏进入，抽屉内提供直通应答入口
 *    （桌面 RaceLane 同款事故兜底：曾出现选手审批卡死 25 分钟）；
 *  - 执行者/审计员运行中提供 💬 人工补充指令（含图片/文档）：race.steer 走引擎
 *    steer 通道即时注入当前回合，**仅引擎确认后回执成功**，不可注入如实报错
 *    并保留草稿（不做「排队到下一条」假成功：执行/审计常常没有下一条 prompt）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CircleAlert, GitFork, ImagePlus, MessageCircle, Paperclip, RotateCcw, SlidersHorizontal, Square, X } from 'lucide-react';

import type { RemoteMessage, RemoteWorkflowAgentTranscript } from '../rpc/protocol';
import { rpcErrorMessage } from '../rpc/errors';
import { useI18nStore, useT } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { ApprovalCard } from './ApprovalCard';
import { BrandHero } from './BrandHero';
import { BrandSpinner } from './BrandSpinner';
import { EngineIcon } from './EngineIcon';
import { RaceRoleElapsed } from './RaceRoleElapsed';
import RaceSteerRail, { type MobileSendingSteerItem } from './RaceSteerRail';
import { MOBILE_ROLE_KEYS, MOBILE_ROLE_SHORT_KEYS, mobileMemberDotStyle, mobileRoleDisplayText } from './RaceStatusPill';
import { PlanetOrbit } from './PlanetOrbit';
import { fmtTokens } from '@shared/format';
import type { RacePendingSteer, RaceRole, RaceSteerableRole } from '@shared/race';
import type { SteerCancelResult } from '@shared/types';
import type { RaceMemberStatus } from '@shared/raceMemberStatus';
import { resolveRaceRoleDisplayStatus } from '@shared/raceRoleState';
import { resolveRaceSurfaceActions, roleStatusForStageView, type RaceViewModel } from '@shared/raceViewModel';
import { engineRoleModelLabel } from '@shared/claudeModelLabels';
import { Sheet } from './Sheet';
import { buildRenderItems, type StreamRenderContext } from './StreamItems';
import { renderToolStandalone } from './TurnParts';
import { StreamPane, type StreamPanePrependHandle } from './StreamPane';
import { hasOlderMessages } from '../pages/messageWindow';
import { SessionIdContext, MessageBodyFetcherContext, WorkflowTranscriptFetcherContext } from './sessionScope';
import { isPlanReviewSurface } from '@shared/planAnnotation';
import { client, type DraftDocument, type LocalImage } from '../store/remoteStore';
import { addImageFiles, sendTimeoutMs, triggerImagePicker } from '../services/images';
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
import AttachmentChip from './AttachmentChip';
import { HiddenAttachmentInput } from './AttachmentDraftRow';
import { imageDraftIssue, imageLimitForEngine, MOBILE_IMAGE_BASE64_MAX } from '@shared/mobileImagePolicy';
import { copyText } from '../services/clipboard';

const EMPTY_MESSAGES: RemoteMessage[] = [];
const EMPTY_ITEMS: ReturnType<typeof buildRenderItems<RemoteMessage>> = [];

/** 触屏设备（粗指针）：虚拟键盘没有 Shift，若拦截 Enter 发送则换行永无入口 ——
 *  触屏上 Enter 不拦截（浏览器原生插入换行），发送只走发送钮（同 SessionPage）。 */
const TOUCH = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;

type LaneState = RaceMemberStatus;

export default function RaceLaneSheet({
  raceId,
  race,
  role,
  onClose,
  onTune,
}: {
  raceId: string;
  race: RaceViewModel<string> | undefined;
  /** 当前打开的角色；关闭动画期间为 null（内容沿用最后一份）。 */
  role: RaceRole | null;
  onClose: () => void;
  /** 调整当前角色（引擎/模型/思考档）：打开 RaceTuneSheet 并预聚焦该角色。 */
  onTune?: (role: RaceRole) => void;
}): JSX.Element {
  const t = useT();
  const locale = useI18nStore((s) => s.locale);
  const showToast = useRemoteStore((s) => s.showToast);
  const stopRaceRole = useRemoteStore((s) => s.stopRaceRole);
  const retryRacer = useRemoteStore((s) => s.retryRacer);
  const resumeRace = useRemoteStore((s) => s.resumeRace);
  const raceMessages = useRemoteStore((s) => s.raceMessages);
  const raceMessageWindows = useRemoteStore((s) => s.raceMessageWindows);
  const loadRaceMessages = useRemoteStore((s) => s.loadRaceMessages);
  const loadOlderRaceMessages = useRemoteStore((s) => s.loadOlderRaceMessages);
  const loadRaceMessageBody = useRemoteStore((s) => s.loadRaceMessageBody);
  const approvals = useRemoteStore((s) => s.approvals);

  // 离场动画期间 role 已置 null：沿用最后一份角色 + 缓存消息，避免标题/正文闪空。
  const lastRoleRef = useRef<RaceRole | null>(null);
  if (role) lastRoleRef.current = role;
  const shownRole = role ?? lastRoleRef.current;
  const laneKey = shownRole ? `${raceId}:${shownRole}` : '';
  const rawMessages = shownRole ? raceMessages[laneKey] : undefined;
  const msgWindow = shownRole ? raceMessageWindows[laneKey] : undefined;
  const winValid = !!msgWindow && (!rawMessages || msgWindow.items === rawMessages);
  const messages = rawMessages ?? msgWindow?.items ?? EMPTY_MESSAGES;
  const handover = shownRole ? race?.roleViews[shownRole]?.contextHandover : undefined;

  const [fetch, setFetch] = useState<{ key: string; state: 'loading' | 'ready' | 'failed' }>({ key: '', state: 'loading' });
  const [reloadNonce, setReloadNonce] = useState(0);

  // 打开期 2s 轮询该角色消息 tail 窗口，关闭即停。
  useEffect(() => {
    if (!role) return;
    const key = `${raceId}:${role}`;
    let alive = true;
    setFetch({ key, state: 'loading' });
    const load = async (): Promise<void> => {
      const ok = await loadRaceMessages(raceId, role);
      if (!alive) return;
      setFetch((prev) => (prev.key === key && prev.state === 'ready' ? prev : { key, state: ok ? 'ready' : 'failed' }));
    };
    void load();
    const timer = window.setInterval(() => void load(), 2000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [raceId, role, loadRaceMessages, reloadNonce]);

  // key 不匹配说明新角色首帧还没发起拉取：按 loading 渲染，防止闪一帧空态。
  const fetchState = fetch.key === laneKey ? fetch.state : 'loading';

  const view = shownRole ? race?.roleViews[shownRole] : undefined;
  const cfg = shownRole ? race?.roles[shownRole] : undefined;
  const sessionId = shownRole ? race?.sessions[shownRole] : undefined;
  const state: LaneState = shownRole && race
    ? view?.memberStatus ??
      (() => {
        const st = roleStatusForStageView(race, shownRole, race.stage);
        return st === 'done' ? 'finished' : st;
      })()
    : 'waiting';

  // 非运行态泳道（已冲线/已停止/等待）在本次打开的首次拉取成功前**不渲染旧缓存**：
  // 缓存可能是上次打开（选手还在跑）时的快照，会把已收笔的回合渲染成「子代理仍在执行」，
  // 与抽屉头「已冲线」自相矛盾。运行态泳道保留旧缓存即刻上屏（近实时直播不闪空）。
  const staleCache = fetchState !== 'ready' && state !== 'running';
  const hasOlder = !staleCache && winValid && hasOlderMessages(msgWindow);
  const gapKey =
    !staleCache && winValid && msgWindow.gap
      ? `${laneKey}:${msgWindow.gap.start}:${msgWindow.gap.end}`
      : '';

  const prependRef = useRef<StreamPanePrependHandle | null>(null);
  const loadingOlderRef = useRef(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const olderOpGenRef = useRef(0);
  const autoGapTriedRef = useRef('');

  useEffect(() => {
    olderOpGenRef.current += 1;
    loadingOlderRef.current = false;
    setLoadingOlder(false);
    autoGapTriedRef.current = '';
  }, [laneKey]);

  const handleLoadOlder = useCallback(
    async (opts: { manual?: boolean; trigger?: 'scroll' | 'program' } = {}): Promise<boolean> => {
      if (!shownRole || loadingOlderRef.current) return true;
      const opGen = ++olderOpGenRef.current;
      const isProgrammatic = opts.trigger === 'program';
      loadingOlderRef.current = true;
      setLoadingOlder(true);
      try {
        const res = await loadOlderRaceMessages(raceId, shownRole, {
          waitForIdle: (shouldAbort) =>
            prependRef.current
              ? prependRef.current.waitForIdle(() => shouldAbort() || olderOpGenRef.current !== opGen)
              : Promise.resolve(true),
          beforeApply: (hasGap) => {
            if (olderOpGenRef.current !== opGen) return;
            prependRef.current?.capture({ viewport: hasGap, preservePin: isProgrammatic });
          },
        });
        return res !== 'failed';
      } finally {
        if (olderOpGenRef.current === opGen) {
          loadingOlderRef.current = false;
          setLoadingOlder(false);
        }
      }
    },
    [raceId, shownRole, loadOlderRaceMessages],
  );

  useEffect(() => {
    if (!gapKey || !role || loadingOlderRef.current || autoGapTriedRef.current === gapKey) return;
    autoGapTriedRef.current = gapKey;
    void handleLoadOlder({ trigger: 'program' });
  }, [gapKey, role, handleLoadOlder]);

  const items = useMemo(
    () =>
      messages.length > 0 && !staleCache
        ? buildRenderItems(messages, {
            hideTurnStats: true,
            taskRunSettled: state !== 'running',
            // 泳道复用同一渲染出口：只有该角色会话真实在跑时才对尾组驻留。
            turnActive: state === 'running',
          })
        : EMPTY_ITEMS,
    [messages, staleCache, state],
  );

  // ── 单角色停止 / 重试 / 换角色 ────────────────────────────────────────
  // 与顶栏「中止」（race.stop → 整场 aborted）严格区分：动作准入统一消费 resolveRaceSurfaceActions。
  const [roleBusy, setRoleBusy] = useState(false);
  const surface = race ? resolveRaceSurfaceActions(race, { platform: 'mobile' }) : null;
  const laneActions = role ? surface?.laneHeader[role] : undefined;
  const canStopRole = Boolean(role && sessionId && laneActions?.showStop);
  const canRetryRole = Boolean(role && sessionId && laneActions?.showRetry);
  // 打断态由页面级横幅独占 ⚙（契约 352 单一入口），抽屉内让位。
  const canTuneRole = Boolean(role && laneActions?.showTune);
  const stopRoleTurn = async (): Promise<void> => {
    if (!role || roleBusy) return;
    setRoleBusy(true);
    try {
      if (!(await stopRaceRole(raceId, role))) showToast(t('raceDecisionError'));
    } finally {
      setRoleBusy(false);
    }
  };
  const retryRoleTurn = async (): Promise<void> => {
    if (!role || roleBusy) return;
    setRoleBusy(true);
    try {
      const isRacer = role === 'racerA' || role === 'racerB' || role === 'racerC';
      if (isRacer) {
        if (!(await retryRacer(raceId, role))) showToast(t('raceDecisionError'));
      } else {
        // 非选手角色没有「只补跑该角色」的通道：重试 = 重跑当前阶段（与桌面
        // AuditCard / JudgePanel 的 ↻ 同语义，走 resume 的阶段调度）。
        await resumeRace(raceId);
      }
    } catch {
      showToast(t('raceDecisionError'));
    } finally {
      setRoleBusy(false);
    }
  };

  // 角色会话等待审批：手机侧唯一应答入口（角色会话不入侧栏）。
  const [approvalOpen, setApprovalOpen] = useState(false);
  const [approvalId, setApprovalId] = useState<string | null>(null);
  const laneApprovals = useMemo(
    () => (approvals ?? []).filter((a) => !!sessionId && a.sessionId === sessionId),
    [approvals, sessionId],
  );
  const approvalCard =
    (approvalId ? laneApprovals.find((a) => a.requestId === approvalId) : undefined) ?? laneApprovals[0];

  useEffect(() => {
    if (!role) {
      setApprovalOpen(false);
      setApprovalId(null);
    }
  }, [role]);

  // ── 💬 人工补充指令（执行者/审计员运行中；含图片附件）─────────────────
  // 只在**正在施工/审计**的角色泳道开放：选手规划/反驳阶段严禁人工插话（会污染
  // 竞赛公平），执行/审计环节才是人机协同的补充通道；角色停跑即无入口。
  const steerRole: RaceSteerableRole | null = shownRole === 'builder' || shownRole === 'auditor' ? shownRole : null;
  const activeLaneActions = shownRole ? surface?.laneHeader[shownRole] : undefined;
  const canSteer = Boolean(role && activeLaneActions?.showSteer);
  const rolePendingSteers = steerRole ? race?.roleViews?.[steerRole]?.pendingSteers : undefined;
  const [steerOpen, setSteerOpen] = useState(false);
  const [steerText, setSteerText] = useState('');
  const [steerImages, setSteerImages] = useState<LocalImage[]>([]);
  /** 非图片文档草稿（PDF / Office / 文本 / 代码）：与图片同生命周期（换道/成功清空）。 */
  const [steerDocs, setSteerDocs] = useState<DraftDocument[]>([]);
  const [steerSending, setSteerSending] = useState(false);
  const [sendingSteers, setSendingSteers] = useState<MobileSendingSteerItem[]>([]);
  const [editingSteer, setEditingSteer] = useState<{ id: string; attachmentCount: number } | null>(null);
  const steerFileRef = useRef<HTMLInputElement>(null);
  /** 文档选择器（与图片选择器分离：accept 白名单不同，共用会互相污染）。 */
  const steerDocRef = useRef<HTMLInputElement>(null);
  // 图片额度按**本角色引擎**取单角色收图口径（omp 5 张、其余 10 张；7MiB 总量）——
  // 不是 race.create 的扇出额度（6 张 / 5MiB，那是对多选手同时抬图的总量收口）。
  const steerImageLimit = imageLimitForEngine(cfg?.engine);
  /** 移除一张草稿图（撤销 blob 预览 URL；与 SessionPage / RaceFireSheet 同款）。 */
  const removeSteerImage = (previewUrl: string): void => {
    if (previewUrl.startsWith('blob:')) {
      try { URL.revokeObjectURL(previewUrl); } catch { /* ignore */ }
    }
    setSteerImages((list) => list.filter((im) => im.previewUrl !== previewUrl));
  };
  /** 泳道代际：关闭/换角色即自增；在途回执的 setState 只落地到发送时的那一代
   *  （否则换道后旧回执会把草稿/发送态写进新泳道，或谎报新泳道的发送结果）。 */
  const steerGenRef = useRef(0);
  useEffect(() => {
    steerGenRef.current += 1;
    setSteerOpen(false);
    setSteerText('');
    setSteerImages([]);
    setSteerDocs([]);
    setSteerSending(false);
    setSendingSteers([]);
    setEditingSteer(null);
  }, [raceId, role]);
  // 角色转停（冲线/失败/等待）立即收起输入器：不给已停的泳道留可发送的假入口。
  useEffect(() => {
    if (!canSteer) setSteerOpen(false);
  }, [canSteer]);

  const makeSteerId = (): string =>
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? `steer-${crypto.randomUUID()}`
      : `steer-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

  const hasEditableSource = Boolean(
    editingSteer && rolePendingSteers?.some((s) => s.id === editingSteer.id && s.status === 'returned'),
  );
  const hasKeptAttachments = Boolean(
    hasEditableSource && (editingSteer?.attachmentCount ?? 0) > 0 && steerImages.length === 0 && steerDocs.length === 0,
  );
  const persistedIds = new Set((rolePendingSteers ?? []).map((s) => s.id));
  const inFlightSendingCount = sendingSteers.filter((s) => !persistedIds.has(s.id)).length;
  const railSteerCount = (rolePendingSteers?.length ?? 0) + inFlightSendingCount;
  const railHasReturned = Boolean(rolePendingSteers?.some((s) => s.status === 'returned'));

  const dispatchSteerRpc = async ({
    text,
    roleAtSend,
    imagesPayload,
    attachmentsPayload,
    timeoutItems,
    fromSteerId,
    attachmentCount,
  }: {
    text: string;
    roleAtSend: RaceSteerableRole;
    imagesPayload?: Array<{ mime: string; dataBase64: string }>;
    attachmentsPayload?: ReturnType<typeof draftDocumentsToPayload>;
    timeoutItems: Array<LocalImage | DraftDocument>;
    fromSteerId?: string;
    attachmentCount: number;
  }): Promise<boolean> => {
    const gen = steerGenRef.current;
    const clientId = makeSteerId();
    setSendingSteers((prev) => [
      ...prev,
      { id: clientId, text, attachmentCount, createdAt: Date.now() },
    ]);
    try {
      const ack = await client.call<{ delivery: 'steered' }>(
        'race.steer',
        {
          raceId,
          role: roleAtSend,
          text,
          clientId,
          ...(fromSteerId ? { fromSteerId } : {}),
          ...(imagesPayload?.length ? { images: imagesPayload } : {}),
          // 文档走独立字段：服务端与 images 合并后统一校验落盘（兼容两代客户端）。
          ...(attachmentsPayload?.length ? { attachments: attachmentsPayload } : {}),
        },
        // 超时随载荷体积缩放（图片 + 文档 + 文本，与发送类 RPC 同口径），基线 30s。
        sendTimeoutMs(timeoutItems, 30_000, text),
      );
      if (ack?.delivery !== 'steered') throw new Error('race_steer_unsupported');
      // 只通知当前仍在看的泳道；换道/离场后的迟到回执不得打断新泳道。
      if (steerGenRef.current === gen) {
        showToast(t('raceLaneSteerSent', { role: t(MOBILE_ROLE_KEYS[roleAtSend]) }));
      }
      void useRemoteStore.getState().refreshRaces?.();
      return steerGenRef.current === gen;
    } catch (err) {
      if (steerGenRef.current === gen) {
        // race.* 的状态/能力拒绝是机器码，给人类读的是「未送达，草稿保留」。
        const reason = err instanceof Error ? err.message : '';
        const fallback = t('raceLaneSteerFailed', { role: t(MOBILE_ROLE_KEYS[roleAtSend]) });
        showToast(
          reason === 'race_not_steerable' || reason === 'race_steer_unsupported' || reason === 'race_invalid_state'
            ? fallback
            : reason.includes('attachment')
              ? attachmentSendErrorMessage(reason)
              : rpcErrorMessage(err, fallback),
        );
      }
      return false;
    } finally {
      if (steerGenRef.current === gen) {
        setSendingSteers((prev) => prev.filter((s) => s.id !== clientId));
      }
    }
  };

  /** 发送补充指令（文本/图片/文档至少其一）。桌面 race.steer 仅在**引擎确认注入**后
   *  回执成功；引擎不支持/当前不可引导/角色未运行一律 4xxx 抛错 —— 失败保留
   *  草稿与附件并如实报错，不做「排队到下一条」假成功（执行/审计常常没有下一条）。 */
  const submitSteer = async (): Promise<void> => {
    const text = steerText.trim();
    const roleAtSend = steerRole;
    if (!roleAtSend || !canSteer || steerSending) return;
    if (!text && steerImages.length === 0 && steerDocs.length === 0 && !hasKeptAttachments) return;
    // 图片配额判据走共享 imageDraftIssue（张数/体积/未编码完成），额度按本角色引擎 —— 超限保留草稿。
    const issue = imageDraftIssue(steerImages, undefined, { limit: steerImageLimit, byteLimit: MOBILE_IMAGE_BASE64_MAX });
    if (issue) {
      showToast(
        issue === 'processing'
          ? t('raceFireImageProcessing')
          : issue === 'count'
            ? locale === 'zh'
              ? `图片最多 ${steerImageLimit} 张`
              : `Max ${steerImageLimit} images`
            : locale === 'zh'
              ? '图片总体积过大，请移除部分图片'
              : 'Images are too large — remove some',
      );
      return;
    }
    // 文档判据走共享 documentDraftIssue（张数 → 处理中 → 类型 → 体积），与 race.steer
    // 服务端口径同源（10 张 / 10MiB）—— 超限保留草稿、不发送；文案映射只走共享
    // documentIssueText（契约 202：不留第二份四出口映射）。
    const docIssue = documentDraftIssue(steerDocs);
    if (docIssue) {
      showToast(documentIssueText(docIssue));
      return;
    }
    // 图片 + 文档合计整帧预算（分桶各自通过仍可能合计超限）。
    if (attachmentTotalIssue(steerImages, steerDocs)) {
      showToast(t('attachmentTooLarge'));
      return;
    }
    const replaceId = hasEditableSource ? editingSteer!.id : undefined;
    const attachmentCount =
      steerImages.length + steerDocs.length || (hasKeptAttachments ? editingSteer!.attachmentCount : 0);
    setSteerSending(true);
    try {
      const ok = await dispatchSteerRpc({
        text,
        roleAtSend,
        imagesPayload: steerImages.length
          ? steerImages.map((im) => ({ mime: im.mime, dataBase64: im.dataBase64 }))
          : undefined,
        attachmentsPayload: steerDocs.length ? draftDocumentsToPayload(steerDocs) : undefined,
        timeoutItems: [...steerImages, ...steerDocs],
        fromSteerId: replaceId,
        attachmentCount,
      });
      if (ok) {
        setSteerText('');
        setSteerImages([]);
        setSteerDocs([]);
        setEditingSteer(null);
        setSteerOpen(false);
      }
    } finally {
      setSteerSending(false);
    }
  };

  const handleCancelSteer = async (steerId: string): Promise<SteerCancelResult> => {
    if (!steerRole) return 'unknown';
    const res = await client.call<SteerCancelResult>('race.cancelSteer', {
      raceId,
      role: steerRole,
      steerId,
    });
    void useRemoteStore.getState().refreshRaces?.();
    return res;
  };

  const handleDismissSteer = async (steerId: string): Promise<void> => {
    if (!steerRole) return;
    await client.call<{ ok: boolean }>('race.dismissSteer', {
      raceId,
      role: steerRole,
      steerId,
    });
    void useRemoteStore.getState().refreshRaces?.();
  };

  const handleResendSteer = async (item: RacePendingSteer): Promise<void> => {
    if (!steerRole || !canSteer) return;
    await dispatchSteerRpc({
      text: item.text,
      roleAtSend: steerRole,
      timeoutItems: [],
      fromSteerId: item.id,
      attachmentCount: item.attachmentCount,
    });
  };

  const handleEditSteer = (item: RacePendingSteer): void => {
    if (!canSteer) return;
    setSteerText(item.text);
    setSteerImages([]);
    setSteerDocs([]);
    setEditingSteer({ id: item.id, attachmentCount: item.attachmentCount });
    setSteerOpen(true);
  };

  useBackIntercept(!!role, onClose, { modal: 'race-lane' });
  useBackIntercept(approvalOpen, () => setApprovalOpen(false), { modal: 'race-lane-approval' });
  useBackIntercept(steerOpen, () => setSteerOpen(false), { modal: 'race-lane-steer' });

  const awaiting = laneApprovals.length > 0;
  // 身份必须稳定：每次渲染新建 ctx 会让 RenderItemNode 的 memo 全部失效（契约 315）。
  const ctx = useMemo<StreamRenderContext>(
    () => ({
      sessionEngine: cfg?.engine,
      sessionModelId: cfg?.modelId,
      onToast: showToast,
      onOpenApproval: (requestId) => {
        setApprovalId(requestId);
        setApprovalOpen(true);
      },
      onCopyUserPrompt: (text) => {
        // copyText 永不抛（非安全上下文下 navigator.clipboard 是 undefined），
        // 用返回值决定提示：旧写法的 .catch 接不住属性访问的同步抛。
        void copyText(text).then((ok) => showToast(t(ok ? 'copied' : 'copyFailed')));
      },
      hideUndo: true,
      busy: state === 'running',
      awaiting,
      renderToolCall: renderToolStandalone,
    }),
    [cfg?.engine, cfg?.modelId, showToast, state, awaiting, t],
  );

  const displayStatus =
    shownRole && race
      ? resolveRaceRoleDisplayStatus({
          role: shownRole,
          stage: race.stage,
          repairRound: race.repairRound,
          status: state,
        })
      : state;
  const stateText = mobileRoleDisplayText(t, displayStatus);
  const stateColor = state === 'running' ? 'var(--accent)' : state === 'stopped' ? 'var(--warn)' : 'var(--ink-faint)';
  // 模型位走 engineRoleModelLabel：claude 别名槽位被网关转接时显示真实模型名
  // （裸 sonnet 会被误读成「跑的就是 Sonnet」）。
  const modelText = cfg ? engineRoleModelLabel(cfg.engine, cfg.modelId, race?.modelLabels, locale, { short: true }) : '';
  const meta = [cfg?.engine, modelText, cfg?.effort].filter(Boolean).join(' · ');
  const roleLabel = shownRole ? t(MOBILE_ROLE_KEYS[shownRole]) : '';
  const firstLoad = fetchState === 'loading';
  const planDock = Boolean(approvalCard && isPlanReviewSurface(approvalCard));

  return (
    <>
      <Sheet open={!!role} onClose={onClose} dock cardClassName="h-[82vh] p-0">
        <div className="shrink-0 border-b" style={{ borderColor: 'color-mix(in srgb, var(--line) 55%, transparent)' }}>
          <div className="flex items-start justify-between gap-2 px-4 pt-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <span
                className={`relative flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-all duration-300 ${
                  state === 'running' ? 'ring-1.5 ring-accent/35 shadow-sm' : ''
                }`}
                style={{
                  border: '1px solid var(--line)',
                  background: state === 'running' ? 'color-mix(in srgb, var(--accent) 12%, var(--bg-hover))' : 'var(--bg-hover)',
                }}
                aria-hidden
              >
                {cfg ? (
                  <EngineIcon engine={cfg.engine} size={15} />
                ) : (
                  <span className="text-[13px] font-semibold text-ink-soft">
                    {shownRole ? t(MOBILE_ROLE_SHORT_KEYS[shownRole]) : ''}
                  </span>
                )}
                {state === 'running' && <PlanetOrbit targetSize={32} />}
              </span>
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="truncate text-[14px] font-semibold text-ink">
                    {roleLabel} · {t('racePageLaneMessages')}
                  </span>
                </div>
                {meta && (
                  <div className="mt-0.5 truncate font-mono text-[10.5px] text-ink-faint">
                    {meta}
                  </div>
                )}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-0.5">
              {/* 单角色停止 / 重试 / 换角色：与顶栏「中止」解耦（只动当前角色）。
                  触屏无 hover → 常驻可见（契约 346），热区 28px。 */}
              {canStopRole && (
                <button
                  type="button"
                  disabled={roleBusy}
                  onClick={() => void stopRoleTurn()}
                  className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-err/10 active:text-err disabled:opacity-40"
                  aria-label={t('raceStopRole')}
                >
                  <Square size={12} fill="currentColor" />
                </button>
              )}
              {canRetryRole && (
                <button
                  type="button"
                  disabled={roleBusy}
                  onClick={() => void retryRoleTurn()}
                  className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink disabled:opacity-40"
                  aria-label={t('raceRetry')}
                >
                  <RotateCcw size={15} />
                </button>
              )}
              {canTuneRole && onTune && role && (
                <button
                  type="button"
                  onClick={() => onTune(role)}
                  className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
                  aria-label={t('raceTuneAdjust')}
                >
                  <SlidersHorizontal size={15} />
                </button>
              )}
              {canSteer && (
                <button
                  type="button"
                  onClick={() => setSteerOpen((v) => !v)}
                  className={`relative flex h-7 w-7 items-center justify-center rounded-full transition active:scale-90 active:bg-bg-hover ${
                    steerOpen ? 'text-accent' : 'text-ink-faint active:text-ink'
                  }`}
                  aria-label={t('raceLaneSteer')}
                  aria-expanded={steerOpen}
                >
                  <MessageCircle size={15} />
                  {railSteerCount > 0 && (
                    <span
                      className="absolute -right-0.5 -top-0.5 flex h-3.5 min-w-[14px] items-center justify-center rounded-full px-1 text-[9px] font-bold leading-none text-white"
                      style={{ background: railHasReturned ? 'var(--warn)' : 'var(--accent)' }}
                    >
                      {railSteerCount}
                    </span>
                  )}
                </button>
              )}
              <button
                type="button"
                onClick={onClose}
                className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
                aria-label={t('close')}
              >
                <X size={15} />
              </button>
            </div>
          </div>
          <div className="flex items-center gap-1.5 px-4 pb-2.5 pt-1.5 text-[10.5px]">
            {(state === 'stopped' || state === 'waiting' || displayStatus === 'pending_review') && (
              <span style={mobileMemberDotStyle(state === 'stopped' ? 'stopped' : 'waiting')} />
            )}
            <span style={{ color: stateColor, fontWeight: state === 'running' ? 500 : 400 }}>{stateText}</span>
            <RaceRoleElapsed
              raceId={race?.id ?? ''}
              stage={race?.stage ?? 'config'}
              role={shownRole}
              view={view}
              running={state === 'running'}
              prefix="· "
              className="text-[10.5px] leading-normal"
            />
            {(view?.inputTokens != null || view?.outputTokens != null) && (
              <span className="ml-auto shrink-0 font-mono tabular-nums" style={{ color: 'var(--ink-faint)' }}>
                ↑ {fmtTokens(view?.inputTokens)} · ↓ {fmtTokens(view?.outputTokens)}
              </span>
            )}
          </div>
        </div>

        {/* 人工补充指令输入器（执行者/审计员运行中）：钉在头部与消息流之间 ——
            shrink-0 定高、消息流 min-h-0 flex-1 自适应收缩，不遮挡流内容。
            与桌面 RaceLane 内嵌 steering 框同构：Enter 发送 / Shift+Enter 换行 /
            Esc 收起；触屏不拦截 Enter（换行交给原生），发送只走发送钮。
            图片附件沿用手机端统一选图闸口（仅图片、压缩、按本角色引擎的张数/体积上限）。 */}
        {steerOpen && canSteer && (
          <div className="shrink-0 px-4 pb-3 pt-0">
            <textarea
              value={steerText}
              onChange={(e) => setSteerText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !TOUCH) {
                  e.preventDefault();
                  void submitSteer();
                } else if (e.key === 'Escape') {
                  setSteerOpen(false);
                }
              }}
              placeholder={t('raceLaneSteerPlaceholder')}
              rows={2}
              autoFocus
              enterKeyHint={TOUCH ? 'enter' : 'send'}
              className="no-scrollbar max-h-[120px] min-h-[48px] w-full resize-none rounded-xl border border-line bg-bg-input px-3 py-2 text-[13px] leading-snug text-ink outline-none placeholder:text-ink-faint focus:border-accent"
            />
            {steerImages.length > 0 && (
              <div className="mt-1.5 flex gap-1.5 overflow-x-auto py-0.5 no-scrollbar">
                {steerImages.map((im) => (
                  <div key={im.previewUrl} className="relative shrink-0 pt-1.5 pr-1.5">
                    <img
                      src={im.previewUrl}
                      alt=""
                      className="h-12 w-12 rounded-lg object-cover"
                      style={{ border: '1px solid var(--line)' }}
                    />
                    <button
                      type="button"
                      onClick={() => removeSteerImage(im.previewUrl)}
                      className="absolute right-0 top-0 flex h-4 w-4 items-center justify-center rounded-full text-white shadow-sm transition active:scale-90"
                      style={{ background: 'var(--err)' }}
                      aria-label={t('raceLaneSteerRemoveImage')}
                    >
                      <X size={10} strokeWidth={2.5} />
                    </button>
                  </div>
                ))}
              </div>
            )}
            {steerDocs.length > 0 && (
              <div className="mt-1.5 flex gap-1.5 overflow-x-auto py-0.5 no-scrollbar">
                {steerDocs.map((doc) => (
                  <AttachmentChip
                    key={doc.key}
                    name={doc.name}
                    mime={doc.mime}
                    size={doc.size}
                    compact
                    onRemove={() => setSteerDocs((prev) => prev.filter((item) => item.key !== doc.key))}
                  />
                ))}
              </div>
            )}
            {hasKeptAttachments && (
              <div className="mt-1.5 text-[11px]" style={{ color: 'var(--warn)' }}>
                {t('raceSteerEditKeepAttachments', { n: editingSteer!.attachmentCount })}
              </div>
            )}
            <div className="mt-1.5 flex items-center gap-2">
              {/* 隐藏选择器统一走共享 HiddenAttachmentInput（契约 202：不再手写第二份
                  屏幕外 input；相册/文件两通道同一派发纪律，契约 358）。 */}
              <HiddenAttachmentInput
                inputRef={steerFileRef}
                accept="image/*"
                onFiles={(files) => addImageFiles(files, steerImages, setSteerImages, showToast, {
                  limit: steerImageLimit,
                  byteLimit: MOBILE_IMAGE_BASE64_MAX,
                })}
              />
              <HiddenAttachmentInput
                inputRef={steerDocRef}
                accept={DRAFT_DOCUMENT_ACCEPT}
                onFiles={(files) =>
                  addDocumentFiles(files, steerDocs, setSteerDocs, showToast, {
                    imageTarget: {
                      images: steerImages,
                      setImages: setSteerImages,
                      limit: steerImageLimit,
                      byteLimit: MOBILE_IMAGE_BASE64_MAX,
                    },
                  })
                }
              />
              <button
                type="button"
                onClick={() => triggerImagePicker(steerFileRef.current)}
                className="flex shrink-0 items-center gap-1 rounded-lg border px-2 py-1 text-[11.5px] text-ink-faint transition active:bg-bg-hover active:text-ink"
                style={{ borderColor: 'var(--line)' }}
              >
                <ImagePlus size={12} /> {t('addImage')}
              </button>
              <button
                type="button"
                onClick={() => triggerDocumentPicker(steerDocRef.current)}
                className="flex shrink-0 items-center gap-1 rounded-lg border px-2 py-1 text-[11.5px] text-ink-faint transition active:bg-bg-hover active:text-ink"
                style={{ borderColor: 'var(--line)' }}
              >
                <Paperclip size={12} /> {t('addFile')}
              </button>
              <div className="ml-auto flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setSteerOpen(false)}
                  className="rounded-lg px-2.5 py-1 text-[11.5px] text-ink-faint transition active:scale-95 active:bg-bg-hover active:text-ink"
                >
                  {t('cancel')}
                </button>
                <button
                  type="button"
                  onClick={() => void submitSteer()}
                  disabled={
                    steerSending ||
                    (!steerText.trim() && steerImages.length === 0 && steerDocs.length === 0 && !hasKeptAttachments)
                  }
                  className="flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1 text-[11.5px] font-semibold text-white transition active:scale-95 disabled:opacity-40"
                >
                  {steerSending && <BrandSpinner size={10} color="#fff" />}
                  {t('send')}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* 泳道也渲染工具卡（StreamPane → RenderItemNode）：注入本角色会话 id 与
            **race 面的取回通道** —— 角色会话带 raceId，`session.messageBody` 的守卫会
            按 4004 拒，必须走 `race.messageBody {raceId, role}`（信任边界与 race.messages 一致）。 */}
        <SessionIdContext.Provider value={sessionId ?? ''}>
        <MessageBodyFetcherContext.Provider
          value={
            shownRole && sessionId
              ? (messageId) => loadRaceMessageBody(raceId, shownRole, sessionId, messageId)
              : null
          }
        >
        {/* Workflow 子代理转录同款：泳道内「查看执行过程」走 race.workflowTranscript
            （角色会话被 session 面守卫 4004 拒；无覆盖时 TurnParts 回退会话面通道）。 */}
        <WorkflowTranscriptFetcherContext.Provider
          value={
            shownRole
              ? (messageId, agentId) =>
                  client.call<RemoteWorkflowAgentTranscript>(
                    'race.workflowTranscript',
                    { raceId, role: shownRole, messageId, agentId },
                    30_000,
                  )
              : null
          }
        >
        <StreamPane
          items={items}
          ctx={ctx}
          scrollKey={laneKey}
          hasOlder={hasOlder}
          loadingOlder={loadingOlder}
          onLoadOlder={handleLoadOlder}
          prependHandleRef={prependRef}
          before={<>
          {handover && (
            <div className="mb-2.5 flex items-start justify-center gap-1.5 px-3 text-center text-[11px] leading-5" style={{ color: 'var(--ink-faint)' }} data-testid="race-context-handover">
              <GitFork size={12} className="mt-1 shrink-0 rotate-180" />
              <span className="min-w-0" data-testid="race-context-handover-copy">
                <span className="block">{t(handover.pending ? 'raceContextHandoverPending' : handover.channel === 'native' ? 'raceContextInjectedNative' : 'raceContextInjectedText', { n: handover.turns })}</span>
                {(handover.truncated || (handover.droppedTurns ?? 0) > 0 || (handover.droppedToolOutputs ?? 0) > 0) && (
                  <span className="block" data-testid="race-context-handover-trimmed">· {t('raceContextHandoverTrimmed')}</span>
                )}
              </span>
            </div>
          )}
          {laneApprovals.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  setApprovalId(laneApprovals[0]!.requestId);
                  setApprovalOpen(true);
                }}
                className="mb-2.5 flex w-full items-center gap-2 rounded-xl border px-3 py-2 text-left transition active:scale-[0.99]"
                style={{
                  borderColor: 'color-mix(in srgb, var(--warn) 35%, transparent)',
                  background: 'color-mix(in srgb, var(--warn) 10%, transparent)',
                }}
              >
                <CircleAlert size={14} className="shrink-0" style={{ color: 'var(--warn)' }} />
                <span className="min-w-0 flex-1">
                  <span className="block text-[12px] font-medium" style={{ color: 'var(--ink)' }}>
                    {t('approvalTitle')}
                  </span>
                  <span className="block truncate text-[11px]" style={{ color: 'var(--ink-faint)' }}>
                    {laneApprovals[0]!.title}
                  </span>
                </span>
                <span className="shrink-0 text-[11px] font-medium" style={{ color: 'var(--warn)' }}>
                  {t('reviewApproval')} {'›'} 
                </span>
              </button>
          )}
        </>} empty={fetchState === 'failed' ? (
              <div className="flex h-full min-h-40 flex-col items-center justify-center gap-2 text-[12px]" style={{ color: 'var(--ink-faint)' }}>
                <span>{t('raceLaneLoadFailed')}</span>
                <button
                  type="button"
                  onClick={() => setReloadNonce((n) => n + 1)}
                  className="rounded-lg border px-3 py-1"
                  style={{ borderColor: 'var(--line)', color: 'var(--ink-soft)' }}
                >
                  {t('raceRetry')}
                </button>
              </div>
            ) : firstLoad || state === 'running' ? (
              <div className="flex h-full min-h-40 flex-col items-center justify-center gap-3">
                <BrandHero size={firstLoad && state !== 'running' ? 44 : 48} />
                <span className="text-[12px]" style={{ color: 'var(--ink-faint)' }}>
                  {firstLoad && state !== 'running' ? t('loading') : t('raceWaitingOutput')}
                </span>
              </div>
            ) : (
              <div className="flex h-full min-h-40 items-center justify-center text-[12px]" style={{ color: 'var(--ink-faint)' }}>
                {t('raceNoOutput')}
              </div>
            )}
        />
        </WorkflowTranscriptFetcherContext.Provider>
        </MessageBodyFetcherContext.Provider>
        </SessionIdContext.Provider>
        <RaceSteerRail
          pendingSteers={rolePendingSteers}
          sendingSteers={sendingSteers}
          onCancel={steerRole ? handleCancelSteer : undefined}
          onResend={canSteer && steerRole ? handleResendSteer : undefined}
          onEdit={canSteer && steerRole ? handleEditSteer : undefined}
          onDismiss={steerRole ? handleDismissSteer : undefined}
        />
      </Sheet>

      {/* 等待审批直通应答（嵌套 Sheet 盖在执行过程之上；应答成功后 approval.resolved
          推送把卡片移出列表，本层随之自动收起）。 */}
      <Sheet
        open={approvalOpen && !!approvalCard}
        onClose={() => setApprovalOpen(false)}
        dock={planDock}
        cardClassName={planDock ? 'h-[85vh] max-h-[88vh] flex flex-col p-0' : ''}
      >
        {approvalCard && (
          <ApprovalCard
            key={approvalCard.requestId}
            card={approvalCard}
            dock={planDock}
            onSnooze={() => setApprovalOpen(false)}
            onDone={() => undefined}
          />
        )}
      </Sheet>
    </>
  );
}
