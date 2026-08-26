/** SessionPage — 会话详情（规格 §5.4）。
 *  - 打开即 warmUp + markRead；busy 时发送委托桌面队列（同桌面 outbox），桌面回合结束自动出队；
 *  - 发送 nonce 一次一换；session.send 即时返回（桌面后台投递、状态走事件推送）；
 *  - turnEnded 三段式 refetch：300ms / 1200ms / 4000ms；
 *  - 空会话显示引导文案而非加载态（tailLoaded 区分），首次拉取失败每 2.5s 韧性补拉；
 *  - 回前台 visibilitychange 对账补拉（后台错过的 turnEnded/invalidate 事件自愈）；
 *  - ＋ 菜单支持从系统相册选图片作附件发送。 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';

import type { RemoteMessage, RemoteUserAttachment, SafeSessionMeta, SessionLocateResult, SessionRuntimeView } from '../rpc/protocol';
import { RpcError } from '../rpc/client';
import { client, loadRuntime, loadTail } from '../store/remoteStore';
import { useRemoteStore, type QueuedMessage } from '../store/remoteStore';
import { MessageBubble } from '../components/MessageBubble';
import { StatusBadge } from '../components/StatusBadge';
import { BrandSpinner } from '../components/BrandSpinner';
import { BrandHero } from '../components/BrandHero';
import { Sheet } from '../components/Sheet';
import { ContextRing, EffortPicker, ModeSwitch, ModelPicker } from '../components/SessionToolbar';
import { ActivityGroup, Ic, PermissionWaitRow, QuestionRecordCard, ThinkingBlock, ToolStandalone, TurnStats, WorkedForRow, useTurnTexts } from '../components/TurnParts';
import { ApprovalCard } from '../components/ApprovalCard';
import { buildStream, foldFinishedTurns, hasVisibleActivity, type StreamItem } from '../components/turnFold';
import { EngineIcon } from '../components/EngineIcon';
import { WorkspaceSheet } from '../components/WorkspaceSheet';
import { useEnterLeave } from '../hooks/useEnterLeave';
import type { EngineInfo } from '../rpc/protocol';

const REFETCH_DELAYS = [300, 1200, 4000];

/** 附件上限（与服务端 rpcHandler 同口径）：6 张 / base64 合计 ≤ 5MB。 */
const MAX_IMAGES = 6;
const MAX_IMAGES_BASE64_TOTAL = 5 * 1024 * 1024;

/** 触屏设备（粗指针）：虚拟键盘没有 Shift，若拦截 Enter 发送则换行永无入口——
 *  触屏上 Enter 不拦截（浏览器原生插入换行），发送只走右侧发送钮。 */
const TOUCH =
  typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;

/** 引擎显示名（同桌面 ENGINE_LABELS 的精简拷贝）。 */
const ENGINE_DISPLAY: Record<string, string> = {
  kimi: 'Kimi',
  codex: 'Codex',
  opencode: 'OpenCode',
  omp: 'OMP',
  antigravity: 'Antigravity',
  claude: 'Claude',
  dsh: 'DSH',
};

// ── 切会话滚动位置记忆（同桌面 ChatView）─────────────────────
// 模块级 LRU Map：记住每个会话离开时的滚动位置，切回时恢复。
// 只保留最近 50 个会话的位置，防止内存无限增长。
const SCROLL_CACHE_MAX = 50;
interface ScrollSnapshot {
  ratio: number;
  wasAtBottom: boolean;
}
const scrollCache = new Map<string, ScrollSnapshot>();
function saveScrollPos(id: string, el: HTMLElement, atBottom: boolean): void {
  const maxScroll = el.scrollHeight - el.clientHeight;
  const ratio = maxScroll > 0 ? el.scrollTop / maxScroll : 1;
  scrollCache.delete(id); // 重新插入以刷新 insertion order（LRU）
  scrollCache.set(id, { ratio, wasAtBottom: atBottom });
  if (scrollCache.size > SCROLL_CACHE_MAX) {
    const oldest = scrollCache.keys().next().value!;
    scrollCache.delete(oldest);
  }
}

interface LocalImage {
  mime: string;
  dataBase64: string;
  previewUrl: string;
}

