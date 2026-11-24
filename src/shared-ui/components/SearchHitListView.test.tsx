// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SearchHitListView, type SearchHitItemLike } from './SearchHitListView';

let container: HTMLDivElement;
let root: Root;

const labels = {
  titleMatch: 'Title match',
  senderUser: 'Prompt',
  senderAssistant: 'Response',
  openHint: 'Open',
  jumpHint: 'Jump to message',
};

const titleHit: SearchHitItemLike = {
  sessionId: 's-1',
  kind: 'title',
  snippet: 'Search dialog refactor',
};

const contentHits: SearchHitItemLike[] = [
  { sessionId: 's-1', kind: 'content', messageId: 'm-1', snippet: 'User asks about search', msgKind: 'user' },
  { sessionId: 's-1', kind: 'content', messageId: 'm-2', snippet: 'Assistant replies on search', msgKind: 'text' },
];

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('SearchHitListView', () => {
  it('returns null in titles mode and in messages mode when contentHits is empty', () => {
    act(() => {
      root.render(
        <SearchHitListView
          sessionId="s-1"
          titleHit={titleHit}
          contentHits={contentHits}
          query="search"
          filterMode="titles"
          labels={labels}
        />,
      );
    });
    expect(container.innerHTML).toBe('');

    act(() => {
      root.render(
        <SearchHitListView
          sessionId="s-1"
          titleHit={titleHit}
          contentHits={[]}
          query="search"
          filterMode="messages"
          labels={labels}
        />,
      );
    });
    expect(container.innerHTML).toBe('');
  });

  it('renders titleHit + contentHits in all mode and wires selection/callbacks/hints', () => {
    const onSelectTitle = vi.fn();
    const onSelectContent = vi.fn();
    const onHoverTitle = vi.fn();
    const onHoverContent = vi.fn();

    act(() => {
      root.render(
        <SearchHitListView
          sessionId="s-1"
          titleText="Session Header Title"
          titleHit={titleHit}
          contentHits={contentHits}
          query="search"
          filterMode="all"
          onSelectTitle={onSelectTitle}
          onSelectContent={onSelectContent}
          showTrailingHints
          getTitleButtonProps={() => ({
            'data-hit-index': 1,
            selected: true,
            onMouseEnter: onHoverTitle,
          })}
          getContentButtonProps={(_hit, idx) => ({
            'data-hit-index': idx + 2,
            selected: idx === 1,
            onMouseEnter: () => onHoverContent(idx),
          })}
          labels={labels}
          variant="desktop"
        />,
      );
    });

    const buttons = Array.from(container.querySelectorAll('button')) as HTMLButtonElement[];
    expect(buttons).toHaveLength(3);
    expect(buttons[0]!.getAttribute('data-hit-index')).toBe('1');
    expect(buttons[0]!.className).toContain('bg-bg-hover');
    expect(buttons[0]!.textContent).toContain('Title match');
    expect(buttons[0]!.textContent).toContain('Session Header Title');
    expect(buttons[0]!.textContent).toContain('Open');

    expect(buttons[1]!.getAttribute('data-hit-index')).toBe('2');
    expect(buttons[1]!.textContent).toContain('Prompt');
    expect(buttons[1]!.textContent).toContain('Jump to message');

    expect(buttons[2]!.getAttribute('data-hit-index')).toBe('3');
    expect(buttons[2]!.className).toContain('bg-bg-hover');
    expect(buttons[2]!.textContent).toContain('Response');

    act(() => {
      buttons[0]!.click();
      buttons[2]!.click();
      buttons[0]!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      buttons[1]!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    expect(onSelectTitle).toHaveBeenCalledTimes(1);
    expect(onSelectContent).toHaveBeenCalledWith(contentHits[1], 1);
    expect(onHoverTitle).toHaveBeenCalledTimes(1);
    expect(onHoverContent).toHaveBeenCalledWith(0);
  });

  it('omits titleHit in messages mode and renders compact/mobile variants cleanly', () => {
    act(() => {
      root.render(
        <SearchHitListView
          sessionId="s-1"
          titleHit={titleHit}
          contentHits={contentHits}
          query="search"
          filterMode="messages"
          labels={labels}
          variant="compact"
          showTitleIcon
        />,
      );
    });

    expect(container.textContent).not.toContain('Title match');
    expect(container.querySelectorAll('button')).toHaveLength(2);
    expect(container.firstElementChild?.className).toContain('pl-6');
    expect(container.firstElementChild?.className).not.toContain('ml-[94px]');
    expect(container.querySelector('.line-clamp-2')?.className).toContain('leading-normal');

    act(() => {
      root.render(
        <SearchHitListView
          sessionId="s-1"
          titleHit={titleHit}
          contentHits={contentHits}
          query="search"
          filterMode="all"
          labels={labels}
          variant="mobile"
        />,
      );
    });
    expect(container.textContent).toContain('Title match');
    expect(container.textContent).not.toContain('Jump to message');
    expect(container.querySelector('.line-clamp-2')?.className).toContain('leading-relaxed');
  });
});
