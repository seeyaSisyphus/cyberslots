// @vitest-environment jsdom
/**
 * RaceSetup 桌面端赛马发令测试：
 * 1. 选手 A/B/C 等只读角色放开 DSH 引擎选择，不展示模式行，固定标准模式收进角色名 hover Tip；
 * 2. 执行者（Builder）选择 DSH 引擎时，独立呈现模式下拉行（标准模式 / 极简模式）；
 * 3. 摘录双模式发令链路（端到端）：默认 user-only 的 contextSeed 不含助手正文；
 *    切「完整对话脉络」后 race.create 收到含助手分析与文件定位的 contextSeed；
 *    关闭后立刻重开（同一实例不卸载）回到 user-only，不沿用上一场选择。
 */

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildSeedItems, serializeContextSeed } from '@shared/raceSeed';
import { makeTestRaceViewModel } from '../../../../../test/raceViewModelFixture';
import { useChatStore } from '../../store/chatStore';
import { useRaceStore } from '../../store/raceStore';
import { useToastStore } from '../../store/toastStore';
import RaceSetup from './RaceSetup';

const ENGINE_SNAPSHOT = {
  kimi: { exists: true, providers: [] },
  codex: { exists: true, catalogModels: [], model: '', reasoningEffort: '', multiAgentV2: false, multiAgent: false, agentsEnabled: false },
  opencode: { installed: true },
  'omp': { installed: true },
  claude: { installed: true },
  dsh: { installed: true },
  pi: { installed: false, models: [] },
};

const roots: Root[] = [];
let container: HTMLDivElement;
/** 最近一次 race.create 的入参（发令链路端到端断言用）。 */
let raceCreatePayload: Record<string, unknown> | undefined;

/** 带助手正文 + 工具文件轨迹的宿主对话（完整脉络模式的数据源）。 */
const RICH_MESSAGES = [
  { kind: 'user', id: 'u1', text: '不要动 X 模块' },
  { kind: 'text', id: 'a1', text: '已核对 X 模块的调用链', streaming: false },
  {
    kind: 'tool_call',
    id: 't1',
    locations: ['src/a.ts', 'src/b.ts'],
    status: 'completed',
    toolName: 'Read',
    toolKind: 'read',
  },
  { kind: 'user', id: 'u2', text: '继续' },
];

function renderSetup(): void {
  const root = createRoot(container);
  roots.push(root);
  act(() => {
    root.render(<RaceSetup />);
  });
}

/** 等待打开效应 / 目录 IPC 结算（act 内推进微任务与定时器）。 */
async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 30));
  });
}

/** 按可见文案点按钮（portal 到 body，故用 document 查询）。 */
function clickButtonByText(text: string): void {
  const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes(text));
  expect(btn).toBeDefined();
  act(() => btn!.click());
}

function click(el: Element): void {
  act(() => (el as HTMLElement).click());
}

function fireButton(): HTMLButtonElement {
  return [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('发令'))!;
}

