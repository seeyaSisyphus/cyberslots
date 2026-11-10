// @vitest-environment jsdom
/**
 * 侧栏快捷新建（分组 / 项目行「+」菜单）的 dsh 模式选择回归。
 *
 * 用户反馈：「project 里新建 dsh 对话没有选择模式的地方」。dsh 的 agent preset 是
 * **会话身份**（引擎在会话跑过首个回合后即锁死 `agent-preset/locked`），落地页 /
 * 手机端新建页 / 会话内切引擎下拉都有模式入口，唯独侧栏快捷创建原先只有光秃秃的
 * 引擎行 —— 从这条入口建出来的 dsh 会话被静默钉死在设置默认模式上。
 *
 * 交互口径（用户决策）：一级行与其它引擎同形、**点它 = 用默认模式一步直达**；
 * 悬浮 120ms 才浮出模式子菜单，子菜单里点哪个模式就以哪个模式建会话。
 * 本文件锁死这两条路径，以及两步式（先选模式再浏览目录）的中间态保真。
 */
import { beforeEach, afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import Sidebar from './Sidebar';
import { useChatStore } from '../store/chatStore';
import type { SessionCreateRequest } from '@shared/ipc';
import type { AppSettings, EngineId, SessionMeta } from '@shared/types';

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;

const PROJECT_CWD = 'D:\\ai-agent\\ws-x';
/** 悬浮弹出延时 120ms —— 等到 220ms 确保 effect 里的定时器已兑现。 */
const HOVER_WAIT_MS = 220;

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

/** 悬浮：按真实浏览器顺序派发 pointer 事件 + 兼容 mouse 事件（同一物理移动
 *  会成对派发两族）。触发行与浮层两侧都必须用 **pointer 事件** —— 混用 mouse 会让
 *  「一步跨进浮层」落定成「已离开」（见 SidebarMenus 文件头）。React 的
 *  onPointerEnter / onMouseEnter 均由 out→over 成对合成，relatedTarget 落在元素外
 *  即算「从外面进来」。 */
function hover(el: Element): void {
  el.dispatchEvent(new MouseEvent('pointerout', { bubbles: true, relatedTarget: document.body }));
  el.dispatchEvent(new MouseEvent('pointerover', { bubbles: true, relatedTarget: document.body }));
  el.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }));
  el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body }));
}

/** 指针「一步跨进浮层」时浏览器真实的派发顺序（实测 Chrome）：
 *  触发行 pointerout/pointerleave → 浮层 pointerover/pointerenter →
 *  **之后**才派发兼容 mouse 事件（触发行 mouseout/mouseleave）。
 *  两侧事件族混用时，最后到的 mouseleave 会把 hover 清掉 → 宽限期后闪关。 */
function crossInto(row: Element, target: Element): void {
  row.dispatchEvent(new MouseEvent('pointerout', { bubbles: true, relatedTarget: target }));
  target.dispatchEvent(new MouseEvent('pointerover', { bubbles: true, relatedTarget: row }));
  row.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: target }));
}

