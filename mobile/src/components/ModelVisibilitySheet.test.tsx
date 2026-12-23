/**
 * @vitest-environment jsdom
 *
 * `ModelVisibilitySheet` 组件级回归 —— 覆盖**页面级用例到不了**的分支。
 *
 * 页面级用例（`SettingsPage.hiddenModels.test.tsx`）在只读态下入口是禁用的，抽屉根本
 * 打不开，故「行级只读守卫」在那一层是测不到的（防御纵深，但必须真被测过）。本文件
 * 直接挂组件，补上这层以及若干渲染性质。
 */

import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildVisibilityGroups, filterVisibilityRows, ModelVisibilitySheet } from './ModelVisibilitySheet';
import { useI18nStore } from '../i18n';
import type { RemoteVisibilityRow } from '../rpc/protocol';

const ROWS: RemoteVisibilityRow[] = [
  { slug: 'p/a', providerID: 'p', providerName: 'ProvA', label: 'Alpha', contextWindow: 128000 },
  { slug: 'p/b', providerID: 'p', providerName: 'ProvA', label: 'Beta' },
  { slug: 'q/c', providerID: 'q', providerName: 'ProvB', label: 'Gamma' },
];

describe('ModelVisibilitySheet', () => {
  let host: HTMLDivElement;
  let root: Root;

  const render = async (props: Partial<Parameters<typeof ModelVisibilitySheet>[0]> = {}): Promise<void> => {
    await act(async () => {
      root.render(
        <ModelVisibilitySheet
          open
          onClose={() => undefined}
          engineLabel="opencode"
          rows={ROWS}
          hiddenList={[]}
          loading={false}
          failed={false}
          stale={false}
          hint="hint"
          onPersist={() => undefined}
          onRetry={() => undefined}
          {...props}
        />,
      );
    });
  };
  /** 展开所有折叠分组（默认折叠是产品设计）。点击后必须 flush 一次再读 DOM。 */
  const expandAll = async (): Promise<void> => {
    const heads = Array.from(document.querySelectorAll<HTMLButtonElement>('button[aria-expanded="false"]'));
    await act(async () => {
      for (const h of heads) h.click();
      await Promise.resolve();
    });
  };
  const rows = (): HTMLButtonElement[] =>
    Array.from(document.querySelectorAll<HTMLButtonElement>('button[aria-pressed]'));

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('★ 只读态（hiddenList === undefined）：行被禁用且**点不动**（页面级到不了的守卫）', async () => {
    const onPersist = vi.fn();
    await render({ hiddenList: undefined, onPersist });
    await expandAll();
    const all = rows();
    expect(all.length, '只读态仍应列出模型（看得见、改不了）').toBeGreaterThan(0);
    for (const r of all) expect(r.disabled, '只读态每行都必须禁用').toBe(true);
    // 点一行：**绝不能**发出写入。
    await act(async () => {
      all[0]!.click();
    });
    expect(onPersist, '只读态不得产生任何写入').not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('电脑端版本较旧');
  });

  it('★ 只读态不渲染组级批量按钮（无处可写）', async () => {
    await render({ hiddenList: undefined });
    await expandAll();
    const bulk = Array.from(document.querySelectorAll('button')).filter((b) =>
      /全部隐藏|全部显示/.test(b.textContent ?? ''),
    );
    expect(bulk).toHaveLength(0);
  });

  it('目录未返回时不以 ghost 行折叠旧 variant，恢复仍移除原始别名', async () => {
    const onPersist = vi.fn();
    const hiddenList = ['gemini-4-argon-high', 'gemini-4-argon-low'];
    await render({ engineId: 'antigravity', rows: [], hiddenList, canonicalModelIds: [], onPersist });
    await expandAll();
    const items = rows();
    expect(items).toHaveLength(2);
    expect(items.every((row) => row.getAttribute('aria-pressed') === 'true')).toBe(true);
    expect(document.body.textContent).toContain('显示 0 / 2');
    await act(async () => items[0]!.click());
    expect(onPersist).toHaveBeenCalledWith({ remove: ['gemini-4-argon-high'] });
  });

  it('隐藏行仍列出、标为已隐藏，且点击发 remove（点得回来）', async () => {
    const onPersist = vi.fn();
    await render({ hiddenList: ['p/a'], onPersist });
    await expandAll();
    const a = rows().find((r) => (r.getAttribute('aria-label') ?? '').startsWith('Alpha'));
    expect(a, '隐藏项必须在列表里').toBeTruthy();
    expect(a?.getAttribute('aria-pressed')).toBe('true');
    await act(async () => {
      a!.click();
    });
    expect(onPersist).toHaveBeenCalledWith({ remove: ['p/a'] });
  });

  it('未隐藏行点击发 add', async () => {
    const onPersist = vi.fn();
    await render({ hiddenList: [], onPersist });
    await expandAll();
    const b = rows().find((r) => (r.getAttribute('aria-label') ?? '').startsWith('Beta'));
    await act(async () => {
      b!.click();
    });
    expect(onPersist).toHaveBeenCalledWith({ add: ['p/b'] });
  });

  it('★ 组头**同时**呈现「全部隐藏」与「全部显示」两个按钮（不是按状态切换的单按钮）', async () => {
    // 用户明确否掉过切换式单按钮：「全部显示和全部隐藏是两个按钮吧？怎么少一个？」
    // 切换式只呈现一个动作，另一个的存在与位置无从得知 —— 用户得先反推当前态才知道
    // 点下去会发生什么。双按钮是**可发现性**优先，与桌面组头一一对应。
    await render({ hiddenList: [] });
    await expandAll();
    expect(
      Array.from(document.querySelectorAll('button')).filter((b) => (b.textContent ?? '').trim() === '全部隐藏'),
      '全可见时「全部隐藏」在',
    ).toHaveLength(2); // 两个 provider 各一个
    expect(
      Array.from(document.querySelectorAll('button')).filter((b) => (b.textContent ?? '').trim() === '全部显示'),
      '★ 全可见时「全部显示」**也必须在场**（切换式写法下它此刻是缺席的）',
    ).toHaveLength(2);
  });

  it('★ 全部已隐藏时两个按钮仍在场（不因状态而隐藏其一）', async () => {
    await render({ hiddenList: ['p/a', 'p/b', 'q/c'] });
    await expandAll();
    expect(
      Array.from(document.querySelectorAll('button')).filter((b) => (b.textContent ?? '').trim() === '全部隐藏'),
    ).toHaveLength(2);
    expect(
      Array.from(document.querySelectorAll('button')).filter((b) => (b.textContent ?? '').trim() === '全部显示'),
    ).toHaveLength(2);
  });

  it('组级批量只报本组（不整表）：点「全部隐藏」发 add', async () => {
    const onPersist = vi.fn();
    await render({ hiddenList: [], onPersist });
    await expandAll();
    const hideAll = Array.from(document.querySelectorAll('button')).filter(
      (b) => (b.textContent ?? '').trim() === '全部隐藏',
    );
    expect(hideAll.length).toBeGreaterThan(0);
    await act(async () => {
      hideAll[0]!.click();
    });
    // 只报 ProvA 的两个 slug，不含 q/c。
    expect(onPersist).toHaveBeenCalledWith({ add: ['p/a', 'p/b'] });
    expect(JSON.stringify(onPersist.mock.calls[0]![0])).not.toContain('q/c');
  });

  it('组级批量：「全部显示」发 remove（含本就已隐藏的项）', async () => {
    const onPersist = vi.fn();
    await render({ hiddenList: ['p/a', 'p/b'], onPersist });
    await expandAll();
    const showAll = Array.from(document.querySelectorAll('button')).filter(
      (b) => (b.textContent ?? '').trim() === '全部显示',
    );
    expect(showAll.length).toBeGreaterThan(0);
    await act(async () => {
      showAll[0]!.click();
    });
    expect(onPersist).toHaveBeenCalledWith({ remove: ['p/a', 'p/b'] });
  });

  it('组级按钮尺寸收敛为紧凑胶囊（用户反馈「按钮太大」）', async () => {
    // 双按钮比单按钮宽，故必须收紧尺寸；h-7 = 28px 是本仓触控热区下限（ui.md 296）。
    // 断言写在类名上：改回 h-9 / text-[12px] / px-3 会让本用例转红。
    await render({ hiddenList: [] });
    await expandAll();
    const bulk = Array.from(document.querySelectorAll('button')).filter((b) =>
      /^(全部隐藏|全部显示)$/.test((b.textContent ?? '').trim()),
    );
    expect(bulk.length).toBeGreaterThan(0);
    for (const b of bulk) {
      expect(b.className, '紧凑高度').toContain('h-7');
      expect(b.className, '紧凑字号').toContain('text-[11.5px]');
      expect(b.className, '紧凑内边距').toContain('px-2.5');
      expect(b.className, '不得回退到旧的大尺寸').not.toContain('h-9');
    }
  });

  it('搜索：命中 slug / 展示名 / provider 名；无命中给空态', async () => {
    await render();
    await expandAll();
    const input = document.querySelector('input') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    const type = async (v: string): Promise<void> => {
      await act(async () => {
        setter?.call(input, v);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };
    await type('Gamma'); // 展示名
    expect(rows()).toHaveLength(1);
    await type('q/c'); // slug
    expect(rows()).toHaveLength(1);
    await type('ProvA'); // provider 名
    expect(rows()).toHaveLength(2);
    await type('no-such-model');
    expect(rows()).toHaveLength(0);
    expect(document.body.textContent).toContain('无匹配模型');
  });

  it('加载态显示 spinner；失败态显示重试并回调', async () => {
    await render({ loading: true });
    expect(document.body.textContent).toContain('加载中');
    const onRetry = vi.fn();
    await render({ loading: false, failed: true, onRetry });
    expect(document.body.textContent).toContain('模型目录加载失败');
    const retry = Array.from(document.querySelectorAll('button')).find(
      (b) => (b.textContent ?? '').trim() === '重试',
    );
    await act(async () => {
      retry!.click();
    });
    expect(onRetry).toHaveBeenCalled();
  });

  it.each([
    { rows: [], failed: false, name: '目录为空' },
    { rows: [ROWS[0]!], failed: false, name: '目录缺少该模型' },
    { rows: [], failed: true, name: '目录刷新失败' },
  ])('$name时隐藏 slug 仍可恢复', async ({ rows: catalogRows, failed }) => {
    const onPersist = vi.fn();
    await render({ rows: catalogRows, failed, hiddenList: ['ghost-model'], onPersist });
    await expandAll();
    const ghost = rows().find((row) => row.getAttribute('aria-label')?.startsWith('ghost-model'));
    expect(ghost).toBeTruthy();
    await act(async () => ghost?.click());
    expect(onPersist).toHaveBeenCalledWith({ remove: ['ghost-model'] });
  });

  it('真实空目录给空态、**不给重试**（载荷权威，点了也还是空）', async () => {
    await render({ rows: [] });
    expect(document.body.textContent).toContain('该引擎目录里没有可管理的模型');
    const retry = Array.from(document.querySelectorAll('button')).find(
      (b) => (b.textContent ?? '').trim() === '重试',
    );
    expect(retry, '空目录不是失败，不该出现重试').toBeUndefined();
  });

  it('陈旧态（上次结果）列表仍渲染 + 可重试', async () => {
    const onRetry = vi.fn();
    await render({ stale: true, onRetry });
    await expandAll();
    expect(rows().length, '陈旧不是失败：列表照常可用').toBeGreaterThan(0);
    expect(document.body.textContent).toContain('目录刷新失败');
  });

  it('计数与分组计数如实反映隐藏数', async () => {
    await render({ hiddenList: ['p/a'] });
    // 顶栏：显示 2 / 3。
    expect(document.body.textContent).toContain('显示 2 / 3');
    // ProvA 组头：1/2。
    expect(document.body.textContent).toContain('1/2');
  });

  it('单个 provider 时默认展开（折叠控件不携带信息）', async () => {
    await render({ rows: [ROWS[0]!] });
    // 只有一个组 → 无需点击即可见行。
    expect(rows()).toHaveLength(1);
  });

  it('★ 抽屉在目录加载中打开、目录随后落地 → 单 provider 仍自动展开（不能一行都不显示）', async () => {
    // 入口只依赖 selectedEngine，目录 RPC 实测 4–46s —— 抽屉完全可能在加载中就被打开。
    // 若「单组自动展开」只看 `[open]`，目录落地后 effect 不再重跑 → 用户看到 0 行。
    await render({ rows: [], loading: true });
    expect(rows()).toHaveLength(0);
    // 目录落地（仍是加载中→完成，单 provider）。
    await render({ rows: [ROWS[0]!], loading: false });
    expect(rows(), '目录落地后应自动展开那唯一一组').toHaveLength(1);
  });

  it('ghost 行在加载中不播种，真实目录到达后单 provider 自动展开', async () => {
    await render({ rows: [], hiddenList: ['ghost-model'], loading: true, catalogRows: [] });
    await render({ rows: [ROWS[0]!], hiddenList: ['ghost-model'], loading: false, catalogRows: [ROWS[0]!] });
    expect(rows().some((row) => row.getAttribute('aria-label')?.startsWith('Alpha'))).toBe(true);
  });

  it('多 provider 目录落地后仍保持折叠（不擅自展开）', async () => {
    await render({ rows: [], loading: true });
    await render({ rows: ROWS, loading: false });
    expect(rows(), '多组应保持默认折叠').toHaveLength(0);
  });

  it('★ 同批次连点两个组头都生效（函数式更新，不互相覆盖）', async () => {
    await render();
    const heads = Array.from(document.querySelectorAll<HTMLButtonElement>('button[aria-expanded="false"]'));
    expect(heads.length).toBe(2);
    // 同一 act 批次内连点：闭包快照写法会让后一次覆盖前一次（第一组点了不展开）。
    await act(async () => {
      heads[0]!.click();
      heads[1]!.click();
      await Promise.resolve();
    });
    const expanded = Array.from(document.querySelectorAll('button[aria-expanded="true"]'));
    expect(expanded.length, '两次点击都必须生效').toBe(2);
  });

  it('无 provider 的 Codex 行用引擎名作组头，并可按引擎名搜索', async () => {
    const codexRows: RemoteVisibilityRow[] = [{ slug: 'gpt-5', providerID: '', providerName: '', label: 'GPT-5' }];
    expect(buildVisibilityGroups(codexRows, 'Codex')[0]?.name).toBe('Codex');
    expect(filterVisibilityRows(codexRows, 'codex', 'Codex')).toHaveLength(1);
    await render({ engineLabel: 'Codex', rows: codexRows });
    expect(document.body.textContent).toContain('Codex');
    expect(rows()).toHaveLength(1);
  });

  it('关闭时复位搜索与展开态（下次打开是干净态）', async () => {
    await render();
    await expandAll();
    expect(rows().length).toBeGreaterThan(0);
    await render({ open: false });
    expect(rows()).toHaveLength(0);
    await render({ open: true });
    // 重新打开：回到默认折叠（多 provider 不自动展开）。
    expect(rows()).toHaveLength(0);
  });
});
