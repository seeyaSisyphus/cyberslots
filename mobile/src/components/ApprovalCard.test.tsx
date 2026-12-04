/**
 * @vitest-environment jsdom
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApprovalCard } from './ApprovalCard';
import { QuestionRecordCard } from './TurnParts';
import { useI18nStore } from '../i18n';
import { RpcError } from '../rpc/client';
import type { PendingApproval } from '../rpc/protocol';
import { client, useRemoteStore } from '../store/remoteStore';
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

describe('ApprovalCard 计划评审专属大抽屉与主次操作布局', () => {
  it('planReview 模式下：清洗标题底层方法名，展示复制按钮，主操作突出全宽，次操作横向收纳', async () => {
    const callSpy = vi.spyOn(client, 'call').mockResolvedValue(undefined as never);

    const card: PendingApproval = {
      sessionId: 'ses-plan-1',
      requestId: 'req-plan-1',
      isQuestion: false,
      planReview: true,
      dangerous: false,
      title: 'ExitPlanMode · Presenting plan and exiting plan mode · 退出计划评审',
      body: '## 实施计划\n\n- 步骤1：改写布局\n- 步骤2：执行测试',
      createdAt: 1000,
      options: [
        { optionId: 'allow_once', name: '允许', kind: 'allow_once' },
        { optionId: 'allow_always', name: '本会话总是允许', kind: 'allow_always' },
        { optionId: 'reject_once', name: '拒绝', kind: 'reject_once' },
      ],
    };

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<ApprovalCard card={card} dock onDone={() => undefined} showSession={false} />);
    });

    // 1. 验证标题已去底层方法名噪音，渲染为计划评审 / Plan Review
    const text = host.textContent ?? '';
    expect(text.includes('计划评审') || text.includes('Plan Review')).toBe(true);
    expect(text).not.toContain('Presenting plan and exiting plan mode');

    // 2. 验证复制按钮存在
    const copyBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('复制') || b.textContent?.includes('Copy'));
    expect(copyBtn).toBeDefined();

    // 3. 验证 Markdown 内容已渲染
    expect(text).toContain('实施计划');
    expect(text).toContain('步骤1：改写布局');

    // 4. 验证操作按钮布局：主按钮为全宽批准执行，次按钮包含“拒绝”和“本会话总是允许”
    const buttons = Array.from(host.querySelectorAll('button'));
    const primaryBtn = buttons.find((b) => b.textContent?.includes('批准并执行') || b.textContent?.includes('Approve & Execute'));
    const rejectBtn = buttons.find((b) => b.textContent === '拒绝');
    const alwaysBtn = buttons.find((b) => b.textContent === '本会话总是允许');

    expect(primaryBtn).toBeDefined();
    expect(rejectBtn).toBeDefined();
    expect(alwaysBtn).toBeDefined();

    // 主按钮应该具有 w-full 样式
    expect(primaryBtn?.className).toContain('w-full');

    // 点击主按钮批准并执行
    await act(async () => {
      primaryBtn?.click();
      await delay(10);
    });

    expect(callSpy).toHaveBeenCalledWith('approval.respond', {
      sessionId: 'ses-plan-1',
      requestId: 'req-plan-1',
      optionId: 'allow_once',
      note: undefined,
    });

    callSpy.mockRestore();
    root.unmount();
    host.remove();
  });

  it('planReview 多方案：保留 label/description，备选方案也可直接作答', async () => {
    const callSpy = vi.spyOn(client, 'call').mockResolvedValue(undefined as never);
    const card: PendingApproval = {
      sessionId: 'ses-plan-options',
      requestId: 'req-plan-options',
      isQuestion: false,
      planReview: true,
      dangerous: false,
      title: 'ExitPlanMode',
      body: '## 两种实施方案',
      createdAt: 1000,
      options: [
        { optionId: 'plan:0', name: '方案 A（推荐）', kind: 'allow_once', description: '复用现有适配层' },
        { optionId: 'plan:1', name: '方案 B', kind: 'allow_once', description: '新增独立通道' },
        { optionId: 'reject', name: '拒绝', kind: 'reject_once' },
      ],
    };
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(<ApprovalCard card={card} dock onDone={() => undefined} showSession={false} />);
    });
    expect(host.textContent).toContain('复用现有适配层');
    expect(host.textContent).toContain('新增独立通道');
    const optionB = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('方案 B'));
    expect(optionB).toBeTruthy();
    expect(optionB?.className).toContain('w-full');
    await act(async () => {
      optionB!.click();
      await delay(10);
    });
    expect(callSpy).toHaveBeenCalledWith('approval.respond', {
      sessionId: 'ses-plan-options',
      requestId: 'req-plan-options',
      optionId: 'plan:1',
      note: undefined,
    });
    callSpy.mockRestore();
    root.unmount();
    host.remove();
  });

  it('planDocument 模式下：渲染按此计划实施按钮，点击以 Yes 应答', async () => {
    const callSpy = vi.spyOn(client, 'call').mockResolvedValue(undefined as never);

    const card: PendingApproval = {
      sessionId: 'ses-plan-2',
      requestId: 'req-plan-2',
      isQuestion: false,
      planDocument: true,
      dangerous: false,
      title: 'plan_exit',
      body: '测试方案内容',
      createdAt: 1000,
      options: [],
    };

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<ApprovalCard card={card} dock onDone={() => undefined} showSession={false} />);
    });

    const buttons = Array.from(host.querySelectorAll('button'));
    const implementBtn = buttons.find((b) => b.textContent?.includes('按此计划实施') || b.textContent?.includes('Apply Plan'));
    expect(implementBtn).toBeDefined();

    await act(async () => {
      implementBtn?.click();
      await delay(10);
    });

    expect(callSpy).toHaveBeenCalledWith('approval.respond', {
      sessionId: 'ses-plan-2',
      requestId: 'req-plan-2',
      optionId: 'Yes',
      note: undefined,
    });

    callSpy.mockRestore();
    root.unmount();
    host.remove();
  });

  it('标题包含长 URL 时：具有折行保护且操作按钮位于独立顶栏，标题独占全宽防溢出', async () => {
    const card: PendingApproval = {
      sessionId: 'ses-long-url',
      requestId: 'req-long-url',
      isQuestion: true,
      dangerous: false,
      title: '接口名怎么显示？(http://localhost:4511/aiApiPrefix/api/v1/sessions/<uuid>)',
      body: '接口名规则详情说明',
      createdAt: 1000,
      options: [
        { optionId: 'opt-1', name: '方案一', kind: 'allow_once' },
      ],
    };

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<ApprovalCard card={card} onDone={() => undefined} onClose={() => undefined} showSession={true} />);
    });

    // 1. 验证标题元素具有 break-words 和 [overflow-wrap:anywhere]
    const titleEl = Array.from(host.querySelectorAll('span')).find((el) =>
      el.textContent?.includes('http://localhost:4511')
    );
    expect(titleEl).toBeDefined();
    expect(titleEl?.className).toContain('break-words');
    expect(titleEl?.className).toContain('[overflow-wrap:anywhere]');

    // 2. 验证右上角取消按钮存在且位于顶栏（与标题分处不同容器）。
    //    **断言必须用 toBeTruthy 而非 toBeDefined**：`querySelector` 未命中返回
    //    `null`，而 `expect(null).toBeDefined()` 会**通过**（null !== undefined）——
    //    按钮一旦消失这条断言仍绿（本文件既有写法即踩过此坑，2026-10-02 修正）。
    const closeBtn = host.querySelector('button[aria-label="Dismiss (cancels this question)"], button[aria-label="关闭（取消该提问）"]');
    expect(closeBtn).toBeTruthy();
    expect(titleEl?.parentElement?.contains(closeBtn as Node)).toBe(false);

    // 3. 验证 card.body 也具备 break-words 和 [overflow-wrap:anywhere]
    const bodyEl = host.querySelector('.max-h-36');
    expect(bodyEl).toBeDefined();
    expect(bodyEl?.className).toContain('break-words');
    expect(bodyEl?.className).toContain('[overflow-wrap:anywhere]');

    root.unmount();
    host.remove();
  });
});

/**
 * 计划评审批注区（2026-10-03 新增）：底部默认展开批注输入框 + 「根据批注重审方案」按钮，
 * 与桌面 PlanDocPanel 同构语义 —— claude 走 reject + note（deny message），
 * 其余引擎 reject 后以 session.send 补发批注 prompt。
 */
