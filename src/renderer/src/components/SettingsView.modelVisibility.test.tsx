/**
 * @vitest-environment jsdom
 *
 * 桌面「模型展示」写入语义回归（`SettingsView` 的 `ModelVisibility`）。
 *
 * 最要紧的一条：**写入不得夹带派生元素**。
 * 原实现每次 toggle 都拿**本地目录**对整个全局黑名单做一次「清理不在目录里的残留」，
 * 再整表下发。而本地目录可以是**残缺的**（`loadOpencodeCatalog` 把加载失败也缓存成
 * `{models: []}`），于是：对端隐藏的模型会在一次**无关的点击**里被 GC 掉，且两端都
 * 一致地显示错误结果（主进程权威）—— 任何「比对两端快照」的验收都抓不到。
 *
 * 这组用例把它钉死：无论本地目录多残缺，`onPersist` 只允许出现**用户真的点过**的 slug。
 */

import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../store/chatStore', () => ({
  useChatStore: (sel: (s: unknown) => unknown) =>
    sel({
      settings: {
        opencodeHiddenModels: [],
        language: 'zh',
      },
      saveSettings: vi.fn(),
      opencodeCatalog: null,
      ompCatalog: null,
      loadOpencodeCatalog: vi.fn(),
      loadOmpCatalog: vi.fn(),
    }),
}));

import { ModelVisibility } from './SettingsModelVisibility';

const ROWS = [
  { slug: 'p/m', providerID: 'p', providerName: 'P', label: 'M' },
  { slug: 'p/n', providerID: 'p', providerName: 'P', label: 'N' },
  { slug: 'q/o', providerID: 'q', providerName: 'Q', label: 'O' },
];

import { setI18nLang } from '../i18nLang';

describe('ModelVisibility 写入语义', () => {
  let host: HTMLDivElement;
  let root: Root;

  const render = async (rows: typeof ROWS, hiddenList: string[], onPersist: (d: unknown) => void): Promise<void> => {
    await act(async () => {
      root.render(<ModelVisibility rows={rows} hiddenList={hiddenList} hint="hint" onPersist={onPersist} />);
    });
  };
  /** 展开某个 provider 分组（组头按钮）。 */
  const expandGroup = async (name: string): Promise<void> => {
    const head = Array.from(host.querySelectorAll('div')).find(
      (d) => (d.textContent ?? '').startsWith(name) && d.className.includes('cursor-pointer'),
    );
    await act(async () => {
      (head as HTMLElement | undefined)?.click();
    });
  };
  /** 行按钮：按 label 文本定位（行内第一个 span 是模型名）。 */
  const rowByLabel = (label: string): HTMLElement | undefined =>
    Array.from(host.querySelectorAll<HTMLElement>('div[title]')).find((d) => d.getAttribute('title') !== null && (d.textContent ?? '').includes(label));

  beforeEach(() => {

    // 全新安装默认语言已改为 en（df276b09e）；本文件锚定中文文案，显式切 zh。

    setI18nLang('zh');
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  });

  it('★ 本地目录残缺时，点一行**绝不**波及目录外的 slug（不夹带派生清理）', async () => {
    // 全局黑名单里有 q/o（对端隐藏的），但本地目录此刻**缺** q/o（provider 掉线/加载失败）。
    const onPersist = vi.fn();
    await render([ROWS[0]!, ROWS[1]!], ['p/m', 'q/o'], onPersist);
    await expandGroup('P');
    // 点 p/m（当前已隐藏 → 用户要「显示」）。
    const row = rowByLabel('M');
    await act(async () => {
      (row as HTMLElement | undefined)?.click();
    });
    expect(onPersist).toHaveBeenCalledTimes(1);
    const delta = onPersist.mock.calls[0]![0] as { add?: string[]; remove?: string[] };
    // 只报被点过的 p/m。
    expect(delta).toEqual({ remove: ['p/m'] });
    // **绝不**提及 q/o —— 旧实现会在这里把它 GC 掉（静默丢数据）。
    expect(JSON.stringify(delta)).not.toContain('q/o');
  });

  it('★ 单行 toggle 发增量，不发整表数组', async () => {
    const onPersist = vi.fn();
    await render(ROWS, [], onPersist);
    await expandGroup('P');
    await act(async () => {
      (rowByLabel('M') as HTMLElement | undefined)?.click();
    });
    const arg = onPersist.mock.calls[0]![0];
    expect(Array.isArray(arg), '必须是增量对象，不是整表数组').toBe(false);
    expect(arg).toEqual({ add: ['p/m'] });
  });

  it('★ 组级批量只报本组的 slug（不整表下发）', async () => {
    const onPersist = vi.fn();
    await render(ROWS, [], onPersist);
    await expandGroup('P');
    // 组头的「全部隐藏」按钮。
    const bulk = Array.from(host.querySelectorAll('button')).find((b) => (b.textContent ?? '').trim() === '全部隐藏');
    await act(async () => {
      (bulk as HTMLElement | undefined)?.click();
    });
    expect(onPersist).toHaveBeenCalledWith({ add: ['p/m', 'p/n'] });
    // q/o 属于别的组，不得出现在本次载荷里。
    expect(JSON.stringify(onPersist.mock.calls[0]![0])).not.toContain('q/o');
  });

  it('组级「全部显示」发 remove（含对端隐藏但本地目录缺的项之外的全部本组项）', async () => {
    const onPersist = vi.fn();
    await render(ROWS, ['p/m', 'p/n'], onPersist);
    await expandGroup('P');
    const bulk = Array.from(host.querySelectorAll('button')).find((b) => (b.textContent ?? '').trim() === '全部显示');
    await act(async () => {
      (bulk as HTMLElement | undefined)?.click();
    });
    expect(onPersist).toHaveBeenCalledWith({ remove: ['p/m', 'p/n'] });
  });
});
