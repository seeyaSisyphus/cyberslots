/**
 * @vitest-environment jsdom
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  EngineBuiltinAgentsBlock,
  type EngineBuiltinAgentsLabels,
} from './EngineBuiltinAgentsBlock';

const LABELS: EngineBuiltinAgentsLabels = {
  title: 'Built-in Agents',
  readonlyBadge: 'Read-only',
  inherit: 'Inherits main model',
  aliasCap: (alias, actual) => `${alias}->${actual}`,
  escapeToggle: (env) => `escape:${env}`,
  takeoverToggle: (agent, role) => `takeover:${agent}:${role}`,
  takeoverNeedsRole: (role) => `needs:${role}`,
  takeoverHint: 'takeover-hint',
  hint: (env) => `hint:${env}`,
};

describe('EngineBuiltinAgentsBlock', () => {
  let host: HTMLElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('returns null when the engine declares no built-in agents', async () => {
    await act(async () => {
      root.render(
        <EngineBuiltinAgentsBlock
          engine="codex"
          switches={[]}
          takeovers={[]}
          storedRoles={[]}
          onToggleSwitch={vi.fn()}
          onToggleTakeover={vi.fn()}
          labels={LABELS}
        />,
      );
    });
    expect(host.innerHTML).toBe('');
  });

  it('renders desktop and compact variants, escapeEnv toggles, takeover role checks, and custom slots', async () => {
    const onToggleSwitch = vi.fn();
    const onToggleTakeover = vi.fn();

    await act(async () => {
      root.render(
        <EngineBuiltinAgentsBlock
          engine="claude"
          switches={[]}
          takeovers={[]}
          storedRoles={[]}
          onToggleSwitch={onToggleSwitch}
          onToggleTakeover={onToggleTakeover}
          labels={LABELS}
        />,
      );
    });
    expect(host.textContent).toContain('Built-in Agents');
    expect(host.textContent).toContain('Read-only');
    expect(host.textContent).toContain('needs:');

    const checkboxes = host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    expect(checkboxes.length).toBeGreaterThanOrEqual(2);
    await act(async () => {
      checkboxes[0]!.click();
    });
    expect(onToggleSwitch).toHaveBeenCalledTimes(1);

    // Desktop mode with stored role present -> takeover toggle enabled and clickable
    await act(async () => {
      root.render(
        <EngineBuiltinAgentsBlock
          engine="claude"
          switches={[]}
          takeovers={[]}
          storedRoles={[{ slug: 'explorer', displayName: 'Deep Explorer' }]}
          onToggleSwitch={onToggleSwitch}
          onToggleTakeover={onToggleTakeover}
          labels={LABELS}
        />,
      );
    });
    const desktopBoxes = host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    await act(async () => {
      desktopBoxes[1]!.click();
    });
    expect(onToggleTakeover).toHaveBeenCalledTimes(1);

    // Compact mode with stored role present, evidence, renderDescription, and renderContainer
    await act(async () => {
      root.render(
        <EngineBuiltinAgentsBlock
          engine="claude"
          compact
          switches={['claude:Explore']}
          takeovers={['claude:Explore']}
          storedRoles={[{ slug: 'explorer', displayName: 'Deep Explorer' }]}
          modelLabels={{ haiku: 'Haiku 4.5', sonnet: 'Sonnet 4.5', opus: 'Opus 4.5' }}
          evidence={{ text: 'Ack', ack: true }}
          onToggleSwitch={onToggleSwitch}
          onToggleTakeover={onToggleTakeover}
          renderDescription={(d) => <em data-testid="custom-desc">{d}</em>}
          renderContainer={(children) => <section data-testid="custom-wrap">{children}</section>}
          labels={LABELS}
        />,
      );
    });
    expect(host.querySelector('[data-testid="custom-wrap"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="custom-desc"]')).not.toBeNull();
    expect(host.textContent).toContain('Ack');
    expect(host.textContent).not.toContain('needs:');

    const compactBoxes = host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    await act(async () => {
      compactBoxes[1]!.click();
    });
    expect(onToggleTakeover).toHaveBeenCalledTimes(2);

    // Non-ack evidence branch
    await act(async () => {
      root.render(
        <EngineBuiltinAgentsBlock
          engine="claude"
          compact
          switches={[]}
          takeovers={[]}
          storedRoles={[{ slug: 'explorer', displayName: 'Deep Explorer' }]}
          evidence={{ text: 'Assumed', ack: false }}
          onToggleSwitch={onToggleSwitch}
          onToggleTakeover={onToggleTakeover}
          labels={LABELS}
        />,
      );
    });
    expect(host.textContent).toContain('Assumed');
  });
});
