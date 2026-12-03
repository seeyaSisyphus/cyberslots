// @vitest-environment jsdom
/**
 * 桌面端 FilePreviewPanels (MdSelectionArea) & MdRender 回归测试：
 *  1. 磁盘 Markdown 文件预览（MdSelectionArea）渲染 `<div align="center">` / `<table>` / `<details>` 等安全 HTML；
 *  2. 相对工作区图片通过 `attachmentDataUrl` 解析并内联，越界相对路径（`../../etc/secret.png`）被拦截不发 IPC；
 *  3. `<script>` / `onerror` / `javascript:` 被剥离；
 *  4. 模型正文直出 `<MdRender>`（未传 `allowRawHtml`）仍保持禁止解析原始 HTML。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clearMdPreviewImgCache } from '@shared-ui/components/MdPreviewImgView';
import type { SessionMeta } from '@shared/types';
import { useChatStore } from '../../store/chatStore';
import { MdRender } from '../MdRender';
import { MdSelectionArea } from './FilePreviewPanels';

const SID = 's-desktop-md-html';

const makeSession = (): SessionMeta => ({
  id: SID,
  engine: 'codex',
  title: SID,
  cwd: '/repo',
  workspaceRoots: ['/repo'],
  chatMode: 'work',
  modelId: 'default',
  permissionMode: 'default',
  planMode: false,
  status: 'idle',
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
});

const SAMPLE = `<div align="center">
  <img src="resources/icon.png" alt="CyberSlots" width="80" height="80" />
  <h1>CyberSlots</h1>
  <a href="./README.zh-CN.md">简体中文</a>
</div>

---

## Highlights

<table><tr><td align="center" width="50%"><sub><strong>Item</strong></sub></td></tr></table>
<details><summary>More</summary><p>Body</p></details>
<img src="../../etc/secret.png" alt="Escape" />
<script>alert(1)</script>
<img src="resources/icon.png" onerror="alert(2)" />
`;

describe('桌面端 MdSelectionArea —— Markdown 文件安全 HTML 与工作区图片解析', () => {
  let host: HTMLDivElement;
  let root: Root | null = null;
  let attachmentDataUrl: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.restoreAllMocks();
    clearMdPreviewImgCache();
    attachmentDataUrl = vi.fn(async (p: string) =>
      p === '/repo/resources/icon.png' ? 'data:image/png;base64,DESKTOP_ICON' : null,
    );
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      attachmentDataUrl,
      fsResolve: vi.fn(async (_sid: string, raw: string) => `/repo/${raw}`),
      openIn: vi.fn(async () => undefined),
      webOpen: vi.fn(async () => undefined),
    };
    useChatStore.setState({
      activeSessionId: SID,
      sessions: [makeSession()],
    });
  });

  afterEach(async () => {
    if (root) {
      const r = root;
      root = null;
      await act(async () => r.unmount());
    }
    host?.remove();
    clearMdPreviewImgCache();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('渲染安全 HTML 结构，工作区内相对图片调 attachmentDataUrl 加载，越界图片绝不读盘', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(
        <MdSelectionArea
          text={SAMPLE}
          path="/repo/README.md"
          fileName="README.md"
          ext="md"
          sessionId={SID}
          addSelection={vi.fn()}
          t={(k) => k}
        />,
      );
    });
    await act(async () => {});

    const md = host.querySelector('.md-body');
    expect(md).toBeTruthy();
    expect(md!.querySelector('div[align="center"] h1')?.textContent).toBe('CyberSlots');
    expect((md!.querySelector('table td') as HTMLElement | null)?.style.textAlign).toBe('center');
    expect(md!.querySelector('details > summary')?.textContent).toBe('More');
    expect(md!.textContent).not.toContain('<div align="center">');

    // 工作区内图片已加载
    const loadedImgs = Array.from(md!.querySelectorAll('img')).map((img) => img.getAttribute('src'));
    expect(loadedImgs).toContain('data:image/png;base64,DESKTOP_ICON');

    // 越界路径 ../../etc/secret.png 折叠为 /etc/secret.png，被 isPathAllowedForMdImage 拦截，绝不调 attachmentDataUrl
    expect(attachmentDataUrl).toHaveBeenCalledWith('/repo/resources/icon.png');
    expect(attachmentDataUrl).not.toHaveBeenCalledWith('/etc/secret.png');
    expect(attachmentDataUrl).toHaveBeenCalledTimes(1);

    // 危险脚本与事件属性已被清洗
    expect(md!.querySelector('script')).toBeNull();
    expect(md!.innerHTML).not.toContain('onerror=');
  });

  it('模型正文默认 MdRender（无 allowRawHtml）不解析内嵌 HTML', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(<MdRender text='<div align="center">model prose</div>' className="md-body" />);
    });

    expect(host.querySelector('.md-body div[align="center"]')).toBeNull();
    expect(host.textContent).toContain('<div align="center">model prose</div>');
  });
});
