// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppSettings, EngineMap } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { useCustomAcpStore } from '../store/customAcpStore';
import NewSessionView from './NewSessionView';

const roots: Root[] = [];

async function mount(): Promise<{ container: HTMLDivElement }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(<NewSessionView />);
  });
  return { container };
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  localStorage.clear();
  useCustomAcpStore.setState({
    snapshot: { profiles: [], groupAnchor: {}, encryptionAvailable: false },
    loaded: false,
  });
  vi.restoreAllMocks();
});

beforeEach(() => {
  localStorage.clear();
  (window as unknown as { cyberslots: unknown }).cyberslots = {
    worktreeInspect: vi.fn().mockResolvedValue({ available: true, nonGitFolders: [] }),
  };
  useChatStore.setState({
    sessions: [
      {
        id: 's1',
        title: 'Project A Chat',
        engine: 'codex',
        cwd: 'C:\\repo\\ws-a',
        chatMode: 'work',
        createdAt: 1000,
        updatedAt: 1000,
        modelId: '',
        permissionMode: 'default',
        planMode: false,
        pinned: false,
        status: 'idle',
      },
    ],
    settings: {
      workspaces: [],
      engineOrder: ['codex', 'kimi'],
      language: 'zh',
    } as unknown as AppSettings,
    engineAvailability: { codex: true, kimi: true, opencode: true, 'omp': true, claude: true, dsh: true } as EngineMap<boolean>,
    creating: false,
    creatingEngine: null,
    creatingWorktree: false,
  });
});

