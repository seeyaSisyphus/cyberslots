/**
 * @vitest-environment jsdom
 *
 * 手机端赛马发令的「携带我历次的要求」回归测试：
 * 1. 只以宿主对话里的用户提问为条目（助手正文不进摘录）；
 * 2. 块头展示已勾选计数，展开后可见条目与状态标签；
 * 3. 发令时摘录随 race.create 上传（序列化格式含【我此前的历次要求】标题）；
 * 4. 关掉选项 → 上传空串（显式不携带），服务端不得回落自动生成。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub;
Element.prototype.scrollTo = (): void => undefined;

vi.mock('../services/stt/STTClient', () => {
  class MockSTTClient {
    start = vi.fn();
    stop = vi.fn();
    abort = vi.fn();
  }
  return { STTClient: MockSTTClient };
});

const { defaultImpl } = vi.hoisted(() => ({
  defaultImpl: (method: string): Promise<unknown> => {
    if (method === 'engine.listAvailable') return Promise.resolve([{ id: 'codex', label: 'Codex', available: true }]);
    if (method === 'engine.settingsCatalog') return Promise.resolve({ codex: { models: [{ value: 'gpt-5', label: 'GPT-5' }] } });
    if (method === 'race.defaults') {
      return Promise.resolve({
        enableRacerC: false,
        defaultPreJudgeMode: 'off',
        roles: {
          racerA: { engine: 'codex', modelId: 'gpt-5' },
          racerB: { engine: 'codex', modelId: 'gpt-5' },
          judge: { engine: 'codex', modelId: 'gpt-5' },
          builder: { engine: 'codex', modelId: 'gpt-5' },
          auditor: { engine: 'codex', modelId: 'gpt-5' },
        },
      });
    }
    if (method === 'race.create') return Promise.resolve({ raceId: 'r1', race: { id: 'r1' } });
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
import type { RemoteMessage } from '../rpc/protocol';

const HOST_MESSAGES = [
  { kind: 'user', id: 'u1', turnId: 1, text: '不要动 X 模块', createdAt: 1 },
  { kind: 'text', id: 'a1', turnId: 1, text: '我来做（助手正文不应进摘录）', streaming: false, createdAt: 2 },
  { kind: 'user', id: 'u2', turnId: 2, text: '继续', createdAt: 3 },
] as unknown as RemoteMessage[];

const click = (el: Element): void => {
  act(() => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
};

const type = (el: HTMLTextAreaElement, value: string): void => {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

describe('RaceFireSheet 摘录（携带我历次的要求）', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    vi.clearAllMocks();
    useRemoteStore.setState({ sessions: [], settings: { stt: { enabled: false } } as never });
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    host.remove();
  });

  async function render(messages: RemoteMessage[], historyIncomplete = false): Promise<void> {
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <RaceFireSheet open onClose={() => undefined} sessionId="sess-1" messages={messages} historyIncomplete={historyIncomplete} />,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 60));
    });
  }

  it('条目只取用户提问，块头显示计数，展开后可见条目与状态标签', async () => {
    await render(HOST_MESSAGES);
    expect(host.textContent).toContain('携带我历次的要求');
    expect(host.textContent).toContain('已勾选 1/2 条'); // 确认类「继续」默认不勾
    click(host.querySelector('button[aria-label="展开 / 收起"]')!);
    expect(host.textContent).toContain('不要动 X 模块');
    expect(host.textContent).toContain('确认类，默认不带');
    expect(host.textContent).not.toContain('助手正文不应进摘录');
  });

  it('历史未加载完时如实提示覆盖范围', async () => {
    await render(HOST_MESSAGES, true);
    click(host.querySelector('button[aria-label="展开 / 收起"]')!);
    expect(host.textContent).toContain('只列出本机已加载的提问');
  });

  it('发令时按勾选序列化上传 contextSeed', async () => {
    await render(HOST_MESSAGES);
    type(host.querySelector('textarea')!, '把 X 改成 Y');
    const fire = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('发令'))!;
    click(fire);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    const call = (client.call as unknown as { mock: { calls: unknown[][] } }).mock.calls.find((c) => c[0] === 'race.create');
    expect(call).toBeTruthy();
    const seed = (call![1] as { contextSeed?: string }).contextSeed ?? '';
    expect(seed).toContain('【我此前的历次要求（按时间顺序）】');
    expect(seed).toContain('1. 不要动 X 模块');
    expect(seed).not.toContain('继续');
    expect(seed).not.toContain('助手正文不应进摘录');
  });

  it('关掉选项 → 上传空串（显式不携带，服务端不兜底）', async () => {
    await render(HOST_MESSAGES);
    type(host.querySelector('textarea')!, '把 X 改成 Y');
    const option = [...host.querySelectorAll('input[type="checkbox"]')][0]!;
    click(option);
    const fire = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('发令'))!;
    click(fire);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    const call = (client.call as unknown as { mock: { calls: unknown[][] } }).mock.calls.find((c) => c[0] === 'race.create');
    expect((call![1] as { contextSeed?: string }).contextSeed).toBe('');
  });
});
