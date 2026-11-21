/**
 * TerminalOverlay — 手机端远程终端全屏覆盖层（桌面 dock 终端的远程对等物）。
 *
 * 两种视图：
 *  - 我的终端（默认）：terminal.open 幂等建/复用桌面侧远程 PTY（服务端 key =
 *    remote:<sessionId>，cwd = 会话工作目录），可交互；键入 120ms 攒批上行
 *    （防快速打字打穿 relay per-conn 限速）。
 *  - 桌面终端（只读）：terminal.attach 附着会话名下桌面 tab 的输出流 + replay
 *    重建历史；输入结构性不可达（terminal.input 只映射 remote: key），手机端也
 *    不上行 resize（避免与桌面 fit 互相打架）；画面按手机宽度自行重排。
 *
 * 关覆盖层 = terminal.dispose 自己的远程 PTY（同桌面关 tab 语义）+ detach 桌面
 * 附着；会话删除时服务端对账自动回收 PTY 与附着。
 *
 * 触摸滚动：.xterm-screen 已 pointer-events:none（index.css `.mobile-term-host`），
 * 触摸直达屏下原生滚动容器 .xterm-viewport，由浏览器手势滚动接管（1:1 跟踪 +
 * 惯性 fling，scroll 事件驱动 xterm 渲染）——xterm 自带 touchmove 兜底在移动端
 * 会被浏览器手势认领饿死（每段滑动只收到首个事件，又卡又滚不回去）。点按聚焦
 * 由宿主 onClick 补偿。
 */

import { useEffect, useRef, useState } from 'react';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { useKeyboardInset } from '../hooks/useKeyboardInset';
import { createPortal } from 'react-dom';
import { Info, Monitor, X } from 'lucide-react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';

import '@xterm/xterm/css/xterm.css';

import type { RemoteTerminalEntry, RemoteTerminalOpenResult } from '../rpc/protocol';
import { client } from '../store/remoteStore';
import { haptics } from '../services/haptics';
import { translate, useT, type MobileMsgKey } from '../i18n';
import { useEnterLeave } from '../hooks/useEnterLeave';
import { baseName as pathBaseName } from '@shared/format';

/** 键入攒批窗口：xterm onData 是逐键粒度，直接发会打穿 relay 60 次/分钟限速。 */
const INPUT_FLUSH_MS = 120;

/** 辅助键条：手机键盘没有 Esc/Tab/Ctrl/方向键，按原始控制序列直发。 */
const ACCESSORY_KEYS: { label: string; data: string }[] = [
  { label: 'Esc', data: '\x1b' },
  { label: 'Tab', data: '\t' },
  { label: '↑', data: '\x1b[A' },
  { label: '↓', data: '\x1b[B' },
  { label: '←', data: '\x1b[D' },
  { label: '→', data: '\x1b[C' },
  { label: '^C', data: '\x03' },
  { label: '^D', data: '\x04' },
];

/** 设计限制说明（头部 ⓘ 弹出）。 */
const LIMIT_TIP_KEYS: MobileMsgKey[] = [
  'termTipIndependentShell',
  'termTipCloseEndsShell',
  'termTipNoBackfill',
  'termTipDesktopReadOnly',
];

type TermViewSource = { kind: 'mine' } | { kind: 'desktop'; terminalId: string; label: string };

/** xterm 主题（拷贝自桌面 TerminalPanel.readTheme）：ANSI 16 色按明暗各配一套，
 *  CSS 变量名桌面/手机同源，直接读计算样式。 */
function readTheme(): Record<string, string> {
  const cs = getComputedStyle(document.documentElement);
  const v = (name: string, fallback: string): string => cs.getPropertyValue(name).trim() || fallback;
  const dark = document.documentElement.dataset.mode === 'dark';
  const ansi = dark
    ? {
        black: '#3a3733',
        red: '#d14d41',
        green: '#66a06b',
        yellow: '#cea54b',
        blue: '#6f9fd2',
        magenta: '#b97fb5',
        cyan: '#5aa8a0',
        white: '#cecdc3',
        brightBlack: '#84817a',
        brightRed: '#e0685c',
        brightGreen: '#7fb984',
        brightYellow: '#e3c078',
        brightBlue: '#8cb4e0',
        brightMagenta: '#cf9ccb',
        brightCyan: '#79c2ba',
        brightWhite: '#f1efe4',
      }
    : {
        black: '#37352f',
        red: '#b3392f',
        green: '#34794f',
        yellow: '#8a681c',
        blue: '#3a6ea5',
        magenta: '#8f4e94',
        cyan: '#247e76',
        white: '#6f6c64',
        brightBlack: '#79766c',
        brightRed: '#c5493f',
        brightGreen: '#3a8f5f',
        brightYellow: '#96721f',
        brightBlue: '#2f5f94',
        brightMagenta: '#7d4287',
        brightCyan: '#1e6b64',
        brightWhite: '#37352f',
      };
  return {
    background: v('--bg-input', '#1e1e1e'),
    foreground: v('--ink', '#d4d4d4'),
    cursor: v('--accent', '#cea54b'),
    selectionBackground: v('--bg-active', '#264f78'),
    ...ansi,
  };
}

