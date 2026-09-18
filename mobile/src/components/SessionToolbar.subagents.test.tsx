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
import { useRemoteStore } from '../store/remoteStore';
import type { SessionRuntimeView } from '../rpc/protocol';

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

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

function render(runtime: SessionRuntimeView, engine: string): void {
  act(() => {
    root.render(
      React.createElement(ModelEffortPicker, {
        sessionId: 's1',
        runtime,
        engine,
        onToast: () => undefined,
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
    // 提示语里的「不覆盖」= 引擎默认：错填 langAuto 会显示成「跟随系统」
    expect(text).toContain('选「跟随引擎默认」');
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
    useRemoteStore.setState({ subagentApply: { omp: { engine: 'omp', pending: 2, degraded: false } } });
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

  it('无逐角色能力的引擎：完全不出现子代理入口', () => {
    render(baseRuntime(), 'dsh');
    openSheet();
    expect(bodyText()).not.toContain('子代理模型');
  });
});
