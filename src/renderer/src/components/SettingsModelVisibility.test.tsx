/**
 * @vitest-environment jsdom
 *
 * 四新增引擎共用桌面模型展示入口：无 provider 目录也能展开，隐藏项可恢复，
 * 每次点击只写该引擎 manifest 声明的 delta 字段。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EngineId } from '@shared/types';

const hoisted = vi.hoisted(() => ({
  settings: { language: 'zh' } as Record<string, unknown>,
  saveSettings: vi.fn(),
  kimiCatalogError: undefined as string | undefined,
  kimiCatalogLoading: false,
  loadKimiCatalog: vi.fn(),
  dshCatalog: undefined as { error?: string } | undefined,
  dshCatalogLoading: false,
  loadDshCatalog: vi.fn(),
  opencodeCatalog: undefined as { error?: string } | undefined,
  opencodeCatalogLoading: false,
  loadOpencodeCatalog: vi.fn(),
  ompCatalog: undefined as { error?: string } | undefined,
  ompCatalogLoading: false,
  loadOmpCatalog: vi.fn(),
  piCatalogError: undefined as string | undefined,
  piCatalogLoading: false,
  loadPiCatalog: vi.fn(),
  antigravityCatalogError: undefined as string | undefined,
  antigravityCatalogLoading: {} as Record<string, boolean | undefined>,
  loadAntigravityCatalog: vi.fn(),
  refreshEngineConfigsTracked: vi.fn(),
  snap: undefined as { codex: { error?: string; probeState?: string; catalogProbeState?: string } } | undefined,
  rows: [
    { slug: 'm1', providerID: '', providerName: '', label: 'Model One', contextWindow: 128_000 },
    { slug: 'm2', providerID: '', providerName: '', label: 'Model Two' },
  ],
}));

vi.mock('../store/chatStore', () => ({
  useChatStore: (selector: (state: unknown) => unknown) => selector(hoisted),
}));

vi.mock('../hooks/useEngineCatalogs', () => ({
  useEngineCatalogs: () => ({ visibilityRows: () => hoisted.rows, snap: hoisted.snap }),
}));

import { EngineModelVisibility } from './SettingsModelVisibility';
import { setI18nLang } from '../i18nLang';

const CASES = [
  { engine: 'kimi', group: 'Kimi Code', field: 'kimiHiddenModels', deltaField: 'kimiHiddenModelsDelta' },
  { engine: 'dsh', group: 'DeepSeek Harness', field: 'dshHiddenModels', deltaField: 'dshHiddenModelsDelta' },
  { engine: 'codex', group: 'Codex', field: 'codexHiddenModels', deltaField: 'codexHiddenModelsDelta' },
  { engine: 'antigravity', group: 'Antigravity', field: 'antigravityHiddenModels', deltaField: 'antigravityHiddenModelsDelta' },
] as const;

describe('EngineModelVisibility · 四新增引擎', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    setI18nLang('zh');
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    hoisted.saveSettings.mockReset();
    hoisted.loadKimiCatalog.mockReset();
    hoisted.loadDshCatalog.mockReset();
    hoisted.loadOpencodeCatalog.mockReset();
    hoisted.loadOmpCatalog.mockReset();
    hoisted.loadPiCatalog.mockReset();
    hoisted.loadAntigravityCatalog.mockReset();
    hoisted.refreshEngineConfigsTracked.mockReset();
    hoisted.snap = undefined;
    hoisted.kimiCatalogError = undefined;
    hoisted.kimiCatalogLoading = false;
    hoisted.dshCatalog = undefined;
    hoisted.dshCatalogLoading = false;
    hoisted.opencodeCatalog = undefined;
    hoisted.opencodeCatalogLoading = false;
    hoisted.ompCatalog = undefined;
    hoisted.ompCatalogLoading = false;
    hoisted.piCatalogError = undefined;
    hoisted.piCatalogLoading = false;
    hoisted.antigravityCatalogError = undefined;
    hoisted.antigravityCatalogLoading = {};
    hoisted.settings = { language: 'zh' };
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  });

  const expand = async (label: string): Promise<void> => {
    const head = Array.from(host.querySelectorAll<HTMLElement>('div')).find(
      (node) => (node.textContent ?? '').startsWith(label) && node.className.includes('cursor-pointer'),
    );
    expect(head).toBeTruthy();
    await act(async () => head?.click());
  };

  const row = (slug: string): HTMLElement | undefined =>
    Array.from(host.querySelectorAll<HTMLElement>('div[title]')).find((node) => node.getAttribute('title') === slug);

  it.each(CASES)('$engine：统一入口、隐藏恢复与增量字段', async ({ engine, group, field, deltaField }) => {
    hoisted.settings = { language: 'zh', [field]: ['m1'] };
    await act(async () => root.render(<EngineModelVisibility engine={engine as EngineId} />));
    expect(host.textContent).toContain('1/2');
    await expand(group);

    expect(row('m1')).toBeTruthy();
    await act(async () => row('m1')?.click());
    expect(hoisted.saveSettings).toHaveBeenLastCalledWith({ [deltaField]: { remove: ['m1'] } });

    await act(async () => row('m2')?.click());
    const payload = hoisted.saveSettings.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(payload).toEqual({ [deltaField]: { add: ['m2'] } });
    expect(Object.keys(payload)).toEqual([deltaField]);
  });

  it('Kimi KAP 目录失败时保留错误态与重试入口', async () => {
    const originalRows = hoisted.rows;
    hoisted.rows = [];
    hoisted.kimiCatalogError = 'kap unavailable';
    try {
      await act(async () => root.render(<EngineModelVisibility engine="kimi" />));
      expect(host.textContent).toContain('模型目录加载失败');
      const retry = Array.from(host.querySelectorAll('button')).find((button) => button.textContent?.includes('重试'));
      expect(retry).toBeTruthy();
      await act(async () => retry?.click());
      expect(hoisted.loadKimiCatalog).toHaveBeenCalledWith(true);
    } finally {
      hoisted.rows = originalRows;
    }
  });

  it('DSH 目录失败时保留错误态与重试入口', async () => {
    const originalRows = hoisted.rows;
    hoisted.rows = [];
    hoisted.dshCatalog = { error: 'dsh unavailable' };
    try {
      await act(async () => root.render(<EngineModelVisibility engine="dsh" />));
      expect(host.textContent).toContain('模型目录加载失败');
      const retry = Array.from(host.querySelectorAll('button')).find((button) => button.textContent?.includes('重试'));
      await act(async () => retry?.click());
      expect(hoisted.loadDshCatalog).toHaveBeenCalledWith(true);
    } finally {
      hoisted.rows = originalRows;
    }
  });

  it.each([
    {
      engine: 'opencode',
      label: 'opencode',
      fail: () => { hoisted.opencodeCatalog = { error: 'oc down' }; },
      load: () => hoisted.loadOpencodeCatalog,
      clear: () => { hoisted.opencodeCatalog = undefined; },
    },
    {
      engine: 'omp',
      label: 'omp',
      fail: () => { hoisted.ompCatalog = { error: 'omp down' }; },
      load: () => hoisted.loadOmpCatalog,
      clear: () => { hoisted.ompCatalog = undefined; },
    },
    {
      engine: 'pi',
      label: 'pi',
      fail: () => { hoisted.piCatalogError = 'pi down'; },
      load: () => hoisted.loadPiCatalog,
      clear: () => { hoisted.piCatalogError = undefined; },
    },
    {
      engine: 'antigravity',
      label: 'antigravity',
      fail: () => { hoisted.antigravityCatalogError = 'agy down'; },
      load: () => hoisted.loadAntigravityCatalog,
      clear: () => { hoisted.antigravityCatalogError = undefined; },
    },
  ] as const)('$label 目录失败时保留错误态与重试入口', async ({ engine, fail, load, clear }) => {
    const originalRows = hoisted.rows;
    hoisted.rows = [];
    fail();
    try {
      await act(async () => root.render(<EngineModelVisibility engine={engine as EngineId} />));
      expect(host.textContent).toContain('模型目录加载失败');
      const retry = Array.from(host.querySelectorAll('button')).find((button) => button.textContent?.includes('重试'));
      expect(retry).toBeTruthy();
      await act(async () => retry?.click());
      expect(load()).toHaveBeenCalledWith(true);
    } finally {
      clear();
      hoisted.rows = originalRows;
    }
  });

  it('Codex 配置解析失败显示错误并强制刷新配置', async () => {
    const originalRows = hoisted.rows;
    hoisted.rows = [];
    hoisted.snap = { codex: { error: 'bad toml' } };
    try {
      await act(async () => root.render(<EngineModelVisibility engine="codex" />));
      expect(host.textContent).toContain('模型目录加载失败');
      const retry = Array.from(host.querySelectorAll('button')).find((button) => button.textContent?.includes('重试'));
      expect(retry).toBeTruthy();
      await act(async () => retry?.click());
      expect(hoisted.refreshEngineConfigsTracked).toHaveBeenCalledWith(true);
    } finally {
      hoisted.rows = originalRows;
    }
  });

  it('配置探测中的 unknown 是加载态，不误报目录失败', async () => {
    const originalRows = hoisted.rows;
    hoisted.rows = [];
    hoisted.snap = { codex: { probeState: 'unknown', catalogProbeState: 'unknown' } };
    try {
      await act(async () => root.render(<EngineModelVisibility engine="codex" />));
      expect(host.textContent).toContain('加载中');
      expect(host.textContent).not.toContain('模型目录加载失败');
      const retry = Array.from(host.querySelectorAll('button')).find((button) => button.textContent?.includes('重试'));
      await act(async () => retry?.click());
      expect(hoisted.refreshEngineConfigsTracked).toHaveBeenCalledWith(true);
    } finally {
      hoisted.rows = originalRows;
    }
  });

  it('已有目录行但仍在加载时禁用重试', async () => {
    hoisted.piCatalogError = 'pi offline';
    hoisted.piCatalogLoading = true;
    await act(async () => root.render(<EngineModelVisibility engine="pi" />));
    const retry = Array.from(host.querySelectorAll('button')).find((button) => button.textContent?.includes('重试'));
    expect(retry?.disabled).toBe(true);
  });

  it('目录为空且已有隐藏 slug 时仍展示恢复入口', async () => {
    const originalRows = hoisted.rows;
    hoisted.rows = [];
    hoisted.settings = { language: 'zh', codexHiddenModels: ['hidden/only'] };
    try {
      await act(async () => root.render(<EngineModelVisibility engine="codex" />));
      await expand('Codex');
      expect(row('hidden/only')).toBeTruthy();
      await act(async () => row('hidden/only')?.click());
      expect(hoisted.saveSettings).toHaveBeenCalledWith({ codexHiddenModelsDelta: { remove: ['hidden/only'] } });
    } finally {
      hoisted.rows = originalRows;
    }
  });

  it('目录非空但缺少隐藏 slug 时也保留恢复入口', async () => {
    const originalRows = hoisted.rows;
    hoisted.rows = [{ slug: 'm1', providerID: '', providerName: '', label: 'Model One' }];
    hoisted.settings = { language: 'zh', codexHiddenModels: ['hidden/missing'] };
    try {
      await act(async () => root.render(<EngineModelVisibility engine="codex" />));
      await expand('Codex');
      expect(row('hidden/missing')).toBeTruthy();
      await act(async () => row('hidden/missing')?.click());
      expect(hoisted.saveSettings).toHaveBeenCalledWith({ codexHiddenModelsDelta: { remove: ['hidden/missing'] } });
    } finally {
      hoisted.rows = originalRows;
    }
  });

  it('目录加载中显示加载态并隐藏行', async () => {
    const originalRows = hoisted.rows;
    hoisted.rows = [];
    hoisted.opencodeCatalogLoading = true;
    try {
      await act(async () => root.render(<EngineModelVisibility engine="opencode" />));
      expect(host.textContent).toContain('加载中');
      expect(host.textContent).not.toContain('模型目录加载失败');
    } finally {
      hoisted.opencodeCatalogLoading = false;
      hoisted.rows = originalRows;
    }
  });
});