describe('ApprovalCard 计划评审批注重审', () => {
  async function renderPlan(engine: string): Promise<{ host: HTMLElement; root: ReturnType<typeof createRoot> }> {
    const { useRemoteStore } = await import('../store/remoteStore');
    useRemoteStore.setState({ sessions: [{ id: 'ses-p1', engine, title: '计划中' } as never] });
    const card: PendingApproval = {
      sessionId: 'ses-p1', requestId: 'req-p1', isQuestion: false, planReview: true,
      dangerous: false, title: '计划评审', body: '# 方案\n\n1. 先做 A', createdAt: 1000,
      options: [
        { optionId: 'approve', name: '批准并执行', kind: 'allow_once' },
        { optionId: 'reject', name: '拒绝', kind: 'reject_once' },
      ],
    };
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(<ApprovalCard card={card} onDone={() => undefined} showSession={false} />);
    });
    return { host, root };
  }

  async function typeAndSubmit(host: HTMLElement): Promise<void> {
    const ta = host.querySelector('textarea') as HTMLTextAreaElement | null;
    expect(ta, '计划评审卡底部必须默认展开批注输入框').toBeTruthy();
    await act(async () => {
      const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
      nativeSetter?.call(ta!, '默认一律保活');
      ta!.dispatchEvent(new Event('input', { bubbles: true }));
      await delay(10);
    });
    const btn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('根据批注重审方案') || b.textContent?.includes('Re-review with annotations'));
    expect(btn, '有批注内容后必须出现「根据批注重审方案」按钮').toBeTruthy();
    await act(async () => {
      btn!.click();
      await delay(10);
    });
  }

  it('claude：批注随 reject optionId + note（deny message）一次提交', async () => {
    const callSpy = vi.spyOn(client, 'call').mockResolvedValue(undefined as never);
    const { host, root } = await renderPlan('claude');
    await typeAndSubmit(host);
    expect(callSpy).toHaveBeenCalledWith('approval.respond', {
      sessionId: 'ses-p1',
      requestId: 'req-p1',
      optionId: 'reject',
      note: expect.stringContaining('默认一律保活'),
    });
    expect(callSpy, 'claude 路径 note 即反馈，不得再补发 prompt').not.toHaveBeenCalledWith('session.send', expect.anything(), expect.anything());
    callSpy.mockRestore();
    root.unmount();
    host.remove();
  });

  it('kimi：批注随 reject 的 note 一次提交（引擎原生 feedback，同回合修订）', async () => {
    const callSpy = vi.spyOn(client, 'call').mockResolvedValue(undefined as never);
    const { host, root } = await renderPlan('kimi');
    await typeAndSubmit(host);
    expect(callSpy).toHaveBeenCalledWith('approval.respond', expect.objectContaining({
      sessionId: 'ses-p1',
      requestId: 'req-p1',
      optionId: 'reject',
      note: expect.stringContaining('默认一律保活'),
    }));
    expect(callSpy, 'kimi note 即反馈，不得再补发 prompt').not.toHaveBeenCalledWith('session.send', expect.anything(), expect.anything());
    callSpy.mockRestore();
    root.unmount();
    host.remove();
  });

  it('kimi：方案名即使叫「跳过」，批注仍只走真正的 reject 选项', async () => {
    const callSpy = vi.spyOn(client, 'call').mockResolvedValue(undefined as never);
    const { useRemoteStore } = await import('../store/remoteStore');
    useRemoteStore.setState({ sessions: [{ id: 'ses-skip-label', engine: 'kimi', title: '计划中' } as never] });
    const card: PendingApproval = {
      sessionId: 'ses-skip-label', requestId: 'req-skip-label', isQuestion: false, planReview: true,
      dangerous: false, title: '计划评审', body: '# 方案', createdAt: 1000,
      options: [
        { optionId: 'plan:0', name: '跳过', kind: 'allow_once', description: '这是方案名，不是拒绝动作' },
        { optionId: 'reject', name: '拒绝', kind: 'reject_once' },
      ],
    };
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => { root.render(<ApprovalCard card={card} onDone={() => undefined} showSession={false} />); });
    await typeAndSubmit(host);
    expect(callSpy).toHaveBeenCalledWith('approval.respond', expect.objectContaining({
      sessionId: 'ses-skip-label', requestId: 'req-skip-label', optionId: 'reject', note: expect.stringContaining('默认一律保活'),
    }));
    expect(callSpy).not.toHaveBeenCalledWith('approval.respond', expect.objectContaining({ optionId: 'plan:0' }));
    callSpy.mockRestore();
    root.unmount();
    host.remove();
  });

  it('dsh：计划评审提问卡 → 纯 custom（optionId=null + note），不补发 prompt', async () => {
    const callSpy = vi.spyOn(client, 'call').mockResolvedValue(undefined as never);
    const { useRemoteStore } = await import('../store/remoteStore');
    useRemoteStore.setState({ sessions: [{ id: 'ses-dsh', engine: 'dsh', title: '计划中' } as never] });
    const card: PendingApproval = {
      sessionId: 'ses-dsh', requestId: 'req-dsh', isQuestion: true, planReviewIntent: true,
      dangerous: false, title: '计划评审', body: '# 方案\n\n1. 先做 A', createdAt: 1000,
      options: [
        { optionId: 'Approve', name: 'Approve', kind: 'allow_once' },
        { optionId: 'Keep planning', name: 'Keep planning', kind: 'reject_once' },
      ],
    };
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => { root.render(<ApprovalCard card={card} onDone={() => undefined} showSession={false} />); });
    // 批注 UI 必须渲染（判据走结构位，不做标题匹配）
    const ta = host.querySelector('textarea');
    expect(ta, '计划评审提问卡必须渲染批注输入框').toBeTruthy();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
      setter?.call(ta!, '把第二步拆细');
      ta!.dispatchEvent(new Event('input', { bubbles: true }));
      await delay(10);
    });
    const btn = Array.from(host.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('根据批注重审方案') || b.textContent?.includes('Re-review with annotations'),
    );
    expect(btn).toBeTruthy();
    await act(async () => { btn!.click(); await delay(10); });
    // 纯 custom：optionId 为 null、note 带批注；不得出现 selected 的 label
    expect(callSpy).toHaveBeenCalledWith('approval.respond', expect.objectContaining({
      sessionId: 'ses-dsh', requestId: 'req-dsh', optionId: null, note: expect.stringContaining('把第二步拆细'),
    }));
    expect(callSpy, 'dsh 走 note 一次送达，不得补发 prompt').not.toHaveBeenCalledWith('session.send', expect.anything(), expect.anything());
    callSpy.mockRestore();
    root.unmount();
    host.remove();
  });

});

