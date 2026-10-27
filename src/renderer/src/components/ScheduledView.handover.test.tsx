// @vitest-environment jsdom
/**
 * ScheduledView 「交接策略」配置面测试：
 * 1. 仅当「引擎方式 = 统一切换到」且已选定目标引擎时露出档位选择器（两档）；
 * 2. 未选引擎（跟随各对话）时选择器整体不渲染；
 * 3. 保存载荷口径：auto 档不写 handover（= 契约缺省）、full-or-fail 档写字面量；
 * 4. 2026-09-27 下线的第三档「仅带最近 N 轮」在界面上**彻底消失**（值域收敛），
 *    磁盘上遗留的 `{recent:N}` 脏值落回自动档、保存即清除。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { type CronTask } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import ScheduledView from './ScheduledView';

const roots: Root[] = [];
const containers: HTMLDivElement[] = [];
/** 捕获 saveCron 实际落库的载荷（最后一个窗口）。 */
let saved: CronTask[] = [];

function session(id: string): Record<string, unknown> {
  return { id, title: `会话 ${id}`, engine: 'codex', cwd: '', createdAt: 1, updatedAt: 1 };
}

/** 引擎配置快照：TaskForm 的模型目录懒加载会读它，缺字段会在 applySnapshot 崩。 */
const ENGINE_SNAPSHOT = {
  kimi: { exists: true, providers: [] },
  codex: { exists: true, catalogModels: [], model: '', reasoningEffort: '', multiAgentV2: false, multiAgent: false, agentsEnabled: false },
  opencode: { installed: true },
  'omp': { installed: true },
  antigravity: { installed: true },
  claude: { installed: true },
  dsh: { installed: false },
  pi: { installed: false, models: [] },
};

/** IPC 桥兜底：未显式桩掉的方法统一返回空数组（只关心渲染与保存载荷）。 */
function stubBridge(): void {
  const base: Record<string, unknown> = {
    cronList: async () => [],
    cronRunsList: async () => [],
    cronSave: async (task: CronTask) => {
      saved.push(task);
      return [];
    },
    cronDelete: async () => [],
    engineConfigsGet: async () => ENGINE_SNAPSHOT,
    // 目录懒加载必须返回带 models 的形状：跨用例共享 store，[] 会让下一次挂载
    // 在 cur.models.length 上崩（本文件只关心交接策略，目录内容无意义）。
    opencodeCatalogGet: async () => ({ models: [] }),
    ompCatalogGet: async () => ({ models: [] }),
    dshCatalogGet: async () => ({ models: [] }),
    onCronChanged: () => () => undefined,
    onCronRunsChanged: () => () => undefined,
  };
  (window as unknown as { cyberslots: unknown }).cyberslots = new Proxy(base, {
    get: (target, key) => (key in target ? target[key as string] : async () => []),
  });
}

function task(over: Partial<CronTask> = {}): CronTask {
  return {
    id: 't1',
    name: '交接任务',
    cron: '0 9 * * *',
    crons: ['0 9 * * *'],
    prompt: '干活',
    engine: 'codex',
    cwd: '',
    enabled: true,
    createdAt: 1,
    sessionIds: ['s1'],
    ...over,
  };
}

/** 直接进编辑态：cronOpen=true 且 cronEditTask 已置（ScheduledView 挂载时消费）。 */
async function mountEditing(t: CronTask): Promise<HTMLElement> {
  useChatStore.setState({ cronOpen: true, cronEditTask: t });
  const container = document.createElement('div');
  document.body.appendChild(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(<ScheduledView />);
  });
  await act(async () => {
    await Promise.resolve();
  });
  // ScheduledView 走 window scope root / body portal；查询用 document.body。
  return document.body;
}

/** 按可见文案精确点按钮：SlideTabs 的标签渲染两遍（隐形加粗占位 + 可见），
 *  归一后「文案」与「文案文案」都算命中，避免 includes 误点邻近按钮。 */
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
  await act(async () => {
    await Promise.resolve();
  });
}

