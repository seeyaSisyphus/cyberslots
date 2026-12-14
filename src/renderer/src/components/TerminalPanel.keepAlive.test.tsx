// @vitest-environment jsdom
/**
 * 对抗单测：TerminalPanel 纯内存滚动保活（onScroll 跟踪、卸载重挂恢复、hidden 切回恢复、会话清理）。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppSettings } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import {
  disposeRightPanelSession,
  getTerminalScrollMemory,
  peekSessionMemory,
  resetAllRightPanelMemoryForTest,
} from '../store/rightPanelMemoryStore';

interface MockTerminalInstance {
  cols: number;
  rows: number;
  element: HTMLElement | null;
  options: Record<string, unknown>;
  buffer: { active: { baseY: number; viewportY: number } };
  open: (host: HTMLElement) => void;
  write: (data: string, cb?: () => void) => void;
  onData: (cb: (data: string) => void) => { dispose: () => void };
  onScroll: (cb: () => void) => { dispose: () => void };
  onResize: (cb: () => void) => { dispose: () => void };
  onSelectionChange: (cb: () => void) => { dispose: () => void };
  registerLinkProvider: (p: unknown) => { dispose: () => void };
  attachCustomKeyEventHandler: (fn: unknown) => void;
  hasSelection: () => boolean;
  getSelection: () => string;
  getSelectionPosition: () => undefined;
  clearSelection: () => void;
  paste: (s: string) => void;
  focus: ReturnType<typeof vi.fn>;
  resize: (c: number, r: number) => void;
  scrollToBottom: () => void;
  scrollToLine: (line: number) => void;
  dispose: () => void;
  triggerScroll: (baseY: number, viewportY: number) => void;
}

const instances: MockTerminalInstance[] = [];

vi.mock('@xterm/xterm', () => {
  class MockTerminal implements MockTerminalInstance {
    cols = 80;
    rows = 24;
    element: HTMLElement | null = null;
    options: Record<string, unknown> = {};
    buffer = { active: { baseY: 100, viewportY: 100 } };
    private scrollCbs = new Set<() => void>();
    scrollToBottom = vi.fn(() => {
      this.buffer.active.viewportY = this.buffer.active.baseY;
    });
    scrollToLine = vi.fn((line: number) => {
      this.buffer.active.viewportY = line;
    });
    constructor() {
      instances.push(this);
    }
    open(host: HTMLElement): void {
      const el = document.createElement('div');
      el.className = 'xterm';
      host.appendChild(el);
      this.element = el;
    }
    write(_data: string, cb?: () => void): void {
      cb?.();
    }
    onData(): { dispose: () => void } {
      return { dispose: () => undefined };
    }
    onScroll(cb: () => void): { dispose: () => void } {
      this.scrollCbs.add(cb);
      return { dispose: () => this.scrollCbs.delete(cb) };
    }
    onResize(): { dispose: () => void } {
      return { dispose: () => undefined };
    }
    onSelectionChange(): { dispose: () => void } {
      return { dispose: () => undefined };
    }
    registerLinkProvider(): { dispose: () => void } {
      return { dispose: () => undefined };
    }
    attachCustomKeyEventHandler(): void {}
    hasSelection(): boolean {
      return false;
    }
    getSelection(): string {
      return '';
    }
    getSelectionPosition(): undefined {
      return undefined;
    }
    clearSelection(): void {}
    paste(): void {}
    focus = vi.fn();
    resize(c: number, r: number): void {
      this.cols = c;
      this.rows = r;
    }
    dispose(): void {}
    triggerScroll(baseY: number, viewportY: number): void {
      this.buffer.active.baseY = baseY;
      this.buffer.active.viewportY = viewportY;
      for (const cb of this.scrollCbs) cb();
    }
  }
  return { Terminal: MockTerminal };
});

vi.mock('@xterm/xterm/css/xterm.css', () => ({}));

import TerminalPanel from './TerminalPanel';

const roots: Root[] = [];
const SID = 's-term-keep';
const TID = 'term-1';

async function flushUi(ms = 25): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, ms));
  });
}

describe('TerminalPanel 滚动偏移纯内存保活与恢复', () => {
  const initial = useChatStore.getState();

  beforeEach(() => {
    instances.length = 0;
    resetAllRightPanelMemoryForTest();
    localStorage.clear();
    sessionStorage.clear();
    useChatStore.setState({ settings: { language: 'zh', theme: 'light' } as unknown as AppSettings });
    window.cyberslots = {
      ...window.cyberslots,
      terminalCreate: vi.fn(async () => 'line1\nline2\n'),
      terminalInput: vi.fn(async () => undefined),
      terminalResize: vi.fn(async () => undefined),
      onTerminalData: vi.fn(() => () => undefined),
    } as never;
  });

  afterEach(async () => {
    for (const r of roots.splice(0)) {
      await act(async () => {
        r.unmount();
      });
    }
    document.body.innerHTML = '';
    resetAllRightPanelMemoryForTest();
    useChatStore.setState({ settings: initial.settings });
    vi.restoreAllMocks();
  });

  it('上滑行偏移写入 Tier A terminalById，卸载重挂与 hidden 取消隐藏均恢复到同一行偏移', async () => {
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(<TerminalPanel sessionId={SID} termId={TID} cwd="/repo" width={500} hidden={false} />);
    });
    await flushUi();

    const firstInst = instances[0]!;
    expect(firstInst).toBeDefined();

    // 用户上滑距底部 18 行
    await act(async () => {
      firstInst.triggerScroll(120, 102);
    });
    expect(getTerminalScrollMemory(SID, TID)).toEqual({ atBottom: false, offsetFromBottomRows: 18 });

    // hidden 切换再恢复时重新按 offsetFromBottomRows 对齐
    await act(async () => {
      root.render(<TerminalPanel sessionId={SID} termId={TID} cwd="/repo" width={500} hidden={true} />);
    });
    await act(async () => {
      root.render(<TerminalPanel sessionId={SID} termId={TID} cwd="/repo" width={500} hidden={false} />);
    });
    await flushUi();
    expect(firstInst.scrollToLine).toHaveBeenCalledWith(102);

    // 卸载重挂新实例（模拟 RightDock 折叠再展开或会话切回）
    await act(async () => {
      root.unmount();
    });
    roots.length = 0;

    const host2 = document.createElement('div');
    document.body.appendChild(host2);
    const root2 = createRoot(host2);
    roots.push(root2);
    await act(async () => {
      root2.render(<TerminalPanel sessionId={SID} termId={TID} cwd="/repo" width={500} hidden={false} />);
    });
    await flushUi();

    const secondInst = instances[1]!;
    expect(secondInst.scrollToLine).toHaveBeenCalledWith(82); // 100 - 18 = 82
    expect(setItemSpy).not.toHaveBeenCalled();

    // 删除会话后清空全部终端内存记录
    disposeRightPanelSession(SID, { tombstone: true });
    expect(peekSessionMemory(SID)).toBeNull();
    expect(getTerminalScrollMemory(SID, TID)).toBeNull();
  });

  it('隐藏挂载不抢焦点、输入框持焦时不抢焦点，且 terminalCreate pending 数据严格保序合入', async () => {
    const writes: string[] = [];
    let emitDataCb: ((p: { id: string; data: string }) => void) | null = null;
    let resolveCreate!: (replay: string) => void;
    const createPromise = new Promise<string>((r) => {
      resolveCreate = r;
    });
    window.cyberslots = {
      ...window.cyberslots,
      terminalCreate: vi.fn((id: string) => (id === TID ? createPromise : Promise.resolve(''))),
      onTerminalData: vi.fn((cb: (p: { id: string; data: string }) => void) => {
        emitDataCb = cb;
        return () => undefined;
      }),
    } as never;

    const composer = document.createElement('textarea');
    document.body.appendChild(composer);
    composer.focus();

    const hostHidden = document.createElement('div');
    document.body.appendChild(hostHidden);
    const rHidden = createRoot(hostHidden);
    roots.push(rHidden);

    await act(async () => {
      rHidden.render(<TerminalPanel sessionId={SID} termId="t-hid" cwd="/repo" width={500} hidden={true} />);
    });
    await flushUi();
    expect(instances[0]!.focus).not.toHaveBeenCalled();

    const origProto = instances[0]!.constructor.prototype;
    const origWrite = origProto.write;
    origProto.write = function (this: MockTerminalInstance, data: string, cb?: () => void) {
      if (data) writes.push(data);
      return origWrite.call(this, data, cb);
    };

    try {
      const hostVis = document.createElement('div');
      document.body.appendChild(hostVis);
      const rVis = createRoot(hostVis);
      roots.push(rVis);

      await act(async () => {
        rVis.render(<TerminalPanel sessionId={SID} termId={TID} cwd="/repo" width={500} hidden={false} />);
      });
      expect(instances[1]!.focus).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(composer);

      await act(async () => {
        emitDataCb?.({ id: TID, data: 'live-pending;' });
      });
      expect(writes).toEqual([]);

      await act(async () => {
        resolveCreate('replay-history;');
        await Promise.resolve();
      });
      await flushUi();
      await act(async () => {
        emitDataCb?.({ id: TID, data: 'after-live;' });
      });

      expect(writes).toEqual(['replay-history;', 'live-pending;', 'after-live;']);
    } finally {
      origProto.write = origWrite;
    }
  });
});