/**
 * Pi 扩展 UI 的原生形态（`input.placeholder` / `editor.prefill`）——与桌面
 * PermissionSheet.QuestionCard 同口径：prefill 作自由输入行初始值、placeholder
 * 作占位提示；旧卡缺字段回落默认（行为与改动前一致）。
 */
describe('ApprovalCard 扩展 UI 提问卡（Pi placeholder / prefill）', () => {
  const baseCard = (extra: Partial<PendingApproval>): PendingApproval => ({
    sessionId: 'ses-pi',
    requestId: 'req-pi',
    isQuestion: true,
    dangerous: false,
    title: '扩展请求',
    createdAt: 1000,
    // Pi 的 input/editor 没有预设选项（作答只走自由文本）。
    options: [],
    ...extra,
  });

  const render = async (card: PendingApproval, onClose?: () => void): Promise<{ host: HTMLDivElement; root: ReturnType<typeof createRoot> }> => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(<ApprovalCard card={card} onDone={() => undefined} onClose={onClose} showSession={false} />);
    });
    return { host, root };
  };

  it('★ editor 预填正文成为输入框初始值，可直接提交（原样作为自由文本回答）', async () => {
    const callSpy = vi.spyOn(client, 'call').mockResolvedValue(undefined as never);
    const { host, root } = await render(baseCard({ prefill: 'Draft answer' }));

    const input = host.querySelector('input') as HTMLInputElement;
    expect(input.value).toBe('Draft answer');

    // 预填非空 → 发送按钮直接可用（与桌面 note 预填后出 Send 同形）。
    const sendBtn = Array.from(host.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('发送') || b.textContent?.includes('Send'),
    );
    expect(sendBtn).toBeDefined();
    await act(async () => {
      sendBtn?.click();
      await delay(10);
    });

    expect(callSpy).toHaveBeenCalledWith('approval.respond', {
      sessionId: 'ses-pi',
      requestId: 'req-pi',
      optionId: null,
      note: 'Draft answer',
    });

    callSpy.mockRestore();
    root.unmount();
    host.remove();
  });

  it('input 占位提示取引擎原生 placeholder；旧卡缺字段回落默认文案', async () => {
    const withPlaceholder = await render(baseCard({ placeholder: 'type your name' }));
    const input = withPlaceholder.host.querySelector('input') as HTMLInputElement;
    expect(input.placeholder).toBe('type your name');
    withPlaceholder.root.unmount();
    withPlaceholder.host.remove();

    const legacy = await render(baseCard({}));
    const legacyInput = legacy.host.querySelector('input') as HTMLInputElement;
    expect(['或输入自定义回答…', 'Or type custom reply…']).toContain(legacyInput.placeholder);
    // 旧卡无 prefill → 初始值为空（行为与改动前一致）。
    expect(legacyInput.value).toBe('');
    legacy.root.unmount();
    legacy.host.remove();
  });

  it('取消 ≠ 作答：✕ 只走 onClose，绝不把 prefill 当回答提交', async () => {
    const callSpy = vi.spyOn(client, 'call').mockResolvedValue(undefined as never);
    const onClose = vi.fn();
    const { host, root } = await render(baseCard({ prefill: 'Draft answer' }), onClose);

    const closeBtn = Array.from(host.querySelectorAll('button')).find(
      (b) => (b.getAttribute('aria-label') ?? '').includes('取消该提问') || (b.getAttribute('aria-label') ?? '').includes('cancels this question'),
    );
    expect(closeBtn).toBeDefined();
    await act(async () => {
      closeBtn?.click();
      await delay(10);
    });

    expect(onClose).toHaveBeenCalledTimes(1);
    // 组件自身不发应答：prefill 不得经取消通道漏成「已回答」。
    expect(callSpy).not.toHaveBeenCalledWith('approval.respond', expect.objectContaining({ note: 'Draft answer' }));

    callSpy.mockRestore();
    root.unmount();
    host.remove();
  });

  it('★ 首尾空白原值提交：note 不裁，approval.respond 收到原文', async () => {
    const callSpy = vi.spyOn(client, 'call').mockResolvedValue(undefined as never);
    const { host, root } = await render(baseCard({ prefill: '  Draft answer  ' }));

    const input = host.querySelector('input') as HTMLInputElement;
    expect(input.value).toBe('  Draft answer  ');

    const sendBtn = Array.from(host.querySelectorAll('button')).find(
      (b) => (b.textContent?.includes('发送') || b.textContent?.includes('Send')) && !b.hasAttribute('disabled'),
    );
    await act(async () => {
      sendBtn?.click();
      await delay(10);
    });

    expect(callSpy).toHaveBeenCalledWith('approval.respond', {
      sessionId: 'ses-pi',
      requestId: 'req-pi',
      optionId: null,
      // 原文逐字节上送（不得裁成 "Draft answer"）。
      note: '  Draft answer  ',
    });

    callSpy.mockRestore();
    root.unmount();
    host.remove();
  });

  it('★ 纯空白不算作答：不发 approval.respond（也不会被裁成空串上送）', async () => {
    const callSpy = vi.spyOn(client, 'call').mockResolvedValue(undefined as never);
    const { host, root } = await render(baseCard({ prefill: '   ' }));

    const input = host.querySelector('input') as HTMLInputElement;
    expect(input.value).toBe('   ');
    // 必填校验走 trim 副本：没有正文 → 只有禁用态占位按钮，不出现可点的发送。
    const enabledSend = Array.from(host.querySelectorAll('button')).find(
      (b) => (b.textContent?.includes('发送') || b.textContent?.includes('Send')) && !b.hasAttribute('disabled'),
    );
    expect(enabledSend).toBeUndefined();

    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await delay(10);
    });
    expect(callSpy, '纯空白不得被当作回答提交').not.toHaveBeenCalled();

    callSpy.mockRestore();
    root.unmount();
    host.remove();
  });

  it('★ editor 多行 prefill：多行框承载原文，提交逐字节保真', async () => {
    const callSpy = vi.spyOn(client, 'call').mockResolvedValue(undefined as never);
    const prefill = 'Line 1\n  indented line 2\n\nLine 4\n';
    const { host, root } = await render(baseCard({ prefill }));

    // 单行 input 的 value 清洗会吞掉换行 → 多行内容必须用多行框（与桌面同规则）。
    const field = host.querySelector('textarea') as HTMLTextAreaElement;
    expect(field, '多行 prefill 必须渲染 textarea').toBeTruthy();
    expect(field.value).toBe(prefill);

    const sendBtn = Array.from(host.querySelectorAll('button')).find(
      (b) => (b.textContent?.includes('发送') || b.textContent?.includes('Send')) && !b.hasAttribute('disabled'),
    );
    await act(async () => {
      sendBtn?.click();
      await delay(10);
    });

    expect(callSpy).toHaveBeenCalledWith('approval.respond', {
      sessionId: 'ses-pi',
      requestId: 'req-pi',
      optionId: null,
      note: prefill,
    });

    callSpy.mockRestore();
    root.unmount();
    host.remove();
  });
});

