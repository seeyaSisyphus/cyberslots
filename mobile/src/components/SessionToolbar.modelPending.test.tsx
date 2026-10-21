/**
 * @vitest-environment jsdom
 *
 * 手机端模型选择器「引擎启动期」loading 渲染回归（用户报障：桌面有 loading、
 * 手机没有）。
 *
 * 主进程投影 `models.pending` = 「这份 available 是启动期暂定兜底」。手机端据此
 * 在模型列表与仪表盘主模型行显示转圈 —— 否则那唯一一条兜底会被当成真实目录
 * （截图现场：OMP 引擎 provider 组下只有一条带勾选的模型）。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

import { ModelEffortPicker } from './SessionToolbar';
import { useI18nStore } from '../i18n';
import type { SessionRuntimeView } from '../rpc/protocol';

vi.mock('../store/remoteStore', async (orig) => {
  const mod = (await orig()) as Record<string, unknown>;
  return {
    ...mod,
    client: { call: () => Promise.resolve() },
  };
});

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  useI18nStore.setState({ locale: 'zh' });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const baseRuntime = (over: Partial<SessionRuntimeView> = {}): SessionRuntimeView => ({
  models: { current: 'workbuddy/global:deepseek-v4.1-flash', available: ['workbuddy/global:deepseek-v4.1-flash'] },
  modes: { current: 'default', available: ['default'], planMode: false },
  ...over,
});

function render(runtime: SessionRuntimeView): void {
  act(() => {
    root.render(React.createElement(ModelEffortPicker, { sessionId: 's1', runtime, engine: 'omp-rpc', onToast: () => undefined }));
  });
}

/** 触发胶囊（输入框底栏那个）。 */
const trigger = (): HTMLButtonElement => host.querySelector('button')!;
const bodyText = (): string => document.body.textContent ?? '';
const spinnerCount = (): number => document.querySelectorAll('svg[aria-label="loading"]').length;

/** 打开抽屉 → 点主模型行进入模型列表视图。 */
function openModelsView(): void {
  act(() => {
    trigger().dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  const mainRow = Array.from(document.querySelectorAll('div')).find(
    (d) => d.className?.includes?.('cursor-pointer') && d.textContent?.includes('deepseek-v4.1-flash'),
  );
  expect(mainRow, '未找到仪表盘主模型行').toBeTruthy();
  act(() => {
    mainRow!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

describe('ModelEffortPicker 引擎启动期 loading（models.pending）', () => {
  it('pending：模型列表视图出现加载行（转圈 + 加载中…）', () => {
    render(baseRuntime({ models: { current: 'workbuddy/global:deepseek-v4.1-flash', available: ['workbuddy/global:deepseek-v4.1-flash'], pending: true } }));
    openModelsView();
    expect(spinnerCount()).toBeGreaterThan(0);
    expect(bodyText()).toContain('加载中');
  });

  it('pending：仪表盘主模型行旁出现转圈', () => {
    render(baseRuntime({ models: { current: 'workbuddy/global:deepseek-v4.1-flash', available: ['workbuddy/global:deepseek-v4.1-flash'], pending: true } }));
    act(() => {
      trigger().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    // 抽屉刚打开即仪表盘：加载指示必须已经可见，不必先点进列表。
    expect(spinnerCount()).toBeGreaterThan(0);
  });

  it('无 pending：列表视图不出现加载行（防恒亮）', () => {
    render(baseRuntime());
    openModelsView();
    expect(spinnerCount()).toBe(0);
    expect(bodyText()).not.toContain('加载中');
  });

  it('触发胶囊文本不含加载文案（宽度敏感位保持干净）', () => {
    render(baseRuntime({ models: { current: 'workbuddy/global:deepseek-v4.1-flash', available: ['workbuddy/global:deepseek-v4.1-flash'], pending: true } }));
    expect(trigger().textContent).not.toContain('加载中');
  });
});
