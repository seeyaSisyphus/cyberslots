// @vitest-environment jsdom
/**
 * useVoiceInput 状态机回归（评审缺口补齐）：
 *  - 上一轮 stop 后的收尾窗口里仍有未结算文本时，重开录音必须先落框再开新录音；
 *  - finishVoiceInput 在 onStopped 缺席时由 800ms 兜底结算；
 *  - 跨会话复用组件实例时，结算永远写回发起录音的 owner 会话。
 *
 * 真实 STT 客户端/网络不参与：mock voiceClient 的持有器，只暴露可控回调与
 * 调用记录；remoteStore 只提供 settings.stt.provider。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useVoiceInput, type VoiceInputApi } from './useVoiceInput';

type VoiceCallbacks = {
  onReady?: () => void;
  onInterim?: (text: string, sliceType?: number) => void;
  onFinal?: (text: string) => void;
  onError?: (err: Error) => void;
  onVolume?: (level: number) => void;
  onStopped?: () => void;
};

const voice = vi.hoisted(() => ({
  starts: [] as string[],
  events: [] as string[],
  stops: 0,
  aborts: 0,
  callbacks: null as VoiceCallbacks | null,
}));

vi.mock('../store/remoteStore', () => ({
  useRemoteStore: {
    getState: () => ({ settings: { stt: { provider: 'tencent-asr' } } }),
  },
}));

vi.mock('../services/haptics', () => ({
  haptics: {
    impact: () => true,
    selection: () => true,
    notification: () => true,
  },
}));

interface FakeVoiceClient {
  start: (sessionId: string, callbacks: VoiceCallbacks) => Promise<void>;
  stop: () => void;
  abort: () => void;
}

vi.mock('../services/stt/voiceClient', () => {
  class FakeVoiceClientHolder {
    private client: FakeVoiceClient | null = null;

    acquire(): FakeVoiceClient {
      const client: FakeVoiceClient = {
        start: async (sessionId, callbacks) => {
          voice.starts.push(sessionId);
          voice.events.push(`start:${sessionId}`);
          voice.callbacks = callbacks;
        },
        stop: () => {
          voice.stops += 1;
        },
        abort: () => {
          voice.aborts += 1;
        },
      };
      this.client = client;
      return client;
    }

    current(): FakeVoiceClient | null {
      return this.client;
    }

    stop(): void {
      this.client?.stop();
    }

    abort(): void {
      this.client?.abort();
    }

    release(): void {
      this.client = null;
    }
  }

  return {
    VoiceClientHolder: FakeVoiceClientHolder,
    resolveLiveOptions: () => ({ languageCodes: [], customVocabulary: [] }),
  };
});

let bases: Record<string, string> = {};
let commits: Array<{ sessionId: string; next: string; cursor: number }> = [];
let container: HTMLDivElement | null = null;
let root: Root | null = null;
let api: VoiceInputApi | null = null;

function getBaseText(ownerSessionId: string): string {
  return bases[ownerSessionId] ?? '';
}

function commitText(ownerSessionId: string, next: string, cursor: number): void {
  bases[ownerSessionId] = next;
  commits.push({ sessionId: ownerSessionId, next, cursor });
  voice.events.push(`commit:${ownerSessionId}`);
}

function getSelection(): null {
  return null;
}

function Probe({
  sessionId,
  resetOnSessionChange,
}: {
  sessionId: string;
  resetOnSessionChange: boolean;
}): JSX.Element {
  api = useVoiceInput({
    sessionId,
    getBaseText,
    commitText,
    getSelection,
    resetOnSessionChange,
  });
  return <span />;
}

function mount(sessionId: string, resetOnSessionChange = true): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<Probe sessionId={sessionId} resetOnSessionChange={resetOnSessionChange} />);
  });
}

function rerender(sessionId: string, resetOnSessionChange = true): void {
  act(() => {
    root!.render(<Probe sessionId={sessionId} resetOnSessionChange={resetOnSessionChange} />);
  });
}

beforeEach(() => {
  voice.starts.length = 0;
  voice.events.length = 0;
  voice.stops = 0;
  voice.aborts = 0;
  voice.callbacks = null;
  bases = {};
  commits = [];
  api = null;
  vi.useFakeTimers();
});

afterEach(() => {
  if (root) {
    const r = root;
    root = null;
    act(() => r.unmount());
  }
  container?.remove();
  container = null;
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('useVoiceInput', () => {
  it('上一轮收尾冲刷中仍有未结算文本：start 先落框再开新录音', async () => {
    const spoken = '上一段';
    mount('A');
    await act(async () => {
      await api!.startVoiceInput();
    });
    act(() => {
      voice.callbacks!.onFinal?.(spoken);
    });
    act(() => {
      api!.finishVoiceInput();
    });
    // 收尾窗口内：文本还在 refs 里，尚未落框。
    expect(api!.isVoiceBusy()).toBe(true);
    expect(commits).toHaveLength(0);

    await act(async () => {
      await api!.startVoiceInput();
    });

    // 顺序即契约：先把上一轮文本写回归属会话，再启动新录音。
    expect(voice.events).toEqual(['start:A', 'commit:A', 'start:A']);
    expect(commits).toEqual([{ sessionId: 'A', next: spoken, cursor: spoken.length }]);
    expect(bases.A).toBe(spoken);
    expect(voice.starts).toEqual(['A', 'A']);
    expect(api!.sttActive).toBe(true);
    expect(api!.sttFinalText).toBe('');
  });

  it('finishVoiceInput 在 onStopped 缺席时 800ms 兜底结算', async () => {
    const spoken = '兜底文本';
    mount('A');
    await act(async () => {
      await api!.startVoiceInput();
    });
    act(() => {
      voice.callbacks!.onFinal?.(spoken);
    });
    act(() => {
      api!.finishVoiceInput();
    });
    expect(voice.stops).toBe(1);
    expect(commits).toHaveLength(0);

    act(() => {
      vi.advanceTimersByTime(799);
    });
    expect(commits).toHaveLength(0);

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(commits).toEqual([{ sessionId: 'A', next: spoken, cursor: spoken.length }]);
    expect(voice.events).toEqual(['start:A', 'commit:A']);
    expect(api!.isVoiceBusy()).toBe(false);
    expect(api!.sttActive).toBe(false);
  });

  it('跨会话后结算仍写回发起录音的 owner 会话', async () => {
    const spoken = '属于A的话';
    // 常驻面板形态：切会话不触发 reset，录音归属必须锁在 A。
    mount('A', false);
    await act(async () => {
      await api!.startVoiceInput();
    });
    // B 已有自己的草稿：结算若误读当前会话，就会写进 B。
    bases.B = 'B 的草稿';
    rerender('B', false);
    act(() => {
      voice.callbacks!.onFinal?.(spoken);
    });
    act(() => {
      api!.finishVoiceInput();
    });
    act(() => {
      vi.advanceTimersByTime(800);
    });

    expect(commits).toEqual([{ sessionId: 'A', next: spoken, cursor: spoken.length }]);
    expect(bases.A).toBe(spoken);
    expect(bases.B).toBe('B 的草稿');
    // 没有因为切到 B 就另起一次 B 的录音。
    expect(voice.starts).toEqual(['A']);
    expect(voice.events).toEqual(['start:A', 'commit:A']);
  });
});
