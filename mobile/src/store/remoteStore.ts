/**
 * remoteStore — 手机端全局状态（zustand + persist）。
 *
 * 持久化只存 relay_url / host_id / device_token / device_id / device_name；
 * approvals 由 approval.list + approval.new/resolved 双源维护；消息不增量
 * append —— 一律 invalidateMessages 后整页 refetch（turnEnded 三段式）。
 */

import { create } from 'zustand';
import { persist } from 'zustand/middleware';

import type {
  EngineInfo,
  PendingApproval,
  PublicSettings,
  RemoteCronTask,
  RemoteMessage,
  RemoteNotificationItem,
  SafeSessionMeta,
  SessionRuntimeView,
  SessionSummary,
} from '../rpc/protocol';
import { RpcClient, RpcError } from '../rpc/client';

export type HomeTab = 'sessions' | 'approvals' | 'notifications' | 'crons';

interface PersistedState {
  relayUrl: string;
  hostId: string;
  deviceToken: string;
  deviceId: string;
  deviceName: string;
}

interface RemoteStore extends PersistedState {
  /** persist 水合是否完成：zustand v5 水合是微任务异步 —— F5 首帧读到的是
   *  空默认值，路由守卫/连接引导必须等本标记，否则误判「未配对」。 */
  hydrated: boolean;
  // 连接
  connState: 'disconnected' | 'connecting' | 'authenticating' | 'ready' | 'reconnecting';
  replacedNotice: boolean;
  hostInfo: { hostName: string; appVersion: string } | null;
  // 数据（全量替换）
  /** session.list 至少成功拉取过一次：会话页据此区分「未加载」与「真不存在」，
   *  防 F5 直达详情页时拿空列表误判成「会话已删除」。 */
  sessionsLoaded: boolean;
  sessions: SessionSummary[];
  approvals: PendingApproval[];
  notifications: RemoteNotificationItem[];
  crons: RemoteCronTask[];
  settings: PublicSettings | null;
  engines: EngineInfo[];
  runtimeBySession: Record<string, SessionRuntimeView>;
  dispatching: Record<string, boolean>;
  /** 流式回显（sessionId → 当前回合累计正文）：session.stream 增量追加，
   *  turnEnded 后整页 refetch 收口并清空。 */
  streamBySession: Record<string, { turnId: number; text: string }>;
  metaBySession: Record<string, SafeSessionMeta>;
  messagesInvalidated: Record<string, number>; // sessionId → 递增序号，SessionPage 订阅后 refetch
  toast: string | null;
  // actions
  init: () => void;
  setPairingTarget: (relayUrl: string, hostId: string) => void;
  onPaired: (token: string, deviceId: string, deviceName: string, info: { hostName: string; appVersion: string }) => void;
  unpair: () => void;
  refreshAll: () => Promise<void>;
  refreshSessions: () => Promise<void>;
  showToast: (msg: string) => void;
  setRuntime: (sessionId: string, view: SessionRuntimeView) => void;
  handleEvent: (method: string, params: unknown) => void;
  invalidateMessages: (sessionId: string) => void;
}

let seq = 1;

export const client = new RpcClient();

