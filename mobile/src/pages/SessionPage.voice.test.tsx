/**
 * @vitest-environment jsdom
 *
 * 手机端语音输入（STT）交互回归：
 * 1. 语音输入时内容不实时回显到输入框，仅在结束时才回显；
 * 2. 点击发送时若未结束语音输入，自动结束语音输入并回显后发送；
 * 3. 输入框原地上浮放大后沿用底栏语音输入与发送按钮，支持单实例录音、直接发送并自动收起。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import type { STTClientCallbacks } from '../services/stt/STTClient';



let latestCallbacks: STTClientCallbacks | null = null;
/** true 时 mockStop 不自动结束冲刷窗口，由测试手动驱动迟到的 onFinal/onStopped。 */
let stopHoldWindow = false;
const mockStart = vi.fn((_sessionId: string, cb: STTClientCallbacks) => {
  latestCallbacks = cb;
  cb.onReady?.();
  return Promise.resolve();
});
const mockStop = vi.fn(() => {
  if (stopHoldWindow) return; // 保持收尾冲刷窗口打开
  const cb = latestCallbacks;
  latestCallbacks = null;
  cb?.onStopped?.();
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

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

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
    stopHoldWindow = false;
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

  it('输入框原地上浮放大后沿用底栏语音与发送按钮，支持录音直发并自动收起', async () => {
    seedSession('s-voice-expand');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<SessionPage sessionId="s-voice-expand" />);
      });
      await act(async () => {
        const { promise, resolve } = Promise.withResolvers<void>();
        setTimeout(resolve, 40);
        await promise;
      });

      const beforeTextarea = document.querySelector('textarea')!;
      const moreButton = Array.from(document.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-label') === '会话选项',
      )!;
      await act(async () => { moreButton.click(); });

      const expandButton = Array.from(document.querySelectorAll('button')).find(
        (b) => b.textContent?.includes('放大输入框'),
      )!;
      await act(async () => { expandButton.click(); });

      // 原地上浮复用同一个单实例 textarea，不挂载第二份弹窗编辑器
      expect(document.querySelector('[data-composer-expanded="1"]')).not.toBeNull();
      const textareas = Array.from(document.querySelectorAll('textarea'));
      expect(textareas.length).toBe(1);
      expect(textareas[0]).toBe(beforeTextarea);

      // 底栏语音输入按钮原位可用
      const voiceButton = Array.from(document.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-label') === '语音输入',
      )!;
      expect(voiceButton).toBeTruthy();
      await act(async () => {
        voiceButton.click();
      });
      expect(mockStart).toHaveBeenCalled();

      await act(async () => {
        latestCallbacks?.onFinal?.('在大输入框中语音输入一段话');
      });
      expect(beforeTextarea.value).toBe('');

      // 点击原底栏发送按钮：自动收敛语音、发送并复位原地上浮态
      const sendButton = Array.from(document.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-label') === '发送',
      )!;
      expect(sendButton).toBeTruthy();
      expect(sendButton.hasAttribute('disabled')).toBe(false);

      await act(async () => {
        sendButton.click();
      });

      const sendCall = callMock.mock.calls.find(([method]) => method === 'session.send');
      expect(sendCall).toBeTruthy();
      expect(sendCall?.[1]).toMatchObject({
        sessionId: 's-voice-expand',
        text: '在大输入框中语音输入一段话',
      });
      expect(document.querySelector('[data-composer-expanded="1"]')).toBeNull();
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

  it('收尾冲刷窗口内迟到的 final 一并结算落框，句尾不丢字', async () => {
    seedSession('s-voice-flush');
    stopHoldWindow = true; // 保持冲刷窗口打开，手动驱动迟到的服务端回冲
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<SessionPage sessionId="s-voice-flush" />);
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 40)); });

      const textarea = document.querySelector('textarea')!;
      const micButton = Array.from(document.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-label') === '语音输入',
      )!;
      await act(async () => {
        micButton.click();
      });

      await act(async () => {
        latestCallbacks?.onInterim?.('帮我写一个', 1);
      });
      expect(textarea.value).toBe('');

      // 点击停止：进入收尾冲刷窗口，文本暂不落框但也不封 epoch
      const stopButton = Array.from(document.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-label') === '点击停止录音',
      )!;
      await act(async () => {
        stopButton.click();
      });
      expect(mockStop).toHaveBeenCalled();

      // 服务端在冲刷窗口内回冲当前分句的稳态结果（含 interim 未覆盖的句尾）
      await act(async () => {
        latestCallbacks?.onFinal?.('帮我写一个函数。');
      });
      // 冲刷结束：一次性结算
      await act(async () => {
        latestCallbacks?.onStopped?.();
      });

      expect(textarea.value).toBe('帮我写一个函数。');
    } finally {
      stopHoldWindow = false;
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('新分句开始但未收到上一分句 final 时提升结算，整句不蒸发', async () => {
    seedSession('s-voice-promote');
    stopHoldWindow = true;
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<SessionPage sessionId="s-voice-promote" />);
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 40)); });

      const textarea = document.querySelector('textarea')!;
      const micButton = Array.from(document.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-label') === '语音输入',
      )!;
      await act(async () => {
        micButton.click();
      });

      // 第一句只有 interim，final（slice_type=2）因网络/服务端原因从未到达；
      // 第二句以 slice_type=0 开始 —— 旧实现这里会直接替换 interim 吞掉第一句
      await act(async () => {
        latestCallbacks?.onInterim?.('第一句话', 1);
      });
      await act(async () => {
        latestCallbacks?.onInterim?.('第二句话开始了', 0);
      });

      const stopButton = Array.from(document.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-label') === '点击停止录音',
      )!;
      await act(async () => {
        stopButton.click();
      });
      await act(async () => {
        latestCallbacks?.onStopped?.();
      });

      expect(textarea.value).toBe('第一句话 第二句话开始了');
    } finally {
      stopHoldWindow = false;
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('提升结算后服务端迟到的同句 final 被去重，不产生双份文本', async () => {
    seedSession('s-voice-dedupe');
    stopHoldWindow = true;
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<SessionPage sessionId="s-voice-dedupe" />);
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 40)); });

      const textarea = document.querySelector('textarea')!;
      const micButton = Array.from(document.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-label') === '语音输入',
      )!;
      await act(async () => {
        micButton.click();
      });

      await act(async () => {
        latestCallbacks?.onInterim?.('第一句话', 1);
      });
      // 新分句开始 → 「第一句话」被提升结算
      await act(async () => {
        latestCallbacks?.onInterim?.('第二句', 0);
      });
      // 服务端迟到的 final 此时才到（带句末标点）——必须去重而非再追加一份
      await act(async () => {
        latestCallbacks?.onFinal?.('第一句话。');
      });

      const stopButton = Array.from(document.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-label') === '点击停止录音',
      )!;
      await act(async () => {
        stopButton.click();
      });
      await act(async () => {
        latestCallbacks?.onStopped?.();
      });

      expect(textarea.value).toBe('第一句话 第二句');
    } finally {
      stopHoldWindow = false;
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('收尾冲刷窗口内立即重开录音：上一轮文本先同步结算落框，互不丢失', async () => {
    seedSession('s-voice-restart');
    stopHoldWindow = true;
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<SessionPage sessionId="s-voice-restart" />);
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 40)); });

      const textarea = document.querySelector('textarea')!;
      const findByLabel = (label: string): HTMLButtonElement =>
        Array.from(document.querySelectorAll('button')).find(
          (b) => b.getAttribute('aria-label') === label,
        )! as HTMLButtonElement;

      // 第一轮录音
      await act(async () => {
        findByLabel('语音输入').click();
      });
      await act(async () => {
        latestCallbacks?.onFinal?.('第一轮内容');
      });
      // 停止（冲刷窗口保持打开，模拟服务端回冲未到）
      await act(async () => {
        findByLabel('点击停止录音').click();
      });
      expect(textarea.value).toBe(''); // 尚未结算

      // 冲刷中再点红色按钮 = 立即结算落框
      await act(async () => {
        findByLabel('点击停止录音').click();
      });
      expect(textarea.value).toBe('第一轮内容');

      // 按钮已回到麦克风态，用户立即重开第二轮录音
      await act(async () => {
        findByLabel('语音输入').click();
      });
      expect(mockStart).toHaveBeenCalledTimes(2);

      // 第二轮录音正常识别并结算
      await act(async () => {
        latestCallbacks?.onInterim?.('第二轮', 1);
      });
      await act(async () => {
        findByLabel('点击停止录音').click();
      });
      await act(async () => {
        latestCallbacks?.onStopped?.();
      });

      expect(textarea.value).toBe('第一轮内容 第二轮');
    } finally {
      stopHoldWindow = false;
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('同一页面内切换会话后，语音结算必须落到当前会话输入框（不得串写到上一会话）', async () => {
    // 现场：App.tsx 以 key={route.page} 渲染，session→session 不重挂组件实例；
    // 会话切换后若语音结算仍写旧会话草稿，当前输入框就会空着（用户报「文字没了」）。
    seedSession('s-switch-A');
    useRemoteStore.setState({
      sessions: [
        { id: 's-switch-A', title: '会话A', engine: 'codex', status: 'idle', cwd: 'D:/proj', updatedAt: now, createdAt: now } as never,
        { id: 's-switch-B', title: '会话B', engine: 'codex', status: 'idle', cwd: 'D:/proj', updatedAt: now, createdAt: now } as never,
      ],
      drafts: {},
    });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<SessionPage sessionId="s-switch-A" />);
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 40)); });

      // 同页切到会话 B：组件实例复用，仅 sessionId prop 变化
      await act(async () => {
        root.render(<SessionPage sessionId="s-switch-B" />);
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 40)); });

      const textarea = document.querySelector('textarea')!;
      const find = (label: string): HTMLButtonElement =>
        Array.from(document.querySelectorAll('button')).find(
          (b) => b.getAttribute('aria-label') === label,
        )! as HTMLButtonElement;

      await act(async () => {
        find('语音输入').click();
      });
      await act(async () => {
        latestCallbacks?.onInterim?.('切换会话后的识别文本', 1);
      });
      await act(async () => {
        find('点击停止录音').click();
      });
      await act(async () => {
        latestCallbacks?.onStopped?.();
      });

      // 识别结果必须落在当前会话（B）的草稿与输入框
      expect(textarea.value).toBe('切换会话后的识别文本');
      expect(useRemoteStore.getState().drafts['s-switch-B']).toBe('切换会话后的识别文本');
      // 不得串写到上一会话（A）的草稿
      expect(useRemoteStore.getState().drafts['s-switch-A'] ?? '').toBe('');
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('设置关闭语音输入（stt.enabled=false）时不展示麦克风按钮，开启后才展示', async () => {
    seedSession('s-voice-disabled');
    useRemoteStore.setState({
      settings: { stt: { enabled: false, provider: 'tencent-asr', languageCodes: [], customVocabulary: [] } } as never,
    });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<SessionPage sessionId="s-voice-disabled" />);
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 30)); });

      const micOff = Array.from(document.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-label') === '语音输入',
      );
      expect(micOff).toBeUndefined();

      await act(async () => {
        useRemoteStore.setState({
          settings: { stt: { enabled: true, provider: 'tencent-asr', languageCodes: [], customVocabulary: [] } } as never,
        });
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 30)); });

      const micOn = Array.from(document.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-label') === '语音输入',
      );
      expect(micOn).toBeTruthy();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
