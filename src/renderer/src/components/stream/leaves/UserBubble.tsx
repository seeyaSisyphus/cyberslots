/**
 * UserBubble — 用户提问气泡叶子（自 `MessageItem.tsx` 逐字搬出）。
 *
 * 气泡本体 + 回退入口（`canUndoMessage` 是「可点性 / 点击目标」单一真源）+
 * 复制提问（`buildQuestionCopyHtml` 富文本打包）+ 专用辅助簇：行内 chip 渲染、
 * 批注魔法贴卡、调试数据魔法贴卡、折叠阈值常量。附件缩略图与文档胶囊仍由
 * `./UserAttachments` / `./UserDocumentChips` 叶子渲染（本件只消费）。
 *
 * 抽出的目的：彻底破 `MessageItem ↔ SubagentTranscript` 的 ESM 环 —— 转录壳直接
 * import 本叶子，不再经 `MessageItem`（契约 202 单一实现；依赖方向由
 * `test/streamKernel.imports.test.ts` 的宿主叶子窄判据守门：叶子可依赖宿主，
 * 但禁止 import 壳模块）。
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

import { Braces, Check, ChevronDown, ChevronUp, Copy, Database, Globe, RotateCcw, TerminalSquare } from 'lucide-react';

import type { UndoPreview } from '@shared/ipc';
import { selectionChipMarker } from '@shared/selectionChips';
import type { SessionLinkDraftItem } from '@shared/sessionLink';
import { filterStandaloneSessionLinks, formatSessionLinkPlainText } from '@shared/sessionLinkChips';
import { escapeHtml } from '@shared/text';
import type { ChatSelection, UnifiedMessage, WebDebugCard } from '@shared/types';
import { resolveUserBubbleLayout } from '@shared/userBubbleLayout';
import { webDebugCardKindI18nKey } from '@shared/webDebugCard';

import { useCopyFeedback } from '../../../hooks/useCopyFeedback';
import { useT, type MsgKey } from '../../../i18n';
import { useChatStore } from '../../../store/chatStore';
import { useRaceStore } from '../../../store/raceStore';
import { ATTACHMENT_IMAGE_RE, escapeAttr, splitChipMarkers } from '../../../chipMarkers';
import { isAnnotationSelection, isCodeSelection, isTerminalSelection, selectionLineCount, serializeSelections } from '../../../selections';
import SelectionViewerModal from '../../SelectionViewerModal';
import { Tip } from '../../Tip';
import UndoConfirmDialog from '../../UndoConfirmDialog';
import { UserAttachments } from '../../UserAttachments';
import { uploadedDocumentNames, UserDocumentChips } from '../../UserDocumentChips';
import { FileChip } from './MdCode';
import { UserMessageFlagBadge } from '../../UserMessageFlagBadge';
import { SessionLinkChipPill, UserSessionLinkRow } from '../../sessionLink/UserSessionLinkRow';

// ------------------------------------------------------ user attachments
// 图片附件区（缩略图 / 灯箱 / 读盘失败退化为文件 chip）已整体外移到叶子模块
// `./UserAttachments`（契约 448/452：本文件停在祖父基线，新增与既有自包含簇不再
// 继续压在宿主里）；白名单真源仍是 chipMarkers.ATTACHMENT_IMAGE_RE。

/** 手机上传的非图片附件（PDF / Office / 文本 / 代码）由 `UserDocumentChips` 叶子模块
 *  渲染（契约 452：本文件停在祖父基线，新增 UI 一律外移）。 */

/** 把用户气泡正文里的 `name(path)` 标记解析为行内 chip（文件附件 → FileChip，
 *  选区引用 → 输入框同款 oc-sel-chip 胶囊）。标记切分逻辑在 chipMarkers.ts
 *  （splitChipMarkers），与「复制提问」打包共用一份规则，避免漂移。 */
