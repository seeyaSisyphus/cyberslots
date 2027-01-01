// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MAX_XAGENT_DISPATCH_TARGETS } from '@shared/xagentDispatch';
import { QueueFlagBadgeView } from './QueueFlagBadgeView';
import { UserMessageFlagBadgeView } from './UserMessageFlagBadgeView';
import { XAgentDraftRowView } from './XAgentDraftRowView';

let host: HTMLDivElement | null = null;
let root: Root | null = null;

async function mount(node: ReactNode): Promise<HTMLDivElement> {
  if (root) {
    const prev = root;
    root = null;
    await act(async () => prev.unmount());
  }
  host?.remove();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(node);
  });
  return host;
}

afterEach(async () => {
  if (root) {
    const prev = root;
    root = null;
    await act(async () => prev.unmount());
  }
  host?.remove();
  host = null;
});

describe('XAgentDraftRowView', () => {
  it('returns null when empty and hides + button when adding is disabled or at target limit', async () => {
    const empty = await mount(
      <XAgentDraftRowView
        chips={[]}
        onEdit={vi.fn()}
        onRemove={vi.fn()}
        onAdd={vi.fn()}
        addLabel="Add"
        removeLabel="Remove"
        platform="desktop"
      />,
    );
    expect(empty.innerHTML).toBe('');

    const disabled = await mount(
      <XAgentDraftRowView
        chips={[{ key: 'claude', engine: 'claude', label: 'Claude' }]}
        canAdd={false}
        onEdit={vi.fn()}
        onRemove={vi.fn()}
        onAdd={vi.fn()}
        addLabel="Add target"
        removeLabel="Remove target"
        platform="mobile"
      />,
    );
    expect(disabled.textContent).toContain('Claude');
    expect(disabled.querySelector('button[aria-label="Add target"]')).toBeNull();

    const fullChips = Array.from({ length: MAX_XAGENT_DISPATCH_TARGETS }, (_, i) => ({
      key: `e${i}`,
      engine: 'codex' as const,
      label: `Engine ${i}`,
    }));
    const full = await mount(
      <XAgentDraftRowView
        chips={fullChips}
        onEdit={vi.fn()}
        onRemove={vi.fn()}
        onAdd={vi.fn()}
        addLabel="Add target"
        removeLabel="Remove target"
        platform="desktop"
      />,
    );
    expect(full.querySelector('button[aria-label="Add target"]')).toBeNull();
  });

  it('wires edit, remove, add callbacks and injects engine icons cleanly', async () => {
    const onEdit = vi.fn();
    const onRemove = vi.fn();
    const onAdd = vi.fn();
    const chip = { key: 'claude', engine: 'claude' as const, label: 'Claude', override: 'opus · max' };
    const el = await mount(
      <XAgentDraftRowView
        chips={[chip]}
        onEdit={onEdit}
        onRemove={onRemove}
        onAdd={onAdd}
        addLabel="Add target"
        removeLabel="Remove target"
        engineIcon={(engine) => <span data-engine-icon={engine} />}
        platform="mobile"
        hasAttachmentsAbove
      />,
    );

    expect(el.querySelector('[data-engine-icon="claude"]')).toBeTruthy();
    expect(el.textContent).toContain('· opus · max');

    const buttons = [...el.querySelectorAll('button')];
    await act(async () => {
      buttons[0]!.click();
      el.querySelector<HTMLButtonElement>('button[aria-label="Remove target: Claude"]')!.click();
      el.querySelector<HTMLButtonElement>('button[aria-label="Add target"]')!.click();
    });
    expect(onEdit).toHaveBeenCalledWith(chip);
    expect(onRemove).toHaveBeenCalledWith(chip);
    expect(onAdd).toHaveBeenCalledTimes(1);
  });

  it('keeps both platforms on one scroll line and clips only a first row\'s top corners', async () => {
    const chips = [
      { key: 'antigravity', engine: 'antigravity' as const, label: 'Antigravity' },
      { key: 'kimi', engine: 'kimi' as const, label: 'Kimi Code' },
      { key: 'dsh', engine: 'dsh' as const, label: 'DSH', override: 'deepseek-official' },
    ];
    const render = (platform: 'desktop' | 'mobile', hasAttachmentsAbove = false): Promise<HTMLDivElement> => mount(
      <XAgentDraftRowView
        chips={chips}
        onEdit={vi.fn()}
        onRemove={vi.fn()}
        onAdd={vi.fn()}
        addLabel="Add target"
        removeLabel="Remove target"
        platform={platform}
        hasAttachmentsAbove={hasAttachmentsAbove}
      />,
    );

    for (const platform of ['mobile', 'desktop'] as const) {
      const el = await render(platform);
      const row = el.firstElementChild!;
      expect(row.className).toContain('overflow-x-auto');
      expect(row.className).toContain('no-scrollbar');
      expect(row.className).toContain('rounded-t-[inherit]');
      expect(row.className).not.toContain('rounded-[inherit]');
      expect(row.className).toContain(platform === 'mobile' ? 'pt-2' : 'pt-2.5');
      expect(row.className).not.toContain('flex-wrap');
      const rowChips = [...row.children].filter((child): child is HTMLElement => child.tagName === 'SPAN');
      expect(rowChips).toHaveLength(3);
      for (const chip of rowChips) {
        expect(chip.className).toContain('shrink-0');
        expect(chip.className).not.toContain('max-w-full');
      }
      const labels = [...row.querySelectorAll<HTMLElement>('span.font-medium')];
      expect(labels.map((label) => label.textContent)).toEqual(['Antigravity', 'Kimi Code', 'DSH']);
      for (const label of labels) {
        expect(label.className).toContain('whitespace-nowrap');
        expect(label.className).not.toContain('truncate');
      }

      const withAttachments = await render(platform, true);
      const attachedRow = withAttachments.firstElementChild!;
      expect(attachedRow.className).toContain('overflow-x-auto');
      expect(attachedRow.className).not.toContain('rounded-t-[inherit]');
      expect(attachedRow.className).not.toContain('rounded-[inherit]');
      expect(attachedRow.className).toContain('pt-1');
      expect(attachedRow.className).not.toContain('flex-wrap');
    }
  });
});

