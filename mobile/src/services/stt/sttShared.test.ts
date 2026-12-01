/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const clientMock = vi.hoisted(() => {
  const listeners = new Set<(s: string) => void>();
  return {
    state: 'ready' as string,
    connected: true,
    isConnected: () => clientMock.connected,
    ensureForegroundConnection: vi.fn(),
    onState: vi.fn((cb: (s: string) => void) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    }),
    emitState(next: string, connected = next === 'ready') {
      clientMock.state = next;
      clientMock.connected = connected;
      for (const cb of [...listeners]) cb(next);
    },
    listenerCount: () => listeners.size,
  };
});

vi.mock('../../store/remoteStore', () => ({
  client: clientMock,
}));

import { useI18nStore } from '../../i18n';
import { safeDispatch, sttL, waitRpcReady } from './sttShared';

describe('sttShared', () => {
  let prevLocale: 'zh' | 'en';

  beforeEach(() => {
    prevLocale = useI18nStore.getState().locale;
    clientMock.state = 'ready';
    clientMock.connected = true;
    clientMock.ensureForegroundConnection.mockClear();
    clientMock.onState.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    useI18nStore.setState({ locale: prevLocale });
  });

  it('sttL 每次调用动态读取当前 store 语言，不锁死初始值', () => {
    useI18nStore.setState({ locale: 'zh' });
    expect(sttL('连接中断', 'Connection lost')).toBe('连接中断');

    useI18nStore.setState({ locale: 'en' });
    expect(sttL('连接中断', 'Connection lost')).toBe('Connection lost');
  });

  it('waitRpcReady 在已就绪时秒回；断连重连就绪后 resolve 并解绑监听', async () => {
    await expect(waitRpcReady(500)).resolves.toBeUndefined();
    expect(clientMock.ensureForegroundConnection).not.toHaveBeenCalled();

    clientMock.state = 'reconnecting';
    clientMock.connected = false;
    const waiting = waitRpcReady(5_000);
    expect(clientMock.ensureForegroundConnection).toHaveBeenCalledTimes(1);
    expect(clientMock.listenerCount()).toBe(1);

    clientMock.emitState('ready', true);
    await expect(waiting).resolves.toBeUndefined();
    expect(clientMock.listenerCount()).toBe(0);
  });

  it('waitRpcReady 超时时按当前语言抛出错误并清理监听器', async () => {
    vi.useFakeTimers();
    clientMock.state = 'disconnected';
    clientMock.connected = false;
    useI18nStore.setState({ locale: 'en' });

    const waiting = waitRpcReady(1_000);
    const assertion = expect(waiting).rejects.toThrow(
      'Connection to desktop is not restored yet; please retry shortly',
    );
    await vi.advanceTimersByTimeAsync(1_000);
    await assertion;
    expect(clientMock.listenerCount()).toBe(0);
  });

  it('safeDispatch 隔离组件回调异常并记录 warn', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const ok = vi.fn();
    safeDispatch('stt', ok);
    expect(ok).toHaveBeenCalledTimes(1);

    expect(() =>
      safeDispatch('stt-vertex', () => {
        throw new Error('ui boom');
      }),
    ).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('[stt-vertex]');
  });
});
