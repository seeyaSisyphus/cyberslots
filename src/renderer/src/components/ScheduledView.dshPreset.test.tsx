// @vitest-environment jsdom
/**
 * ScheduledView · dsh 模式（agent preset）配置面：
 * 1. 无头新建：切到 dsh 后按 settings.engineDefaults.dsh.agentPreset 经
 *    resolveEffectiveDshPreset 算出默认值，保存写 agentPreset；
 * 2. 绑定新建「统一切换到 dsh」：同一套 SlideTabs 可选模式，保存写
 *    switchEngine + agentPreset；
 * 3. 编辑既有任务：手选值（roster 内）优先于设置默认，保存原样保留；
 * 4. 切离 dsh：保存载荷清除 agentPreset（非 dsh 不携带该字段）；
 * 5. 引擎选择器的**紧凑同构与滚动条消除**（契约 143）：表单内引擎 `SlideTabs` 必须走
 *    `small` 紧凑档（`text-[11px] px-2 py-0.5`）、禁用 `scrollable`（否则表单底部会露出
 *    多余横向滚动条），表单外框保持 `w-[800px] max-w-[calc(100vw-32px)]` 的呼吸留白。
 *    本文件已渲染过该选择器（第 2 项），故几何断言就近落在这里，不另起重复 harness。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { type CronTask } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import ScheduledView from './ScheduledView';

const roots: Root[] = [];
const containers: HTMLDivElement[] = [];
/** 捕获 cronSave 实际落库的载荷。 */
let saved: CronTask[] = [];

const DSH_PRESETS = [
  { id: 'standard', isDefault: true as const },
  { id: 'ptc' },
  { id: 'minimal' },
];

function session(id: string): Record<string, unknown> {
  return { id, title: `会话 ${id}`, engine: 'codex', cwd: '', createdAt: 1, updatedAt: 1 };
}

/** 引擎配置快照：useEngineCatalogs 的目录懒加载会读它，缺字段会在 applySnapshot 崩。 */
const ENGINE_SNAPSHOT = {
  kimi: { exists: true, providers: [] },
  // codex 可用性只认 CLI 版本（`availableInSnapshot: snap.codex.version !== undefined`，
  // 607e22668 起不再认 `exists` —— 写目录信任会自造 config.toml，那不算安装）。
  // 缺 version 会被判「未安装」→ 引擎胶囊 disabled，点击无效、保存留在原引擎。
  codex: { exists: true, version: '0.104.0', catalogModels: [], model: '', reasoningEffort: '', multiAgentV2: false, multiAgent: false, agentsEnabled: false },
  opencode: { installed: true },
  omp: { installed: true },
  claude: { installed: true },
  dsh: { installed: true },
  pi: { installed: false, models: [] },
};

/** 测试桥：jsdom 无 cyberslots 类型声明；测试只按字符串键面使用（无运行时校验价值）。 */
const testWindow = window as unknown as { cyberslots: Record<string, unknown> };

function stubBridge(presets: typeof DSH_PRESETS = DSH_PRESETS): void {
  const base: Record<string, unknown> = {
    cronList: async () => [],
    cronRunsList: async () => [],
    cronSave: async (task: CronTask) => {
      saved.push(task);
      return [];
    },
    cronDelete: async () => [],
    engineConfigsGet: async () => ENGINE_SNAPSHOT,
    opencodeCatalogGet: async () => ({ models: [] }),
    ompCatalogGet: async () => ({ models: [] }),
    dshCatalogGet: async () => ({ models: [], presets }),
    onCronChanged: () => () => undefined,
    onCronRunsChanged: () => () => undefined,
    onDshCatalogUpdated: () => () => undefined,
  };
  testWindow.cyberslots = new Proxy(base, {
    get: (target, key) => (key in target ? target[key as string] : async () => []),
  });
}

function task(over: Partial<CronTask> = {}): CronTask {
  return {
    id: 't1',
    name: '模式任务',
    cron: '0 9 * * *',
    crons: ['0 9 * * *'],
    prompt: '干活',
    engine: 'codex',
    cwd: '',
    enabled: true,
    createdAt: 1,
    ...over,
  };
}

function setSettings(engineDefaults: Record<string, unknown> = {}): void {
  useChatStore.setState({
    settings: {
      language: 'zh',
      engineOrder: ['codex', 'dsh'],
      engineDefaults,
      workspaces: [],
      cronParallelConcurrency: 5,
      // dsh 引擎默认启用（可用性只认安装态），本文件只测模式配置。
    } as never,
  });
}

