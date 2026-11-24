// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SearchSessionCardView } from './SearchSessionCardView';

let container: HTMLDivElement;
let root: Root;

const labels = {
  expandMatches: 'Expand matches',
  collapseMatches: 'Collapse matches',
  openConversation: 'Open conversation',
  matchesCount: (n: number) => `${n} matches`,
  colon: ': ',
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

describe('SearchSessionCardView', () => {
  it('renders flat single-line button in titles mode without chevron, badge, children, or hint text', () => {
    const onOpen = vi.fn();
    const onToggle = vi.fn();

    act(() => {
      root.render(
        <SearchSessionCardView
          sessionId="s-1"
          title="Search Title Row"
          engine="codex"
          query="Search"
          filterMode="titles"
          totalMatches={3}
          contentHitsCount={2}
          hasTitleHit
          selected
          onToggleCollapse={onToggle}
          onOpenSession={onOpen}
          renderEngineIcon={(eng) => <span data-engine={eng} />}
          timeText="2m"
          trailingSlot={<span data-testid="enter-icon" />}
          headerButtonProps={{ 'data-hit-index': 0 }}
          labels={labels}
        >
          <div data-testid="child-hits">Should not render</div>
        </SearchSessionCardView>,
      );
    });

    const btn = container.querySelector('button')!;
    expect(btn).not.toBeNull();
    expect(btn.className).toContain('rounded-2xl');
    expect(btn.className).toContain('bg-bg-hover');
    expect(btn.hasAttribute('aria-expanded')).toBe(false);
    expect(btn.getAttribute('aria-label')).toBe('Search Title Row: Open conversation');
    expect(btn.getAttribute('data-hit-index')).toBe('0');
    expect(container.querySelector('[data-testid="child-hits"]')).toBeNull();
    expect(container.querySelector('[data-testid="enter-icon"]')).not.toBeNull();
    expect(container.textContent).not.toContain('3 matches');
    expect(container.textContent).not.toContain('Expand matches');
    expect(container.textContent).not.toContain('Collapse matches');
    expect(container.textContent).not.toContain('Open conversation');

    act(() => {
      btn.click();
    });
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onToggle).not.toHaveBeenCalled();
  });

  it('supports sibling leadingSlot and trailingActionsSlot without nested buttons in titles and grouped modes', () => {
    const onOpen = vi.fn();
    const onRestore = vi.fn();

    act(() => {
      root.render(
        <SearchSessionCardView
          sessionId="s-arch"
          dataSessionId="s-arch"
          title="Archived Session"
          query="Archived"
          filterMode="titles"
          totalMatches={1}
          contentHitsCount={0}
          hasTitleHit
          onOpenSession={onOpen}
          leadingSlot={<button type="button" data-testid="select-btn">Select</button>}
          trailingActionsSlot={<button type="button" data-testid="restore-btn" onClick={onRestore}>Restore</button>}
          labels={labels}
          variant="compact"
        />,
      );
    });

    const wrapper = container.querySelector('[data-session-id="s-arch"]')!;
    expect(wrapper.className).toContain('rounded-2xl');
    expect(container.querySelectorAll('button button')).toHaveLength(0);
    expect(container.querySelector('[data-testid="select-btn"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="restore-btn"]')).not.toBeNull();

    // Grouped mode with sibling slots
    act(() => {
      root.render(
        <SearchSessionCardView
          sessionId="s-arch"
          dataSessionId="s-arch"
          title="Archived Session"
          query="Archived"
          filterMode="all"
          totalMatches={2}
          contentHitsCount={1}
          hasTitleHit
          onToggleCollapse={vi.fn()}
          onOpenSession={onOpen}
          leadingSlot={<button type="button" data-testid="select-btn">Select</button>}
          trailingActionsSlot={<button type="button" data-testid="restore-btn" onClick={onRestore}>Restore</button>}
          labels={labels}
          variant="compact"
        >
          <div data-testid="child-hits">Hits</div>
        </SearchSessionCardView>,
      );
    });

    expect(container.querySelectorAll('button button')).toHaveLength(0);
    expect(container.querySelector('[data-testid="child-hits"]')).not.toBeNull();
    const compactCard = container.querySelector('[data-session-id="s-arch"]')!;
    expect(compactCard.className).toContain('bg-bg-panel/30');
    expect(compactCard.className).toContain('border-line/40');
  });

  it('routes header clicks through onHeaderClick override in both titles and grouped modes', () => {
    const onHeaderClick = vi.fn();
    const onToggle = vi.fn();
    const onOpen = vi.fn();

    act(() => {
      root.render(
        <SearchSessionCardView
          sessionId="s-batch"
          title="Batch Select Row"
          query="Batch"
          filterMode="titles"
          totalMatches={1}
          contentHitsCount={0}
          hasTitleHit
          onOpenSession={onOpen}
          onHeaderClick={onHeaderClick}
          labels={labels}
          variant="compact"
        />,
      );
    });
    act(() => {
      container.querySelector('button')!.click();
    });
    expect(onHeaderClick).toHaveBeenCalledTimes(1);
    expect(onOpen).not.toHaveBeenCalled();

    act(() => {
      root.render(
        <SearchSessionCardView
          sessionId="s-batch"
          title="Batch Select Card"
          query="Batch"
          filterMode="all"
          totalMatches={2}
          contentHitsCount={1}
          hasTitleHit
          onToggleCollapse={onToggle}
          onOpenSession={onOpen}
          onHeaderClick={onHeaderClick}
          labels={labels}
          variant="compact"
        />,
      );
    });
    act(() => {
      container.querySelector('button')!.click();
    });
    expect(onHeaderClick).toHaveBeenCalledTimes(2);
    expect(onToggle).not.toHaveBeenCalled();
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('handles foldable toggle, collapsed state, non-foldable header open, and wrapHeader without right-side action text', () => {
    const onToggle = vi.fn();
    const onOpen = vi.fn();

    // Foldable & expanded in 'all' mode
    act(() => {
      root.render(
        <SearchSessionCardView
          sessionId="s-2"
          title="Foldable Group"
          query="Fold"
          filterMode="all"
          totalMatches={4}
          contentHitsCount={3}
          hasTitleHit
          collapsed={false}
          onToggleCollapse={onToggle}
          onOpenSession={onOpen}
          wrapHeader={(btn, ctx) => (
            <div data-wrap-foldable={String(ctx.foldable)} data-wrap-action={ctx.actionLabel}>
              {btn}
            </div>
          )}
          labels={labels}
        >
          <div data-testid="child-hits">Visible hits</div>
        </SearchSessionCardView>,
      );
    });

    const header = container.querySelector('button')!;
    expect(header.getAttribute('aria-expanded')).toBe('true');
    expect(header.getAttribute('aria-label')).toBe('Foldable Group: Collapse matches');
    expect(container.textContent).toContain('4 matches');
    expect(container.textContent).not.toContain('↵');
    expect(container.textContent).not.toContain('Collapse matches');
    expect(container.querySelector('[data-wrap-foldable="true"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="child-hits"]')).not.toBeNull();

    act(() => {
      header.click();
    });
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(onOpen).not.toHaveBeenCalled();

    // Collapsed hides children and flips aria-expanded
    act(() => {
      root.render(
        <SearchSessionCardView
          sessionId="s-2"
          title="Foldable Group"
          query="Fold"
          filterMode="messages"
          totalMatches={3}
          contentHitsCount={3}
          collapsed
          onToggleCollapse={onToggle}
          onOpenSession={onOpen}
          labels={labels}
          variant="mobile"
        >
          <div data-testid="child-hits">Hidden hits</div>
        </SearchSessionCardView>,
      );
    });

    const collapsedHeader = container.querySelector('button')!;
    expect(collapsedHeader.getAttribute('aria-expanded')).toBe('false');
    expect(collapsedHeader.getAttribute('aria-label')).toBe('Foldable Group: Expand matches');
    expect(container.querySelector('[data-testid="child-hits"]')).toBeNull();
    expect(collapsedHeader.querySelector('span.rounded-md')?.textContent).toBe('3 matches');

    // Non-foldable in 'all' mode (title-only match, contentHitsCount = 0) opens session and stays expanded
    act(() => {
      root.render(
        <SearchSessionCardView
          sessionId="s-3"
          title="Title Only Group"
          query="Title"
          filterMode="all"
          totalMatches={1}
          contentHitsCount={0}
          hasTitleHit
          collapsed
          onToggleCollapse={onToggle}
          onOpenSession={onOpen}
          labels={labels}
        >
          <div data-testid="child-hits">Title hit row</div>
        </SearchSessionCardView>,
      );
    });

    const nonFoldableHeader = container.querySelector('button')!;
    expect(nonFoldableHeader.hasAttribute('aria-expanded')).toBe(false);
    expect(nonFoldableHeader.getAttribute('aria-label')).toBe('Title Only Group: Open conversation');
    expect(container.querySelector('[data-testid="child-hits"]')).not.toBeNull();

    act(() => {
      nonFoldableHeader.click();
    });
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});
