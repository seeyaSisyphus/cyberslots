// @vitest-environment jsdom
/**
 * SearchPanel 替换链路回归：
 *  - 搜索出结果后展开替换行、输入替换串、点「全部替换」；
 *  - fs:replace 必须收到「已执行查询」参数 + 当前结果文件清单（单文件不弹确认）；
 *  - 多文件全部替换先走应用内确认，取消时不得写盘；
 *  - 替换成功后自动按同一查询重搜（结果与统计跟手刷新）。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import SearchPanel from './SearchPanel';
import { confirmAction } from '../../store/confirmStore';
import { resetAllRightPanelMemoryForTest } from '../../store/rightPanelMemoryStore';
import { useToastStore } from '../../store/toastStore';

// 多文件替换的确认框是 App 根部常驻组件；这里只测调用语义，直接替换 confirmAction。
vi.mock('../../store/confirmStore', () => ({ confirmAction: vi.fn() }));

const roots: Root[] = [];

async function mount(ui: React.ReactElement): Promise<{ container: HTMLDivElement; root: Root }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(ui);
  });
  return { container, root };
}

/** React 受控输入：必须走原生 value setter + input 事件，直接改 .value 不触发 onChange。 */
async function typeInto(input: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const flush = async (): Promise<void> => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
};

let fsSearch: ReturnType<typeof vi.fn>;
let fsReplace: ReturnType<typeof vi.fn>;

