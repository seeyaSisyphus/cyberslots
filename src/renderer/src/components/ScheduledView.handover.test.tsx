// @vitest-environment jsdom
/**
 * ScheduledView 「交接策略」配置面测试：
 * 1. 仅当「引擎方式 = 统一切换到」且已选定目标引擎时露出三档选择器；
 * 2. 未选引擎（跟随各对话）时选择器整体不渲染；
 * 3. 保存载荷口径：auto 档不写 handover（= 契约缺省）、recent 档写
 *    { recent: 6 }（显式有损，N 取 DEFAULT_ENGINE_SWITCH_RECENT_TURNS）、
 *    full-or-fail 档写字面量。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DEFAULT_ENGINE_SWITCH_RECENT_TURNS, type CronTask } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import ScheduledView from './ScheduledView';
// 上界真源：与渲染层同源取用（禁止在测试里写 200 副本）
import { CRON_HANDOVER_MAX_RECENT } from '@shared/types';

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
  omp: { installed: true },
  antigravity: { installed: true },
  claude: { installed: true },
  dsh: { installed: false },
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
async function mountEditing(t: CronTask): Promise<HTMLDivElement> {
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
  return container;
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

/** 受控 input 写入：绕过 React 的 value tracker（同 ArchivedView.test 的 nativeSetter 法）。
 *  事件必须在 act 内派发，否则 React 的合成事件不被冲刷（DOM 值会假绿）。 */
async function typeInput(input: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

/** 失焦落定：React 18 的 onBlur 只由原生 focusout 驱动（blur 不冒泡、无注册）
 *  —— 显式派发冒泡的 focusout，并在 act 内冲刷。 */
async function blurInput(input: HTMLInputElement): Promise<void> {
  await act(async () => {
    input.focus();
    input.blur();
    input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
  });
}

/** recent 档的 N 编辑框（标签携带范围，取前缀定位）。 */
function turnsInput(container: HTMLElement): HTMLInputElement {
  const el = container.querySelector('input[aria-label^="轮数"]');
  if (!el) throw new Error('找不到轮数输入框');
  return el as HTMLInputElement;
}

beforeEach(() => {
  saved = [];
  stubBridge();
  useChatStore.setState({
    cronOpen: false,
    cronTasks: [],
    cronRuns: [],
    cronEditTask: null,
    cronPrefill: null,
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
  it('已选目标引擎 → 露出三档选择器，缺省自动档并给出「装不下只带最近 6 轮留账」说明', async () => {
    const container = await mountEditing(task({ switchEngine: 'kimi' }));
    expect(container.textContent).toContain('交接策略');
    expect(container.textContent).toContain('自动');
    expect(container.textContent).toContain('装不下即失败');
    expect(container.textContent).toContain('仅带最近 6 轮');
    // 自动档缺省 → 说明句在场（选到别的档就该收起来）
    expect(container.textContent).toContain('只带最近 6 轮，并在运行台账如实留账');
    // 降级轮数由共享常量渲染（不是文案里写死的数字），占位符不得漏渲染成 {n}
    expect(container.textContent).toContain(`只带最近 ${DEFAULT_ENGINE_SWITCH_RECENT_TURNS} 轮`);
    expect(container.textContent).not.toContain('{n}');
    // 非 recent 档不露轮数编辑框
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

  it('选 recent 档保存 → handover = { recent: 6 }，说明句收起', async () => {
    const container = await mountEditing(task({ switchEngine: 'kimi' }));
    await clickByText(container, '仅带最近 6 轮');
    expect(container.textContent).not.toContain('并在运行台账如实留账');
    await clickByText(container, '保存任务');
    expect(saved).toHaveLength(1);
    expect(saved[0]!.handover).toEqual({ recent: 6 });
  });

  it('recent 档的 N 可编辑：改成 12 → 标签与保存载荷同步为 12', async () => {
    const container = await mountEditing(task({ switchEngine: 'kimi' }));
    await clickByText(container, '仅带最近 6 轮');
    // recent 档才露出编辑框，初值 = 缺省常量
    const input = turnsInput(container);
    expect(input.value).toBe(String(DEFAULT_ENGINE_SWITCH_RECENT_TURNS));
    expect(input.getAttribute('aria-label')).toContain(String(CRON_HANDOVER_MAX_RECENT));

    await typeInput(input, '12');
    await blurInput(input);
    // 标签（档位胶囊文案）跟着改 —— 用户改的 N 必须和保存的值同一个
    expect(turnsInput(container).value).toBe('12');
    expect(container.textContent).toContain('仅带最近 12 轮');

    await clickByText(container, '保存任务');
    expect(saved.at(-1)!.handover).toEqual({ recent: 12 });
  });

  it('N 越界落定即夹取：999 → 200、0 → 1（上界与主进程同真源）', async () => {
    const container = await mountEditing(task({ switchEngine: 'kimi' }));
    await clickByText(container, '仅带最近 6 轮');
    await typeInput(turnsInput(container), '999');
    await blurInput(turnsInput(container));
    expect(turnsInput(container).value).toBe(String(CRON_HANDOVER_MAX_RECENT));
    await clickByText(container, '保存任务');
    expect(saved.at(-1)!.handover).toEqual({ recent: CRON_HANDOVER_MAX_RECENT });

    // 下界：0（与空串一样落回合法值，绝不保存出 0 轮）
    const container2 = await mountEditing(task({ switchEngine: 'kimi' }));
    await clickByText(container2, '仅带最近 6 轮');
    await typeInput(turnsInput(container2), '0');
    await blurInput(turnsInput(container2));
    expect(turnsInput(container2).value).toBe('1');
    await clickByText(container2, '保存任务');
    expect(saved.at(-1)!.handover).toEqual({ recent: 1 });
  });

  it('改完 N 未失焦直接保存：存的就是界面上看到的 N（不回落旧值）', async () => {
    const container = await mountEditing(task({ switchEngine: 'kimi' }));
    await clickByText(container, '仅带最近 6 轮');
    // 只输入、不失焦：真机点「保存」会先 blur，但存到几轮不该取决于焦点时序
    await typeInput(turnsInput(container), '15');
    await clickByText(container, '保存任务');
    expect(saved.at(-1)!.handover).toEqual({ recent: 15 });
  });

  it('改完 N 再切回自动档 → 保存不写 handover（档位切换不残留）', async () => {
    const container = await mountEditing(task({ switchEngine: 'kimi' }));
    await clickByText(container, '仅带最近 6 轮');
    await typeInput(turnsInput(container), '20');
    await blurInput(turnsInput(container));
    await clickByText(container, '自动');
    await clickByText(container, '保存任务');
    expect(saved.at(-1)!.handover).toBeUndefined();
  });

  it('选「装不下即失败」档保存 → handover = full-or-fail', async () => {
    const container = await mountEditing(task({ switchEngine: 'kimi' }));
    await clickByText(container, '装不下即失败');
    await clickByText(container, '保存任务');
    expect(saved).toHaveLength(1);
    expect(saved[0]!.handover).toBe('full-or-fail');
  });

  it('切回自动档（再选 recent 前）能清掉已有的 handover 配置', async () => {
    const container = await mountEditing(task({ switchEngine: 'kimi', handover: 'full-or-fail' }));
    await clickByText(container, '自动');
    await clickByText(container, '保存任务');
    expect(saved).toHaveLength(1);
    expect(saved[0]!.handover).toBeUndefined();
  });
});