/** 多轮微任务冲刷：目录懒加载（dshCatalogGet）是异步 store 写入。 */
async function flush(times = 6): Promise<void> {
  await act(async () => {
    for (let i = 0; i < times; i += 1) await Promise.resolve();
  });
}

async function mount(node: React.ReactNode): Promise<HTMLElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(node);
  });
  await flush();
  // ScheduledView 走 window scope root / body portal；查询用 document.body。
  return document.body;
}

/** 编辑既有任务：cronOpen=true 且 cronEditTask 已置（挂载时消费）。 */
async function mountEditing(t: CronTask): Promise<HTMLElement> {
  useChatStore.setState({ cronOpen: true, cronEditTask: t });
  return mount(<ScheduledView />);
}

/** 新建任务：列表态点「新建自动任务」。 */
async function mountCreating(): Promise<HTMLElement> {
  useChatStore.setState({ cronOpen: true, cronEditTask: null, cronAttachSessionId: null });
  const body = await mount(<ScheduledView />);
  await clickByText(body, '新建自动任务');
  return body;
}

/** 从对话菜单进入：预绑定 s1 的新建草稿。 */
async function mountAttached(): Promise<HTMLElement> {
  useChatStore.setState({ cronOpen: true, cronEditTask: null, cronAttachSessionId: 's1' });
  return mount(<ScheduledView />);
}