describe('ApprovalCard 与 QuestionRecordCard 超长内容限高与内嵌滚动守卫', () => {
  it('提问卡与授权卡：外层限高 75vh + flex-col，标题/正文/选项限高可滚且挂 scroll-quiet，顶底操作栏 shrink-0', async () => {
    const longText = `Allow tool: write\nPath: mobile/src/components/SessionToolbar.permissionModes.test.tsx\nContent:\n${'const x = 1;\n'.repeat(120)}`;
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    // 1. 提问卡（isQuestion=true，超长 title + body + 多选）
    await act(async () => {
      root.render(
        <ApprovalCard
          card={{
            sessionId: 'ses-long',
            requestId: 'req-long-q',
            isQuestion: true,
            multiSelect: true,
            dangerous: false,
            title: longText,
            body: longText,
            createdAt: 1000,
            options: [
              { optionId: 'Approve', name: 'Approve', kind: 'allow_once' },
              { optionId: 'Approve write for this session', name: 'Approve write for this session', kind: 'allow_once' },
              { optionId: 'Deny', name: 'Deny', kind: 'allow_once' },
            ],
          }}
          onDone={() => undefined}
          onSnooze={() => undefined}
          onClose={() => undefined}
          showSession={false}
        />,
      );
    });

    const cardRoot = host.firstElementChild as HTMLElement;
    expect(cardRoot.className).toContain('max-h-[75vh]');
    expect(cardRoot.className).toContain('flex-col');

    const headerRow = cardRoot.firstElementChild as HTMLElement;
    expect(headerRow.className).toContain('shrink-0');

    const titleSpan = Array.from(cardRoot.querySelectorAll('span')).find((el) =>
      el.textContent?.includes('Allow tool: write'),
    ) as HTMLElement;
    expect(titleSpan).toBeTruthy();
    const titleBox = titleSpan.parentElement as HTMLElement;
    expect(titleBox.className).toContain('max-h-40');
    expect(titleBox.className).toContain('overflow-y-auto');
    expect(titleBox.className).toContain('scroll-quiet');
    expect(titleBox.className).toContain('shrink-0');

    const bodyBox = cardRoot.querySelector('.max-h-36') as HTMLElement;
    expect(bodyBox).toBeTruthy();
    expect(bodyBox.className).toContain('overflow-y-auto');
    expect(bodyBox.className).toContain('scroll-quiet');
    expect(bodyBox.className).toContain('shrink-0');

    const choicesBox = cardRoot.querySelector('.max-h-\\[48vh\\]') as HTMLElement;
    expect(choicesBox).toBeTruthy();
    expect(choicesBox.className).toContain('min-h-0');
    expect(choicesBox.className).toContain('flex-1');
    expect(choicesBox.className).toContain('overflow-y-auto');
    expect(choicesBox.className).toContain('scroll-quiet');

    // 2. 授权卡（isQuestion=false，超长 title + body）
    await act(async () => {
      root.render(
        <ApprovalCard
          card={{
            sessionId: 'ses-long',
            requestId: 'req-long-p',
            isQuestion: false,
            dangerous: true,
            title: longText,
            body: longText,
            createdAt: 1000,
            options: [
              { optionId: 'allow', name: '批准', kind: 'allow_once' },
              { optionId: 'deny', name: '拒绝', kind: 'reject_once' },
            ],
          }}
          onDone={() => undefined}
          onSnooze={() => undefined}
          showSession={false}
        />,
      );
    });

    const permRoot = host.firstElementChild as HTMLElement;
    expect(permRoot.className).toContain('max-h-[75vh]');
    expect(permRoot.className).toContain('flex-col');
    const permBody = Array.from(permRoot.querySelectorAll('div')).find(
      (el) => el !== titleBox && el.className.includes('max-h-40') && el.className.includes('flex-1'),
    ) as HTMLElement;
    expect(permBody).toBeTruthy();
    expect(permBody.className).toContain('overflow-y-auto');
    expect(permBody.className).toContain('scroll-quiet');

    // 3. 流内提问记录卡（QuestionRecordCard）：question 与 answeredNote 均限高可滚且挂 scroll-quiet
    await act(async () => {
      root.render(
        <QuestionRecordCard
          msg={{
            kind: 'ask_user',
            id: 'msg-q-long',
            turnId: 1,
            requestId: 'req-long-q',
            question: longText,
            options: [{ optionId: 'Approve', name: 'Approve', kind: 'allow_once' }],
            answeredOptionId: '__note__',
            answeredNote: longText,
            createdAt: 1000,
          }}
          onOpen={() => undefined}
        />,
      );
    });

    const qBox = host.querySelector('.max-h-40') as HTMLElement;
    expect(qBox).toBeTruthy();
    expect(qBox.className).toContain('overflow-y-auto');
    expect(qBox.className).toContain('scroll-quiet');

    const noteBox = host.querySelector('.max-h-32') as HTMLElement;
    expect(noteBox).toBeTruthy();
    expect(noteBox.className).toContain('overflow-y-auto');
    expect(noteBox.className).toContain('scroll-quiet');

    root.unmount();
    host.remove();
  });
});

