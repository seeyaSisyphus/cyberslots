// @vitest-environment jsdom
/**
 * 设置页子代理卡片的作用域 / 生效状态渲染测试（2026-09-16）。
 *
 * 锁三件事：
 *   1) 设置页内建角色卡写的是**引擎默认**（全引擎会话生效、可在对话中覆盖），
 *      不能标成「仅本对话」——那正是本次要消灭的「显示≠实际」；
 *   2) 待生效计数只在该引擎有待生效会话时出现；
 *   3) kimi 遇外部实例接管时给出「未应用」提示，而不是假装已生效。
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useChatStore } from '../store/chatStore';
import { KimiSubagentCard, SubagentRolesCard } from './SettingsSubagents';

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  useChatStore.setState({
    settings: {
      language: 'zh',
      subagentRoles: {},
      kimiSubagentModel: { model: 'inherit', force: false },
    } as never,
    subagentApply: {},
    subagentApplyEvidence: {},
    subagentApplyDegraded: {},
    opencodeCatalog: { models: [] } as never,
    codexCatalog: [] as never,
    ompCatalog: { models: [] } as never,
    claudeModelLabels: {},
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

const renderCard = (node: JSX.Element): string => {
  act(() => root.render(node));
  return container.textContent ?? '';
};

describe('设置页子代理卡片：作用域与生效状态', () => {
  it('codex 内建角色卡标「引擎默认（可覆盖）」，不标「仅本对话」', () => {
    const text = renderCard(<SubagentRolesCard engine="codex" />);
    expect(text).toContain('引擎默认 · 可在对话中覆盖');
    expect(text).not.toContain('仅本对话');
  });

  it('待生效计数：0 不渲染，>0 才出现（并如实报会话数）', () => {
    const idle = renderCard(<SubagentRolesCard engine="omp-rpc" />);
    expect(idle).not.toContain('执行结束后自动生效');

    useChatStore.setState({ subagentApply: { 'omp-rpc': 2 } });
    const pending = renderCard(<SubagentRolesCard engine="omp-rpc" />);
    expect(pending).toContain('2 个对话执行结束后自动生效');
  });

  it('claude 卡：引擎内置代理只读小节如实标注模型解析（Explore 固定 opus 槽位 / Plan 跟随主模型）', () => {
    const text = renderCard(<SubagentRolesCard engine="claude" />);
    expect(text).toContain('引擎内置代理（模型由引擎决定）');
    expect(text).toContain('只读');
    expect(text).toContain('固定 opus 槽位 → opus'); // 无别名重映射时回落别名自身（不猜实际模型）
    expect(text).toContain('跟随主模型');
    expect(text).toContain('CLAUDE_CODE_DISABLE_EXPLORE_INHERIT_CAP');
  });

  it('claude 内置代理开关：勾选写入 builtinAgentSwitches（进程级 env 的唯一入口）', () => {
    const save = vi.fn();
    useChatStore.setState({ saveSettings: save as never });
    renderCard(<SubagentRolesCard engine="claude" />);
    const box = container.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(box).toBeTruthy();
    expect(box.checked).toBe(false);
    act(() => box.click());
    expect(save).toHaveBeenCalledWith({ builtinAgentSwitches: ['claude:Explore'] });
  });

  it('claude 内置代理开关：已开启时勾选态回显（settings 是单向真源）', () => {
    useChatStore.setState({
      settings: {
        language: 'zh',
        subagentRoles: {},
        kimiSubagentModel: { model: 'inherit', force: false },
        builtinAgentSwitches: ['claude:Explore'],
      } as never,
    });
    renderCard(<SubagentRolesCard engine="claude" />);
    expect((container.querySelector('input[type="checkbox"]') as HTMLInputElement).checked).toBe(true);
  });

  it('证据档一行：ack = 引擎已回执、assumed = 引擎未回执（不把投递当生效）', () => {
    useChatStore.setState({ subagentApplyEvidence: { claude: 'ack' } });
    expect(renderCard(<SubagentRolesCard engine="claude" />)).toContain('引擎已回执');
    useChatStore.setState({ subagentApplyEvidence: { claude: 'assumed' } });
    expect(renderCard(<SubagentRolesCard engine="claude" />)).toContain('引擎未回执');
    useChatStore.setState({ subagentApplyEvidence: {} });
  });

  it('codex 卡不重复渲染引擎内置只读小节（其内置角色走可覆盖模型卡）', () => {
    const text = renderCard(<SubagentRolesCard engine="codex" />);
    expect(text).not.toContain('引擎内置代理（模型不可改）');
  });

  it('kimi 卡：引擎级 chip + 外部实例接管时明确提示未应用', () => {
    const plain = renderCard(<KimiSubagentCard />);
    expect(plain).toContain('引擎级');
    expect(plain).not.toContain('写不进去');

    useChatStore.setState({ subagentApplyDegraded: { kimi: 'external' } });
    const degraded = renderCard(<KimiSubagentCard />);
    expect(degraded).toContain('写不进去');
  });

  it('kimi 卡：残留清不掉（residual）时给的是「删不掉 [secondary_model]」而非「外部实例」', () => {
    // 两种降级成因的处置动作完全不同：external 要停自启实例，residual 要手改 config.toml。
    // 混用文案会把用户引到无效操作上。
    useChatStore.setState({ subagentApplyDegraded: { kimi: 'residual' } });
    const text = renderCard(<KimiSubagentCard />);
    expect(text).toContain('secondary_model');
    expect(text).not.toContain('由你自启的实例接管');
  });

  // 模型下拉已从原生 <select> 换成主题化 <Select>（弹层是自绘 DOM，value 不再挂在
  // 元素属性上）。下面两个用例锁的不变量不变：**已存值恒在候选项里、绝不静默回落到
  // 第一项**（原生 select 的该行为会画出「引擎默认」而磁盘存着具体模型）。
  /** 触发钮当前显示的文本 = 受控 value 对应的 label。 */
  const shownModel = (): string =>
    container.querySelector('button[role="combobox"] span')?.textContent ?? '';

  /** 点开弹层并返回全部选项的 value（保持声明顺序）。 */
  const openModelOptions = async (): Promise<string[]> => {
    const trigger = container.querySelector<HTMLButtonElement>('button[role="combobox"]');
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const opts = [...document.body.querySelectorAll('[role="option"]')];
    return opts.map((o) => o.getAttribute('data-value') ?? '');
  };

  it('kimi 卡：已存模型恒在候选项里，目录为空也不画出「引擎默认」（显示≠实际回归）', async () => {
    // 目录未加载/读失败 → kimiModels 为空。此时若把 value 静默回落到第一项，
    // 界面就会画出「引擎默认」而磁盘上存着具体模型 —— 用户读成「点了没反应」。
    useChatStore.setState({
      settings: { language: 'zh', subagentRoles: {}, kimiSubagentModel: { model: 'm3', force: false } } as never,
      kimiModels: [],
    });
    renderCard(<KimiSubagentCard />);
    // 显示的是已存模型本身，而不是第一项「引擎默认」。
    expect(shownModel()).toBe('m3');
    expect(shownModel()).not.toBe('引擎默认');
    expect(await openModelOptions()).toEqual(['inherit', 'm3']);

    // 目录就绪后仍是同一选中项，且不出现重复项。
    useChatStore.setState({ kimiModels: [{ alias: 'k3', model: 'k3' }, { alias: 'm3', model: 'm3' }] as never });
    renderCard(<KimiSubagentCard />);
    expect(shownModel()).toBe('m3');
    const values = await openModelOptions();
    expect(values.filter((v) => v === 'm3')).toHaveLength(1);
  });

  it('kimi 卡：follow（inherit）时不额外补项，候选项就是引擎默认 + 目录', async () => {
    useChatStore.setState({
      settings: { language: 'zh', subagentRoles: {}, kimiSubagentModel: { model: 'inherit', force: false } } as never,
      kimiModels: [{ alias: 'k3', model: 'k3' }] as never,
    });
    renderCard(<KimiSubagentCard />);
    expect(shownModel()).toBe('引擎默认');
    expect(await openModelOptions()).toEqual(['inherit', 'k3']);
  });
});

  it('同名接管：无「深度探索」角色时禁用并点名缺谁', () => {
    const text = renderCard(<SubagentRolesCard engine="claude" />);
    expect(text).toContain('接管为原生 Explore');
    expect(text).toContain('需要先存在「explorer」角色');
    const boxes = Array.from(container.querySelectorAll('input[type="checkbox"]')) as HTMLInputElement[];
    const takeover = boxes[boxes.length - 1];
    expect(takeover?.disabled).toBe(true);
  });

  it('同名接管：来源角色在场时可勾选并写入；已启用时角色行标「已接管」', () => {
    const save = vi.fn();
    useChatStore.setState({
      settings: {
        language: 'zh',
        subagentRoles: { claude: [{ slug: 'explorer', displayName: '深度探索', description: '只读探索', prompt: '你是探索者', model: 'haiku' }] },
        kimiSubagentModel: { model: 'inherit', force: false },
        builtinAgentTakeovers: [],
      } as never,
      saveSettings: save as never,
    });
    renderCard(<SubagentRolesCard engine="claude" />);
    const boxes = Array.from(container.querySelectorAll('input[type="checkbox"]')) as HTMLInputElement[];
    const takeover = boxes[boxes.length - 1];
    expect(takeover?.disabled).toBe(false);
    act(() => takeover?.click());
    expect(save).toHaveBeenCalledWith({ builtinAgentTakeovers: ['claude:Explore'] });

    useChatStore.setState({
      settings: {
        ...(useChatStore.getState().settings as unknown as Record<string, unknown>),
        builtinAgentTakeovers: ['claude:Explore'],
      } as never,
    });
    const text = renderCard(<SubagentRolesCard engine="claude" />);
    expect(text).toContain('已接管为原生 Explore');
  });
