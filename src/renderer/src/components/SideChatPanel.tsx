/**
 * SideChatPanel — a read-only fork of the main conversation, hosted as
 * a tab in RightDock (item 4). Model and reasoning-effort are
 * switchable; the branch stays in plan (read-only) mode so it can
 * answer questions but never writes files or runs commands. 只读提示
 * 不再常驻——悬浮 dock 里的 sidechat tab 时以 tooltip 展示。
 * 面板宽度由 RightDock 统一管理（dock 左缘把手拖拽），此处只受控渲染。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, GitFork, Square } from 'lucide-react';

import { useChatStore } from '../store/chatStore';
import { useT } from '../i18n';
import { BrandSpinner } from './brand';
import { Tip } from './Tip';
import MessageList from './MessageList';
import PermissionSheet from './PermissionSheet';
import { EffortPicker, ModelPicker } from './Composer';
import OpencodeModelPicker from './OpencodeModelPicker';


/** kimi 分支的只读护栏：kimi 没有 read-only sandbox，靠每条消息前置
 *  硬指令约束（codex 分支用 plan/read-only 模式，无需此护栏）。 */
const SIDECHAT_GUARD =
  '【只读分支约束】本消息来自只读 sidechat：只允许阅读文件与回答问题，禁止一切写入/编辑/执行命令/创建计划文件等有副作用操作，也不要进入任何 Plan 工作流，直接用文字作答。';

