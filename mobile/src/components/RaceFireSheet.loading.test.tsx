/**
 * @vitest-environment jsdom
 *
 * 手机端赛马发令抽屉 loading 态隔离与去透出回归测试：
 * 1. 在 defaults / catalog / engines 异步加载期间（loading 为 true）：
 *    - 仅渲染 BrandHero 面板级居中等待动效与「加载中...」；
 *    - 底层表单（提示词 textarea、各角色卡片、DSH「标准模式/极简模式」Segmented 等）绝对不挂载；
 *    - 底部提交按钮保持禁用状态并显示「加载中...」。
 * 2. 异步数据到达（loading 变为 false）后：
 *    - 表单元素完整挂载并物化，提示词输入框、角色卡片及模式选项正常可见。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

vi.mock('../services/stt/STTClient', () => {
  class MockSTTClient {
    start = vi.fn();
    stop = vi.fn();
    abort = vi.fn();
  }
  return { STTClient: MockSTTClient };
});

interface DeferredResolver<T = unknown> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

let resolvers: {
  defaults: DeferredResolver;
  catalog: DeferredResolver;
  engines: DeferredResolver;
};

const resetResolvers = () => {
  resolvers = {
    defaults: Promise.withResolvers<unknown>(),
    catalog: Promise.withResolvers<unknown>(),
    engines: Promise.withResolvers<unknown>(),
  };
};

const { callImpl } = vi.hoisted(() => ({
  callImpl: (method: string): Promise<unknown> => {
    if (method === 'engine.listAvailable') return resolvers.engines.promise;
    if (method === 'engine.settingsCatalog') return resolvers.catalog.promise;
    if (method === 'race.defaults') return resolvers.defaults.promise;
    return Promise.resolve({});
  },
}));

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal(), { call: callImpl }),
);

import RaceFireSheet from './RaceFireSheet';
import { useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';

describe('RaceFireSheet 加载中状态隔离', () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    resetResolvers();
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      raceDefaults: null,
      connState: 'ready',
      settings: {
        theme: 'dark',
        stt: { enabled: false },
      } as never,
    });

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    host.remove();
  });

  it('数据加载在途时：仅呈现 BrandHero 居中等待态，严禁提前渲染表单及模式选项', async () => {
    await act(async () => {
      root!.render(<RaceFireSheet open onClose={() => undefined} sessionId="sess-1" />);
    });

    // 1. 处于 loading 态：有加载中文案与等待图标
    expect(host.textContent).toContain('加载中…');
    expect(host.querySelector('svg')).not.toBeNull();

    // 2. 核心断言：严禁透出任何表单内容与模式选择选项
    expect(host.textContent).not.toContain('标准模式');
    expect(host.textContent).not.toContain('极简模式');
    expect(host.textContent).not.toContain('选手 A');
    expect(host.textContent).not.toContain('执行者');
    expect(host.textContent).not.toContain('携带本对话上下文');
    expect(host.querySelector('textarea')).toBeNull();

    // 3. 底部提交按钮为 disabled 加载态
    const submitBtn = host.querySelector('button[type="button"].flex.h-9') as HTMLButtonElement | null;
    expect(submitBtn).not.toBeNull();
    expect(submitBtn?.disabled).toBe(true);
    expect(submitBtn?.textContent).toContain('加载中…');

    // 4. 数据成功返回并收口
    await act(async () => {
      resolvers.engines.resolve([
        { id: 'codex', label: 'Codex', available: true },
        { id: 'dsh', label: 'DeepSeek Harness', available: true },
      ]);
      resolvers.defaults.resolve({
        enableRacerC: false,
        defaultPreJudgeMode: 'off',
        roles: {
          racerA: { engine: 'codex', modelId: 'gpt-5' },
          racerB: { engine: 'codex', modelId: 'gpt-5' },
          judge: { engine: 'codex', modelId: 'gpt-5' },
          builder: { engine: 'dsh', modelId: 'deepseek-r1', agentPreset: 'standard' },
          auditor: { engine: 'codex', modelId: 'gpt-5' },
        },
      });
    });
    expect(submitBtn?.disabled).toBe(true);
    expect(submitBtn?.textContent).toContain('加载中…');
    await act(async () => {
      resolvers.catalog.resolve({
        codex: { models: [{ value: 'gpt-5', label: 'GPT-5' }] },
        dsh: {
          models: [{ value: 'deepseek-r1', label: 'DeepSeek R1', efforts: ['low', 'high', 'max'] }],
        },
      });
    });

    // 冲刷 state 更新
    await act(async () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 60);
      await promise;
    });
    // 5. 加载完成后：表单完整呈现，Builder 的 DSH 模式附属行正常出现
    expect(host.querySelector('textarea')).not.toBeNull();
    expect(host.textContent).toContain('选手 A');
    expect(host.textContent).toContain('执行者');
    expect(host.textContent).toContain('标准模式');
    expect(host.textContent).toContain('极简模式');

    // 底部按钮恢复为可用状态「发起赛马」
    expect(submitBtn?.disabled).toBe(false);
    expect(submitBtn?.textContent).toContain('发令 ▶');
  });
});
