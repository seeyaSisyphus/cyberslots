// @vitest-environment jsdom
/**
 * ScheduledView · dsh 模式（agent preset）配置面：
 * 1. 无头新建：切到 dsh 后按 settings.engineDefaults.dsh.agentPreset 经
 *    resolveEffectiveDshPreset 算出默认值，保存写 agentPreset；
 * 2. 绑定新建「统一切换到 dsh」：同一套 SlideTabs 可选模式，保存写
 *    switchEngine + agentPreset；
 * 3. 编辑既有任务：手选值（roster 内）优先于设置默认，保存原样保留；
 * 4. 切离 dsh：保存载荷清除 agentPreset（非 dsh 不携带该字段）。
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

/** 引擎配置快照：useRoleCatalogs 的目录懒加载会读它，缺字段会在 applySnapshot 崩。 */
const ENGINE_SNAPSHOT = {
  kimi: { exists: true, providers: [] },
  codex: { exists: true, catalogModels: [], model: '', reasoningEffort: '', multiAgentV2: false, multiAgent: false, agentsEnabled: false },
  opencode: { installed: true },
  omp: { installed: true },
  antigravity: { installed: true },
  claude: { installed: true },
  dsh: { installed: true },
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
      // dsh 可用性 = 总开关 + CLI 探测（refreshEngineConfigs 会折叠成 engineAvailability）；
      // 关着会让引擎胶囊置灰不可点，本文件只测模式配置，故恒开。
      dshEnabled: true,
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
    // 设置默认在 roster 内 → 该档高亮（选中态用 font-medium）
    expect(presetButton(body, '极简模式').className).toContain('font-medium');
    expect(presetButton(body, '标准模式').className).not.toContain('font-medium');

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
    expect(presetButton(body, 'PTC 模式').className).toContain('font-medium');

    await clickByText(body, '保存任务');
    expect(saved).toHaveLength(1);
    expect(saved[0]!.switchEngine).toBe('dsh');
    expect(saved[0]!.agentPreset).toBe('ptc');
    expect(saved[0]!.sessionIds).toEqual(['s1']);
  });

  it('编辑既有绑定任务：手选 minimal 优先于设置默认 standard，保存保留', async () => {
    setSettings({ dsh: { agentPreset: 'standard' } });
    const body = await mountEditing(task({ sessionIds: ['s1'], switchEngine: 'dsh', agentPreset: 'minimal' }));

    expect(presetButton(body, '极简模式').className).toContain('font-medium');
    expect(presetButton(body, '标准模式').className).not.toContain('font-medium');

    await clickByText(body, '保存任务');
    expect(saved).toHaveLength(1);
    expect(saved[0]!.switchEngine).toBe('dsh');
    expect(saved[0]!.agentPreset).toBe('minimal');
  });

  it('编辑既有 dsh 无头任务后切离 dsh：保存载荷清除 agentPreset', async () => {
    const body = await mountEditing(task({ engine: 'dsh', agentPreset: 'minimal' }));
    expect(presetButton(body, '极简模式').className).toContain('font-medium');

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