function renderUserTextWithChips(
  text: string,
  attachments: string[] | undefined,
  selections: ChatSelection[] | undefined,
  sessionLinks: SessionLinkDraftItem[] | undefined,
  sessionId: string,
  t: (key: MsgKey, params?: Record<string, string | number>) => string,
  onOpenSelection?: (sel: ChatSelection) => void,
): ReactNode {
  const parts = splitChipMarkers(text, attachments, selections, t, sessionLinks);
  if (!parts) return text;

  return (
    <>
      {parts.map((seg, i) => {
        switch (seg.type) {
          case 'text':
            return <span key={`tx-${i}`}>{seg.text}</span>;
          case 'file':
            return <FileChip key={`fc-${seg.path}-${i}`} path={seg.path} sessionId={sessionId} />;
          case 'sel': {
            const matched = selections?.find((s) => s.id === seg.id) ??
              selections?.find((s) => {
                if (isTerminalSelection(s)) return s.fileName === seg.name && s.cwd === seg.path;
                if (isCodeSelection(s)) return s.fileName === seg.name && s.path === seg.path;
                return false;
              });
            const selObj: ChatSelection = matched ?? {
              id: seg.id,
              termId: '',
              cwd: seg.path,
              fileName: seg.name,
              text: '',
            };
            const isTerm = isTerminalSelection(selObj);
            const lineCount = selectionLineCount(selObj);
            const rangeText = isTerm ? t('selLineCount', { n: lineCount }) : seg.rangeLabel;
            const tipContent = (
              <div className="space-y-0.5">
                <div className="font-semibold text-ink">
                  {isTerm ? `${t('termSel')} · ${seg.name}` : seg.name}
                  <span className="ml-1.5 font-mono text-accent">{rangeText}</span>
                </div>
                <div className="max-w-xs truncate font-mono text-[11px] text-ink-faint">{seg.path}</div>
                <div className="pt-0.5 text-[11px] font-medium text-accent">{t('selClickToView')}</div>
              </div>
            );

            return (
              <Tip key={`sc-${seg.id}-${i}`} content={tipContent}>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenSelection?.(selObj);
                  }}
                  className="oc-file-chip oc-sel-chip cursor-pointer text-left transition hover:border-accent/40 hover:bg-bg-hover active:scale-[0.98]"
                >
                  <span>{seg.name}</span>
                  <span className="oc-sel-range">{seg.rangeLabel}</span>
                </button>
              </Tip>
            );
          }
          case 'ann': {
            // 与 sel 段同款：点击打开批注详情（指令全文 / 元素截图 / 定位信息）。
            const matched = selections?.find((s) => s.id === seg.id);
            const annObj: ChatSelection = matched ?? {
              id: seg.id,
              kind: 'annotation',
              instruction: seg.name,
              url: seg.path,
            };
            const annTip = (
              <div className="space-y-0.5">
                <div className="font-semibold text-ink">{seg.name}</div>
                <div className="max-w-xs truncate font-mono text-[11px] text-ink-faint">{seg.path}</div>
                <div className="pt-0.5 text-[11px] font-medium text-accent">{t('selClickToView')}</div>
              </div>
            );
            return (
              <Tip key={`ac-${seg.id}-${i}`} content={annTip}>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenSelection?.(annObj);
                  }}
                  className="oc-file-chip oc-ann-chip cursor-pointer text-left transition hover:border-accent/40 hover:bg-bg-hover active:scale-[0.98]"
                >
                  🔖 {seg.name}
                </button>
              </Tip>
            );
          }
          case 'sessionLink': {
            const matchedLink = sessionLinks?.find((l) => l.id === seg.id);
            const targetTitle = matchedLink?.targetTitle || seg.title;
            return (
              <SessionLinkChipPill
                key={`sl-${seg.id}-${i}`}
                targetSessionId={seg.targetSessionId}
                title={targetTitle}
                mode={seg.mode}
              />
            );
          }
        }
      })}
    </>
  );
}

/** 生成纯文本复制回落：展开行内 `⟦SL:id⟧` 为可读胶囊并补全纯元数据链接，防 `⟦SL:...⟧` 原文漏进外部剪贴板。 */
export function buildQuestionCopyPlainText(
  msg: Pick<UnifiedMessage, 'kind'> & {
    text?: string;
    selections?: ChatSelection[];
    sessionLinks?: SessionLinkDraftItem[];
  },
  lang: 'zh' | 'en',
): string {
  return (
    formatSessionLinkPlainText(msg.text, msg.sessionLinks) ||
    (msg.selections?.length ? serializeSelections(msg.selections, lang).trim() : '')
  );
}

/** 「复制提问」打包：正文 + 图片附件 + 魔法贴胶囊 → 应用内可还原的 HTML。
 *  导出供单测验证 HTML 契约（粘贴侧 ChipInput.onPaste 的对偶消费方）。
 *  结构约定：
 *  - 容器 <div data-cyberslots-copy>：图片 <img data-copy-img src=dataURL>
 *    排在文本前（与气泡「图片在上」的视觉顺序一致）；
 *  - 胶囊用与输入框复制同款 data-chip 白名单数据集（粘贴走既有还原通道）；
 *  - data-sels 携带选区快照 JSON：跨会话粘贴时回注册目标会话 store，
 *    还原出的选区胶囊可点可发送（快照本体随 HTML 走，不依赖源会话存活）。 */