describe('OMP 原生审批结算与按钮顺序', () => {
  const nativeCard = (): PendingApproval => ({
    sessionId: 'ses-omp',
    requestId: 'omp-native-1',
    isQuestion: false,
    dangerous: true,
    title: '允许工具 browser？',
    createdAt: 1000,
    options: [
      { optionId: 'Approve', name: '允许', kind: 'allow_once' },
      { optionId: 'Deny', name: '拒绝', kind: 'reject_once' },
    ],
  });

  async function mount(card: PendingApproval): Promise<{ host: HTMLDivElement; root: ReturnType<typeof createRoot> }> {
    useRemoteStore.setState({ approvals: [card] });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(<ApprovalCard card={card} onDone={() => undefined} showSession={false} />);
    });
    return { host, root };
  }

  it('RPC 成功立即乐观移除当前审批，不等 resolved 推送', async () => {
    const callSpy = vi.spyOn(client, 'call').mockResolvedValue(undefined as never);
    const card = nativeCard();
    const { host, root } = await mount(card);

    await act(async () => {
      Array.from(host.querySelectorAll('button')).find((b) => b.textContent === '允许')!.click();
      await delay(10);
    });

    expect(callSpy).toHaveBeenCalledWith('approval.respond', {
      sessionId: card.sessionId,
      requestId: card.requestId,
      optionId: 'Approve',
      note: undefined,
    });
    expect(useRemoteStore.getState().approvals).toEqual([]);
    callSpy.mockRestore();
    root.unmount();
    host.remove();
  });

  it('RPC 失败保留当前审批供重试', async () => {
    const callSpy = vi.spyOn(client, 'call').mockRejectedValue(new Error('offline') as never);
    const card = nativeCard();
    const { host, root } = await mount(card);

    await act(async () => {
      Array.from(host.querySelectorAll('button')).find((b) => b.textContent === '允许')!.click();
      await delay(10);
    });

    expect(useRemoteStore.getState().approvals).toEqual([card]);
    callSpy.mockRestore();
    root.unmount();
    host.remove();
  });

  it('拒绝在左、允许主操作在右', async () => {
    const { host, root } = await mount(nativeCard());
    const labels = Array.from(host.querySelectorAll('button'))
      .map((b) => b.textContent)
      .filter((text) => text === '允许' || text === '拒绝');

    expect(labels).toEqual(['拒绝', '允许']);
    root.unmount();
    host.remove();
  });

  it('电脑控制四档（含「本会话允许全部」）：四枚动作齐全、顺序同契约，且走两列网格防挤成竖排', async () => {
    const card: PendingApproval = {
      sessionId: 'ses-computer',
      requestId: 'computer:1',
      isQuestion: false,
      dangerous: true,
      origin: 'computer',
      title: '[桌面] 快捷键 Return',
      createdAt: 1000,
      options: [
        { optionId: 'allow', name: '允许', kind: 'allow_once' },
        { optionId: 'allow_session', name: '本会话允许', kind: 'allow_always' },
        { optionId: 'allow_session_all', name: '本会话允许全部', kind: 'allow_always' },
        { optionId: 'reject', name: '拒绝', kind: 'reject_once' },
      ],
    };
    const { host, root } = await mount(card);

    const actionBtns = Array.from(host.querySelectorAll('button')).filter((b) =>
      ['允许', '本会话允许', '本会话允许全部', '拒绝'].includes(b.textContent ?? ''),
    );
    // 稳定排序：拒绝（其余）→ 两个 allow_always（保持下发顺序）→ 允许（allow_once 主操作最右）
    expect(actionBtns.map((b) => b.textContent)).toEqual([
      '拒绝',
      '本会话允许',
      '本会话允许全部',
      '允许',
    ]);
    // 四枚动作必须走两列网格；单行 flex-1 会让「本会话允许全部」在手机上挤成两行。
    const actionsBox = actionBtns[0]!.parentElement as HTMLElement;
    expect(actionsBox.className).toContain('grid');
    expect(actionsBox.className).toContain('grid-cols-2');
    expect(actionsBox.className).not.toContain('flex-wrap');
    for (const btn of actionBtns) {
      expect(btn.className).not.toContain('flex-1');
    }

    root.unmount();
    host.remove();
  });

  it('请求级 allowFreeText:false 或旧宿主 omp 无 Other/skip 选择卡时隐藏自由文本输入框，RPC 拒收时弹 Toast 并保留卡片与草稿', async () => {
    const strictCard: PendingApproval = {
      sessionId: 'ses-1',
      requestId: 'req-strict',
      isQuestion: true,
      allowFreeText: false,
      dangerous: false,
      title: '请选择其一',
      createdAt: 1000,
      options: [
        { optionId: 'A', name: '选项 A', kind: 'allow_once' },
        { optionId: 'B', name: '选项 B', kind: 'allow_once' },
      ],
    };
    const { host: h1, root: r1 } = await mount(strictCard);
    expect(h1.querySelector('input')).toBeNull();
    expect(h1.querySelector('textarea')).toBeNull();
    r1.unmount();
    h1.remove();

    // 旧宿主版本 skew：omp 会话未带 allowFreeText 且选项无 Other/skip -> 隐藏输入框
    useRemoteStore.setState({
      sessions: [{ id: 'ses-omp-skew', title: 'OMP', engine: 'omp', status: 'awaiting', updatedAt: 1 }] as never,
    });
    const skewCard: PendingApproval = {
      sessionId: 'ses-omp-skew',
      requestId: 'req-skew',
      isQuestion: true,
      dangerous: false,
      title: 'Confirm?',
      createdAt: 1000,
      options: [
        { optionId: 'yes', name: 'Yes', kind: 'allow_once' },
        { optionId: 'no', name: 'No', kind: 'reject_once' },
      ],
    };
    const { host: h2, root: r2 } = await mount(skewCard);
    expect(h2.querySelector('input')).toBeNull();
    r2.unmount();
    h2.remove();

    // RPC 拒收 free_text_not_supported 时：弹 Toast、保留卡片与草稿
    const toastSpy = vi.fn();
    useRemoteStore.setState({ showToast: toastSpy });
    const callSpy = vi
      .spyOn(client, 'call')
      .mockRejectedValueOnce(new RpcError(-32602, 'free_text_not_supported'));
    const freeCard: PendingApproval = {
      sessionId: 'ses-1',
      requestId: 'req-ft-fail',
      isQuestion: true,
      allowFreeText: true,
      dangerous: false,
      title: '请输入回答',
      createdAt: 1000,
      options: [{ optionId: 'A', name: 'A', kind: 'allow_once' }],
    };
    const { host: h3, root: r3 } = await mount(freeCard);
    const input = h3.querySelector('input') as HTMLInputElement;
    expect(input).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, 'my draft answer');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const sendBtn = Array.from(h3.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('发送') || b.textContent?.includes('Send'),
    )!;
    await act(async () => {
      sendBtn.click();
      await delay(10);
    });
    expect(toastSpy).toHaveBeenCalledWith(expect.stringMatching(/不支持自由文本|free-text/i));
    expect(h3.querySelector('input')?.value).toBe('my draft answer');
    callSpy.mockRestore();
    r3.unmount();
    h3.remove();
  });
});

