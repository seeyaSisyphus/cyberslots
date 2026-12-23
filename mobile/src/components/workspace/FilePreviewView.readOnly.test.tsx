// @vitest-environment jsdom
/**
 * 手机端 FilePreviewView 只读提示回归测试：
 *  - 工作区外文本/Markdown 文件加载完成后显示顶栏纯锁图标与单行中性提示条，且不查询 gitBase / 不暴露编辑入口；
 *  - 加载中、错误态（含已加载文本重读失败）、切文件同步首帧旧 dataKey、可编辑文件、二进制与图片文件均不展示只读提示。
 */

import { act, useLayoutEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FilePreviewView } from './FilePreviewView';
import { client, useRemoteStore } from '../../store/remoteStore';
import { useI18nStore } from '../../i18n';
import { useThemeStore } from '../../theme';
import type { PublicSettings } from '../../rpc/protocol';

const roots: Root[] = [];

async function flushAsync(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

function stubClient(file: { path: string; text: string; ext: string; binary?: boolean; imageUrl?: string }) {
  return vi.spyOn(client, 'call').mockImplementation(async (method: string) => {
    if (method === 'fs.read') {
      return {
        path: file.path,
        text: file.text,
        truncated: false,
        ext: file.ext,
        size: file.text.length,
        ...(file.binary ? { binary: true } : {}),
        ...(file.imageUrl ? { imageUrl: file.imageUrl } : {}),
      };
    }
    if (method === 'fs.gitBase') return { base: null, status: '' };
    if (method === 'fs.exists') return { exists: true };
    return {};
  });
}

async function mountWithHandle(props: {
  path: string;
  refreshKey?: number;
  readOnly?: boolean;
  onLayoutCommit?: (path: string, host: HTMLDivElement) => void;
}): Promise<{
  host: HTMLDivElement;
  rerender: (next: { path: string; refreshKey?: number; readOnly?: boolean }) => Promise<void>;
}> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  function Probe({ p }: { p: { path: string; refreshKey?: number; readOnly?: boolean } }): JSX.Element {
    useLayoutEffect(() => {
      props.onLayoutCommit?.(p.path, host);
    });
    return (
      <FilePreviewView
        sessionId="s-ro"
        path={p.path}
        root="/repo/demo"
        refreshKey={p.refreshKey ?? 1}
        readOnly={p.readOnly}
      />
    );
  }
  const render = (p: { path: string; refreshKey?: number; readOnly?: boolean }) =>
    act(async () => {
      root.render(<Probe p={p} />);
    });
  await render(props);
  await flushAsync();
  return {
    host,
    rerender: async (next) => {
      await render(next);
      await flushAsync();
    },
  };
}

async function mount(props: { path: string; readOnly?: boolean }): Promise<HTMLDivElement> {
  return (await mountWithHandle(props)).host;
}

beforeEach(() => {
  vi.restoreAllMocks();
  useI18nStore.setState({ locale: 'zh' });
  useRemoteStore.setState({
    settings: { codeCollapseThreshold: 20 } as unknown as PublicSettings,
    toast: null,
  });
  useThemeStore.setState({ themeMode: 'light', effectiveTheme: 'light' });
});

