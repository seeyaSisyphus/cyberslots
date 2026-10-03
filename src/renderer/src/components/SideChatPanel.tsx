/**
 * SideChatPanel — a read-only fork of the main conversation, hosted as
 * a tab in RightDock (item 4). Model and reasoning-effort are
 * switchable; the branch stays in plan (read-only) mode so it can
 * answer questions but never writes files or runs commands. 只读提示
 * 不再常驻——悬浮 dock 里的 sidechat tab 时以 tooltip 展示。
 * 面板宽度由 RightDock 统一管理（dock 左缘把手拖拽），此处只受控渲染。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, GitFork, Image as ImageIcon, Square } from 'lucide-react';

import { useChatStore, type DraftAttachment } from '../store/chatStore';
import { useT } from '../i18n';
import { SIDECHAT_GUARD, sidechatNeedsGuard } from '@shared/sidechat';
import { BrandSpinner } from './brand';
import { Tip } from './Tip';
import MessageList from './MessageList';
import PermissionSheet from './PermissionSheet';
import { IMAGE_RE, ImageThumb, Lightbox, draftLightboxSlots } from './attachments';
import { useStickToBottom } from '../hooks/useStickToBottom';
import { ModelPicker } from './Composer';

export default function SideChatPanel({ sessionId, width }: { sessionId: string; width: number }): JSX.Element {
  const t = useT();
  const meta = useChatStore((s) => s.sessions.find((m) => m.id === sessionId));
  const ui = useChatStore((s) => s.ui[sessionId]);
  const cancelling = useChatStore((s) => !!s.cancelling[sessionId]);
  const sendKey = useChatStore((s) => s.settings?.sendKey ?? 'enter');
  // 未发送草稿按分支会话保留（卸载时写回 store，与主 Composer 同机制）。
  const [text, setText] = useState(() => useChatStore.getState().drafts[sessionId] ?? '');
  // 图片附件草稿（仅图片，无行内文件胶囊）：同 drafts 机制按分支会话保留。
  const [attachments, setAttachments] = useState<DraftAttachment[]>(
    () => (useChatStore.getState().draftAttachments[sessionId] ?? []).filter((a) => a.isImage),
  );
  const [lightbox, setLightbox] = useState<number | null>(null);
  const textRef = useRef(text);
  textRef.current = text;
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    return () => {
      // 会话已删除时不再回写，避免卸载清理把刚清掉的草稿/附件复活（同主 Composer）。
      if (!useChatStore.getState().sessions.some((m) => m.id === sessionId)) return;
      useChatStore.setState((s) => ({
        drafts: { ...s.drafts, [sessionId]: textRef.current },
        draftAttachments: { ...s.draftAttachments, [sessionId]: attachmentsRef.current },
      }));
    };
  }, [sessionId]);

  // 恢复的图片草稿缺预览时（object URL 已失效）读盘转 data URL 回填，
  // 否则 ImageThumb 退化为空白图标占位（同主 Composer restorePaths）。
  const restoredPreviews = useRef(false);

  /** 图片路径读盘回填预览：读盘失败登记 previewFailed（缩略图显「不可用」而非永久占位）。 */
  const loadImagePreview = (path: string): void => {
    window.cyberslots
      .attachmentDataUrl(path)
      .then((dataUrl) => {
        setAttachments((prev) =>
          prev.map((x) => {
            if (x.path !== path || x.preview) return x;
            return dataUrl ? { ...x, preview: dataUrl, previewFailed: false } : { ...x, previewFailed: true };
          }),
        );
      })
      .catch(() => {
        setAttachments((prev) => prev.map((x) => (x.path === path && !x.preview ? { ...x, previewFailed: true } : x)));
      });
  };

  useEffect(() => {
    if (restoredPreviews.current) return;
    restoredPreviews.current = true;
    for (const a of attachmentsRef.current) {
      if (a.preview) continue;
      loadImagePreview(a.path);
    }
  }, []);

  /** 回填图片附件（回退/投递中止共用）：按路径去重进附件行，逐张异步回填预览。 */
  const restoreImageAttachments = (paths: string[]): void => {
    const imgs = paths.filter((p) => IMAGE_RE.test(p));
    if (!imgs.length) return;
    setAttachments((prev) => {
      const known = new Set(prev.map((a) => a.path));
      const fresh = imgs
        .filter((p) => !known.has(p))
        .map((p) => ({ path: p, name: p.split(/[\\/]/).pop() ?? p, isImage: true }));
      return fresh.length ? [...prev, ...fresh] : prev;
    });
    for (const p of imgs) loadImagePreview(p);
  };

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
    restoreImageAttachments(undoDraft.attachments ?? []);
    textareaRef.current?.focus();
  }, [undoDraft, sessionId]);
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
  // 注：本面板 busy 时**恒显中止钮**（不随草稿切换为排队），无主 Composer
  // 「有草稿就摸不到中止」的死角，故不接右键翻面彩蛋。

  // 贴底跟随下沉到共享件（桌面唯一真源，含「输入层立即打断 + 位置归属校验 +
  // 粘性打断复挂门禁」三道闸）：本面板此前那份私有实现正是「流式输出时上滑又被
  // 自动贴底」的复发点（ResizeObserver 抢在滚轮 scroll 事件之前钉底）。
  // resetKey 用分支会话 id：分支面板实例跨分支复用，切分支时复位跟随态。
  const stick = useStickToBottom(visible, sessionId);
  const { scrollRef, contentRef } = stick;

  const send = (): void => {
    const value = text.trim();
    // 启动中不拦 — 主进程 prompt 会等引擎就绪后投递（与主 Composer 一致）。
    if ((!value && attachments.length === 0) || busy) return;
    const paths = attachments.length ? attachments.map((a) => a.path) : undefined;
    setText('');
    for (const a of attachments) if (a.preview) URL.revokeObjectURL(a.preview);
    setAttachments([]);
    // kimi/opencode 无 read-only 硬隔离（plan agent 会写计划文件），
    // 用只读指令前缀软约束；codex 已由 plan 模式沙箱硬隔离。
    const guard = meta?.engine && sidechatNeedsGuard(meta.engine) ? SIDECHAT_GUARD : undefined;
    void useChatStore.getState().sendPromptTo(sessionId, value, paths, guard);
  };

  /** 粘贴图片（Ctrl+V）：剪贴板里是原始图像数据（无文件路径），写临时
   *  文件拿到路径再当附件加入；预览直接用 File 生成 object URL（同主 Composer）。 */
  const onPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>): void => {
    const imageItems = Array.from(e.clipboardData.items).filter((it) => it.type.startsWith('image/'));
    if (imageItems.length === 0) return; // 纯文本走默认粘贴
    e.preventDefault();
    for (const item of imageItems) {
      const file = item.getAsFile();
      if (!file) continue;
      const preview = URL.createObjectURL(file);
      void file.arrayBuffer().then(async (buf) => {
        const ext = (file.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
        const path = await window.cyberslots.attachmentSaveTemp(new Uint8Array(buf), ext);
        setAttachments((prev) =>
          prev.some((a) => a.path === path)
            ? prev
            : [...prev, { path, name: `${t('pastedImage')}.${ext}`, isImage: true, preview }],
        );
      });
    }
  };

  const fileInputRef = useRef<HTMLInputElement>(null);
  /** 系统文件选择器选图（仅图片）：引用原文件绝对路径，不复制。 */
  const addImageFiles = (fileList: File[]): void => {
    const imgs: DraftAttachment[] = [];
    for (const file of fileList) {
      const path = window.cyberslots.getPathForFile(file);
      if (!path || !IMAGE_RE.test(path)) continue;
      if (attachments.some((a) => a.path === path)) continue;
      imgs.push({ path, name: file.name, isImage: true, preview: URL.createObjectURL(file) });
    }
    if (imgs.length) setAttachments((prev) => [...prev, ...imgs]);
  };

  const removeAttachment = (path: string): void =>
    setAttachments((prev) => {
      const hit = prev.find((a) => a.path === path);
      if (hit?.preview) URL.revokeObjectURL(hit.preview);
      return prev.filter((a) => a.path !== path);
    });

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
        onScroll={stick.onScroll}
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
            className="no-scrollbar block max-h-32 min-h-[3.25rem] w-full resize-none overflow-y-auto bg-transparent px-4 pb-1 pt-3 text-body outline-none placeholder:text-ink-faint"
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

