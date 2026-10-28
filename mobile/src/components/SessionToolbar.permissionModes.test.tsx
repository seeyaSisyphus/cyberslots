/**
 * @vitest-environment jsdom
 *
 * 手机端 ModeSwitch 权限入口可见性：单档引擎没有可切换的权限面，整条权限
 * 选择器隐藏；Plan 是独立模式轴，不得被连坐。三档引擎仍保留下拉入口。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import React from 'react';

import { ModeSwitch } from './SessionToolbar';
import { useI18nStore } from '../i18n';
import type { SessionRuntimeView } from '../rpc/protocol';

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
  document.body.innerHTML = '';
});

function render(available: SessionRuntimeView['modes']['available']): void {
  const runtime: SessionRuntimeView = {
    models: { current: 'gpt-5', available: ['gpt-5'] },
    modes: { current: available[0] ?? 'default', available, planMode: false },
  };
  act(() => {
    root.render(<ModeSwitch sessionId="s1" runtime={runtime} onToast={() => undefined} />);
  });
}

describe('ModeSwitch · 权限入口可见性', () => {
  it('单档权限只隐藏权限选择器，Plan 独立保留', () => {
    render(['default']);

    expect(host.textContent).not.toContain('手动审批');
    expect(host.textContent).toContain('Plan');
  });

  it('三档权限保留下拉，并可展开全部三个选项', () => {
    render(['default', 'auto', 'yolo']);

    expect(host.textContent).toContain('手动审批');
    expect(host.textContent).toContain('Plan');
    const trigger = host.querySelector('button')!;
    act(() => {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.body.textContent).toContain('全自动');
    expect(document.body.textContent).toContain('YOLO');
  });
});
