/**
 * @vitest-environment jsdom
 *
 * 手机端赛马发令输入框语音输入（STT）回归测试：
 * 1. 发令表单正确展示麦克风语音输入按钮；
 * 2. 点击麦克风开始录音，就地变形为停止方块，上方浮现 VoiceInputOverlay；
 * 3. 实时转写文字并在停止录音后精准写回 Prompt 输入框；
 * 4. 录音中直接点击「发令」按钮，自动收录转写文本并提交。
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

const { defaultImpl } = vi.hoisted(() => ({
  defaultImpl: (method: string): Promise<unknown> => {
    if (method === 'engine.listAvailable') {
      return Promise.resolve([{ id: 'codex', label: 'Codex', available: true }]);
    }
    if (method === 'engine.settingsCatalog') {
      return Promise.resolve({ codex: { models: [{ value: 'gpt-5', label: 'GPT-5' }] } });
    }
    if (method === 'race.defaults') {
      return Promise.resolve({
        enableRacerC: false,
        defaultPreJudgeMode: 'off',
        defaultDesignateStrategy: 'adoptA',
        roles: {
          racerA: { engine: 'codex', modelId: 'gpt-5' },
          racerB: { engine: 'codex', modelId: 'gpt-5' },
          judge: { engine: 'codex', modelId: 'gpt-5' },
          builder: { engine: 'codex', modelId: 'gpt-5' },
          auditor: { engine: 'codex', modelId: 'gpt-5' },
        },
      });
    }
    return Promise.resolve({});
  },
}));

vi.mock('../rpc/client', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../rpc/client')>();
  class RpcClientMock {
    call = vi.fn(defaultImpl);
    onEvent(): () => void { return () => undefined; }
    onState(): () => void { return () => undefined; }
    onRefresh(): () => void { return () => undefined; }
  }
  return { ...orig, RpcClient: RpcClientMock };
});

import RaceFireSheet from './RaceFireSheet';
import { useRemoteStore, client } from '../store/remoteStore';
import { useI18nStore } from '../i18n';

describe('RaceFireSheet 赛马发令输入框语音输入', () => {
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
    });

    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    host.remove();
  });

  it('发令面板打开时 Prompt 输入框显示语音输入按钮，点击后开始录音并展示 VoiceInputOverlay', async () => {
    const root = createRoot(host);

    await act(async () => {
      root.render(<RaceFireSheet open={true} onClose={() => undefined} sessionId="sess-1" />);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40));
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
      latestCallbacks?.onInterim?.('对比两种排序算法性能');
    });
    expect(host.textContent).toContain('对比两种排序算法性能');

    await act(async () => {
      latestCallbacks?.onFinal?.('对比两种排序算法性能');
    });

    // 点击停止录音
    await act(async () => {
      stopBtn?.click();
    });

    expect(mockStop).toHaveBeenCalled();

    // 验证文本已写回 Prompt textarea
    const textarea = host.querySelector('textarea') as HTMLTextAreaElement | null;
    expect(textarea).not.toBeNull();
    expect(textarea?.value).toContain('对比两种排序算法性能');
  });

  it('录音中直接点击发令按钮，自动收录转写文本并提交发起赛马', async () => {
    const root = createRoot(host);
    const callSpy = vi.spyOn(client, 'call').mockImplementation((method: string) => {
      if (method === 'race.create') {
        return Promise.resolve({ raceId: 'r-1', race: { id: 'r-1' } });
      }
      return defaultImpl(method);
    });

    await act(async () => {
      root.render(<RaceFireSheet open={true} onClose={() => undefined} sessionId="sess-1" />);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40));
    });

    // 点击麦克风开始录音
    const micBtn = host.querySelector('button[aria-label="语音输入"]') as HTMLButtonElement | null;
    expect(micBtn).not.toBeNull();
    await act(async () => {
      micBtn?.click();
    });

    // 模拟转写跳字
    await act(async () => {
      latestCallbacks?.onInterim?.('设计全新的数据流方案');
    });

    // 找到底部的发令按钮并点击
    const fireBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('发令'));
    expect(fireBtn).toBeDefined();

    await act(async () => {
      fireBtn?.click();
      await Promise.resolve();
    });

    // 验证 STT 已被停止且 client.call 调用了 race.create 并包含语音转写内容
    expect(mockStop).toHaveBeenCalled();
    expect(callSpy).toHaveBeenCalledWith(
      'race.create',
      expect.objectContaining({
        parentSessionId: 'sess-1',
        prompt: expect.stringContaining('设计全新的数据流方案'),
      }),
      expect.any(Number),
    );
  });
});
