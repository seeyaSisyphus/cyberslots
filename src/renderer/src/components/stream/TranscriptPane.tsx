/**
 * TranscriptPane — 桌面子代理转录「本体」（从 `SubagentTranscript.tsx` 逐字搬出）。
 *
 * 数据链路不变：`buildTranscriptItems`（prompt 注入 + `turn_end` 过滤）→ 尾部窗口
 * （`./TailWindowed`）→ `./TranscriptItem` 分派；终态整段折成 `Worked for`。
 *
 * 三个契约锚点必须原样保留：
 * - **契约 189**：任务书作为流首 user 气泡（`data-msg-id={SUBAGENT_PROMPT_ID}`）**摘出
 *   尾部窗口**恒定置顶；有任务书时 `initialPosition='top'`（首屏先读派发内容）。
 * - **契约 221**：贴底唯一入口是 `../../hooks/useStickToBottom`（三道闸）；
 *   `resetKey` 取**原始条目的 seq**（`entries[0].seq`），不取渲染项 key —— 终态折叠会
 *   把首项换成 `w-<turnId>#<gen>`，用渲染 key 会在多回合子代理跑起来后突变复位。
 * - **契约 343**：内核不得 import `ExecTranscriptModalHost` / `execTranscriptStore`；
 *   大窗宿主位置不动，本件只做内容渲染。
 *
 * 宿主叶子经 `leaves` 插槽注入（内核不 import `MessageItem`，设计 §3.5）——
 * 宿主 `SubagentTranscript.SubagentTranscriptBody` 在调用点绑定。
 */
import { useMemo, useState, type CSSProperties, type ReactNode } from 'react';

import { buildTranscriptMessages, SUBAGENT_PROMPT_ID } from '@shared/subagentTranscript';
import { buildStream, foldFinishedTurns } from '@shared/turnFold';
import type { SubagentTranscriptEntry } from '@shared/types';

import { useStickToBottom } from '../../hooks/useStickToBottom';
import { useT } from '../../i18n';
import { UserBubbleStatusContext } from './MessageContexts';
import { useFoldDefaults } from './StreamFoldContext';
import { TailWindowed } from './TailWindowed';
import {
  TranscriptItem,
  type TranscriptLeaves,
  type TxMessage,
  type TxRenderItem,
  type TxStreamItem,
} from './TranscriptItem';
import { WorkedRow as StreamWorkedRow } from './WorkedRow';

/** 流项稳定 key（tools 组用组 id，消息用消息 id）——与主对话 streamItemKey 同口径。 */
function entryKey(it: TxStreamItem): string {
  return it.type === 'tools' ? it.id : it.msg.id;
}

/** 渲染项稳定 key（worked 段用段 key，其余同流项口径）——与 TailWindowed 的 keyOf 同规。 */
function renderItemKey(it: TxRenderItem): string {
  return it.type === 'worked' ? `w-${it.key}` : entryKey(it);
}

/** 转录 → 渲染项（分组 + 已结束段折叠）。导出供单测直接断言（公开 API 经
 *  `SubagentTranscript.tsx` re-export，见设计 §4.5）。 */
export function buildTranscriptItems(
  entries: readonly SubagentTranscriptEntry[],
  closed: boolean,
  taskPrompt?: string,
): TxRenderItem[] {
  const messages: TxMessage[] = buildTranscriptMessages(entries, { closed });
  // 任务书作为流首 user 气泡注入（先注入再判空：entries 为空但有任务书时也要出气泡）。
  // createdAt 取首条条目的时间（无条目则 0）——它只影响排序/展示锚点，不参与折叠。
  if (taskPrompt?.trim()) {
    messages.unshift({ id: SUBAGENT_PROMPT_ID, turnId: 0, kind: 'user', text: taskPrompt, createdAt: entries[0]?.ts ?? 0 });
  }
  if (!messages.length) return [];
  return foldFinishedTurns(buildStream(messages), messages, { allowTaskRunFold: false });
}