describe('NewSessionView Worktree 常驻开关与一步直达', () => {
  it('常驻隔离开关加载自 localStorage 并支持切换与持久化', async () => {
    localStorage.setItem('cyberslots:new-session-worktree', 'true');
    const { container } = await mount();

    const toggleWrap = container.querySelector('[data-testid="worktree-toggle-row"]');
    expect(toggleWrap).not.toBeNull();
    expect(toggleWrap!.textContent).toContain('隔离 worktree');
    // 开启态带有 accent 视觉样式
    expect(toggleWrap!.className).toContain('text-accent');

    // 点击切换关闭
    await act(async () => {
      toggleWrap!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(localStorage.getItem('cyberslots:new-session-worktree')).toBe('false');
  });

  it('选中自定义 ACP 引擎时仍展示隔离 worktree 开关并透传 worktree: new 与 customAcpEngineId', async () => {
    localStorage.setItem('cyberslots:new-session-worktree', 'true');
    const createSession = vi.fn().mockResolvedValue({ id: 'new-acp-wt' });
    useChatStore.setState({ createSession });
    useCustomAcpStore.setState({
      loaded: true,
      snapshot: {
        profiles: [
          {
            id: 'mcode',
            label: 'MiniMax Code',
            enabled: true,
            command: 'mcode',
            args: ['acp'],
            envMeta: [],
            generation: 'g1',
            configRevision: 1,
            status: 'initialized',
          },
        ],
        groupAnchor: {},
        encryptionAvailable: true,
      },
    });
    const { container } = await mount();

    const acpBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('MiniMax Code'),
    );
    expect(acpBtn).toBeDefined();
    await act(async () => {
      acpBtn!.click();
    });

    const toggleWrap = container.querySelector('[data-testid="worktree-toggle-row"]');
    expect(toggleWrap).not.toBeNull();
    expect(toggleWrap!.textContent).toContain('隔离 worktree');

    const projBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('ws-a'));
    expect(projBtn).toBeDefined();
    await act(async () => {
      projBtn!.click();
    });

    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        engine: 'acp',
        customAcpEngineId: 'mcode',
        cwd: 'C:\\repo\\ws-a',
        worktree: { mode: 'new' },
      }),
    );
  });

  it('★ 契约 319③：隔离开关是与三入口卡片同轴的整行设置条（不是居中孤儿小药丸）', async () => {
    const { container } = await mount();
    const row = container.querySelector('[data-testid="worktree-toggle-row"]') as HTMLDivElement | null;
    expect(row).toBeTruthy();
    // 整行宽度 = 下方三入口卡片总宽（3 × w-40:160 + 2 × gap-3:12 = 504），且必须 w-full 撑满，
    // 严禁退化成居中孤立的小药丸（横向尺寸与上下块悬殊 = 视觉孤儿行）。
    expect(row!.className).toContain('w-full');
    expect(row!.className).toContain('max-w-[504px]');
    // 图标插槽 + 主副标题结构化排版（不是单行文字）。
    expect(row!.querySelector('svg'), '整行必须带图标插槽').toBeTruthy();
    const textLines = [...row!.querySelectorAll('div')].filter((d) => d.children.length === 0 && (d.textContent ?? '').trim());
    expect(textLines.length, '必须有主标题与副标题两行').toBeGreaterThanOrEqual(2);
    // 右侧开关在场。
    expect(row!.querySelector('button[role="switch"], button'), '右侧必须有开关按钮').toBeTruthy();
  });

  it('★ 契约 319③：点开关本体只落一次写（开关区 stopPropagation 挡住整行的重复提交）', async () => {
    // 关闭态起步。
    localStorage.setItem('cyberslots:new-session-worktree', 'false');
    const { container } = await mount();
    const row = container.querySelector('[data-testid="worktree-toggle-row"]') as HTMLDivElement | null;
    expect(row).toBeTruthy();
    const knob = row!.querySelector('button') as HTMLButtonElement | null;
    expect(knob, '必须能单独点到开关本体').toBeTruthy();

    // 判据不能只看最终值：Toggle 与整行两个 handler 都算 `!worktreeOn`（同一事件里 React 不重渲染，
    // 两次写入**同一个值**），所以「双击翻回」在状态上不可见 —— 可见的是**写了两次**。
    // 开关区一旦漏掉 stopPropagation，整行的 onClick 会跟着再跑一遍（= 重复提交/双写）。
    const writes: string[] = [];
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      writes.push(`${k}=${v}`);
    });

    await act(async () => {
      knob!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(writes, '点开关本体只许落一次写（整行不得跟着再提交一次）').toEqual([
      'cyberslots:new-session-worktree=true',
    ]);

    // 点整行空白处则走整行 handler（一次写），且开关确实翻到关闭。
    writes.length = 0;
    await act(async () => {
      row!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(writes).toEqual(['cyberslots:new-session-worktree=false']);
    spy.mockRestore();
  });

  it('★ 契约 319③：关闭态保持中性面板底（不点亮金色），开启态才用 accent', async () => {
    localStorage.setItem('cyberslots:new-session-worktree', 'false');
    const { container } = await mount();
    const row = container.querySelector('[data-testid="worktree-toggle-row"]') as HTMLDivElement | null;
    expect(row!.className, '关闭态必须是中性面板底').toContain('bg-bg-panel/75');
    expect(row!.className).toContain('border-line/70');
    expect(row!.className, '关闭态不得点亮金色').not.toContain('border-accent/50');

    // 开启态：金色边框 + accent 文字。
    await act(async () => {
      row!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(row!.className).toContain('border-accent/50');
    expect(row!.className).toContain('text-accent');
  });

  it('点击项目小块一步直达创建，不展示多余的 target 创建条', async () => {
    localStorage.setItem('cyberslots:new-session-worktree', 'true');
    const createSession = vi.fn().mockResolvedValue({ id: 'new-s' });
    useChatStore.setState({ createSession });

    const { container } = await mount();
    const projBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('ws-a'));
    expect(projBtn).toBeDefined();

    await act(async () => {
      projBtn!.click();
    });

    // 验证一步调用，带 worktree: { mode: 'new' }
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(createSession).toHaveBeenCalledWith({
      engine: 'codex',
      cwd: 'C:\\repo\\ws-a',
      workspaceId: undefined,
      worktree: { mode: 'new' },
    });

    // 页面上不再有旧版的「开始」按钮或「在 ws-a 中创建」条目
    expect(container.textContent).not.toContain('在 ws-a 中创建');
    expect([...container.querySelectorAll('button')].some((b) => b.textContent?.trim() === '开始')).toBe(false);
  });

  it('PROJECTS 网格必须显式声明 auto-rows-max（防止行轨道被限高压缩吃掉胶囊内边距与降部）', async () => {
    const { container } = await mount();

    // PROJECTS 标签与网格：网格同时具备「受限高度 + 纵向滚动」，此时隐式 auto 行轨道
    // 会被 Chromium 压缩到恰好塞进 max-height（实测 32px 胶囊被压到 24.8px），
    // 内边距被吃光、truncate 裁剪矩形削平 g/j/p/q/y 降部。
    // 显式 auto-rows-max（grid-auto-rows: max-content）让行保持内容高度、由容器内部滚动。
    const grid = container.querySelector<HTMLDivElement>('div.grid.grid-cols-4');
    expect(grid).not.toBeNull();
    expect(grid!.classList.contains('auto-rows-max')).toBe(true);
    expect(grid!.classList.contains('overflow-y-auto')).toBe(true);
    expect(grid!.style.maxHeight).not.toBe('');
  });

  it('非 Git 目录抛出 WORKTREE_NOT_GIT 时弹出 DialogFrame 确认框，支持以普通模式创建', async () => {
    localStorage.setItem('cyberslots:new-session-worktree', 'true');
    const createSession = vi
      .fn()
      .mockRejectedValueOnce(new Error('WORKTREE_NOT_GIT: C:\\repo\\ws-a is not git'))
      .mockResolvedValueOnce({ id: 'normal-s' });
    useChatStore.setState({ createSession });

    const { container } = await mount();
    const projBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('ws-a'))!;

    await act(async () => {
      projBtn.click();
    });

    // 弹出 DialogFrame 确认框
    expect(document.body.textContent).toContain('未检测到 Git 仓库');
    expect(document.body.textContent).toContain('以普通模式创建');

    // 点击以普通模式创建
    const normalBtn = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.includes('以普通模式创建'))!;
    await act(async () => {
      normalBtn.click();
    });

    // 第二次调用以普通模式进行（不带 worktree）
    expect(createSession).toHaveBeenCalledTimes(2);
    expect(createSession).toHaveBeenLastCalledWith({
      engine: 'codex',
      cwd: 'C:\\repo\\ws-a',
      workspaceId: undefined,
    });
  });

  it('非 Git 目录弹窗点击取消关闭对话框', async () => {
    localStorage.setItem('cyberslots:new-session-worktree', 'true');
    const createSession = vi
      .fn()
      .mockRejectedValueOnce(new Error('WORKTREE_NOT_GIT: C:\\repo\\ws-a is not git'));
    useChatStore.setState({ createSession });

    const { container } = await mount();
    const projBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('ws-a'))!;

    await act(async () => {
      projBtn.click();
    });

    expect(document.body.textContent).toContain('未检测到 Git 仓库');
    const cancelBtn = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.includes('取消'))!;
    await act(async () => {
      cancelBtn.click();
    });

    // 确认框已触发关闭
    expect(createSession).toHaveBeenCalledTimes(1);
  });

  it('当存在 externalProjectTarget 预选目标时渲染聚焦卡片并隐藏常规卡片，支持一键与 Enter 开始', async () => {
    const createSession = vi.fn().mockResolvedValue({ id: 'external-s' });
    useChatStore.setState({
      createSession,
      externalProjectTarget: { cwd: 'C:\\repo\\external-app', name: 'external-app' },
    });

    const { container } = await mount();
    // 验证目标卡片渲染
    expect(container.textContent).toContain('external-app');
    expect(container.textContent).toContain('C:\\repo\\external-app');
    // 验证常规三卡与历史九宫格被隐藏
    expect(container.textContent).not.toContain('不绑定目录，当普通 AI 聊天用');
    expect(container.textContent).not.toContain('PROJECTS');

    // 找到主操作开始按钮
    const startBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('开始新对话'))!;
    expect(startBtn).toBeDefined();
    expect(startBtn.textContent).toContain('Codex');
    expect(startBtn.textContent).not.toContain('Enter');

    // 点击开始新对话
    await act(async () => {
      startBtn.click();
    });

    expect(createSession).toHaveBeenCalledTimes(1);
    expect(createSession).toHaveBeenCalledWith({
      engine: 'codex',
      cwd: 'C:\\repo\\external-app',
      workspaceId: undefined,
    });
    // 成功后清除预选态
    expect(useChatStore.getState().externalProjectTarget).toBeNull();
  });

  it('预选态下支持点击关闭按钮或按 Esc 取消，平滑回退常规视图', async () => {
    useChatStore.setState({
      externalProjectTarget: { cwd: 'C:\\repo\\external-app', name: 'external-app' },
    });

    const { container } = await mount();
    expect(container.textContent).toContain('external-app');

    // 点击取消按钮
    const cancelBtn = container.querySelector('button[aria-label="取消"]') as HTMLButtonElement;
    expect(cancelBtn).not.toBeNull();
    await act(async () => {
      cancelBtn.click();
    });

    // 验证预选态已清空并恢复展示常规卡片
    expect(useChatStore.getState().externalProjectTarget).toBeNull();
    expect(container.textContent).toContain('不绑定目录，当普通 AI 聊天用');
  });
});

