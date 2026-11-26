/**
 * LiveTicker — 观测层内的「执行动态」滚动区：把当前回合正在发生的动作（工具调用 /
 * 思考 / 正文回复）以几行字滚动播放在画面下方，仿总控台会话卡的活动行——用户看
 * 画面时同步知道 AI 正在进行什么、正在说什么。数据源 = 会话页消息窗口（props
 * 透传）+ stream 通道，仅展示当前未封闭回合；回合结束后「结论驻留」——最终回复的
 * 结尾几行静态展示，直到下个回合开始；完全没有内容时整卡隐藏。
 *
 * 交互：可点按收起为单行胶囊（横屏默认收起——垂直空间全留给画面）；整卡
 * stopPropagation 触控事件，不与舞台手势冲突。MCP 工具行做降噪（mcp__ 标识与
 * xd:// URI 不外显，按命名约定还原为工具名）；回复行剥行首 markdown 结构符。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, ChevronUp } from 'lucide-react';

import type { RemoteMessage } from '../rpc/protocol';
import { mergeStreamEcho } from './turnFold';
import { toolLabel } from '@shared/turnFold';
import { isToolCallActive } from '@shared/toolCallActivity';
import { BrandSpinner } from './BrandSpinner';
import { useT } from '../i18n';
import { haptics } from '../services/haptics';
import { useMediaQuery } from '../hooks/useMediaQuery';
import { useRemoteStore } from '../store/remoteStore';

/** 滚动区收集的行数上限（可视约 3 行，溢出静默滚动贴底）。 */
const MAX_LINES = 6;
/** 回复摘的行尾截断长度。 */
const SNIPPET_LEN = 42;

interface TickLine {
  id: string;
  text: string;
  running: boolean;
}

function snippetOf(text: string): string {
  const tail = text.trim().split(/\r?\n/).filter(Boolean).pop() ?? '';
  return tail.length > SNIPPET_LEN ? `${tail.slice(0, SNIPPET_LEN)}…` : tail;
}