/** 折叠行 `Worked for`：与主对话工作折叠同款，点开还原明细。
 *
 *  折叠行 chrome 已收口到桌面流内核 `./WorkedRow`（唯一实现）；本件只保留
 *  本地 `open` 状态与内层 `TailWindowed` 窗口化 ——
 *  契约 305（2026-10-07 用户截图裁决）要求正文、`Worked for` 折叠行、通宽分隔线
 *  三者左缘同轴 0 起排。
 *
 *  与主对话 `WorkedFor`（MessageList.tsx）逐项同口径：①折叠行下方的通宽分隔线
 *  （`mt-2 border-t border-line`，把「过程折叠区」与回合结论正文分开）；②折叠行
 *  与正文均从 0 起排，缩进由各自内部图标槽承担（工具行 `RowIconSlot` 14px + gap-2
 *  8px = 22px、思考行、分段块 `ml-[6px] border-l-2 pl-3.5`）。
 *
 *  缩进只挂**内部图标槽**、不挂外层容器：展开区里是折叠下来的过程块（工具行/思考行，
 *  各自带 0 起的 `RowIconSlot`），跟着缩进就会与顶层过程行错开一整格。分隔线同理
 *  取通宽 —— 它的语义是「过程区到此为止」，跟着缩进会读成局部装饰而非分区边界。 */
function WorkedRow({
  item,
  render,
  leaves,
}: {
  item: Extract<TxRenderItem, { type: 'worked' }>;
  render: (it: TxStreamItem) => JSX.Element;
  leaves: TranscriptLeaves;
}): JSX.Element {
  const { Collapsible } = leaves;
  const { workedOpen } = useFoldDefaults();
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const open = userOpen ?? workedOpen;
  return (
    <StreamWorkedRow
      durationMs={item.durationMs}
      stageCount={item.stageCount}
      open={open}
      onOpenChange={setUserOpen}
      contentClassName="mt-2 flex flex-col gap-1.5"
      collapsible={(o, body) => <Collapsible open={o}>{body}</Collapsible>}
    >
      {/* 一段跑了几百上千个过程块的子代理，展开这一行同样是「一次性全挂」——
          内层与顶层同粒度窗口化（语义不变：仍是一条可展开的 Worked for）。 */}
      <TailWindowed
        items={item.items}
        keyOf={renderItemKey}
        render={(c) => (c.type === 'worked' ? <WorkedRow item={c} render={render} leaves={leaves} /> : render(c))}
      />
    </StreamWorkedRow>
  );
}

/** 过程流本体的公开 props（`SubagentTranscriptBody` 原签名，逐字保留）。 */
export interface TranscriptPaneProps {
  entries: readonly SubagentTranscriptEntry[];
  /** 子代理已终态：整段折成 `Worked for` 一行；进行中保持全程展开。 */
  closed: boolean;
  className?: string;
  /** 卡内承载时限高（模态传 flex-1 不限高）。 */
  style?: CSSProperties;
  /** 流首/流末附加段（结果摘要等）：随内容滚动，不占常驻空间。任务书不再走这里，
   *  由 taskPrompt 以流首 user 气泡注入并恒定置顶（对齐移动端口径）。 */
  before?: ReactNode;
  after?: ReactNode;
  /** 派发任务书：作为流首 user 气泡注入，摘出尾部窗口恒定渲染。
   *  超长任务书与移动端同口径：气泡 CSS 限高（正文全量在 DOM、展开逐字可见），
   *  不再走 SubagentSection 的「>4000 字默认不挂 DOM」收起 —— 2026-09-28 双端
   *  统一裁决（数据层本就不截断，收缩只落在看得见的地方），不是遗漏。 */
  taskPrompt?: string;
  /** 任务书被截断（数据层标记）：气泡上方小字如实提示。 */
  taskPromptTruncated?: boolean;
  /** 用户气泡内行内文件 chip / 复制的会话通道。 */
  sessionId?: string;
  /** 降级/不可得说明（如 workflow 转录缺失/被清理/超限只给尾部）：流首如实告知，
   *  绝不静默空白（契约 225）。由调用方按数据源标记传入，本件只负责呈现。 */
  notice?: string;
}

/** 过程流本体（供卡内与模态共用的内层，自身不设外框）。
 *  `leaves` 是宿主叶子插槽（内核不 import MessageItem，见文件头）。 */
