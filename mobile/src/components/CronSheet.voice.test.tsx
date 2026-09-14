/**
 * @vitest-environment jsdom
 *
 * 手机端创建定时任务输入框语音输入（STT）回归测试：
 * 1. 表单中正确展示麦克风语音输入按钮；
 * 2. 点击麦克风开始录音，就地变形为停止方块，上方浮现 VoiceInputOverlay；
 * 3. 实时转写文字并在停止录音后精准写回 Prompt 输入框；
 * 4. 录音中直接点击「保存」按钮，自动收录转写文本并提交。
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

vi.mock('../rpc/client', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../rpc/client')>();
  const impl = (method: string): Promise<unknown> => {
    if (method === 'engine.listAvailable') {
      return Promise.resolve([{ id: 'codex', label: 'Codex', available: true }]);
    }
    if (method === 'engine.settingsCatalog') {
      return Promise.resolve({ codex: { models: [] } });
    }
    if (method === 'workspace.list') {
      return Promise.resolve([]);
    }
    return Promise.resolve({});
  };
  class RpcClientMock {
    call = vi.fn(impl);
    onEvent(): () => void { return () => undefined; }
    onState(): () => void { return () => undefined; }
    onRefresh(): () => void { return () => undefined; }
  }
  return { ...orig, RpcClient: RpcClientMock };
});

function setNativeValue(element: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const valueSetter = Object.getOwnPropertyDescriptor(element, 'value')?.set;
  const prototype = Object.getPrototypeOf(element);
  const prototypeValueSetter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
  if (prototypeValueSetter && valueSetter !== prototypeValueSetter) {
    prototypeValueSetter.call(element, value);
  } else if (valueSetter) {
    valueSetter.call(element, value);
  } else {
    element.value = value;
  }
  element.dispatchEvent(new Event('input', { bubbles: true }));
  element.dispatchEvent(new Event('change', { bubbles: true }));
}

import CronSheet from './CronSheet';
import { useRemoteStore, client } from '../store/remoteStore';
import { useI18nStore } from '../i18n';

describe('CronSheet 定时任务创建输入框语音输入', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    latestCallbacks = null;
    vi.clearAllMocks();

    useRemoteStore.setState({
      sessions: [
        { id: 'sess-1', title: '测试会话', engine: 'codex', status: 'idle', cwd: 'D:/proj', updatedAt: Date.now(), createdAt: Date.now() } as never,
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
      crons: [],
    });

    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    host.remove();
  });

  it('新建定时任务时 Prompt 输入框显示语音输入按钮，点击后开始录音并展示 VoiceInputOverlay', async () => {
    const root = createRoot(host);

    await act(async () => {
      root.render(<CronSheet open={true} onClose={() => undefined} initialCreate={true} />);
    });

    // 查找语音输入按钮
    const micBtn = host.querySelector('button[aria-label="语音输入"]') as HTMLButtonElement | null;
    expect(micBtn).not.toBeNull();

    // 点击麦克风按钮开始录音
    await act(async () => {
      micBtn?.click();
    });

    expect(mockStart).toHaveBeenCalled();
    // 麦克风变为停止按钮
    const stopBtn = host.querySelector('button[aria-label="点击停止录音"]') as HTMLButtonElement | null;
    expect(stopBtn).not.toBeNull();

    // 展示语音转写浮层
    expect(host.textContent).toContain('正在倾听…');

    // 模拟服务端返回语音转写
    await act(async () => {
      latestCallbacks?.onInterim?.('每天早晨总结工作');
    });
    expect(host.textContent).toContain('每天早晨总结工作');

    await act(async () => {
      latestCallbacks?.onFinal?.('每天早晨总结工作');
    });

    // 点击停止录音
    await act(async () => {
      stopBtn?.click();
    });

    expect(mockStop).toHaveBeenCalled();

    // 验证文本已写回 Prompt textarea
    const textarea = host.querySelector('textarea') as HTMLTextAreaElement | null;
    expect(textarea).not.toBeNull();
    expect(textarea?.value).toContain('每天早晨总结工作');
  });

  it('录音中直接点击保存按钮，自动收录转写文本并提交', async () => {
    const root = createRoot(host);
    const callSpy = vi.spyOn(client, 'call').mockResolvedValue({ id: 'new-task-id' } as never);

    await act(async () => {
      root.render(<CronSheet open={true} onClose={() => undefined} initialCreate={true} />);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40));
    });
    const nameInput = host.querySelector('input[placeholder="例如：每天早晨提醒"]') as HTMLInputElement | null;
    expect(nameInput).not.toBeNull();
    await act(async () => {
      if (nameInput) {
        setNativeValue(nameInput, '晨间任务');
      }
    });

    // 点击麦克风开始录音
    const micBtn = host.querySelector('button[aria-label="语音输入"]') as HTMLButtonElement | null;
    expect(micBtn).not.toBeNull();
    await act(async () => {
      micBtn?.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });

    // 模拟转写跳字
    await act(async () => {
      latestCallbacks?.onInterim?.('自动整理昨天提交的代码变更');
    });

    // 此时已有转写文本，保存按钮处于可点击态
    const saveBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('保存'));
    expect(saveBtn).toBeDefined();
    expect(saveBtn?.hasAttribute('disabled')).toBe(false);

    // 直接点击保存
    await act(async () => {
      saveBtn?.click();
      await Promise.resolve();
    });
    // 验证 STT 已被停止且 client.call 调用了 cron.save 并包含语音转写内容
    expect(mockStop).toHaveBeenCalled();
    expect(callSpy).toHaveBeenCalledWith(
      'cron.save',
      {
        task: expect.objectContaining({
          name: '晨间任务',
          prompt: expect.stringContaining('自动整理昨天提交的代码变更'),
        }),
      },
      expect.any(Number),
    );
  });
});