export async function buildQuestionCopyHtml(
  text: string,
  attachments: string[] | undefined,
  selections: ChatSelection[] | undefined,
  t: (key: MsgKey, params?: Record<string, string | number>) => string,
  sessionLinks?: SessionLinkDraftItem[],
): Promise<string> {
  // 批注自带截图已由 data-sels 快照携带并在重发时经 annotationAttachmentPaths 自动带出，
  // 排除出 data-copy-img 避免粘回输入框重发时另存为新临时路径导致重复上送两份图。
  const annImgPaths = new Set(
    (selections ?? []).flatMap((s) =>
      isAnnotationSelection(s)
        ? (s.attachmentPaths?.length ? s.attachmentPaths : s.attachmentPath ? [s.attachmentPath] : [])
        : [],
    ),
  );
  const images = (attachments ?? []).filter((p) => ATTACHMENT_IMAGE_RE.test(p) && !annImgPaths.has(p));
  const imgTags: string[] = [];
  for (const p of images) {
    // 取位图失败（附件在 attach 后被删、IPC 抖动）不该让整条复制流产：
    // 丢这一张内嵌图即可，胶囊 / 选区快照 / 正文的 HTML 表示照常产出。
    const dataUrl = await window.cyberslots.attachmentDataUrl(p).catch(() => null);
    if (dataUrl) imgTags.push(`<img data-copy-img="1" src="${dataUrl}" alt="">`);
  }
  const sessionLinkChipHtml = (link: {
    id: string;
    targetSessionId: string;
    mode: 'read' | 'dispatch';
    title: string;
  }): string =>
    `<span data-chip="1" data-slid="${escapeAttr(link.id)}" data-sltarget="${escapeAttr(link.targetSessionId)}" data-slmode="${escapeAttr(link.mode)}" data-name="${escapeAttr(link.title)}" data-path="${escapeAttr(link.targetSessionId)}">${link.mode === 'dispatch' ? '⚡' : '📖'} ${escapeHtml(link.title)}</span>`;
  const parts = splitChipMarkers(text, attachments, selections, t, sessionLinks);
  const presentSelIds = new Set(
    (parts ?? []).flatMap((seg) => (seg.type === 'sel' || seg.type === 'ann' ? [seg.id] : [])),
  );
  const presentSlIds = new Set(
    (parts ?? []).flatMap((seg) => (seg.type === 'sessionLink' ? [seg.id] : [])),
  );
  const standaloneSlChips = (sessionLinks ?? [])
    .filter((l) => !presentSlIds.has(l.id))
    .map((l) =>
      sessionLinkChipHtml({
        id: l.id,
        targetSessionId: l.targetSessionId,
        mode: l.mode,
        title: l.targetTitle || l.targetSessionId,
      }),
    )
    .join(' ');
  const standaloneSelChips = (selections ?? [])
    .filter((s) => !presentSelIds.has(s.id))
    .map((s) => {
      const ref = selectionChipMarker(s, t);
      return ref.kind === 'annotation'
        ? `<span data-chip="1" data-name="${escapeAttr(ref.name)}" data-path="${escapeAttr(ref.path)}" data-annid="${escapeAttr(ref.id)}">🔖 ${escapeHtml(ref.name)}</span>`
        : `<span data-chip="1" data-name="${escapeAttr(ref.name + (ref.rangeLabel ?? ''))}" data-path="${escapeAttr(ref.path)}" data-selid="${escapeAttr(ref.id)}"><span>${escapeHtml(ref.name)}</span><span class="oc-sel-range">${escapeHtml(ref.rangeLabel ?? '')}</span></span>`;
    })
    .join(' ');
  const standaloneChips = [standaloneSlChips, standaloneSelChips].filter(Boolean).join(' ');
  let body = '';
  if (parts) {
    for (const seg of parts) {
      if (seg.type === 'text') body += escapeHtml(seg.text);
      else if (seg.type === 'file') body += `<span data-chip="1" data-name="${escapeAttr(seg.name)}" data-path="${escapeAttr(seg.path)}">${escapeHtml(seg.name)}</span>`;
      else if (seg.type === 'sel') body += `<span data-chip="1" data-name="${escapeAttr(seg.name + seg.rangeLabel)}" data-path="${escapeAttr(seg.path)}" data-selid="${escapeAttr(seg.id)}"><span>${escapeHtml(seg.name)}</span><span class="oc-sel-range">${escapeHtml(seg.rangeLabel)}</span></span>`;
      else if (seg.type === 'sessionLink') body += sessionLinkChipHtml(seg);
      else body += `<span data-chip="1" data-name="${escapeAttr(seg.name)}" data-path="${escapeAttr(seg.path)}" data-annid="${escapeAttr(seg.id)}">🔖 ${escapeHtml(seg.name)}</span>`;
    }
  } else {
    body = escapeHtml(text);
  }
  if (standaloneChips) body = body ? `${standaloneChips} ${body}` : standaloneChips;
  const selsAttr = selections?.length ? ` data-sels="${escapeAttr(JSON.stringify(selections))}"` : '';
  return `<div data-cyberslots-copy="1"${selsAttr}>${imgTags.join('')}${body}</div>`;
}

