/**
 * @vitest-environment jsdom
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { WorkflowAgentRow, type WorkflowAgentRowProps } from './WorkflowAgentRow';
import type { RemoteWorkflowAgentView } from '../rpc/protocol';
import { useI18nStore } from '../i18n';

const spinnerRender = vi.hoisted(() => vi.fn());
vi.mock('./BrandSpinner', () => ({
  BrandSpinner: (props: { size?: number }) => {
    spinnerRender(props);
    return <svg aria-label="loading" />;
  },
}));

const agent: RemoteWorkflowAgentView = {
  id: 'agent-1',
  label: 'Implement row',
  state: 'running',
  model: 'model-x',
  tokens: 1200,
  startedAt: 1_000,
  lastProgressAt: 2_000,
  promptPreview: 'PROMPT_PREVIEW',
  resultPreview: 'RESULT_PREVIEW',
};

let host: HTMLDivElement;
let root: Root;
let onToggle: Mock<WorkflowAgentRowProps['onToggle']>;
let onOpenProcess: Mock<WorkflowAgentRowProps['onOpenProcess']>;
let props: WorkflowAgentRowProps;

beforeEach(() => {
  useI18nStore.setState({ locale: 'zh' });
  spinnerRender.mockClear();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  onToggle = vi.fn<WorkflowAgentRowProps['onToggle']>();
  onOpenProcess = vi.fn<WorkflowAgentRowProps['onOpenProcess']>();
  props = {
    agent,
    active: true,
    nowTick: 96_000,
    open: false,
    onToggle,
    onOpenProcess,
  };
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

async function render(next: WorkflowAgentRowProps = props): Promise<void> {
  await act(async () => root.render(<WorkflowAgentRow {...next} />));
}

describe('WorkflowAgentRow', () => {
  it('保留运行状态、实时时长、展开预览和两个过程流入口的回调', async () => {
    await render();

    expect(host.textContent).toContain('Implement row');
    expect(host.textContent).toContain('model-x');
    expect(host.textContent).toContain('1.2k');
    expect(host.textContent).toContain('1m 35s');
    expect(host.querySelector('[aria-label="loading"]')).not.toBeNull();
    expect(host.textContent).not.toContain('PROMPT_PREVIEW');
    expect(host.textContent).not.toContain('RESULT_PREVIEW');

    const row = host.querySelector<HTMLButtonElement>('button[aria-expanded]');
    expect(row?.getAttribute('aria-expanded')).toBe('false');
    await act(async () => row!.click());
    expect(onToggle).toHaveBeenCalledWith('agent-1', true);

    const zoom = host.querySelector<HTMLButtonElement>('button[aria-label="查看执行过程"]');
    await act(async () => zoom!.click());
    expect(onOpenProcess).toHaveBeenCalledWith('agent-1', 'Implement row');
    expect(onToggle).toHaveBeenCalledTimes(1);

    await render({ ...props, open: true });
    expect(host.querySelector('button[aria-expanded]')?.getAttribute('aria-expanded')).toBe('true');
    expect(host.textContent).toContain('PROMPT_PREVIEW');
    expect(host.textContent).toContain('RESULT_PREVIEW');
    const expandedProcess = [...host.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent === '查看执行过程',
    );
    await act(async () => expandedProcess!.click());
    expect(onOpenProcess).toHaveBeenCalledTimes(2);
    expect(onOpenProcess).toHaveBeenLastCalledWith('agent-1', 'Implement row');
  });

  it('相同 props 不重渲染，走针和成员数据变化仍正常更新', async () => {
    await render();
    const initialRenders = spinnerRender.mock.calls.length;
    expect(initialRenders).toBeGreaterThan(0);

    await render({ ...props });
    expect(spinnerRender).toHaveBeenCalledTimes(initialRenders);

    await render({ ...props, nowTick: 97_000 });
    expect(spinnerRender).toHaveBeenCalledTimes(initialRenders + 1);
    expect(host.textContent).toContain('1m 36s');

    await render({ ...props, nowTick: 97_000, agent: { ...agent, label: 'Changed row' } });
    expect(spinnerRender).toHaveBeenCalledTimes(initialRenders + 2);
    expect(host.textContent).toContain('Changed row');
  });

  it('无预览时不暴露展开语义或触发展开回调，过程流入口仍可用', async () => {
    await render({
      ...props,
      agent: { ...agent, promptPreview: undefined, resultPreview: undefined },
    });

    const row = host.querySelector<HTMLButtonElement>('div.group > div > button');
    expect(row?.hasAttribute('aria-expanded')).toBe(false);
    await act(async () => row!.click());
    expect(onToggle).not.toHaveBeenCalled();

    const zoom = host.querySelector<HTMLButtonElement>('button[aria-label="查看执行过程"]');
    await act(async () => zoom!.click());
    expect(onOpenProcess).toHaveBeenCalledWith('agent-1', 'Implement row');
  });
});
