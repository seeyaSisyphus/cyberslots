/**
 * SideChatPanel — a temporary fork of the main conversation, hosted as
 * a tab in RightDock (item 4). Model, permission mode, and reasoning-effort
 * are switchable independently for the branch; it inherits parent permissions
 * and shares the main context without affecting the main conversation stream.
 * 面板宽度由 RightDock 统一管理（dock 左缘把手拖拽），此处只受控渲染。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, GitFork, Image as ImageIcon, Square } from 'lucide-react';

import { useChatStore } from '../store/chatStore';
import { isPromptInFlightFlags } from '../store/promptDelivery';
import { useT } from '../i18n';
import { BrandSpinner } from './brand';
import { BackToBottom } from './BackToBottom';
import { Tip } from './Tip';
import {
  CHAT_CARD_FRAME,
  CHAT_CONTENT_COLUMN,
  CHAT_OUTER_GUTTER,
  CHAT_SCROLLER_GUTTER,
  COMPOSER_INPUT_PX,
} from './chatColumnLayout';
import MessageList from './MessageList';
import PermissionSheet from './PermissionSheet';
import QuestionPin from './QuestionPin';
import { ImageThumb, Lightbox, draftLightboxSlots } from './attachments';
import { useAttachmentDraftPipeline } from '../hooks/useAttachmentDraftPipeline';
import { useComposerDraft } from '../hooks/useComposerDraft';
import { useSendKeyHandler } from '../hooks/useSendKeyHandler';
import { ensureSessionMemory, peekSessionMemory } from '../store/rightPanelMemoryStore';
import { useStickToBottom } from '../hooks/useStickToBottom';
import { ModelPicker, PermissionPicker } from './Composer';

export default function SideChatPanel({ sessionId, width }: { sessionId: string; width: number }): JSX.Element {
  const t = useT();
  const meta = useChatStore((s) => s.sessions.find((m) => m.id === sessionId));
  const ui = useChatStore((s) => s.ui[sessionId]);
  const pending = useChatStore((s) => s.pendingMessages[sessionId]);
  const cancelling = useChatStore((s) => !!s.cancelling[sessionId]);
  const sendKey = useChatStore((s) => s.settings?.sendKey ?? 'enter');
  // 未发送草稿与图片附件按分支会话保留：初始化/卸载写回/图片预览恢复统一走
  // 共享 useComposerDraft（与主 Composer 同机制；分支输入框只接受图片，
  // 无行内文件胶囊/选区）。restoreInitialPreviews = 本面板原有的「缺预览草稿
  // 挂载时读盘回填」行为，主 Composer 不做，故显式开启。
  const {
    text,
    setText,
    attachments,
    setAttachments,
    restoreAttachmentPaths,
  } = useComposerDraft(sessionId, { imagesOnly: true, restoreInitialPreviews: true });
  const [lightbox, setLightbox] = useState<number | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // 回退提问 / 投递期中止的回填通道（chatStore → composerDrafts，nonce 驱动、
  // 消费即清）：主 Composer 按自己的 sessionId 消费主会话那一份；本面板必须消费
  // 分支自己的这一份 —— 否则分支里回退后文本进了无人消费的格子，永远回不到
  // 分支输入框（2026-10-02 用户报障）。分支消息只可能有图片附件（输入框不接受
  // 文件胶囊/选区），文本直接回填 textarea。
  const undoDraft = useChatStore((s) => s.composerDrafts[sessionId]);
  useEffect(() => {
    if (!undoDraft) return;
    useChatStore.setState((s) => ({ composerDrafts: { ...s.composerDrafts, [sessionId]: undefined } }));
    // 归档态只消费不回填（同主 Composer：只读会话不改输入框）。
    if (useChatStore.getState().sessions.find((m) => m.id === sessionId)?.archived) return;
    setText(undoDraft.text);
    restoreAttachmentPaths(undoDraft.attachments ?? []);
    textareaRef.current?.focus();
  }, [undoDraft, sessionId]);
  const messages = useMemo(
    () => [...(ui?.messages ?? []), ...(pending ?? [])],
    [ui?.messages, pending],
  );
  // 分支起始继承的历史仅作上下文（引擎侧仍完整可见），面板不重复渲染主对话——
  // 只显示分支内新产生的问答；forkSeedCount 为 fork 时的历史条数。
  const seed = meta?.forkSeedCount ?? 0;
  // 稳定引用：父级无关重渲染时不生成新的 slice 数组，让 MessageList
  // 的 memo/useMemo 能命中，避免每次都对分支历史重跑折叠。
  const visible = useMemo(() => (seed > 0 ? messages.slice(seed) : messages), [messages, seed]);
  const sending = useChatStore((s) => !!s.sending[sessionId]);
  // 主进程投递在途（cron/赛马等来源）与回退事务同样算忙：与 promptDelivery/Composer 同源。
  const dispatching = useChatStore((s) => !!s.dispatching[sessionId]);
  const undoing = useChatStore((s) => !!s.undoing[sessionId]);
  const busy = isPromptInFlightFlags({ status: meta?.status, sending, dispatching, undoing });
  // 注：本面板 busy 时**恒显中止钮**（不随草稿切换为排队），无主 Composer
  // 「有草稿就摸不到中止」的死角，故不接右键翻面彩蛋。

  // 贴底跟随下沉到共享件（桌面唯一真源，含「输入层立即打断 + 位置归属校验 +
  // 粘性打断复挂门禁」三道闸）：本面板此前那份私有实现正是「流式输出时上滑又被
  // 自动贴底」的复发点（ResizeObserver 抢在滚轮 scroll 事件之前钉底）。
  // resetKey 用分支会话 id：分支面板实例跨分支复用，切分支时复位跟随态；
  // 切到 files/web tab 卸载再切回时保留离底滚动位置。
  const stick = useStickToBottom(visible, sessionId, {
    restoreRatio: () => {
      const cached = peekSessionMemory(sessionId)?.sidechatScroll;
      return cached && !cached.atBottom ? cached.ratio : null;
    },
    onPersist: (el, atBottom) => {
      const mem = ensureSessionMemory(sessionId);
      if (!mem) return;
      const maxScroll = el.scrollHeight - el.clientHeight;
      const ratio = maxScroll > 0 ? Math.max(0, Math.min(1, el.scrollTop / maxScroll)) : 1;
      mem.sidechatScroll = { ratio, atBottom };
    },
  });
  const { scrollRef, contentRef, atBottom, scrollToBottom, interrupt } = stick;
  // 稳定化 onBeforeJump 引用，避免每次 render 击穿 memo(QuestionPin)（同 ChatView）。
  const stickInterruptRef = useRef(interrupt);
  stickInterruptRef.current = interrupt;
  const onBeforeJump = useCallback(() => stickInterruptRef.current(), []);

  const send = (): void => {
    const value = text.trim();
    // 启动中不拦 — 主进程 prompt 会等引擎就绪后投递（与主 Composer 一致）。
    if ((!value && attachments.length === 0) || busy) return;
    const paths = attachments.length ? attachments.map((a) => a.path) : undefined;
    setText('');
    for (const a of attachments) if (a.preview) URL.revokeObjectURL(a.preview);
    setAttachments([]);
    // 统一走 deliverOrQueuePrompt：空闲且已有排队项时按 FIFO 追加并带 resumeHeldQueue，绝不越过既有队列裸发。
    void useChatStore.getState().deliverOrQueuePrompt(sessionId, {
      text: value,
      attachments: paths,
    });
  };

  const fileInputRef = useRef<HTMLInputElement>(null);
  const {
    addFiles: addImageFiles,
    onPaste,
    removeAttachment,
  } = useAttachmentDraftPipeline({
    attachments,
    setAttachments,
    imagesOnly: true,
    revokeOnUnmount: false,
    scopeKey: sessionId,
    pastedImageLabel: t('pastedImage'),
  });

  const onKeyDown = useSendKeyHandler<HTMLTextAreaElement>({
    mode: sendKey,
    onSend: send,
  });

  return (
    <aside className="panel-in flex min-h-0 shrink-0 flex-col bg-bg" style={{ width }}>
      <div className="relative min-h-0 flex-1">
        <div
          ref={scrollRef}
          onScroll={stick.onScroll}
          className={`relative h-full overflow-x-hidden overflow-y-auto ${CHAT_SCROLLER_GUTTER}`}
        >
          <div ref={contentRef} className={`isolate ${CHAT_CONTENT_COLUMN} flex min-w-0 flex-col gap-3 py-3 text-[13px]`}>
            <ForkSeam
              anchorText={meta?.forkAnchorText}
              anchorId={meta?.forkAnchorId}
              parentId={meta?.parentId}
              empty={visible.length === 0 && !busy}
            />
            {visible.length > 0 && <MessageList sessionId={sessionId} messages={visible} />}
          </div>
        </div>
        {/* 当前提问滚出上缘后钉在顶部的提问胶囊（点击回跳） */}
        <QuestionPin sessionId={sessionId} messages={visible} scrollRef={scrollRef} onBeforeJump={onBeforeJump} />
        {/* 离底时悬浮在滚动区底缘中央的「回到底部」（Composer 上方） */}
        <BackToBottom show={!atBottom} onClick={scrollToBottom} />
      </div>

      <PermissionSheet sessionId={sessionId} />

      {/* mini composer：横向列壳与外边距复用主对话单一真源（px-6 / max-w-3xl / px-4），pb-5 与底缘对齐 */}
      <div className={`shrink-0 ${CHAT_OUTER_GUTTER} pb-5 pt-1`}>
        <div className={CHAT_CARD_FRAME}>
          <div className="relative rounded-modal border border-line/70 bg-bg-input shadow-sm">
            {/* 图片附件 — 输入框内顶部缩略图（点击放大，悬停右上角 × 移除，同主 Composer）*/}
            {attachments.length > 0 && (
              <div className="flex flex-wrap gap-2 px-3 pb-1 pt-3">
                {attachments.map((a, i) => (
                  <ImageThumb
                    key={a.path}
                    att={a}
                    onOpen={() => setLightbox(i)}
                    onRemove={() => removeAttachment(a.path)}
                  />
                ))}
              </div>
            )}
            <textarea
              ref={textareaRef}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={onKeyDown}
              onPaste={onPaste}
              rows={Math.min(5, Math.max(1, text.split('\n').length))}
              placeholder={t('sidechatPlaceholder')}
              className={`no-scrollbar block max-h-32 min-h-[3.25rem] w-full resize-none overflow-y-auto bg-transparent ${COMPOSER_INPUT_PX} pb-1 pt-3 text-body outline-none placeholder:text-ink-faint`}
            />
            <div className="flex items-center gap-1.5 px-2 pb-2">
              <Tip content={t('addImage')}>
                <button
                  onClick={() => fileInputRef.current?.click()}
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                >
                  <ImageIcon size={15} />
                </button>
              </Tip>
              {/* 隐藏的系统文件选择器（仅图片） */}
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                multiple
                className="hidden"
                onChange={(e) => {
                  const list = Array.from(e.target.files ?? []);
                  if (list.length) addImageFiles(list);
                  e.target.value = '';
                }}
              />
              <PermissionPicker
                sessionId={sessionId}
                align="right"
                buttonClassName="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-soft transition hover:bg-bg-hover hover:text-ink"
              />
              <div className="flex-1" />
              <ModelPicker sessionId={sessionId} portal />
              {busy ? (
                <Tip content={cancelling ? t('stopping') : t('stop')}>
                  <button
                    onClick={() => void useChatStore.getState().cancelSession(sessionId)}
                    disabled={cancelling}
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-ink text-bg transition hover:opacity-80 disabled:opacity-80"
                  >
                    {cancelling ? <BrandSpinner size={14} color="var(--bg)" /> : <Square size={13} fill="currentColor" />}
                  </button>
                </Tip>
              ) : (
                <button
                  onClick={send}
                  disabled={!text.trim() && attachments.length === 0}
                  aria-label={t('send')}
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-accent text-white transition hover:opacity-90 disabled:opacity-30"
                >
                  <ArrowUp size={15} />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      <Lightbox
        srcs={draftLightboxSlots(attachments)}
        index={lightbox}
        onIndexChange={setLightbox}
        onClose={() => setLightbox(null)}
      />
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