export function TranscriptPane({
  entries,
  closed,
  className = '',
  style,
  before,
  after,
  taskPrompt,
  taskPromptTruncated,
  sessionId,
  notice,
  leaves,
}: TranscriptPaneProps & { leaves: TranscriptLeaves }): JSX.Element | null {
  const t = useT();
  // turn_end 已在 foldFinishedTurns 里当过折叠边界，落到渲染项就是一条**渲染为空**的
  // 占位（见 TranscriptItem）—— 在窗口化之前剔除，别让它白占一个窗口名额与一个 DOM 节点。
  const items = useMemo(
    () => buildTranscriptItems(entries, closed, taskPrompt).filter((it) => !(it.type === 'msg' && it.msg.kind === 'turn_end')),
    [entries, closed, taskPrompt],
  );
  // 任务书气泡**恒定置顶**：从渲染项里摘出，尾部窗口只作用于其余条目（否则流式
  // 追加会把窗口起点右移，任务书随「显示更早的 N 条」一起被推走）。仅当它确实是
  // 首项时摘出；否则（理论上不会发生）留在窗口内按普通 user 气泡渲染。
  const headItem = items[0];
  const promptHead = headItem?.type === 'msg' && headItem.msg.id === SUBAGENT_PROMPT_ID ? headItem : null;
  const rest = promptHead ? items.slice(1) : items;
  // 运行中的尾组 = 活动窗（与主对话/移动端同构）；一旦出现正文或转录关闭，
  // 该组退回摘要行。只有最后一项是 tools 时才算「尾组」。
  const tail = rest[rest.length - 1];
  const liveToolsKey = !closed && tail?.type === 'tools' ? entryKey(tail) : null;
  // 贴底跟随下沉到共享件（桌面唯一真源，含「输入层立即打断 + 位置归属校验 +
  // 粘性打断复挂门禁」三道闸）：过程流是流式最密的区域（思考/工具行逐条推入），
  // 此前那份私有实现只按 `items` 变化无条件钉底、且跟随态只由 scroll 读数维护 ——
  // 用户上翻后推流一到就被拽回底部（与 ChatView 同类竞争，只是触发源是 React
  // 重渲染而非 ResizeObserver）。
  //
  // resetKey 取**原始条目的 seq**（数据层稳定 id），不取渲染项的 key：
  // `foldFinishedTurns` 会在回合封闭时把首项换成 `w-<turnId>#<gen>`，多回合子代理
  // 跑起来后这个 key 会突变 → 复位 effect 无 restoreRatio → 强制钉底，把正在上翻
  // 阅读的用户拽回底部。seq 只在「换子代理任务」时才换，正是我们要的复位时机。
  const stick = useStickToBottom(items, entries.length ? String(entries[0]!.seq) : '', {
    // 有任务书：复位到顶部且不进入贴底跟随（首屏先读派发内容），直到用户自己滚回底缘。
    initialPosition: taskPrompt ? 'top' : 'bottom',
  });
  const readOnlyBubbleStatus = useMemo(
    () => ({ provided: true, sessionId, status: 'idle' as const, archived: true, sending: false, dispatching: false, undoing: false }),
    [sessionId],
  );
  if (!items.length && !taskPrompt?.trim() && !before && !after) {
    // 无正文但有降级说明：仍渲染，让说明可见（否则模态落进通用「无输出」空态，
    // 与「记录已被清理」语义不符）。有 before/after 时由它们承载，不进此分支。
    if (!notice) return null;
    return <div className={className} style={style}><div className="px-1 py-2 text-[11.5px] text-ink-faint">{notice}</div></div>;
  }
  return (
    <div
      ref={stick.scrollRef}
      onScroll={stick.onScroll}
      className={`scroll-quiet flex flex-col gap-2 overflow-y-auto overscroll-contain ${className}`}
      style={style}
    >
      <div ref={stick.contentRef} className="flex min-w-0 flex-col gap-2">
        <UserBubbleStatusContext.Provider value={readOnlyBubbleStatus}>
        {notice && <div className="text-[11px] text-ink-faint">{notice}</div>}
        {before}
        {promptHead && (
          <div data-msg-id={SUBAGENT_PROMPT_ID}>
            {taskPromptTruncated && <div className="text-[11px] text-ink-faint">{t('subagentPromptTruncated')}</div>}
            <TranscriptItem it={promptHead} sessionId={sessionId} leaves={leaves} />
          </div>
        )}
        {/* 条目层尾部窗口：默认只把最后 TRANSCRIPT_ITEM_WINDOW 条挂进 DOM，顶部按钮
            逐次往前放出（折叠段语义不变 —— 窗口只切条目序列，不动 Worked for 等分段）。 */}
        <TailWindowed
          items={rest}
          keyOf={renderItemKey}
          render={(it) =>
            it.type === 'worked' ? (
              <WorkedRow item={it} render={(c) => <TranscriptItem it={c} sessionId={sessionId} leaves={leaves} />} leaves={leaves} />
            ) : (
              <TranscriptItem it={it} sessionId={sessionId} leaves={leaves} live={liveToolsKey !== null && entryKey(it) === liveToolsKey} />
            )
          }
        />
        {after}
        </UserBubbleStatusContext.Provider>
      </div>
    </div>
  );
}