beforeEach(() => {
  saved = [];
  stubBridge();
  useChatStore.setState({
    cronOpen: false,
    cronTasks: [],
    cronRuns: [],
    cronEditTask: null,
    cronAttachSessionId: null,
    cronListSessionId: null,
    sessions: [session('s1')] as never,
  });
});

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  for (const el of containers.splice(0)) el.remove();
});

describe('ScheduledView 交接策略配置', () => {
  it('已选目标引擎 → 露出两档选择器，缺省自动档并给出「装不下改正文全留」说明', async () => {
    const container = await mountEditing(task({ switchEngine: 'kimi' }));
    expect(container.textContent).toContain('交接策略');
    expect(container.textContent).toContain('自动');
    expect(container.textContent).toContain('装不下即失败');
    // 自动档缺省 → 说明句在场（选到别的档就该收起来）；降级出路是「正文全留」而非轮数
    expect(container.textContent).toContain('全量装不下时改为「正文全留」');
    expect(container.textContent).toContain('并在运行台账如实留账');
    // 说明句不含任何占位符（降级出路不是轮数，没有可渲染的数字）
    expect(container.textContent).not.toContain('{n}');
    // 轮数编辑框随第三档一起消失
    expect(container.querySelector('input[aria-label^="轮数"]')).toBeNull();
  });

  it('★ 已下线的「仅带最近 N 轮」档：选项、编辑框、文案一律不再出现', async () => {
    const container = await mountEditing(task({ switchEngine: 'kimi' }));
    expect(container.textContent).toContain('交接策略'); // 选择器本身还在（两档）
    expect(container.textContent).not.toContain('仅带最近');
    expect([...container.querySelectorAll('button')].some((b) => (b.textContent ?? '').includes('仅带最近'))).toBe(false);
    expect(container.querySelector('input[aria-label^="轮数"]')).toBeNull();
  });

  it('未选引擎（跟随各对话）→ 交接策略选择器整体不渲染', async () => {
    const container = await mountEditing(task({ switchEngine: undefined }));
    expect(container.textContent).not.toContain('交接策略');
    expect(container.textContent).not.toContain('装不下即失败');
  });

  it('auto 档缺省保存 → 载荷不带 handover', async () => {
    const container = await mountEditing(task({ switchEngine: 'kimi' }));
    await clickByText(container, '保存任务');
    expect(saved).toHaveLength(1);
    expect(saved[0]!.handover).toBeUndefined();
    expect(saved[0]!.switchEngine).toBe('kimi');
  });

  it('★ 磁盘上的历史 {recent:N} 脏值 → 落回自动档、保存即清除（不残留不崩）', async () => {
    // 值域收敛后 'recent' 已不在 CronTask.handover 内，但旧 cron 配置里仍有。界面必须
    // 当它是「自动」档：装得下走全量、装不下走正文全留 —— 两条路的信息量都 ≥ 旧的
    // 「只带最近 N 轮」（后者会整轮丢弃正文）。
    const container = await mountEditing(task({ switchEngine: 'kimi', handover: { recent: 6 } as never }));
    expect(container.textContent).toContain('交接策略');
    expect(container.textContent).not.toContain('仅带最近');
    expect(container.textContent).toContain('全量装不下时改为「正文全留」'); // 落在自动档
    await clickByText(container, '保存任务');
    expect(saved).toHaveLength(1);
    expect(saved[0]!.handover).toBeUndefined();
  });

  it('选「装不下即失败」档保存 → handover = full-or-fail，自动档说明句收起', async () => {
    const container = await mountEditing(task({ switchEngine: 'kimi' }));
    await clickByText(container, '装不下即失败');
    expect(container.textContent).not.toContain('并在运行台账如实留账');
    await clickByText(container, '保存任务');
    expect(saved).toHaveLength(1);
    expect(saved[0]!.handover).toBe('full-or-fail');
  });

  it('切回自动档能清掉已有的 handover 配置', async () => {
    const container = await mountEditing(task({ switchEngine: 'kimi', handover: 'full-or-fail' }));
    await clickByText(container, '自动');
    await clickByText(container, '保存任务');
    expect(saved).toHaveLength(1);
    expect(saved[0]!.handover).toBeUndefined();
  });
});
