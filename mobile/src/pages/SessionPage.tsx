/** SessionPage — 会话详情（规格 §5.4）。
 *  - 打开即 warmUp + markRead；输入禁用 = busy（status/dispatching/closed 双保险）；
 *  - 发送 nonce 一次一换（90s 超时重试复用同一 nonce，改文本必须换）；
 *  - turnEnded 三段式 refetch：300ms / 1200ms / 4000ms。 */

import { useCallback, useEffect, useRef, useState } from 'react';

import type { RemoteMessage, SessionRuntimeView } from '../rpc/protocol';
import { RpcError } from '../rpc/client';
import { client, loadRuntime, loadTail } from '../store/remoteStore';
import { useRemoteStore } from '../store/remoteStore';
import { MessageBubble } from '../components/MessageBubble';
import { StatusBadge } from '../components/StatusBadge';
import { BrandSpinner } from '../components/BrandSpinner';
import { EffortPicker, ModeSwitch, ModelPicker } from '../components/SessionToolbar';
import type { EngineInfo } from '../rpc/protocol';

const REFETCH_DELAYS = [300, 1200, 4000];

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

export default function SessionPage({ sessionId }: { sessionId: string }): JSX.Element {
  const sessions = useRemoteStore((s) => s.sessions);
  const runtimeBySession = useRemoteStore((s) => s.runtimeBySession);
  const dispatching = useRemoteStore((s) => s.dispatching);
  const streamBySession = useRemoteStore((s) => s.streamBySession);
  const messagesInvalidated = useRemoteStore((s) => s.messagesInvalidated[sessionId] ?? 0);
  const showToast = useRemoteStore((s) => s.showToast);
  const refreshSessions = useRemoteStore((s) => s.refreshSessions);
  const refreshAll = useRemoteStore((s) => s.refreshAll);
  const sessionsLoaded = useRemoteStore((s) => s.sessionsLoaded);
  const connState = useRemoteStore((s) => s.connState);
  const deviceToken = useRemoteStore((s) => s.deviceToken);
  const setRuntime = useRemoteStore((s) => s.setRuntime);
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
  /** 乐观回显：发送成功即上屏（id = 服务端 messageId），refetch 拉到同 id 后移除。 */
  const [pending, setPending] = useState<RemoteMessage[]>([]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [engines, setEngines] = useState<EngineInfo[]>([]);
  const [showEnginePicker, setShowEnginePicker] = useState(false);
  const [showMore, setShowMore] = useState(false);
  const nonceRef = useRef<string | null>(null);
  const nonceTextRef = useRef<string>('');
  const bottomRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const session = sessions.find((s) => s.id === sessionId);
  const runtime = runtimeBySession[sessionId];

  // 消息拉取（尾部 ≤100 条）；expectId 命中时移除对应乐观气泡并报告成功。
  const refetch = useCallback(
    async (expectId?: string): Promise<boolean> => {
      try {
        const r = await loadTail(sessionId);
        setMessages(r.items.slice(-100));
        setTotal(r.total);
        if (expectId && r.items.some((m) => m.id === expectId)) {
          setPending((p) => p.filter((x) => x.id !== expectId));
          return true;
        }
        // 兜底：桌面旧版响应不带 messageId 时，按文本+时间窗对账，防止双气泡。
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

  useEffect(() => {
    void refetch();
    // warmUp 唤醒引擎（新桌面还会顺带水合思考档位并回推 runtime）；
    // 再显式 getRuntime 兜底 —— 即使引擎无事件也先渲染出 meta 级选择器。
    void client.call('session.warmUp', { sessionId }, 60_000).catch(() => undefined);
    void loadRuntime(sessionId)
      .then((v) => setRuntime(sessionId, v))
      .catch(() => undefined);
    void client.call('session.markRead', { sessionId }).then(refreshSessions).catch(() => undefined);
    void client
      .call<EngineInfo[]>('engine.listAvailable', {})
      .then(setEngines)
      .catch(() => undefined);
    setPending([]); // 切会话清空乐观气泡
    // F5 直达详情页：列表是空的，先全量刷新（连接建立后 session.list 才有数据）
    void refreshAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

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

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length, pending.length]);

  // busy = 真正的进行态；closed 是「只读终态」，不算 busy（否则会出现
  // 「执行中」胶囊和「会话已关闭」占位同时显示的矛盾 UI）。
  const busy =
    sending ||
    !!session &&
      (session.status === 'starting' || session.status === 'running' || session.status === 'awaiting' || !!dispatching[sessionId]);

  const send = async (): Promise<void> => {
    const text = input.trim();
    if (!text || busy || !session) return;
    // 改文本必须换新 nonce；同文本超时重试复用同一 nonce（90s 客户端超时）。
    if (nonceRef.current == null || nonceTextRef.current !== text) {
      nonceRef.current = crypto.randomUUID();
      nonceTextRef.current = text;
    }
    const nonce = nonceRef.current;
    setSending(true);
    setInput('');
    // 乐观回显：点击发送立即上屏（不等 RPC 返回 —— prompt 要等引擎接单，
    // 可能横跨启动/转写数十秒）。成功后换成服务端 messageId 供 refetch 对账。
    const localId = `pending-${nonce}`;
    setPending((p) => [...p, { kind: 'user', id: localId, turnId: -1, text, createdAt: Date.now() }]);
    let expectId: string = localId;
    try {
      const r = await client.call<{ accepted: true; messageId?: string }>('session.send', { sessionId, text, nonce }, 90_000);
      expectId = r.messageId ?? localId;
      setPending((p) => p.map((x) => (x.id === localId ? { ...x, id: expectId } : x)));
      void refetchLadder(expectId);
    } catch (err) {
      setPending((p) => p.filter((x) => x.id !== localId)); // 失败撤下气泡
      const code = err instanceof RpcError ? err.code : undefined;
      if (code === 4009) showToast('会话正忙，稍后再发');
      else if (code === 4003) showToast('会话已关闭');
      else if (code === -32000) showToast('发送超时，重试将复用同一消息（不会重复）');
      else showToast('发送失败，请重试');
      setInput(text); // 失败恢复输入框
    } finally {
      setSending(false);
    }
  };

  const forkToEngine = async (engineId: string): Promise<void> => {
    setShowEnginePicker(false);
    try {
      const r = await client.call<{ newSessionId: string }>('session.forkToEngine', { sessionId, engineId }, 120_000);
      showToast('已创建新会话');
      location.hash = `#session/${r.newSessionId}`;
    } catch {
      showToast('分叉失败');
    }
  };

  // 列表尚未加载（F5 直达 / 重连中）：不能据此判定「已删除」。
  if (!sessionsLoaded) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3" style={{ color: 'var(--ink-faint)' }}>
        <BrandSpinner size={16} />
        <span className="text-[12px]">{connState === 'ready' ? '正在同步会话…' : '正在连接桌面…'}</span>
      </div>
    );
  }

  if (!session) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3" style={{ color: 'var(--ink-faint)' }}>
        <span className="text-[13px]">会话已删除</span>
        <button onClick={() => (location.hash = '#home')} className="rounded-lg px-3 py-1.5 text-[12px]" style={{ border: '1px solid var(--line)' }}>
          返回列表
        </button>
      </div>
    );
  }

  // 展示列表 = 已落盘消息 + 未对账的乐观气泡（同 id 出现后自动消失）。
  const shown = [...messages, ...pending.filter((p) => !messages.some((m) => m.id === p.id))];
  /** 流式回显：桌面 session.stream 增量累计的当前回合正文（回合结束即清）。 */
  const stream = streamBySession[sessionId];

  return (
    <div className="flex h-full flex-col">
      {/* 头部 */}
      <div className="flex items-baseline gap-2 px-3 py-2.5" style={{ borderBottom: '1px solid var(--line)' }}>
        <button onClick={() => (location.hash = '#home')} className="shrink-0 self-center rounded-lg px-2 py-1 text-[13px]" style={{ color: 'var(--ink-faint)' }}>
          ←
        </button>
        <StatusBadge status={session.status} interrupted={!!session.interrupted} />
        <span className="min-w-0 flex-1 truncate text-[14px] font-medium">{session.title}</span>
      </div>

      {/* 消息区（min-w-0 + overflow-x-hidden：长代码块/表格不得撑出横向滚动） */}
      <div ref={listRef} className="min-w-0 w-full flex-1 space-y-2 overflow-y-auto overflow-x-hidden px-3 py-3">
        {shown.length === 0 ? (
          <div className="flex items-center justify-center gap-2 pt-12 text-[12px]" style={{ color: 'var(--ink-faint)' }}>
            <BrandSpinner size={13} /> 正在加载…
          </div>
        ) : (
          shown.map((m) => <MessageBubble key={m.id} msg={m} />)
        )}
        {/* 流式回答气泡：增量正文 + spinner；回合结束由 refetch 收口替代 */}
        {stream && stream.text.trim().length > 0 && (
          <div className="flex items-start gap-1.5">
            <BrandSpinner size={12} />
            <div className="min-w-0 flex-1">
              <MessageBubble
                msg={{ kind: 'text', id: `stream-${stream.turnId}`, turnId: stream.turnId, text: stream.text, streaming: true, createdAt: Date.now() }}
              />
            </div>
          </div>
        )}
        <div ref={bottomRef} />
      </div>

      {/* 输入区 —— 与桌面 Composer 同构：一张圆角卡片，无边框输入框 + 底部控件行融为一体 */}
      <div className="border-t px-3 pt-2 pb-5">
        {busy && (
          <div className="pointer-events-none -mb-6 flex justify-center">
            <div className="flex items-center gap-1.5 rounded-full px-3 py-1 text-[10.5px]" style={{ background: 'var(--bg-active)', color: 'var(--ink-soft)' }}>
              <BrandSpinner size={11} /> 执行中
            </div>
          </div>
        )}
        <div
          className="rounded-2xl border shadow-sm transition"
          style={{ borderColor: 'var(--line)', background: 'var(--bg-input)' }}
        >
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void send();
              }
            }}
          disabled={false}
          rows={Math.max(3, Math.min(6, input.split('\n').length))}
          placeholder={busy ? '执行中…' : '输入消息…'}
            className="max-h-44 min-h-[72px] w-full resize-none bg-transparent px-3 pb-1 pt-3 text-[13px] outline-none"
            style={{ color: 'var(--ink)' }}
          />
          {/* 控件行：引擎 · 模型 · 思考深度 · ＋ ··· 发送（同卡片底部，同桌面） */}
          <div className="flex items-center gap-1.5 overflow-x-auto px-2 pb-2">
            <button
              onClick={() => setShowEnginePicker(true)}
              disabled={busy}
              className="shrink-0 self-center rounded-lg px-2 py-1 text-[11.5px]"
              style={{ background: 'var(--bg-active)', color: 'var(--ink-soft)' }}
            >
              ⚙ {ENGINE_DISPLAY[session.engine] ?? session.engine}
            </button>
            {runtime && (
              <>
                <ModelPicker sessionId={sessionId} runtime={runtime} onToast={showToast} />
                <EffortPicker sessionId={sessionId} runtime={runtime} onToast={showToast} />
              </>
            )}
            {/* 权限/Plan 收进 ＋ 菜单（手机宽度有限） */}
            <button
              onClick={() => setShowMore(true)}
              className="shrink-0 self-center rounded-lg px-2 py-1 text-[12px]"
              style={{ background: 'var(--bg-active)', color: 'var(--ink-soft)' }}
            >
              ＋
            </button>
            <span className="min-w-2 flex-1" />
            <button
              onClick={() => void send()}
              disabled={busy}
              className="shrink-0 self-center rounded-lg px-4 py-1.5 text-[13px] font-medium text-white"
              style={{ background: 'var(--accent)', opacity: busy ? 0.4 : 1 }}
            >
              发送
            </button>
          </div>
        </div>
      </div>

      {/* ＋ 菜单：权限模式 / 计划模式（低频控制项，收纳省宽度） */}
      {showMore && runtime && (
        <div className="fixed inset-0 z-40 flex items-end justify-center bg-black/40 px-6 pb-10" onClick={() => setShowMore(false)}>
          <div className="w-full max-w-md rounded-2xl p-4" style={{ background: 'var(--bg)' }} onClick={(e) => e.stopPropagation()}>
            <div className="text-[13px] font-medium">会话选项</div>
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
            <p className="mt-2 text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
              可用档位以引擎实际支持为准；设置后以桌面回推为准。
            </p>
          </div>
        </div>
      )}

      {/* 引擎选择确认弹窗 */}
      {showEnginePicker && (
        <div className="fixed inset-0 z-40 flex items-end justify-center bg-black/40 px-6 pb-10" onClick={() => setShowEnginePicker(false)}>
          <div className="w-full max-w-md rounded-2xl p-4" style={{ background: 'var(--bg)' }} onClick={(e) => e.stopPropagation()}>
            <div className="text-[13px] font-medium">切换引擎（将 fork 新会话）</div>
            <p className="mt-1 text-[11px]" style={{ color: 'var(--ink-faint)' }}>
              当前对话上下文完整保留在新分支中；原会话不受影响。
            </p>
            <div className="mt-3 grid grid-cols-2 gap-2">
              {engines.map((e) => (
                <button
                  key={e.id}
                  disabled={!e.available}
                  onClick={() => void forkToEngine(e.id)}
                  className="rounded-xl px-3 py-2 text-left text-[13px]"
                  style={{ border: '1px solid var(--line)', opacity: e.available ? 1 : 0.4 }}
                >
                  {e.label}
                  {!e.available && <div className="text-[10px]" style={{ color: 'var(--ink-faint)' }}>未安装</div>}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