afterEach(async () => {
  while (roots.length > 0) {
    const r = roots.pop()!;
    await act(async () => r.unmount());
  }
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('手机端 FilePreviewView 只读提示', () => {
  it('readOnly 文本文件加载完成后展示顶栏纯锁图标与单行提示条，不请求 gitBase 且无编辑按钮', async () => {
    const spy = stubClient({ path: '/home/u/.claude/plans/p.md', text: '# Plan\n', ext: 'md' });

    const host = await mount({ path: '/home/u/.claude/plans/p.md', readOnly: true });
    const badge = host.querySelector('[data-readonly-badge="outside-workspace"]');
    const banner = host.querySelector<HTMLElement>('[data-readonly-banner="outside-workspace"]');
    expect(badge).toBeTruthy();
    expect(badge?.tagName.toLowerCase()).toBe('svg');
    expect(badge?.getAttribute('aria-hidden')).toBe('true');
    expect(banner?.textContent).toContain('工作区外文件，仅支持只读预览');
    expect(banner?.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    expect(Array.from(host.querySelectorAll('button')).find((b) => b.getAttribute('aria-label') === '编辑')).toBeUndefined();
    expect(spy.mock.calls.some(([m]) => m === 'fs.gitBase' || m === 'fs.write')).toBe(false);
  });

  it('加载中、冷加载错误态与重读失败错误态均不显示只读徽标与提示条', async () => {
    vi.spyOn(client, 'call').mockImplementation(async (method: string) => {
      if (method === 'fs.read') return new Promise(() => {});
      if (method === 'fs.exists') return { exists: true };
      return {};
    });
    const loadingHost = await mount({ path: '/home/u/.claude/plans/loading.md', readOnly: true });
    expect(loadingHost.querySelector('[data-readonly-badge="outside-workspace"]')).toBeNull();
    expect(loadingHost.querySelector('[data-readonly-banner="outside-workspace"]')).toBeNull();

    // 冷加载真实进入错误态（fs.exists 正常返回 exists: true）。
    vi.restoreAllMocks();
    vi.spyOn(client, 'call').mockImplementation(async (method: string) => {
      if (method === 'fs.read') throw new Error('permission denied');
      if (method === 'fs.exists') return { exists: true };
      return {};
    });
    const errHost = await mount({ path: '/home/u/.claude/plans/err.md', readOnly: true });
    expect(errHost.textContent).toContain('permission denied');
    expect(errHost.querySelector('[data-readonly-badge="outside-workspace"]')).toBeNull();
    expect(errHost.querySelector('[data-readonly-banner="outside-workspace"]')).toBeNull();

    // 已加载文本后 refreshKey 重读失败（data 仍非空，独立验证 !error 守卫）。
    vi.restoreAllMocks();
    let readCount = 0;
    vi.spyOn(client, 'call').mockImplementation(async (method: string) => {
      if (method === 'fs.read') {
        readCount += 1;
        if (readCount === 1) {
          return { path: '/home/u/.claude/plans/reload.md', text: '# OK\n', truncated: false, ext: 'md', size: 5 };
        }
        throw new Error('disk offline');
      }
      if (method === 'fs.exists') return { exists: true };
      return {};
    });
    const { host, rerender } = await mountWithHandle({
      path: '/home/u/.claude/plans/reload.md',
      refreshKey: 1,
      readOnly: true,
    });
    expect(host.querySelector('[data-readonly-banner="outside-workspace"]')).toBeTruthy();
    await rerender({ path: '/home/u/.claude/plans/reload.md', refreshKey: 2, readOnly: true });
    expect(host.textContent).toContain('disk offline');
    expect(host.querySelector('[data-readonly-badge="outside-workspace"]')).toBeNull();
    expect(host.querySelector('[data-readonly-banner="outside-workspace"]')).toBeNull();
  });

  it('从工作区外文本切换到二进制的同步提交首帧（passive effect 前），旧 dataKey 不残留只读提示', async () => {
    const snapshots: Array<{ path: string; hasBadge: boolean; hasBanner: boolean }> = [];
    let resolveNext: ((v: unknown) => void) | null = null;
    vi.spyOn(client, 'call').mockImplementation(async (method: string, params?: unknown) => {
      if (method === 'fs.read') {
        const p = (params as { path?: string } | undefined)?.path;
        if (p === '/home/u/.claude/plans/p1.md') {
          return { path: p, text: '# One\n', truncated: false, ext: 'md', size: 6 };
        }
        return new Promise((r) => {
          resolveNext = r;
        });
      }
      if (method === 'fs.exists') return { exists: true };
      return {};
    });

    const { host, rerender } = await mountWithHandle({
      path: '/home/u/.claude/plans/p1.md',
      readOnly: true,
      onLayoutCommit: (p, el) => {
        snapshots.push({
          path: p,
          hasBadge: Boolean(el.querySelector('[data-readonly-badge="outside-workspace"]')),
          hasBanner: Boolean(el.querySelector('[data-readonly-banner="outside-workspace"]')),
        });
      },
    });
    expect(host.querySelector('[data-readonly-banner="outside-workspace"]')).toBeTruthy();

    snapshots.length = 0;
    await rerender({ path: '/home/u/.claude/plans/p2.dat', readOnly: true });
    // 首条 layout 提交快照位于 passive effect 置 loading=true 之前：若无 dataKey === fileKey0 守卫此处必为 true。
    expect(snapshots[0]).toEqual({ path: '/home/u/.claude/plans/p2.dat', hasBadge: false, hasBanner: false });

    await act(async () => {
      resolveNext?.({ path: '/home/u/.claude/plans/p2.dat', text: '', truncated: false, ext: 'dat', size: 4, binary: true });
    });
    await flushAsync();
    expect(host.querySelector('[data-readonly-badge="outside-workspace"]')).toBeNull();
    expect(host.querySelector('[data-readonly-banner="outside-workspace"]')).toBeNull();
  });

  it('可编辑文件、二进制与图片文件不显示只读提示', async () => {
    stubClient({ path: '/repo/demo/a.ts', text: 'const x = 1;\n', ext: 'ts' });
    const rwHost = await mount({ path: '/repo/demo/a.ts', readOnly: false });
    expect(rwHost.querySelector('[data-readonly-badge="outside-workspace"]')).toBeNull();
    expect(rwHost.querySelector('[data-readonly-banner="outside-workspace"]')).toBeNull();

    stubClient({ path: '/home/u/.claude/plans/bin.dat', text: '', ext: 'dat', binary: true });
    const binHost = await mount({ path: '/home/u/.claude/plans/bin.dat', readOnly: true });
    expect(binHost.querySelector('[data-readonly-badge="outside-workspace"]')).toBeNull();
    expect(binHost.querySelector('[data-readonly-banner="outside-workspace"]')).toBeNull();

    stubClient({
      path: '/home/u/.claude/plans/img.png',
      text: '',
      ext: 'png',
      imageUrl: 'data:image/png;base64,AA==',
    });
    const imgHost = await mount({ path: '/home/u/.claude/plans/img.png', readOnly: true });
    expect(imgHost.querySelector('[data-readonly-badge="outside-workspace"]')).toBeNull();
    expect(imgHost.querySelector('[data-readonly-banner="outside-workspace"]')).toBeNull();
  });
});