/** 内置浏览器调试数据「魔法贴」：对话区只展示摘要卡，完整 raw 报告折叠在卡内。
 *  发给 agent 的上下文仍是 msg.text 全文，这里不影响引擎语义。 */
function WebDebugMagicCard({ msg }: { msg: Extract<UnifiedMessage, { kind: 'user' }> }): JSX.Element {
  const t = useT();
  const card: WebDebugCard = msg.webDebugCard!;
  const icon = card.kind === 'console'
    ? <TerminalSquare size={14} />
    : card.kind === 'network'
      ? <Globe size={14} />
      : card.kind === 'mixed'
        ? <Braces size={14} />
        : <Database size={14} />;
  const kindLabel = t(webDebugCardKindI18nKey(card.kind));
  return (
    <div className="rounded-2xl border border-line bg-bg-panel px-3 py-2.5 text-left shadow-sm">
      <div className="flex items-center gap-2 text-[12.5px] font-semibold text-ink">
        <span className="flex h-6 w-6 items-center justify-center rounded-lg border border-line bg-bg-input text-ink-soft">{icon}</span>
        <span>{t('dbgMagicTitle', { kind: kindLabel, n: card.n })}</span>
      </div>
      <Tip content={card.url} side="bottom"><div className="mt-1.5 truncate font-mono text-[11px] text-ink-faint">{card.url}</div></Tip>
      {card.prompt && <div className="mt-1.5 text-[12px] leading-5 text-ink-soft">{card.prompt}</div>}
      {card.summary && card.summary.length > 0 && (
        <div className="mt-1.5 space-y-0.5 border-t border-line pt-1.5">
          {card.summary.map((line, i) => (
            <Tip key={i} content={line} side="bottom"><div className="truncate font-mono text-[11px] text-ink-soft">{line}</div></Tip>
          ))}
        </div>
      )}
      <details className="mt-1.5">
        <summary className="cursor-pointer select-none text-[11px] text-ink-faint transition hover:text-ink">
          {t('dbgRaw')}
        </summary>
        <pre className="mt-1.5 max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-line bg-bg p-2 font-mono text-[10.5px] leading-4 text-ink-soft">
          {msg.text}
        </pre>
      </details>
    </div>
  );
}

/** 浏览器批注魔法贴：从「发送到对话」进入输入框的批注引用，在对话区显示为摘要卡。
 *  整卡可点 → 打开 SelectionViewerModal 查看指令全文、元素截图与定位信息。 */
function AnnotationSelectionCard({
  sel,
  index,
  hasBottomMargin = false,
  onOpen,
}: {
  sel: Extract<ChatSelection, { kind: 'annotation' }>;
  index?: number;
  hasBottomMargin?: boolean;
  onOpen?: (sel: ChatSelection) => void;
}): JSX.Element {
  const t = useT();
  return (
    <div
      role={onOpen ? 'button' : undefined}
      tabIndex={onOpen ? 0 : undefined}
      onClick={onOpen ? () => onOpen(sel) : undefined}
      onKeyDown={onOpen ? (e) => { if (e.key === 'Enter') onOpen(sel); } : undefined}
      className={`${hasBottomMargin ? 'mb-2 ' : ''}flex items-start gap-2 rounded-2xl border border-line bg-bg-panel px-3 py-2.5 text-left shadow-sm${onOpen ? ' cursor-pointer transition hover:border-accent/40 hover:bg-bg-hover active:scale-[0.99]' : ''}`}
    >
      <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg border border-line bg-bg-input text-[13px] leading-none">🔖</span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5 text-[12.5px] font-semibold leading-5 text-ink">
          <span className="shrink-0">{t('dbgAnnotation')}</span>
          {index !== undefined && (
            <span className="rounded bg-accent/15 px-1 font-mono text-[10.5px] font-semibold text-accent">#{index}</span>
          )}
          {sel.ownership === 'external' && !sel.windowTitle && (
            <span className="rounded bg-bg-hover px-1.5 py-0.5 text-[10px] font-medium text-ink-soft">{t('webAnnExternal')}</span>
          )}
          {sel.ownership === 'env' && (
            <span className="rounded bg-warn/15 px-1.5 py-0.5 text-[10px] font-medium text-warn">{t('webKindEnv')}</span>
          )}
          {sel.stale && (
            <span className="rounded bg-warn/15 px-1.5 py-0.5 text-[10px] font-medium text-warn">{t('webAnnStaleDom')}</span>
          )}
          {sel.frameStale && (
            <span className="rounded bg-warn/15 px-1.5 py-0.5 text-[10px] font-medium text-warn">{t('webAnnStale')}</span>
          )}
        </div>
        <div className="mt-0.5 text-[12px] leading-5 text-ink-soft">{sel.instruction}</div>
        {(sel.selector || sel.componentPath) && (
          <Tip content={sel.selector || sel.componentPath!} side="bottom">
            <div className="mt-0.5 truncate font-mono text-[11px] leading-4 text-ink-faint">
              {sel.selector || sel.componentPath}
            </div>
          </Tip>
        )}
        <Tip content={sel.url} side="bottom"><div className="mt-0.5 truncate font-mono text-[11px] leading-4 text-ink-faint">{sel.url}</div></Tip>
      </div>
    </div>
  );
}

