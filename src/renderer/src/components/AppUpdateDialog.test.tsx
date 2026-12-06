// @vitest-environment jsdom
/**
 * AppUpdateDialog 单测：更新说明的安全渲染（剥脚本 / 排版标签 / 徽章 / 下载表，外链一律
 * target=_blank，非 http 链接降级为纯文本，不渲染外图）、按平台归类的下载列表、安装指引、
 * 底栏两个中性决策、关闭路径（X / Esc / 稍后 / 跳过）、无更新时不渲染。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppUpdateAsset, AppUpdateState } from '@shared/appUpdate';
import { setI18nLang } from '../i18nLang';
import { reset } from '../layers/layerStore';
import { useAppUpdateStore } from '../store/appUpdateStore';
import AppUpdateDialog from './AppUpdateDialog';

const REPO = 'seeyaSisyphus/cyberslots';

function asset(name: string, size: number): AppUpdateAsset {
  return { name, url: `https://github.com/${REPO}/releases/download/v1.0.3/${name}`, size, digest: null };
}

const NOTES = [
  '## Features',
  '',
  '- **engine** 新增 <https://example.com/a>',
  '- 修复 [本地](C:/x) 与 `code`',
  '',
  '<div align="center">',
  '',
  '[![dl](https://img.shields.io/x)](https://github.com/x)',
  '',
  '</div>',
  '',
  '![shot](https://example.com/s.png)',
  '',
  '<script>alert(1)</script>',
  '',
  '### Download based on your OS:',
  '',
  '| OS | Download |',
  '| --- | --- |',
  '| Windows | [exe](https://github.com/x) |',
  '',
  '**List of all changes**: [ChangeLog](https://github.com/seeyaSisyphus/cyberslots/compare/v1.0.2...v1.0.3)',
].join('\n');

function makeState(over: Partial<AppUpdateState> = {}): AppUpdateState {
  return {
    status: 'available',
    currentVersion: '1.0.2',
    release: {
      version: '1.0.3',
      tag: 'v1.0.3',
      htmlUrl: `https://github.com/${REPO}/releases/tag/v1.0.3`,
      publishedAt: null,
      body: NOTES,
      assets: [
        asset('CyberSlots-1.0.3-win-x64-setup.exe', 149_715_372),
        asset('CyberSlots-1.0.3-linux-x64.tar.gz', 158_000_000),
        asset('CyberSlots-1.0.3-mac-arm64.dmg', 155_056_646),
        asset('CyberSlots-1.0.3-linux-amd64.deb', 121_164_616),
        asset('CyberSlots-1.0.3-linux-x86_64.AppImage', 135_038_608),
        asset('CyberSlots-1.0.3-win-x64-portable.zip', 192_000_000),
        asset('CyberSlots-1.0.3-win-x64-setup.exe.blockmap', 100),
        asset('latest.yml', 200),
      ],
    },
    degraded: false,
    cardVisible: false,
    autoCheck: true,
    lastCheckedAt: 1,
    manual: false,
    error: null,
    skippedVersion: null,
    snoozedUntil: null,
    host: { platform: 'linux', arch: 'x64', translated: false },
    ...over,
  };
}

let container: HTMLDivElement;
let root: Root;
let api: Record<string, ReturnType<typeof vi.fn>>;

function setState(over: Partial<AppUpdateState> = {}): void {
  act(() => {
    useAppUpdateStore.setState({ state: makeState(over), dialogOpen: true });
  });
}

function dialog(): HTMLElement | null {
  return document.querySelector('[role="dialog"]');
}

async function click(el: Element | null): Promise<void> {
  expect(el, '目标按钮不存在').not.toBeNull();
  await act(async () => {
    (el as HTMLElement).click();
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(async () => {
  vi.useFakeTimers();
  reset();
  setI18nLang('zh');
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  api = {
    appUpdateOpenDownload: vi.fn(async () => true),
    appUpdateOpenRelease: vi.fn(async () => true),
    appUpdateSnooze: vi.fn(async () => makeState({ snoozedUntil: 2 })),
    appUpdateSkip: vi.fn(async () => makeState({ status: 'upToDate', skippedVersion: '1.0.3' })),
  };
  window.cyberslots = api as unknown as typeof window.cyberslots;
  useAppUpdateStore.setState({ state: null, dialogOpen: false });
  await act(async () => {
    root.render(<AppUpdateDialog />);
  });
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  document.body.innerHTML = '';
  vi.useRealTimers();
  setI18nLang('zh');
});

describe('AppUpdateDialog', () => {
  it('未打开 / 无可用更新（已跳过、已是最新）→ 不渲染', () => {
    expect(dialog()).toBeNull();
    setState();
    expect(dialog()).not.toBeNull();

    act(() => {
      useAppUpdateStore.setState({ state: makeState({ status: 'upToDate', skippedVersion: '1.0.3' }), dialogOpen: true });
    });
    // 打开期间被跳过 → 关闭（走离场动画），推进后卸载
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(dialog()).toBeNull();
  });

  it('被动关闭会消费 dialogOpen：未来更高版本出现时不请自开', () => {
    setState({ status: 'upToDate', skippedVersion: '1.0.3' });
    expect(useAppUpdateStore.getState().dialogOpen).toBe(false);
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(dialog()).toBeNull();

    act(() => {
      useAppUpdateStore.setState({
        state: makeState({ release: { ...makeState().release!, version: '1.0.4', tag: 'v1.0.4' } }),
        dialogOpen: false,
      });
      vi.advanceTimersByTime(400);
    });
    expect(dialog()).toBeNull();
  });

  it('更新说明：剥掉脚本 / 徽章 / 下载表，外链 target=_blank，非 http 链接降级为纯文本，不渲染外图', () => {
    setState();
    const d = dialog()!;
    const text = d.textContent ?? '';
    expect(text).toContain('Features');
    expect(text).toContain('engine');
    expect(text).toContain('修复');
    expect(text).toContain('List of all changes');
    expect(text).not.toContain('Download based on your OS');
    expect(text).not.toContain('img.shields.io');
    expect(text).not.toContain('alert(1)');
    expect(text).not.toContain('<div');

    const links = Array.from(d.querySelectorAll<HTMLAnchorElement>('.md-body a'));
    expect(links.length).toBeGreaterThan(0);
    for (const a of links) {
      expect(a.getAttribute('target')).toBe('_blank');
      expect(a.getAttribute('rel')).toBe('noreferrer');
      expect(a.getAttribute('href')).toMatch(/^https?:\/\//);
    }
    expect(links.map((a) => a.getAttribute('href'))).toContain('https://example.com/a');
    expect(links.map((a) => a.getAttribute('href'))).toContain(
      'https://github.com/seeyaSisyphus/cyberslots/compare/v1.0.2...v1.0.3',
    );
    // C:/x 不是 http(s) → 渲染成纯文本，不产生可点链接
    expect(Array.from(d.querySelectorAll('.md-body a')).some((a) => (a.getAttribute('href') ?? '').startsWith('C:'))).toBe(false);
    // 独立图片（![shot](…)）也不渲染：外图无意义且会向第三方发请求
    expect(d.querySelector('img')).toBeNull();
  });

  it('下载列表：当前平台推荐在前（带「推荐」），元数据文件不出现，其余收进「其他下载」', async () => {
    setState();
    const d = dialog()!;
    const recommended = Array.from(d.querySelectorAll('[data-app-update-recommended] [data-app-update-asset]')).map((el) =>
      el.getAttribute('data-app-update-asset'),
    );
    expect(recommended).toEqual([
      'CyberSlots-1.0.3-linux-x86_64.AppImage',
      'CyberSlots-1.0.3-linux-amd64.deb',
      'CyberSlots-1.0.3-linux-x64.tar.gz',
    ]);
    const firstRow = d.querySelector('[data-app-update-asset="CyberSlots-1.0.3-linux-x86_64.AppImage"]')!.closest('div.flex')!;
    expect(firstRow.textContent).toContain('推荐');
    expect(firstRow.textContent).toContain('AppImage');
    expect(firstRow.textContent).toContain('128.8 MB');
    // 「推荐」只标第一项
    expect(
      Array.from(d.querySelectorAll('[data-app-update-recommended] [data-app-update-asset]')).filter((el) =>
        (el.closest('div.flex')?.textContent ?? '').includes('推荐'),
      ),
    ).toHaveLength(1);

    const details = d.querySelector('details') as HTMLDetailsElement;
    expect(details).not.toBeNull();
    expect(details.querySelector('summary')!.textContent).toContain('其他下载（3）');
    expect(details.open).toBe(false);
    expect(Array.from(d.querySelectorAll('[data-app-update-others] [data-app-update-asset]')).map((el) => el.getAttribute('data-app-update-asset'))).toEqual([
      'CyberSlots-1.0.3-win-x64-setup.exe',
      'CyberSlots-1.0.3-mac-arm64.dmg',
      'CyberSlots-1.0.3-win-x64-portable.zip',
    ]);

    await click(d.querySelector('[data-app-update-asset="CyberSlots-1.0.3-linux-x86_64.AppImage"]'));
    expect(api.appUpdateOpenDownload).toHaveBeenCalledWith(
      `https://github.com/${REPO}/releases/download/v1.0.3/CyberSlots-1.0.3-linux-x86_64.AppImage`,
    );
    expect(d.textContent).not.toContain('.blockmap');
    expect(d.textContent).not.toContain('latest.yml');
  });

  it('「在 GitHub 查看全部下载」打开发布页', async () => {
    setState();
    await click(dialog()!.querySelector('[data-app-update-github]'));
    expect(api.appUpdateOpenRelease).toHaveBeenCalledTimes(1);
  });

  it('安装指引按平台分流：macOS 三步 + 权限提醒，Windows / Linux 各一行', () => {
    setState();
    expect(dialog()!.textContent).toContain('AppImage：替换旧文件后重新启动');
    expect(dialog()!.textContent).not.toContain('安装步骤');

    setState({ host: { platform: 'win32', arch: 'x64', translated: false } });
    expect(dialog()!.textContent).toContain('未知发布者');

    setState({ host: { platform: 'darwin', arch: 'arm64', translated: false } });
    const d = dialog()!;
    expect(d.textContent).toContain('安装步骤');
    expect(d.querySelectorAll('ol li')).toHaveLength(3);
    expect(d.textContent).toContain('仍要打开');
    expect(d.textContent).toContain('重新开启');
  });

  it('降级快照（无说明、无资产）：如实提示并只给 GitHub 入口', () => {
    setState({ degraded: true, release: { ...makeState().release!, body: '', assets: [] } });
    const d = dialog()!;
    expect(d.textContent).toContain('未能获取更新说明');
    expect(d.textContent).toContain('当前平台没有可识别的安装包');
    expect(d.querySelector('[data-app-update-asset]')).toBeNull();
    expect(d.querySelector('[data-app-update-github]')).not.toBeNull();
  });

  it('底栏：焦点默认落「稍后提醒」；稍后 / 跳过各自调 IPC 并关闭弹窗', async () => {
    setState();
    const d = dialog()!;
    expect(d.querySelector('[data-autofocus]')).toBe(d.querySelector('[data-app-update-later]'));

    await click(d.querySelector('[data-app-update-later]'));
    expect(api.appUpdateSnooze).toHaveBeenCalledTimes(1);
    expect(useAppUpdateStore.getState().dialogOpen).toBe(false);

    setState();
    await click(dialog()!.querySelector('[data-app-update-skip]'));
    expect(api.appUpdateSkip).toHaveBeenCalledWith('1.0.3');
    expect(useAppUpdateStore.getState().dialogOpen).toBe(false);
  });

  it('关闭路径：X 按钮与 Esc 都关弹窗（只读弹窗允许 click-outside）', async () => {
    setState();
    const d = dialog()!;
    await click(d.querySelector('button[aria-label="关闭"]'));
    expect(useAppUpdateStore.getState().dialogOpen).toBe(false);

    setState();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(useAppUpdateStore.getState().dialogOpen).toBe(false);
  });

  it('英文界面无中文（更新说明是 release 原文，不计入）', () => {
    setI18nLang('en');
    setState();
    const clone = dialog()!.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('.md-body').forEach((el) => el.remove());
    const own = clone.textContent ?? '';
    expect(own).toContain('New version available');
    expect(own).toContain('v1.0.2 → v1.0.3');
    expect(own).toContain('Download');
    expect(own).toContain('Other downloads (3)');
    expect(own).toContain('Skip this version');
    expect(own).toContain('Remind me later');
    expect(own).not.toMatch(/[一-鿿]/);
  });
});