export default function SideChatPanel({ sessionId, width }: { sessionId: string; width: number }): JSX.Element {
  const t = useT();
  const meta = useChatStore((s) => s.sessions.find((m) => m.id === sessionId));
  const ui = useChatStore((s) => s.ui[sessionId]);
  const cancelling = useChatStore((s) => !!s.cancelling[sessionId]);
  const sendKey = useChatStore((s) => s.settings?.sendKey ?? 'enter');
  // 未发送草稿按分支会话保留（卸载时写回 store，与主 Composer 同机制）。
  const [text, setText] = useState(() => useChatStore.getState().drafts[sessionId] ?? '');
  const textRef = useRef(text);
  textRef.current = text;
  useEffect(() => {
    return () => {
      useChatStore.setState((s) => ({ drafts: { ...s.drafts, [sessionId]: textRef.current } }));
    };
  }, [sessionId]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  const messages = ui?.messages ?? [];
  // 分支起始继承的历史仅作上下文（引擎侧仍完整可见），面板不重复渲染主对话——
  // 只显示分支内新产生的问答；forkSeedCount 为 fork 时的历史条数。
  const seed = meta?.forkSeedCount ?? 0;
  // 稳定引用：父级无关重渲染时不生成新的 slice 数组，让 MessageList
  // 的 memo/useMemo 能命中，避免每次都对分支历史重跑折叠。
  const visible = useMemo(() => (seed > 0 ? messages.slice(seed) : messages), [messages, seed]);
  const sending = useChatStore((s) => !!s.sending[sessionId]);
  // 主进程投递在途（cron/赛马等来源）同样算忙：此时直发会撞上在途投递。
  const dispatching = useChatStore((s) => !!s.dispatching[sessionId]);
  const busy = meta?.status === 'running' || meta?.status === 'awaiting' || sending || dispatching;

  useEffect(() => {
    const el = scrollRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [messages]);

  // 同 ChatView：折叠块 200ms 高度动画期间用 ResizeObserver 逐帧贴底。
  // 同时监听滚动容器：输入框高度变化时视口缩放，仅监听内容不够。
  useEffect(() => {
    const el = scrollRef.current;
    const content = contentRef.current;
    if (!el || !content) return;
    const ro = new ResizeObserver(() => {
      if (stick.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(content);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const send = (): void => {
    const value = text.trim();
    // 启动中不拦 — 主进程 prompt 会等引擎就绪后投递（与主 Composer 一致）。
    if (!value || busy) return;
    setText('');
    // kimi/opencode 无 read-only 硬隔离（plan agent 会写计划文件），
    // 用只读指令前缀软约束；codex 已由 plan 模式沙箱硬隔离。
    const guard = meta?.engine === 'kimi' || meta?.engine === 'opencode' ? SIDECHAT_GUARD : undefined;
    void useChatStore.getState().sendPromptTo(sessionId, value, undefined, guard);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
    if (sendKey === 'ctrl-enter') {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        send();
      }
      return;
    }
    if (!e.shiftKey && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      send();
    }
  };

  return (
    <aside className="panel-in flex min-h-0 shrink-0 flex-col bg-bg-panel" style={{ width }}>
      <div
        ref={scrollRef}
        onScroll={() => {
          const el = scrollRef.current;
          if (el) stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
        }}
        className="min-h-0 flex-1 overflow-y-auto"
      >
        <div ref={contentRef} className="flex flex-col gap-3 px-3 py-3 text-[13px]">
          <ForkSeam
            anchorText={meta?.forkAnchorText}
            anchorId={meta?.forkAnchorId}
            parentId={meta?.parentId}
            empty={visible.length === 0 && !busy}
          />
          {visible.length > 0 && <MessageList sessionId={sessionId} messages={visible} />}
        </div>
      </div>

      <PermissionSheet sessionId={sessionId} />

      {/* mini composer：与主输入框同规格（圆角/字号/内距/按钮尺寸），pb-5 与底缘对齐 */}
      <div className="shrink-0 px-3 pb-5 pt-1">
        <div className="rounded-2xl border border-line bg-bg-input shadow-sm">
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={onKeyDown}
            rows={Math.min(5, Math.max(1, text.split('\n').length))}
            placeholder={t('sidechatPlaceholder')}
            className="no-scrollbar block max-h-32 min-h-[3.25rem] w-full resize-none overflow-y-auto bg-transparent px-4 pb-1 pt-3 text-body outline-none placeholder:text-ink-soft"
          />
          <div className="flex items-center gap-1.5 px-3 pb-2.5">
            <div className="flex-1" />
            {meta?.engine === 'opencode' ? (
              <OpencodeModelPicker sessionId={sessionId} portal />
            ) : (
              <ModelPicker sessionId={sessionId} portal />
            )}
            {(meta?.engine === 'codex' || meta?.engine === 'opencode' || meta?.engine === 'kimi' || meta?.engine === 'omp' || meta?.engine === 'claude' || meta?.engine === 'dsh') && <EffortPicker sessionId={sessionId} align="right" />}
            {busy ? (
              <button
                onClick={() => void useChatStore.getState().cancelSession(sessionId)}
                disabled={cancelling}
                title={cancelling ? t('stopping') : t('stop')}
                className="flex h-8 w-8 items-center justify-center rounded-full bg-ink text-bg transition hover:opacity-80 disabled:opacity-80"
              >
                {cancelling ? <BrandSpinner size={14} /> : <Square size={13} fill="currentColor" />}
              </button>
            ) : (
              <button
                onClick={send}
                disabled={!text.trim()}
                title={t('send')}
                className="flex h-8 w-8 items-center justify-center rounded-full bg-accent text-white transition hover:opacity-90 disabled:opacity-30"
              >
                <ArrowUp size={15} />
              </button>
            )}
          </div>
        </div>
      </div>
    </aside>
  );
}

let seamNonce = 0;

/** Fork seam — 分叉缝：标识分支快照点。
 *  锚点行可点击定位主对话（Tip 提示），附带临时分支提醒。 */
function ForkSeam({
  anchorText,
  anchorId,
  parentId,
  empty,
}: {
  anchorText?: string;
  anchorId?: string;
  parentId?: string;
  empty: boolean;
}): JSX.Element {
  const t = useT();
  const label = anchorText
    ? t('sidechatSeamAnchor', { q: anchorText.length > 24 ? anchorText.slice(0, 24) + '…' : anchorText })
    : t('sidechatSeamStart');
  const canLocate = !!(anchorId && parentId);

  const locate = (): void => {
    if (!canLocate) return;
    useChatStore.setState({
      searchHighlight: { sessionId: parentId, messageId: anchorId, query: '', nonce: ++seamNonce },
    });
  };

  const anchor = (
    <span className={`flex items-center gap-1 ${canLocate ? 'cursor-pointer transition hover:text-accent' : ''}`}>
      <GitFork size={12} className="shrink-0 rotate-180" />
      <span className="max-w-[90%] truncate">{label}</span>
    </span>
  );

  return (
    <div className={`flex flex-col items-center gap-1 text-[11.5px] text-ink-faint ${empty ? 'py-4' : 'pb-1'}`}>
      {canLocate ? (
        <Tip content={t('sidechatSeamLocate')}>
          <button onClick={locate}>{anchor}</button>
        </Tip>
      ) : (
        anchor
      )}
      {empty && (
        <p className="mt-1 max-w-[85%] text-center text-[11px] leading-[18px] text-ink-faint/60">
          {t('sidechatEmpty')}
          <br />
          {t('sidechatEphemeral')}
        </p>
      )}
    </div>
  );
}