/** 按可见文案精确点按钮：SlideTabs 标签渲染两遍（隐形加粗占位 + 可见）。 */
async function clickByText(container: HTMLElement, text: string): Promise<void> {
  const want = text.replace(/\s+/g, '');
  const btn = [...container.querySelectorAll('button')].find((b) => {
    const got = (b.textContent ?? '').replace(/\s+/g, '');
    return got === want || got === want + want;
  });
  if (!btn) throw new Error(`找不到按钮：${text}`);
  await act(async () => {
    btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await flush(2);
}

function typeNative(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const prototype = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
  act(() => {
    setter?.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function fillRequired(body: HTMLElement, name: string): void {
  const nameInput = body.querySelector('input') as HTMLInputElement;
  const promptArea = body.querySelector('textarea') as HTMLTextAreaElement;
  typeNative(nameInput, name);
  typeNative(promptArea, '执行巡检');
}

function presetButton(body: HTMLElement, label: string): HTMLButtonElement {
  const want = label.replace(/\s+/g, '');
  const btn = [...body.querySelectorAll('button')].find((b) => {
    const got = (b.textContent ?? '').replace(/\s+/g, '');
    return got === want || got === want + want;
  });
  if (!btn) throw new Error(`找不到模式按钮：${label}`);
  return btn as HTMLButtonElement;
}

beforeEach(() => {
  saved = [];
  stubBridge();
  setSettings();
  useChatStore.setState({
    cronOpen: false,
    cronTasks: [],
    cronRuns: [],
    cronEditTask: null,
    cronAttachSessionId: null,
    cronListSessionId: null,
    sessions: [session('s1')] as never,
    dshCatalog: null,
  });
});

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  for (const el of containers.splice(0)) el.remove();
});

describe('ScheduledView · dsh 模式配置与保存', () => {
  it('无头新建：切到 dsh 用设置默认 minimal（roster 默认 standard）并保存', async () => {
    setSettings({ dsh: { agentPreset: 'minimal' } });
    const body = await mountCreating();
    fillRequired(body, '无头模式任务');

    await clickByText(body, 'DeepSeek Harness');
    // 设置默认在 roster 内 → 该档高亮（选中态用 font-semibold）
    expect(presetButton(body, '极简模式').className).toContain('font-semibold');
    expect(presetButton(body, '标准模式').className).not.toContain('font-semibold');

    await clickByText(body, '保存任务');
    expect(saved).toHaveLength(1);
    expect(saved[0]!.engine).toBe('dsh');
    expect(saved[0]!.agentPreset).toBe('minimal');
  });

  it('无头新建：无设置默认时取 roster isDefault（standard）', async () => {
    const body = await mountCreating();
    fillRequired(body, '默认模式任务');

    await clickByText(body, 'DeepSeek Harness');
    await clickByText(body, '保存任务');
    expect(saved).toHaveLength(1);
    expect(saved[0]!.agentPreset).toBe('standard');
  });

  it('绑定新建：统一切换到 dsh 选 PTC，保存 switchEngine + agentPreset', async () => {
    const body = await mountAttached();
    fillRequired(body, '绑定模式任务');

    await clickByText(body, '统一切换到');
    await clickByText(body, 'DeepSeek Harness');
    await clickByText(body, 'PTC 模式');
    expect(presetButton(body, 'PTC 模式').className).toContain('font-semibold');

    await clickByText(body, '保存任务');
    expect(saved).toHaveLength(1);
    expect(saved[0]!.switchEngine).toBe('dsh');
    expect(saved[0]!.agentPreset).toBe('ptc');
    expect(saved[0]!.sessionIds).toEqual(['s1']);
  });

  it('编辑既有绑定任务：手选 minimal 优先于设置默认 standard，保存保留', async () => {
    setSettings({ dsh: { agentPreset: 'standard' } });
    const body = await mountEditing(task({ sessionIds: ['s1'], switchEngine: 'dsh', agentPreset: 'minimal' }));

    expect(presetButton(body, '极简模式').className).toContain('font-semibold');
    expect(presetButton(body, '标准模式').className).not.toContain('font-semibold');

    await clickByText(body, '保存任务');
    expect(saved).toHaveLength(1);
    expect(saved[0]!.switchEngine).toBe('dsh');
    expect(saved[0]!.agentPreset).toBe('minimal');
  });

  it('编辑既有 dsh 无头任务后切离 dsh：保存载荷清除 agentPreset', async () => {
    const body = await mountEditing(task({ engine: 'dsh', agentPreset: 'minimal' }));
    expect(presetButton(body, '极简模式').className).toContain('font-semibold');

    await clickByText(body, 'Codex');
    await clickByText(body, '保存任务');
    expect(saved).toHaveLength(1);
    expect(saved[0]!.engine).toBe('codex');
    expect(saved[0]!.agentPreset).toBeUndefined();
  });

  it('目录未到（roster 空）时保存不得抹掉既有 agentPreset', async () => {
    // 反例锚点：旧实现在 roster 为空时 resolveEffectiveDshPreset 返回 undefined，
    // 「编辑 dsh 任务但目录没拉到就保存」会把 minimal 静默擦成「跟随默认模式」。
    stubBridge([]);
    const body = await mountEditing(task({ engine: 'dsh', agentPreset: 'minimal' }));

    await clickByText(body, '保存任务');
    expect(saved).toHaveLength(1);
    expect(saved[0]!.engine).toBe('dsh');
    expect(saved[0]!.agentPreset).toBe('minimal');
  });

  it('目录未到（roster 空）且无既有值时不得凭空造出模式', async () => {
    stubBridge([]);
    const body = await mountEditing(task({ engine: 'dsh' }));

    await clickByText(body, '保存任务');
    expect(saved).toHaveLength(1);
    expect(saved[0]!.agentPreset).toBeUndefined();
  });
});

/**
 * 契约 143：定时任务编辑表单里「选择引擎」的 SlideTabs 必须紧凑同构、且不得引入横向滚动条。
 *
 * 为什么单独钉：`SlideTabs` 有 `small` 与 `scrollable` 两个正交旋钮，漏掉 `small` 会让引擎胶囊
 * 比同排的「跟随/统一切换」「交接策略」高出一档；误加 `scrollable` 会把它变成 `overflow-x-auto`
 * —— 表单底部于是常驻一条多余横向滚动条（内容其实放得下）。
 */
describe('ScheduledView · 引擎选择器紧凑同构与无横向滚动条（契约 143）', () => {
  /** 表单里所有 SlideTabs 容器（其 class 恒带 `rounded-lg border border-line bg-bg-panel`）。 */
  function slideTabContainers(body: HTMLElement): HTMLElement[] {
    return [...body.querySelectorAll('div')].filter((el) =>
      typeof el.className === 'string' && el.className.includes('rounded-lg border border-line bg-bg-panel'),
    ) as HTMLElement[];
  }

  it('★ 引擎相关 SlideTabs 全走 small 紧凑档；表单内任何选项卡都不得 scrollable', async () => {
    useChatStore.setState({ cronOpen: true, cronEditTask: null, cronAttachSessionId: 's1' });
    const body = await mount(<ScheduledView />);

    // 切到「统一切换到」并选一个引擎，露出引擎胶囊 + dsh 模式 + 交接策略三排选择器。
    await clickByText(body, '统一切换到');
    await clickByText(body, 'Codex');

    const tabs = slideTabContainers(body);
    expect(tabs.length, '表单里应有多排 SlideTabs').toBeGreaterThanOrEqual(2);

    /** 引擎相关的几排：引擎方式（跟随/统一切换）、引擎胶囊、dsh 模式、交接策略。 */
    const engineLabels = ['跟随', '统一切换', 'Codex', '自动', '接力'];
    const engineTabs = tabs.filter((tab) =>
      engineLabels.some((label) => (tab.textContent ?? '').includes(label)),
    );
    expect(engineTabs.length, '必须识别到引擎相关选择器（至少引擎胶囊一排）').toBeGreaterThanOrEqual(1);

    for (const tab of engineTabs) {
      // small 档：容器 p-0.5（非 small 是 p-1），按钮 px-2 py-0.5 text-[11px]。
      expect(tab.className, `引擎选择器必须走 small 紧凑档：${tab.className}`).toContain('p-0.5');
      const firstBtn = tab.querySelector('button');
      expect(firstBtn?.className, 'small 档的胶囊必须 px-2 py-0.5 text-[11px]').toContain('text-[11px]');
      expect(firstBtn?.className).toContain('px-2');
      expect(firstBtn?.className).toContain('py-0.5');
    }

    // 滚动条消除的**对象是这些引擎相关行**：一旦它们带 scrollable（`overflow-x-auto` +
    // `scroll-quiet`），表单底部就会常驻一条多余横向滚动条（内容其实放得下）。
    // 注意 `cron/CronBuilder` 的「预设」行是**刻意的** scrollable（换行会让胶囊测量跨行失真，
    // 有就地注释），不属本条禁止面 —— 所以这里只核引擎相关行，不做全表单一刀切。
    for (const tab of engineTabs) {
      expect(tab.className, `引擎选择器不得 scrollable：${tab.className}`).not.toContain('overflow-x-auto');
      expect(tab.className).not.toContain('scroll-quiet');
    }
  });

  it('★ 表单外框保持 w-[800px] + max-w-[calc(100vw-32px)] 呼吸留白（窄视口不溢出）', async () => {
    useChatStore.setState({ cronOpen: true, cronEditTask: null, cronAttachSessionId: 's1' });
    const body = await mount(<ScheduledView />);
    const shell = [...body.querySelectorAll('div')].find((el) => {
      const cls = typeof el.className === 'string' ? el.className : '';
      return cls.includes('w-[800px]') && cls.includes('flex-col');
    }) as HTMLElement | undefined;
    expect(shell, '必须找到定时任务表单外框').toBeTruthy();
    // 窄视口下的呼吸留白：max-w 必须扣掉 32px（左右各 16px），而不是裸 w-[800px]。
    expect(shell!.className).toContain('max-w-[calc(100vw-32px)]');
  });

  it('★ 引擎 SlideTabs 挂载 seg-track / seg-pill，选中项 data-active="true" + font-semibold 且切换时精确迁移', async () => {
    useChatStore.setState({ cronOpen: true, cronEditTask: null, cronAttachSessionId: null });
    const body = await mount(<ScheduledView />);
    await clickByText(body, '新建自动任务');

    const engineTrack = slideTabContainers(body).find((el) => (el.textContent ?? '').includes('Codex'));
    expect(engineTrack, '必须找到无头任务的引擎 SlideTabs 容器').toBeTruthy();
    expect(engineTrack!.className).toContain('seg-track');

    const pill = engineTrack!.querySelector('.seg-pill');
    expect(pill).toBeTruthy();
    expect(pill!.className).toContain('ease-spring');

    const codexBtn = [...engineTrack!.querySelectorAll('button')].find((b) =>
      (b.textContent ?? '').includes('Codex'),
    );
    const dshBtn = [...engineTrack!.querySelectorAll('button')].find((b) =>
      (b.textContent ?? '').includes('DeepSeek Harness'),
    );
    expect(codexBtn?.getAttribute('data-active')).toBe('true');
    expect(codexBtn?.className).toContain('font-semibold');
    expect(codexBtn?.querySelector('span[aria-hidden]')?.className).toContain('font-semibold');
    expect(dshBtn?.getAttribute('data-active')).toBe('false');

    await act(async () => {
      dshBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush(2);

    expect(dshBtn?.getAttribute('data-active')).toBe('true');
    expect(dshBtn?.className).toContain('font-semibold');
    expect(codexBtn?.getAttribute('data-active')).toBe('false');
  });
});