export default function SessionPage({ sessionId }: { sessionId: string }): JSX.Element {
  const sessions = useRemoteStore((s) => s.sessions);
  const runtimeBySession = useRemoteStore((s) => s.runtimeBySession);
  const dispatching = useRemoteStore((s) => s.dispatching);
  const streamBySession = useRemoteStore((s) => s.streamBySession);
  const messagesInvalidated = useRemoteStore((s) => s.messagesInvalidated[sessionId] ?? 0);
  const showToast = useRemoteStore((s) => s.showToast);
  const refreshSessions = useRemoteStore((s) => s.refreshSessions);
  const renameSession = useRemoteStore((s) => s.renameSession);
  const refreshAll = useRemoteStore((s) => s.refreshAll);
  const sessionsLoaded = useRemoteStore((s) => s.sessionsLoaded);
  const connState = useRemoteStore((s) => s.connState);
  const deviceToken = useRemoteStore((s) => s.deviceToken);
  const setRuntime = useRemoteStore((s) => s.setRuntime);
  const queue = useRemoteStore((s) => s.queues[sessionId]);
  const enqueueTo = useRemoteStore((s) => s.enqueueTo);
  const removeQueued = useRemoteStore((s) => s.removeQueued);
  const moveQueued = useRemoteStore((s) => s.moveQueued);
  const draft = useRemoteStore((s) => s.drafts[sessionId] ?? '');
  const setDraft = useRemoteStore((s) => s.setDraft);
  // 输入草稿进 store（按会话记忆 + 持久化）：切换对话/重开页面不丢。
  const input = draft;
  const setInput = (v: string): void => setDraft(sessionId, v);
  // F5 直达：连接就绪但列表未拉到（挂载时连接尚未建立）→ 立即补拉，防卡同步。
  useEffect(() => {
    if (connState === 'ready' && !sessionsLoaded) void refreshAll();
  }, [connState, sessionsLoaded, refreshAll]);
  // 同步兜底重试：连接建立晚于挂载时（认证/退避），每 2.5s 重拉一次直到成功。
  useEffect(() => {
    if (sessionsLoaded || !deviceToken) return;
    let tries = 0;
    const t = setInterval(() => {
      tries += 1;
      void refreshAll();
      if (tries >= 24) clearInterval(t);
    }, 2500);
    return () => clearInterval(t);
  }, [sessionsLoaded, deviceToken, refreshAll]);
  const [messages, setMessages] = useState<RemoteMessage[]>([]);
  const [total, setTotal] = useState(0);
  /** 首次消息拉取是否成功完成：区分「加载中」与「空会话」——新会话零消息，
   *  只看 items.length === 0 会把空会话永远画成加载态。 */
  const [tailLoaded, setTailLoaded] = useState(false);
  /** 乐观回显：发送成功即上屏（id = 服务端 messageId），refetch 拉到同 id 后移除。
   *  previews 记录本机待发图片的本地预览（历史投影只回传 imageCount）。 */
  const [pending, setPending] = useState<RemoteMessage[]>([]);
  const [previews, setPreviews] = useState<Record<string, string[]>>({});
  const [images, setImages] = useState<LocalImage[]>([]);
  const [sending, setSending] = useState(false);
  const [engines, setEngines] = useState<EngineInfo[]>([]);
  const [showEnginePicker, setShowEnginePicker] = useState(false);
  const [showWs, setShowWs] = useState(false);
  const [wsMeta, setWsMeta] = useState<SafeSessionMeta | null>(null);
  const [forkingEngine, setForkingEngine] = useState<string | null>(null);
  const [showMore, setShowMore] = useState(false);
  // 标题操作菜单（⋯）+ 重命名编辑弹层
  const [showTitleMenu, setShowTitleMenu] = useState(false);
  const [showRename, setShowRename] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');
  const [renaming, setRenaming] = useState(false);
  const renameInputRef = useRef<HTMLInputElement>(null);
  // ＋ 菜单 / 标题 ⋯ 菜单的触发钮锚点（弹层按实测坐标定位，不盖按钮）
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const titleBtnRef = useRef<HTMLButtonElement>(null);
  const engineBtnRef = useRef<HTMLButtonElement>(null);
  // 锚定菜单进/离场动画状态机：关闭先播 pop-out，播完才卸载（防硬切）
  const moreMenu = useEnterLeave(showMore, 160);
  const titleMenu = useEnterLeave(showTitleMenu, 160);
  const engineMenu = useEnterLeave(showEnginePicker, 160);
  // ── 审批/提问弹窗卡 ──
  // approvals 双源（approval.list 快照 + approval.new/resolved 推送）过滤本
  // 会话，按时间取队首；新 requestId 首次出现自动弹出（引擎阻塞等待中，同
  // 桌面 PermissionSheet 常驻语义）。用户关掉后不重复弹，流内记录行可再开。
  const approvals = useRemoteStore((s) => s.approvals);
  const sessionApprovals = useMemo(
    () => approvals.filter((a) => a.sessionId === sessionId).sort((a, b) => a.createdAt - b.createdAt),
    [approvals, sessionId],
  );
  // 展示中的审批卡：优先取显式锚定的（流内记录行点击精确对应，多卡挂起时
  // 不串卡）；未锚定或已解决时回退队首 —— 应答成功后自动续显下一张排队卡。
  const [approvalId, setApprovalId] = useState<string | null>(null);
  const currentApproval =
    sessionApprovals.find((a) => a.requestId === approvalId) ?? sessionApprovals[0];
  const [showApproval, setShowApproval] = useState(false);
  const seenApprovalIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const head = sessionApprovals[0];
    if (!head || seenApprovalIdsRef.current.has(head.requestId)) return;
    seenApprovalIdsRef.current.add(head.requestId);
    setApprovalId(head.requestId);
    setShowApproval(true);
  }, [sessionApprovals]);
  /** 流内记录行点击 → 打开对应审批/应答卡：requestId 精确匹配（旧缓存消息缺
   *  requestId 时退回队首）；无挂起卡则不响应（已答记录保持只读）。 */
  const openApprovalFor = useCallback(
    (requestId?: string) => {
      const hit = requestId ? sessionApprovals.find((a) => a.requestId === requestId) : sessionApprovals[0];
      if (!hit) return;
      setApprovalId(hit.requestId);
      setShowApproval(true);
    },
    [sessionApprovals],
  );
  /** 队列明细展开态：默认全量展开（不截断），header 点击整体折叠/展开。 */
  const [queueExpanded, setQueueExpanded] = useState(true);
  // ── 队列框进/离场状态机（同桌面 QueuePanel 动效口径）──
  // 清空后先播 rail-out 再卸载；离场期 queued 已空，渲染最后一份快照续显。
  // 新消息入队时头部条闪 accent（key 计数重挂重播 queue-bump）。
  const queued = queue ?? [];
  const queueVis = useEnterLeave(queued.length > 0, 180);
  const lastQueueRef = useRef(queued);
  if (queued.length > 0) lastQueueRef.current = queued;
  const shownQueue = queued.length > 0 ? queued : lastQueueRef.current;
  const [queueBump, setQueueBump] = useState(0);
  const prevQueueLenRef = useRef(queued.length);
  useEffect(() => {
    if (queued.length > prevQueueLenRef.current) setQueueBump((n) => n + 1);
    prevQueueLenRef.current = queued.length;
  }, [queued.length]);
  const nonceRef = useRef<string | null>(null);
  const nonceKeyRef = useRef<string>('');
  const listRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // ＋ 弹层定位：锚定触发钮上方、右缘对齐（EffortPicker 同款测量式定位）
  const morePopupStyle = (): CSSProperties => {
    const r = moreBtnRef.current?.getBoundingClientRect();
    if (!r) return {};
    const width = Math.min(320, window.innerWidth - 16);
    const right = Math.max(8, window.innerWidth - r.right);
    const left = window.innerWidth - right - width;
    return {
      position: 'fixed',
      bottom: window.innerHeight - r.top + 4,
      width,
      left: Math.max(8, Math.min(left, window.innerWidth - width - 8)),
      zIndex: 40,
    };
  };
  // 引擎选择定位：锚定引擎图标上方、左缘与图标左缘对齐（图标在最左，弹卡向右展开）
  const enginePopupStyle = (): CSSProperties => {
    const r = engineBtnRef.current?.getBoundingClientRect();
    if (!r) return {};
    const width = Math.min(300, window.innerWidth - 16);
    return {
      position: 'fixed',
      bottom: window.innerHeight - r.top + 4,
      left: Math.max(8, Math.min(r.left - 6, window.innerWidth - width - 8)),
      width,
      zIndex: 40,
    };
  };
  // ⋯ 菜单定位：对话标题右侧——贴 ⋯ 钮下方，右缘与其右缘对齐
  const titleMenuStyle = (): CSSProperties => {
    const r = titleBtnRef.current?.getBoundingClientRect();
    if (!r) return {};
    return { position: 'fixed', top: r.bottom + 6, right: Math.max(8, window.innerWidth - r.right), zIndex: 40 };
  };
  // ── 贴底跟随 + 切会话恢复（同桌面 ChatView 三件套）──
  // stickToBottom：贴底才自动跟随；atBottom state 镜像仅驱动「回到底部」按钮显隐。
  const stickToBottomRef = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  // switchGuard：切会话/恢复位置的程序化滚动期间，屏蔽 onScroll 对贴底态的误判
  //（重渲染分帧中 scrollHeight 变化，中间帧 near 可能假 false）。
  const switchGuardRef = useRef(false);
  // 恢复一次性标记：等本会话首批消息渲染后再应用缓存位置（手机消息是异步拉的，
  // 不能像桌面那样挂载即恢复——那时列表还是空的）。
  const restoredRef = useRef(false);

  const session = sessions.find((s) => s.id === sessionId);
  const runtime = runtimeBySession[sessionId];

  // 消息拉取（尾部 ≤100 条）；expectId 命中时移除对应乐观气泡并报告成功。
  const refetch = useCallback(
    async (expectId?: string): Promise<boolean> => {
      try {
        const r = await loadTail(sessionId);
        setMessages(r.items);
        setTotal(r.total);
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
        // 已委托桌面的排队镜像：历史里出现即撤（桌面已派发，无需再镜像）。
        const syncedItems = useRemoteStore.getState().queues[sessionId]?.filter((q) => q.synced) ?? [];
        for (const item of syncedItems) {
          if (r.items.some((m) => m.kind === 'user' && m.text === item.text && m.createdAt >= item.createdAt - 60_000)) {
            removeQueued(sessionId, item.id);
          }
        }
        return expectId == null;
      } catch {
        return false;
      }
    },
    [sessionId, removeQueued],
  );

  // ── 向上翻页加载更早消息（桌面是全量历史，手机只拉尾部 —— 不做分页就会
  // 「滚到某处停住」，上面看似没内容实则没渲染）。
  // 按完整回合取：基础 200 条，若批次起点落在某回合中间（边界探测消息与
  // 批次首条同 turnId），向前扩页直到回合完整（上限 4 次扩页防失控）——
  // 避免一轮带大量工具调用的回合被拦腰截断、Worked for 组缺头。
  const [loadingOlder, setLoadingOlder] = useState(false);
  const prependAnchorRef = useRef<number | null>(null);
  const loadOlder = async (): Promise<void> => {
    if (loadingOlder || messages.length === 0 || messages.length >= total) return;
    setLoadingOlder(true);
    try {
      const oldestLoaded = messages[0]!;
      let offset = Math.max(0, total - messages.length - 200);
      const probe = offset > 0; // 前端多取 1 条做回合边界探测
      let fetched = probe
        ? (await client.call<{ total: number; items: RemoteMessage[] }>('session.getMessages', { sessionId, offset: offset - 1, limit: 201 }, 30_000)).items
        : (await client.call<{ total: number; items: RemoteMessage[] }>('session.getMessages', { sessionId, offset, limit: Math.min(200, total - messages.length) }, 30_000)).items;
      let boundary = probe ? fetched[0] : undefined;
      let older = probe ? fetched.slice(1) : fetched;
      let guard = 0;
      while (probe && boundary && older[0] && boundary.turnId === older[0]!.turnId && guard < 4 && offset > 0) {
        // 回合被截断：向前再取 200 条，直到边界消息换 turnId（回合完整）
        const more = Math.min(200, offset);
        offset -= more;
        const r2 = await client.call<{ total: number; items: RemoteMessage[] }>('session.getMessages', { sessionId, offset, limit: more }, 30_000);
        boundary = r2.items[0];
        older = [...r2.items, ...older];
        guard += 1;
      }
      prependAnchorRef.current = listRef.current?.scrollHeight ?? null;
      setMessages((prev) => {
        const have = new Set(prev.map((m) => m.id));
        const add = older.filter((m) => !have.has(m.id));
        return add.length ? [...add, ...prev] : prev;
      });
    } catch {
      /* 静默：下次滚到顶再试 */
    } finally {
      setLoadingOlder(false);
    }
  };
  // 前插后保持视口停在原消息上：scrollTop += 新旧 scrollHeight 差。
  useLayoutEffect(() => {
    const anchor = prependAnchorRef.current;
    if (anchor == null) return;
    prependAnchorRef.current = null;
    const el = listRef.current;
    if (!el) return;
    el.scrollTop += el.scrollHeight - anchor;
  }, [messages]);

  useEffect(() => {
    void refetch();
    // warmUp 唤醒引擎（新桌面还会顺带水合思考档位并回推 runtime）；
    // 再显式 getRuntime 兜底 —— 服务端会在缺 thinking 时补一次目录水合，
    // 避免手机端拿到空壳视图后思考深度选择器消失。
    void client.call('session.warmUp', { sessionId }, 60_000).catch(() => undefined);
    void loadRuntime(sessionId)
      .then((v) => setRuntime(sessionId, v))
      .catch(() => undefined);
    void client.call('session.markRead', { sessionId }).then(refreshSessions).catch(() => undefined);
    void client
      .call<EngineInfo[]>('engine.listAvailable', {})
      .then(setEngines)
      .catch(() => undefined);
    // 切会话：清空上一会话的消息/乐观气泡（防串台），复位贴底态等待恢复。
    setMessages([]);
    setTotal(0);
    setTailLoaded(false);
    setPending([]);
    // 队列框快照/bump 基线同步到新会话的队列（防跨会话串显与挂载误闪 bump）。
    const nextQueue = useRemoteStore.getState().queues[sessionId] ?? [];
    lastQueueRef.current = nextQueue;
    prevQueueLenRef.current = nextQueue.length;
    setShowApproval(false);
    setApprovalId(null);
    restoredRef.current = false;
    stickToBottomRef.current = true;
    setAtBottom(true);
    // F5 直达详情页：列表是空的，先全量刷新（连接建立后 session.list 才有数据）
    void refreshAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  // ── 本机已读账 ──
  // 桌面 unread 只反映「回合结束时桌面窗口失焦」：手机正看着会话时回合落地，
  // 桌面照样置未读并推送 → 返回列表黄点残留。打开期间（含查看中 updatedAt
  // 跳变）持续记 locallyRead；卸载再记一次 + 补发 markRead 清桌面标志（兜住
  // 推送迟到）。卡片侧以 locallyRead[id] === updatedAt 判定压掉误标黄点。
  const sessionUpdatedAt = useRemoteStore((s) => s.sessions.find((x) => x.id === sessionId)?.updatedAt);
  useEffect(() => {
    if (sessionUpdatedAt) useRemoteStore.getState().markLocallyRead(sessionId, sessionUpdatedAt);
  }, [sessionId, sessionUpdatedAt]);
  useEffect(
    () => () => {
      const s = useRemoteStore.getState();
      const cur = s.sessions.find((x) => x.id === sessionId);
      if (cur) s.markLocallyRead(sessionId, cur.updatedAt);
      void client
        .call('session.markRead', { sessionId })
        .then(() => s.refreshSessions())
        .catch(() => undefined);
    },
    [sessionId],
  );

  /** 发送后的对账阶梯：落盘被桌面渲染层防抖/锁屏节流拖延时持续补拉，
   *  拉到 messageId 即停（乐观气泡已被真实消息顶替，无感切换）。 */
  const refetchLadder = useCallback(
    async (expectId: string): Promise<void> => {
      for (const delay of [600, 1500, 3000, 6000, 10_000]) {
        await new Promise((r) => setTimeout(r, delay));
        if (await refetch(expectId)) return;
      }
    },
    [refetch],
  );

  // 三段式：invalidate 计数变化 → 300/1200/4000ms 各试一次。
  useEffect(() => {
    if (messagesInvalidated === 0) return;
    let alive = true;
    const run = async (): Promise<void> => {
      for (let attempt = 0; attempt < REFETCH_DELAYS.length; attempt++) {
        await new Promise((r) => setTimeout(r, REFETCH_DELAYS[attempt]));
        if (!alive) return;
        const ok = await refetch(undefined);
        if (ok) return;
      }
      showToast('同步中，可下拉刷新');
    };
    void run();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messagesInvalidated]);

  // ── 切会话恢复滚动位置（同桌面 ChatView）──
  // 手机消息是异步拉的：挂载时列表还是空的，等本会话首批消息渲染后再应用
  // 缓存位置（restoredRef 一次性）。之前贴底 → 贴底 + 短守卫兜渲染延迟；
  // 之前离底 → 按比例恢复，500ms 后二次校准（水合分帧导致 scrollHeight 变化）。
  const hasMessages = messages.length > 0;
  useEffect(() => {
    if (restoredRef.current || !hasMessages) return;
    restoredRef.current = true;
    const el = listRef.current;
    if (!el) return;
    const cached = scrollCache.get(sessionId);
    if (cached && !cached.wasAtBottom) {
      stickToBottomRef.current = false;
      setAtBottom(false);
      switchGuardRef.current = true;
      el.scrollTop = cached.ratio * (el.scrollHeight - el.clientHeight);
      const ratio = cached.ratio;
      const timer = setTimeout(() => {
        switchGuardRef.current = false;
        const el2 = listRef.current;
        if (el2 && !stickToBottomRef.current) {
          el2.scrollTop = ratio * (el2.scrollHeight - el2.clientHeight);
        }
      }, 500);
      return () => clearTimeout(timer);
    }
    // 无缓存 / 之前贴底 → 贴底
    stickToBottomRef.current = true;
    setAtBottom(true);
    switchGuardRef.current = true;
    el.scrollTop = el.scrollHeight;
    const timer = setTimeout(() => {
      switchGuardRef.current = false;
      if (listRef.current && stickToBottomRef.current) {
        listRef.current.scrollTop = listRef.current.scrollHeight;
      }
    }, 500);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasMessages, sessionId]);

  // onScroll：实时更新贴底态并保存位置快照（同桌面：不在 effect 里存——
  // effect 执行时 DOM 已换内容，读到的是垃圾值）。switchGuard 期间只允许
  // near→true（贴底成功），不允许误判 false。接近顶部时向上翻页加载更早消息。
  const onListScroll = (): void => {
    const el = listRef.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (!near && switchGuardRef.current) return;
    stickToBottomRef.current = near;
    setAtBottom(near);
    saveScrollPos(sessionId, el, near);
    if (el.scrollTop < 80) void loadOlder();
  };

  /** 「回到底部」：先恢复贴底跟随再平滑滚动（途中新内容由 ResizeObserver 接管）。 */
  const scrollToBottom = (): void => {
    const el = listRef.current;
    if (!el) return;
    stickToBottomRef.current = true;
    setAtBottom(true);
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  };

  // ResizeObserver 追高（同桌面）：贴底期间内容/视口任何高度变化（新消息、
  // 流式增长、图片加载、键盘顶起视口）都逐帧贴底，离底则完全不干预。
  // 注意依赖可渲染状态：sessionsLoaded/session 就绪前列表未挂载（refs 为
  // null），就绪后必须重挂观察器 —— 只依赖 sessionId 会错过这次重挂。
  const canRenderList = sessionsLoaded && !!session;
  useEffect(() => {
    if (!canRenderList) return;
    const el = listRef.current;
    const content = contentRef.current;
    if (!el || !content) return;
    const ro = new ResizeObserver(() => {
      if (stickToBottomRef.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(content);
    ro.observe(el);
    return () => ro.disconnect();
  }, [canRenderList, sessionId]);

  const forkToEngine = async (engineId: string): Promise<void> => {
    if (forkingEngine) return;
    setForkingEngine(engineId);
    showToast(`正在分叉到 ${ENGINE_DISPLAY[engineId] ?? engineId}…`);
    try {
      const r = await client.call<{ newSessionId: string }>('session.forkToEngine', { sessionId, engineId }, 120_000);
      setShowEnginePicker(false);
      showToast('已创建新会话');
      location.hash = `#session/${r.newSessionId}`;
    } catch {
      showToast('分叉失败');
    } finally {
      setForkingEngine(null);
    }
  };

  /** 重命名提交：store action 乐观更新 + RPC，失败 toast + 回滚（action 内处理）。 */
  const submitRename = async (): Promise<void> => {
    const next = renameDraft.trim();
    if (!next || renaming) return;
    setRenaming(true);
    try {
      await renameSession(sessionId, next);
      setShowRename(false);
      showToast('已重命名');
    } finally {
      setRenaming(false);
    }
  };

  /** 工作区调整：先拉最新 SafeSessionMeta（含 workspaceRoots 投影）再开弹层。 */
  const openWorkspaceSheet = async (): Promise<void> => {
    setShowTitleMenu(false);
    try {
      const m = await client.call<SafeSessionMeta>('session.getMeta', { sessionId }, 20_000);
      setWsMeta(m);
      setShowWs(true);
    } catch {
      showToast('读取会话信息失败');
    }
  };

  // runtime 韧性：进页时 getRuntime 可能先于引擎目录就绪返回空壳视图，或推送
  // 在断线窗口丢失 —— ready 且无 runtime 时每 2.5s 补拉（拿到即停）。
  const hasRuntime = !!runtimeBySession[sessionId];
  useEffect(() => {
    if (connState !== 'ready' || !sessionsLoaded || hasRuntime) return;
    let tries = 0;
    const t = setInterval(() => {
      tries += 1;
      void loadRuntime(sessionId)
        .then((v) => setRuntime(sessionId, v))
        .catch(() => undefined);
      if (tries >= 12) clearInterval(t);
    }, 2500);
    return () => clearInterval(t);
  }, [connState, sessionsLoaded, hasRuntime, sessionId, setRuntime]);

  // 消息韧性：首次拉取失败（断连窗口 / 超时 / 限速被静默吞）时每 2.5s 补拉
  //（拿到即停）—— 否则空列表会一直停在「正在加载」，直到切会话/刷新才有出口。
  useEffect(() => {
    if (connState !== 'ready' || !sessionsLoaded || tailLoaded) return;
    let tries = 0;
    const t = setInterval(() => {
      tries += 1;
      void refetch();
      if (tries >= 12) clearInterval(t);
    }, 2500);
    return () => clearInterval(t);
  }, [connState, sessionsLoaded, tailLoaded, refetch]);

  // 回前台对账补拉：推送只达在线 conn，后台期间错过的 turnEnded/invalidate
  // 不会补发；stream 累积在隐藏期也被跳过（store 注释约定「回前台由 refetch
  // 收口」）—— 此处兑现该约定，空列表也因此多一个自愈出口。
  useEffect(() => {
    const onVis = (): void => {
      if (document.visibilityState === 'visible') void refetch();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [refetch]);

  // busy = 真正的进行态；closed 是「只读终态」，不算 busy（否则会出现
  // 「执行中」胶囊和「会话已关闭」占位同时显示的矛盾 UI）。
  const busy =
    sending ||
    !!session &&
      (session.status === 'starting' || session.status === 'running' || session.status === 'awaiting' || !!dispatching[sessionId]);
  // 桌面同款双轨：turnBusy = 可中止的回合在跑；inFlight = 广义在途（含
  // starting/投递在途 —— 无回合可停，只显示进行中指示）。
  const turnBusy = sending || !!session && (session.status === 'running' || session.status === 'awaiting');
  const inFlight = busy;
  // 文案区分启动/执行（同桌面：ChatView 启动期不显「执行中」、总控台投递在途按
  // 「启动中」）：引擎握手或消息投递在途 = 启动中；真正跑回合 = 执行中。
  // ⚠ dispatching 的 active 窗口 = prompt() 进入 → 回合结束（finally 等
  // adapter.prompt resolve，长回合全程 true），并非只有投递窗口 —— 所以它
  // 只在状态尚未进入 running/awaiting 时（真·投递在途）才归「启动中」，
  // 否则整个回合期间胶囊都停在「启动中」不进「执行中」。
  const engineStarting =
    sending ||
    (!!session &&
      (session.status === 'starting' ||
        (!!dispatching[sessionId] && session.status !== 'running' && session.status !== 'awaiting')));

  // ── 中止回答（同桌面 Composer 停止钮）──
  const [stopping, setStopping] = useState(false);
  // 用户主动停止：下一个 busy→false 转变跳过一次本地队列派发（同桌面
  // 「点过停止的会话不自动续跑排队」语义），标记消费即清。
  const cancelSkipRef = useRef(false);
  const stopTurn = async (): Promise<void> => {
    if (stopping || !busy || sending) return;
    setStopping(true);
    cancelSkipRef.current = true;
    try {
      await client.call('session.cancel', { sessionId }, 30_000);
      showToast('已请求停止');
    } catch {
      cancelSkipRef.current = false;
      showToast('停止失败，请重试');
    } finally {
      setStopping(false);
    }
  };

  /** 实际投递：乐观上屏 → session.send（即时返回）→ 对账阶梯。
   *  返回 {ok, code}：code 供调用方决定转排队/恢复输入。
   *  previews：本机待发图片的 object URL（乐观气泡内联预览；队列出队无本地预览）。 */
  const doSend = async (
    text: string,
    imgs?: { mime: string; dataBase64: string }[],
    previews?: string[],
    optimistic = true,
  ): Promise<{ ok: boolean; code?: number }> => {
    if (!session) return { ok: false };
    // 同文本+同图数超时重试复用同一 nonce；否则换新。
    const nonceKey = `${text}|${imgs?.length ?? 0}`;
    if (nonceRef.current == null || nonceKeyRef.current !== nonceKey) {
      nonceRef.current = crypto.randomUUID();
      nonceKeyRef.current = nonceKey;
    }
    const nonce = nonceRef.current;
    setSending(true);
    const attachments: RemoteUserAttachment[] | undefined = imgs?.length
      ? imgs.map((im, i) => ({ name: `photo-${i + 1}`, mime: im.mime, dataBase64: im.dataBase64 }))
      : undefined;
    // 乐观回显：空闲直发点击即上屏。quiet 模式（busy -> not_busy 竞态降级直发）不先上屏，
    // 避免服务器复验 busy 时气泡在主对话闪一下又被撤回。
    const localId = `pending-${nonce}`;
    if (optimistic) {
      setPending((p) => [...p, { kind: 'user', id: localId, turnId: -1, text, createdAt: Date.now(), imageCount: imgs?.length || undefined }]);
      if (previews?.length) setPreviews((pv) => ({ ...pv, [localId]: previews }));
    }
    let expectId: string = localId;
    try {
      const r = await client.call<{ accepted: true; messageId?: string }>(
        'session.send',
        { sessionId, text, nonce, ...(attachments ? { attachments } : {}) },
        90_000,
      );
      expectId = r.messageId ?? localId;
      if (optimistic) {
        setPending((p) => p.map((x) => (x.id === localId ? { ...x, id: expectId } : x)));
        setPreviews((pv) => {
          if (!(localId in pv)) return pv;
          const next = { ...pv, [expectId]: pv[localId] };
          delete next[localId];
          return next;
        });
      } else {
        setPending((p) => [
          ...p.filter((x) => x.id !== expectId),
          { kind: 'user', id: expectId, turnId: -1, text, createdAt: Date.now(), imageCount: imgs?.length || undefined },
        ]);
        if (previews?.length) setPreviews((pv) => ({ ...pv, [expectId]: previews }));
      }
      void refetchLadder(expectId);
      return { ok: true };
    } catch (err) {
      setPending((p) => p.filter((x) => x.id !== localId)); // 失败撤下气泡
      setPreviews((pv) => {
        if (!(localId in pv)) return pv;
        const next = { ...pv };
        delete next[localId];
        return next;
      });
      const code = err instanceof RpcError ? err.code : undefined;
      if (code === 4003) showToast('会话已关闭');
      else if (code === -32602 && err instanceof RpcError && err.message.includes('attachment')) showToast('图片过大或格式不支持');
      else if (code !== 4009) showToast('发送失败，请重试'); // 4009 由调用方转排队
      return { ok: false, code };
    } finally {
      setSending(false);
    }
  };

  /** 本机排队入列（RPC 委托失败/直发撞忙的兜底；持久化，刷新不丢）。 */
  const enqueueLocal = (text: string, imgs?: { mime: string; dataBase64: string }[]): void => {
    enqueueTo(sessionId, {
      id: crypto.randomUUID(),
      text,
      createdAt: Date.now(),
      imageCount: imgs?.length || undefined,
      imageDatas: imgs?.length ? imgs.map((im) => ({ mime: im.mime, dataBase64: im.dataBase64 })) : undefined,
    });
    setQueueExpanded(true);
  };

  /** 空闲直发路径：撞忙（4009 竞态）/ 断连或超时（-32000，nonce 去重保证
   *  即使服务端已接单也不会重复投递）→ 自动转本机排队；其余失败回填输入。 */
  const sendDirect = async (text: string, opts?: { quiet?: boolean }): Promise<void> => {
    const imgs = images;
    setImages([]);
    setInput('');
    const r = await doSend(text, imgs, imgs.map((im) => im.previewUrl), opts?.quiet);
    if (!r.ok) {
      if (r.code === 4009 || r.code === -32000 || r.code === undefined) {
        enqueueLocal(text, imgs);
        showToast(r.code === 4009 ? '会话正忙 · 已加入队列' : '连接不稳定 · 已加入队列');
      } else {
        setInput(text); // 失败恢复输入框与图片
        setImages(imgs);
      }
    }
  };

  /** 发送入口：空闲直接投递；busy 时委托桌面队列（session.enqueue RPC）——
   *  桌面队列是唯一权威（桌面可见/outbox 落盘/回合结束派发），手机端只镜像。
   *  4005 not_busy = 状态竞态已空闲，降级直发。 */
  const send = async (): Promise<void> => {
    const text = input.trim();
    if (!text || !session || sending) return;
    if (images.some((im) => !im.dataBase64)) {
      showToast('图片处理中，请稍候');
      return;
    }
    // 未连接（桌面重启/网络切换的重连窗口）：直接进本机队列，连接恢复后派发。
    if (connState !== 'ready') {
      enqueueLocal(text, images);
      setInput('');
      setImages([]);
      showToast('未连接 · 已加入本机队列');
      return;
    }
    if (busy) {
      const imgs = images;
      const atts: RemoteUserAttachment[] | undefined = imgs.length
        ? imgs.map((im, i) => ({ name: `photo-${i + 1}`, mime: im.mime, dataBase64: im.dataBase64 }))
        : undefined;
      try {
        await client.call('session.enqueue', { sessionId, text, ...(atts ? { attachments: atts } : {}) }, 20_000);
        enqueueTo(sessionId, {
          id: crypto.randomUUID(),
          text,
          createdAt: Date.now(),
          imageCount: imgs.length || undefined,
          imageDatas: imgs.length ? imgs.map((im) => ({ mime: im.mime, dataBase64: im.dataBase64 })) : undefined,
          synced: true,
        });
        setQueueExpanded(true); // 新入队自动展开，确保用户看到刚排的内容
        setInput('');
        setImages([]);
        showToast('已加入队列 · 桌面同步可见');
      } catch (err) {
        const code = err instanceof RpcError ? err.code : undefined;
        if (code === 4005) void sendDirect(text, { quiet: true }); // 刚好空闲：直接投递（quiet 防再撞忙时闪泡）
        else if (code === 4003) showToast('会话已关闭');
        else if (code === 4009) showToast('会话正在回退，请稍候再试');
        else {
          // 老桌面无 session.enqueue（-32601）/ 超时 / 网络失败 → 本机队列兜底
          //（持久化，刷新/重开不丢；回合结束由手机端派发）
          enqueueLocal(text, imgs);
          setInput('');
          setImages([]);
          showToast('已加入本机队列 · 回合结束自动发送');
        }
      }
      return;
    }
    void sendDirect(text);
  };

  // 本地派发只处理未委托的条目：synced 项归桌面所有（桌面回合结束自动派发）。
  // 用户刚点过停止 → 跳过一次自动派发（同桌面语义），标记消费即清。
  const prevBusyRef = useRef(busy);
  useEffect(() => {
    const wasBusy = prevBusyRef.current;
    prevBusyRef.current = busy;
    if (!wasBusy || busy || connState !== 'ready') return;
    if (cancelSkipRef.current) {
      cancelSkipRef.current = false;
      return;
    }
    const head = queue?.[0];
    if (!head || head.synced) return;
    removeQueued(sessionId, head.id);
    void doSend(head.text, head.imageDatas).then((r) => {
      if (!r.ok) {
        enqueueTo(sessionId, head); // 失败/仍忙：回插队首，等下一轮
        if (r.code !== 4009) showToast('队首发送失败，稍后重试');
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [busy, connState]);

  /** 手动派发队首（页面刚打开就发现遗留队列时的出口）。 */
  const dispatchHeadNow = (): void => {
    const head = queue?.[0];
    if (!head || head.synced || sending || busy) return;
    removeQueued(sessionId, head.id);
    void doSend(head.text, head.imageDatas).then((r) => {
      if (!r.ok) enqueueTo(sessionId, head);
    });
  };

  // ------------------------------------------------------------- 附件（相册选图）

  const WHITELIST_MIME = /^image\/(png|jpeg|webp|gif)$/;
  /** 引擎/视觉管线只吃 png/jpeg/webp/gif；其余浏览器可解码格式（如 iPhone
   *  相册的 image/heic、安卓部分相册返回的空 MIME 文件）经 canvas 转成 JPEG
   *  再入列，canvas 也解不动的（真非图片/损坏文件）才拒绝。 */
  const fillSlotBase64 = (slot: LocalImage, f: File): void => {
    if (WHITELIST_MIME.test(f.type)) {
      const reader = new FileReader();
      reader.onload = (): void => {
        const dataUrl = String(reader.result ?? '');
        const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
        setImages((list) => list.map((im) => (im.previewUrl === slot.previewUrl ? { ...im, dataBase64: b64 } : im)));
      };
      reader.readAsDataURL(f);
      return;
    }
    const img = new Image();
    img.onload = (): void => {
      try {
        const scale = Math.min(1, 2048 / Math.max(img.naturalWidth, img.naturalHeight));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
        canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('no 2d ctx');
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.9);
        const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
        setImages((list) => list.map((im) => (im.previewUrl === slot.previewUrl ? { ...im, mime: 'image/jpeg', dataBase64: b64 } : im)));
      } catch {
        setImages((list) => list.filter((im) => im.previewUrl !== slot.previewUrl));
        showToast('该图片格式不支持');
      }
    };
    img.onerror = (): void => {
      setImages((list) => list.filter((im) => im.previewUrl !== slot.previewUrl));
      showToast('该图片格式不支持');
    };
    img.src = slot.previewUrl;
  };

  const addImageFiles = (files: FileList | null): void => {
    if (!files?.length) return;
    const picked = [...files];
    const room = MAX_IMAGES - images.length;
    if (picked.length > room) showToast(`最多 ${MAX_IMAGES} 张`);
    const accepted = [...images];
    let totalB64 = images.reduce((n, im) => n + im.dataBase64.length, 0);
    let oversized = false;
    for (const f of picked.slice(0, Math.max(0, room))) {
      // 空 type（安卓部分相册/文件选择器返回）放行 —— 走 canvas 解码探测，
      // 真非图片会在 img.onerror 被撤下；明确的非图片类型直接拒绝。
      if (f.type && !f.type.startsWith('image/')) {
        showToast('仅支持图片文件');
        continue;
      }
      // base64 ≈ 4/3 × 字节；预留余量按 1.4 估算，超限拒绝（服务端硬上限 5MB）。
      if (totalB64 + f.size * 1.4 > MAX_IMAGES_BASE64_TOTAL) {
        oversized = true;
        continue;
      }
      // 先占位（预览 URL 同步生成保证顺序），异步填充 base64。
      const slot: LocalImage = { mime: f.type, dataBase64: '', previewUrl: URL.createObjectURL(f) };
      accepted.push(slot);
      fillSlotBase64(slot, f);
      totalB64 += Math.round(f.size * 1.4);
    }
    if (oversized) showToast('图片总体积过大');
    setImages(accepted);
  };

  // ── 队列拖拽排序（触屏版拖拽手柄，桌面 moveQueued 同语义）──
  // 手柄 touchstart 记录锚点；move 中手指落在某行范围内即实时换位（锚点
  // 随之重置防位移累计失控）；synced 项归桌面所有，不给手柄。
  const dragRef = useRef<{ index: number; startY: number } | null>(null);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dragDy, setDragDy] = useState(0);
  const rowRefs = useRef<Array<HTMLDivElement | null>>([]);
  const onGripTouchStart = (e: React.TouchEvent, index: number): void => {
    const t = e.touches[0]!;
    dragRef.current = { index, startY: t.clientY };
    setDragIndex(index);
    setDragDy(0);
  };
  const onQueueTouchMove = (e: React.TouchEvent): void => {
    const d = dragRef.current;
    if (!d) return;
    const t = e.touches[0]!;
    setDragDy(t.clientY - d.startY);
    let target = d.index;
    for (let i = 0; i < rowRefs.current.length; i++) {
      const rect = rowRefs.current[i]?.getBoundingClientRect();
      if (rect && t.clientY >= rect.top && t.clientY <= rect.bottom) {
        target = i;
        break;
      }
    }
    if (target !== d.index) {
      moveQueued(sessionId, d.index, target);
      dragRef.current = { index: target, startY: t.clientY };
      setDragIndex(target);
      setDragDy(0);
    }
  };
  const onQueueTouchEnd = (): void => {
    dragRef.current = null;
    setDragIndex(null);
    setDragDy(0);
  };

  // ── 展示列表构建（必须在早退分支之前：useRef/useMemo/useTurnTexts 都是
  // hooks，放在条件返回之后会在「列表未加载→加载完成」翻转时钩数变化崩溃
  // ——新建会话黑屏即此因）──
  // 展示列表 = 已落盘消息 + 未对账的乐观气泡（同 id 出现后自动消失）。
  // 流式回显并入管线末尾作为「虚拟正在写 text」—— 与桌面一致，工具组按
  // 时序出现在它之前/之后，而不是被钉死在列表最底；同回合的历史部分文本
  // 被实时累积版取代（防重影）。
  const stream = streamBySession[sessionId];
  const streamStartRef = useRef<{ turnId: number; at: number }>({ turnId: -1, at: 0 });
  let liveText: RemoteMessage | null = null;
  if (stream && stream.text.trim()) {
    if (streamStartRef.current.turnId !== stream.turnId) {
      streamStartRef.current = { turnId: stream.turnId, at: Date.now() };
    }
    liveText = {
      kind: 'text',
      id: `stream-${stream.turnId}`,
      turnId: stream.turnId,
      text: stream.text,
      streaming: true,
      createdAt: streamStartRef.current.at,
    };
  }
  const baseMessages = liveText
    ? messages.filter((m) => !(m.kind === 'text' && m.turnId === stream!.turnId))
    : messages;
  const shown = [...baseMessages, ...pending.filter((p) => !baseMessages.some((m) => m.id === p.id)), ...(liveText ? [liveText] : [])];

  // ── 回合渲染管线（同桌面）：相邻 thinking/tool_call 归活动组 →
  // 已结束回合的过程块折叠成「Worked for Xm Xs」行 → 结论/trailing text 常驻。
  // deps 用稳定引用（baseMessages 无流时 === messages）：无关重渲染不再整段重扫。
  const items = useMemo(() => {
    const list = [...baseMessages, ...pending.filter((p) => !baseMessages.some((m) => m.id === p.id)), ...(liveText ? [liveText] : [])];
    return foldFinishedTurns(buildStream(list), list);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [baseMessages, pending, liveText]);
  const turnTexts = useTurnTexts(messages);

  // 新建会话瞬间：列表还没刷新到包含它 —— 4s 宽限期内显示「正在同步」，
  // 超时判定不存在并查具体原因（归档 ≠ 删除，与通知点击同口径；防误报闪屏）。
  const [missingGraceOver, setMissingGraceOver] = useState(false);
  const [missingNote, setMissingNote] = useState<string | null>(null);
  useEffect(() => {
    setMissingGraceOver(false);
    setMissingNote(null);
    if (session || !sessionsLoaded) return;
    const t = setTimeout(() => {
      setMissingGraceOver(true);
      client
        .call<SessionLocateResult>('session.locate', { sessionId }, 10_000)
        .then((r) => {
          if (r.found && r.reason === 'archived') setMissingNote('该会话已归档，请在电脑端还原后查看');
          else if (r.found && r.reason) setMissingNote('该会话暂不支持在手机查看');
          // found 且无 reason（桌面可见但列表滞后）/ 查询失败：保持默认「会话已删除」
        })
        .catch(() => undefined);
    }, 4000);
    return () => clearTimeout(t);
  }, [session, sessionsLoaded, sessionId]);

  // 列表尚未加载（F5 直达 / 重连中）：不能据此判定「已删除」。
  if (!sessionsLoaded) {
    return (
      <div className="view-enter flex h-full flex-col items-center justify-center gap-3" style={{ color: 'var(--ink-faint)' }}>
        <BrandSpinner size={16} />
        <span className="text-[12px]">{connState === 'ready' ? '正在同步会话…' : '正在连接桌面…'}</span>
      </div>
    );
  }

  if (!session) {
    return (
      <div key={missingGraceOver ? 'gone' : 'sync'} className="view-enter flex h-full flex-col items-center justify-center gap-3" style={{ color: 'var(--ink-faint)' }}>
        {missingGraceOver ? (
          <>
            <span className="text-[13px]">{missingNote ?? '会话已删除'}</span>
            <button onClick={() => (location.hash = '#home')} className="rounded-lg px-3 py-1.5 text-[12px]" style={{ border: '1px solid var(--line)' }}>
              返回列表
            </button>
          </>
        ) : (
          <>
            <BrandSpinner size={16} />
            <span className="text-[12px]">正在同步会话…</span>
          </>
        )}
      </div>
    );
  }

  const renderItem = (it: StreamItem): JSX.Element => {
    if (it.type === 'tools') return <ActivityGroup group={it} />;
    const m = it.msg;
    // 独立过程消息（不入组的 edit/write 等工具、游离思考）走同款紧凑渲染
    if (m.kind === 'thinking') return <ThinkingBlock msg={m} />;
    if (m.kind === 'tool_call') return <ToolStandalone msg={m} />;
    if (m.kind === 'turn_end') {
      return (
        <TurnStats
          msg={m}
          turnTexts={turnTexts.get(m.turnId) ?? []}
          sessionEngine={session?.engine}
          sessionModelId={session?.modelId}
          onToast={showToast}
        />
      );
    }
    if (m.kind === 'permission') return <PermissionWaitRow title={m.title} onOpen={() => openApprovalFor(m.requestId)} />;
    if (m.kind === 'ask_user') return <QuestionRecordCard msg={m} onOpen={() => openApprovalFor(m.requestId)} />;
    return <MessageBubble msg={m} previews={m.kind === 'user' ? previews[m.id] : undefined} />;
  };

  return (
    <div className="flex h-full flex-col">
      {/* 头部（shrink-0 固定：滚动只发生在下方内容区）—— busy 指示放右上角，同桌面 ChatView。
          整行 items-center：标题与右侧「启动中/执行中」垂直中线对齐（不同字号混排按中线对齐）。 */}
      <div className="flex shrink-0 items-center gap-2 px-4 py-2.5" style={{ borderBottom: '1px solid var(--line)' }}>
        <button onClick={() => (location.hash = '#home')} className="shrink-0 rounded-lg px-2 py-1 text-[13px]" style={{ color: 'var(--ink-faint)' }}>
          ←
        </button>
        {/* 执行态不在左侧重复显示（右侧已有「启动中/执行中」胶囊）；
            awaiting/interrupted/error/idle 等纯状态仍保留在此。 */}
        {session.status !== 'starting' && session.status !== 'running' && (
          <StatusBadge status={session.status} interrupted={!!session.interrupted} />
        )}
        <span className="min-w-0 flex-1 truncate text-[14px] font-medium">{session.title}</span>
        {busy && (
          <span className="flex shrink-0 items-center gap-1.5 text-[11px]" style={{ color: 'var(--ink-soft)' }}>
            <BrandSpinner size={12} /> {engineStarting ? '启动中' : '执行中'}
          </span>
        )}
        <button
          ref={titleBtnRef}
          onClick={() => setShowTitleMenu(true)}
          aria-label="对话操作"
          className="shrink-0 rounded-lg px-2 py-1 text-[15px] leading-none"
          style={{ color: 'var(--ink-faint)' }}
        >
          ⋯
        </button>
      </div>

      {/* 消息区（relative 容器：承载「回到底部」悬浮钮；min-h-0：flex 子项收缩到
          剩余高度，内部滚动不撑破整页；overscroll-behavior: contain：滚到顶/底
          不再连锁触发浏览器下拉刷新） */}
      <div className="relative min-h-0 min-w-0 w-full flex-1">
        <div ref={listRef} onScroll={onListScroll} className="session-scroll h-full overflow-y-auto overflow-x-hidden px-4 py-3">
          <div ref={contentRef} className="space-y-2">
            {messages.length < total && (
              <div className="flex justify-center py-1">
                {/* 点击 + 上滑双通道：首屏不满一屏时无滚动，点击是唯一入口。
                    不显示剩余条数 —— 原始记录数（思考/工具/统计行各占一条）无
                    用户语义，剩余问答轮数又无法在不预载时得知。 */}
                <button
                  onClick={() => void loadOlder()}
                  disabled={loadingOlder}
                  className="flex items-center gap-1.5 rounded-lg px-2 py-1 text-[11px]"
                  style={{ color: 'var(--ink-faint)' }}
                >
                  {loadingOlder ? (
                    <>
                      <BrandSpinner size={11} /> 正在加载…
                    </>
                  ) : (
                    <span>↑ 加载更早消息</span>
                  )}
                </button>
              </div>
            )}
            {items.length === 0 ? (
              tailLoaded ? (
                /* 空会话（首次拉取已完成）：品牌拉霸仪式 + 引导开聊（同桌面 chatFirstMessage
                    语义），不显示 spinner —— 否则新会话会永远停在「正在加载」。
                    hero-in 错峰入场：机器先落位，文案随后上浮。 */
                <div className="flex min-h-[320px] flex-col items-center justify-center gap-4 py-8">
                  <div className="hero-in">
                    <BrandHero size={64} />
                  </div>
                  <div className="hero-in flex flex-col items-center gap-1.5" style={{ animationDelay: '120ms' }}>
                    <span className="text-[14px] font-medium leading-[20px]" style={{ color: 'var(--ink-soft)' }}>
                      {session.status === 'starting' ? '引擎后台启动中' : '发送第一条消息开始对话'}
                    </span>
                    <span className="text-[11.5px] leading-[16px]" style={{ color: 'var(--ink-faint)' }}>
                      {session.status === 'starting' ? '就绪后自动投递，可先输入内容' : '手机发送 · 桌面同步执行'}
                    </span>
                  </div>
                </div>
              ) : (
                <div className="flex items-center justify-center gap-2 pt-12 text-[12px]" style={{ color: 'var(--ink-faint)' }}>
                  <BrandSpinner size={13} /> 正在加载…
                </div>
              )
            ) : (
              items.map((it) => {
                if (it.type === 'tools') return <ActivityGroup key={it.id} group={it} />;
                if (it.type === 'worked')
                  return <WorkedForRow key={`worked-${it.key}`} durationMs={it.durationMs} items={it.items} renderItem={renderItem} />;
                const m = it.msg;
                if (m.kind === 'turn_end') {
                  return (
                    <TurnStats
                      key={m.id}
                      msg={m}
                      turnTexts={turnTexts.get(m.turnId) ?? []}
                      sessionEngine={session?.engine}
                      sessionModelId={session?.modelId}
                      onToast={showToast}
                    />
                  );
                }
                if (m.kind === 'tool_call') return <ToolStandalone key={m.id} msg={m} />;
                if (m.kind === 'permission')
                  return <PermissionWaitRow key={m.id} title={m.title} onOpen={() => openApprovalFor(m.requestId)} />;
                if (m.kind === 'ask_user')
                  return <QuestionRecordCard key={m.id} msg={m} onOpen={() => openApprovalFor(m.requestId)} />;
                return <MessageBubble key={m.id} msg={m} previews={m.kind === 'user' ? previews[m.id] : undefined} />;
              })
            )}
            {/* Working… 指示器（同桌面）：忙但流尾无任何可见进行态块时补位，
                避免发送后到引擎起跑之间的界面死寂 */}
            {busy && !hasVisibleActivity(shown) && (
              <div className="flex items-center gap-1.5 text-[13px]">
                <BrandSpinner size={14} />
                <span className="activity-text font-medium" data-text="Working…">
                  Working…
                </span>
              </div>
            )}
          </div>
        </div>
        {/* 离底时悬浮在滚动区底缘中央的「回到底部」（同桌面 ChatView 胶囊钮）
            —— 外层 span 定位（-translate-x-1/2），内层按钮播 pop-in/out，两层
            transform 互不覆盖；离场播完才卸载 */}
        <BackToBottom show={!atBottom} onClick={scrollToBottom} />
      </div>

      {/* 输入区 —— 与桌面 Composer 同构：一张圆角卡片，无边框输入框 + 底部控件行融为一体。
          无分隔线（与桌面一致，卡片阴影自然分区）。 */}
      <div className="shrink-0 px-4 pb-5 pt-1">
        {/* 等待发送队列：桌面 TopRails 同款 —— 贴输入卡上方的窄一行条卡
            （mx-1 比输入卡窄一点），rail-in/out 进离场，明细 collapsible 展开/收起，
            行入场 queue-row-in、新消息头部 queue-bump。离场期渲染快照续显。 */}
        {queueVis.mounted && (
          <div
            className={`mx-1 mb-1 overflow-hidden rounded-xl ${queueVis.leaving ? 'rail-out' : 'rail-in'}`}
            style={{
              border: '1px solid var(--line)',
              background: 'var(--bg-panel)',
              pointerEvents: queueVis.leaving ? 'none' : undefined,
            }}
          >
            {/* header 整行可点：展开/收起队列明细（不做条数截断，多内容时区内滚动）；
                key=queueBump 新消息入队时整条闪 accent（桌面 queue-bump 同款） */}
            <div key={queueBump} className="queue-bump flex items-center gap-1.5 px-2.5 pb-0.5 pt-1.5 text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
              <button onClick={() => setQueueExpanded((v) => !v)} className="flex min-w-0 flex-1 items-center gap-1.5 py-0.5 text-left">
                <span className="w-2 shrink-0">{queueExpanded ? '▾' : '▸'}</span>
                <span className="truncate">⏳ 等待发送 · {shownQueue.length}</span>
              </button>
              {!busy && (
                <button onClick={dispatchHeadNow} className="shrink-0 rounded-lg px-2 py-0.5 text-[11px]" style={{ background: 'var(--accent)', color: '#fff' }}>
                  立即发送
                </button>
              )}
            </div>
            <div className={`collapsible ${queueExpanded ? 'open' : ''}`}>
              <div>
                <div className="max-h-44 overflow-y-auto px-2.5 pb-1.5" onTouchMove={onQueueTouchMove} onTouchEnd={onQueueTouchEnd} onTouchCancel={onQueueTouchEnd}>
                  {shownQueue.map((q, i) => (
                    <div
                      key={q.id}
                      ref={(el) => {
                        rowRefs.current[i] = el;
                      }}
                      className="queue-row-in mt-1 flex items-start gap-1 border-b pb-1 text-[12px] last:border-b-0 last:pb-0"
                      style={{
                        borderColor: 'var(--line)',
                        transform: dragIndex === i ? `translateY(${dragDy}px)` : undefined,
                        opacity: dragIndex === i ? 0.6 : 1,
                      }}
                    >
                      {!q.synced && (
                        <button
                          onTouchStart={(e) => onGripTouchStart(e, i)}
                          className="shrink-0 cursor-grab self-center px-0.5"
                          style={{ color: 'var(--ink-faint)', touchAction: 'none' }}
                          aria-label="拖动排序"
                        >
                          <Ic name="grip" size={13} />
                        </button>
                      )}
                      <span className="min-w-0 flex-1 break-all">
                        {q.synced && <span style={{ color: 'var(--ink-faint)' }}>📱 </span>}
                        {q.imageCount ? `📷${q.imageCount} ` : ''}
                        {q.text}
                      </span>
                      {q.synced ? (
                        <span className="shrink-0 pt-0.5 text-[10px]" style={{ color: 'var(--ink-faint)' }}>
                          桌面派发
                        </span>
                      ) : (
                        <button onClick={() => removeQueued(sessionId, q.id)} className="shrink-0 rounded px-1 text-[11px]" style={{ color: 'var(--ink-faint)' }}>
                          ✕
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        )}
        {images.length > 0 && (
          <div className="view-enter mb-1.5 flex gap-1.5 overflow-x-auto py-0.5">
            {images.map((im) => (
              <div key={im.previewUrl} className="relative shrink-0">
                <img src={im.previewUrl} alt="" className="h-14 w-14 rounded-lg object-cover" style={{ border: '1px solid var(--line)' }} />
                <button
                  onClick={() => {
                    URL.revokeObjectURL(im.previewUrl);
                    setImages((list) => list.filter((x) => x.previewUrl !== im.previewUrl));
                  }}
                  className="absolute -right-1 -top-1 flex h-4 w-4 items-center justify-center rounded-full text-[9px] text-white"
                  style={{ background: 'var(--err)' }}
                >
                  ✕
                </button>
              </div>
            ))}
          </div>
        )}
        <div
          className="rounded-2xl shadow-sm transition"
          style={{ border: '1px solid var(--line)', background: 'var(--bg-input)' }}
        >
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !TOUCH) {
                e.preventDefault();
                void send();
              }
            }}
            enterKeyHint={TOUCH ? 'enter' : 'send'}
            rows={Math.max(3, Math.min(6, input.split('\n').length))}
            placeholder={busy ? '执行中…（发送即排队）' : '输入消息…'}
            className="max-h-44 min-h-[72px] w-full resize-none bg-transparent px-3 pb-1 pt-3 text-[13px] outline-none"
            style={{ color: 'var(--ink)' }}
          />
          {/* 控件行：引擎 · 模型 · 思考深度 · ＋（可换行，不横向裁切）··· 发送固定右侧 */}
          <div className="flex items-center gap-1.5 px-2 pb-2">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
              <button
                ref={engineBtnRef}
                onClick={() => setShowEnginePicker(true)}
                aria-label={`引擎：${ENGINE_DISPLAY[session.engine] ?? session.engine}`}
                className="flex h-7 w-7 shrink-0 items-center justify-center self-center rounded-lg"
                style={{ background: 'var(--bg-active)', color: 'var(--ink-soft)' }}
              >
                <EngineIcon engine={session.engine} size={14} />
              </button>
              {runtime && (
                <>
                  <ModelPicker sessionId={sessionId} runtime={runtime} onToast={showToast} />
                  <EffortPicker sessionId={sessionId} runtime={runtime} engine={session.engine} onToast={showToast} />
                  <ContextRing runtime={runtime} />
                </>
              )}
              {/* 权限/Plan/附件收进 ＋ 菜单（手机宽度有限） */}
              <button
                ref={moreBtnRef}
                onClick={() => setShowMore(true)}
                className="shrink-0 self-center rounded-lg px-2 py-1 text-[12px]"
                style={{ background: 'var(--bg-active)', color: 'var(--ink-soft)' }}
              >
                ＋
              </button>
            </div>
            {/* 单按钮随状态变形（桌面 Composer 同款状态机 + 样式，仅图标）：
                在途+有输入 = 时钟（入队，accent 圆钮）；在途+空输入+回合在跑 =
                停止（bg-ink 深色圆钮 + 反色方块）；在途+空输入+无回合可停 =
                禁用转圈；空闲 = 发送（accent 圆钮 + ↑） */}
            {inFlight ? (
              input.trim() ? (
                <button
                  onClick={() => void send()}
                  aria-label="排队"
                  className="flex h-9 w-9 shrink-0 items-center justify-center self-center rounded-full text-white"
                  style={{ background: 'var(--accent)' }}
                >
                  <Ic name="clock" size={15} />
                </button>
              ) : turnBusy ? (
                <button
                  onClick={() => void stopTurn()}
                  disabled={stopping}
                  aria-label="停止"
                  className="flex h-9 w-9 shrink-0 items-center justify-center self-center rounded-full"
                  style={{ background: 'var(--ink)', color: 'var(--bg)', opacity: stopping ? 0.8 : 1 }}
                >
                  {stopping ? <BrandSpinner size={14} /> : <Ic name="stop" size={13} />}
                </button>
              ) : (
                <button disabled aria-label="正在处理" className="flex h-9 w-9 shrink-0 items-center justify-center self-center rounded-full text-white" style={{ background: 'var(--accent)' }}>
                  <BrandSpinner size={14} />
                </button>
              )
            ) : (
              <button
                onClick={() => void send()}
                disabled={!input.trim() || sending}
                aria-label="发送"
                className="flex h-9 w-9 shrink-0 items-center justify-center self-center rounded-full text-white"
                style={{ background: 'var(--accent)', opacity: !input.trim() || sending ? 0.3 : 1 }}
              >
                <Ic name="send" size={15} />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* 隐藏的相册选择入口：type=file accept=image/* 在手机浏览器/PWA 上
          直接唤起系统相册/照片选择器 */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        multiple
        className="hidden"
        onChange={(e) => {
          addImageFiles(e.target.files);
          e.target.value = ''; // 允许连续选择同一张
        }}
      />

      {/* ＋ 菜单：附件 / 权限模式 / 计划模式（低频控制项，收纳省宽度）——
          锚定 ＋ 钮上方弹出（透明遮罩点击关闭），不盖住按钮；离场播 pop-out 后卸载 */}
      {moreMenu.mounted && (
        <div
          className={`fixed inset-0 z-30 ${moreMenu.leaving ? 'overlay-out' : 'overlay-in'}`}
          style={moreMenu.leaving ? { pointerEvents: 'none' } : undefined}
          onClick={() => setShowMore(false)}
        >
          <div
            style={{ ...morePopupStyle(), border: '1px solid var(--line)', background: 'var(--bg)', pointerEvents: moreMenu.leaving ? 'none' : undefined }}
            className={`rounded-2xl p-4 shadow-lg ${moreMenu.leaving ? 'pop-out' : 'pop-in'}`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="text-[13px] font-medium">会话选项</div>
            <button
              onClick={() => {
                setShowMore(false);
                fileInputRef.current?.click();
              }}
              className="mt-3 flex w-full items-center justify-between rounded-xl px-3 py-2.5 text-left text-[13px]"
              style={{ border: '1px solid var(--line)', background: 'var(--bg-input)' }}
            >
              <span>🖼 相册图片</span>
              <span className="text-[11px]" style={{ color: 'var(--ink-faint)' }}>最多 {MAX_IMAGES} 张</span>
            </button>
            {runtime && (
              <>
                <div className="mt-3 flex items-center justify-between">
                  <span className="text-[13px]">权限模式</span>
                  <select
                    value={runtime.modes.current}
                    onChange={(e) => {
                      setShowMore(false);
                      void client
                        .call('session.setMode', { sessionId, mode: e.target.value }, 60_000)
                        .then(() => client.call('session.getRuntime', { sessionId }, 60_000))
                        .then((v) => setRuntime(sessionId, v as SessionRuntimeView))
                        .catch(() => showToast('切换失败'));
                    }}
                    className="rounded-lg px-2 py-1.5 text-[12px] outline-none"
                    style={{ background: 'var(--bg-input)', border: '1px solid var(--line)', color: 'var(--ink)' }}
                  >
                    {(runtime.modes.available.length ? runtime.modes.available : [runtime.modes.current]).map((m) => (
                      <option key={m} value={m}>
                        {{ default: '普通', auto: '自动', yolo: 'YOLO' }[m] ?? m}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="mt-3 flex items-center justify-between">
                  <span className="text-[13px]">计划模式（Plan）</span>
                  <button
                    onClick={() => {
                      void client
                        .call('session.setPlanMode', { sessionId, active: !runtime.modes.planMode }, 60_000)
                        .then((r) => {
                          const effective = (r as { planMode?: boolean })?.planMode;
                          showToast(effective ? 'Plan 已开启' : 'Plan 已关闭');
                          return client.call('session.getRuntime', { sessionId }, 60_000);
                        })
                        .then((v) => setRuntime(sessionId, v as SessionRuntimeView))
                        .catch(() => showToast('该引擎不支持 Plan'));
                      setShowMore(false);
                    }}
                    className="rounded-full px-3 py-1 text-[11.5px]"
                    style={{
                      background: runtime.modes.planMode ? 'var(--accent)' : 'transparent',
                      color: runtime.modes.planMode ? '#fff' : 'var(--ink-faint)',
                      border: '1px solid var(--line)',
                    }}
                  >
                    {runtime.modes.planMode ? '已开启' : '已关闭'}
                  </button>
                </div>
              </>
            )}
            <p className="mt-2 text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
              可用档位以引擎实际支持为准；设置后以桌面回推为准。
            </p>
          </div>
        </div>
      )}

      {/* 标题操作菜单（⋯）：会话级动作入口（只读菜单，点外部关闭）——
          锚定对话标题右侧：贴 ⋯ 钮下方、右缘对齐；离场播 pop-out 后卸载 */}
      {titleMenu.mounted && (
        <div
          className={`fixed inset-0 z-30 ${titleMenu.leaving ? 'overlay-out' : 'overlay-in'}`}
          style={titleMenu.leaving ? { pointerEvents: 'none' } : undefined}
          onClick={() => setShowTitleMenu(false)}
        >
          <div
            style={{ ...titleMenuStyle(), border: '1px solid var(--line)', background: 'var(--bg)', pointerEvents: titleMenu.leaving ? 'none' : undefined }}
            className={`w-64 rounded-2xl p-4 shadow-lg ${titleMenu.leaving ? 'pop-out' : 'pop-in'}`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="truncate text-[13px] font-medium">{session.title}</div>
            <button
              onClick={() => {
                setShowTitleMenu(false);
                setRenameDraft(session.title);
                setShowRename(true);
                setTimeout(() => renameInputRef.current?.select(), 60);
              }}
              className="mt-3 flex w-full items-center justify-between rounded-xl px-3 py-2.5 text-left text-[13px]"
              style={{ border: '1px solid var(--line)', background: 'var(--bg-input)' }}
            >
              <span>✏️ 重命名对话</span>
              <span className="text-[11px]" style={{ color: 'var(--ink-faint)' }}>同步桌面</span>
            </button>
            {session?.chatMode === 'work' && (
              <button
                onClick={() => void openWorkspaceSheet()}
                className="mt-2 flex w-full items-center justify-between rounded-xl px-3 py-2.5 text-left text-[13px]"
                style={{ border: '1px solid var(--line)', background: 'var(--bg-input)' }}
              >
                <span>🗂 工作区与目录</span>
                <span className="text-[11px]" style={{ color: 'var(--ink-faint)' }}>中途增删 / 切换工作目录</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* 重命名编辑弹层：编辑类弹窗不做点击外部关闭（防误触丢输入），只走取消/确定 */}
      <Sheet open={showRename} onClose={() => setShowRename(false)} dismissable={false}>
        <div className="text-[13px] font-medium">重命名对话</div>
        <input
          ref={renameInputRef}
          value={renameDraft}
          onChange={(e) => setRenameDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !renaming && renameDraft.trim()) void submitRename();
          }}
          maxLength={80}
          autoFocus
          className="mt-3 w-full rounded-xl px-3 py-2.5 text-[13px] outline-none"
          style={{ border: '1px solid var(--line)', background: 'var(--bg-input)', color: 'var(--ink)' }}
        />
        <p className="mt-1.5 text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
          最长 80 字；桌面端会话列表同步更新。
        </p>
        <div className="mt-3 flex justify-end gap-2">
          <button
            onClick={() => setShowRename(false)}
            className="rounded-lg px-3 py-1.5 text-[12px]"
            style={{ border: '1px solid var(--line)', color: 'var(--ink-soft)' }}
          >
            取消
          </button>
          <button
            onClick={() => void submitRename()}
            disabled={renaming || !renameDraft.trim()}
            className="flex h-[30px] items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px]"
            style={{
              background: 'var(--accent)',
              color: '#fff',
              opacity: renaming || !renameDraft.trim() ? 0.4 : 1,
            }}
          >
            {renaming ? (
              <>
                <BrandSpinner size={12} /> 保存中…
              </>
            ) : (
              '确定'
            )}
          </button>
        </div>
      </Sheet>

      {/* 引擎选择弹层：锚定引擎图标上方弹出（左缘与图标左缘对齐，不盖住图标）；
          离场播 pop-out 后卸载（useEnterLeave 防硬切） */}
      {engineMenu.mounted && (
        <div
          className={`fixed inset-0 z-30 ${engineMenu.leaving ? 'overlay-out' : 'overlay-in'}`}
          style={engineMenu.leaving ? { pointerEvents: 'none' } : undefined}
          onClick={() => setShowEnginePicker(false)}
        >
          <div
            style={{ ...enginePopupStyle(), border: '1px solid var(--line)', background: 'var(--bg)', pointerEvents: engineMenu.leaving ? 'none' : undefined }}
            className={`rounded-2xl p-4 shadow-lg ${engineMenu.leaving ? 'pop-out' : 'pop-in'}`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="text-[13px] font-medium">切换引擎（将 fork 新会话）</div>
            <p className="mt-1 text-[11px]" style={{ color: 'var(--ink-faint)' }}>
              当前对话上下文完整保留在新分支中；原会话不受影响。
            </p>
            <div className="mt-3 grid grid-cols-2 gap-2">
              {engines.map((e) => (
                <button
                  key={e.id}
                  disabled={!e.available || forkingEngine !== null}
                  onClick={() => void forkToEngine(e.id)}
                  className="flex items-center gap-2 rounded-xl px-3 py-2 text-left text-[13px]"
                  style={{ border: '1px solid var(--line)', opacity: e.available ? 1 : 0.4 }}
                >
                  <span className="shrink-0" style={{ color: 'var(--ink)' }}>
                    <EngineIcon engine={e.id} size={14} />
                  </span>
                  <span className="min-w-0 flex-1">
                    {e.label}
                    {!e.available && <div className="text-[10px]" style={{ color: 'var(--ink-faint)' }}>未安装</div>}
                  </span>
                  {forkingEngine === e.id && <BrandSpinner size={12} />}
                </button>
              ))}
            </div>
            {forkingEngine && (
              <p className="mt-2 text-[11px]" style={{ color: 'var(--ink-faint)' }}>
                正在复制上下文并启动新引擎，可能需要几十秒…
              </p>
            )}
          </div>
        </div>
      )}
      {/* 审批/提问应答卡：引擎阻塞等待中自动弹出（seen 去重防反复），关掉后可从
          流内 Waiting 行/提问记录卡重开。guard=有挂起卡才渲染 —— 应答成功经
          approval.resolved 推送移除后自动收起；多卡排队时逐张续显。
          key=requestId：换卡即重挂，清掉上一张的作答态。 */}
      <Sheet open={showApproval && !!currentApproval} onClose={() => setShowApproval(false)}>
        {currentApproval && (
          <ApprovalCard
            key={currentApproval.requestId}
            card={currentApproval}
            onDone={() => {
              /* 应答成功：等 resolved 推送移除本卡（自动收起或切下一张）。 */
            }}
          />
        )}
      </Sheet>
      {/* 会话工作区调整（增删目录/切换工作目录；桌面负责引擎热重启）—— open 驱动进离场动画 */}
      {wsMeta && (
        <WorkspaceSheet
          open={showWs}
          meta={wsMeta}
          onClose={() => setShowWs(false)}
          onChanged={(m) => {
            setWsMeta(m);
            void refreshSessions();
          }}
        />
      )}
    </div>
  );
}

/** 「回到底部」悬浮钮：进离场状态机播 pop-in/out 后才卸载。外层 span 负责
 *  定位（-translate-x-1/2），内层按钮承担动画 —— pop 动画的 transform 会整体
 *  覆盖元素自身 transform，同元素叠用会横向跳位。 */
function BackToBottom({ show, onClick }: { show: boolean; onClick: () => void }): JSX.Element | null {
  const { mounted, leaving } = useEnterLeave(show, 150);
  if (!mounted) return null;
  return (
    <span className="absolute bottom-3 left-1/2 z-10 -translate-x-1/2">
      <button
        onClick={onClick}
        aria-label="回到底部"
        className={`flex h-9 w-9 items-center justify-center rounded-full text-[15px] shadow-md ${leaving ? 'pop-out' : 'pop-in'}`}
        style={{ border: '1px solid var(--line)', background: 'var(--bg-active)', color: 'var(--ink-soft)' }}
      >
        ↓
      </button>
    </span>
  );
}
