/**
 * @vitest-environment jsdom
 *
 * 手机端语音输入（STT）交互回归：
 * 1. 语音输入时内容不实时回显到输入框，仅在结束时才回显；
 * 2. 点击发送时若未结束语音输入，自动结束语音输入并回显后发送；
 * 3. 输入框放大后（ExpandedInputSheet）内部也有语音输入按钮，支持录音与直接发送。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import type { STTClientCallbacks } from '../services/stt/STTClient';

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub;
Element.prototype.scrollTo = (): void => undefined;

let latestCallbacks: STTClientCallbacks | null = null;
const mockStart = vi.fn((_sessionId: string, cb: STTClientCallbacks) => {
  latestCallbacks = cb;
  cb.onReady?.();
  return Promise.resolve();
});
const mockStop = vi.fn(() => {
  latestCallbacks = null;
});
const mockAbort = vi.fn(() => {
  latestCallbacks = null;
});

vi.mock('../services/stt/STTClient', () => {
  class MockSTTClient {
    start = mockStart;
    stop = mockStop;
    abort = mockAbort;
  }
  return { STTClient: MockSTTClient };
});

vi.mock('../rpc/client', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../rpc/client')>();
  const impl = (): Promise<Record<string, never>> => Promise.resolve({});
  class RpcClientMock {
    call = vi.fn(impl);
    onEvent(): () => void { return () => undefined; }
    onState(): () => void { return () => undefined; }
    onRefresh(): () => void { return () => undefined; }
  }
  return { ...orig, RpcClient: RpcClientMock };
});

import SessionPage from './SessionPage';
import { useRemoteStore, client } from '../store/remoteStore';
import { useI18nStore } from '../i18n';

const callMock = vi.spyOn(client, 'call');
const now = 1_700_000_000_000;

function seedSession(id: string): void {
  useRemoteStore.setState({
    sessions: [
      { id, title: '测试会话', engine: 'codex', status: 'idle', cwd: 'D:/proj', updatedAt: now, createdAt: now } as never,
    ],
    settings: {
      stt: {
        enabled: true,
        tencentAsr: {
          secretId: 'test-id',
          secretKey: 'test-key',
          appId: '123456',
        },
      },
    } as never,
  });
  callMock.mockImplementation((method: string) => {
    if (method === 'session.getMeta') {
      return Promise.resolve({ id, title: '测试会话', engine: 'codex', status: 'idle', cwd: 'D:/proj', modelId: 'gpt-5', createdAt: now, updatedAt: now });
    }
    if (method === 'session.getRuntime') {
      return Promise.resolve({
        models: { current: 'gpt-5', available: ['gpt-5'] },
        modes: { current: 'default', available: ['default'], planMode: false },
      });
    }
    if (method === 'session.getMessagesTail') {
      return Promise.resolve({ total: 0, items: [] });
    }
    if (method === 'session.getMessages') {
      return Promise.resolve({ total: 0, items: [] });
    }
    if (method === 'session.send') {
      return Promise.resolve({ accepted: true, messageId: 'm-1' });
    }
    return Promise.resolve({});
  });
}

function typeIntoTextarea(el: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('SessionPage 语音输入交互', () => {
  beforeEach(() => {
    useI18nStore.getState().setLocale('zh');
    useRemoteStore.setState({
      connState: 'ready',
      sessionsLoaded: true,
      sessions: [],
      digests: {},
      approvals: [],
      settings: undefined,
      toast: null,
      queues: {},
      messagesInvalidated: {},
      streamBySession: {},
      dispatching: {},
      runtimeBySession: {},
    });
    callMock.mockClear();
    mockStart.mockClear();
    mockStop.mockClear();
    mockAbort.mockClear();
    latestCallbacks = null;
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('语音输入期间不回显输入框，结束时才回显完整内容', async () => {
    seedSession('s-voice-1');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<SessionPage sessionId="s-voice-1" />);
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 40)); });

      const textarea = document.querySelector('textarea')!;
      expect(textarea.value).toBe('');

      // 找到语音输入麦克风按钮
      const micButton = Array.from(document.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-label') === '语音输入',
      )!;
      expect(micButton).toBeTruthy();

      // 点击开始录音
      await act(async () => {
        micButton.click();
      });
      expect(mockStart).toHaveBeenCalled();

      // 模拟第一句识别 interim -> final
      await act(async () => {
        latestCallbacks?.onInterim?.('帮我写一个');
      });
      // 检查输入框：绝不应有文字
      expect(textarea.value).toBe('');

      await act(async () => {
        latestCallbacks?.onFinal?.('帮我写一个函数');
      });
      // 第一句 final 之后，输入框依然保持为空！
      expect(textarea.value).toBe('');

      // 模拟第二句 interim
      await act(async () => {
        latestCallbacks?.onInterim?.('用TS');
      });
      expect(textarea.value).toBe('');

      // 点击停止录音
      const stopButton = Array.from(document.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-label') === '点击停止录音',
      )!;
      await act(async () => {
        stopButton.click();
      });

      // 结束录音后，完整内容回显到输入框
      expect(textarea.value).toBe('帮我写一个函数 用TS');
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('点击发送时若未结束语音输入，自动结束语音输入并回显后发送', async () => {
    seedSession('s-voice-send');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<SessionPage sessionId="s-voice-send" />);
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 40)); });

      const textarea = document.querySelector('textarea')!;
      // 先在输入框手动敲入一段前缀文字
      await act(async () => {
        typeIntoTextarea(textarea, '代码审查：');
      });

      // 开始录音
      const micButton = Array.from(document.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-label') === '语音输入',
      )!;
      await act(async () => {
        micButton.click();
      });

      // 产生语音转写
      await act(async () => {
        latestCallbacks?.onFinal?.('检查内存泄露');
        latestCallbacks?.onInterim?.('并优化');
      });

      // 录音未手动停止，直接点击发送
      const sendButton = Array.from(document.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-label') === '发送',
      )!;
      expect(sendButton).toBeTruthy();
      expect(sendButton?.hasAttribute('disabled')).toBe(false);

      await act(async () => {
        sendButton.click();
      });

      // 验证 session.send 被调用，且内容包含了前缀 + 录音全部内容
      const sendCall = callMock.mock.calls.find(([method]) => method === 'session.send');
      expect(sendCall).toBeTruthy();
      expect(sendCall?.[1]).toMatchObject({
        sessionId: 's-voice-send',
        text: '代码审查： 检查内存泄露 并优化',
      });
      expect(mockStop).toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('输入框放大后内部有语音输入按钮，支持在放大框内录音并发送', async () => {
    seedSession('s-voice-expand');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<SessionPage sessionId="s-voice-expand" />);
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 40)); });

      // 打开 ＋ 菜单
      const moreButton = Array.from(document.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-label') === '会话选项',
      )!;
      await act(async () => { moreButton.click(); });

      // 点击放大输入框
      const expandButton = Array.from(document.querySelectorAll('button')).find(
        (b) => b.textContent?.includes('放大输入框'),
      )!;
      await act(async () => { expandButton.click(); });
      await act(async () => { await new Promise((r) => setTimeout(r, 260)); });

      // 此时有两个 textarea，第二个是放大输入框里的
      const textareas = Array.from(document.querySelectorAll('textarea'));
      expect(textareas.length).toBe(2);
      const expandedTextarea = textareas[1]!;

      // 放大输入框内必须有语音输入按钮
      const voiceButtons = Array.from(document.querySelectorAll('button')).filter(
        (b) => b.getAttribute('aria-label') === '语音输入',
      );
      // 主界面与放大输入框各有一个（或者至少放大输入框内有）
      expect(voiceButtons.length).toBeGreaterThanOrEqual(1);
      const expandedVoiceButton = voiceButtons[voiceButtons.length - 1]!;

      // 在放大输入框中点击语音输入
      await act(async () => {
        expandedVoiceButton.click();
      });
      expect(mockStart).toHaveBeenCalled();

      // 模拟转写
      await act(async () => {
        latestCallbacks?.onFinal?.('在大输入框中语音输入一段话');
      });
      // 放大输入框此时也不应有文字回显
      expect(expandedTextarea.value).toBe('');

      // 直接点击放大输入框内的发送按钮
      const sendButtons = Array.from(document.querySelectorAll('button')).filter(
        (b) => b.textContent?.trim() === '发送',
      );
      const expandedSendButton = sendButtons[sendButtons.length - 1]!;
      expect(expandedSendButton).toBeTruthy();
      expect(expandedSendButton.hasAttribute('disabled')).toBe(false);

      await act(async () => {
        expandedSendButton.click();
      });

      // 验证成功发送
      const sendCall = callMock.mock.calls.find(([method]) => method === 'session.send');
      expect(sendCall).toBeTruthy();
      expect(sendCall?.[1]).toMatchObject({
        sessionId: 's-voice-expand',
        text: '在大输入框中语音输入一段话',
      });
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('语音输入结果按用户光标位置插入，而非一律追加到末尾', async () => {
    seedSession('s-voice-cursor');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<SessionPage sessionId="s-voice-cursor" />);
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 40)); });

      const textarea = document.querySelector('textarea')!;
      // 输入文字 "你好世界"
      await act(async () => {
        typeIntoTextarea(textarea, '你好世界');
      });
      expect(textarea.value).toBe('你好世界');

      // 用户将光标停留在 "你好" 与 "世界" 中间 (index 2)
      await act(async () => {
        textarea.setSelectionRange(2, 2);
        textarea.dispatchEvent(new Event('select', { bubbles: true }));
      });

      // 点击开始录音
      const micButton = Array.from(document.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-label') === '语音输入',
      )!;
      await act(async () => {
        micButton.click();
      });
      expect(mockStart).toHaveBeenCalled();

      // 模拟语音输入 "美丽漂亮的"
      await act(async () => {
        latestCallbacks?.onFinal?.('美丽漂亮的');
      });

      // 点击停止录音
      const stopButton = Array.from(document.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-label') === '点击停止录音',
      )!;
      await act(async () => {
        stopButton.click();
      });

      // 验证结果插入到了光标位置："你好美丽漂亮的世界" 而非末尾追加 "你好世界 美丽漂亮的"
      expect(textarea.value).toBe('你好美丽漂亮的世界');
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('选区范围会被语音输入内容精准替换', async () => {
    seedSession('s-voice-replace');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<SessionPage sessionId="s-voice-replace" />);
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 40)); });

      const textarea = document.querySelector('textarea')!;
      // 输入文字 "你好错误世界"
      await act(async () => {
        typeIntoTextarea(textarea, '你好错误世界');
      });
      expect(textarea.value).toBe('你好错误世界');

      // 用户选中 "错误" 两个字 (index 2 到 4)
      await act(async () => {
        textarea.setSelectionRange(2, 4);
        textarea.dispatchEvent(new Event('select', { bubbles: true }));
      });

      // 点击开始录音
      const micButton = Array.from(document.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-label') === '语音输入',
      )!;
      await act(async () => {
        micButton.click();
      });

      // 语音输入 "美丽"
      await act(async () => {
        latestCallbacks?.onFinal?.('美丽');
      });

      // 点击停止录音
      const stopButton = Array.from(document.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-label') === '点击停止录音',
      )!;
      await act(async () => {
        stopButton.click();
      });

      // 验证选中的 "错误" 被精准替换为 "美丽"
      expect(textarea.value).toBe('你好美丽世界');
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