/** 「回退到此处」入口的可点性判据 —— **单一真源**（AGENTS.md「可点元素的
 *  可点性与点击目标同源」）：判定与 `openUndo` 的守卫必须消费同一次求值结果，
 *  严禁在两处各写一遍（分叉会产生「看着能点却点不动 / 点了必然失败」）。
 *
 *  `turnId < 0` 是**回合号哨兵**，不是落库判据：主进程落库时先写 -1，由
 *  `turn.started` 回填真实回合号（`@shared/messageFold` 的 turn.started 分支）。
 *  渲染层本地乐观气泡（`chatStore.sendPromptTo` / `setGoalTo` / `sendRaceResult`）
 *  同样恒为 -1。故 -1 同时覆盖两种状态：**从未落库**（回退必报「未找到该提问」）
 *  与**已落库但没拿到回合号**（回合从未开始/投递中止，回退其实可以成功）。
 *  本函数无法区分两者，统一回报 `reason: 'notPersisted'` 作为**待裁决项**；
 *  由 `UserBubble` 用主进程权威库存在性查询（`sessionMessageExists`）裁决，
 *  且**只允许裁决这一项** —— readOnly / archived / busy / undoing / goal /
 *  raceRole 各门禁永不被存在性结果推翻（否则会出现「看着能点却点了必抛错」）。
 *
 *  `dispatching` 必须计入 busy：主进程来源的投递在途（cron/赛马/远程/回退重放）
 *  期间视图同样可能持有尚未落库的气泡（`chatStore` 的 busy 判据在 PlanCard 等
 *  处已含它，此处补齐，消除仓内判据分叉）。 */
export function canUndoMessage(opts: {  readOnly?: boolean;
  archived: boolean;
  busy: boolean;
  undoing: boolean;
  sentAsGoal?: boolean;
  isRaceRole: boolean;
  turnId: number;
}): { enabled: boolean; reason?: 'readOnly' | 'archived' | 'busy' | 'undoing' | 'goal' | 'raceRole' | 'notPersisted' } {
  if (opts.readOnly) return { enabled: false, reason: 'readOnly' };
  if (opts.archived) return { enabled: false, reason: 'archived' };
  if (opts.undoing) return { enabled: false, reason: 'undoing' };
  if (opts.busy) return { enabled: false, reason: 'busy' };
  if (opts.sentAsGoal) return { enabled: false, reason: 'goal' };
  if (opts.isRaceRole) return { enabled: false, reason: 'raceRole' };
  // turnId < 0 = 回合号哨兵（非落库判据），notPersisted 是待裁决项：
  // 由组件用主进程权威库存在性查询裁决（见函数注释），其余门禁不参与裁决。
  if (opts.turnId < 0) return { enabled: false, reason: 'notPersisted' };
  return { enabled: true };
}

export type UndoGate = ReturnType<typeof canUndoMessage>;

/** 「回退到此处」最终可点性 —— 渲染与 openUndo 的唯一出口（判据不分叉）。
 *
 *  只有 `notPersisted` 允许被主进程权威库存在性裁决推翻：turnId=-1 既可能是
 *  未落库的乐观气泡（库中无 id，回退必失败），也可能是已落库但没拿到回合号的
 *  提问（回退可以成功），必须靠存在性区分。
 *  其余拒因（archived / busy / readOnly / undoing / goal / raceRole）**永不被
 *  存在性推翻** —— 它们对应主进程会硬拒的场景（已归档 / 会话进行中 / 正在回退），
 *  放行只会造出「看着能点、点了必抛错」的假入口。
 *  `persistedInStore === undefined`（查询未回/失败）按不可点处理。 */
export function resolveUndoEnabled(gate: UndoGate, persistedInStore: boolean | undefined): boolean {
  if (gate.enabled) return true;
  return gate.reason === 'notPersisted' && persistedInStore === true;
}

/** 用户提问气泡 + hover 回退入口（Claude Code 的 Undo changes up to
 *  this point 同款）：确认弹窗列出将被一并撤销的文件变更；确认后
 *  还原文件、截断消息，并把提问回填输入框。另附 hover 复制提问按钮。 */
