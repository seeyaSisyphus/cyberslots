/**
 * @vitest-environment jsdom
 *
 * 桌面 omp 家族「模型展示」两栏独立回归（`OmpConfigCard` / `OmpModelVisibility`）。
 *
 * omp 与 omp-rpc 共用同一二进制、同一 `~/.omp`、同一份模型目录 —— 配置卡**只有两处
 * 按引擎分叉**：卡片标题与模型展示黑名单（各自独立、互不套用）。这两处恰恰是
 * 「参数化」时最容易被顺手抹平的：标题退化成同一个名字，或两栏黑名单互写成对方那份。
 * 两者都是**静默耦合** —— 界面上看着都对，用户在 A 栏隐藏却动了 B 栏的数据；又因为
 * 主进程才是唯一真源，任何「比对两端快照」的验收同样抓不到。
 *
 * 故必须在组件层把这两处分叉分别钉住，并留一条 omp 侧的回归（防参数化把 omp 改坏）。
 */

import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  settings: {
    language: 'zh',
    ompHiddenModels: [] as string[],
    ompRpcHiddenModels: [] as string[],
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

describe('OmpConfigCard / OmpModelVisibility 两栏独立', () => {
  let host: HTMLDivElement;
  let root: Root;

  const render = async (engine: 'omp' | 'omp-rpc'): Promise<void> => {
    await act(async () => {
      root.render(<OmpConfigCard engine={engine} snap={SNAP} />);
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
    hoisted.settings.language = 'zh';
    hoisted.settings.ompHiddenModels = [];
    hoisted.settings.ompRpcHiddenModels = [];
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

  it('★ omp-rpc 卡标题取 ENGINE_LABELS["omp-rpc"]（「Oh My Pi RPC」，不是「Oh My Pi」）', async () => {
    await render('omp-rpc');
    expect(cardTitle()).toBe(ENGINE_LABELS['omp-rpc']);
    expect(cardTitle()).toBe('Oh My Pi RPC');
    // 退回共用的 omp 名就是「omp-rpc 被静默当成 omp」——本用例的唯一暴露面。
    expect(cardTitle()).not.toBe(ENGINE_LABELS.omp);
  });

  it('★ omp-rpc 卡内模型展示提示用 ompRpcHideHint（与 omp 版不是同一句）', async () => {
    // 先自证两个词典值确实不同，否则下面的断言是假守卫。
    expect(zhSettings.ompRpcHideHint).not.toBe(zhSettings.ompHideHint);
    await render('omp-rpc');
    expect(hintText()).toBe(zhSettings.ompRpcHideHint);
    expect(hintText()).not.toBe(zhSettings.ompHideHint);
  });

  it('★ omp-rpc 卡点一行眼睛 → saveSettings 只带 ompRpcHiddenModelsDelta（绝不夹带 omp 键）', async () => {
    await render('omp-rpc');
    await expandGroup('P');
    await act(async () => {
      rowBySlug('p/n')?.click();
    });
    expect(hoisted.saveSettings).toHaveBeenCalledTimes(1);
    const payload = hoisted.saveSettings.mock.calls[0]![0] as Record<string, unknown>;
    expect(payload).toEqual({ ompRpcHiddenModelsDelta: { add: ['p/n'] } });
    expect(Object.keys(payload)).toEqual(['ompRpcHiddenModelsDelta']);
  });

  it('★ 回归：engine="omp" 仍走 ompHiddenModelsDelta（参数化没把 omp 改坏）', async () => {
    await render('omp');
    expect(cardTitle()).toBe(ENGINE_LABELS.omp);
    expect(hintText()).toBe(zhSettings.ompHideHint);
    await expandGroup('P');
    await act(async () => {
      rowBySlug('p/m')?.click();
    });
    expect(hoisted.saveSettings).toHaveBeenCalledTimes(1);
    const payload = hoisted.saveSettings.mock.calls[0]![0] as Record<string, unknown>;
    expect(payload).toEqual({ ompHiddenModelsDelta: { add: ['p/m'] } });
    expect(Object.keys(payload)).toEqual(['ompHiddenModelsDelta']);
  });
});