beforeEach(() => {
  resetAllRightPanelMemoryForTest();
  fsSearch = vi.fn().mockResolvedValue({
    files: [{ path: '/proj/a.ts', relPath: 'a.ts', hits: [{ line: 1, text: 'const needle = 1;' }] }],
    hitCount: 1,
    truncated: false,
    scanned: 1,
  });
  fsReplace = vi.fn().mockResolvedValue({
    files: [{ path: '/proj/a.ts', relPath: 'a.ts', replacements: 1 }],
    replacementCount: 1,
    failed: [],
  });
  Object.assign(window, { cyberslots: { fsSearch, fsReplace } });
  vi.mocked(confirmAction).mockReset().mockResolvedValue(true);
  act(() => useToastStore.getState().dismiss());
});

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('SearchPanel 搜索替换', () => {
  it('单文件全部替换：按已执行查询与结果文件下发 fs:replace，成功后自动重搜', async () => {
    const { container } = await mount(<SearchPanel sessionId="s1" roots={['/proj']} width={360} hidden={false} />);

    const searchInput = container.querySelector('input[placeholder*="搜索工作区"]') as HTMLInputElement;
    expect(searchInput).toBeTruthy();
    await typeInto(searchInput, 'needle');
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flush();
    expect(fsSearch).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('a.ts');

    const toggle = container.querySelector('button[aria-label="展开/收起替换"]') as HTMLButtonElement;
    expect(toggle).toBeTruthy();
    // 展开态是模块级记忆：只在未展开时点开（避免用例顺序改变后反而收起）。
    if (!container.querySelector('input[aria-label="替换为（正则支持 $1）"]')) {
      await act(async () => {
        toggle.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
    }
    const replaceInput = container.querySelector('input[aria-label="替换为（正则支持 $1）"]') as HTMLInputElement;
    expect(replaceInput).toBeTruthy();
    await typeInto(replaceInput, 'earth');
    // AB 保留大小写开关必须原样透传到主进程。
    await act(async () => {
      (container.querySelector('button[aria-label="保留大小写"]') as HTMLButtonElement).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    const replaceAll = container.querySelector('button[aria-label="全部替换"]') as HTMLButtonElement;
    expect(replaceAll).toBeTruthy();
    expect(replaceAll.disabled).toBe(false);
    await act(async () => {
      replaceAll.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    expect(fsReplace).toHaveBeenCalledTimes(1);
    expect(fsReplace).toHaveBeenCalledWith('/proj', {
      query: 'needle',
      replaceText: 'earth',
      caseSensitive: false,
      regex: false,
      preserveCase: true,
      files: ['/proj/a.ts'],
    });
    // 替换后按同一查询重搜（第二次 fsSearch），统计行保持。
    expect(fsSearch).toHaveBeenCalledTimes(2);
    expect(useToastStore.getState().active?.message).toContain('已替换 1 处');
  });

  it('查询改了但未重搜：全部替换锁住，不误替换新查询', async () => {
    const { container } = await mount(<SearchPanel sessionId="s1" roots={['/proj']} width={360} hidden={false} />);
    const searchInput = container.querySelector('input[placeholder*="搜索工作区"]') as HTMLInputElement;
    await typeInto(searchInput, 'needle');
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flush();

    // 替换行展开态是模块级记忆（VS Code 同款）：若上一用例已展开，这里不能再点
    // 一次（会收起），只在未展开时点开。
    if (!container.querySelector('input[aria-label="替换为（正则支持 $1）"]')) {
      await act(async () => {
        (container.querySelector('button[aria-label="展开/收起替换"]') as HTMLButtonElement).dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
    }
    // 改了查询但没回车：替换按钮必须禁用，避免拿旧结果替换新查询。
    await typeInto(searchInput, 'needle2');
    const replaceAll = container.querySelector('button[aria-label="全部替换"]') as HTMLButtonElement;
    expect(replaceAll.disabled).toBe(true);
    expect(container.textContent).toContain('查询已修改，请先回车重新搜索');
    expect(fsReplace).not.toHaveBeenCalled();
  });

  it('多文件全部替换：先弹确认，确认后按归属根下发全部结果文件', async () => {
    fsSearch.mockResolvedValue({
      files: [
        { path: '/proj/a.ts', relPath: 'a.ts', hits: [{ line: 1, text: 'const needle = 1;' }] },
        { path: '/proj/b.ts', relPath: 'b.ts', hits: [{ line: 2, text: 'let needle = 2;' }] },
      ],
      hitCount: 2,
      truncated: false,
      scanned: 2,
    });
    fsReplace.mockResolvedValue({
      files: [
        { path: '/proj/a.ts', relPath: 'a.ts', replacements: 1 },
        { path: '/proj/b.ts', relPath: 'b.ts', replacements: 1 },
      ],
      replacementCount: 2,
      failed: [],
    });
    const { container } = await mount(<SearchPanel sessionId="s1" roots={['/proj']} width={360} hidden={false} />);
    const searchInput = container.querySelector('input[placeholder*="搜索工作区"]') as HTMLInputElement;
    await typeInto(searchInput, 'needle');
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flush();
    if (!container.querySelector('input[aria-label="替换为（正则支持 $1）"]')) {
      await act(async () => {
        (container.querySelector('button[aria-label="展开/收起替换"]') as HTMLButtonElement).dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
    }
    await typeInto(container.querySelector('input[aria-label="替换为（正则支持 $1）"]') as HTMLInputElement, 'earth');

    await act(async () => {
      (container.querySelector('button[aria-label="全部替换"]') as HTMLButtonElement).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    expect(confirmAction).toHaveBeenCalledTimes(1);
    expect(vi.mocked(confirmAction).mock.calls[0]![0].message).toContain('2 个结果文件');
    expect(fsReplace).toHaveBeenCalledTimes(1);
    expect(fsReplace.mock.calls[0]![1]).toMatchObject({
      query: 'needle',
      replaceText: 'earth',
      files: ['/proj/a.ts', '/proj/b.ts'],
    });
  });

  it('多文件确认取消：不写盘、不重搜', async () => {
    fsSearch.mockResolvedValue({
      files: [
        { path: '/proj/a.ts', relPath: 'a.ts', hits: [{ line: 1, text: 'needle' }] },
        { path: '/proj/b.ts', relPath: 'b.ts', hits: [{ line: 1, text: 'needle' }] },
      ],
      hitCount: 2,
      truncated: false,
      scanned: 2,
    });
    vi.mocked(confirmAction).mockResolvedValue(false);
    const { container } = await mount(<SearchPanel sessionId="s1" roots={['/proj']} width={360} hidden={false} />);
    const searchInput = container.querySelector('input[placeholder*="搜索工作区"]') as HTMLInputElement;
    await typeInto(searchInput, 'needle');
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flush();
    if (!container.querySelector('input[aria-label="替换为（正则支持 $1）"]')) {
      await act(async () => {
        (container.querySelector('button[aria-label="展开/收起替换"]') as HTMLButtonElement).dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
    }
    await act(async () => {
      (container.querySelector('button[aria-label="全部替换"]') as HTMLButtonElement).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    expect(confirmAction).toHaveBeenCalledTimes(1);
    expect(fsReplace).not.toHaveBeenCalled();
    expect(fsSearch).toHaveBeenCalledTimes(1);
  });

  it('逐文件失败原因常驻结果区（不只是一闪而过的 toast）', async () => {
    fsReplace.mockResolvedValue({
      files: [],
      replacementCount: 0,
      failed: [{ path: '/proj/a.ts', relPath: 'a.ts', message: '路径命中敏感目录规则' }],
    });
    const { container } = await mount(<SearchPanel sessionId="s1" roots={['/proj']} width={360} hidden={false} />);
    const searchInput = container.querySelector('input[placeholder*="搜索工作区"]') as HTMLInputElement;
    await typeInto(searchInput, 'needle');
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flush();
    if (!container.querySelector('input[aria-label="替换为（正则支持 $1）"]')) {
      await act(async () => {
        (container.querySelector('button[aria-label="展开/收起替换"]') as HTMLButtonElement).dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
    }
    await act(async () => {
      (container.querySelector('button[aria-label="全部替换"]') as HTMLButtonElement).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    expect(container.textContent).toContain('以下文件未替换（1）');
    expect(container.textContent).toContain('a.ts — 路径命中敏感目录规则');
    expect(container.querySelectorAll('.border-b').length).toBe(0);
  });

  it('搜索栏在收起、展开、提示与结果统计态均不堆叠水平分隔线', async () => {
    fsSearch.mockImplementation(async (root: string) => ({
      files: [{ path: `${root}/a.ts`, relPath: 'a.ts', hits: [{ line: 1, text: 'const needle = 1;' }] }],
      hitCount: 1,
      truncated: false,
      scanned: 1,
    }));
    const { container } = await mount(<SearchPanel sessionId="s1" roots={['/proj', '/proj2']} width={360} hidden={false} />);
    const toggle = container.querySelector('button[aria-label="展开/收起替换"]') as HTMLButtonElement;
    expect(toggle).toBeTruthy();

    // 若因模块级记忆已处于展开态，先切回闭合态验证收起形态。
    if (container.querySelector('input[aria-label="替换为（正则支持 $1）"]')) {
      await act(async () => {
        toggle.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
    }
    expect(container.querySelector('input[aria-label="替换为（正则支持 $1）"]')).toBeNull();
    expect(container.querySelectorAll('.border-b').length).toBe(0);

    // 展开替换行：展示替换输入与「先搜索，再替换」提示，仍无多余横向分隔线。
    await act(async () => {
      toggle.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(container.querySelector('input[aria-label="替换为（正则支持 $1）"]')).toBeTruthy();
    expect(container.textContent).toContain('先搜索，再替换');
    expect(container.querySelectorAll('.border-b').length).toBe(0);

    // 执行搜索并修改查询触发脏态提示与结果统计：依旧无多余横向分隔线。
    const searchInput = container.querySelector('input[placeholder*="搜索工作区"]') as HTMLInputElement;
    await typeInto(searchInput, 'needle');
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flush();
    await typeInto(searchInput, 'needle2');
    expect(container.textContent).toContain('查询已修改，请先回车重新搜索');
    expect(container.textContent).toContain('2 个文件 · 2 处匹配');
    expect(container.querySelectorAll('.border-b').length).toBe(0);
  });
});
