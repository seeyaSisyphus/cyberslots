// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EngineCompatBanner } from './EngineCompatBanner';
import { useChatStore } from '../store/chatStore';

let container: HTMLDivElement;
let root: Root;

describe('EngineCompatBanner', () => {
  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    useChatStore.setState({
      compatAudit: null,
      cliVersions: null,
      settingsOpen: false,
      settingsFocusEngine: null,
    });
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it('renders non-blocking warning for uncertified CLI, opens diagnostics, and supports dismiss', () => {
    useChatStore.setState({
      cliVersions: {
        versions: [{ engine: 'pi', current: '9.9.9-test', state: 'current', channel: 'npm' }],
        updating: [],
        queued: [],
      },
    });

    act(() => {
      root.render(<EngineCompatBanner engine="pi" />);
    });

    const banner = container.querySelector('[data-testid="engine-compat-banner"]');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain('9.9.9-test');

    const buttons = banner?.querySelectorAll('button') ?? [];
    expect(buttons.length).toBe(2);

    act(() => {
      buttons[0]!.click();
    });
    expect(useChatStore.getState().settingsOpen).toBe(true);
    expect(useChatStore.getState().settingsFocusEngine).toBe('pi');

    act(() => {
      buttons[1]!.click();
    });
    expect(container.querySelector('[data-testid="engine-compat-banner"]')).toBeNull();
  });

  it('re-appears automatically when new live compatAudit degradation arrives after dismiss', () => {
    useChatStore.setState({
      compatAudit: {
        logFile: '/tmp/compat.jsonl',
        engines: {
          pi: [{ kind: 'unknown-event', detail: 'event:v2_alpha', count: 1, firstTs: 1, lastTs: 10 }],
        },
      },
    });

    act(() => {
      root.render(<EngineCompatBanner engine="pi" />);
    });
    const dismissBtn = container.querySelectorAll('[data-testid="engine-compat-banner"] button')[1] as HTMLButtonElement;
    act(() => {
      dismissBtn.click();
    });
    expect(container.querySelector('[data-testid="engine-compat-banner"]')).toBeNull();

    act(() => {
      useChatStore.setState({
        compatAudit: {
          logFile: '/tmp/compat.jsonl',
          engines: {
            pi: [{ kind: 'unknown-event', detail: 'event:v2_beta', count: 2, firstTs: 1, lastTs: 20 }],
          },
        },
      });
    });
    const reopened = container.querySelector('[data-testid="engine-compat-banner"]');
    expect(reopened).not.toBeNull();
    expect(reopened?.textContent).toContain('event:v2_beta');
  });
});
