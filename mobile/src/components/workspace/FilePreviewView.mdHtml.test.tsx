// @vitest-environment jsdom
/**
 * 手机端 FilePreviewView 预览 README.md 等含内嵌 HTML 的 Markdown 文件回归测试：
 *  1. 顶部 `<div align="center">` 正确渲染为真实居中容器 + 标题 + 图片，而非原始 HTML 源码文本；
 *  2. 相对工作区图片（`resources/icon.png`、`docs/images/...`）通过 RPC `fs.read`
 *     内联加载为 `data:` URL（加载前绝不挂出未解析的相对 `src` 触发 404，同图多用去重）；
 *  3. 远端 `https://img.shields.io/...` 徽章直接保留透传；
 *  4. 相对链接 `<a href="./README.zh-CN.md">` 点击后解析为同目录绝对路径交由 `onOpenFile`；
 *  5. `<script>` / `onerror` / `javascript:` 危险负载被剥离，切 Source 仍忠实展示原文。
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clearMdPreviewImgCache } from '@shared-ui/components/MdPreviewImgView';
import type { PublicSettings } from '../../rpc/protocol';
import { useI18nStore } from '../../i18n';
import { client, useRemoteStore } from '../../store/remoteStore';
import { useThemeStore } from '../../theme';
import { FilePreviewView } from './FilePreviewView';

const README_SAMPLE = `<div align="center">
  <img src="resources/icon.png" alt="CyberSlots" width="80" height="80" />
  <h1>CyberSlots</h1>
  <p><strong>One desktop &amp; mobile workbench</strong></p>
  <p><a href="./README.zh-CN.md">简体中文</a></p>
  <p>
    <img src="https://img.shields.io/badge/License-MIT-16a34a?style=flat-square" alt="MIT License" />
  </p>
  <img src="docs/images/desktop-en-new-session.png" alt="Launcher" width="90%" />
  <img src="resources/icon.png" alt="CyberSlots Dup" width="40" height="40" />
</div>

---

## Highlights

<table><tr><td align="center" width="50%"><sub><strong>Caption</strong></sub></td></tr></table>
<details><summary>More screenshots</summary><p>Hidden</p></details>
<script>window.__evil=1</script>
<img src="docs/images/desktop-en-new-session.png" onerror="alert(1)" />
<a href="javascript:alert(2)">Bad</a>
`;

const ICON_DATA = 'data:image/png;base64,ICON_OK';
const HERO_DATA = 'data:image/png;base64,HERO_OK';

describe('手机端 FilePreviewView —— Markdown 内嵌 HTML 与相对图片/链接渲染', () => {
  let host: HTMLDivElement;
  let unmountFn: (() => Promise<void>) | null = null;

  beforeEach(() => {
    vi.restoreAllMocks();
    clearMdPreviewImgCache();
    useI18nStore.setState({ locale: 'en' });
    useRemoteStore.setState({ settings: { codeCollapseThreshold: 20 } as unknown as PublicSettings });
    useThemeStore.setState({ themeMode: 'light', effectiveTheme: 'light' });
  });

  afterEach(async () => {
    if (unmountFn) {
      await unmountFn();
      unmountFn = null;
    }
    clearMdPreviewImgCache();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  async function mountReadme(onOpenFile = vi.fn()): Promise<{
    calls: Array<[string, unknown]>;
    onOpenFile: ReturnType<typeof vi.fn>;
  }> {
    const calls: Array<[string, unknown]> = [];
    vi.spyOn(client, 'call').mockImplementation(async (method: string, params?: unknown) => {
      calls.push([method, params]);
      if (method === 'fs.gitBase') return { base: null, status: '' };
      if (method === 'fs.read') {
        const p = (params as { path?: string } | undefined)?.path ?? '';
        if (p === '/repo/README.md') {
          return { path: '/repo/README.md', text: README_SAMPLE, truncated: false, ext: 'md', size: README_SAMPLE.length };
        }
        if (p === '/repo/resources/icon.png') {
          return { path: p, text: '', truncated: false, ext: 'png', size: 100, binary: true, imageUrl: ICON_DATA };
        }
        if (p === '/repo/docs/images/desktop-en-new-session.png') {
          return { path: p, text: '', truncated: false, ext: 'png', size: 200, binary: true, imageUrl: HERO_DATA };
        }
        return { path: p, text: '', truncated: false, ext: 'png', size: 0, binary: true };
      }
      return {};
    });

    host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    unmountFn = async () => {
      await act(async () => root.unmount());
      host.remove();
    };
    await act(async () => {
      root.render(
        <FilePreviewView
          sessionId="s-readme"
          path="/repo/README.md"
          root="/repo"
          refreshKey={1}
          onOpenFile={onOpenFile}
        />,
      );
    });
    await act(async () => {});
    await act(async () => {});
    return { calls, onOpenFile };
  }

  it('将顶部 HTML 渲染为居中结构与标题，不把 <div align="center"> 当纯文本显示', async () => {
    await mountReadme();
    const md = host.querySelector('.md-body');
    expect(md).toBeTruthy();

    expect(md!.textContent).not.toContain('<div align="center">');
    expect(md!.textContent).not.toContain('<img src=');

    const centerDiv = md!.querySelector('div[align="center"]');
    expect(centerDiv).toBeTruthy();
    expect(centerDiv!.querySelector('h1')?.textContent).toBe('CyberSlots');
    expect(md!.querySelector('h2')?.textContent).toBe('Highlights');
    expect((md!.querySelector('table td') as HTMLElement | null)?.style.textAlign).toBe('center');
    expect(md!.querySelector('details > summary')?.textContent).toBe('More screenshots');
  });

  it('相对工作区图片走 fs.read 内联加载并去重缓存，远端 https 徽章直接透传', async () => {
    const { calls } = await mountReadme();
    const imgs = Array.from(host.querySelectorAll('.md-body img'));
    const srcs = imgs.map((img) => img.getAttribute('src'));

    expect(srcs).toContain(ICON_DATA);
    expect(srcs).toContain(HERO_DATA);
    expect(srcs).toContain('https://img.shields.io/badge/License-MIT-16a34a?style=flat-square');
    expect(srcs.some((s) => s === 'resources/icon.png' || s === 'docs/images/desktop-en-new-session.png')).toBe(false);

    // resources/icon.png 在文档中出现 2 次，只应发 1 次 fs.read RPC
    const iconReads = calls.filter(
      ([m, p]) => m === 'fs.read' && (p as { path?: string } | undefined)?.path === '/repo/resources/icon.png',
    );
    expect(iconReads).toHaveLength(1);
  });

  it('点击 <a href="./README.zh-CN.md"> 解析为同目录绝对路径并触发 onOpenFile；XSS 被清理', async () => {
    const onOpenFile = vi.fn();
    await mountReadme(onOpenFile);

    const zhLink = Array.from(host.querySelectorAll<HTMLAnchorElement>('.md-body a')).find((a) => a.textContent === '简体中文');
    expect(zhLink).toBeTruthy();
    await act(async () => {
      zhLink!.click();
    });
    expect(onOpenFile).toHaveBeenCalledWith('/repo/README.zh-CN.md', expect.objectContaining({ path: '/repo/README.zh-CN.md' }));

    expect(host.querySelector('.md-body script')).toBeNull();
    expect(host.innerHTML).not.toContain('onerror=');
    expect(host.innerHTML).not.toContain('javascript:');
  });

  it('切到 Source 视图仍忠实展示原始 Markdown + HTML 源码', async () => {
    await mountReadme();
    const sourceBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Source');
    expect(sourceBtn).toBeTruthy();
    await act(async () => {
      sourceBtn!.click();
    });
    expect(host.textContent).toContain('<div align="center">');
  });
});
