/**
 * @vitest-environment jsdom
 *
 * TerminalOverlay 1-RTT 重连恢复回归（up-to-date / replayed）。
 *
 * 背景：1-RTT resume 只 setState('ready')、不触发 onRefresh；桌面端断线期丢弃
 * 终端输出（remoteService.terminalBuffers 断连即丢）。不重新 terminal.open /
 * terminal.attach 就拿不到 replay、也收不到后续输出。本用例钉住：
 *  1. 挂载即建立终端（我的终端 terminal.open）；
 *  2. ready → reconnecting → ready 且不调 onRefresh → 重新 open 一次并重置回放；
 *  3. onState(ready) 与 onRefresh 同 tick 双触发 → 只重开一次（不重复写 replay）；
 *  4. 关层卸载后连接就绪 → 不得再 open；
 *  5. 桌面终端只读视图用 terminal.attach 同款恢复。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import TerminalOverlay from './TerminalOverlay';
import { translate, useI18nStore } from '../i18n';

interface FakeTerm {
  cols: number;
  rows: number;
  written: string[];
  resets: number;
}

const xt = vi.hoisted(() => ({ instances: [] as FakeTerm[] }));

vi.mock('@xterm/xterm', () => ({
  Terminal: class FakeTerminal {
    cols = 80;
    rows = 24;
    written: string[] = [];
    resets = 0;
    constructor() {
      xt.instances.push(this as FakeTerm);
    }
    loadAddon(): void {}
    open(): void {}
    write(data: string): void {
      this.written.push(data);
    }
    reset(): void {
      this.resets += 1;
      this.written = [];
    }
    onData(): { dispose: () => void } {
      return { dispose: () => undefined };
    }
    focus(): void {}
    dispose(): void {}
  },
}));

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class FakeFitAddon {
    fit(): void {}
  },
}));

const bridge = vi.hoisted(() => {
  const stateCbs = new Set<(state: string) => void>();
  const refreshCbs = new Set<() => void>();
  const calls: { method: string; params?: unknown }[] = [];
  let currentState = 'ready';
  return {
    stateCbs,
    refreshCbs,
    calls,
    getState: (): string => currentState,
    setState: (next: string): void => {
      currentState = next;
    },
  };
});

vi.mock('../store/remoteStore', async () => {
  const { RpcClientMockClass } = await import('@test/rpcClientMock');
  const Client = RpcClientMockClass({
    call: (method: string, params?: unknown) => {
      bridge.calls.push({ method, params });
      if (method === 'terminal.list') {
        return Promise.resolve({ terminals: [{ id: 'desk-abcd1234', cwd: '/work' }] });
      }
      if (method === 'terminal.open' || method === 'terminal.attach') {
        return Promise.resolve({ replay: '\u001b[32mreplay\u001b[0m' });
      }
      return Promise.resolve({});
    },
    methods: {
      onState: (cb: (state: string) => void) => {
        bridge.stateCbs.add(cb);
        return () => bridge.stateCbs.delete(cb);
      },
      onRefresh: (cb: () => void) => {
        bridge.refreshCbs.add(cb);
        return () => bridge.refreshCbs.delete(cb);
      },
      onEvent: () => () => undefined,
    },
  });
  const client = new Client();
  Object.defineProperty(client, 'state', { get: bridge.getState });
  const useRemoteStore = <T,>(selector: (s: { showToast: () => void }) => T): T =>
    selector({ showToast: () => undefined });
  return { client, useRemoteStore };
});

let host: HTMLDivElement;
let root: Root;
let mounted: boolean;

const callsOf = (method: string): { method: string; params?: unknown }[] =>
  bridge.calls.filter((c) => c.method === method);

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function mount(): Promise<void> {
  mounted = true;
  await act(async () => {
    root.render(<TerminalOverlay sessionId="s1" cwd="/work" leaving={false} onClose={() => undefined} />);
    await Promise.resolve();
    await Promise.resolve();
  });
}

/** 按真实 client 的 setState 语义发状态（同态不重复通知）。 */
async function emitState(next: string): Promise<void> {
  const prev = bridge.getState();
  if (prev === next) return;
  bridge.setState(next);
  await act(async () => {
    for (const cb of [...bridge.stateCbs]) cb(next);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function unmount(): void {
  if (!mounted) return;
  mounted = false;
  act(() => root.unmount());
}

beforeEach(() => {
  useI18nStore.setState({ locale: 'zh' });
  bridge.calls.length = 0;
  bridge.stateCbs.clear();
  bridge.refreshCbs.clear();
  bridge.setState('ready');
  xt.instances.length = 0;
  mounted = false;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  unmount();
  host.remove();
  vi.clearAllMocks();
});

describe('TerminalOverlay 1-RTT 重连恢复', () => {
  it('挂载即 open 远程 PTY 并写入 replay', async () => {
    await mount();
    expect(callsOf('terminal.open')).toHaveLength(1);
    const term = xt.instances[0];
    expect(term).toBeTruthy();
    expect(term!.written.join('')).toContain('replay');
  });

  it('ready → reconnecting → ready 且不触发 onRefresh：重新 open 并 reset 后重放', async () => {
    await mount();
    expect(callsOf('terminal.open')).toHaveLength(1);

    await emitState('reconnecting');
    expect(callsOf('terminal.open')).toHaveLength(1);

    await emitState('ready');
    expect(callsOf('terminal.open')).toHaveLength(2);
    const term = xt.instances[0]!;
    // 回放缓存是全量历史：重连恢复必须先清屏再写，否则历史整段重复。
    expect(term.resets).toBe(1);
    expect(term.written.join('')).toContain('replay');
  });

  it('onState(ready) 与 onRefresh 同 tick 双触发：只重开一次', async () => {
    await mount();
    expect(callsOf('terminal.open')).toHaveLength(1);

    await act(async () => {
      bridge.setState('reconnecting');
      for (const cb of [...bridge.stateCbs]) cb('reconnecting');
      bridge.setState('ready');
      for (const cb of [...bridge.stateCbs]) cb('ready');
      for (const cb of [...bridge.refreshCbs]) cb();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(callsOf('terminal.open')).toHaveLength(2);
    expect(xt.instances[0]!.resets).toBe(1);
  });

  it('关层卸载后连接就绪：不得再 open', async () => {
    await mount();
    expect(callsOf('terminal.open')).toHaveLength(1);

    unmount();
    await flush();
    const before = callsOf('terminal.open').length;

    await emitState('reconnecting');
    await emitState('ready');
    await flush();

    expect(callsOf('terminal.open')).toHaveLength(before);
  });

  it('桌面终端只读视图：重连恢复走 terminal.attach 并重放', async () => {
    await mount();
    const deskBtn = host.querySelector<HTMLButtonElement>(`button[aria-label="${translate('termViewDesktop')}"]`);
    expect(deskBtn).toBeTruthy();

    await act(async () => {
      deskBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    const deskEntry = Array.from(document.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('1234'),
    );
    expect(deskEntry).toBeTruthy();

    await act(async () => {
      deskEntry!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(callsOf('terminal.attach')).toHaveLength(1);

    await emitState('reconnecting');
    await emitState('ready');
    expect(callsOf('terminal.attach')).toHaveLength(2);
    const deskTerm = xt.instances.at(-1)!;
    expect(deskTerm.resets).toBe(1);
    expect(deskTerm.written.join('')).toContain('replay');
  });
});