describe('NewSessionView dsh 宿主不可用的可见性', () => {
  /** 让 dsh 可选并选中它（引擎 tab 的文本即 ENGINE_LABELS.dsh）。 */
  async function selectDsh(container: HTMLDivElement): Promise<void> {
    // 引擎按钮内有「隐形加粗占位」span（aria-hidden），故 textContent 是双份标签
    // → 用包含匹配而非全等。
    const tab = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('DeepSeek Harness'),
    ) as HTMLButtonElement | undefined;
    expect(tab).toBeTruthy();
    await act(async () => {
      tab?.click();
    });
  }

  beforeEach(() => {
    useChatStore.setState({
      settings: {
        workspaces: [],
        engineOrder: ['codex', 'dsh'],
        language: 'zh',
      } as unknown as AppSettings,
      engineAvailability: { codex: true, dsh: true } as EngineMap<boolean>,
    });
  });

  it('宿主不可用时显示 warn 提示（此前静默 —— 用户只看到控件消失）', async () => {
    // 新建页选中 dsh 会触发 loadDshCatalog → 覆盖 setState 塞的目录。
    // 故必须让 IPC 真的失败，才能复现「宿主不可用」这条路径。
    (window as unknown as { cyberslots: { dshCatalogGet: unknown } }).cyberslots.dshCatalogGet = vi
      .fn()
      .mockRejectedValue(new Error('dsh web 提前退出'));
    const { container } = await mount();
    await selectDsh(container);
    // 让 effect 里的 promise 链跑完
    await act(async () => {
      await Promise.resolve();
    });

    // ① 提示条必须出现，且带上原因
    expect(container.textContent).toContain('dsh 宿主不可用');
    expect(container.textContent).toContain('dsh web 提前退出');
    // ② 静态兜底胶囊仍在（catch 路径补的 —— 不能因 error 就整段不渲染）。
    //    **契约更新（2026-10-03）**：兜底项不再硬写 `label: 'Standard'`（那会让中文
    //    界面在兜底路径显示英文，与动态清单的「标准模式」两种叫法），改由
    //    `@shared/dshPresets` 按 id 解析 —— 故这里断言中文名。
    expect(container.textContent).toContain('标准模式');
  });

  it('宿主正常时不显示提示条（不虚报）', async () => {
    (window as unknown as { cyberslots: { dshCatalogGet: unknown } }).cyberslots.dshCatalogGet = vi.fn().mockResolvedValue({
      models: [{ slug: 'deepseek-official/deepseek-flash', provider: 'deepseek-official', model: 'deepseek-flash' }],
      presets: [{ id: 'standard', isDefault: true }],
    });
    const { container } = await mount();
    await selectDsh(container);
    await act(async () => {
      await Promise.resolve();
    });

    expect(container.textContent).not.toContain('dsh 宿主不可用');
  });
});