export function UserBubble({ msg, sessionId, readOnly }: { msg: Extract<UnifiedMessage, { kind: 'user' }>; sessionId: string; readOnly?: boolean }): JSX.Element {
  const t = useT();
  const status = useChatStore((s) => s.sessions.find((m) => m.id === sessionId)?.status);
  const archived = useChatStore((s) => !!s.sessions.find((m) => m.id === sessionId)?.archived);
  const sending = useChatStore((s) => !!s.sending[sessionId]);
  const dispatching = useChatStore((s) => !!s.dispatching[sessionId]);
  const undoing = useChatStore((s) => !!s.undoing[sessionId]);
  const [undoOpen, setUndoOpen] = useState(false);
  useEffect(() => {
    // 归档后立即收起已打开的回退确认框（双保险；入口本身已隐藏）。
    if (archived) setUndoOpen(false);
  }, [archived]);
  // 复制反馈统一走 useCopyFeedback（成功才变对勾、定时器随卸载清理）。
  const { isCopied, copyRich } = useCopyFeedback();
  // 超长提问折叠（codex 同款）：默认限高约 10 行，确实溢出才显展开/收起。
  // 三态：unknown = 尚未实测（按「会溢出」限高渲染，且不显展开钮）。初值必须就是
  // 限高态：若先按全文撑开、等 effect 再收口，这条长提问被前插进 DOM 的那一帧会先
  // 排成全文高度（动辄上千 px），下一帧才回缩 —— 离底时这一缩会把 scrollTop 顶过
  // 新的 maxScroll，被钳到会话末尾（手机端实拍复现，见探针 probes/_mobile-scroll）。
  const [viewing, setViewing] = useState<{ list: ChatSelection[]; index: number } | null>(null);
  const [textExpanded, setTextExpanded] = useState(false);
  const [textFit, setTextFit] = useState<'unknown' | 'overflow' | 'fit'>('unknown');
  const textRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = textRef.current;
    // 实测仍在 layout 期完成（paint 前）：长文首帧即终态；短文切到 fit 只是解除一个
    // 本来就未生效的 maxHeight，零高度变化。
    if (el) setTextFit(el.scrollHeight > USER_TEXT_CLAMP_PX + 2 ? 'overflow' : 'fit');
  }, [msg.text]);
  const overflowing = textFit === 'overflow';
  const clamped = textFit !== 'fit';
  // 限高总高恒定：已实测溢出时正文让出按钮那一行（正文 229 + 按钮 26 = 未实测时的 255），
  // 状态切换只改气泡内部排版、不改列表高度 —— 提交之后不产生高度变化（前插整段历史时
  // 逐条累积会成为可见位移，手机端探针复现过同一现场）。
  const clampPx = overflowing ? USER_TEXT_CLAMP_PX - USER_TEXT_CLAMP_BTN_PX : USER_TEXT_CLAMP_PX;
  // undefined = 预览加载中；null = 无快照；{files: []} = 无文件变更。
  const [preview, setPreview] = useState<UndoPreview | null | undefined>(undefined);
  // 赛马角色会话：提问由编排器发出，回退会截断角色历史/还原文件，
  // 直接打断赛马状态机 —— 不提供「回退到此处」（泳道与主视图打开都隐藏）。
  const isRaceRole = useRaceStore((s) =>
    Object.values(s.races).some((g) => Object.values(g.sessions).includes(sessionId)),
  );
  // 忙碌判据含主进程来源的投递在途（dispatching）：见 canUndoMessage 注释。
  const busy = status === 'running' || status === 'awaiting' || sending || dispatching;
  // steer 注入前主进程已拍快照（changeTracker markPrompt），可完整回退；
  // Goal 提交没有快照与回合边界，仍不提供回退。已归档会话为只读，不提供回退。
  // 判据单一真源 = canUndoMessage（可点性与点击目标同源，见其注释）。
  const undoGate = canUndoMessage({
    readOnly,
    archived,
    busy,
    undoing,
    sentAsGoal: msg.sentAsGoal,
    isRaceRole,
    turnId: msg.turnId,
  });
  // `notPersisted` 待裁决项：turnId=-1 只说明「没拿到回合号」，不代表未落库。
  // 仅在这一种拒因下向主进程权威库求证存在性；其余拒因（archived/busy/readOnly/
  // undoing/goal/raceRole）一律不查询、不可被推翻。
  const needPersistedProbe = undoGate.reason === 'notPersisted';
  const [persistedInStore, setPersistedInStore] = useState<boolean | undefined>(undefined);
  useEffect(() => {
    if (!needPersistedProbe) {
      setPersistedInStore(undefined);
      return;
    }
    let alive = true;
    // 查询失败按「不可裁决」处理 = 维持不可点，绝不因 IPC 抖动放出必失败的入口。
    void window.cyberslots.sessionMessageExists(sessionId, msg.id)
      .then((exists) => { if (alive) setPersistedInStore(exists); })
      .catch(() => { if (alive) setPersistedInStore(false); });
    return () => { alive = false; };
  }, [sessionId, msg.id, needPersistedProbe]);
  // 可点性单一出口：渲染与 openUndo 共用，判据不分叉（契约「可点性与点击目标同源」）。
  const canUndo = resolveUndoEnabled(undoGate, persistedInStore);

  const openUndo = (): void => {
    // 与渲染同源：直接消费同一次求值结果，绝不重写判据（防分叉）。
    if (!canUndo) return;
    setPreview(undefined);
    setUndoOpen(true);
    void window.cyberslots.sessionUndoPreview(sessionId, msg.id).then(setPreview).catch(() => setPreview(null));
  };

  const copyQuestion = (): void => {
    const images = (msg.attachments ?? []).filter((p) => ATTACHMENT_IMAGE_RE.test(p));
    const lang = useChatStore.getState().settings?.language === 'en' ? 'en' : 'zh';
    const plainFallback = buildQuestionCopyPlainText(msg, lang);
    if (!plainFallback && !images.length) return;
    void (async () => {
      // 剪贴板一次写入多表示：text/plain = 序列化正文（外部应用兼容）；
      // text/html = 应用内可还原容器（图片内嵌 + 胶囊 + 选区快照）；
      // 单图时再附原生位图表示，外部应用（微信/Word 等）可直接粘出图片。
      // 富路径失败由 copyRich 内部退回纯文本。
      const html = await buildQuestionCopyHtml(msg.text, msg.attachments, msg.selections, t, msg.sessionLinks);
      // 取位图失败（附件在 attach 后被删、IPC 抖动）不该拖垮整条复制：
      // 兜住它，让 text/plain + text/html 照常写进去。
      const imageDataUrl =
        images.length === 1
          ? ((await window.cyberslots.attachmentDataUrl(images[0]!).catch(() => null)) ?? undefined)
          : undefined;
      await copyRich({ text: plainFallback, html, imageDataUrl: imageDataUrl || undefined });
    })().catch(() => {
      // 最后一道网：前置步骤（如上一步的 buildQuestionCopyHtml）抛了也不能静默 ——
      // 退回纯文本复制并照常给反馈（旧实现的 .catch 覆盖到这里）。
      void copyRich({ text: plainFallback });
    });
  };
  // readOnly（子代理任务书合成气泡 `st-prompt`）：不走 copyQuestion —— 合成消息无附件，
  // 也不必构建富文本 / 选区 HTML，纯文本写入即可（仍共用同一个 useCopyFeedback 反馈）。
  const onCopyClick = readOnly ? (): void => void copyRich({ text: msg.text }) : copyQuestion;
  // 提问气泡排版与边距策略：走 @shared/userBubbleLayout 单一真源纯函数，
  // 包含实体块统一采用 p-2.5 四向等宽环带，纯文本采用 px-3 py-2.5，彻底消除原 px-4 导致的 16px 偏心失衡。
  const annSelections = (msg.selections ?? []).filter(isAnnotationSelection);
  const standaloneLinks = filterStandaloneSessionLinks(msg.sessionLinks, msg.text);
  const hasStandaloneLinks = standaloneLinks.length > 0;
  // 手机上传的非图片附件：判定与胶囊行都在 `./UserDocumentChips`（契约 452）。
  // 工作区文件引用（fileAttachments 魔法贴）仍由正文标记切分，绝不在这里重复展示。
  const layout = resolveUserBubbleLayout({
    text: msg.text,
    attachments: msg.attachments,
    documentNames: uploadedDocumentNames(msg.attachments),
    webDebugCard: msg.webDebugCard,
    hasAnnotationCards: annSelections.length > 0,
    hasSessionLinks: hasStandaloneLinks,
  });
  const hasFollowingAfterAnn = hasStandaloneLinks || !!msg.webDebugCard || (!msg.webDebugCard && !!msg.text.trim());
  const bubblePaddingClass = layout.bubblePaddingClass;

  return (
    <div className="group/user flex flex-col items-end">
      <div className="flex w-full min-w-0 flex-col items-end">
        <div className="min-w-0 max-w-[80%]">
        {/* bg-hover 而非 bg-active：气泡文字与底色对比高一档；探针证实二者同为
            LCD 渲染路径，用户实拍「气泡提问不清晰」是对比度问题而非文字栅格化模糊。 */}
        <div className={`whitespace-pre-wrap rounded-sheet bg-bg-hover ${bubblePaddingClass} text-body [overflow-wrap:anywhere]`}>
          {/* 图片附件 — 与输入框保持一致：图片在文本上方 */}
          {msg.attachments && msg.attachments.length > 0 && (
            <UserAttachments attachments={msg.attachments} bottomMarginClass={layout.imageMarginBottomClass} />
          )}
          {/* 手机上传文档 — 只读胶囊行；与移动端气泡同构，文档名不再缺席 */}
          <UserDocumentChips attachments={msg.attachments} bottomMarginClass={layout.documentMarginBottomClass} />
          {/* 浏览器批注魔法贴：直接发送或多条批注汇总同样以魔法贴卡展示，点击看全文+截图+定位 */}
          {annSelections.map((sel, idx) => (
            <AnnotationSelectionCard
              key={sel.id}
              sel={sel as Extract<ChatSelection, { kind: 'annotation' }>}
              index={annSelections.length > 1 ? idx + 1 : undefined}
              hasBottomMargin={idx < annSelections.length - 1 || hasFollowingAfterAnn}
              onOpen={() => setViewing({ list: annSelections, index: idx })}
            />
          ))}
          {/* 调试数据魔法贴：摘要卡 + 折叠原文；普通提问仍走原正文渲染 */}
          {msg.webDebugCard && <WebDebugMagicCard msg={msg} />}
          {/* 未含行内 `⟦SL:id⟧` 标记的关联会话胶囊（如移动端发起或纯附加元数据） */}
          <UserSessionLinkRow
            sessionLinks={msg.sessionLinks}
            text={msg.text}
            bottomMarginClass={!msg.webDebugCard && !!msg.text.trim() ? 'mb-1.5' : ''}
          />
          {/* 正文：未展开时限高 + 底部渐隐遮罩（风格对齐 PlanDocCard 预览）；纯卡片提问不占空行 */}
          {!msg.webDebugCard && !!msg.text && (
            <>
          <div className="relative">
            <div
              ref={textRef}
              className="overflow-hidden"
              style={textExpanded || !clamped ? undefined : { maxHeight: clampPx }}
            >
              {renderUserTextWithChips(msg.text, msg.attachments, msg.selections, msg.sessionLinks, sessionId, t, (sel) => setViewing({ list: [sel], index: 0 }))}
            </div>
            {overflowing && !textExpanded && (
              <div className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-bg-hover to-transparent" />
            )}
          </div>
          {overflowing && (
            <button
              onClick={() => setTextExpanded((v) => !v)}
              className="mt-1 flex h-[22px] items-center gap-1 rounded-md text-[11.5px] text-ink-faint transition hover:text-ink"
            >
              {textExpanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
              {textExpanded ? t('collapse') : t('expand')}
            </button>
          )}
            </>
          )}
        </div>
        </div>
        <UserMessageFlagBadge sentAsGoal={msg.sentAsGoal} xagentDispatch={msg.xagentDispatch} sessionLink={msg.sessionLink} />
      </div>
      {/* 操作行常驻占位在气泡下方（hover 才显现，避免悬浮时布局跳动）：
          纯图标 + title 悬浮提示 — 复制提问 / 回退到此处。 */}
      <div className="mt-0.5 flex items-center gap-1 opacity-0 transition group-hover/user:opacity-100">
        <Tip content={isCopied() ? t('copied') : t('copyQuestion')}>
        <button
          onClick={onCopyClick}
          className="rounded-full p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
        >
          {isCopied() ? <Check size={12} className="text-ok" /> : <Copy size={12} />}
        </button>
        </Tip>
        {canUndo && (
          <Tip content={t('undoToHere')}>
          <button
            onClick={openUndo}
            className="rounded-full p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
          >
            <RotateCcw size={12} />
          </button>
          </Tip>
        )}
      </div>
      {undoOpen && !readOnly && (
        <UndoConfirmDialog
          preview={preview}
          onConfirm={() => useChatStore.getState().undoToMessage(sessionId, msg.id)}
          onClose={() => setUndoOpen(false)}
        />
      )}
      <SelectionViewerModal
        open={!!viewing}
        onClose={() => setViewing(null)}
        selections={viewing?.list ?? null}
        initialIndex={viewing?.index}
      />
    </div>
  );
}

/** 用户气泡折叠阈值：text-body 15px × 1.7 行高 × 约 10 行。 */
const USER_TEXT_CLAMP_PX = 255;
/** 展开/收起钮行占位（mt-1 4px + 按钮 h-[22px]）：限高态把它算进总高，
 *  使「未实测 → 实测溢出」的状态切换对消息列表高度零影响。
 *  前提：root 字号 16px（Tailwind 默认，本仓库未覆写）→ `mt-1` = 4px。 */
const USER_TEXT_CLAMP_BTN_PX = 26;
