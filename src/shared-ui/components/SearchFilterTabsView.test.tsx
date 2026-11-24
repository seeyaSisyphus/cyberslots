// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SearchFilterTabsView } from './SearchFilterTabsView';

let container: HTMLDivElement;
let root: Root;

const labels = {
  all: 'All',
  titles: 'Titles only',
  messages: 'Messages only',
  tabHint: 'Tab to switch',
};

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('SearchFilterTabsView', () => {
  it('wires onChange for all three filter buttons in every variant', () => {
    for (const variant of ['desktop-bar', 'desktop-inline', 'mobile'] as const) {
      const onChange = vi.fn();
      act(() => {
        root.render(
          <SearchFilterTabsView
            activeMode="all"
            counts={{ all: 5, titles: 2, messages: 3 }}
            showCounts
            onChange={onChange}
            labels={labels}
            variant={variant}
          />,
        );
      });

      const buttons = Array.from(container.querySelectorAll('button[type="button"]')) as HTMLButtonElement[];
      expect(buttons).toHaveLength(3);

      act(() => {
        buttons[0]!.click();
        buttons[1]!.click();
        buttons[2]!.click();
      });

      expect(onChange.mock.calls.map((c) => c[0])).toEqual(['all', 'titles', 'messages']);
    }
  });

  it('shows counts only when showCounts is true and renders tabHint only in desktop-bar', () => {
    act(() => {
      root.render(
        <SearchFilterTabsView
          activeMode="titles"
          counts={{ all: 8, titles: 3, messages: 5 }}
          showCounts={false}
          onChange={vi.fn()}
          labels={labels}
          variant="desktop-bar"
        />,
      );
    });
    expect(container.textContent).not.toContain('8');
    expect(container.textContent).not.toContain('3');
    expect(container.textContent).not.toContain('5');
    expect(container.textContent).toContain('Tab to switch');

    act(() => {
      root.render(
        <SearchFilterTabsView
          activeMode="titles"
          counts={{ all: 8, titles: 3, messages: 5 }}
          showCounts
          onChange={vi.fn()}
          labels={labels}
          variant="desktop-inline"
        />,
      );
    });
    expect(container.textContent).toContain('8');
    expect(container.textContent).toContain('3');
    expect(container.textContent).toContain('5');
    expect(container.textContent).not.toContain('Tab to switch');
  });

  it('enforces Contract 43 rounded-xl buttons and rounded-md count badges in mobile variant (never rounded-full)', () => {
    act(() => {
      root.render(
        <SearchFilterTabsView
          activeMode="messages"
          counts={{ all: 4, titles: 1, messages: 3 }}
          showCounts
          onChange={vi.fn()}
          labels={labels}
          variant="mobile"
        />,
      );
    });

    const buttons = Array.from(container.querySelectorAll('button'));
    expect(buttons).toHaveLength(3);
    for (const btn of buttons) {
      expect(btn.className).toContain('rounded-xl');
      expect(btn.className).not.toContain('rounded-full');
      const badge = btn.querySelector('span:last-child')!;
      expect(badge.className).toContain('rounded-md');
      expect(badge.className).not.toContain('rounded-full');
    }
  });
});