function engineRow(scope: ParentNode, label: string): HTMLButtonElement {
  const row = [...scope.querySelectorAll('button')].find((b) => b.textContent?.includes(label));
  expect(row).toBeTruthy();
  return row as HTMLButtonElement;
}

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
  // 显式标注签名：vitest 4 起裸 vi.fn() 推导为 Mock<Procedure | Constructable>，
  // 不再能赋给 chatStore.createSession 的 (req) => Promise<void>。
  let createSession: Mock<(req: SessionCreateRequest) => Promise<void>>;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    createSession = vi.fn<(req: SessionCreateRequest) => Promise<void>>().mockResolvedValue(undefined);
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

  /** 打开项目行「+」菜单（EnginePick）。 */
  async function openProjectMenu(): Promise<HTMLElement> {
    await mount();
    await act(async () => {
      rowPickButton(container, 'ws-x').click();
    });
    const el = document.body.querySelector('div.z-20');
    expect(el).not.toBeNull();
    return el as HTMLElement;
  }

  /** 悬浮 dsh 行，等悬浮延时兑现后取模式子菜单（取不到即断言失败）。
   *  悬浮与等待必须分成两个 act：同一个 act 里状态更新要等回调结束才 flush，
   *  弹出定时器会晚于等待开始，220ms 白等（实测踩坑）。 */
  async function hoverDsh(menu: HTMLElement): Promise<HTMLElement> {
    await act(async () => {
      hover(engineRow(menu, 'DeepSeek Harness'));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, HOVER_WAIT_MS));
    });
    const fly = document.body.querySelector('div.z-30');
    expect(fly).not.toBeNull();
    return fly as HTMLElement;
  }

  it('一级菜单不常驻模式行；悬浮 dsh 才浮出模式子菜单，点模式即以该模式创建', async () => {
    const el = await openProjectMenu();
    // 一级菜单里 dsh 与其它引擎同形（不再展开成一段模式行）。
    expect(el.textContent).toContain('DeepSeek Harness');
    expect(el.textContent).not.toContain('标准模式');
    expect(document.body.querySelector('div.z-30')).toBeNull();

    const fly = await hoverDsh(el);
    expect(fly.textContent).toContain('模式');
    const rows = [...fly.querySelectorAll('button')];
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain('标准模式');
    expect(rows[1]!.textContent).toContain('极简模式');
    // 未配置默认模式 → 徽标落在 roster 的 isDefault 项上（= 一级行那一步会走的模式）。
    expect(rows[0]!.textContent).toContain('默认');
    expect(rows[1]!.textContent).not.toContain('默认');

    await act(async () => {
      rows[1]!.click();
    });

    expect(createSession).toHaveBeenCalledTimes(1);
    expect(createSession).toHaveBeenCalledWith({
      engine: 'dsh',
      cwd: PROJECT_CWD,
      agentPreset: 'minimal',
    });
  });

  it('直接点一级 dsh 行 = 用默认模式一步直达（请求不带 agentPreset，由主进程回退链决定）', async () => {
    const el = await openProjectMenu();
    await act(async () => {
      engineRow(el, 'DeepSeek Harness').click();
    });

    expect(createSession).toHaveBeenCalledTimes(1);
    expect(createSession).toHaveBeenCalledWith({ engine: 'dsh', cwd: PROJECT_CWD });
  });

  it('「默认」徽标跟随设置里的 dsh 默认模式（不是写死的 roster 默认项）', async () => {
    useChatStore.setState({
      settings: {
        ...(useChatStore.getState().settings as AppSettings),
        engineDefaults: { dsh: { agentPreset: 'minimal' } },
      },
    });
    const el = await openProjectMenu();
    const rows = [...(await hoverDsh(el)).querySelectorAll('button')];

    expect(rows[0]!.textContent).not.toContain('默认');
    expect(rows[1]!.textContent).toContain('默认');
  });

  it('非 dsh 引擎行不带 agentPreset（请求里不许凭空生出模式字段）', async () => {
    const el = await openProjectMenu();
    await act(async () => {
      engineRow(el, 'Codex').click();
    });

    expect(createSession).toHaveBeenCalledWith({ engine: 'codex', cwd: PROJECT_CWD });
  });

  it('模式清单未就绪时打开菜单补拉一次；悬浮无子菜单，一级行仍可建会话', async () => {
    const loadDshCatalog = vi.fn().mockResolvedValue(undefined);
    useChatStore.setState({ dshCatalog: null, loadDshCatalog });

    const el = await openProjectMenu();
    expect(loadDshCatalog).toHaveBeenCalledTimes(1);

    await act(async () => {
      hover(engineRow(el, 'DeepSeek Harness'));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, HOVER_WAIT_MS));
    });
    expect(document.body.querySelector('div.z-30')).toBeNull();

    await act(async () => {
      engineRow(el, 'DeepSeek Harness').click();
    });
    expect(createSession).toHaveBeenCalledWith({ engine: 'dsh', cwd: PROJECT_CWD });
  });

  it('指针一步跨入模式子菜单后必须保持展开（事件族混用会「刚移入就没了」）', async () => {
    const el = await openProjectMenu();
    const fly = await hoverDsh(el);
    const row = engineRow(el, 'DeepSeek Harness');
    // 浮层里挂 pointerenter 的命中层（-m-1.5 p-1.5 把热区扩到面板外沿）。
    const hit = fly.firstElementChild as HTMLElement;
    expect(hit).toBeTruthy();

    await act(async () => {
      crossInto(row, hit);
    });
    // 超过收起宽限（200ms）仍必须留在屏上：指针此刻就在浮层里。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, HOVER_WAIT_MS + 80));
    });
    expect(document.body.querySelector('div.z-30')).not.toBeNull();

    // 反向保障：指针离开浮层且没回到 dsh 行 → 宽限期后仍要收起（别修成永不关闭）。
    await act(async () => {
      hit.dispatchEvent(new MouseEvent('pointerout', { bubbles: true, relatedTarget: document.body }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, HOVER_WAIT_MS + 80));
    });
    expect(document.body.querySelector('div.z-30')).toBeNull();
  });

  it('Projects 组头两步式（先悬浮选模式、再浏览目录）创建时模式必须一并带上', async () => {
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

    const el = document.body.querySelector('div.z-20') as HTMLElement;
    expect(el).not.toBeNull();
    const rows = [...(await hoverDsh(el)).querySelectorAll('button')];
    const stdRow = rows.find((b) => b.textContent?.includes('标准模式'));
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