describe('UserMessageFlagBadgeView & QueueFlagBadgeView', () => {
  it('renders right-aligned Goal and XAgent flags under user bubbles only when set', async () => {
    const empty = await mount(<UserMessageFlagBadgeView />);
    expect(empty.innerHTML).toBe('');

    const both = await mount(
      <UserMessageFlagBadgeView goalLabel="Sent as goal" xagentLabel="Cross-engine · Claude" />,
    );
    const wrap = both.firstElementChild as HTMLElement;
    expect(wrap.className).toContain('justify-end');
    expect(wrap.className).toContain('mt-1');
    expect(wrap.className).toContain('flex-nowrap');
    expect(wrap.className).not.toContain('flex-wrap');
    expect(both.textContent).toContain('Sent as goal');
    expect(both.textContent).toContain('Cross-engine · Claude');
    expect(both.querySelectorAll('svg')).toHaveLength(2);

    const xagentText = [...wrap.querySelectorAll('span')].find((el) => el.textContent === 'Cross-engine · Claude' && !el.querySelector('svg'));
    expect(xagentText).toBeTruthy();
    expect(xagentText!.className).toContain('truncate');
    expect(xagentText!.className).toContain('whitespace-nowrap');
    expect(xagentText!.className).toContain('min-w-0');

    const goalItem = [...wrap.querySelectorAll('span')].find((el) => el.textContent === 'Sent as goal' && el.querySelector('svg'));
    expect(goalItem?.className).toContain('whitespace-nowrap');
    expect(goalItem?.className).toContain('shrink-0');

    const wrapped = await mount(
      <UserMessageFlagBadgeView
        xagentLabel="Cross-engine · Antigravity (gemini-4-hydrogen · xhigh)"
        wrapXAgentLabel={(node, label) => (
          <span data-wrapped-label={label}>{node}</span>
        )}
      />,
    );
    expect(wrapped.querySelector('[data-wrapped-label="Cross-engine · Antigravity (gemini-4-hydrogen · xhigh)"]')).toBeTruthy();
  });

  it('renders QueueFlagBadgeView for Goal and multi-target XAgent counts', async () => {
    const empty = await mount(<QueueFlagBadgeView />);
    expect(empty.innerHTML).toBe('');

    const one = await mount(<QueueFlagBadgeView xagentCount={1} />);
    expect(one.querySelector('svg')).toBeTruthy();
    expect(one.textContent).toBe('');

    const multi = await mount(<QueueFlagBadgeView goal xagentCount={3} />);
    expect(multi.querySelectorAll('svg')).toHaveLength(2);
    expect(multi.textContent).toContain('3');
  });
});