describe('ApprovalCard · Plan 1A 在 Worktree 中实施', () => {
  let host: HTMLDivElement;
  let root: Root | null;

  beforeEach(() => {
    useI18nStore.getState().setLocale('zh');
    host = document.createElement('div');
    document.body.appendChild(host);
    root = null;
  });

  afterEach(async () => {
    if (root) {
      const r = root;
      await act(async () => {
        r.unmount();
      });
      root = null;
    }
    host.remove();
    vi.restoreAllMocks();
  });

  it('planReview 抽屉传入 onImplementInWorktree 时紧贴主按钮下方、次级操作行之上渲染，并响应点击', async () => {
    const onImplementInWorktree = vi.fn();
    const card: PendingApproval = {
      sessionId: 'ses-plan-wt-1',
      requestId: 'req-plan-wt-1',
      isQuestion: false,
      planReview: true,
      dangerous: false,
      title: 'ExitPlanMode',
      body: '## 计划正文\n\n- 步骤 1',
      createdAt: 1000,
      options: [
        { optionId: 'allow_once', name: '允许', kind: 'allow_once' },
        { optionId: 'allow_always', name: '本会话总是允许', kind: 'allow_always' },
        { optionId: 'reject_once', name: '拒绝', kind: 'reject_once' },
      ],
    };

    root = createRoot(host);

    await act(async () => {
      root!.render(
        <ApprovalCard
          card={card}
          dock
          onDone={() => undefined}
          showSession={false}
          onImplementInWorktree={onImplementInWorktree}
        />,
      );
    });

    const buttons = Array.from(host.querySelectorAll('button'));
    const primaryIdx = buttons.findIndex((b) => b.textContent?.includes('批准并执行'));
    const wtIdx = buttons.findIndex((b) => b.textContent?.includes('在 Worktree 中实施'));
    const rejectIdx = buttons.findIndex((b) => b.textContent === '拒绝');
    expect(primaryIdx).toBeGreaterThanOrEqual(0);
    expect(wtIdx).toBe(primaryIdx + 1);
    expect(rejectIdx).toBeGreaterThan(wtIdx);

    const wtBtn = buttons[wtIdx]!;
    expect(wtBtn.className).toContain('w-full');
    expect(wtBtn.className).toContain('rounded-full');

    await act(async () => {
      wtBtn.click();
    });
    expect(onImplementInWorktree).toHaveBeenCalledWith('req-plan-wt-1');
  });

  it('planDocument 卡片支持 onImplementInWorktree，worktreeBusy 时展示 BrandSpinner 并禁用全部动作钮', async () => {
    const onImplementInWorktree = vi.fn();
    const card: PendingApproval = {
      sessionId: 'ses-plan-wt-2',
      requestId: 'req-plan-wt-2',
      isQuestion: false,
      planDocument: true,
      dangerous: false,
      title: 'plan_exit',
      body: '测试方案',
      createdAt: 1000,
      options: [],
    };

    root = createRoot(host);

    await act(async () => {
      root!.render(
        <ApprovalCard
          card={card}
          dock
          onDone={() => undefined}
          onSnooze={() => undefined}
          showSession={false}
          onImplementInWorktree={onImplementInWorktree}
          worktreeBusy
        />,
      );
    });

    const buttons = Array.from(host.querySelectorAll('button'));
    const busyWtBtn = buttons.find((b) => b.textContent?.includes('正在准备隔离区'));
    const primaryBtn = buttons.find((b) => b.textContent?.includes('按此计划实施'));
    const snoozeBtn = host.querySelector<HTMLButtonElement>('button[aria-label*="收起"]');

    expect(busyWtBtn).toBeDefined();
    expect(busyWtBtn?.disabled).toBe(true);
    expect(busyWtBtn?.querySelector('svg[aria-label="loading"]')).not.toBeNull();
    expect(primaryBtn?.disabled).toBe(true);
    expect(snoozeBtn).toBeTruthy();
    expect(snoozeBtn?.disabled).toBe(true);
  });

  it('planReview 卡片在 worktreeBusy 时禁用主按钮、Worktree 钮、次级选项、关闭钮与收起钮，并锁定重审钮', async () => {
    const onImplementInWorktree = vi.fn();
    const card: PendingApproval = {
      sessionId: 'ses-plan-wt-busy',
      requestId: 'req-plan-wt-busy',
      isQuestion: false,
      planReview: true,
      dangerous: false,
      title: 'ExitPlanMode',
      body: '步骤一',
      createdAt: 1000,
      options: [
        { optionId: 'allow_once', name: '允许', kind: 'allow_once' },
        { optionId: 'allow_always', name: '本会话总是允许', kind: 'allow_always' },
        { optionId: 'reject_once', name: '拒绝', kind: 'reject_once' },
      ],
    };

    root = createRoot(host);

    await act(async () => {
      root!.render(
        <ApprovalCard
          card={card}
          dock
          onDone={() => undefined}
          onSnooze={() => undefined}
          onClose={() => undefined}
          showSession={false}
          onImplementInWorktree={onImplementInWorktree}
          worktreeBusy
        />,
      );
    });

    // 输入自由批注以显示重审按钮
    const ta = host.querySelector('textarea')!;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(ta, '再补充回滚方案');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const buttons = Array.from(host.querySelectorAll('button'));
    const primaryBtn = buttons.find((b) => b.textContent?.includes('批准并执行'));
    const busyWtBtn = buttons.find((b) => b.textContent?.includes('正在准备隔离区'));
    const rejectBtn = buttons.find((b) => b.textContent === '拒绝');
    const alwaysBtn = buttons.find((b) => b.textContent === '本会话总是允许');
    const reviewBtn = buttons.find((b) => b.textContent?.includes('根据批注重审方案'));
    const snoozeBtn = host.querySelector<HTMLButtonElement>('button[aria-label*="收起"]');
    const closeBtn = host.querySelector<HTMLButtonElement>('button[aria-label*="关闭"]');

    expect(primaryBtn?.disabled).toBe(true);
    expect(busyWtBtn?.disabled).toBe(true);
    expect(busyWtBtn?.querySelector('svg[aria-label="loading"]')).not.toBeNull();
    expect(rejectBtn?.disabled).toBe(true);
    expect(alwaysBtn?.disabled).toBe(true);
    expect(reviewBtn?.disabled).toBe(true);
    expect(snoozeBtn?.disabled).toBe(true);
    expect(closeBtn?.disabled).toBe(true);
  });

  it('planReviewIntent 卡片同样渲染在 Worktree 中实施按钮并回调 requestId', async () => {
    const onImplementInWorktree = vi.fn();
    const card: PendingApproval = {
      sessionId: 'ses-dsh-plan',
      requestId: 'req-dsh-plan-1',
      isQuestion: true,
      planReviewIntent: true,
      dangerous: false,
      title: 'Plan Review',
      body: 'dsh plan content',
      createdAt: 1000,
      options: [
        { optionId: 'approve', name: '允许', kind: 'allow_once' },
        { optionId: 'reject', name: '拒绝', kind: 'reject_once' },
      ],
    };

    root = createRoot(host);

    await act(async () => {
      root!.render(
        <ApprovalCard
          card={card}
          dock
          onDone={() => undefined}
          showSession={false}
          onImplementInWorktree={onImplementInWorktree}
        />,
      );
    });

    const wtBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('在 Worktree 中实施'));
    expect(wtBtn).toBeDefined();

    await act(async () => {
      wtBtn!.click();
    });
    expect(onImplementInWorktree).toHaveBeenCalledWith('req-dsh-plan-1');
  });

  it('未传 onImplementInWorktree 时不渲染次钮；普通权限审批卡与提问卡绝不渲染该按钮', async () => {
    const onImplementInWorktree = vi.fn();
    root = createRoot(host);

    const permCard: PendingApproval = {
      sessionId: 'ses-perm',
      requestId: 'req-perm-1',
      isQuestion: false,
      dangerous: true,
      title: 'Allow bash?',
      createdAt: 1000,
      options: [
        { optionId: 'allow', name: '允许', kind: 'allow_once' },
        { optionId: 'deny', name: '拒绝', kind: 'reject_once' },
      ],
    };

    await act(async () => {
      root!.render(
        <ApprovalCard
          card={permCard}
          onDone={() => undefined}
          showSession={false}
          onImplementInWorktree={onImplementInWorktree}
        />,
      );
    });
    expect(host.textContent).not.toContain('Worktree');

    const askCard: PendingApproval = {
      sessionId: 'ses-ask',
      requestId: 'req-ask-1',
      isQuestion: true,
      dangerous: false,
      title: 'Pick one',
      createdAt: 1000,
      options: [{ optionId: 'a', name: 'A', kind: 'allow_once' }],
    };

    await act(async () => {
      root!.render(
        <ApprovalCard
          card={askCard}
          onDone={() => undefined}
          showSession={false}
          onImplementInWorktree={onImplementInWorktree}
        />,
      );
    });
    expect(host.textContent).not.toContain('Worktree');

    const planNoCallback: PendingApproval = {
      sessionId: 'ses-plan-no',
      requestId: 'req-plan-no',
      isQuestion: false,
      planReview: true,
      dangerous: false,
      title: 'ExitPlanMode',
      body: 'Plan',
      createdAt: 1000,
      options: [{ optionId: 'allow', name: '允许', kind: 'allow_once' }],
    };

    await act(async () => {
      root!.render(<ApprovalCard card={planNoCallback} dock onDone={() => undefined} showSession={false} />);
    });
    expect(host.textContent).not.toContain('Worktree');
  });
});

