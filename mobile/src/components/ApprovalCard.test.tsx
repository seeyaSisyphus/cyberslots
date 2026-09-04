/**
 * @vitest-environment jsdom
 */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';

import { ApprovalCard } from './ApprovalCard';
import type { PendingApproval } from '../rpc/protocol';
import { client } from '../store/remoteStore';
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('ApprovalCard 提问卡单行布局与桌面同构交互', () => {
  it('提问卡单选时：每个常规选项独立成行且带序号，跳过选项分离到底部', async () => {
    const callSpy = vi.spyOn(client, 'call').mockResolvedValue(undefined as never);

    const card: PendingApproval = {
      sessionId: 'ses-1',
      requestId: 'req-1',
      isQuestion: true,
      dangerous: false,
      title: '编辑卡的点击行为按哪个方案改？',
      body: '交互方案说明',
      createdAt: 1000,
      options: [
        { optionId: 'opt-1', name: '卡内展开当次编辑 (Recommended)', kind: 'allow_once' },
        { optionId: 'opt-2', name: '维持跳右侧面板', kind: 'allow_once' },
        { optionId: 'opt-3', name: '两种都要', kind: 'allow_once' },
        { optionId: 'skip', name: '跳过', kind: 'reject_once' },
      ],
    };

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<ApprovalCard card={card} onDone={() => undefined} showSession={false} />);
    });

    // 选项按钮：前 3 个选项应该作为独立行按钮渲染在 choices 区域
    const buttons = Array.from(host.querySelectorAll('button'));
    const choiceBtn1 = buttons.find((b) => b.textContent?.includes('卡内展开当次编辑 (Recommended)'));
    const choiceBtn2 = buttons.find((b) => b.textContent?.includes('维持跳右侧面板'));
    const choiceBtn3 = buttons.find((b) => b.textContent?.includes('两种都要'));
    const skipBtn = buttons.find((b) => b.textContent === '跳过');

    expect(choiceBtn1).toBeDefined();
    expect(choiceBtn2).toBeDefined();
    expect(choiceBtn3).toBeDefined();
    expect(skipBtn).toBeDefined();

    // 检查第 1 项序号徽标为 1
    expect(choiceBtn1?.textContent).toContain('1');
    // 检查各选项包含 w-full 单行样式类
    expect(choiceBtn1?.className).toContain('w-full');
    expect(choiceBtn2?.className).toContain('w-full');

    // 点击第 1 个方案作答
    await act(async () => {
      choiceBtn1?.click();
      await delay(10);
    });

    expect(callSpy).toHaveBeenCalledWith('approval.respond', {
      sessionId: 'ses-1',
      requestId: 'req-1',
      optionId: 'opt-1',
      note: undefined,
    });

    callSpy.mockRestore();
    root.unmount();
    host.remove();
  });

  it('提问卡多选时：点击条目切换勾选，并按原始顺序提交勾选数组', async () => {
    const callSpy = vi.spyOn(client, 'call').mockResolvedValue(undefined as never);

    const card: PendingApproval = {
      sessionId: 'ses-1',
      requestId: 'req-2',
      isQuestion: true,
      multiSelect: true,
      dangerous: false,
      title: '请选择需要的模块（多选）',
      createdAt: 1000,
      options: [
        { optionId: 'mod-a', name: '模块A', kind: 'allow_once' },
        { optionId: 'mod-b', name: '模块B', kind: 'allow_once' },
        { optionId: 'mod-c', name: '模块C', kind: 'allow_once' },
      ],
    };

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<ApprovalCard card={card} onDone={() => undefined} showSession={false} />);
    });

    const buttons = Array.from(host.querySelectorAll('button'));
    const btnA = buttons.find((b) => b.textContent?.includes('模块A'));
    const btnC = buttons.find((b) => b.textContent?.includes('模块C'));
    const confirmBtn = buttons.find((b) => b.textContent?.includes('确定') || b.textContent?.includes('Confirm'));

    expect(btnA).toBeDefined();
    expect(btnC).toBeDefined();
    expect(confirmBtn).toBeDefined();
    // 初始无勾选，确认按钮应处于禁用态
    expect(confirmBtn?.hasAttribute('disabled')).toBe(true);

    // 勾选 C，然后勾选 A（反序勾选）
    await act(async () => {
      btnC?.click();
    });
    await act(async () => {
      btnA?.click();
    });

    // 此时确认按钮可用
    expect(confirmBtn?.hasAttribute('disabled')).toBe(false);

    await act(async () => {
      confirmBtn?.click();
      await delay(10);
    });

    // 提交的顺序应当按 choices 原始顺序对齐：['mod-a', 'mod-c']
    expect(callSpy).toHaveBeenCalledWith('approval.respond', {
      sessionId: 'ses-1',
      requestId: 'req-2',
      optionId: ['mod-a', 'mod-c'],
      note: undefined,
    });

    callSpy.mockRestore();
    root.unmount();
    host.remove();
  });

  it('提问卡输入自定义回答时，右侧动态切换为发送按钮并可提交', async () => {
    const callSpy = vi.spyOn(client, 'call').mockResolvedValue(undefined as never);

    const card: PendingApproval = {
      sessionId: 'ses-1',
      requestId: 'req-3',
      isQuestion: true,
      dangerous: false,
      title: '您打算如何处理？',
      createdAt: 1000,
      options: [
        { optionId: 'opt-1', name: '方案一', kind: 'allow_once' },
        { optionId: 'skip', name: '跳过', kind: 'reject_once' },
      ],
    };

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<ApprovalCard card={card} onDone={() => undefined} showSession={false} />);
    });

    const input = host.querySelector('input') as HTMLInputElement;
    expect(input).toBeDefined();

    // 未输入文字时，右侧是跳过按钮
    const skipBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent === '跳过');
    expect(skipBtn).toBeDefined();

    // 输入自定义文本
    await act(async () => {
      const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
      nativeSetter?.call(input, '按第三种方案做');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await delay(10);
    });

    const sendBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('发送') || b.textContent?.includes('Send'));
    expect(sendBtn).toBeDefined();

    await act(async () => {
      sendBtn?.click();
      await delay(10);
    });

    expect(callSpy).toHaveBeenCalledWith('approval.respond', {
      sessionId: 'ses-1',
      requestId: 'req-3',
      optionId: null,
      note: '按第三种方案做',
    });

    callSpy.mockRestore();
    root.unmount();
    host.remove();
  });
});
