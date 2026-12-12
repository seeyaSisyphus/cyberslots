/**
 * @vitest-environment jsdom
 *
 * 桌面 omp「模型展示」回归（`OmpConfigCard` / `OmpModelVisibility`）。
 *
 * 标题与黑名单必须落在 omp 自己的那份数据上（引擎已无 ACP 壳）。错读成已移除的
 * omp 键会静默丢配置；主进程才是唯一真源，任何「比对两端快照」的验收同样抓不到。
 */

import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  settings: {
    language: 'zh',
    ompHiddenModels: [] as string[],
  },
  ompCatalog: null as { models: unknown[] } | null,
  loadOmpCatalog: vi.fn(),
  saveSettings: vi.fn(),
}));

vi.mock('../store/chatStore', () => ({
  useChatStore: (sel: (s: unknown) => unknown) => sel(hoisted),
}));

import { OmpConfigCard } from './SettingsView';
import { ENGINE_LABELS } from './EngineIcon';
import { zh as zhSettings } from '../i18n/domains/settings';

/** 两份名单刻意留空，用例内按需置位 —— 每次断言都看「读了哪一份」。 */
const OMP_ROWS = [
  { slug: 'p/m', provider: 'p', providerName: 'P', modelID: 'm', displayName: 'M' },
  { slug: 'p/n', provider: 'p', providerName: 'P', modelID: 'n', displayName: 'N' },
];

const SNAP = {
  installed: true,
  version: '17.1.8',
  cliPath: '/usr/local/bin/omp',
  configPath: '~/.omp',
  configExists: true,
};

import { setI18nLang } from '../i18nLang';

describe('OmpConfigCard / OmpModelVisibility 单栏口径', () => {
  let host: HTMLDivElement;
  let root: Root;

  const render = async (): Promise<void> => {
    await act(async () => {
      root.render(<OmpConfigCard snap={SNAP} />);
    });
  };
  /** 卡片标题：卡内第一个 `text-[13px] font-semibold` 的 span（`mvTitle` 在它之后）。 */
  const cardTitle = (): string | undefined =>
    Array.from(host.querySelectorAll<HTMLElement>('span')).find(
      (s) => s.className.includes('text-[13px]') && s.className.includes('font-semibold'),
    )?.textContent ?? undefined;
  /** 模型展示区提示行（`ModelVisibility` 里唯一这个字号的说明 div）。 */
  const hintText = (): string | undefined =>
    Array.from(host.querySelectorAll<HTMLElement>('div')).find(
      (d) => d.className.includes('text-[12px]') && d.className.includes('leading-5'),
    )?.textContent ?? undefined;
  /** 展开某个 provider 分组（组头按钮）。 */
  const expandGroup = async (name: string): Promise<void> => {
    const head = Array.from(host.querySelectorAll('div')).find(
      (d) => (d.textContent ?? '').startsWith(name) && d.className.includes('cursor-pointer'),
    );
    await act(async () => {
      (head as HTMLElement | undefined)?.click();
    });
  };
  /** 展示行：`title` 是 slug（眼睛是 `<span>`，不参与匹配）。 */
  const rowBySlug = (slug: string): HTMLElement | undefined =>
    Array.from(host.querySelectorAll<HTMLElement>('div[title]')).find(
      (d) => d.getAttribute('title') === slug,
    );

  beforeEach(() => {

    // 全新安装默认语言已改为 en（df276b09e）；本文件锚定中文文案，显式切 zh。

    setI18nLang('zh');
    hoisted.settings.language = 'zh';
    hoisted.settings.ompHiddenModels = [];
    hoisted.ompCatalog = { models: OMP_ROWS };
    hoisted.saveSettings.mockReset();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    // 必须 unmount：挂载态下清空 document.body 会让 vitest 记 unhandled error。
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  });

  it('★ omp 卡标题取 ENGINE_LABELS["omp"]（「Oh My Pi」）', async () => {
    await render();
    expect(cardTitle()).toBe(ENGINE_LABELS['omp']);
    expect(cardTitle()).toBe('Oh My Pi');
  });

  it('★ omp 卡内模型展示提示用 ompHideHint', async () => {
    await render();
    expect(hintText()).toBe(zhSettings.ompHideHint);
  });

  it('★ omp 卡点一行眼睛 → saveSettings 只带 ompHiddenModelsDelta', async () => {
    await render();
    await expandGroup('P');
    await act(async () => {
      rowBySlug('p/n')?.click();
    });
    expect(hoisted.saveSettings).toHaveBeenCalledTimes(1);
    const payload = hoisted.saveSettings.mock.calls[0]![0] as Record<string, unknown>;
    expect(payload).toEqual({ ompHiddenModelsDelta: { add: ['p/n'] } });
    expect(Object.keys(payload)).toEqual(['ompHiddenModelsDelta']);
  });

});
