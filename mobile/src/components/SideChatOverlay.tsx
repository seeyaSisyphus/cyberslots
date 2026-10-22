/**
 * SideChatOverlay — 分支对话全屏覆盖层（桌面 SideChatPanel 的移动端对等物）。
 *
 * - 打开：SessionPage 标题菜单「分支对话」→ 乐观挂载本层（branch=null 占位态
 *   内 BrandHero loading），sidechat.open 返回后原地填充（服务端幂等：同父
 *   已有活分支直接复用并返回）；失败层内错误卡 + 重试/返回，不弹回对话页；
 *   分支会话永不进首页列表，事件按 id 分键推送；
 * - 消息区：分支历史 = fork 时全量复制父会话 + 分支内新消息；种子历史仅作
 *   上下文，UI 只渲染 forkSeedCount 之后的新消息，向上分页也止于种子边界；
 * - 迷你 composer：textarea + 图片/文档附件 + 语音输入 + 发送/停止 + 模型/思考深度切换
 *   （无斜线/排队 —— session.enqueue 未对分支放行，busy 时发送钮变停止钮）；
 * - 返回钮只关覆盖层（分支保留，下次打开幂等复用）；删除钮 sidechat.close
 *   阅后即焚；打开期间借 session.listChanged 探活，4004 = 桌面侧已删即关层。
 *
 * 进出场：TerminalOverlay 同款 sheet-dock 动画，但状态机内置 —— requestClose
 * 只播离场，动画播完（mounted=false）才回调 onClose 让父级真正卸载。
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { GitFork, CircleAlert, Image as ImageIcon, Mic, Paperclip, Square, Trash2 } from 'lucide-react';

import type { RemoteMessage, SidechatOpenResult } from '../rpc/protocol';

// 共享真源泛型落地为手机端消息类型（本地别名）。
type RenderItem = RenderItemOf<RemoteMessage>;
type StreamItem = StreamItemOf<RemoteMessage>;
import { RpcError } from '../rpc/client';
import { OLDER_PAGE_MAX_WITH_ANCHOR, client, fetchOlderPage, loadRuntime, loadTailWindow, useRemoteStore, type DraftDocument, type LocalImage } from '../store/remoteStore';
import { MessageBubble } from './MessageBubble';
import { DocumentDraftRow, HiddenAttachmentInput, ImageDraftRow } from './AttachmentDraftRow';
import { Lightbox } from './Lightbox';
import { BrandSpinner } from './BrandSpinner';
import { BrandHero } from './BrandHero';
import { VoiceInputOverlay } from './VoiceInputOverlay';
import { resolveLiveOptions, VoiceClientHolder } from '../services/stt/voiceClient';
import { spliceVoiceText, sentenceDedupeKey, type TextSelection } from '../services/stt/sttInsert';
import { ContextRing, ModelEffortPicker } from './SessionToolbar';
import { ActivityGroup, Ic, ThinkingBlock, ToolStandalone, TurnStats, WorkedForRow, useTurnTexts } from './TurnParts';
import { SessionIdContext } from './sessionScope';
import { buildStream, foldFinishedTurns, hasVisibleActivity, shouldShowWorkingTail, type RenderItemOf, type StreamItemOf } from '@shared/turnFold';
import { summarizeTurnMetrics } from '@shared/usageSummary';
import { mergeStreamEcho } from './turnFold';
import { useEnterLeave } from '../hooks/useEnterLeave';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { useDripText } from '../hooks/useDripText';
import { useKeyboardInset } from '../hooks/useKeyboardInset';
import { useTurnCosts } from '../hooks/useTurnCosts';
import { useDocumentDrafts } from '../hooks/useDocumentDrafts';
import { useT, useI18nStore } from '../i18n';
import { haptics } from '../services/haptics';
import { copyText } from '../services/clipboard';
import { addImageFiles, cacheUserImages, getCachedUserImages, sendTimeoutMs, triggerImagePicker } from '../services/images';
import {
  attachmentSendErrorMessage,
  attachmentTotalIssue,
  DRAFT_DOCUMENT_ACCEPT,
  documentDraftIssue,
  documentIssueText,
  draftDocumentsToPayload,
  mergeAttachmentPayload,
} from '../services/attachments';
import { imageDraftIssue, imageLimitForEngine, MOBILE_IMAGE_BASE64_MAX } from '@shared/mobileImagePolicy';
import { emptyWindow, mergeGapWindow, mergeOlderWindow, mergeTailWindow, olderPageAnchorId, renderItemKey, type MessageWindow } from '../pages/messageWindow';

/** turnEnded/invalidate 后的三段式 refetch 节奏（同 SessionPage）。 */
const REFETCH_DELAYS = [300, 1200, 4000];
/** 尾部刷新窗口（分支消息量小，与 SessionPage 同值即可）。 */
const REFRESH_TAIL = 140;
/** 历史前插分页大小。 */
const OLDER_CHUNK = 150;

/** 触屏设备不拦截 Enter（虚拟键盘无 Shift，换行只能靠 Enter；同 SessionPage）。 */
const TOUCH = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;

/** 是否还有更早内容可加载（止于种子边界：fork 前的父会话历史不翻页）。 */
function hasOlderBeyondSeed(w: MessageWindow, seed: number): boolean {
  return w.start > seed || (w.gap != null && w.gap.end > seed);
}