function typeInto(ta: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(ta, value);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function typePrompt(value: string): void {
  typeInto(document.querySelector('textarea') as HTMLTextAreaElement, value);
}

/** 宿主对话注入当前活动会话（摘录条目来源）。 */
function useRichMessages(): void {
  useChatStore.setState({ ui: { s1: { messages: RICH_MESSAGES } } as never });
}

describe('RaceSetup DSH 角色选择与模式独立呈现', () => {
  beforeEach(() => {
    raceCreatePayload = undefined;
    useToastStore.setState({ active: null });
    const base: Record<string, unknown> = {
      engineConfigsGet: async () => ENGINE_SNAPSHOT,
      opencodeCatalogGet: async () => ({ models: [] }),
      ompCatalogGet: async () => ({ models: [] }),
      dshCatalogGet: async () => ({ models: [] }),
      trustCheck: async () => ({ trusted: true }),
      raceCreate: async (payload: Record<string, unknown>) => {
        raceCreatePayload = payload;
        return { id: 'r1' };
      },
    };
    (window as unknown as { cyberslots: unknown }).cyberslots = new Proxy(base, {
      get: (target, prop: string) => target[prop] ?? (() => Promise.resolve([])),
    });

    container = document.createElement('div');
    useRaceStore.setState({
      setupOpen: true,
      races: {},
    });

    useChatStore.setState({
      sessions: [{ id: 's1', title: '测试会话', engine: 'codex', cwd: '/test' } as never],
      activeSessionId: 's1',
      ui: {},
      settings: {
        language: 'zh',
        engineOrder: ['codex', 'dsh', 'kimi'],
        race: {
          enableRacerC: false,
          defaultPreJudgeMode: 'off',
          roles: {
            racerA: { engine: 'codex', modelId: 'gpt-5', effort: '' },
            racerB: { engine: 'codex', modelId: 'gpt-5', effort: '' },
            judge: { engine: 'codex', modelId: 'gpt-5', effort: '' },
            builder: { engine: 'dsh', modelId: 'deepseek-r1', effort: 'max' },
            auditor: { engine: 'codex', modelId: 'gpt-5', effort: '' },
          },
        },
      } as never,
      engineAvailability: { codex: true, dsh: true, kimi: true } as never,
    });
  });

  afterEach(() => {
    while (roots.length > 0) {
      const r = roots.pop();
      act(() => r?.unmount());
    }
    container.remove();
    document.body.innerHTML = '';
  });

  it('只读角色（如选手 A）可选 DSH 引擎，模式说明收进角色名 hover Tip', async () => {
    renderSetup();

    // 找到所有角色行的第一列 span（RaceSetup 经 OverlaySurface portal 到 body）
    const spans = Array.from(document.querySelectorAll('span'));
    const racerASpan = spans.find((s) => s.textContent?.trim() === '选手 A');
    expect(racerASpan).toBeDefined();

    // 找到选手 A 所在行并定位引擎 combobox 触发器
    const racerARow = racerASpan!.closest('.grid') as HTMLElement;
    expect(racerARow).toBeDefined();
    const engineCombobox = racerARow.querySelector('button[role="combobox"]') as HTMLButtonElement;
    expect(engineCombobox).toBeDefined();
    expect(engineCombobox.textContent).toContain('Codex');

    // 点击展开引擎下拉浮层
    act(() => {
      engineCombobox.click();
    });

    // 校验 DSH 选项存在且未被禁用，且文本不含「仅执行者」
    const options = Array.from(document.body.querySelectorAll('[role="option"]'));
    const dshOption = options.find((el) => el.getAttribute('data-value') === 'dsh') as HTMLElement;
    expect(dshOption).toBeDefined();
    expect(dshOption?.getAttribute('aria-disabled')).toBeNull();
    expect(dshOption?.textContent).not.toContain('仅执行者');

    // 切换选手 A 到 DSH 引擎
    act(() => {
      dshOption.click();
    });

    // 验证选手 A 引擎显示为 DeepSeek Harness
    expect(engineCombobox.textContent).toContain('DeepSeek Harness');

    // 非 Builder 不再占用模式附翼，固定标准模式的原因只在角色名 hover 时展示。
    const racerAContainer = racerARow.parentElement as HTMLElement;
    expect(racerAContainer.querySelector('[data-preset-wing="readonly"]')).toBeNull();
    expect(racerAContainer.textContent).not.toContain('标准模式');
    const roleHint = racerAContainer.querySelector('[data-dsh-preset-hint="racerA"]')!;
    expect(roleHint).not.toBeNull();
    await act(async () => {
      roleHint.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 450));
    });
    const tooltip = [...document.body.querySelectorAll('[role="tooltip"]')].find((el) => el.textContent?.includes('固定标准模式'));
    expect(tooltip).toBeDefined();
  });

  it('执行者（Builder）选 DSH 引擎时，独立展示模式下拉行', () => {
    renderSetup();

    // 找到执行者角色行（portal 到 body）
    const spans = Array.from(document.querySelectorAll('span'));
    const builderSpan = spans.find((s) => s.textContent?.trim() === '执行者');
    expect(builderSpan).toBeDefined();

    const builderRow = builderSpan!.closest('.grid') as HTMLElement;
    expect(builderRow).toBeDefined();
    const builderContainer = builderRow.parentElement as HTMLElement;

    // 执行者默认即为 dsh，应该独立展示模式选择行
    expect(builderContainer.textContent).toContain('模式');
    expect(builderContainer.textContent).toContain('标准模式');

    // 模式 combobox 存在且显示标准模式
    const comboboxes = Array.from(builderContainer.querySelectorAll('button[role="combobox"]'));
    const presetCombobox = comboboxes.find((b) => b.textContent?.includes('标准模式'));
    expect(presetCombobox).toBeDefined();
  });

  it('默认仅我的要求发令：race.create 的 contextSeed 不含助手正文（防锚定默认档）', async () => {
    useRichMessages();
    renderSetup();
    await flush();
    // 有助手产出 → 双模式分段出现，但默认档仍是「仅我的要求」。
    expect([...document.querySelectorAll('button')].find((b) => b.textContent?.includes('完整对话脉络'))).toBeDefined();
    const userOnlyChars = serializeContextSeed(buildSeedItems(RICH_MESSAGES as never, ''), 'zh', 'user-only').length;
    expect(document.body.textContent).toContain(`约 ${userOnlyChars} 字`);
    typePrompt('把 X 改成 Y');
    await act(async () => {
      fireButton().click();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(raceCreatePayload).toBeTruthy();
    const seed = String(raceCreatePayload!.contextSeed ?? '');
    expect(seed).toContain('【我此前的历次要求（按时间顺序）】');
    expect(seed).toContain('1. 不要动 X 模块');
    expect(seed).not.toContain('已核对 X 模块的调用链');
    expect(seed).not.toContain('【前序对话脉络');
    expect(raceCreatePayload!.contextRecipe).toMatchObject({ version: 1, mode: 'user-only', includedIds: ['u1'] });
  });

  it('user-only 空窗口不上传配方，保留主进程旧兜底', async () => {
    useChatStore.setState({ ui: { s1: { messages: [] } } as never });
    renderSetup();
    await flush();
    typePrompt('把 X 改成 Y');
    await act(async () => {
      fireButton().click();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(raceCreatePayload!.contextRecipe).toBeUndefined();
    expect(raceCreatePayload!.contextSeed).toBeUndefined();
  });

  it('主进程拒绝发令时展示错误，不再只有按钮闪烁', async () => {
    useRichMessages();
    (window.cyberslots as unknown as { raceCreate: () => Promise<never> }).raceCreate = async () => {
      throw new Error('部分所选历史已变化');
    };
    renderSetup();
    await flush();
    typePrompt('把 X 改成 Y');
    await act(async () => {
      fireButton().click();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(useToastStore.getState().active?.message).toBe('部分所选历史已变化');
  });

  it('切到完整对话脉络发令：race.create 的 contextSeed 含助手正文与工具文件定位', async () => {
    useRichMessages();
    renderSetup();
    await flush();
    clickButtonByText('完整对话脉络');
    // 模式必须真正接到子组件（否则载荷是 conversation、分段却高亮 user-only）：
    // aria-pressed 与块头字数都按当前模式呈现。
    const userOnly = [...document.querySelectorAll('button')].find((b) => b.textContent === '仅我的要求')!;
    const conversation = [...document.querySelectorAll('button')].find((b) => b.textContent === '完整对话脉络')!;
    expect(conversation.getAttribute('aria-pressed')).toBe('true');
    expect(userOnly.getAttribute('aria-pressed')).toBe('false');
    const expectedChars = serializeContextSeed(buildSeedItems(RICH_MESSAGES as never, ''), 'zh', 'conversation').length;
    expect(document.body.textContent).toContain(`约 ${expectedChars} 字`);
    typePrompt('把 X 改成 Y');
    await act(async () => {
      fireButton().click();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(raceCreatePayload).toBeTruthy();
    const seed = String(raceCreatePayload!.contextSeed ?? '');
    expect(seed).toContain('【前序对话脉络');
    expect(seed).toContain('【助手分析与定位】');
    expect(seed).toContain('涉及文件：src/a.ts、src/b.ts');
    expect(seed).toContain('已核对 X 模块的调用链');
    expect(seed).not.toContain('【我此前的历次要求');
    expect(raceCreatePayload!.contextRecipe).toMatchObject({ version: 1, mode: 'conversation', includedIds: ['u1'] });
  });

  it('单轮助手分析胶囊端到端：关掉后该轮助手正文不上传，再点恢复', async () => {
    useRichMessages();
    renderSetup();
    await flush();
    clickButtonByText('完整对话脉络');
    const expand = document.querySelector('button[aria-label="展开 / 收起"]') as HTMLButtonElement;
    expect(expand).toBeTruthy();
    act(() => expand.click());
    const chip = (): HTMLButtonElement =>
      [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        /含助手分析|不带本轮助手分析/.test(b.textContent ?? ''),
      )!;
    // 关 → 开 → 再关：每次点击都走父级 onToggleAssistant 的真实接线。
    act(() => chip().click());
    expect(document.body.textContent).toContain('不带本轮助手分析（点按恢复）');
    act(() => chip().click());
    expect(document.body.textContent).toContain('含助手分析 · 约');
    act(() => chip().click());
    expect(document.body.textContent).toContain('不带本轮助手分析（点按恢复）');
    typePrompt('把 X 改成 Y');
    await act(async () => {
      fireButton().click();
      await new Promise((r) => setTimeout(r, 30));
    });
    const seed = String(raceCreatePayload!.contextSeed ?? '');
    // 唯一一轮助手分析被关掉 → 退回 user-only 口径（不冒充完整脉络）。
    expect(seed).toContain('【我此前的历次要求（按时间顺序）】');
    expect(seed).toContain('1. 【我的要求】不要动 X 模块');
    expect(seed).not.toContain('已核对 X 模块的调用链');
    expect(seed).not.toContain('涉及文件');
  });

  it('两轮助手只关一轮：stripAssistantIds 随 conversation 配方出网', async () => {
    useChatStore.setState({ ui: { s1: { messages: [
      { kind: 'user', id: 'u1', text: '第一项要求' },
      { kind: 'text', id: 'a1', text: '第一轮分析', streaming: false },
      { kind: 'user', id: 'u2', text: '第二项要求' },
      { kind: 'text', id: 'a2', text: '第二轮分析', streaming: false },
    ] } } as never });
    renderSetup();
    await flush();
    clickButtonByText('完整对话脉络');
    click(document.querySelector('button[aria-label="展开 / 收起"]')!);
    const firstChip = [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('含助手分析'))!;
    click(firstChip);
    typePrompt('把 X 改成 Y');
    await act(async () => {
      fireButton().click();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(raceCreatePayload!.contextRecipe).toMatchObject({ mode: 'conversation', includedIds: ['u1', 'u2'], stripAssistantIds: ['u1'] });
  });

  it('切到完整脉络 → 关闭 → 重开：回到仅我的要求（不沿用上一场）', async () => {
    useRichMessages();
    renderSetup();
    await flush();
    clickButtonByText('完整对话脉络');
    // 复用同一实例：关闭后立刻重开（仍在离场动画窗口内，组件不卸载），
    // 只有「打开时显式重置」能把模式拉回 user-only。
    act(() => useRaceStore.getState().closeSetup());
    act(() => useRaceStore.setState({ setupOpen: true }));
    await flush();
    const userOnly = [...document.querySelectorAll('button')].find((b) => b.textContent === '仅我的要求')!;
    const conversation = [...document.querySelectorAll('button')].find((b) => b.textContent === '完整对话脉络')!;
    expect(userOnly.getAttribute('aria-pressed')).toBe('true');
    expect(conversation.getAttribute('aria-pressed')).toBe('false');
    typePrompt('把 X 改成 Y');
    await act(async () => {
      fireButton().click();
      await new Promise((r) => setTimeout(r, 30));
    });
    const seed = String(raceCreatePayload!.contextSeed ?? '');
    expect(seed).toContain('【我此前的历次要求（按时间顺序）】');
    expect(seed).not.toContain('已核对 X 模块的调用链');
  });

  it('关闭→重开重置摘录编辑与单轮助手开关（不沿用上一场）', async () => {
    useRichMessages();
    renderSetup();
    await flush();
    clickButtonByText('完整对话脉络');
    const toggleBtn = document.querySelector('button[aria-label="携带本对话上下文"]')!;
    const editor = toggleBtn.closest('.border-t') as HTMLElement;
    click(editor.querySelector('button[aria-label="展开 / 收起"]')!);
    click([...editor.querySelectorAll('button')].find((b) => b.textContent === '不要动 X 模块')!);
    typeInto(editor.querySelectorAll('textarea')[0]!, '上一场编辑');
    click([...editor.querySelectorAll('button')].find((b) => b.textContent?.includes('含助手分析'))!);
    expect(editor.textContent).toContain('不带本轮助手分析（点按恢复）');
    act(() => useRaceStore.getState().closeSetup());
    act(() => useRaceStore.setState({ setupOpen: true }));
    await flush();
    const toggleBtn2 = document.querySelector('button[aria-label="携带本对话上下文"]')!;
    const editor2 = toggleBtn2.closest('.border-t') as HTMLElement;
    click(editor2.querySelector('button[aria-label="展开 / 收起"]')!);
    expect(editor2.textContent).toContain('不要动 X 模块');
    expect(editor2.textContent).not.toContain('上一场编辑');
    expect(editor2.textContent).toContain('含助手分析 · 约');
  });

  it('关闭携带后发令 → contextSeed 为 undefined（桌面关闭路径）', async () => {
    useRichMessages();
    renderSetup();
    await flush();
    const cb = document.querySelector('button[aria-label="携带本对话上下文"]') as HTMLButtonElement;
    expect(cb).toBeTruthy();
    act(() => cb.click());
    typePrompt('把 X 改成 Y');
    await act(async () => {
      fireButton().click();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(raceCreatePayload).toBeTruthy();
    expect(raceCreatePayload!.contextSeed).toBeUndefined();
    expect(raceCreatePayload!.contextRecipe).toMatchObject({ version: 1, mode: 'none', includedIds: [] });
  });

  it('打开期间助手流式完成 → 摘录自动补出完整脉络（无需关闭重开）', async () => {
    const user = { kind: 'user', id: 'u1', text: '不要动 X 模块' };
    useChatStore.setState({
      ui: {
        s1: {
          messages: [user, { kind: 'text', id: 'a1', text: '正在分析', streaming: true }],
        },
      } as never,
    });
    renderSetup();
    await flush();
    expect(document.body.textContent).not.toContain('完整对话脉络');
    act(() =>
      useChatStore.setState({
        ui: {
          s1: {
            messages: [
              user,
              { kind: 'text', id: 'a1', text: '分析完成', streaming: false },
              { kind: 'tool_call', id: 't1', locations: ['src/a.ts'], status: 'completed' },
            ],
          },
        } as never,
      }),
    );
    await flush();
    expect(document.body.textContent).toContain('完整对话脉络');
    clickButtonByText('完整对话脉络');
    typePrompt('把 X 改成 Y');
    await act(async () => {
      fireButton().click();
      await new Promise((r) => setTimeout(r, 30));
    });
    const seed = String(raceCreatePayload!.contextSeed ?? '');
    expect(seed).toContain('分析完成');
    expect(seed).toContain('涉及文件：src/a.ts');
  });

  it('消息更新保留用户编辑/勾选/单轮助手开关（merge 接线）', async () => {
    useRichMessages();
    renderSetup();
    await flush();
    clickButtonByText('完整对话脉络');
    const toggleBtn = document.querySelector('button[aria-label="携带本对话上下文"]')!;
    const editor = toggleBtn.closest('.border-t') as HTMLElement;
    expect(editor).toBeTruthy();
    click(editor.querySelector('button[aria-label="展开 / 收起"]')!);
    click([...editor.querySelectorAll('button')].find((b) => b.textContent === '不要动 X 模块')!);
    typeInto(editor.querySelectorAll('textarea')[0]!, '用户改过的要求');
    click(editor.querySelectorAll('input[type="checkbox"]')[0]!);
    click([...editor.querySelectorAll('button')].find((b) => b.textContent?.includes('含助手分析'))!);
    expect(editor.textContent).toContain('不带本轮助手分析（点按恢复）');
    act(() =>
      useChatStore.setState({
        ui: {
          s1: {
            messages: [
              ...RICH_MESSAGES,
              { kind: 'text', id: 'a2', text: '追加分析', streaming: false },
            ],
          },
        } as never,
      }),
    );
    await flush();
    const toggleBtn2 = document.querySelector('button[aria-label="携带本对话上下文"]')!;
    const editor2 = toggleBtn2.closest('.border-t') as HTMLElement;
    expect(editor2.textContent).toContain('用户改过的要求');
    expect(editor2.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[0]!.checked).toBe(false);
    expect(editor2.textContent).toContain('不带本轮助手分析（点按恢复）');
    // 恢复勾选与助手开关后发令：载荷必须使用合并后的编辑文本与最新助手素材。
    click(editor2.querySelectorAll('input[type="checkbox"]')[0]!);
    click([...editor2.querySelectorAll('button')].find((b) => b.textContent?.includes('不带本轮助手分析'))!);
    typePrompt('把 X 改成 Y');
    await act(async () => {
      fireButton().click();
      await new Promise((r) => setTimeout(r, 30));
    });
    const seed = String(raceCreatePayload!.contextSeed ?? '');
    expect(seed).toContain('用户改过的要求');
    expect(seed).toContain('已核对 X 模块的调用链');
  });

  it('英文设置 → contextSeed 使用英文标签（无中文）', async () => {
    useRichMessages();
    useChatStore.setState({
      settings: { ...(useChatStore.getState().settings as object), language: 'en' } as never,
    });
    renderSetup();
    await flush();
    const conv = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Full conversation'))!;
    expect(conv).toBeTruthy();
    click(conv);
    typePrompt('change X to Y');
    const start = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Start'))!;
    expect(start).toBeTruthy();
    await act(async () => {
      start.click();
      await new Promise((r) => setTimeout(r, 30));
    });
    const seed = String(raceCreatePayload!.contextSeed ?? '');
    expect(seed).toContain('[Prior conversation context');
    expect(seed).toContain('Files: src/a.ts, src/b.ts');
    expect(seed).not.toContain('涉及文件');
    expect(seed).not.toContain('【我的要求】');
  });

  it('AI 初审分段胶囊挂载 seg-track / seg-pill（ease-spring），选中项带 data-active + font-semibold', async () => {
    renderSetup();
    await flush();

    const track = [...document.querySelectorAll('.seg-track')].find((el) => el.textContent?.includes('仅建议'));
    expect(track).toBeTruthy();
    const pill = track!.querySelector('.seg-pill');
    expect(pill).toBeTruthy();
    expect(pill!.className).toContain('ease-spring');

    const offBtn = [...track!.querySelectorAll('button')].find((b) => b.textContent?.includes('关闭'))!;
    const suggestBtn = [...track!.querySelectorAll('button')].find((b) => b.textContent?.includes('仅建议'))!;
    expect(offBtn.getAttribute('data-active')).toBe('true');
    expect(offBtn.className).toContain('font-semibold');
    expect(offBtn.querySelector('span[aria-hidden]')?.className).toContain('font-semibold');
    expect(suggestBtn.getAttribute('data-active')).toBe('false');

    click(suggestBtn);
    expect(suggestBtn.getAttribute('data-active')).toBe('true');
    expect(suggestBtn.className).toContain('font-semibold');
    expect(offBtn.getAttribute('data-active')).toBe('false');
  });

  it('类别说明收进各自 hover Tip，附件与提示词入口并入任务输入卡', async () => {
    renderSetup();
    await flush();

    expect(document.body.textContent).not.toContain('工作目录：');
    const repairBudget = document.querySelector('[role="spinbutton"][aria-label="最大修复轮次"]')!;
    const auditorCount = document.querySelector('[role="radiogroup"][aria-label="审计人数"]')!;
    const buildAuditSection = repairBudget.closest('section')!;
    expect(buildAuditSection).not.toBeNull();
    expect(auditorCount.closest('[data-race-setup-secondary-controls]')).not.toBeNull();
    expect(buildAuditSection.contains(auditorCount)).toBe(true);
    const modeHints = [
      ['full', '多模型规划 → 互驳融合 → 执行 → 独立审计与修复'],
      ['plan_only', '只做方案规划、交叉反驳与裁判定稿，不改动工作区文件'],
      ['build_audit', '直接按已定方案交由执行者实施，并由独立审计把关与修复'],
      ['audit_repair', '直接审计当前工作区改动，发现问题后由执行者定向修复'],
    ] as const;
    // 左栏只展示当前激活模式的一行副标，其余模式仅存于各自 hover Tip。
    expect(document.body.textContent).toContain(modeHints[0][1]);
    for (const [, hint] of modeHints.slice(1)) {
      expect(document.body.textContent).not.toContain(hint);
    }

    for (const [mode, hint] of modeHints) {
      const option = document.querySelector(`[data-race-mode-option="${mode}"]`)!;
      await act(async () => {
        option.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 450));
      });
      const tooltip = [...document.body.querySelectorAll('[role="tooltip"]')].find((el) => el.textContent === hint);
      expect(tooltip, `${mode} 应展示自己的类别说明`).toBeDefined();
      await act(async () => {
        option.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget: document.body }));
        await new Promise((resolve) => setTimeout(resolve, 150));
      });
    }

    const promptInput = document.querySelector('textarea[placeholder^="描述要赛马"]')!;
    const promptCard = promptInput.closest('[data-race-prompt-card]');
    expect(promptCard).not.toBeNull();
    expect(promptCard!.querySelector('.lucide-paperclip')?.closest('button')).not.toBeNull();
    expect(promptCard!.querySelector('input[type="file"]')).not.toBeNull();
    const promptTrigger = promptCard!.querySelector<HTMLButtonElement>('[data-testid="prompt-picker-trigger"]');
    expect(promptTrigger).not.toBeNull();

    const footer = fireButton().parentElement!;
    expect(footer.querySelector('.lucide-paperclip')).toBeNull();
    expect(footer.querySelector('[data-testid="prompt-picker-trigger"]')).toBeNull();
    // 发令按钮不再渲染 Ctrl↵ / ⌘↵ 快捷键文字徽标
    expect(fireButton().textContent).not.toMatch(/Ctrl|⌘|↵/);
    // 输入框具备清晰边界且单列布局
    expect(promptInput.parentElement?.className).toContain('border-line');
    expect(promptInput.parentElement?.className).toContain('bg-bg-input');

    click(promptTrigger!);
    await flush();
    expect(promptTrigger!.getAttribute('aria-expanded')).toBe('true');
  });

  it('从设置预填 defaultMaxRepairRounds，2–10 滚轮支持点击、键盘与滚轮并透传 raceCreate', async () => {
    useChatStore.setState({
      settings: {
        ...(useChatStore.getState().settings as unknown as Record<string, unknown>),
        race: {
          ...((useChatStore.getState().settings as unknown as { race: Record<string, unknown> }).race),
          defaultMaxRepairRounds: 6,
        },
      } as never,
    });
    renderSetup();
    await flush();

    const roller = document.querySelector<HTMLElement>('[role="spinbutton"][aria-label="最大修复轮次"]');
    expect(roller?.getAttribute('aria-valuenow')).toBe('6');
    expect(roller?.getAttribute('aria-valuemin')).toBe('2');
    expect(roller?.getAttribute('aria-valuemax')).toBe('10');
    expect(roller?.querySelector('[data-stepper-value]')?.textContent).toBe('6 轮');
    click(roller?.querySelector('[data-stepper-dec]') as HTMLElement);
    expect(roller?.getAttribute('aria-valuenow')).toBe('5');
    await act(async () => {
      roller?.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }));
    });
    expect(roller?.getAttribute('aria-valuenow')).toBe('10');
    click(roller?.querySelector('[data-stepper-dec]') as HTMLElement);
    expect(roller?.getAttribute('aria-valuenow')).toBe('9');

    typePrompt('修复轮次测试');
    await act(async () => {
      fireButton().click();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(raceCreatePayload?.maxRepairRounds).toBe(9);
  });

  it('P1-3 & P2-4：禁用选手 C 时失效策略提示重新选择并阻断发令（零静默回退），并克隆恢复 designateComment', async () => {
    const latestPayload = (): Record<string, unknown> | undefined => raceCreatePayload;
    const pickStrategy = async (label: string): Promise<void> => {
      const trigger = document.querySelector('button[aria-label="预置采纳策略"]') as HTMLButtonElement;
      expect(trigger).toBeTruthy();
      act(() => trigger.click());
      await flush();
      const opt = [...document.body.querySelectorAll('[role="option"]')].find((el) => el.textContent?.trim() === label) as HTMLElement | undefined;
      expect(opt, `策略选项 ${label} 应存在`).toBeDefined();
      act(() => opt!.click());
      await flush();
    };
    const assertNoStrategyOption = async (label: string): Promise<void> => {
      const trigger = document.querySelector('button[aria-label="预置采纳策略"]') as HTMLButtonElement;
      act(() => trigger.click());
      await flush();
      expect([...document.body.querySelectorAll('[role="option"]')].some((el) => el.textContent?.trim() === label)).toBe(false);
      act(() => trigger.click());
      await flush();
    };
    // 1. 默认设置禁用选手 C 但残留 adoptC：提示重新选择且发令禁用，手动选「采纳 A」后正常提交
    useChatStore.setState({
      settings: {
        ...(useChatStore.getState().settings as unknown as Record<string, unknown>),
        race: {
          ...((useChatStore.getState().settings as unknown as { race: Record<string, unknown> }).race),
          enableRacerC: false,
          defaultPreJudgeMode: 'designate',
          defaultDesignateStrategy: 'adoptC',
        },
      } as never,
    });
    renderSetup();
    await flush();

    await assertNoStrategyOption('采纳 C');
    expect(document.body.textContent).toContain('请重新选择策略');
    typePrompt('默认收敛测试');
    expect(fireButton().disabled).toBe(true);
    await pickStrategy('采纳 A');
    expect(fireButton().disabled).toBe(false);
    await act(async () => {
      fireButton().click();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(latestPayload()?.preJudgeMode).toBe('designate');
    expect(latestPayload()?.designateStrategy).toBe('adoptA');

    // 2. 克隆启用 C + preferC + designateComment，随后关闭选手 C 提示重新选择并保留评语
    raceCreatePayload = undefined;
    act(() => {
      useRaceStore.getState().openSetup({
        raceId: 'r-prev',
        prompt: 'prev',
        cwd: '/test',
        roles: {
          racerA: { engine: 'codex', modelId: 'gpt-5' },
          racerB: { engine: 'codex', modelId: 'gpt-5' },
          racerC: { engine: 'kimi', modelId: 'k3' },
          judge: { engine: 'codex', modelId: 'gpt-5' },
          builder: { engine: 'dsh', modelId: 'deepseek-r1', effort: 'max' },
          auditor: { engine: 'codex', modelId: 'gpt-5' },
        },
        includeC: true,
        preJudgeMode: 'designate',
        designateStrategy: 'preferC',
        designateComment: '保留边界校验',
        maxRepairRounds: 5,
      });
    });
    await flush();

    const commentBox = [...document.querySelectorAll('textarea')].find(
      (el) => el.getAttribute('placeholder')?.includes('评语') || el.value === '保留边界校验',
    ) as HTMLTextAreaElement | undefined;
    expect(commentBox?.value).toBe('保留边界校验');
    expect(document.body.textContent).toContain('以 C 为准');

    const racerCToggle = [...document.querySelectorAll('button')].find((b) =>
      (b.getAttribute('aria-label') ?? '').includes('启用第三选手'),
    ) as HTMLButtonElement | undefined;
    expect(racerCToggle).toBeTruthy();
    act(() => racerCToggle!.click());
    await flush();

    await assertNoStrategyOption('以 C 为准，结合其余');
    expect(document.body.textContent).toContain('请重新选择策略');
    typePrompt('关闭 C 需重选测试');
    expect(fireButton().disabled).toBe(true);
    await pickStrategy('采纳 A');
    await act(async () => {
      fireButton().click();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(latestPayload()?.designateStrategy).toBe('adoptA');
    expect(latestPayload()?.designateComment).toBe('保留边界校验');

    // 3. 克隆时若 includeC 已为 false 且携带 preferC，打开即提示重新选择且阻断发令
    raceCreatePayload = undefined;
    act(() => {
      useRaceStore.getState().openSetup({
        raceId: 'r-prev-2',
        prompt: 'prev-2',
        cwd: '/test',
        roles: {
          racerA: { engine: 'codex', modelId: 'gpt-5' },
          racerB: { engine: 'codex', modelId: 'gpt-5' },
          judge: { engine: 'codex', modelId: 'gpt-5' },
          builder: { engine: 'dsh', modelId: 'deepseek-r1', effort: 'max' },
          auditor: { engine: 'codex', modelId: 'gpt-5' },
        },
        includeC: false,
        preJudgeMode: 'designate',
        designateStrategy: 'preferC',
        designateComment: '只保留注释',
        maxRepairRounds: 3,
      });
    });
    await flush();
    typePrompt('克隆已禁用 C 需重选测试');
    expect(document.body.textContent).toContain('请重新选择策略');
    expect(fireButton().disabled).toBe(true);
    await pickStrategy('采纳 A');
    await act(async () => {
      fireButton().click();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(latestPayload()?.designateStrategy).toBe('adoptA');
    expect(latestPayload()?.designateComment).toBe('只保留注释');
  });

  it('build_audit 发令透传 contextRecipe.assistantPolicy（default-isolated / include-all / exclude-all）', async () => {
    const stagedMessages = [
      { kind: 'user', id: 'u1', turnId: 1, text: '先改按钮' },
      { kind: 'tool_call', id: 'tc1', turnId: 1, toolKind: 'edit', toolName: 'Edit', locations: ['src/btn.ts'], status: 'completed' },
      { kind: 'text', id: 'a1', turnId: 1, text: '已改按钮样式', streaming: false },
      { kind: 'user', id: 'u2', turnId: 2, text: '确认颜色' },
      { kind: 'text', id: 'a2', turnId: 2, text: '红色没问题', streaming: false },
    ];
    const fireAndReadRecipe = async (setup: () => void): Promise<Record<string, unknown>> => {
      raceCreatePayload = undefined;
      useChatStore.setState({ ui: { s1: { messages: stagedMessages } } as never });
      renderSetup();
      act(() => {
        useRaceStore.getState().openSetup();
      });
      await flush();
      clickButtonByText('执行并审计');
      await flush();
      setup();
      await flush();
      await act(async () => {
        fireButton().click();
        await new Promise((r) => setTimeout(r, 30));
      });
      const rec = (raceCreatePayload as Record<string, unknown> | undefined)?.contextRecipe as
        | Record<string, unknown>
        | undefined;
      expect(rec).toBeDefined();
      return rec!;
    };

    const defRecipe = await fireAndReadRecipe(() => {
      expect(document.body.textContent).toContain('已默认隔离 1 轮实施汇报');
    });
    expect(defRecipe.mode).toBe('conversation');
    expect(defRecipe.assistantPolicy).toBe('default-isolated');
    expect(defRecipe.defaultStrippedIds).toEqual(['u1']);

    const incRecipe = await fireAndReadRecipe(() => {
      clickButtonByText('全部带上');
    });
    expect(incRecipe.mode).toBe('conversation');
    expect(incRecipe.assistantPolicy).toBe('include-all');
    expect(incRecipe.defaultStrippedIds).toBeUndefined();
    expect(incRecipe.includeAssistantIds).toEqual(['u1']);

    const excRecipe = await fireAndReadRecipe(() => {
      clickButtonByText('仅我的要求');
    });
    expect(excRecipe.mode).toBe('user-only');
    expect(excRecipe.assistantPolicy).toBe('exclude-all');
  });

  it('发令瞬间（在途推送与离场动画期间）不把刚发起的赛马计入同工作区提示，失败后恢复实时计数', async () => {
    const workCwd = '/repo/app';
    useChatStore.setState({
      sessions: [{ id: 's1', title: '测试会话', engine: 'codex', chatMode: 'work', cwd: workCwd } as never],
      activeSessionId: 's1',
    });

    const newRaceVm = makeTestRaceViewModel({
      id: 'r-new',
      parentSessionId: 's1',
      cwd: workCwd,
      stage: 'planning',
      prompt: '发令测试任务',
    });
    const siblingRaceVm = makeTestRaceViewModel({
      id: 'r-sibling',
      parentSessionId: 'other-host',
      cwd: workCwd,
      stage: 'planning',
      prompt: '同目录另一场赛马',
    });

    let deferred = Promise.withResolvers<unknown>();
    const cyberslots = (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots;
    cyberslots.raceCreate = async (payload: Record<string, unknown>) => {
      raceCreatePayload = payload;
      return deferred.promise;
    };

    // 场景 1：0 场起步 → 发令在途收到新赛马推送 → 成功收起离场动画期间，始终不出提示条
    useRaceStore.setState({ setupOpen: true, creating: false, races: {} });
    renderSetup();
    await flush();
    typePrompt('发令测试任务');
    expect(document.querySelector('[data-testid="race-setup-cwd-notice"]')).toBeNull();

    await act(async () => {
      fireButton().click();
      await Promise.resolve();
    });
    act(() => {
      useRaceStore.setState({ races: { [newRaceVm.id]: newRaceVm } });
    });
    expect(document.querySelector('[data-testid="race-setup-cwd-notice"]')).toBeNull();

    await act(async () => {
      deferred.resolve(newRaceVm);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(useRaceStore.getState().setupOpen).toBe(false);
    expect(document.querySelector('[data-testid="race-setup-cwd-notice"]')).toBeNull();

    // 卸载旧实例以干净测下一场景
    while (roots.length > 0) {
      const r = roots.pop();
      act(() => r?.unmount());
    }

    // 场景 2：已有 1 场同目录赛马 → 打开与发令前后均不展示并发提示
    deferred = Promise.withResolvers<unknown>();
    useRaceStore.setState({ setupOpen: true, creating: false, races: { [siblingRaceVm.id]: siblingRaceVm } });
    renderSetup();
    await flush();
    typePrompt('第二场任务');
    expect(document.querySelector('[data-testid="race-setup-cwd-notice"]')).toBeNull();

    await act(async () => {
      fireButton().click();
      await Promise.resolve();
    });
    act(() => {
      useRaceStore.setState({
        races: { [siblingRaceVm.id]: siblingRaceVm, [newRaceVm.id]: newRaceVm },
      });
    });
    expect(document.querySelector('[data-testid="race-setup-cwd-notice"]')).toBeNull();

    await act(async () => {
      deferred.resolve(newRaceVm);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(useRaceStore.getState().setupOpen).toBe(false);
    expect(document.querySelector('[data-testid="race-setup-cwd-notice"]')).toBeNull();

    while (roots.length > 0) {
      const r = roots.pop();
      act(() => r?.unmount());
    }

    // 场景 3：发令异常时弹窗保持打开，但不出同工作区并发提示条
    deferred = Promise.withResolvers<unknown>();
    useRaceStore.setState({ setupOpen: true, creating: false, races: {} });
    renderSetup();
    await flush();
    typePrompt('冲突测试任务');
    await act(async () => {
      fireButton().click();
      await Promise.resolve();
    });
    act(() => {
      useRaceStore.setState({ races: { [siblingRaceVm.id]: siblingRaceVm } });
    });
    expect(document.querySelector('[data-testid="race-setup-cwd-notice"]')).toBeNull();

    await act(async () => {
      deferred.reject(new Error('network_failed'));
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(useRaceStore.getState().setupOpen).toBe(true);
    expect(document.querySelector('[data-testid="race-setup-cwd-notice"]')).toBeNull();
    expect(document.querySelector('[data-testid="race-cwd-conflict-strip"]')).toBeNull();

    while (roots.length > 0) {
      const r = roots.pop();
      act(() => r?.unmount());
    }

    // 场景 4：trustCheck 审批后由 store 直接 resume() startRace（本地 starting=false）→ store.creating 同样冻结计数
    deferred = Promise.withResolvers<unknown>();
    useRaceStore.setState({ setupOpen: true, creating: false, races: {} });
    renderSetup();
    await flush();
    let storeStartPromise!: Promise<void>;
    await act(async () => {
      storeStartPromise = useRaceStore.getState().startRace(
        '审批恢复发令',
        workCwd,
        {
          racerA: { engine: 'codex', modelId: 'gpt-5' },
          racerB: { engine: 'codex', modelId: 'gpt-5' },
          judge: { engine: 'codex', modelId: 'gpt-5' },
          builder: { engine: 'codex', modelId: 'gpt-5' },
          auditor: { engine: 'codex', modelId: 'gpt-5' },
        },
        's1',
      );
      await Promise.resolve();
    });
    expect(useRaceStore.getState().creating).toBe(true);
    act(() => {
      useRaceStore.setState({ races: { [newRaceVm.id]: newRaceVm } });
    });
    expect(document.querySelector('[data-testid="race-setup-cwd-notice"]')).toBeNull();
    await act(async () => {
      deferred.resolve(newRaceVm);
      await storeStartPromise;
    });
    expect(useRaceStore.getState().creating).toBe(false);
    expect(useRaceStore.getState().setupOpen).toBe(false);
    expect(document.querySelector('[data-testid="race-setup-cwd-notice"]')).toBeNull();
  });

  it('activeSessionId 为空时优先按 setupHostSessionId 解析宿主会话、cwd、上下文摘录与 parentSessionId，并在关闭/发令后清空', async () => {
    const hostCwd = '/zoom/host/repo';
    const prevRaceCreate = window.cyberslots.raceCreate;
    window.cyberslots.raceCreate = async (payload) => {
      raceCreatePayload = payload as unknown as Record<string, unknown>;
      return makeTestRaceViewModel({
        id: 'r-zoom',
        cwd: hostCwd,
        parentSessionId: 's-zoom',
        prompt: '总控台发起的赛马',
      });
    };
    try {
      useChatStore.setState({
        activeSessionId: null,
        sessions: [{ id: 's-zoom', title: '总控台宿主', engine: 'codex', chatMode: 'work', cwd: hostCwd } as never],
        ui: { 's-zoom': { messages: RICH_MESSAGES } } as never,
      });
      useRaceStore.setState({
        setupOpen: true,
        setupHostSessionId: 's-zoom',
        races: {},
      });

      renderSetup();
      await flush();
      expect(document.body.textContent).toContain(hostCwd);
      typePrompt('总控台发起的赛马');
      await act(async () => {
        fireButton().click();
        await Promise.resolve();
      });
      await flush();

      expect(raceCreatePayload).toMatchObject({
        cwd: hostCwd,
        parentSessionId: 's-zoom',
      });
      expect(typeof raceCreatePayload?.contextSeed).toBe('string');
      expect(useRaceStore.getState().setupHostSessionId).toBeNull();

      // 关闭弹窗也会清空 setupHostSessionId，避免串用到下一次主对话发令
      useRaceStore.setState({ setupOpen: true, setupHostSessionId: 's-zoom' });
      useRaceStore.getState().closeSetup();
      expect(useRaceStore.getState().setupHostSessionId).toBeNull();
    } finally {
      window.cyberslots.raceCreate = prevRaceCreate;
    }
  });

  it('提炼完成且历史图超限时展示告警并提供「仅留最新 N 张」与「不带历史图」一键处理', async () => {
    let distillListener: ((ev: unknown) => void) | undefined;
    let startedRunId = '1';
    const prev = window.cyberslots as unknown as Record<string, unknown>;
    prev.raceDistillStart = async (req: { launchRunId: string }) => {
      startedRunId = req.launchRunId;
      return { taskId: 'd-26' };
    };
    prev.raceDistillCancel = async () => ({ cancelled: true });
    prev.raceDistillGet = async () => null;
    prev.onRaceDistillEvent = (cb: (ev: unknown) => void) => {
      distillListener = cb;
      return () => {
        distillListener = undefined;
      };
    };
    useRichMessages();
    renderSetup();
    await flush();

    const trigger = document.querySelector('[data-testid="race-distill-trigger"]') as HTMLButtonElement;
    expect(trigger).toBeTruthy();
    await act(async () => {
      trigger.click();
      await Promise.resolve();
    });
    await act(async () => {
      distillListener?.({
        hostSessionId: 's1',
        taskId: 'd-26',
        launchRunId: startedRunId,
        mode: 'full',
        status: 'done',
        snapshot: {
          taskId: 'd-26',
          hostSessionId: 's1',
          mode: 'full',
          launchRunId: startedRunId,
          status: 'done',
          spec: '## 目标\n完成改造',
          sourceTurnCount: 1,
          inheritedImageCount: 26,
          startedAt: 1,
          endedAt: 2,
        },
        ts: 2,
      });
      await Promise.resolve();
    });

    const warnBanner = document.querySelector('[data-testid="race-distill-inherited-images-warning"]');
    expect(warnBanner?.textContent).toContain('26');
    expect(warnBanner?.textContent).toContain('6');

    // 选「仅留最新 6 张」后发令 → 透传 inheritedAttachmentTurnIds + inheritedImageLimit: 6
    const keepLatest = document.querySelector('[data-testid="race-distill-inherited-keep-latest"]') as HTMLButtonElement;
    expect(keepLatest.textContent).toContain('仅留最新 6 张');
    act(() => keepLatest.click());
    expect(document.querySelector('[data-testid="race-distill-inherited-images-latest"]')?.textContent).toContain('6');
    await act(async () => {
      fireButton().click();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(raceCreatePayload?.inheritedAttachmentTurnIds).toEqual(['u1']);
    expect(raceCreatePayload?.inheritedImageLimit).toBe(6);

    // 点胶囊上的 ×（不带历史图）后发令 → 传空数组且不传 inheritedImageLimit
    const readPayload = (): Record<string, unknown> | undefined => raceCreatePayload;
    raceCreatePayload = undefined;
    const dropBtn = document.querySelector('[data-testid="race-distill-inherited-images-latest"] button') as HTMLButtonElement;
    act(() => dropBtn.click());
    expect(document.querySelector('[data-testid="race-distill-inherited-images-none"]')?.textContent).toContain('未带历史图');
    await act(async () => {
      fireButton().click();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(readPayload()?.inheritedAttachmentTurnIds).toEqual([]);
    expect(readPayload()?.inheritedImageLimit).toBeUndefined();
  });

  it('提炼 running 态在工具栏正下方渲染五段式状态条：引擎图标 + 目录短模型名 + 实际档位 + 滚尾预览 + 取消', async () => {
    let distillListener: ((ev: unknown) => void) | undefined;
    let startedRunId = '1';
    const prev = window.cyberslots as unknown as Record<string, unknown>;
    prev.raceDistillStart = async (req: { launchRunId: string }) => {
      startedRunId = req.launchRunId;
      return { taskId: 'd-run' };
    };
    prev.raceDistillCancel = async () => ({ cancelled: true });
    prev.raceDistillGet = async () => null;
    prev.onRaceDistillEvent = (cb: (ev: unknown) => void) => {
      distillListener = cb;
      return () => {
        distillListener = undefined;
      };
    };
    useRichMessages();
    renderSetup();
    await flush();

    const trigger = document.querySelector('[data-testid="race-distill-trigger"]') as HTMLButtonElement;
    expect(trigger).toBeTruthy();
    await act(async () => {
      trigger.click();
      await Promise.resolve();
    });

    const emitRunning = async (opts: {
      engine: string;
      modelId: string;
      effort?: string;
      preview?: string;
    }): Promise<void> => {
      await act(async () => {
        distillListener?.({
          hostSessionId: 's1',
          taskId: 'd-run',
          launchRunId: startedRunId,
          mode: 'full',
          status: 'running',
          snapshot: {
            taskId: 'd-run',
            hostSessionId: 's1',
            mode: 'full',
            launchRunId: startedRunId,
            status: 'running',
            startedAt: 1,
            engine: opts.engine,
            modelId: opts.modelId,
            ...(opts.effort ? { effort: opts.effort } : {}),
            ...(opts.preview ? { streamPreview: opts.preview } : {}),
          },
          ts: 1,
        });
        await Promise.resolve();
      });
    };
    const runningRow = (): HTMLElement =>
      document.querySelector('[data-testid="race-distill-running"]') as HTMLElement;

    // 首字前：等待文案（.activity-text 双层流光）+ 身份锚点（目录短名 + 实际档位）
    await emitRunning({ engine: 'claude', modelId: 'sonnet', effort: 'low' });
    expect(fireButton().disabled).toBe(true);
    fireButton().click();
    expect(raceCreatePayload).toBeUndefined();
    // 满宽独立槽位（位于工具栏正下方）
    const slot = document.querySelector('[data-testid="race-distill-slot"]') as HTMLElement;
    expect(slot).toBeTruthy();
    const row = runningRow();
    expect(row).toBeTruthy();
    expect(slot.contains(row)).toBe(true);
    expect(row.querySelector('.activity-text')?.getAttribute('data-text')).toContain('正在提炼');
    // 目录短名（claude 静态别名表），不是裸 modelId
    expect(document.querySelector('[data-testid="race-distill-running-model"]')?.textContent).toContain('Sonnet');
    expect(document.querySelector('[data-testid="race-distill-running-effort"]')?.textContent).toBe('Low');
    expect(row.querySelector('svg')).not.toBeNull();
    expect(document.querySelector('[data-testid="race-distill-running-cursor"]')).toBeNull();
    // 外层满宽容器
    expect(row.className).toContain('basis-full');
    expect(row.textContent).toContain('✦');

    // 流式到达：撤掉流光切实色滚尾 + 细光标；目录缺失回落 modelId；无有效档位省略胶囊
    await emitRunning({ engine: 'codex', modelId: 'wb/g:unknown-model', preview: '正在整理目标范围与待确认项' });
    const row2 = runningRow();
    expect(row2.querySelector('.activity-text')).toBeNull();
    expect(
      document.querySelector('[data-testid="race-distill-running-preview"]')?.textContent,
    ).toContain('正在整理目标范围与待确认项');
    expect(document.querySelector('[data-testid="race-distill-running-cursor"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="race-distill-running-effort"]')).toBeNull();
    expect(document.querySelector('[data-testid="race-distill-running-model"]')?.textContent).toBe('wb/g:unknown-model');
  });

  it('宿主变更探针与主进程同源排除 ignored；真实未提交改动仍可发起审计', async () => {
    Object.assign(window.cyberslots, {
      sessionChangesList: async () => [
        { path: 'src/ignored.ts', name: 'ignored.ts', adds: 9, dels: 0, status: 'added', sessions: 1, gitState: 'ignored', confidence: 'confirmed' },
      ],
    });
    renderSetup();
    await flush();
    clickButtonByText('审计现有改动');
    await flush();
    expect(fireButton().disabled).toBe(true);

    Object.assign(window.cyberslots, {
      sessionChangesList: async () => [
        { path: 'src/a.ts', name: 'a.ts', adds: 2, dels: 1, status: 'modified', sessions: 1, confidence: 'confirmed' },
      ],
    });
    act(() => {
      const tick = useChatStore.getState().changesRefreshTick.s1 ?? 0;
      useChatStore.setState({ changesRefreshTick: { s1: tick + 1 } });
    });
    await flush();
    // 空主框仅宿主改动时需先勾选通用缺陷审计确认框才解锁发令按钮。
    expect(fireButton().disabled).toBe(true);
    const confirmBox = document.querySelector('[data-race-audit-generic-confirm]') as HTMLInputElement | null;
    expect(confirmBox).not.toBeNull();
    act(() => {
      confirmBox!.click();
    });
    await flush();
    expect(fireButton().disabled).toBe(false);
  });

  it('输入框支持点击放大占满弹窗主体，Esc 优先收起而不关闭弹窗，且保留同一 textarea 内容', async () => {
    useRichMessages();
    renderSetup();
    await flush();

    const ta = document.querySelector('textarea[placeholder^="描述要赛马"]') as HTMLTextAreaElement;
    typeInto(ta, '长篇提炼规格内容');

    const expandBtn = document.querySelector('button[aria-label="放大输入框"]') as HTMLButtonElement;
    expect(expandBtn).toBeTruthy();
    click(expandBtn);
    expect(expandBtn.getAttribute('aria-pressed')).toBe('true');
    expect(ta.className).toContain('flex-1');
    expect(ta.value).toBe('长篇提炼规格内容');
    expect(document.querySelector('textarea[placeholder^="描述要赛马"]')).toBe(ta);

    // 放大态下 Esc 只收起输入框，不关闭赛马发令弹窗
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(useRaceStore.getState().setupOpen).toBe(true);
    expect(document.querySelector('button[aria-label="放大输入框"]')?.getAttribute('aria-pressed')).toBe('false');
    expect(ta.value).toBe('长篇提炼规格内容');
  });
});
