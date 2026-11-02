// @vitest-environment jsdom
/**
 * 手机端 SettingRow 点击左侧标题就地手风琴揭示与单行互斥测试。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { haptics } from '../services/haptics';
import { SettingAccordionScope, SettingGroup, SettingRow } from './SettingRow';

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  vi.restoreAllMocks();
});

describe('mobile SettingRow (tap-label inline accordion)', () => {
  it('无 hint 时左侧为纯文本无按钮，subtitle 常驻外显', () => {
    act(() => {
      root.render(
        <SettingGroup>
          <SettingRow label="默认模型" subtitle="explorer">
            <span>GPT-5</span>
          </SettingRow>
        </SettingGroup>,
      );
    });
    expect(container.querySelector('[role="button"]')).toBeNull();
    expect(container.querySelector('button')).toBeNull();
    expect(container.querySelector('[data-setting-hint-panel]')).toBeNull();
    expect(container.textContent).toContain('默认模型');
    expect(container.textContent).toContain('explorer');
  });

  it('有 hint 时默认 0fr 收起；点左侧标签展开且不误触右侧控件，点右侧控件不影响手风琴', () => {
    const selectionSpy = vi.spyOn(haptics, 'selection').mockReturnValue(true);
    const onControlClick = vi.fn();

    act(() => {
      root.render(
        <SettingAccordionScope resetKey="general">
          <SettingGroup>
            <SettingRow label="回合超时（分钟）" hint="连续无响应看门狗；0 = 关闭">
              <button type="button" data-control onClick={onControlClick}>
                30
              </button>
            </SettingRow>
          </SettingGroup>
        </SettingAccordionScope>,
      );
    });

    const labelBtn = container.querySelector<HTMLElement>('[role="button"][aria-expanded]')!;
    const controlBtn = container.querySelector<HTMLButtonElement>('button[data-control]')!;
    const panel = container.querySelector<HTMLElement>('[data-setting-hint-panel]')!;

    expect(labelBtn.getAttribute('aria-expanded')).toBe('false');
    expect(panel.getAttribute('aria-hidden')).toBe('true');
    expect(panel.style.gridTemplateRows).toBe('0fr');
    expect(labelBtn.firstElementChild?.className).toContain('decoration-dotted');

    // 点左侧标签：展开为 1fr，触发轻触觉，右侧控件不触发
    act(() => {
      labelBtn.click();
    });
    expect(selectionSpy).toHaveBeenCalledTimes(1);
    expect(onControlClick).not.toHaveBeenCalled();
    expect(labelBtn.getAttribute('aria-expanded')).toBe('true');
    expect(panel.getAttribute('aria-hidden')).toBe('false');
    expect(panel.style.gridTemplateRows).toBe('1fr');

    // 点右侧控件：只触发控件回调，手风琴保持展开
    act(() => {
      controlBtn.click();
    });
    expect(onControlClick).toHaveBeenCalledTimes(1);
    expect(labelBtn.getAttribute('aria-expanded')).toBe('true');

    // 再次点左侧标签：收起回 0fr
    act(() => {
      labelBtn.click();
    });
    expect(labelBtn.getAttribute('aria-expanded')).toBe('false');
    expect(panel.style.gridTemplateRows).toBe('0fr');
  });

  it('同作用域内单行互斥：展开行 B 自动收起行 A；resetKey 切换时全部收起', () => {
    vi.spyOn(haptics, 'selection').mockReturnValue(true);

    const renderWithKey = (key: string): void => {
      act(() => {
        root.render(
          <SettingAccordionScope resetKey={key}>
            <SettingGroup>
              <SettingRow label="行 A" hint="说明 A">
                <span>1</span>
              </SettingRow>
              <SettingRow label="行 B" hint="说明 B">
                <span>2</span>
              </SettingRow>
            </SettingGroup>
          </SettingAccordionScope>,
        );
      });
    };

    renderWithKey('general');
    const triggers = container.querySelectorAll<HTMLElement>('[role="button"][aria-expanded]');
    const panels = container.querySelectorAll<HTMLElement>('[data-setting-hint-panel]');

    act(() => {
      triggers[0]!.click();
    });
    expect(panels[0]!.style.gridTemplateRows).toBe('1fr');
    expect(panels[1]!.style.gridTemplateRows).toBe('0fr');

    act(() => {
      triggers[1]!.click();
    });
    expect(panels[0]!.style.gridTemplateRows).toBe('0fr');
    expect(panels[1]!.style.gridTemplateRows).toBe('1fr');

    // 切换分类 Tab（resetKey 改变）→ 自动全部归零
    renderWithKey('permissions');
    expect(panels[0]!.style.gridTemplateRows).toBe('0fr');
    expect(panels[1]!.style.gridTemplateRows).toBe('0fr');
  });
});
