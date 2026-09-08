/**
 * ComputerPanel — 右侧 dock「电脑」tab：受管桌面（computer use）的全局状态面板。
 * 数据源 = chatStore.computer（主进程 computerEvent 全量推送 + 开关开启时补拉）：
 * 服务状态 / 锁屏态 / 最近截图 / 动作历史（摘要-only，不含输入文本与屏幕内容）。
 * 启停走 computerEnsure / computerStop IPC；状态为全局单例，跨会话共享同一面板内容。
 * 锁屏时顶部常驻提示条 —— 锁屏下 write 工具一律被服务层拒绝（SendInput 静默丢失）。
 */

import { useState } from 'react';

import { ArrowDown, Monitor, Smartphone } from 'lucide-react';

import type { ComputerActionRecord, ComputerPanelState } from '@shared/types';
import { useStickToBottom } from '../hooks/useStickToBottom';
import { useChatStore } from '../store/chatStore';
import { useT, type MsgKey, type TParams } from '../i18n';
import { BrandHero, BrandSpinner } from './brand';
import { Tip } from './Tip';

/** 状态文案 i18n 键与状态点配色（off 灰 / starting 黄脉冲 / running 绿 / error 红）。 */
const STATUS_KEY: Record<ComputerPanelState['status'], MsgKey> = {
  off: 'computerStatusOff',
  starting: 'computerStatusStarting',
  running: 'computerStatusRunning',
  error: 'computerStatusError',
};
const STATUS_DOT: Record<ComputerPanelState['status'], string> = {
  off: 'bg-ink-faint',
  starting: 'bg-warn animate-pulse',
  running: 'bg-ok',
  error: 'bg-err',
};

/** 相对时间（刚刚 / N秒前 / N分钟前 / N小时前）— 动作列表随推送重渲染，不做秒级 tick。 */
function timeAgo(ts: number, t: (key: MsgKey, params?: TParams) => string): string {
  const diff = Date.now() - ts;
  if (diff < 10_000) return t('justNow');
  if (diff < 60_000) return t('timeSecsAgo', { n: Math.floor(diff / 1000) });
  if (diff < 3_600_000) return t('timeMinsAgo', { n: Math.floor(diff / 60_000) });
  return t('timeHoursAgo', { n: Math.floor(diff / 3_600_000) });
}

/** 秒值人性化：一位小数精度，整秒自动去掉 .0。 */
function fmtSec(s: number): string {
  const v = Math.round(s * 10) / 10;
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
}

