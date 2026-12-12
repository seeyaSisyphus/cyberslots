// @vitest-environment jsdom
/**
 * VerboseTranscriptCard — 设置「通用」页「详细过程（CLI 风格）」卡的交互契约：
 * ① 「全部引擎」是 UI 动作（把所有引擎一起写 true/false），显示态由各引擎值推导；
 * ② 逐引擎行整行可点，写入整表 patch（不碰其它字段）；
 * ③ 总开关下方「已开启 N/M」与各引擎实际值同源。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppSettings } from '@shared/types';

const mockChat = vi.hoisted(() => ({ settings: { engineOrder: ['codex', 'claude'] } }));

vi.mock('../store/chatStore', () => {
  const useChatStore = (selector: (s: typeof mockChat) => unknown): unknown => selector(mockChat);
  useChatStore.getState = (): typeof mockChat => mockChat;
  return { useChatStore };
});

import { DEFAULT_ENGINE_ORDER } from './EngineIcon';
import { VerboseTranscriptCard } from './SettingsVerboseTranscript';

let container: HTMLDivElement;
let root: Root;

function settings(verboseTranscript?: Record<string, boolean>): AppSettings {
  return {
    language: 'zh',
    themeMode: 'dark',
    engineOrder: ['codex', 'claude'],
    ...(verboseTranscript ? { verboseTranscript } : {}),
  } as unknown as AppSettings;
}

const render = (s: AppSettings, commit: (p: unknown) => void): void => {
  act(() => {
    root.render(<VerboseTranscriptCard settings={s} commit={commit as never} />);
  });
};

const rows = (): HTMLElement[] => [...container.querySelectorAll<HTMLElement>('[data-settings-row]')];
const rowOf = (label: string): HTMLElement =>
  rows().find((r) => r.textContent?.includes(label)) as HTMLElement;
const click = (el: Element): void => {
  act(() => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
};

beforeEach(() => {

  // 全新安装默认语言已改为 en（df276b09e）；本文件锚定中文文案，显式切 zh。

  setI18nLang('zh');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  vi.useRealTimers();
});

import { setI18nLang } from '../i18nLang';

describe('VerboseTranscriptCard（桌面）', () => {
  it('未开启任何引擎：总开关为关，并显示「已开启 0/N」', () => {
    render(settings(), vi.fn());
    const master = container.querySelector('[data-verbose-master-count]');
    expect(master?.textContent).toMatch(/^已开启 0\/\d+$/);
    // 全部引擎行 + 每个引擎行
    expect(rows().length).toBeGreaterThanOrEqual(2);
    expect(rows()[0]!.textContent).toContain('全部引擎');
  });

  it('逐引擎行整行可点：点行提交该引擎 true（整表 patch，不夹带其它字段）', () => {
    const commit = vi.fn();
    render(settings(), commit);
    click(rowOf('Codex'));
    expect(commit).toHaveBeenCalledTimes(1);
    expect(commit.mock.calls[0]![0]).toEqual({ verboseTranscript: { codex: true } });
  });

  it('点内层 Toggle 只提交一次（整行热区与控件不得双重触发）', () => {
    const commit = vi.fn();
    render(settings(), commit);
    const toggle = rowOf('Codex').querySelector('button[aria-label="Codex"]');
    expect(toggle).toBeTruthy();
    click(toggle!);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(commit.mock.calls[0]![0]).toEqual({ verboseTranscript: { codex: true } });
  });

  it('总开关：部分开启时点一下全部打开（写入所有引擎 true）', () => {
    const commit = vi.fn();
    render(settings({ codex: true }), commit);
    expect(container.querySelector('[data-verbose-master-count]')?.textContent).toMatch(/^已开启 1\/\d+$/);
    click(rowOf('全部引擎'));
    expect(commit).toHaveBeenCalledTimes(1);
    const patch = commit.mock.calls[0]![0] as { verboseTranscript: Record<string, boolean> };
    expect(Object.keys(patch.verboseTranscript).length).toBeGreaterThan(1);
    expect(Object.values(patch.verboseTranscript).every((v) => v === true)).toBe(true);
    expect(patch.verboseTranscript.codex).toBe(true);
    expect(patch.verboseTranscript.claude).toBe(true);
  });

  it('总开关：全部开启时点一下全部关闭（写入所有引擎 false）', () => {
    const commit = vi.fn();
    // 总开关「全开」判据要求**所有在册引擎**都开（部分开显示为关），故夹具给全表。
    render(settings(Object.fromEntries(DEFAULT_ENGINE_ORDER.map((e) => [e, true]))), commit);
    click(rowOf('全部引擎'));
    const patch = commit.mock.calls[0]![0] as { verboseTranscript: Record<string, boolean> };
    expect(Object.values(patch.verboseTranscript).every((v) => v === false)).toBe(true);
  });

  it('设置里已开启的引擎回显为开（勾选态与「已开启 N/M」同源）', () => {
    render(settings({ codex: true }), vi.fn());
    const codexToggle = rowOf('Codex').querySelector('button[aria-label="Codex"]')!;
    expect(codexToggle.className).toContain('bg-accent');
    const claudeToggle = rowOf('Claude')?.querySelector('button[aria-label="Claude"]');
    if (claudeToggle) expect(claudeToggle.className).not.toContain('bg-accent');
  });
});