export default function SideChatOverlay({
  branch,
  opening,
  onRetry,
  onClose,
  onToast,
}: {
  /** 分支 meta 投影；null = sidechat.open 在途或失败（乐观挂载占位态）。 */
  branch: SidechatOpenResult | null;
  /** sidechat.open 在途：占位态显示 BrandHero loading；false 且 branch=null 为失败态。 */
  opening: boolean;
  /** 失败态「重试」回调（父级重新发起 sidechat.open）。 */
  onRetry: () => void;
  onClose: () => void;
  onToast?: (msg: string) => void;
}): JSX.Element | null {
  const t = useT();
  const isZh = useI18nStore((s) => s.locale) === 'zh';
  const sessionId = branch?.id ?? '';
  /** fork 时从父会话继承的历史条数：仅作上下文，渲染与分页都止于该边界。 */
  const seed = branch?.forkSeedCount ?? 0;
  const toast = useCallback(
    (msg: string, opts?: { duration?: number }): void => {
      if (onToast) onToast(msg);
      else useRemoteStore.getState().showToast(msg, opts);
    },
    [onToast],
  );

  // ── 进出场状态机（内置）：离场播 sheet-dock-out 后才真正卸载。 ──
  const [open, setOpen] = useState(true);
  const { mounted, leaving } = useEnterLeave(open, 220);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    if (!mounted) onCloseRef.current();
  }, [mounted]);
  const requestClose = useCallback((): void => setOpen(false), []);
  useBackIntercept(open, requestClose, { modal: 'sidechat' });

  // ── 数据订阅（store 天然按 id 分键，分支 id 对列表外无副作用）──
  const stream = useRemoteStore((s) => s.streamBySession[sessionId]);
  const dispatching = useRemoteStore((s) => !!s.dispatching[sessionId]);
  const invalidated = useRemoteStore((s) => s.messagesInvalidated[sessionId] ?? 0);
  const runtime = useRemoteStore((s) => s.runtimeBySession[sessionId]);
  const setRuntime = useRemoteStore((s) => s.setRuntime);

  /** 已加载消息窗口（全局下标标定；种子历史可能部分在窗内，渲染时切片）。 */
  const [msgWindow, setMsgWindow] = useState<MessageWindow>(() => emptyWindow(sessionId));
  const windowRef = useRef<MessageWindow>(msgWindow);
  windowRef.current = msgWindow;
  const messages = msgWindow.items;
  /** 首次尾部拉取完成：区分「加载中」与「空分支」。 */
  const [tailLoaded, setTailLoaded] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const loadingOlderRef = useRef(false);
  /** 乐观回显：发送成功即上屏，refetch 拉到同 id / 同文本后撤下。 */
  const [pending, setPending] = useState<RemoteMessage[]>([]);
  const [sending, setSending] = useState(false);
  /** 分支回合在跑：发送成功置位，session.turnEnded 复位；打开即进行中的回合
   *  取 sidechat.open 返回的 meta 状态兜底（乐观挂载时初始为 null，结果到达
   *  后由下方 [branch] 同步 effect 补判，见注释）。 */
  const [running, setRunning] = useState(
    () => branch?.status === 'starting' || branch?.status === 'running' || branch?.status === 'awaiting',
  );
  const [stopping, setStopping] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [input, setInput] = useState('');
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const adjustInputHeight = useCallback(() => {
    const el = inputRef.current;
    if (!el) return;
    const prevScrollTop = el.scrollTop;
    el.style.height = 'auto';
    const nextHeight = Math.min(82, Math.max(52, el.scrollHeight));
    el.style.height = `${nextHeight}px`;
    if (prevScrollTop > 0) {
      el.scrollTop = prevScrollTop;
    }
  }, []);
  useLayoutEffect(() => {
    adjustInputHeight();
  }, [input, adjustInputHeight]);
  useEffect(() => {
    window.addEventListener('resize', adjustInputHeight);
    return () => window.removeEventListener('resize', adjustInputHeight);
  }, [adjustInputHeight]);
  const settings = useRemoteStore((s) => s.settings);
  // ── STT 语音识别状态机（与 SessionPage 同构；Sidechat 也支持语音输入）──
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
  const sttInputRef = useRef(input);
  sttInputRef.current = input;

  /** 实时记录用户在 Sidechat 输入框中的光标/选区位置 */
  const recordSelection = useCallback((targetEl?: HTMLTextAreaElement | null) => {
    const el = targetEl ?? inputRef.current;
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
  // 图片附件草稿按分支 id 存 store（切出/重开覆盖层不丢；同 SessionPage 机制）。
  const draftImages = useRemoteStore((s) => s.draftImages[sessionId]);
  const setDraftImages = useRemoteStore((s) => s.setDraftImages);
  const images = draftImages ?? [];
  // 文档草稿走共享 hook（状态/选择器/读取/发送前判据收口，SideChat 只做接线）。
  const { docs, setDocs, docInputRef, pickDocuments, addFiles, removeDocument, ensureDocsSendable } =
    useDocumentDrafts(sessionId, toast);
  /** 分支会话引擎的图片张数额度（omp=5，其余=10；与主会话同一真源）。 */
  const imageLimit = imageLimitForEngine(branch?.engine);
  const setImages = useCallback(
    (update: Parameters<typeof setDraftImages>[1]): void => {
      setDraftImages(sessionId, update);
    },
    [sessionId, setDraftImages],
  );
  /** 乐观气泡的本机图片预览（object URL，按 messageId 键控，同 SessionPage）。 */
  const [previews, setPreviews] = useState<Record<string, string[]>>({});
  /** 历史用户消息图片 data URL（session.getUserImages 拉取，按 messageId 缓存）。 */
  const [userImages, setUserImages] = useState<Record<string, string[]>>(() => getCachedUserImages(sessionId) ?? {});
  const userImageFetchingRef = useRef<Set<string>>(new Set());
  const userImageMissedRef = useRef<Set<string>>(new Set());
  /** 输入框缩略图点击后的全屏预览索引（多图共用灯箱可左右滑动切换；index=null 即关闭）。 */
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const listRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const [hasScrolledTop, setHasScrolledTop] = useState(false);
  /** 前插滚动补偿：插入前的 scrollHeight/scrollTop（简易版锚点）。 */
  const prependCompRef = useRef<{ height: number; top: number } | null>(null);

  const busy = sending || running || dispatching;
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
    // 同步结算路径（发送/重开/切分支/卸载）客户端可能仍在录音：必须停止采集释放麦克风。
    // 冲刷在途时为无害重入（stop 幂等，迟到的 onStopped 已被上方 epoch 封死）。
    sttClientRef.current?.stop();
    const voiceParts = [sttFinalTextRef.current.trim(), sttInterimRef.current.trim()].filter(Boolean);
    const voiceText = voiceParts.join(' ');
    const base = explicitBase !== undefined ? explicitBase : sttInputRef.current;
    let next = base;

    if (voiceText) {
      const spliceRes = spliceVoiceText(base, sttSelectionRef.current, voiceText);
      next = spliceRes.text;
      sttInputRef.current = next;
      setInput(next);
      const nextCursor = spliceRes.cursor;
      sttSelectionRef.current = { start: nextCursor, end: nextCursor };

      const targetEl = inputRef.current;
      if (targetEl) {
        requestAnimationFrame(() => {
          try {
            targetEl.setSelectionRange(nextCursor, nextCursor);
          } catch {
            // ignore
          }
        });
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
    return explicitBase !== undefined ? explicitBase : sttInputRef.current;
  }, [completeVoiceFinish]);

  const stopVoiceInput = useCallback((): void => {
    finishVoiceInput();
  }, [finishVoiceInput]);

  const startVoiceInput = useCallback(async (): Promise<void> => {
    if (sttActiveRef.current) return;
    if (sttFinishingRef.current) {
      // 上一轮收尾冲刷未完成：先同步结算（上轮文本立即落框）再开新录音，杜绝快速重开丢字
      completeVoiceFinish();
    }
    sttActiveRef.current = true;
    // 开始录音前主动快照一次当前输入框光标位置
    const targetEl = inputRef.current;
    if (targetEl) {
      sttSelectionRef.current = {
        start: targetEl.selectionStart,
        end: targetEl.selectionEnd,
      };
    }
    // 读 store 最新 settings（闭包捕获值可能因异步 hydrate 或设置变更而过期）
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
      await clientInstance.start(
        sessionId,
        {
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
            toast(err.message || '语音识别出错');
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
      toast(err instanceof Error ? err.message : '语音识别出错');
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
  }, [sessionId, toast, completeVoiceFinish]);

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

  // 卸载/切分支时中止语音识别并清空状态与选区。
  useEffect(() => {
    sttActiveRef.current = false;
    sttFinishingRef.current = false;
    if (sttFlushTimerRef.current !== null) {
      clearTimeout(sttFlushTimerRef.current);
      sttFlushTimerRef.current = null;
    }
    setSttActive(false);
    setSttReady(false);
    setSttFinalText('');
    setSttInterim('');
    setSttVolume(0);
    sttFinalTextRef.current = '';
    sttInterimRef.current = '';
    sttLastPromotedRef.current = '';
    sttSelectionRef.current = null;
    return () => {
      // 切分支/卸载前先把在途识别（含收尾冲刷窗口）同步结算落框，杜绝整段丢弃
      completeVoiceFinishRef.current();
      sttEpochRef.current += 1;
      sttClientRef.current?.abort();
      sttActiveRef.current = false;
    };
  }, [sessionId]);
  // 语音输入进行中优先把系统返回键用于停止录音，而不是关闭 Sidechat。
  useBackIntercept(sttActive, stopVoiceInput, { modal: 'voice-input' });
  // 删除确认弹层打开时，系统返回键先关确认层。
  useBackIntercept(showDeleteConfirm, () => setShowDeleteConfirm(false), { modal: 'sidechat-delete-confirm' });

  // ── 挂载：清该分支 id 的 stream/dispatching 残留（上次打开期间的回合收尾推送
  //    可能在后台/断线窗口丢失，只清这一个 id），再拉尾部窗口 + runtime。
  //    sessionId 空串 = 乐观占位态（branch 未回），不发任何 RPC；结果到达后
  //    sessionId 变化触发本 effect 重跑走正常拉取。 ──
  useEffect(() => {
    if (!sessionId) return;
    // 占位态→结果到达（sessionId '' → 真实 id）：msgWindow 以空串挂载，合并
    // 函数保序沿用旧 window.sessionId，必须先重挂新 id 的空窗口再拉取，否则
    // loadOlder 的 `snap.sessionId !== sessionId` 守卫会永久拦掉向上分页。
    setMsgWindow(emptyWindow(sessionId));
    const st = useRemoteStore.getState();
    const d = { ...st.dispatching };
    const s = { ...st.streamBySession };
    delete d[sessionId];
    delete s[sessionId];
    useRemoteStore.setState({ dispatching: d, streamBySession: s });
    let alive = true;
    void loadTailWindow(sessionId, REFRESH_TAIL)
      .then((r) => {
        if (!alive) return;
        setMsgWindow((cur) => mergeTailWindow(cur, r.total, r.items));
        setTailLoaded(true);
      })
      .catch(() => undefined);
    void loadRuntime(sessionId)
      .then((v) => {
        if (alive) setRuntime(sessionId, v);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [sessionId, setRuntime]);

  // ── 乐观挂载补判：running 的 useState 兜底只在挂载时跑一次，而乐观流程挂载时
  //    branch 还是 null —— 结果到达（引用变化 null→result）时按 meta 状态补一次
  //    「打开即进行中」判定。branch 引用一次打开周期内只变一次，不会覆盖后续
  //    发送/turnEnded 维护的进行态。 ──
  useEffect(() => {
    if (!branch) return;
    setRunning(branch.status === 'starting' || branch.status === 'running' || branch.status === 'awaiting');
  }, [branch]);

  /** 尾部刷新（invalidate/发送对账共用）：合并保留已前插历史，顺带对账乐观气泡。 */
  const refetch = useCallback(
    async (expectId?: string): Promise<boolean> => {
      try {
        const r = await loadTailWindow(sessionId, REFRESH_TAIL);
        setMsgWindow((cur) => mergeTailWindow(cur, r.total, r.items));
        setTailLoaded(true);
        if (expectId && r.items.some((m) => m.id === expectId)) {
          setPending((p) => p.filter((x) => x.id !== expectId));
          return true;
        }
        // 兜底：按文本+时间窗对账，防止双气泡。
        setPending((p) =>
          p.filter((x) => {
            if (x.kind !== 'user') return true;
            return !r.items.some((m) => m.kind === 'user' && m.text === x.text && m.createdAt >= x.createdAt - 60_000);
          }),
        );
        return expectId == null;
      } catch {
        return false;
      }
    },
    [sessionId],
  );

  // 三段式：invalidate 计数变化 → 300/1200/4000ms 各试一次（同 SessionPage）。
  useEffect(() => {
    if (invalidated === 0) return;
    let alive = true;
    const run = async (): Promise<void> => {
      for (const delay of REFETCH_DELAYS) {
        await new Promise((r) => setTimeout(r, delay));
        if (!alive) return;
        if (await refetch()) return;
      }
    };
    void run();
    return () => {
      alive = false;
    };
  }, [invalidated, refetch]);

  // ── 事件：turnEnded 复位进行态；listChanged 探活（分支被桌面删/重启孤儿清理
  //    时 getMeta 4004 → toast + 关层）。占位态（sessionId 空串）不订阅。 ──
  useEffect(() => {
    if (!sessionId) return;
    const off = client.onEvent((method, params) => {
      if (method === 'session.turnEnded') {
        const p = (params ?? {}) as { sessionId?: string };
        if (p.sessionId !== sessionId) return;
        setRunning(false);
        setSending(false);
        return;
      }
      if (method === 'session.listChanged') {
        void client.call('session.getMeta', { sessionId }, 10_000).catch((err: unknown) => {
          if (err instanceof RpcError && err.code === 4004) {
            toast(t('sidechatDeleted'));
            requestClose();
          }
        });
      }
    });
    return off;
  }, [sessionId, toast, t, requestClose]);

  /** 向上翻页：有窗口内部缺口先回填，否则补窗口紧上方一页（不下探种子历史）。 */
  const loadOlder = useCallback(async (): Promise<void> => {
    const snap = windowRef.current;
    if (loadingOlderRef.current || snap.sessionId !== sessionId || !hasOlderBeyondSeed(snap, seed)) return;
    const gap = snap.gap != null && snap.gap.end > seed ? snap.gap : undefined;
    // 页长上限按「有锚点」压：锚点那条要与页数据同请求取回，占一个位置（见
    // OLDER_PAGE_MAX_WITH_ANCHOR）。
    const chunk = Math.min(OLDER_CHUNK, OLDER_PAGE_MAX_WITH_ANCHOR);
    const fetchStart = gap ? Math.max(gap.start, gap.end - chunk) : Math.max(seed, snap.start - chunk);
    const limit = gap ? gap.end - fetchStart : snap.start - fetchStart;
    if (limit <= 0) return;
    loadingOlderRef.current = true;
    setLoadingOlder(true);
    try {
      // 锚点 = 紧随本页之后那条已知消息（无缺口=窗口首条；有缺口=缺口之后那段的首条）：
      // 校验本批没被前插顶偏（见 fetchOlderPage）。下标口径集中在 olderPageAnchorId，
      // 别在这里手算 —— 手算成 gap.end - start 会指向 tail 段里错位的一条。
      const anchorId = olderPageAnchorId(snap);
      const page = await fetchOlderPage(sessionId, fetchStart, limit, anchorId, snap.total);
      // 锚点对不上 / 短页 / 无锚点时的 total 不符，或窗口形状被尾部刷新改过：
      // 丢弃本批，等 invalidate 收口。
      const cur = windowRef.current;
      if (
        !page ||
        cur.sessionId !== sessionId ||
        cur.start !== snap.start ||
        cur.total !== snap.total ||
        (cur.gap?.start ?? -1) !== (snap.gap?.start ?? -1) ||
        (cur.gap?.end ?? -1) !== (snap.gap?.end ?? -1)
      ) {
        return;
      }
      const el = listRef.current;
      if (el && !stickToBottomRef.current) prependCompRef.current = { height: el.scrollHeight, top: el.scrollTop };
      setMsgWindow((w) => (gap ? mergeGapWindow(w, fetchStart, page.items, page.total) : mergeOlderWindow(w, fetchStart, page.items, page.total)));
    } catch {
      /* 静默：滚到顶/点击可再触发 */
    } finally {
      loadingOlderRef.current = false;
      setLoadingOlder(false);
    }
  }, [sessionId, seed]);

  // 前插后保持视口位置（scrollHeight 差补偿）；贴底态则始终钉底。
  useLayoutEffect(() => {
    const comp = prependCompRef.current;
    prependCompRef.current = null;
    const el = listRef.current;
    if (!el) return;
    if (stickToBottomRef.current) el.scrollTop = el.scrollHeight;
    else if (comp) el.scrollTop = el.scrollHeight - comp.height + comp.top;
  }, [messages]);

  // ResizeObserver 追高（同 SessionPage）：贴底期间内容/视口变化逐帧贴底。
  useEffect(() => {
    const el = listRef.current;
    const content = contentRef.current;
    if (!el || !content) return;
    const ro = new ResizeObserver(() => {
      if (stickToBottomRef.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(content);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const onListScroll = (): void => {
    const el = listRef.current;
    if (!el) return;
    const scrolled = el.scrollTop > 2;
    setHasScrolledTop((prev) => (prev !== scrolled ? scrolled : prev));
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    // near=true 两种不可信情形（同 SessionPage）：向上手势进行中（钉底落位伪装回滚）；
    // 打断后未明确向下回滚（惯性残帧/前插补偿推近底部）。禁止复挂贴底。
    if (near && (upwardGestureRef.current || (userInterruptRef.current && !downwardIntentRef.current))) {
      stickToBottomRef.current = false;
      if (el.scrollTop < 80) void loadOlder();
      return;
    }
    stickToBottomRef.current = near;
    if (near) {
      userInterruptRef.current = false;
      downwardIntentRef.current = false;
    }
    if (el.scrollTop < 80) void loadOlder();
  };

  // 上滑打断跟随（同 SessionPage）：流式期 drip + ResizeObserver 每拍钉底会中断
  // 触摸惯性滚动并把 scroll 事件读数拉回贴底——「向上翻」意图必须按手指/滚轮位移
  // 在手势层立即解除贴底；判定用相对手势起点的累计位移（慢拖单帧位移过不了逐帧
  // 阈值）。触摸监听挂 window 捕获：分支内容树 loading→首屏替换会移除触摸起点
  // 元素触发 touchcancel，挂在列表 props 上的 touchmove 会整串丢失。
  const upwardGestureRef = useRef(false);
  const userInterruptRef = useRef(false);
  const downwardIntentRef = useRef(false);
  useEffect(() => {
    let start: { x: number; y: number } | null = null;
    const onTouchStart = (e: TouchEvent): void => {
      const el = listRef.current;
      const t = e.touches[0];
      if (!t || !el || !el.contains(e.target as Node)) { start = null; return; }
      start = { x: t.clientX, y: t.clientY };
      upwardGestureRef.current = false;
      downwardIntentRef.current = false;
    };
    const onTouchMove = (e: TouchEvent): void => {
      if (!start) return;
      const t = e.touches[0];
      if (!t) return;
      const dy = t.clientY - start.y;
      const dominant = Math.abs(dy) > Math.abs(t.clientX - start.x);
      if (dy > 8 && dominant) {
        userInterruptRef.current = true;
        upwardGestureRef.current = true;
        downwardIntentRef.current = false;
        const el = listRef.current;
        if (el && el.scrollTop > 0) stickToBottomRef.current = false;
      } else if (dy < -8 && dominant) {
        downwardIntentRef.current = true;
        upwardGestureRef.current = false;
      }
    };
    const onTouchEnd = (): void => {
      start = null;
      upwardGestureRef.current = false;
    };
    window.addEventListener('touchstart', onTouchStart, { capture: true, passive: true });
    window.addEventListener('touchmove', onTouchMove, { capture: true, passive: true });
    window.addEventListener('touchend', onTouchEnd, { capture: true });
    window.addEventListener('touchcancel', onTouchEnd, { capture: true });
    return () => {
      window.removeEventListener('touchstart', onTouchStart, { capture: true });
      window.removeEventListener('touchmove', onTouchMove, { capture: true });
      window.removeEventListener('touchend', onTouchEnd, { capture: true });
      window.removeEventListener('touchcancel', onTouchEnd, { capture: true });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  const onListWheel = (e: React.WheelEvent<HTMLDivElement>): void => {
    if (e.deltaY < 0) {
      userInterruptRef.current = true;
      downwardIntentRef.current = false;
      const el = listRef.current;
      if (el && el.scrollTop > 0) stickToBottomRef.current = false;
    } else {
      downwardIntentRef.current = true;
      upwardGestureRef.current = false;
    }
  };

  // ── 发送 / 停止（迷你 doSend：图片走 session.send attachments；4009 busy 只提示不转队列）──
  /** 发送后的对账阶梯：拉到 messageId 即停（乐观气泡被真实消息顶替）。 */
  const refetchLadder = useCallback(
    async (expectId: string): Promise<void> => {
      for (const delay of [600, 1500, 3000, 6000, 10_000]) {
        await new Promise((r) => setTimeout(r, delay));
        if (await refetch(expectId)) return;
      }
    },
    [refetch],
  );

  const doSend = async (text: string, imgs?: LocalImage[], docDrafts?: DraftDocument[]): Promise<void> => {
    // 发送前统一判据：不可发送时不撤草稿、不创建乐观气泡。
    const draftIssue = imageDraftIssue(imgs ?? [], branch?.engine, { byteLimit: MOBILE_IMAGE_BASE64_MAX });
    if (draftIssue) {
      if (draftIssue === 'processing') toast(isZh ? '图片处理中，请稍候' : 'Processing images…');
      else if (draftIssue === 'count') toast(isZh ? `最多 ${imageLimitForEngine(branch?.engine)} 张` : `Max ${imageLimitForEngine(branch?.engine)}`);
      else toast(isZh ? '图片总体积过大，请移除部分图片或分两条发送' : 'Images are too large — remove some or split into two messages');
      return;
    }
    const docIssue = documentDraftIssue(docDrafts ?? []);
    if (docIssue) {
      toast(documentIssueText(docIssue));
      return;
    }
    // nonce 一次一换：连续发送同文本不命中服务端 120s 去重（同 SessionPage）。
    const nonce = crypto.randomUUID();
    setSending(true);
    const localId = `pending-${nonce}`;
    // 图片与文档合并为一条 attachments（服务端按 MIME 分流校验与落盘）——
    // 合并口径走共享 `mergeAttachmentPayload`（契约 202：不留第二份手写实现）。
    const attachments = mergeAttachmentPayload(imgs, draftDocumentsToPayload(docDrafts ?? []));
    setPending((p) => [
      ...p,
      {
        kind: 'user',
        id: localId,
        turnId: -1,
        text,
        createdAt: Date.now(),
        imageCount: imgs?.length || undefined,
        documentCount: docDrafts?.length || undefined,
        documentNames: docDrafts?.length ? docDrafts.map((d) => d.name) : undefined,
      },
    ]);
    if (imgs?.length) setPreviews((pv) => ({ ...pv, [localId]: imgs.map((im) => im.previewUrl) }));
    try {
      const r = await client.call<{ accepted: true; messageId?: string }>(
        'session.send',
        { sessionId, text, nonce, ...(attachments ? { attachments } : {}) },
        sendTimeoutMs(attachments, 15_000, text),
      );
      const expectId = r.messageId ?? localId;
      if (expectId !== localId) {
        setPending((p) => p.map((x) => (x.id === localId ? { ...x, id: expectId } : x)));
        setPreviews((pv) => {
          if (!(localId in pv)) return pv;
          const next = { ...pv, [expectId]: pv[localId] };
          delete next[localId];
          return next;
        });
      }
      setRunning(true);
      void refetchLadder(expectId);
    } catch (err) {
      setPending((p) => p.filter((x) => x.id !== localId)); // 失败撤下气泡
      setPreviews((pv) => {
        if (!(localId in pv)) return pv;
        const next = { ...pv };
        delete next[localId];
        return next;
      });
      setInput(text); // 失败恢复输入框、图片与文档，不丢用户内容
      if (imgs?.length) setImages(imgs);
      if (docDrafts?.length) setDocs(docDrafts);
      const code = err instanceof RpcError ? err.code : 0;
      // busy（4009）不转排队（session.enqueue 未对分支放行），只提示。
      if (code === 4009) toast(isZh ? 'Sidechat 执行中，请稍候' : 'Sidechat is busy');
      else if (code === 4003) toast(isZh ? '会话已关闭' : 'Session closed');
      else if (code === -32602 && err instanceof RpcError && err.message.includes('attachment')) {
        toast(attachmentSendErrorMessage(err.message));
      } else if (code === -32602 && err instanceof RpcError && err.message.includes('frame_too_large')) {
        toast(isZh ? '内容过大，请分两条发送' : 'Message too large — split it up');
      } else toast(isZh ? '发送失败，请重试' : 'Send failed, please retry');
    } finally {
      setSending(false);
    }
  };

  const send = async (): Promise<void> => {
    let text = input.trim();
    if (sttActiveRef.current || sttFinishingRef.current) {
      // 录音中（含收尾冲刷窗口）点击发送：同步结算全部识别文本后投递
      text = completeVoiceFinish().trim();
    }
    if (!tailLoaded || (!text && images.length === 0 && docs.length === 0) || busy) return;
    // 发送前统一判据（张数/编码完成/体积）：超限保留草稿并阻止发送。
    const draftIssue = imageDraftIssue(images, branch?.engine, { byteLimit: MOBILE_IMAGE_BASE64_MAX });
    if (draftIssue) {
      if (draftIssue === 'processing') toast(isZh ? '图片处理中，请稍候' : 'Processing images…');
      else if (draftIssue === 'count') toast(isZh ? `最多 ${imageLimitForEngine(branch?.engine)} 张` : `Max ${imageLimitForEngine(branch?.engine)}`);
      else toast(isZh ? '图片总体积过大，请移除部分图片或分两条发送' : 'Images are too large — remove some or split into two messages');
      return;
    }
    // 文档判据走共享 hook（读 store 当前草稿；有阻碍时 toast 并保留草稿）。
    if (!ensureDocsSendable()) return;
    // 图片 + 文档合计整帧预算（服务端 totalBase64 同源；分桶各自通过仍可能合计超限）。
    if (attachmentTotalIssue(images, docs)) {
      toast(t('attachmentTooLarge'));
      return;
    }
    haptics.impact('light');
    const imgs = images;
    const docDrafts = docs;
    setInput('');
    setImages([]);
    setDocs([]);
    await doSend(text, imgs, docDrafts);
  };

  const stopTurn = async (): Promise<void> => {
    if (stopping || sending || !busy) return;
    setStopping(true);
    try {
      await client.call('session.cancel', { sessionId }, 30_000);
      toast(t('stopped'));
    } catch {
      toast(t('failed'));
    } finally {
      setStopping(false);
    }
  };

  // ── 删除分支（阅后即焚；自定义应用内确认弹层，不用系统原生弹窗）──
  const onDelete = (): void => {
    if (deleting) return;
    setShowDeleteConfirm(true);
  };

  const confirmDelete = async (): Promise<void> => {
    if (deleting) return;
    setShowDeleteConfirm(false);
    haptics.impact('medium');
    setDeleting(true);
    try {
      await client.call('sidechat.close', { sessionId }, 30_000);
      toast(t('sidechatDeleted'));
      requestClose();
    } catch {
      toast(t('failed'));
      setDeleting(false);
    }
  };

  const handleCopy = useCallback(
    (text: string): void => {
      // copyText 永不抛（非安全上下文下 navigator.clipboard 是 undefined），
      // 用返回值决定提示：旧写法的 .catch 接不住属性访问的同步抛。
      void copyText(text).then((ok) => toast(t(ok ? 'copied' : 'copyFailed')));
    },
    [toast, t],
  );

  // ── 展示列表构建（同 SessionPage 管线）：种子历史切片 → 流式回显按落盘段
  //    原位对齐 → 未对账乐观气泡 → 相邻过程块归组 + 已结束回合折叠。 ──
  const seedOffset = Math.max(0, seed - msgWindow.start);
  const visibleBase = useMemo(() => (seedOffset > 0 ? messages.slice(seedOffset) : messages), [messages, seedOffset]);
  const streamStartRef = useRef<{ turnId: number; at: number }>({ turnId: -1, at: 0 });
  // drip 平滑：session.stream ~300ms 攒批到达，按 40ms 节拍匀速释放成打字机。
  // ended（回合收尾）：立即定格全量，live 气泡留到落盘 refetch 前缀覆盖后自然让位。
  const streamText = useDripText(stream?.text ?? '', !!stream && !stream.ended);
  let streamForMerge: { turnId: number; text: string } | null = null;
  if (stream && streamText.trim()) {
    if (streamStartRef.current.turnId !== stream.turnId) {
      streamStartRef.current = { turnId: stream.turnId, at: Date.now() };
    }
    streamForMerge = { turnId: stream.turnId, text: streamText };
  }
  const echo = useMemo(
    () => mergeStreamEcho(visibleBase, streamForMerge, streamStartRef.current.at),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [visibleBase, streamForMerge],
  );
  const shown = useMemo(
    () => [...echo.base, ...pending.filter((p) => !echo.base.some((m) => m.id === p.id)), ...(echo.live ? [echo.live] : [])],
    [echo, pending],
  );

  /** 拉取历史用户消息图片（懒加载 + 内存缓存，同 SessionPage）：分支重开后
   *  投影只回传 imageCount，按 messageId 批量取 data URL 供缩略图/灯箱。 */
  const loadUserImages = useCallback(
    async (ids: string[]): Promise<void> => {
      const missing = ids
        .filter((id) => !userImages[id]?.length && !previews[id]?.length && !userImageFetchingRef.current.has(id) && !userImageMissedRef.current.has(id));
      if (missing.length === 0) return;
      for (const id of missing) userImageFetchingRef.current.add(id);
      try {
        const result = await client.call<Record<string, string[]>>('session.getUserImages', { sessionId, messageIds: missing }, 45_000);
        const next: Record<string, string[]> = {};
        for (const [id, urls] of Object.entries(result)) {
          if (urls?.length) next[id] = urls;
        }
        if (Object.keys(next).length > 0) {
          cacheUserImages(sessionId, next);
          setUserImages((prev) => ({ ...prev, ...next }));
        }
        for (const id of missing) {
          if (!next[id]) userImageMissedRef.current.add(id);
        }
      } catch {
        // 老桌面没有该 RPC / 网络失败：保留 📷 计数徽标，不阻塞消息展示。
      } finally {
        for (const id of missing) userImageFetchingRef.current.delete(id);
      }
    },
    [sessionId, previews, userImages],
  );

  // 历史用户消息图片懒加载：只对「有 imageCount 且还没有本地预览/缓存」的消息请求。
  const missingUserImageIds = useMemo(() => {
    const ids: string[] = [];
    for (const m of shown) {
      if (m.kind === 'user' && m.imageCount && !previews[m.id]?.length && !userImages[m.id]?.length) ids.push(m.id);
    }
    return ids;
  }, [shown, previews, userImages]);
  useEffect(() => {
    if (missingUserImageIds.length === 0) return;
    void loadUserImages(missingUserImageIds);
  }, [missingUserImageIds, loadUserImages]);
  const taskRunSettled = !!branch && !running && !(runtime?.bg && runtime.bg.alive + runtime.bg.pending > 0);
  const items = useMemo(
    () =>
      foldFinishedTurns(buildStream(shown), shown, {
        taskRunSettled,
        goalActive: runtime?.goal?.status === 'active',
        retryPending: !!runtime?.retry && runtime.retry.phase !== 'exhausted',
        allowTaskRunFold: !msgWindow.gap,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [shown, taskRunSettled, runtime?.goal?.status, runtime?.retry, msgWindow.gap],
  );
  const turnTexts = useTurnTexts(messages);
  // 单回合过程指标与费用（与 SessionPage 共用同一实现）：分支 sessionId 就绪后才发 RPC。
  const turnMetrics = useMemo(() => summarizeTurnMetrics(messages), [messages]);
  const turnCosts = useTurnCosts(sessionId || undefined, messages);
  // 键盘避让：整屏浮层根节点按系统输入法占高让出底部空间（resizes-content 生效时恒 0，零介入），
  // 让列尾 shrink-0 的 composer 抬到键盘上方；不依赖内核是否自动平移可视视口。
  const kbInset = useKeyboardInset();

  if (!mounted) return null;

  // ── 占位态（乐观挂载）：branch 未回 = 层内 loading（BrandHero 面板级），
  //    失败 = 层内错误卡 + 重试/返回 —— 不弹回对话页、不用 toast。无 composer、
  //    无删除钮（分支会话 id 未知，任何操作都无从谈起）。 ──
  if (!branch) {
    return (
      <div
        className={`fixed inset-0 z-40 flex flex-col safe-top-inset safe-bottom-spacer ${leaving ? 'sheet-dock-out' : 'sheet-dock-in'}`}
        style={{ background: 'var(--bg)', paddingBottom: kbInset || undefined }}
      >
        <div
          className="relative z-10 flex shrink-0 items-center gap-2 px-3.5 py-2.5"
          style={{
            background: 'color-mix(in srgb, var(--bg) 88%, transparent)',
            backdropFilter: 'blur(20px)',
            WebkitBackdropFilter: 'blur(20px)',
          }}
        >
          <button
            onClick={() => {
              haptics.impact('light');
              requestClose();
            }}
            aria-label={t('navBack')}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
          >
            <Ic name="chevL" size={18} />
          </button>
          <div className="flex min-w-0 flex-1 flex-col">
            <span className="truncate text-[14px] font-medium leading-tight">{t('sidechatTitle')}</span>
          </div>
        </div>
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 px-8 pb-16 text-center">
          {opening ? (
            <>
              <BrandHero size={64} />
              <span className="text-[12px] leading-relaxed" style={{ color: 'var(--ink-faint)' }}>
                {t('sidechatOpening')}
              </span>
            </>
          ) : (
            <div className="view-enter flex flex-col items-center gap-3">
              <CircleAlert size={20} style={{ color: 'var(--err)' }} />
              <span className="text-[13px] leading-relaxed" style={{ color: 'var(--ink-soft)' }}>
                {t('sidechatOpenFailed')}
              </span>
              <div className="mt-1 flex items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => {
                    haptics.impact('light');
                    requestClose();
                  }}
                  className="rounded-xl px-4 py-2 text-[13px] font-medium transition active:scale-[0.98]"
                  style={{ background: 'var(--bg-panel)', color: 'var(--ink)' }}
                >
                  {t('navBack')}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    haptics.impact('light');
                    onRetry();
                  }}
                  className="rounded-xl px-4 py-2 text-[13px] font-medium text-white transition active:scale-[0.98]"
                  style={{ background: 'var(--accent)' }}
                >
                  {t('retry')}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  const renderItemNode = (it: RenderItem): JSX.Element => {
    if (it.type === 'worked') {
      // 递归：终态任务链外层展开后仍是各阶段自己的 Worked for。
      return <WorkedForRow durationMs={it.durationMs} items={it.items} renderItem={renderItemNode} />;
    }
    return renderItem(it);
  };
  const renderItem = (it: StreamItem): JSX.Element => {
    if (it.type === 'tools') return <ActivityGroup group={it} />;
    const m = it.msg;
    if (m.kind === 'thinking') return <ThinkingBlock msg={m} />;
    if (m.kind === 'tool_call') return <ToolStandalone msg={m} />;
    if (m.kind === 'turn_end') {
      return (
        <TurnStats
          msg={m}
          turnTexts={turnTexts.get(m.turnId) ?? []}
          sessionEngine={branch.engine}
          sessionModelId={branch.modelId}
          metrics={turnMetrics.get(m.id)}
          turnCost={turnCosts[m.id]}
          onToast={toast}
        />
      );
    }
    // 审批/提问应答链路未对手机分支开放（分支只读护栏），记录行不在此渲染。
    if (m.kind === 'permission' || m.kind === 'ask_user') return <></>;
    return (
      <MessageBubble
        msg={m}
        onCopyUserPrompt={handleCopy}
        busy={busy}
        previews={m.kind === 'user' ? (previews[m.id] ?? userImages[m.id]) : undefined}
      />
    );
  };

  const workingRow = (
    <div className="flex items-center gap-1.5 text-[13px]">
      <BrandSpinner size={14} color="var(--accent)" />
      <span className="activity-text font-medium" data-text={sending ? (isZh ? '派发中…' : 'Sending…') : 'Working…'}>
        {sending ? (isZh ? '派发中…' : 'Sending…') : 'Working…'}
      </span>
    </div>
  );

  return (
    <div
      className={`fixed inset-0 z-40 flex flex-col safe-top-inset safe-bottom-spacer ${leaving ? 'sheet-dock-out' : 'sheet-dock-in'}`}
      style={{ background: 'var(--bg)', paddingBottom: kbInset || undefined }}
    >
      {/* 头部：高通透毛玻璃、零分割线（移动端一体化规范） */}
      <div
        className="relative z-10 flex shrink-0 items-center gap-2 px-3.5 py-2.5"
        style={{
          background: 'color-mix(in srgb, var(--bg) 88%, transparent)',
          backdropFilter: 'blur(20px)',
          WebkitBackdropFilter: 'blur(20px)',
        }}
      >
        {/* 返回：仅关覆盖层，分支保留（下次打开幂等复用） */}
        <button
          onClick={() => {
            haptics.impact('light');
            requestClose();
          }}
          aria-label={t('navBack')}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
        >
          <Ic name="chevL" size={18} />
        </button>
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-[14px] font-medium leading-tight">{t('sidechatTitle')}</span>
          {!!branch.forkAnchorText && (
            <span className="truncate text-[11px] leading-tight" style={{ color: 'var(--ink-faint)' }}>
              {branch.forkAnchorText}
            </span>
          )}
        </div>
        {/* 删除分支（阅后即焚；主对话不受影响） */}
        <button
          onClick={() => void onDelete()}
          disabled={deleting}
          aria-label={t('sidechatDelete')}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-err"
        >
          {deleting ? <BrandSpinner size={14} color="var(--err)" /> : <Trash2 size={16} />}
        </button>
      </div>

      {/* 消息区（min-h-0：flex 子项收缩到剩余高度；overscroll 由 session-scroll 管控） */}
      <div className="relative min-h-0 min-w-0 w-full flex-1">
        <div
          ref={listRef}
          onScroll={onListScroll}
          onWheel={onListWheel}
          className="session-scroll h-full overflow-y-auto overflow-x-hidden px-4 pt-2.5 pb-3"
          style={{
            WebkitMaskImage: hasScrolledTop
              ? 'linear-gradient(to bottom, transparent 0px, #000 36px, #000 100%)'
              : undefined,
            maskImage: hasScrolledTop
              ? 'linear-gradient(to bottom, transparent 0px, #000 36px, #000 100%)'
              : undefined,
          }}
        >
          <div ref={contentRef} className={`space-y-2 ${items.length === 0 ? 'flex min-h-full flex-col items-center justify-center' : ''}`}>
            {tailLoaded && hasOlderBeyondSeed(msgWindow, seed) && (
              <div className="flex justify-center py-1">
                {/* 点击 + 上滑双通道（同 SessionPage）：首屏不满一屏时点击是唯一入口。 */}
                <button
                  onClick={() => void loadOlder()}
                  disabled={loadingOlder}
                  className="flex items-center gap-1.5 rounded-full px-3 py-1 text-[11px]"
                  style={{
                    color: loadingOlder ? 'var(--ink-soft)' : 'var(--ink-faint)',
                    background: 'var(--bg-panel)',
                    border: '1px solid var(--line)',
                  }}
                >
                  {loadingOlder ? (
                    <>
                      <BrandSpinner size={11} color="var(--accent)" /> {t('loadingOlder')}
                    </>
                  ) : (
                    <span>↑ {t('loadOlderMessages')}</span>
                  )}
                </button>
              </div>
            )}
            {items.length === 0 ? (
              !tailLoaded ? (
                <div className="flex flex-col items-center justify-center gap-2 py-8 text-[12px]" style={{ color: 'var(--ink-faint)' }}>
                  <BrandSpinner size={32} color="var(--brand-star)" />
                  <span>{t('loading')}</span>
                </div>
              ) : busy ? (
                <div className="flex justify-center py-10">{workingRow}</div>
              ) : (
                /* 空分支：分叉缝提示（同桌面 ForkSeam 文案语义） */
                <div className="flex flex-col items-center justify-center gap-2 px-8 py-10 text-center">
                  <GitFork size={18} className="rotate-180" style={{ color: 'var(--ink-faint)' }} />
                  <span className="text-[12px] leading-relaxed" style={{ color: 'var(--ink-faint)' }}>
                    {t('sidechatEmpty')}
                  </span>
                  <span className="text-[11px]" style={{ color: 'var(--ink-faint)', opacity: 0.7 }}>
                    {t('sidechatEphemeral')}
                  </span>
                </div>
              )
            ) : (
              <div className="view-enter space-y-2">
                {items.map((it) => {
                  const key = renderItemKey(it);
                  return (
                    <div key={key} data-item-key={key}>
                      {/* 侧分支同样渲染工具卡：注入本分支会话 id，否则大正文
                          （*Deferred）在此不可达 —— 与 SessionPage 同一条容忍路径。 */}
                      <SessionIdContext.Provider value={sessionId}>
                        {renderItemNode(it)}
                      </SessionIdContext.Provider>
                    </div>
                  );
                })}
              </div>
            )}
            {/* 回合进行中指示：流尾已有可见活动则静默，防同词重复（同 SessionPage）；
                并同样要求「流尾确有未收尾回合」——分支的回合状态投影也可能晚于消息流
                落地，只按 busy 门控会在「已停止」统计行下留一行虚假 Working…（契约 8）。 */}
            {tailLoaded && items.length > 0 && busy && !hasVisibleActivity(shown) && (sending || shouldShowWorkingTail(shown)) && workingRow}
          </div>
        </div>
      </div>

      {/* 迷你 composer（无斜线/排队）：与 SessionPage 输入区同构 ——
          一张圆角卡片，无边框输入框 + 底部控件行融为一体；图片附件条同 SessionPage。 */}
      <div className="shrink-0 px-3.5 pb-3 pt-1">
        <Lightbox
          srcs={images.map((im) => im.previewUrl)}
          index={previewIndex}
          onIndexChange={setPreviewIndex}
          onClose={() => setPreviewIndex(null)}
        />
        {/* 实时语音输入灵动微抽屉（Sidechat 迷你 composer 同款） */}
        <VoiceInputOverlay
          active={sttActive}
          ready={sttReady}
          interimText={sttLiveText}
          volume={sttVolume}
          onComplete={stopVoiceInput}
        />
        {/* 隐藏的相册选择入口（同 SessionPage）：共享 HiddenAttachmentInput（契约 202） */}
        <HiddenAttachmentInput
          inputRef={fileInputRef}
          accept="image/*"
          onFiles={(files) => addImageFiles(files, images, setImages, toast, { limit: imageLimit })}
        />
        {/* 隐藏的文件选择入口（非图片附件）：与相册同一派发纪律，accept 由共享策略派生 */}
        <HiddenAttachmentInput
          inputRef={docInputRef}
          accept={DRAFT_DOCUMENT_ACCEPT}
          onFiles={addFiles}
        />
        <div
          className="relative rounded-modal shadow-sm transition"
          style={{
            border: '1px solid color-mix(in srgb, var(--line) 65%, transparent)',
            background: 'var(--bg-input)',
          }}
        >
          {/* 图片草稿行：共享 ImageDraftRow（与主输入卡/长文放大框同几何，契约 70/202） */}
          <ImageDraftRow
            images={images}
            onOpen={(i) => setPreviewIndex(i)}
            onRemove={(url) => {
              if (url.startsWith('blob:')) {
                try { URL.revokeObjectURL(url); } catch { /* ignore */ }
              }
              setImages((list) => list.filter((x) => x.previewUrl !== url));
            }}
          />
          <DocumentDraftRow docs={docs} onRemove={sending ? undefined : removeDocument} />
          <textarea
            ref={inputRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onSelect={(e) => recordSelection(e.currentTarget)}
            onClick={(e) => recordSelection(e.currentTarget)}
            onKeyUp={(e) => recordSelection(e.currentTarget)}
            onFocus={(e) => recordSelection(e.currentTarget)}
            onPaste={(e) => {
              const items = Array.from(e.clipboardData?.items ?? []);
              const imageItems = items.filter((it) => it.type.startsWith('image/'));
              if (imageItems.length > 0) {
                e.preventDefault();
                const files = imageItems.map((it) => it.getAsFile()).filter((f): f is File => !!f);
                addImageFiles(files, images, setImages, toast, { limit: imageLimit });
              }
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !TOUCH) {
                e.preventDefault();
                if (!tailLoaded) return;
                void send();
              }
            }}
            enterKeyHint={TOUCH ? 'enter' : 'send'}
            rows={1}
            placeholder={t('sidechatPlaceholder')}
            className={`no-scrollbar max-h-[82px] min-h-[52px] w-full resize-none overflow-y-auto bg-transparent pl-[18px] pr-4 ${images.length > 0 || docs.length > 0 ? 'pt-1.5' : 'pt-3'} pb-1 text-[13px] leading-[20px] outline-none`}
            style={{ color: 'var(--ink)' }}
          />
          {/* 控件行：与 SessionPage 主对话同构 —— 左侧相册/文件两个 32px 幽灵按钮，弹性留白，右侧模型/思考深度/上下文/语音/发送紧凑等距对齐 */}
          <div className="flex items-center px-2 pb-2">
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={() => triggerImagePicker(fileInputRef.current)}
                disabled={sending}
                aria-label={t('addImage')}
                className="flex h-8 w-8 shrink-0 items-center justify-center self-center rounded-full text-ink-soft transition hover:text-ink active:bg-bg-hover active:text-ink active:scale-90 disabled:opacity-40"
              >
                <ImageIcon size={16} />
              </button>
              <button
                type="button"
                onClick={() => pickDocuments()}
                disabled={sending}
                aria-label={t('addFile')}
                className="flex h-8 w-8 shrink-0 items-center justify-center self-center rounded-full text-ink-soft transition hover:text-ink active:bg-bg-hover active:text-ink active:scale-90 disabled:opacity-40"
              >
                <Paperclip size={16} />
              </button>
            </div>
            {/* 弹性空位：把模型/思考深度/上下文/语音/发送推到右侧 */}
            <div className="min-w-0 flex-1" />
            {/* 右侧控制组：思考深度、上下文、语音、发送按钮严格等距对齐 */}
            <div className="flex min-w-0 shrink items-center gap-1.5">
              {runtime && (
                <>
                  {/* busy 显式传层内 running（真在跑的回合）：分支会话不在会话列表里，
                      store 查不到它的 status，缺省判定会误判成空闲；口径与桌面
                      effectBusy（running/awaiting）同源。 */}
                  <ModelEffortPicker sessionId={sessionId} runtime={runtime} engine={branch.engine} onToast={toast} busy={running} />
                  <ContextRing sessionId={sessionId} runtime={runtime} busy={busy} />
                </>
              )}
              {settings?.stt?.enabled && (
                <button
                  type="button"
                  onClick={toggleVoiceInput}
                  aria-label={sttActive ? t('voiceTapToStop') : t('sttTitle')}
                  aria-pressed={sttActive}
                  className={`relative flex h-9 w-9 shrink-0 items-center justify-center self-center rounded-full transition-all duration-150 active:scale-90 ${
                    sttActive ? 'voice-recording-active text-white' : 'text-ink-soft'
                  }`}
                  style={{
                    background: sttActive ? 'var(--err)' : 'transparent',
                    boxShadow: sttActive ? '0 0 14px rgba(220, 38, 38, 0.35)' : 'none',
                  }}
                >
                  {sttActive ? <Square size={12} fill="currentColor" /> : <Mic size={15} />}
                </button>
              )}
            {sending ? (
              <button
                disabled
                aria-label={t('send')}
                className="flex h-9 w-9 shrink-0 items-center justify-center self-center rounded-full text-white transition-all duration-150"
                style={{ background: 'var(--accent)', opacity: 0.9 }}
              >
                <BrandSpinner size={15} color="#fff" />
              </button>
            ) : busy ? (
              <button
                onClick={() => void stopTurn()}
                disabled={stopping}
                aria-label={t('stopTurn')}
                className="flex h-9 w-9 shrink-0 items-center justify-center self-center rounded-full transition-all duration-150 active:scale-90"
                style={{ background: 'var(--ink)', color: 'var(--bg)', opacity: stopping ? 0.8 : 1 }}
              >
                {stopping ? <BrandSpinner size={14} color="currentColor" /> : <Ic name="stop" size={13} />}
              </button>
            ) : (
              <button
                onClick={() => void send()}
                disabled={!tailLoaded || (!input.trim() && !sttActive && images.length === 0 && docs.length === 0)}
                aria-label={t('send')}
                className="flex h-9 w-9 shrink-0 items-center justify-center self-center rounded-full text-white transition-all duration-150 active:scale-90 disabled:opacity-30 disabled:pointer-events-none"
                style={{
                  background: 'var(--accent)',
                  opacity: (!tailLoaded || (!input.trim() && !sttActive && images.length === 0 && docs.length === 0)) ? 0.3 : 1,
                }}
              >
                <Ic name="send" size={15} />
              </button>
            )}
            </div>
          </div>
        </div>
      </div>
      {/* 删除确认：应用内自定义弹层（不用系统原生 confirm/alert） */}
      {showDeleteConfirm && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 px-8 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          onClick={() => setShowDeleteConfirm(false)}
        >
          <div
            className="w-full max-w-xs rounded-2xl p-5 shadow-2xl"
            style={{ background: 'var(--bg)', border: '1px solid var(--line)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="text-[15px] font-semibold leading-tight" style={{ color: 'var(--ink)' }}>
              {t('sidechatDelete')}
            </div>
            <div className="mt-2 text-[13px] leading-relaxed" style={{ color: 'var(--ink-soft)' }}>
              {t('sidechatDeleteConfirm')}
            </div>
            <div className="mt-4 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowDeleteConfirm(false)}
                className="rounded-xl px-4 py-2 text-[13px] font-medium transition active:scale-[0.98]"
                style={{ background: 'var(--bg-panel)', color: 'var(--ink)' }}
              >
                {t('cancel')}
              </button>
              <button
                type="button"
                onClick={() => void confirmDelete()}
                className="rounded-xl px-4 py-2 text-[13px] font-medium text-white transition active:scale-[0.98]"
                style={{ background: 'var(--err)' }}
              >
                {t('confirm')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