/** 终端标签的项目名：与手机端项目分组同口径（盘根 / 尾分隔符不落空串）。 */
function cwdBase(cwd: string): string {
  return pathBaseName(cwd);
}

/** 单个 xterm 实例的生命周期（按 view source 整棵重挂载）。 */
function TermView({
  sessionId,
  source,
  sendRef,
}: {
  sessionId: string;
  source: TermViewSource;
  sendRef: { current: ((data: string) => void) | undefined };
}): JSX.Element {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const readOnly = source.kind === 'desktop';
  const terminalId = source.kind === 'desktop' ? source.terminalId : undefined;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let disposed = false;

    const term = new Terminal({
      fontFamily: '"Cascadia Code", Consolas, monospace',
      fontSize: 13,
      cursorBlink: !readOnly,
      // 只读视图不吃键：xterm 层就断掉输入捕获（服务端另有结构性保证）。
      disableStdin: readOnly,
      theme: readTheme(),
      // 手机内存远小于桌面：回滚行数取桌面（50000）的 1/5，千行级回看足够。
      scrollback: 10000,
    });
    termRef.current = term;
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    try {
      fit.fit();
    } catch {
      /* host 尚未布局完成时兜底 80×24，ResizeObserver 会随后修正 */
    }

    // 事件订阅先于 open/attach 调用：replay 快照之后的输出全走事件通道，先订阅
    // 保证无缝；RPC 往返期间到达的事件排队，replay 写完再按序冲刷。
    // 过滤条件：sessionId 匹配 + terminalId 精确对应（我的终端无 terminalId）。
    let opening = true;
    const pendingOut: string[] = [];
    const offEvent = client.onEvent((method, params) => {
      if (method !== 'terminal.data') return;
      const p = (params ?? {}) as { sessionId?: string; terminalId?: string; data?: string };
      if (p.sessionId !== sessionId || typeof p.data !== 'string') return;
      if ((p.terminalId ?? undefined) !== terminalId) return;
      if (opening) pendingOut.push(p.data);
      else term.write(p.data);
    });

    /** 每次发起 open/attach 自增：重连后旧连接的在途响应不得覆盖新一次恢复。 */
    let openGen = 0;
    /** ready 代际 / 已恢复代际：同一条连接内 onRefresh 不重复重放全量历史。 */
    let readyEpoch = 0;
    let recoveredEpoch = -1;
    /** 建立/重建输出通道。recover=true 时先清屏再写 replay：桌面端回放缓存是
     *  全量历史，直接追加会与本地已有缓冲重复；断线期间丢失的尾部也只有 replay 能补回。 */
    const openNow = (recover: boolean): void => {
      const gen = ++openGen;
      opening = true;
      recoveredEpoch = readyEpoch;
      if (recover) {
        // 排队中的输出必早于本次 open/attach 的 replay 快照（同一 ws 上响应先于
        // 快照之后的推送），已包含在 replay 里 —— 清掉，避免重放后再刷一遍。
        pendingOut.length = 0;
      }
      const openCall = readOnly
        ? client.call<RemoteTerminalOpenResult>('terminal.attach', { sessionId, terminalId }, 15_000)
        : client.call<RemoteTerminalOpenResult>('terminal.open', { sessionId, cols: term.cols, rows: term.rows }, 15_000);
      void openCall
        .then((r) => {
          if (disposed || gen !== openGen) return;
          if (recover) term.reset();
          if (r.replay) term.write(r.replay);
          opening = false;
          if (pendingOut.length > 0) {
            term.write(pendingOut.join(''));
            pendingOut.length = 0;
          }
        })
        .catch((err) => {
          if (disposed || gen !== openGen) return;
          opening = false;
          // 恢复失败：允许后续 onRefresh / 下一次 ready 边沿再试。
          recoveredEpoch = -1;
          term.write(`\r\n\x1b[31m${translate('termUnavailable', { err: err instanceof Error ? err.message : String(err) })}\x1b[0m\r\n`);
        });
    };

    // 1-RTT 恢复（resume status = up-to-date / replayed）只 setState('ready') 而
    // **不触发 onRefresh**：桌面端断线期丢弃终端输出，不重新 open/attach 就永远
    // 收不到尾部输出与 replay。onState 的「非 ready → ready」边沿与 onRefresh
    // 收敛到同一个微任务：authenticate 里两者同 tick 先后触发，只重开一次，
    // 不会把 replay 写两遍或重复 attach。
    let recoverQueued = false;
    const requestRecover = (): void => {
      if (disposed || recoverQueued) return;
      // 本代连接已恢复过（且未失败）→ onRefresh（如回前台存活连接）不再重放。
      if (recoveredEpoch === readyEpoch) return;
      recoverQueued = true;
      queueMicrotask(() => {
        recoverQueued = false;
        if (!disposed && recoveredEpoch !== readyEpoch) openNow(true);
      });
    };
    const offRefresh = client.onRefresh(requestRecover);
    let prevState = client.state;
    const offState = client.onState((next) => {
      const prev = prevState;
      prevState = next;
      if (prev !== 'ready' && next === 'ready') {
        readyEpoch += 1;
        requestRecover();
      }
    });

    openNow(false);

    // 键入 → 120ms 攒批上行（只读视图不建此通道）。
    let pendingIn = '';
    let flushTimer: number | undefined;
    let dataSub: { dispose: () => void } | undefined;
    if (!readOnly) {
      const queueInput = (data: string): void => {
        pendingIn += data;
        if (flushTimer != null) return;
        flushTimer = window.setTimeout(() => {
          flushTimer = undefined;
          const out = pendingIn;
          pendingIn = '';
          if (out) void client.call('terminal.input', { sessionId, data: out }, 10_000).catch(() => undefined);
        }, INPUT_FLUSH_MS);
      };
      sendRef.current = queueInput;
      dataSub = term.onData(queueInput);
    }

    // 尺寸跟随（含虚拟键盘弹出导致的视口收缩）：本地恒 fit；行列变化上行 resize
    // 仅限自己的远程终端 —— 桌面 tab 的尺寸由桌面自己管，手机不动它。
    let resizeTimer: number | undefined;
    const ro = new ResizeObserver(() => {
      try {
        fit.fit();
      } catch {
        return;
      }
      if (readOnly) return;
      if (resizeTimer != null) window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        void client.call('terminal.resize', { sessionId, cols: term.cols, rows: term.rows }, 10_000).catch(() => undefined);
      }, 200);
    });
    ro.observe(host);

    return () => {
      disposed = true;
      if (!readOnly) sendRef.current = undefined;
      termRef.current = null;
      offEvent();
      offRefresh();
      offState();
      dataSub?.dispose();
      ro.disconnect();
      if (flushTimer != null) window.clearTimeout(flushTimer);
      if (resizeTimer != null) window.clearTimeout(resizeTimer);
      term.dispose();
      // 切走/关层即解除桌面附着（自己的远程 PTY 由外层 unmount 统一 dispose）。
      if (readOnly) void client.call('terminal.detach', { sessionId, terminalId }, 10_000).catch(() => undefined);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, readOnly, terminalId]);

  return (
    <div
      ref={hostRef}
      className="mobile-term-host min-h-0 flex-1 px-1.5 py-1"
      style={{ background: 'var(--bg-input)' }}
      // screen 已 pointer-events:none（见 index.css），点按落到原生滚动容器上；
      // 在此补偿点按聚焦唤起键盘（只读视图不聚——输入结构性不可达）。
      onClick={() => {
        if (!readOnly) termRef.current?.focus();
      }}
    />
  );
}

