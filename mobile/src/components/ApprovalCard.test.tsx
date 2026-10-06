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

  it('omp：先 reject + 显式中断旧回合，再带 nonce 补发批注 prompt（忙拒退避）', async () => {
    const callSpy = vi.spyOn(client, 'call').mockResolvedValue(undefined as never);
    const { host, root } = await renderPlan('omp');
    await typeAndSubmit(host);
    expect(callSpy).toHaveBeenCalledWith('approval.respond', expect.objectContaining({
      sessionId: 'ses-p1',
      requestId: 'req-p1',
      optionId: 'reject',
    }));
    // omp 的 Refine plan 是同回合续跑：必须显式中断，否则补发必撞 4009。
    expect(callSpy).toHaveBeenCalledWith('session.cancel', { sessionId: 'ses-p1' }, expect.anything());
    // 补发必须带 nonce（服务端强制校验）且文本含批注。
    expect(callSpy).toHaveBeenCalledWith('session.send', expect.objectContaining({
      sessionId: 'ses-p1',
      text: expect.stringContaining('默认一律保活'),
      nonce: expect.any(String),
    }), expect.anything());
    callSpy.mockRestore();
    root.unmount();
    host.remove();
  });
});

/**
 * 与桌面同构的头部按钮集（2026-10-02 收口）：
 *   ▼ 收起 = 不答复引擎（引擎保持等待，从流内 Waiting 行重开）；
 *   ✕ 取消 = **真发应答**（提问卡专属；审批卡不设，防替用户做沉默的拒绝决定）。
 * 此前手机端只有一个 ✕ 且语义是「收起」，与桌面 ✕「取消」撞形反义。
 */
describe('ApprovalCard 头部按钮集与桌面同构', () => {
  const QUESTION: PendingApproval = {
    sessionId: 'ses-b', requestId: 'req-b', isQuestion: true, dangerous: false,
    title: '选哪个？', createdAt: 1000,
    options: [{ optionId: 'a', name: '方案A', kind: 'allow_once' }, { optionId: 'skip', name: '跳过', kind: 'reject_once' }],
  };
  const APPROVAL: PendingApproval = {
    sessionId: 'ses-a', requestId: 'req-a', isQuestion: false, dangerous: false,
    title: '允许执行？', createdAt: 1000,
    options: [{ optionId: 'allow', name: '允许', kind: 'allow_once' }, { optionId: 'reject', name: '拒绝', kind: 'reject_once' }],
  };
  const SNZ = 'Snooze without answering the engine; it keeps waiting — reopen from the Waiting row in the stream';
  const DIS = 'Dismiss (cancels this question)';

  async function render(card: PendingApproval, props: Record<string, unknown>): Promise<{ host: HTMLElement; root: ReturnType<typeof createRoot> }> {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(<ApprovalCard card={card} onDone={() => undefined} showSession={false} {...props} />);
    });
    return { host, root };
  }

  it('提问卡：▼收起触发 onSnooze（不答复引擎），✕取消触发 onClose（真发应答）', async () => {
    const callSpy = vi.spyOn(client, 'call').mockResolvedValue(undefined as never);
    let snoozed = 0;
    let closed = 0;
    const { host, root } = await render(QUESTION, { onSnooze: () => { snoozed += 1; }, onClose: () => { closed += 1; } });

    const snoozeBtn = host.querySelector(`button[aria-label="${SNZ}"]`);
    const dismissBtn = host.querySelector(`button[aria-label="${DIS}"]`);
    expect(snoozeBtn).toBeTruthy();
    expect(dismissBtn).toBeTruthy();

    await act(async () => { (snoozeBtn as HTMLButtonElement).click(); });
    expect(snoozed, '收起不得发任何应答').toBe(1);
    expect(closed).toBe(0);
    expect(callSpy, '收起是纯 UI 动作，绝不调 approval.respond').not.toHaveBeenCalled();

    await act(async () => { (dismissBtn as HTMLButtonElement).click(); });
    expect(closed).toBe(1);

    callSpy.mockRestore();
    root.unmount();
    host.remove();
  });

  it('审批卡：只有收起，**不得**渲染取消（桌面同规）', async () => {
    const { host, root } = await render(APPROVAL, { onSnooze: () => undefined, onClose: () => undefined });
    expect(host.querySelector(`button[aria-label="${SNZ}"]`)).toBeTruthy();
    expect(host.querySelector(`button[aria-label="${DIS}"]`), '审批卡出现取消 = 能替用户做沉默的拒绝决定').toBeNull();
    root.unmount();
    host.remove();
  });

  it('planDocument（opencode plan_exit）：只有收起，不渲染取消（桌面该卡只有「按此计划实施」）', async () => {
    const plan: PendingApproval = {
      sessionId: 'ses-p', requestId: 'req-p', isQuestion: true, planDocument: true,
      dangerous: false, title: '计划评审', body: '计划正文', createdAt: 1000,
      options: [{ optionId: 'Yes', name: '按此计划实施', kind: 'allow_once' }],
    };
    const { host, root } = await render(plan, { dock: true, onSnooze: () => undefined, onClose: () => undefined });
    expect(host.querySelector(`button[aria-label="${SNZ}"]`)).toBeTruthy();
    expect(host.querySelector(`button[aria-label="${DIS}"]`)).toBeNull();
    root.unmount();
    host.remove();
  });
});