export const useRemoteStore = create<RemoteStore>()(
  persist(
    (set, get) => ({
      relayUrl: '',
      hostId: '',
      deviceToken: '',
      deviceId: '',
      deviceName: '',
      hydrated: false,
      connState: 'disconnected',
      replacedNotice: false,
      hostInfo: null,
      sessionsLoaded: false,
      sessions: [],
      approvals: [],
      notifications: [],
      crons: [],
      settings: null,
      engines: [],
      runtimeBySession: {},
      dispatching: {},
      streamBySession: {},
      metaBySession: {},
      messagesInvalidated: {},
      toast: null,

      init: () => {
        // 监听器绑定已提到模块级 ensureClientWiring()（App effect 与 persist
        // 水合回调的执行顺序不定，谁先到都等价）；此处只做幂等接线。
        ensureClientWiring();
      },

      setPairingTarget: (relayUrl, hostId) => {
        // 配对 = 明确的换设备意图：无条件清旧 token，防止 connect() 的 onopen
        // 用旧 token 抢先 auth 与 invite 认证在同一连接上赛跑（后到者 -32600）。
        set({ deviceToken: '', deviceId: '', relayUrl, hostId });
        client.clearToken();
        client.configure(relayUrl, hostId, '');
        client.disconnect();
        client.connect();
      },

      onPaired: (token, deviceId, deviceName, info) => {
        set({ deviceToken: token, deviceId, deviceName, hostInfo: info });
        void get().refreshAll();
      },

      unpair: () => {
        client.clearToken();
        client.disconnect();
        set({ deviceToken: '', deviceId: '', hostInfo: null, sessionsLoaded: false, sessions: [], approvals: [], notifications: [], crons: [] });
      },

      refreshAll: async () => {
        try {
          const [sessions, approvals, notifications, crons, settings] = await Promise.all([
            client.call<SessionSummary[]>('session.list'),
            client.call<PendingApproval[]>('approval.list'),
            client.call<RemoteNotificationItem[]>('notification.list'),
            client.call<RemoteCronTask[]>('cron.list'),
            client.call<PublicSettings>('settings.getPublic'),
          ]);
          set({ sessions, approvals, notifications, crons, settings, sessionsLoaded: true });
        } catch (err) {
          if (err instanceof RpcError && err.code === -32000) return; // 超时静默，等下轮刷新
        }
      },

      refreshSessions: async () => {
        try {
          set({ sessions: await client.call<SessionSummary[]>('session.list'), sessionsLoaded: true });
        } catch {
          /* 静默 */
        }
      },

      showToast: (msg) => {
        set({ toast: msg });
        setTimeout(() => set({ toast: null }), 2500);
      },

      /** 显式写入某会话的 runtime 视图（getRuntime 拉取结果；事件推送同此入口）。 */
      setRuntime: (sessionId, view) => {
        set({ runtimeBySession: { ...get().runtimeBySession, [sessionId]: view } });
      },

      handleEvent: (method, paramsRaw) => {
        const p = (paramsRaw ?? {}) as Record<string, unknown>;
        switch (method) {
          case 'session.listChanged':
            void get().refreshAll();
            break;
          case 'session.updated': {
            const summary = p as unknown as SessionSummary;
            const sessions = get().sessions.filter((s) => s.id !== summary.id);
            set({ sessions: [summary, ...sessions] });
            // dispatching 残留自愈：会话回到 idle/error/closed 而本地仍标执行中
            // （false 事件在断线窗口丢失时），就地清除防「永远执行中」。
            if (
              summary.status === 'idle' ||
              summary.status === 'error' ||
              summary.status === 'closed'
            ) {
              const d = { ...get().dispatching };
              if (d[summary.id]) {
                delete d[summary.id];
                set({ dispatching: d });
              }
            }
            break;
          }
          case 'session.dispatching': {
            const dispatching = { ...get().dispatching, [String(p.sessionId)]: !!p.active };
            set({ dispatching });
            break;
          }
          case 'session.turnEnded': {
            // 三段式 refetch 的触发源：invalidate 让 SessionPage 自行按计划重拉；
            // 同时结束该会话的流式回显（最终态由 refetch 提供）。
            const streamBySession = { ...get().streamBySession };
            delete streamBySession[String(p.sessionId)];
            const dispatching = { ...get().dispatching };
            delete dispatching[String(p.sessionId)];
            set({ streamBySession, dispatching });
            get().invalidateMessages(String(p.sessionId));
            break;
          }
          case 'session.stream': {
            const sid = String(p.sessionId);
            const cur = get().streamBySession[sid];
            // 页面隐藏时跳过累积（省电）；回到前台由 refetch 收口，不追增量。
            if (document.hidden) break;
            const sameTurn = cur && cur.turnId === Number(p.turnId);
            set({
              streamBySession: {
                ...get().streamBySession,
                [sid]: { turnId: Number(p.turnId), text: (sameTurn ? cur.text : '') + String(p.append ?? '') },
              },
            });
            break;
          }
          case 'session.runtime': {
            const runtimeBySession = {
              ...get().runtimeBySession,
              [String(p.sessionId)]: p.runtime as SessionRuntimeView,
            };
            set({ runtimeBySession });
            break;
          }
          case 'approval.new': {
            const card = p as unknown as PendingApproval;
            set({ approvals: [...get().approvals.filter((a) => !(a.sessionId === card.sessionId && a.requestId === card.requestId)), card] });
            break;
          }
          case 'approval.resolved': {
            const sid = String(p.sessionId);
            const rid = String(p.requestId);
            set({ approvals: get().approvals.filter((a) => !(a.sessionId === sid && a.requestId === rid)) });
            break;
          }
          case 'notification.updated':
            set({ notifications: (p.items ?? []) as RemoteNotificationItem[] });
            break;
          default:
            break;
        }
      },

      invalidateMessages: (sessionId) => {
        const cur = get().messagesInvalidated[sessionId] ?? 0;
        set({ messagesInvalidated: { ...get().messagesInvalidated, [sessionId]: cur + 1 } });
      },
    }),
    {
      name: 'cyberlots-remote',
      partialize: (s): PersistedState => ({
        relayUrl: s.relayUrl,
        hostId: s.hostId,
        deviceToken: s.deviceToken,
        deviceId: s.deviceId,
        deviceName: s.deviceName,
      }),
      onRehydrateStorage: () => () => {
        // 水合完成（微任务级）：置位标记并接线（ensureClientWiring 幂等，见模块尾部）。
        useRemoteStore.setState({ hydrated: true });
        ensureClientWiring();
      },
    },
  ),
);