export default function TerminalOverlay({
  sessionId,
  cwd,
  leaving,
  onClose,
}: {
  sessionId: string;
  cwd: string;
  leaving: boolean;
  onClose: () => void;
}): JSX.Element {
  const t = useT();
  const [view, setView] = useState<TermViewSource>({ kind: 'mine' });
  const [showInfo, setShowInfo] = useState(false);
  const [showDesk, setShowDesk] = useState(false);
  const [deskTerms, setDeskTerms] = useState<RemoteTerminalEntry[] | null>(null);
  const infoAnim = useEnterLeave(showInfo, 160);
  const deskAnim = useEnterLeave(showDesk, 160);
  // 系统返回键：优先关闭内部二级浮层，不误关整个终端覆盖层
  useBackIntercept(showInfo, () => setShowInfo(false), { modal: 'term-info' });
  useBackIntercept(showDesk, () => setShowDesk(false), { modal: 'term-desk' });
  /** 辅助键条按钮 → 当前「我的终端」视图的攒批发送器（只读/卸载期为 undefined 静默丢）。 */
  const sendRef = useRef<((data: string) => void) | undefined>(undefined);

  // 关覆盖层（组件真正卸载）才杀自己的远程 PTY；视图切换不杀。
  useEffect(
    () => () => {
      void client.call('terminal.dispose', { sessionId }, 10_000).catch(() => undefined);
    },
    [sessionId],
  );

  const openDeskMenu = (): void => {
    haptics.impact('light');
    setShowInfo(false);
    setShowDesk(true);
    setDeskTerms(null);
    void client
      .call<{ terminals: RemoteTerminalEntry[] }>('terminal.list', { sessionId }, 10_000)
      .then((r) => setDeskTerms(r.terminals))
      .catch(() => setDeskTerms([]));
  };

  const viewing = view.kind === 'desktop';
  const title = view.kind === 'desktop' ? view.label || t('termDesktopTitle') : t('termTitle');
  // 键盘避让：根节点让出系统输入法占高，终端尾部若干行与光标不被键盘压住（resizes-content
  // 生效时 hook 恒 0，零介入；否则由 fit 随容器收缩重排）。
  const kbInset = useKeyboardInset();

  return (
    <div
      className={`sheet-track fixed inset-0 z-40 flex flex-col safe-top-inset safe-bottom-spacer ${leaving ? 'sheet-dock-out' : 'sheet-dock-in'}`}
      style={{ background: 'var(--bg)', paddingBottom: kbInset || undefined }}
    >
      {/* 头部：高通透毛玻璃、零分割线（移动端一体化规范） */}
      <div
        className="relative z-10 flex shrink-0 items-center gap-2 px-3.5 py-2.5"
        style={{
          background: 'color-mix(in srgb, var(--bg) 88%, transparent)',
          backdropFilter: 'blur(20px)',
          WebkitBackdropFilter: 'blur(20px)',
        }}
      >
        <button
          onClick={() => {
            haptics.impact('light');
            onClose();
          }}
          aria-label={t('termClose')}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
        >
          <X size={18} />
        </button>
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <span className="truncate text-[14px] font-medium">{title}</span>
          {viewing ? (
            <span className="shrink-0 rounded-md px-1.5 py-0.5 text-[10px]" style={{ background: 'var(--bg-active)', color: 'var(--ink-soft)' }}>
              {t('termReadOnly')}
            </span>
          ) : (
            cwd && (
              <span className="max-w-[40%] truncate text-[11px]" style={{ color: 'var(--ink-faint)' }}>
                {cwdBase(cwd)}
              </span>
            )
          )}
        </div>
        {/* 设计限制说明 */}
        <button
          onClick={() => {
            haptics.impact('light');
            setShowDesk(false);
            setShowInfo((v) => !v);
          }}
          aria-label={t('termInfoTitle')}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
        >
          <Info size={17} />
        </button>
        {/* 桌面终端只读查看 */}
        <button
          onClick={() => (showDesk ? setShowDesk(false) : openDeskMenu())}
          aria-label={t('termViewDesktop')}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition active:scale-90 active:bg-bg-hover"
          style={{ color: viewing ? 'var(--accent)' : 'var(--ink-faint)' }}
        >
          <Monitor size={17} />
        </button>
      </div>

      {/* 两个浮层必须 portal 到 body：头部有 backdrop-filter 会形成 fixed 包含块，
          留在头部内会让 fixed inset-0 遮罩塌缩成头部一条，点击外部永远落不到遮罩上
          （实测：点终端区域穿透到 xterm 还把键盘误唤起）。portal 后 z-50 压过本层 z-40。 */}
      {createPortal(
        <>
          {/* ⓘ 设计说明浮层（只读信息，允许点击外部关闭） */}
          {infoAnim.mounted && (
            <div
              className={`fixed inset-0 z-50 ${infoAnim.leaving ? 'overlay-out' : 'overlay-in'}`}
              style={infoAnim.leaving ? { pointerEvents: 'none' } : undefined}
              onClick={() => setShowInfo(false)}
            >
              <div
                className={`absolute right-3 top-14 w-72 rounded-2xl p-3.5 shadow-2xl ${infoAnim.leaving ? 'pop-out' : 'pop-in'}`}
                style={{ background: 'var(--bg)', border: '1px solid var(--line)', pointerEvents: infoAnim.leaving ? 'none' : undefined }}
                onClick={(e) => e.stopPropagation()}
              >
                <div className="text-[12.5px] font-medium" style={{ color: 'var(--ink)' }}>
                  {t('termLimitsTitle')}
                </div>
                <ul className="mt-2 space-y-1.5">
                  {LIMIT_TIP_KEYS.map((key) => (
                    <li key={key} className="flex gap-1.5 text-[11.5px] leading-relaxed" style={{ color: 'var(--ink-soft)' }}>
                      <span style={{ color: 'var(--ink-faint)' }}>·</span>
                      <span>{t(key)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          )}

          {/* 桌面终端选择浮层（只读信息列表，允许点击外部关闭） */}
          {deskAnim.mounted && (
            <div
              className={`fixed inset-0 z-50 ${deskAnim.leaving ? 'overlay-out' : 'overlay-in'}`}
              style={deskAnim.leaving ? { pointerEvents: 'none' } : undefined}
              onClick={() => setShowDesk(false)}
            >
              <div
                className={`absolute right-3 top-14 w-64 rounded-2xl p-2 shadow-2xl ${deskAnim.leaving ? 'pop-out' : 'pop-in'}`}
                style={{ background: 'var(--bg)', border: '1px solid var(--line)', pointerEvents: deskAnim.leaving ? 'none' : undefined }}
                onClick={(e) => e.stopPropagation()}
              >
                <button
                  onClick={() => {
                    haptics.impact('light');
                    setView({ kind: 'mine' });
                    setShowDesk(false);
                  }}
                  className="flex w-full items-center rounded-xl px-2.5 py-2 text-left text-[13px] transition active:bg-bg-hover active:scale-[0.98]"
                  style={{ color: 'var(--ink)' }}
                >
                  {t('termMine')}{!viewing && t('termCurrent')}
                </button>
                {deskTerms === null ? (
                  <div className="px-2.5 py-2 text-[12px]" style={{ color: 'var(--ink-faint)' }}>
                    {t('termQuerying')}
                  </div>
                ) : deskTerms.length === 0 ? (
                  <div className="px-2.5 py-2 text-[12px] leading-relaxed" style={{ color: 'var(--ink-faint)' }}>
                    {t('termNoDesktop')}
                  </div>
                ) : (
                  deskTerms.map((term) => {
                    const active = view.kind === 'desktop' && view.terminalId === term.id;
                    return (
                      <button
                        key={term.id}
                        onClick={() => {
                          haptics.impact('light');
                          setView({ kind: 'desktop', terminalId: term.id, label: `${cwdBase(term.cwd)} · ${term.id.slice(-4)}` });
                          setShowDesk(false);
                        }}
                        className="flex w-full items-center rounded-xl px-2.5 py-2 text-left text-[13px] transition active:bg-bg-hover active:scale-[0.98]"
                        style={{ color: 'var(--ink)' }}
                      >
                        <span className="truncate">
                          🖥 {cwdBase(term.cwd)} · {term.id.slice(-4)}
                          {active && t('termCurrent')}
                        </span>
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          )}
        </>,
        document.body,
      )}

      {/* xterm 宿主（按视图整棵重挂载；只读视图不吃键） */}
      <TermView key={viewing ? `desk:${view.terminalId}` : 'mine'} sessionId={sessionId} source={view} sendRef={sendRef} />

      {/* 辅助键条（Esc/Tab/方向/^C/^D）—— 只「我的终端」可交互时出现 */}
      {!viewing && (
        <div className="flex shrink-0 items-center gap-1.5 overflow-x-auto px-2.5 py-2">
          {ACCESSORY_KEYS.map((k) => (
            <button
              key={k.label}
              onClick={() => {
                haptics.selection();
                sendRef.current?.(k.data);
              }}
              className="shrink-0 rounded-lg px-3 py-1.5 text-[12px] transition active:scale-[0.94]"
              style={{ background: 'var(--bg-panel)', color: 'var(--ink-soft)' }}
            >
              {k.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
