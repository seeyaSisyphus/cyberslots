/**
 * @vitest-environment jsdom
 *
 * Claude 引擎设置「技能提案（ProposeSkills）」开关：
 *  - 探针只在点「检测支持」时跑；未检测时开关禁用；
 *  - supported=true + envState unset → 可开启；
 *  - 应用设置已开 + supported=false → 仍可关闭（关闭永远可点）；
 *  - 用户 env 显式 off / remote 为空 → 开关禁用并显示对应提示。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  settings: {
    language: 'zh',
    claudeSkillProposals: false,
    claudeMcpConfig: '',
    claudeCliPath: '',
  },
  saveSettings: vi.fn(),
  refreshEngineConfigs: vi.fn(),
  probe: vi.fn(),
}));

vi.mock('../store/chatStore', () => ({
  useChatStore: (sel: (s: unknown) => unknown) => sel(hoisted),
}));

import { ClaudeConfigCard } from './SettingsView';

const SNAP = {
  installed: true,
  version: '2.1.296',
  cliPath: '/usr/local/bin/claude',
  loggedIn: true,
  authMethod: 'oauth' as const,
};

let host: HTMLDivElement;
let root: Root;

function buttonByText(text: string): HTMLButtonElement | undefined {
  return Array.from(host.querySelectorAll('button')).find((b) => (b.textContent ?? '').includes(text)) as
    | HTMLButtonElement
    | undefined;
}

function toggleButton(): HTMLButtonElement | undefined {
  return Array.from(host.querySelectorAll('button')).find(
    (b) => b.className.includes('h-5') && b.className.includes('w-9'),
  ) as HTMLButtonElement | undefined;
}

async function render(snap = SNAP): Promise<void> {
  await act(async () => {
    root.render(<ClaudeConfigCard snap={snap} />);
  });
}

async function probe(supported: boolean | null, envState: string): Promise<void> {
  hoisted.probe.mockResolvedValue({ supported, envState });
  await act(async () => {
    buttonByText('检测支持')?.click();
    await Promise.resolve();
  });
}

beforeEach(() => {

  // 全新安装默认语言已改为 en（df276b09e）；本文件锚定中文文案，显式切 zh。

  setI18nLang('zh');
  hoisted.settings.claudeSkillProposals = false;
  hoisted.saveSettings.mockReset();
  hoisted.probe.mockReset();
  (window as unknown as { cyberslots?: unknown }).cyberslots = {
    claudeSkillProposalsProbe: hoisted.probe,
  };
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  delete (window as unknown as { cyberslots?: unknown }).cyberslots;
  vi.restoreAllMocks();
});

import { setI18nLang } from '../i18nLang';

describe('ClaudeConfigCard — ProposeSkills 开关', () => {
  it('未检测时开关禁用；检测支持后 supported=true + unset 可开启', async () => {
    await render();
    expect(toggleButton()?.disabled).toBe(true);
    expect(host.textContent).toContain('未检测');

    await probe(true, 'unset');
    expect(host.textContent).toContain('CLI 支持');
    expect(toggleButton()?.disabled).toBe(false);

    await act(async () => {
      toggleButton()?.click();
    });
    expect(hoisted.saveSettings).toHaveBeenCalledWith({ claudeSkillProposals: true });
  });

  it('应用设置已开 + supported=false：仍可关闭（关闭永远可点）', async () => {
    hoisted.settings.claudeSkillProposals = true;
    await render();
    await probe(false, 'unset');
    expect(host.textContent).toContain('CLI 不支持');
    expect(toggleButton()?.disabled).toBe(false);

    await act(async () => {
      toggleButton()?.click();
    });
    expect(hoisted.saveSettings).toHaveBeenCalledWith({ claudeSkillProposals: false });
  });

  it('用户 env 显式关闭：开关禁用并提示不会覆盖', async () => {
    await render();
    await probe(true, 'off');
    expect(toggleButton()?.disabled).toBe(true);
    expect(host.textContent).toContain('用户环境已显式关闭');
  });

  it('用户 settings remote 为空：开关禁用并提示先删除/填写', async () => {
    await render();
    await probe(true, 'remote-empty');
    expect(toggleButton()?.disabled).toBe(true);
    expect(host.textContent).toContain('CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE 为空');
  });

  it('CLI 入口变化 → 旧探针结论作废，回到未检测', async () => {
    await render();
    await probe(true, 'unset');
    expect(host.textContent).toContain('CLI 支持');
    expect(toggleButton()?.disabled).toBe(false);

    await act(async () => {
      root.render(<ClaudeConfigCard snap={{ ...SNAP, cliPath: '/old/claude' }} />);
    });
    expect(host.textContent).toContain('未检测');
    expect(toggleButton()?.disabled).toBe(true);
  });
});