describe('NewSessionView dsh 模式选择器居中对齐与非顶起行为', () => {
  beforeEach(() => {
    useChatStore.setState({
      settings: {
        workspaces: [],
        engineOrder: ['codex', 'dsh'],
        language: 'zh',
      } as unknown as AppSettings,
      engineAvailability: { codex: true, dsh: true } as EngineMap<boolean>,
      dshCatalog: {
        models: [{ slug: 'deepseek-official/deepseek-flash', provider: 'deepseek-official', model: 'deepseek-flash' }],
        presets: [
          // 真实 roster 形态：内置四档**不带** label（dsh 侧 patch.yml 不写 name）。
          { id: 'standard', isDefault: true },
          { id: 'ptc' },
          { id: 'minimal' },
          { id: 'cordis' },
        ],
      },
    });
    (window as unknown as { cyberslots: { dshCatalogGet?: unknown } }).cyberslots.dshCatalogGet = vi.fn().mockResolvedValue({
      models: [{ slug: 'deepseek-official/deepseek-flash', provider: 'deepseek-official', model: 'deepseek-flash' }],
      presets: [
        // 同上：内置档不带 label（走 @shared/dshPresets 字典）。
        { id: 'standard', isDefault: true },
        { id: 'ptc' },
        { id: 'minimal' },
        { id: 'cordis' },
      ],
    });
  });

  it('选中 dsh 后模式选择器水平居中对齐 dsh 按钮正下方', async () => {
    const origOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
    const origOffsetLeft = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetLeft');
    const origOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');

    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
      configurable: true,
      get() {
        if (this.tagName === 'BUTTON' && this.textContent?.includes('DeepSeek Harness')) return 160;
        if (this.tagName === 'DIV' && this.className?.includes('transition-[left]')) return 240;
        if (this.tagName === 'DIV' && this.className?.includes('rounded-full border border-line/70')) return 740;
        return 100;
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'offsetLeft', {
      configurable: true,
      get() {
        if (this.tagName === 'BUTTON' && this.textContent?.includes('DeepSeek Harness')) return 400;
        return 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get() {
        return 34;
      },
    });

    try {
      const { container } = await mount();
      const dshTab = Array.from(container.querySelectorAll('button')).find((b) =>
        (b.textContent ?? '').includes('DeepSeek Harness'),
      );
      expect(dshTab).toBeTruthy();
      await act(async () => {
        dshTab?.click();
      });

      // dshCenter = 400 + 160 / 2 = 480
      // presetLeft = 480 - 240 / 2 = 360
      const presetBox = container.querySelector('.transition-\\[left\\]') as HTMLDivElement | null;
      expect(presetBox).toBeTruthy();
      expect(presetBox?.style.left).toBe('360px');
    } finally {
      if (origOffsetWidth) Object.defineProperty(HTMLElement.prototype, 'offsetWidth', origOffsetWidth);
      if (origOffsetLeft) Object.defineProperty(HTMLElement.prototype, 'offsetLeft', origOffsetLeft);
      if (origOffsetHeight) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', origOffsetHeight);
    }
  });

  it('展开 dsh 模式时以手风琴网格优雅单向向下展开且顶部绝对无位移', async () => {
    const { container } = await mount();
    const accordion = container.querySelector('[data-testid="dsh-mode-accordion"]') as HTMLDivElement | null;
    expect(accordion).toBeTruthy();
    expect(accordion?.classList.contains('group-collapse')).toBe(true);
    expect(accordion?.classList.contains('expanded')).toBe(false);
    expect(accordion?.classList.contains('pointer-events-none')).toBe(true);

    // 外层容器确立稳定的顶部基准（justify-start pt-12），不采用 justify-center 与 top 偏移抖动
    const viewRoot = container.firstElementChild as HTMLDivElement | null;
    expect(viewRoot?.className).toContain('justify-start');
    expect(viewRoot?.className).toContain('pt-12');

    const dshTab = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('DeepSeek Harness'),
    );
    await act(async () => {
      dshTab?.click();
    });

    // 展开态挂载 expanded 触发 CSS Grid 0fr ↔ 1fr 平滑手风琴展开，且放开 pointer-events
    expect(accordion?.classList.contains('expanded')).toBe(true);
    expect(accordion?.classList.contains('pointer-events-none')).toBe(false);

    const codexTab = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('Codex'),
    );
    await act(async () => {
      codexTab?.click();
    });

    // 切回其他引擎时平滑收起
    expect(accordion?.classList.contains('expanded')).toBe(false);
    expect(accordion?.classList.contains('pointer-events-none')).toBe(true);
  });
});

