// @vitest-environment jsdom
import { act } from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { popupTipLines, setPopupTip, unmountPopupTips } from './popupTip';

function makeButton(): HTMLButtonElement {
  const button = document.createElement('button');
  button.textContent = 'Action';
  document.body.appendChild(button);
  return button;
}

function pointerEnter(target: HTMLElement): void {
  target.dispatchEvent(new PointerEvent('pointerenter'));
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(async () => {
  await act(async () => {
    unmountPopupTips(document.body, true);
  });
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('popupTip', () => {
  it('弹出窗 chrome 不再声明原生 title', () => {
    const main = readFileSync(resolve(process.cwd(), 'src/renderer/src/popup/main.ts'), 'utf8');
    const html = readFileSync(resolve(process.cwd(), 'src/renderer/popup.html'), 'utf8');
    expect(main).not.toMatch(/\.title\s*=/);
    expect(main).not.toMatch(/setAttribute\(['"]title/);
    expect(html).not.toMatch(/\stitle=/);
  });

  it('复用内置 Tip 锚定现有按钮，不增加包裹节点且保留点击行为', async () => {
    const button = makeButton();
    button.title = 'fallback';
    const onClick = vi.fn();
    button.addEventListener('click', onClick);

    await act(async () => {
      setPopupTip(button, 'Save');
    });
    expect(button.title).toBe('');
    expect(button.getAttribute('aria-label')).toBe('Save');
    expect(button.parentElement).toBe(document.body);

    await act(async () => {
      pointerEnter(button);
      vi.advanceTimersByTime(450);
    });
    const tip = document.querySelector<HTMLElement>('[role="tooltip"]');
    expect(tip?.textContent).toBe('Save');
    expect(tip?.style.position).toBe('fixed');

    button.click();
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('动态更新提示内容并支持多行结构化文案', async () => {
    const button = makeButton();
    await act(async () => {
      setPopupTip(button, 'Old text');
    });
    await act(async () => {
      pointerEnter(button);
      vi.advanceTimersByTime(450);
    });
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('Old text');

    await act(async () => {
      setPopupTip(button, popupTipLines('First line', 'Second line'));
    });
    const tip = document.querySelector<HTMLElement>('[role="tooltip"]');
    expect(tip?.textContent).toBe('First lineSecond line');
    expect(tip?.querySelectorAll('span > span')).toHaveLength(2);
  });

  it('父节点移除前卸载 Tip，保留节点可选择跳过清理', async () => {
    const parent = document.createElement('div');
    const button = document.createElement('button');
    parent.appendChild(button);
    document.body.appendChild(parent);
    await act(async () => {
      setPopupTip(button, 'Temporary');
    });
    await act(async () => {
      unmountPopupTips(parent);
    });
    await act(async () => {
      pointerEnter(button);
      vi.advanceTimersByTime(450);
    });
    expect(document.querySelector('[role="tooltip"]')).toBeNull();

    await act(async () => {
      setPopupTip(button, 'Preserved', { preserve: true });
    });
    await act(async () => {
      unmountPopupTips(parent);
    });
    await act(async () => {
      pointerEnter(button);
      vi.advanceTimersByTime(450);
    });
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('Preserved');
  });
});