describe('QuestionRecordCard 全卡点击热区与已作答禁点守卫', () => {
  it('未作答提问卡：点击卡头、问题正文与「等待回答」行均触发且仅触发一次 onOpen', async () => {
    const onOpen = vi.fn();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <QuestionRecordCard
            msg={{
              kind: 'ask_user',
              id: 'msg-q-open',
              turnId: 2,
              requestId: 'elicitation-1:0',
              question: '请确认下一步处理方式：',
              options: [{ optionId: '1', name: '选项 1', kind: 'allow_once' }],
              createdAt: 1000,
            }}
            onOpen={onOpen}
          />,
        );
      });

      const buttons = Array.from(host.querySelectorAll('button'));
      expect(buttons.length).toBe(2);
      const headerBtn = buttons[0]!;
      const awaitingBtn = buttons[1]!;
      const questionBody = host.querySelector('.max-h-40') as HTMLElement;
      expect(questionBody).toBeTruthy();

      await act(async () => {
        headerBtn.click();
      });
      expect(onOpen).toHaveBeenCalledTimes(1);

      await act(async () => {
        questionBody.click();
      });
      expect(onOpen).toHaveBeenCalledTimes(2);

      // 点击「等待回答」按钮须 stopPropagation，不得冒泡造成二次触发。
      await act(async () => {
        awaitingBtn.click();
      });
      expect(onOpen).toHaveBeenCalledTimes(3);

      // 拖选文字时不误触弹卡。
      const getSelSpy = vi.spyOn(window, 'getSelection').mockReturnValue({
        toString: () => '下一步',
      } as unknown as Selection);
      await act(async () => {
        questionBody.click();
      });
      expect(onOpen).toHaveBeenCalledTimes(3);
      getSelSpy.mockRestore();
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('已作答提问卡：点击卡头或正文均不触发 onOpen', async () => {
    const onOpen = vi.fn();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <QuestionRecordCard
            msg={{
              kind: 'ask_user',
              id: 'msg-q-done',
              turnId: 2,
              requestId: 'elicitation-1:0',
              question: '已完成提问',
              options: [{ optionId: '1', name: '选项 1', kind: 'allow_once' }],
              answeredOptionId: '1',
              createdAt: 1000,
            }}
            onOpen={onOpen}
          />,
        );
      });

      const headerBtn = host.querySelector('button') as HTMLButtonElement;
      const questionBody = host.querySelector('.max-h-40') as HTMLElement;
      await act(async () => {
        headerBtn.click();
        questionBody.click();
      });
      expect(onOpen).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});

