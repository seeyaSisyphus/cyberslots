/**
 * @vitest-environment jsdom
 *
 * 定时任务清单「对话内 vs 全局」展示差异回归：
 * - 对话内（sessionId 传入）：绑定关系与工作目录都继承自该对话 → 不显示对话名、
 *   不显示 cwd，也不提供「全部任务」跳转（用户拍板：该跳转不合理）；
 * - 全局清单：仍显示绑定对话 chip 与 cwd chip（需要知道任务挂在哪个对话）。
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
    start = vi.fn(async () => undefined);
    stop = vi.fn();
    abort = vi.fn();
  }
  return { STTClient: MockSTTClient };
});

vi.mock('../rpc/client', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../rpc/client')>();
  class RpcClientMock {
    call = vi.fn(async () => ({}));
    onEvent(): () => void { return () => undefined; }
    onState(): () => void { return () => undefined; }
    onRefresh(): () => void { return () => undefined; }
  }
  return { ...orig, RpcClient: RpcClientMock };
});

import CronSheet from './CronSheet';
import { useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';

const boundTask = {
  id: 't1',
  name: '每日巡检',
  cron: '0 9 * * *',
  prompt: '巡检仓库',
  engine: 'codex',
  cwd: 'D:/proj',
  enabled: true,
  createdAt: 1,
  sessionId: 'sess-1',
};

describe('CronSheet 对话内清单展示口径', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      sessions: [
        { id: 'sess-1', title: '测试会话', engine: 'codex', status: 'idle', cwd: 'D:/proj', updatedAt: Date.now(), createdAt: Date.now() } as never,
      ],
      settings: {} as never,
      crons: [boundTask as never],
    });
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    host.remove();
  });

  it('对话内：不显示对话名 / cwd，也没有「全部任务」跳转', async () => {
    const root = createRoot(host);
    await act(async () => {
      root.render(<CronSheet open={true} onClose={() => undefined} sessionId="sess-1" />);
    });
    await act(async () => {});
    expect(host.textContent).toContain('每日巡检');
    // 任务行不再出现「绑定对话」chip（面板标题里的会话名是 sheet 上下文，保留）
    const buttonLabels = [...host.querySelectorAll('button')].map((b) => b.textContent?.trim() ?? '');
    expect(buttonLabels).not.toContain('测试会话');
    expect(host.textContent).not.toContain('D:/proj');
    expect(host.textContent).not.toContain('全部任务');
    expect(host.textContent).not.toContain('只看本对话');
    await act(async () => root.unmount());
  });

  it('全局清单：仍显示绑定对话与 cwd（任务挂在哪个对话是有效信息）', async () => {
    const root = createRoot(host);
    await act(async () => {
      root.render(<CronSheet open={true} onClose={() => undefined} />);
    });
    await act(async () => {});
    expect(host.textContent).toContain('每日巡检');
    expect(host.textContent).toContain('测试会话');
    expect(host.textContent).toContain('D:/proj');
    await act(async () => root.unmount());
  });
});
