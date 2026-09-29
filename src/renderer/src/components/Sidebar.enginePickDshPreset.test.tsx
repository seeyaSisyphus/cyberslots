// @vitest-environment jsdom
/**
 * 侧栏快捷新建（分组 / 项目行「+」菜单）的 dsh 模式选择回归。
 *
 * 用户反馈：「project 里新建 dsh 对话没有选择模式的地方」。dsh 的 agent preset 是
 * **会话身份**（引擎在会话跑过首个回合后即锁死 `agent-preset/locked`），落地页 /
 * 手机端新建页 / 会话内切引擎下拉都有模式入口，唯独侧栏快捷创建原先只有光秃秃的
 * 引擎行 —— 从这条入口建出来的 dsh 会话被静默钉死在设置默认模式上。
 * 本文件锁死「菜单展开模式子项 → 创建请求带 agentPreset」这条链路，含两步式
 * （先选模式再浏览目录）路径：中间态丢模式即为本缺陷的复发形态。
 */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import Sidebar from './Sidebar';
import { useChatStore } from '../store/chatStore';
import type { AppSettings, EngineId, SessionMeta } from '@shared/types';

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;

const PROJECT_CWD = 'D:\\ai-agent\\ws-x';

const baseSession = (overrides: Partial<SessionMeta>): SessionMeta => ({
  id: 's-1',
  engine: 'codex',
  title: '会话标题',
  createdAt: 300,
  updatedAt: 300,
  status: 'idle',
  cwd: '',
  chatMode: 'chat',
  modelId: 'default',
  permissionMode: 'default',
  planMode: false,
  pinned: false,
  archived: false,
  ...overrides,
});

/** 项目分组行上的「+」快捷新建按钮（EnginePick）。 */
function rowPickButton(host: HTMLElement, projectName: string): HTMLButtonElement {
  const nameSpan = [...host.querySelectorAll('span')].find((s) => s.textContent === projectName);
  expect(nameSpan).toBeTruthy();
  const row = nameSpan!.closest('div.group');
  expect(row).toBeTruthy();
  const btn = [...row!.querySelectorAll('button')].find((b) => b.querySelector('svg.lucide-plus'));
  expect(btn).toBeTruthy();
  return btn as HTMLButtonElement;
}

describe('侧栏分组快捷新建 dsh 会话的模式选择', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  let createSession: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    createSession = vi.fn().mockResolvedValue({ id: 'new-s' });
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      // 项目行菜单带 worktreeTarget → 打开即预查 git 可用性（返回不可用 = 普通创建）。
      worktreeInspect: vi.fn().mockResolvedValue({ available: false, nonGitFolders: [] }),
      fsBrowse: vi.fn().mockResolvedValue({ path: 'C:\\Projects', parent: 'C:\\', dirs: [] }),
    };
    useChatStore.setState({
      sessions: [baseSession({ id: 's-proj', cwd: PROJECT_CWD, chatMode: 'work', title: '项目会话' })],
      archivedOpen: false,
      createSession,
      settings: {
        ...(useChatStore.getState().settings as AppSettings),
        language: 'zh',
        workspaces: [],
        engineOrder: ['codex', 'dsh'],
        folderPickerMode: 'builtin',
      },
      engineAvailability: { codex: true, dsh: true } as Record<EngineId, boolean>,
      dshCatalog: {
        models: [],
        presets: [
          { id: 'standard', label: '标准模式', isDefault: true },
          { id: 'minimal', label: '极简模式' },
        ],
      },
    });
    return () => {
      if (root) {
        act(() => {
          root?.unmount();
        });
        root = null;
      }
      container.remove();
      document.body.innerHTML = '';
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function mount(): Promise<void> {
    root = createRoot(container);
    await act(async () => {
      root?.render(<Sidebar />);
    });
  }

  function menu(): HTMLElement {
    const el = document.body.querySelector('div.z-20');
    expect(el).not.toBeNull();
    return el as HTMLElement;
  }

  it('项目行「+」菜单把 dsh 展开为模式子项，点模式即以该模式创建（不再静默吃设置默认值）', async () => {
    await mount();
    await act(async () => {
      rowPickButton(container, 'ws-x').click();
    });

    const el = menu();
    // 段头显式点名「模式」——用户是奔着「选模式」来的，别让人靠猜。
    expect(el.textContent).toContain('DeepSeek Harness · 模式');
    // 模式行替代了原先那条「无模式」的 dsh 引擎行。
    const presetRows = [...el.querySelectorAll('button')].filter((b) =>
      /标准模式|极简模式/.test(b.textContent ?? ''),
    );
    expect(presetRows.map((b) => b.textContent)).toEqual(['标准模式', '极简模式']);

    await act(async () => {
      presetRows.find((b) => b.textContent?.includes('极简模式'))!.click();
    });

    expect(createSession).toHaveBeenCalledTimes(1);
    expect(createSession).toHaveBeenCalledWith({
      engine: 'dsh',
      cwd: PROJECT_CWD,
      agentPreset: 'minimal',
    });
  });

  it('非 dsh 引擎行不带 agentPreset（请求里不许凭空生出模式字段）', async () => {
    await mount();
    await act(async () => {
      rowPickButton(container, 'ws-x').click();
    });

    const codexRow = [...menu().querySelectorAll('button')].find((b) => b.textContent?.includes('Codex'));
    expect(codexRow).toBeTruthy();
    await act(async () => {
      codexRow!.click();
    });

    expect(createSession).toHaveBeenCalledWith({ engine: 'codex', cwd: PROJECT_CWD });
  });

  it('模式清单未就绪时打开菜单补拉一次，且回退为普通引擎行（不阻塞建会话）', async () => {
    const loadDshCatalog = vi.fn().mockResolvedValue(undefined);
    useChatStore.setState({ dshCatalog: null, loadDshCatalog });

    await mount();
    await act(async () => {
      rowPickButton(container, 'ws-x').click();
    });

    expect(loadDshCatalog).toHaveBeenCalledTimes(1);
    const el = menu();
    expect(el.textContent).toContain('DeepSeek Harness');
    expect(el.textContent).not.toContain('标准模式');
  });

  it('Projects 组头两步式（先选模式、再浏览目录）创建时模式必须一并带上', async () => {
    await mount();
    const projHead = [...container.querySelectorAll('div[class*="group/head"]')].find((h) =>
      h.textContent?.includes('Projects'),
    );
    expect(projHead).toBeTruthy();
    const pickBtn = [...projHead!.querySelectorAll('button')].find((b) => b.querySelector('svg.lucide-plus'));
    expect(pickBtn).toBeTruthy();
    await act(async () => {
      (pickBtn as HTMLButtonElement).click();
    });

    const stdRow = [...menu().querySelectorAll('button')].find((b) => b.textContent?.includes('标准模式'));
    expect(stdRow).toBeTruthy();
    await act(async () => {
      stdRow!.click();
    });

    // 第二步：目录浏览器确认当前目录 → 请求必须同时带上第一步选定的模式。
    const pickFolder = [...document.body.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('选择此文件夹'),
    );
    expect(pickFolder).toBeTruthy();
    await act(async () => {
      pickFolder!.click();
    });

    expect(createSession).toHaveBeenCalledWith({
      engine: 'dsh',
      cwd: 'C:\\Projects',
      agentPreset: 'standard',
    });
  });
});