describe('ApprovalCard defaultSelected 预选', () => {
  it('多选 defaultSelected 预勾选项直接确认；单选 defaultSelected 带强调高亮', async () => {
    const callSpy = vi.spyOn(client, 'call').mockResolvedValue(undefined as never);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      const multiCard: PendingApproval = {
        sessionId: 'ses-def',
        requestId: 'req-def-m',
        isQuestion: true,
        multiSelect: true,
        defaultSelected: ['b'],
        dangerous: false,
        title: 'Multi default',
        createdAt: 1000,
        options: [
          { optionId: 'a', name: 'Alpha', kind: 'allow_once' },
          { optionId: 'b', name: 'Beta', kind: 'allow_once' },
        ],
      };
      await act(async () => {
        root.render(<ApprovalCard key={multiCard.requestId} card={multiCard} onDone={() => undefined} showSession={false} />);
      });
      const confirmBtn = Array.from(host.querySelectorAll('button')).find(
        (b) => b.textContent?.includes('确定') || b.textContent?.includes('确认') || b.textContent?.includes('Confirm'),
      );
      expect(confirmBtn).toBeDefined();
      expect(confirmBtn!.disabled).toBe(false);
      await act(async () => {
        confirmBtn!.click();
        await delay(10);
      });
      expect(callSpy).toHaveBeenCalledWith('approval.respond', {
        sessionId: 'ses-def',
        requestId: 'req-def-m',
        optionId: ['b'],
      });

      const singleCard: PendingApproval = {
        sessionId: 'ses-def',
        requestId: 'req-def-s',
        isQuestion: true,
        defaultSelected: ['safe'],
        dangerous: false,
        title: 'Single default',
        createdAt: 1000,
        options: [
          { optionId: 'fast', name: 'Fast', kind: 'allow_once' },
          { optionId: 'safe', name: 'Safe', kind: 'allow_once' },
        ],
      };
      await act(async () => {
        root.render(<ApprovalCard key={singleCard.requestId} card={singleCard} onDone={() => undefined} showSession={false} />);
      });
      const safeBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('Safe'));
      expect(safeBtn?.className).toContain('border-accent/60');
    } finally {
      callSpy.mockRestore();
      act(() => root.unmount());
      host.remove();
    }
  });
});