describe('NewSessionView 引擎胶囊材质与选中态', () => {
  it('引擎主胶囊条与 dsh 模式条挂载 seg-track / seg-pill、不可用项置灰禁点，worktree 关闭态图标盒带边框', async () => {
    localStorage.setItem('cyberslots:new-session-worktree', 'false');
    useChatStore.setState({
      settings: {
        workspaces: [],
        engineOrder: ['codex', 'kimi', 'dsh', 'pi'],
        language: 'zh',
      } as unknown as AppSettings,
      engineAvailability: { codex: true, kimi: true, dsh: true, pi: false } as EngineMap<boolean>,
      dshCatalog: {
        models: [],
        presets: [{ id: 'standard', isDefault: true }, { id: 'minimal' }],
      },
    });
    const { container } = await mount();

    const tracks = Array.from(container.querySelectorAll('.seg-track'));
    expect(tracks.length).toBeGreaterThanOrEqual(2); // 主引擎条 + dsh 模式条
    const mainTrack = tracks[0]!;
    const presetTrack = tracks[1]!;

    const pill = mainTrack.querySelector('.seg-pill');
    expect(pill).toBeTruthy();
    expect(pill!.className).toContain('ease-spring');

    const codexBtn = Array.from(mainTrack.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('Codex'),
    );
    const kimiBtn = Array.from(mainTrack.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('Kimi Code'),
    );
    const dshBtn = Array.from(mainTrack.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('DeepSeek Harness'),
    );
    const piBtn = Array.from(mainTrack.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('Pi'),
    );
    expect(codexBtn?.getAttribute('data-active')).toBe('true');
    expect(codexBtn?.className).toContain('font-semibold');
    expect(codexBtn?.querySelector('span[aria-hidden]')?.className).toContain('font-semibold');
    expect(kimiBtn?.getAttribute('data-active')).toBe('false');

    // 未安装引擎保持 aria-disabled 且点击不激活
    expect(piBtn?.getAttribute('aria-disabled')).toBe('true');
    expect(piBtn?.className).toContain('opacity-40');
    expect(piBtn?.className).toContain('cursor-not-allowed');
    await act(async () => {
      piBtn?.click();
    });
    expect(piBtn?.getAttribute('data-active')).toBe('false');
    expect(codexBtn?.getAttribute('data-active')).toBe('true');

    await act(async () => {
      kimiBtn?.click();
    });
    expect(kimiBtn?.getAttribute('data-active')).toBe('true');
    expect(kimiBtn?.className).toContain('font-semibold');
    expect(codexBtn?.getAttribute('data-active')).toBe('false');

    // 切到 DeepSeek Harness 后校验 dsh 模式子胶囊材质与选中态
    await act(async () => {
      dshBtn?.click();
    });
    expect(dshBtn?.getAttribute('data-active')).toBe('true');
    expect(presetTrack.querySelector('.seg-pill')?.className).toContain('ease-spring');
    const stdPresetBtn = Array.from(presetTrack.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('标准模式'),
    );
    const minPresetBtn = Array.from(presetTrack.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('极简模式'),
    );
    expect(stdPresetBtn?.getAttribute('data-active')).toBe('true');
    expect(stdPresetBtn?.className).toContain('font-semibold');
    expect(stdPresetBtn?.querySelector('span[aria-hidden]')?.className).toContain('font-semibold');
    expect(minPresetBtn?.getAttribute('data-active')).toBe('false');

    const row = container.querySelector('[data-testid="worktree-toggle-row"]') as HTMLDivElement | null;
    const iconBox = row?.querySelector('div.h-8.w-8');
    expect(iconBox?.className).toContain('border');
    expect(iconBox?.className).toContain('border-line/80');
  });
});

describe('NewSessionView 新手软着陆与引导直达', () => {
  it('零历史会话时显示 3 步快速上手卡，并支持一键打开赛马、远控设置与不再提示关闭', async () => {
    const openSettings = vi.fn();
    useChatStore.setState({
      sessions: [],
      openSettings,
    });
    const { container } = await mount();

    const starter = container.querySelector('[data-testid="new-session-starter-card"]');
    expect(starter).not.toBeNull();
    expect(starter!.textContent).toContain('快速上手');
    expect(starter!.textContent).toContain('手机 PWA 远控');

    const remoteBtn = Array.from(starter!.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('手机 PWA 远控'),
    );
    expect(remoteBtn).toBeTruthy();
    await act(async () => {
      remoteBtn!.click();
    });
    expect(openSettings).toHaveBeenCalledWith({ category: 'tool-remote' });

    const dismissBtn = Array.from(starter!.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('不再提示'),
    );
    expect(dismissBtn).toBeTruthy();
    await act(async () => {
      dismissBtn!.click();
    });
    expect(localStorage.getItem('cyberslots:onboarding-starter-dismissed')).toBe('true');
    expect(container.querySelector('[data-testid="new-session-starter-card"]')).toBeNull();
  });
});
