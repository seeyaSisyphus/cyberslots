/**
 * @vitest-environment jsdom
 *
 * 会话内子代理模型视图渲染验证（2026-09-16）。
 *
 * 覆盖三件事（都是本次改动的对外可观察行为）：
 * 1. 引擎有 per-role 子代理（omp）→ 抽屉仪表盘出现入口，摘要为 N/M；
 * 2. 进入子视图后，未覆盖角色的「不覆盖」标签必须如实点名引擎别名（omp 的
 *    scout/sonic = @smol、reviewer = @slow），其余才是中性的「引擎默认」——
 *    这正是用户「切主模型后子代理还用 gemini」的界面解释入口；
 * 3. 全局作用域引擎（opencode）→ 只读展示 + 「去引擎设置修改」，不给可编辑假象；
 * 4. 角色候选 = 主模型目录 ∩ 合法角色槽位：claude 的 'default'（主模型专用槽位，
 *    写进 AgentDefinition 会被引擎拒绝）不得混进角色下拉。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

import { ModelEffortPicker } from './SessionToolbar';
import { useI18nStore } from '../i18n';
import { useRemoteStore, client } from '../store/remoteStore';
import type { SessionRuntimeView } from '../rpc/protocol';

declare global {
  // eslint-disable-next-line no-var
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  useI18nStore.setState({ locale: 'zh' });
  // 生效进度是全局 store 态：逐例清零，免得上一条用例的状态串味。
  useRemoteStore.setState({ subagentApply: {} });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

const baseRuntime = (over: Partial<SessionRuntimeView> = {}): SessionRuntimeView => ({
  models: { current: 'deepseek-v4.1', available: ['deepseek-v4.1', 'gemini-3.8-flash'] },
  modes: { current: 'default', available: ['default'], planMode: false },
  ...over,
});

const ompRows = [
  { slug: 'scout', displayName: 'Scout' },
  { slug: 'task', displayName: 'Task' },
  { slug: 'reviewer', displayName: 'Reviewer' },
];

function render(runtime: SessionRuntimeView, engine: string, onToast: (s: string) => void = () => undefined): void {
  act(() => {
    root.render(
      React.createElement(ModelEffortPicker, {
        sessionId: 's1',
        runtime,
        engine,
        onToast,
      }),
    );
  });
}

/** 点开抽屉（触发胶囊按钮）。Sheet 走 portal，故全文与节点都从 document 取。 */
function openSheet(): void {
  const trigger = host.querySelector('button');
  expect(trigger).not.toBeNull();
  act(() => {
    trigger!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

/** 点仪表盘里的子代理入口。 */
function enterSubagents(): void {
  const entry = Array.from(document.querySelectorAll('div')).find((el) => el.textContent?.startsWith('子代理模型'));
  expect(entry).not.toBeNull();
  act(() => {
    entry!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

const bodyText = (): string => document.body.textContent ?? '';

/** 单个角色行内的可视文本（标签节点 → 行容器）：用于逐行断言「不覆盖」文案。 */
function rowText(displayName: string): string {
  const label = Array.from(document.querySelectorAll('div')).find(
    (d) => d.children.length === 0 && (d.textContent ?? '').trim() === displayName,
  );
  return label?.parentElement?.textContent ?? '';
}

/** 点开某角色的模型抽屉，返回该抽屉里的选项按钮文本（Sheet 标题 = 角色显示名）。 */
function openRoleSheet(displayName: string): string[] {
  const label = Array.from(document.querySelectorAll('div')).find(
    (d) => d.children.length === 0 && (d.textContent ?? '').trim() === displayName,
  );
  const trigger = label?.parentElement?.querySelector('button');
  expect(trigger).toBeTruthy();
  act(() => {
    trigger!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  const head = Array.from(document.body.querySelectorAll('h3'))
    .filter((h) => (h.textContent ?? '').trim() === displayName)
    .pop();
  const card = head?.parentElement?.parentElement;
  return card ? Array.from(card.querySelectorAll('button')).map((b) => (b.textContent ?? '').trim()) : [];
}

describe('会话子代理模型视图', () => {
  it('per-role 引擎：仪表盘显示入口与 N/M 摘要', () => {
    render(
      baseRuntime({ subagents: { rows: ompRows, overrides: {}, appliesOnSuspend: true } }),
      'omp',
    );
    openSheet();
    expect(bodyText()).toContain('子代理模型');
    expect(bodyText()).toContain('0/3');
  });

  it('已覆盖角色的数量反映在摘要里', () => {
    render(
      baseRuntime({
        subagents: {
          rows: [{ slug: 'scout', displayName: 'Scout', model: 'deepseek-v4.1' }],
          overrides: { scout: 'deepseek-v4.1' },
          appliesOnSuspend: true,
        },
      }),
      'omp',
    );
    openSheet();
    expect(bodyText()).toContain('1/1');
  });

  it('子视图如实点名 omp 别名档位（scout=@smol / reviewer=@slow）', () => {
    render(
      baseRuntime({ subagents: { rows: ompRows, overrides: {}, appliesOnSuspend: true } }),
      'omp',
    );
    openSheet();
    enterSubagents();

    const text = bodyText();
    expect(text).toContain('引擎默认（@smol）');
    expect(text).toContain('引擎默认（@slow）');
    // task 是真跟随主模型（@task）：文案走中性的「引擎默认」，不得被误标成别名档位
    expect(rowText('Task')).toContain('引擎默认');
    expect(rowText('Task')).not.toContain('（@');
    // 提示语里的「不覆盖」= 引擎默认（与行值文案一致）：不得再写「跟随引擎默认」或「跟随系统」
    expect(text).toContain('选「引擎默认」');
    expect(text).not.toContain('跟随引擎默认');
    expect(text).not.toContain('跟随系统');
  });

  it('claude 角色候选过滤掉主模型专用 default 槽位', () => {
    render(
      baseRuntime({
        models: { current: 'default', available: ['default', 'sonnet', 'opus'] },
        subagents: { rows: [{ slug: 'explorer', displayName: 'Explorer' }], overrides: {} },
      }),
      'claude',
    );
    openSheet();
    enterSubagents();

    const options = openRoleSheet('Explorer');
    // 角色候选展示名走共享 claudeModelLabel（无映射 → 友好别名），值仍是原始别名
    expect(options).toContain('Claude Sonnet');
    expect(options).toContain('Claude Opus');
    // default 写进 AgentDefinition 会被 claude 拒绝 → 不得作为角色候选
    expect(options).not.toContain('default');
    expect(options).not.toContain('Default（');

    // 哨兵「不覆盖」恒在首位（`withCurrent` 位置规则，契约语义：当前值只能排在它之后）
    const values = Array.from(document.querySelectorAll('[data-model-list] [data-model-option]')).map((el) =>
      el.getAttribute('data-value'),
    );
    expect(values[0]).toBe('inherit');
    expect(values.slice(1)).toEqual(['sonnet', 'opus']);
  });

  it('全局作用域提示点名引擎显示名（不残留 {engine} 字面量）', () => {
    render(
      baseRuntime({
        subagents: { rows: [{ slug: 'general', displayName: 'general', model: 'gpt-5' }] },
      }),
      'kimi',
    );
    openSheet();
    enterSubagents();

    const text = bodyText();
    expect(text).toContain('Kimi Code 的子代理模型是引擎级设置');
    expect(text).not.toContain('{engine}');
  });

  it('全局作用域引擎：只读 + 去引擎设置修改，不出现可编辑入口', () => {
    render(
      baseRuntime({
        subagents: { rows: [{ slug: 'explore', displayName: 'explore', model: 'gpt-5' }] },
      }),
      'opencode',
    );
    openSheet();
    enterSubagents();

    const text = bodyText();
    expect(text).toContain('去引擎设置修改');
    expect(text).toContain('gpt-5');
    // 全局作用域没有会话覆盖 → 不得渲染成可改的入口提示（per-role 文案整段不出现）
    expect(text).not.toContain('这里只设置各角色的模型');
  });

  it('生效进度：排队中显示等待对话数，静态机制提示让位给真实状态', () => {
    useRemoteStore.setState({ subagentApply: { 'omp': { engine: 'omp', pending: 2, degraded: false } } });
    render(
      baseRuntime({ subagents: { rows: ompRows, overrides: {}, appliesOnSuspend: true } }),
      'omp',
    );
    openSheet();
    enterSubagents();
    expect(bodyText()).toContain('2 个对话执行结束后自动生效');
    // 有真实状态时不再叠一遍「需挂起后才换角色模型」的静态说教
    expect(bodyText()).not.toContain('该引擎需挂起后才换角色模型');
  });

  it('生效进度：没有待生效时不占一行，回落静态机制说明', () => {
    render(
      baseRuntime({ subagents: { rows: ompRows, overrides: {}, appliesOnSuspend: true } }),
      'omp',
    );
    openSheet();
    enterSubagents();
    expect(bodyText()).not.toContain('个对话执行结束后自动生效');
    expect(bodyText()).toContain('该引擎需挂起后才换角色模型');
  });

  it('生效进度：全局作用域引擎（opencode）同样显示主进程报的真实排队数', () => {
    useRemoteStore.setState({ subagentApply: { opencode: { engine: 'opencode', pending: 5, degraded: false } } });
    render(
      baseRuntime({ subagents: { rows: [{ slug: 'explore', displayName: 'explore', model: 'gpt-5' }] } }),
      'opencode',
    );
    openSheet();
    enterSubagents();
    // 改动入口在设置页，但用户在会话里必须看得到「还没轮到生效」这件事。
    expect(bodyText()).toContain('5 个对话执行结束后自动生效');
  });

  it('生效进度徽标：排队中时仪表盘入口带琥珀点与数量（合上子视图也看得到）', () => {
    useRemoteStore.setState({ subagentApply: { 'omp': { engine: 'omp', pending: 2, degraded: false } } });
    render(
      baseRuntime({ subagents: { rows: ompRows, overrides: {}, appliesOnSuspend: true } }),
      'omp',
    );
    openSheet();
    const entry = Array.from(document.querySelectorAll('div')).find((el) => el.textContent?.startsWith('子代理模型'));
    expect(entry).not.toBeNull();
    expect(entry!.querySelector('.bg-warn')).not.toBeNull();
    expect(entry!.textContent).toContain('2');
    expect(entry!.textContent).toContain('0/3');
  });

  it('保存反馈按生效进度细分：空闲即已生效 / 忙报排队数 / 旧桌面回落中性文案', async () => {
    const toasts: string[] = [];
    render(
      baseRuntime({ subagents: { rows: ompRows, overrides: {}, appliesOnSuspend: true } }),
      'omp',
      (s) => toasts.push(s),
    );
    openSheet();
    enterSubagents();

    const pick = async (response: unknown): Promise<void> => {
      const call = vi.spyOn(client, 'call').mockResolvedValue(response as never);
      // 角色模型抽屉：Sheet 标题 = 角色显示名，选项按钮文本 = 模型名
      const label = Array.from(document.querySelectorAll('div')).find(
        (d) => d.children.length === 0 && (d.textContent ?? '').trim() === 'Scout',
      );
      const trigger = label?.parentElement?.querySelector('button');
      act(() => {
        trigger!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      const head = Array.from(document.body.querySelectorAll('h3'))
        .filter((h) => (h.textContent ?? '').trim() === 'Scout')
        .pop();
      const option = Array.from(head?.parentElement?.parentElement?.querySelectorAll('button') ?? [])
        .find((b) => (b.textContent ?? '').trim() === 'gemini-3.8-flash');
      expect(option).toBeTruthy();
      await act(async () => {
        option!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
      });
      call.mockRestore();
    };

    // 忙：本会话仍在 pending → 明示「等收尾」，不是中性成功
    await pick({ sessionPending: true, applyStatus: { engine: 'omp', pending: 1, degraded: false } });
    expect(toasts.at(-1)).toBe('1 个对话执行结束后自动生效');

    // 空闲：本会话已挂起落地 → 明示「已生效」（引擎级计数里是别会话的排队，
    // 不得把「本会话已生效」说成等待）
    await pick({ sessionPending: false, applyStatus: { engine: 'omp', pending: 2, degraded: false } });
    expect(toasts.at(-1)).toBe('已生效：下一条消息起用新的子代理模型');

    // 旧桌面 / sidechat 分支（无 sessionPending 字段）→ 回落中性「操作成功」，不谎报生效
    await pick({});
    expect(toasts.at(-1)).toBe('操作成功');
    await pick({ applyStatus: { engine: 'omp', pending: 0, degraded: false } });
    expect(toasts.at(-1)).toBe('操作成功');

    // 瞬时竞态护栏：sessionPending=true 但引擎计数恰归零 → 也绝不报「0 个对话」
    await pick({ sessionPending: true, applyStatus: { engine: 'omp', pending: 0, degraded: false } });
    expect(toasts.at(-1)).toBe('1 个对话执行结束后自动生效');
  });

  it('kimi（unified）：对话内有只读入口——统一模型真值 + 去设置页，不给可编辑假象', () => {
    render(
      baseRuntime({
        subagents: { rows: [], unified: { model: 'kimi-alias', force: true }, appliesOnSuspend: false },
      }),
      'kimi',
    );
    openSheet();
    // 仪表盘入口：摘要即统一模型（不是 N/M）
    expect(bodyText()).toContain('子代理模型');
    expect(bodyText()).toContain('kimi-alias');

    enterSubagents();
    const text = bodyText();
    expect(text).toContain('统一子代理模型');
    expect(text).toContain('kimi-alias');
    // 引擎级作用域：只读 + 引导去设置页；不出现可编辑下拉、不挂「需挂起」静态提示
    expect(text).toContain('引擎级设置');
    expect(text).toContain('去引擎设置修改');
    expect(text).not.toContain('跟随引擎默认（');
    expect(text).not.toContain('该引擎需挂起后才换角色模型');
  });

  it('kimi 未配置统一模型：摘要与行值都落「引擎默认」；外部实例接管时入口带琥珀点', () => {
    useRemoteStore.setState({ subagentApply: { kimi: { engine: 'kimi', pending: 0, degraded: true } } });
    render(
      baseRuntime({
        subagents: { rows: [], unified: { model: 'inherit', force: false }, appliesOnSuspend: false },
      }),
      'kimi',
    );
    openSheet();
    const entry = Array.from(document.querySelectorAll('div')).find((el) => el.textContent?.startsWith('子代理模型'));
    expect(entry).not.toBeNull();
    expect(entry!.textContent).toContain('引擎默认');
    // degraded（未应用）也要有入口级可见性：只点不记数
    expect(entry!.querySelector('.bg-warn')).not.toBeNull();

    enterSubagents();
    expect(bodyText()).toContain('由你自启的实例接管');
  });

  it('claude 角色表为空：入口隐藏（与桌面一致——空表没有可覆盖的角色）', () => {
    render(baseRuntime({ subagents: undefined }), 'claude');
    openSheet();
    expect(bodyText()).not.toContain('子代理模型');
  });

  it('无逐角色能力的引擎：完全不出现子代理入口', () => {
    render(baseRuntime(), 'dsh');
    openSheet();
    expect(bodyText()).not.toContain('子代理模型');
  });
});