/** 滚动区单行是纯文本：剥掉行首 markdown 结构符（#/列表/引用）与加粗标记，防符号噪音。 */
function plain(line: string): string {
  return line.replace(/^[\s#>\-+]+/, '').replace(/\*\*/g, '');
}

/** 工具行文本：toolLabel 动词+对象为底，MCP 噪声（mcp__ 标识 / xd:// URI）不外显——
 *  verb/object 染 URI 时按 mcp__server__tool 命名约定还原工具名。 */
function toolLineText(m: Extract<RemoteMessage, { kind: 'tool_call' }>): string {
  const name = (m.toolName ?? '').toLowerCase();
  const { verb, object: rawObject } = toolLabel(m);
  const clean = (v: string | undefined): string | undefined => (v && !v.includes('mcp__') && !v.includes('://') ? v : undefined);
  const object = clean(rawObject);
  const mcpTool = /^mcp__.+?__(.+)$/.exec(name)?.[1]?.replace(/_/g, ' ');
  if (mcpTool && !clean(verb)) return `${mcpTool.charAt(0).toUpperCase()}${mcpTool.slice(1)}${object ? ` ${object}` : ''}`;
  return object ? `${verb} ${object}` : verb;
}

/** 从消息尾窗收集当前未封闭回合的动态行（新→旧遍历，turn_end/user 边界即止）。 */
function collectLines(items: RemoteMessage[], thinkingLabel: string): TickLine[] {
  const out: TickLine[] = [];
  for (let i = items.length - 1; i >= 0 && out.length < MAX_LINES; i--) {
    const m = items[i]!;
    if (m.kind === 'turn_end' || m.kind === 'user') break;
    if (m.kind === 'tool_call') {
      if ((m.toolName ?? '').toLowerCase().includes('todo')) continue;
      out.push({ id: m.id, text: toolLineText(m), running: isToolCallActive(m) });
      continue;
    }
    if (m.kind === 'thinking') {
      if (m.streaming) out.push({ id: m.id, text: thinkingLabel, running: true });
      continue;
    }
    if (m.kind === 'text') {
      if (m.streaming && m.text.trim()) out.push({ id: m.id, text: plain(snippetOf(m.text)), running: true });
      continue;
    }
  }
  return out;
}

/** 结论驻留：当前无进行中的回合时，展示上一回合最终回复的结尾（≤3 行，静态）——
 *  用户看画面时也能读到 AI 说了什么；新 user 消息/新回合出现即被动态行替换。 */
function collectFinalReply(items: RemoteMessage[]): TickLine[] {
  for (let i = items.length - 1; i >= 0; i--) {
    const m = items[i]!;
    if (m.kind === 'user') return [];
    if (m.kind !== 'turn_end') continue;
    for (let j = i - 1; j >= 0; j--) {
      const p = items[j]!;
      if (p.kind === 'user' || p.kind === 'turn_end') break;
      if (p.kind === 'text' && !p.planDoc && p.text.trim()) {
        return p.text
          .trim()
          .split(/\r?\n/)
          .map(plain)
          .filter(Boolean)
          .slice(-3)
          .map((text, k) => ({ id: `${p.id}#${k}`, text: text.length > SNIPPET_LEN ? `${text.slice(0, SNIPPET_LEN)}…` : text, running: false }));
      }
    }
    return [];
  }
  return [];
}

export function LiveTicker({
  sessionId,
  messages,
  stream,
}: {
  /** 会话 ID（传入时内部订阅 streamBySession，避免每 150ms 吐字触发外层 LiveScreenOverlay 重渲染）。 */
  sessionId?: string;
  /** 会话页消息窗口（msgWindow.items 透传； oldest → newest）。 */
  messages: RemoteMessage[];
  /** stream 通道活正文（显式透传优先，兼容单测；缺省按 sessionId 从 store 订阅）。 */
  stream?: { turnId: number; text: string; ended?: boolean } | null;
}): JSX.Element | null {
  const t = useT();
  const isLandscape = useMediaQuery('(orientation: landscape)');
  const storeStream = useRemoteStore((s) => (sessionId ? s.streamBySession[sessionId] : undefined));
  const activeStream = stream !== undefined ? stream : storeStream;
  // 横屏垂直空间寸土寸金：默认收起为单行胶囊（用户可再展开；翻转不强改用户选择）。
  const [collapsed, setCollapsed] = useState(isLandscape);
  const listRef = useRef<HTMLDivElement>(null);

  const lines = useMemo(() => {
    // 思考收尾同口径（桌面 foldMessage 契约：新正文段开启 = 上一段流式内容收尾）：
    // 快照里仍标 streaming 的思考，一旦实时正文超出快照覆盖范围就已结束，不能再报
    // 「思考中…」——思考卡的 streaming 只能来自节流 refetch，正文却有实时通道。
    const view = mergeStreamEcho(
      messages,
      activeStream ? { turnId: activeStream.turnId, text: activeStream.text } : null,
      0,
    ).base;
    const collected = collectLines(view, t('liveTickThinking'));
    // stream 通道的活正文：落盘流式段缺席时补一条（滚动区只要「正在进行」语义）。
    if (activeStream && !activeStream.ended && activeStream.text.trim()) {
      const hasLiveText = view.some((m) => m.kind === 'text' && m.streaming && m.turnId === activeStream.turnId);
      if (!hasLiveText) collected.unshift({ id: `stream-${activeStream.turnId}`, text: plain(snippetOf(activeStream.text)), running: true });
    }
    if (collected.length > 0) return collected.reverse();
    // 无进行中回合：结论驻留（上一回合最终回复结尾，静态展示）。
    return collectFinalReply(messages);
  }, [messages, activeStream, t]);

  const busy = lines.some((l) => l.running);

  // 新行到达自动贴底（滚动播放）；用户不可回翻的历史无所谓——只保最新几行。
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lines]);

  if (lines.length === 0) return null;
  const latest = lines[lines.length - 1]!;
  const toggle = (): void => {
    haptics.impact('light');
    setCollapsed((v) => !v);
  };

  return (
    <div
      className="absolute inset-x-3 bottom-3 z-10 rounded-2xl px-3 py-2 shadow-lg"
      style={{
        /* 直播画布上方去 backdrop-filter：移动端 Safari/WebView 对动态视频/canvas 背后的模糊每帧回读易引起闪烁与高 GPU 耗电。 */
        background: 'color-mix(in srgb, var(--bg) 92%, transparent)',
        border: '1px solid color-mix(in srgb, var(--line) 45%, transparent)',
      }}
      onTouchStart={(e) => e.stopPropagation()}
      onTouchMove={(e) => e.stopPropagation()}
      onTouchEnd={(e) => e.stopPropagation()}
      onTouchCancel={(e) => e.stopPropagation()}
    >
      {collapsed ? (
        /* 收起态单行胶囊：状态点 + 最新一行 + 展开钮（横屏不遮画面底部）。 */
        <div className="flex items-center gap-1.5">
          <span className="flex h-5 w-5 shrink-0 items-center justify-center">
            {latest.running ? <BrandSpinner size={11} color="var(--accent)" /> : <Check size={11} style={{ color: 'var(--ink-faint)' }} />}
          </span>
          <span className="min-w-0 flex-1 truncate text-[11.5px] leading-[20px]" style={{ color: latest.running ? 'var(--ink)' : 'var(--ink-soft)' }}>
            {latest.text}
          </span>
          <button
            onClick={toggle}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full active:bg-bg-hover"
            style={{ color: 'var(--ink-faint)' }}
            aria-label={t('liveTickExpand')}
          >
            <ChevronUp size={13} />
          </button>
        </div>
      ) : (
        <>
          <div className="flex items-center gap-1.5">
            <span className="flex h-5 w-5 shrink-0 items-center justify-center">
              {busy ? <BrandSpinner size={11} color="var(--accent)" /> : <span className="h-1.5 w-1.5 rounded-full bg-accent" />}
            </span>
            <span className="text-[11px] font-medium" style={{ color: 'var(--ink-soft)' }}>
              {t('liveTickTitle')}
            </span>
            <button
              onClick={toggle}
              className="ml-auto flex h-6 w-6 shrink-0 items-center justify-center rounded-full active:bg-bg-hover"
              style={{ color: 'var(--ink-faint)' }}
              aria-label={t('liveTickCollapse')}
            >
              <ChevronDown size={13} />
            </button>
          </div>
          <div
            ref={listRef}
            className="mt-0.5 max-h-[66px] overflow-y-auto overscroll-contain no-scrollbar"
            style={{ touchAction: 'pan-y' }}
          >
            {lines.map((l) => (
              <div key={l.id} className="flex items-center gap-1.5 py-[2px]">
                <span className="flex h-4 w-4 shrink-0 items-center justify-center">
                  {l.running ? <BrandSpinner size={11} color="var(--accent)" /> : <Check size={11} style={{ color: 'var(--ink-faint)' }} />}
                </span>
                <span className="min-w-0 flex-1 truncate text-[11.5px] leading-[18px]" style={{ color: l.running ? 'var(--ink)' : 'var(--ink-soft)' }}>
                  {l.text}
                </span>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

export default LiveTicker;
