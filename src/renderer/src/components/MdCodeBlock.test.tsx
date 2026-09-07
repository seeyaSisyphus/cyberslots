// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import { useChatStore } from '../store/chatStore';
import MdPre from './MdCodeBlock';
import { MdFenceUnclosedContext } from '../mdFence';
import type { AppSettings } from '@shared/types';

const roots: Root[] = [];

async function mount(ui: React.ReactElement): Promise<{ container: HTMLDivElement; root: Root }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(ui);
  });
  return { container, root };
}

describe('桌面端 MdCodeBlock 超长代码折叠契约', () => {
  afterEach(async () => {
    while (roots.length > 0) {
      const root = roots.pop();
      if (root) {
        await act(async () => {
          root.unmount();
        });
      }
    }
    document.body.innerHTML = '';
  });

  it('短代码（<=阈值）不触发折叠，展示全部且无底部展开按钮', async () => {
    useChatStore.setState({
      settings: { language: 'zh', codeCollapseThreshold: 10 } as unknown as AppSettings,
    });

    const lines = 'line 1\nline 2\nline 3';
    const { container } = await mount(
      <MdPre>
        <code className="language-js">{lines}</code>
      </MdPre>,
    );

    const block = container.querySelector('.md-code-block');
    expect(block).toBeTruthy();
    expect(block?.classList.contains('can-collapse')).toBe(false);
    expect(container.textContent).not.toContain('展开剩余');
    const pre = container.querySelector('pre');
    expect(pre?.style.maxHeight).toBe('');
  });

  it('长代码（>阈值）展示阈值内行数高度，折叠超出部分，并提示展开剩余行数', async () => {
    // 阈值设置为 5 行，总代码 15 行
    useChatStore.setState({
      settings: { language: 'zh', codeCollapseThreshold: 5 } as unknown as AppSettings,
    });

    const lines = Array.from({ length: 15 }, (_, i) => `line ${i + 1}`).join('\n');
    const { container } = await mount(
      <MdPre>
        <code className="language-js">{lines}</code>
      </MdPre>,
    );

    const block = container.querySelector('.md-code-block');
    expect(block).toBeTruthy();
    expect(block?.classList.contains('can-collapse')).toBe(true);

    const pre = container.querySelector('pre');
    // 5 行高度: 5 * 1.55 * 12.5 + 10 = 106.875px
    expect(pre?.style.maxHeight).toBe('106.875px');
    // 剩余行数: 15 - 5 = 10 行
    expect(container.textContent).toContain('展开剩余 10 行');

    // 点击底部展开按钮
    const bottomBtn = block?.querySelector(':scope > button:last-child') as HTMLButtonElement;
    expect(bottomBtn).toBeTruthy();
    await act(async () => {
      bottomBtn.click();
    });

    // 展开后 maxHeight 移除，文案变为「折叠代码」
    expect(pre?.style.maxHeight).toBe('');
    expect(container.textContent).toContain('折叠代码');

    // 再次点击折叠收起
    await act(async () => {
      bottomBtn.click();
    });
    expect(pre?.style.maxHeight).toBe('106.875px');
    expect(container.textContent).toContain('展开剩余 10 行');
  });

  it('阈值设为 0 时永不折叠', async () => {
    useChatStore.setState({
      settings: { language: 'zh', codeCollapseThreshold: 0 } as unknown as AppSettings,
    });

    const lines = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join('\n');
    const { container } = await mount(
      <MdPre>
        <code className="language-js">{lines}</code>
      </MdPre>,
    );

    const block = container.querySelector('.md-code-block');
    expect(block).toBeTruthy();
    expect(block?.classList.contains('can-collapse')).toBe(false);
    expect(container.textContent).not.toContain('展开剩余');
    const pre = container.querySelector('pre');
    expect(pre?.style.maxHeight).toBe('');
  });

  it('未闭合围栏存在时禁用自动折叠，避免吞掉后续正文', async () => {
    useChatStore.setState({
      settings: { language: 'zh', codeCollapseThreshold: 5 } as unknown as AppSettings,
    });

    const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n');
    const { container } = await mount(
      <MdFenceUnclosedContext.Provider value={true}>
        <MdPre>
          <code className="language-js">{lines}</code>
        </MdPre>
      </MdFenceUnclosedContext.Provider>,
    );

    const block = container.querySelector('.md-code-block');
    expect(block).toBeTruthy();
    expect(block?.classList.contains('can-collapse')).toBe(false);
    expect(container.textContent).not.toContain('展开剩余');
  });
});