/** 耗时人性化：不足 1s 显示毫秒，否则一位小数（整秒去 .0）。 */
function fmtDuration(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${fmtSec(ms / 1000)}s`;
}

export default function ComputerPanel({ width }: { width: number }): JSX.Element {
  const t = useT();
  const state = useChatStore((s) => s.computer);
  const activeSessionId = useChatStore((s) => s.activeSessionId);
  const sessions = useChatStore((s) => s.sessions);
  // 服务是全局单例、历史跨会话共享：默认只显示当前会话触发的动作，可切「全部」。
  const [showAll, setShowAll] = useState(false);
  // 动作流自动贴底（同对话区）：新记录到达时跟随滚底，用户上滚即停；切范围/会话复位。
  const stick = useStickToBottom(state.actions, `${showAll}|${activeSessionId}`);
  const starting = state.status === 'starting';
  const visibleActions = showAll
    ? state.actions
    : state.actions.filter((a) => !a.sessionId || a.sessionId === activeSessionId);
  // write 会话独占提示：占用者非当前会话时常驻提醒（自己是 owner 不显示）；
  // 释放分钟数随推送重渲染重算（同 timeAgo，不做秒级 tick），过期即隐藏。
  const ownerId = state.ownerSessionId;
  const ownerMinsLeft = state.ownerExpiresAt ? Math.ceil((state.ownerExpiresAt - Date.now()) / 60_000) : undefined;
  const showOwnerHint = !!ownerId && ownerId !== activeSessionId && (ownerMinsLeft === undefined || ownerMinsLeft > 0);
  const ownerName = ownerId ? (sessions.find((s) => s.id === ownerId)?.title ?? ownerId.slice(0, 8)) : '';
  return (
    <aside className="panel-in flex min-h-0 shrink-0 flex-col bg-bg-panel" style={{ width }}>
      {/* 头部：状态点 + 状态文案 + 启停按钮（starting 时按钮锁死并转品牌 spinner） */}
      <div className="flex shrink-0 items-baseline gap-2 border-b border-line px-3 py-2">
        <Monitor size={14} className="shrink-0 self-center text-accent" />
        <span className={`h-1.5 w-1.5 shrink-0 self-center rounded-full ${STATUS_DOT[state.status]}`} />
        <span className="text-ui font-medium">{t(STATUS_KEY[state.status])}</span>
        {!!state.remoteObservers && state.remoteObservers > 0 && (
          <Tip content={t('panelRemoteObserversHint')}>
            <span className="flex shrink-0 items-center gap-1 self-center rounded-md bg-accent/15 px-1.5 py-0.5 text-[10px] leading-[14px] text-accent">
              <Smartphone size={10} />
              {t('panelRemoteObservers', { n: state.remoteObservers })}
            </span>
          </Tip>
        )}
        <div className="flex-1" />
        {starting ? (
          <span className="flex items-baseline gap-1.5 self-center rounded-md border border-line px-2 py-0.5 text-[11px] text-ink-faint">
            <BrandSpinner size={14} className="self-center text-accent" />
            {t('computerStatusStarting')}
          </span>
        ) : state.status === 'running' ? (
          <button
            onClick={() => void window.cyberslots.computerStop()}
            className="self-center rounded-md px-2 py-0.5 text-[11px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
          >
            {t('stop')}
          </button>
        ) : (
          // off / error 都允许重新拉起（ensure 幂等）
          <button
            onClick={() => void window.cyberslots.computerEnsure()}
            className="self-center rounded-md px-2 py-0.5 text-[11px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
          >
            {t('computerStart')}
          </button>
        )}
      </div>
      {/* 锁屏提示条：锁屏下 write 工具被拒，常驻提醒（不抢主视觉的警告色小字） */}
      {state.locked && (
        <div className="shrink-0 border-b border-line bg-warn/10 px-3 py-1.5 text-[11.5px] leading-4 text-warn">
          {t('computerLockedHint')}
        </div>
      )}
      {/* 占用提示条：write 被其它会话独占时常驻提醒（样式同锁屏条）+ 预计释放时间 */}
      {showOwnerHint && (
        <div className="shrink-0 border-b border-line bg-warn/10 px-3 py-1.5 text-[11.5px] leading-4 text-warn">
          {t('computerOwnerHint', { name: ownerName })}
          {ownerMinsLeft !== undefined && <span className="tabular-nums"> · {t('computerOwnerReleaseIn', { n: ownerMinsLeft })}</span>}
        </div>
      )}
      {/* 错误一行提示（红色小字，不抢主视觉） */}
      {state.status === 'error' && state.error && (
        <div className="shrink-0 border-b border-line px-3 py-1.5 text-[11px] leading-4 text-err">{state.error}</div>
      )}

      {/* 截图区：有截图展示最近一帧；启动中无截图走面板级等待（规范用 BrandHero） */}
      {state.screenshot ? (
        <div className="shrink-0 px-3 pt-2.5">
          <img src={state.screenshot} alt="" className="max-h-[220px] w-full rounded-lg border border-line object-contain" />
        </div>
      ) : starting ? (
        <div className="flex shrink-0 flex-col items-center justify-center gap-2.5 py-8 text-ink-faint">
          <BrandHero size={48} />
          <span className="text-ui">{t('computerStartingWait')}</span>
        </div>
      ) : state.status === 'off' ? (
        <div className="shrink-0 px-3 py-8 text-center text-ui text-ink-faint">{t('computerOffHint')}</div>
      ) : null}

      {/* 动作历史：旧→新（最新在底部），自动贴底跟随（行样式对齐工作区 Files 面板小字） */}
      <div className="mt-2 flex min-h-0 flex-1 flex-col border-t border-line">
        {/* 范围开关：默认本会话；有记录时才显示（避免空列表噪音） */}
        {state.actions.length > 0 && (
          <div className="flex shrink-0 items-baseline justify-end gap-1 px-3 pt-1.5 text-[10.5px]">
            <button
              onClick={() => setShowAll(false)}
              className={`self-center rounded px-1.5 py-0.5 transition ${showAll ? 'text-ink-faint hover:bg-bg-hover hover:text-ink' : 'bg-bg-hover text-ink'}`}
            >
              {t('browserScopeSession')}
            </button>
            <button
              onClick={() => setShowAll(true)}
              className={`self-center rounded px-1.5 py-0.5 transition ${showAll ? 'bg-bg-hover text-ink' : 'text-ink-faint hover:bg-bg-hover hover:text-ink'}`}
            >
              {t('browserScopeAll')}
            </button>
          </div>
        )}
        {visibleActions.length === 0 ? (
          <div className="px-3 py-6 text-center text-[12px] text-ink-faint">{t('computerNoActions')}</div>
        ) : (
          <div className="relative min-h-0 flex-1">
            <div ref={stick.scrollRef} onScroll={stick.onScroll} className="h-full overflow-y-auto py-1">
              <div ref={stick.contentRef} className="flex flex-col">
                {visibleActions.map((a) => (
                  <ActionRow key={a.id} action={a} t={t} />
                ))}
              </div>
            </div>
            {/* 离底时悬浮在列表底缘中央的「回到底部」（与对话区同款胶囊样式） */}
            {!stick.atBottom && (
              <Tip content={t('scrollToBottom')}>
                <button
                  onClick={stick.scrollToBottom}
                  className="absolute bottom-3 left-1/2 z-10 -translate-x-1/2 rounded-full border border-line bg-bg-active p-2 text-ink-soft shadow-md transition-colors hover:text-ink"
                >
                  <ArrowDown size={14} />
                </button>
              </Tip>
            )}
          </div>
        )}
      </div>
    </aside>
  );
}

/** 单条动作记录：成败状态点 + 工具名（mono）+ 摘要 + 相对时间；耗时/错误次要一行。 */
function ActionRow({ action: a, t }: { action: ComputerActionRecord; t: (key: MsgKey, params?: TParams) => string }): JSX.Element {
  return (
    <div className="px-3 py-1.5 text-[12px]">
      <div className="flex items-baseline gap-2">
        <span className={`h-1.5 w-1.5 shrink-0 self-center rounded-full ${a.ok ? 'bg-ok' : 'bg-err'}`} />
        <span className="shrink-0 font-mono text-[11px] text-ink">{a.tool}</span>
        <span className="min-w-0 flex-1 truncate text-ink-soft" title={a.summary}>
          {a.summary}
        </span>
        <span className="shrink-0 self-center text-[10.5px] tabular-nums text-ink-faint">{timeAgo(a.at, t)}</span>
      </div>
      {(a.durationMs !== undefined || (!a.ok && a.error)) && (
        <div className="ml-3.5 mt-0.5 flex items-baseline gap-2 text-[10.5px] text-ink-faint">
          {a.durationMs !== undefined && <span className="tabular-nums">{fmtDuration(a.durationMs)}</span>}
          {!a.ok && a.error && (
            <span className="min-w-0 truncate text-err" title={a.error}>
              {a.error}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