/** 递增序号生成器（key 用）。 */
export function nextSeq(): number {
  return seq++;
}

// ---------------------------------------------------------------- 客户端接线（模块级，一次性）

let wiringDone = false;

/** 幂等接线：事件监听 + 前台恢复通道 + 按持久化凭据引导连接。
 *  无论 persist 水合回调与 React effect 谁先执行、调用多少次都等价 ——
 *  消除 F5 时「监听器还没挂上就错过 auth 成功的刷新事件」导致的卡同步。 */
function ensureClientWiring(): void {
  if (!wiringDone) {
    wiringDone = true;
    client.onState((st) => useRemoteStore.setState({ connState: st }));
    client.onRefresh(() => void useRemoteStore.getState().refreshAll());
    client.onReplaced(() => useRemoteStore.setState({ replacedNotice: true }));
    client.onRevoked(() => {
      useRemoteStore.setState({ deviceToken: '', deviceId: '' });
      location.hash = '#pair';
    });
    client.onEvent((method, params) => useRemoteStore.getState().handleEvent(method, params));
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') client.ensureForegroundConnection();
    });
    window.addEventListener('pageshow', () => client.ensureForegroundConnection());
    window.addEventListener('online', () => client.ensureForegroundConnection());
  }
  const s = useRemoteStore.getState();
  if (s.relayUrl && s.hostId && s.deviceToken && !client.isConnected()) {
    client.configure(s.relayUrl, s.hostId, s.deviceToken, s.deviceId);
    client.connect();
  }
}

// persist 水合完成：置位标记并立即按凭据引导连接（微任务时序下先于 React effect）。
useRemoteStore.persist?.onFinishHydration?.(() => {
  useRemoteStore.setState({ hydrated: true });
  ensureClientWiring();
});
// 同步兜底：若水合在 create 时已完成（localStorage 同步路径），上面回调可能
// 已错过——拉一次状态对齐。onFinishHydration 在 v5 对已完成的首次水合也会触发，
// 这里只防极端时序。
queueMicrotask(() => {
  if (!useRemoteStore.getState().hydrated) return;
  ensureClientWiring();
});

// ------------------------------------------------------------- 页面级 RPC 辅助

/** 尾部消息拉取：先取首页拿 total，大会话再取尾部一页（渲染尾部 ≤100 条）。 */
export async function loadTail(sessionId: string): Promise<{ total: number; items: RemoteMessage[] }> {
  const head = await client.call<{ total: number; items: RemoteMessage[] }>('session.getMessages', { sessionId, offset: 0, limit: 50 }, 30_000);
  if (head.total <= head.items.length) return head;
  const tail = await client.call<{ total: number; items: RemoteMessage[] }>(
    'session.getMessages',
    { sessionId, offset: Math.max(0, head.total - 50), limit: 50 },
    30_000,
  );
  return { total: head.total, items: tail.items };
}

export async function loadRuntime(sessionId: string): Promise<SessionRuntimeView> {
  return client.call<SessionRuntimeView>('session.getRuntime', { sessionId }, 60_000);
}
