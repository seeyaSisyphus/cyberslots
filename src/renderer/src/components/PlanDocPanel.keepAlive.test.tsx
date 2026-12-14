// @vitest-environment jsdom
/**
 * 对抗单测：PlanDocPanel 稳定 (sessionId, previewMsgId) 内存保活、正文字段突变重锚定与 'stale' 降级、
 * 以及异步派发 planGen / 会话切换竞争拦截。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppSettings, SessionMeta } from '@shared/types';
import { translate } from '../i18n';
import { useChatStore } from '../store/chatStore';
import {
  disposeRightPanelSession,
  getOrCreatePlanDocMemory,
  isSessionMemoryDeleted,
  peekPlanDocMemory,
  resetAllRightPanelMemoryForTest,
} from '../store/rightPanelMemoryStore';
import { annotationCache, forgetPlanAnnotationsForSession } from '@shared/planAnnotation';
import PlanDocPanel from './PlanDocPanel';

const SA = 's-plan-a';
const SB = 's-plan-b';
const roots: Root[] = [];

function makeMeta(id: string, over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    engine: 'claude',
    id,
    title: id,
    cwd: '/repo',
    chatMode: 'work',
    modelId: 'sonnet',
    permissionMode: 'default',
    planMode: true,
    status: 'idle',
    createdAt: 1000,
    updatedAt: 1000,
    pinned: false,
    ...over,
  };
}

async function flushUi(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });
}

describe('PlanDocPanel 纯内存保活与重锚定对抗测试', () => {
  const initial = useChatStore.getState();
  const origRangeRect = Range.prototype.getBoundingClientRect;

  beforeEach(() => {
    resetAllRightPanelMemoryForTest();
    forgetPlanAnnotationsForSession(SA);
    forgetPlanAnnotationsForSession(SB);
    localStorage.clear();
    sessionStorage.clear();
    Range.prototype.getBoundingClientRect = () =>
      ({ top: 100, left: 100, right: 200, bottom: 120, width: 100, height: 20, x: 100, y: 100, toJSON: () => ({}) }) as DOMRect;
    useChatStore.setState({
      settings: { language: 'zh' } as AppSettings,
      sessions: [makeMeta(SA), makeMeta(SB)],
      activeSessionId: SA,
      planPreview: { [SA]: 'msg-1', [SB]: 'msg-2' },
      sending: {},
      dispatching: {},
      undoing: {},
    });
  });

  afterEach(async () => {
    for (const r of roots.splice(0)) {
      await act(async () => {
        r.unmount();
      });
    }
    document.body.innerHTML = '';
    Range.prototype.getBoundingClientRect = origRangeRect;
    resetAllRightPanelMemoryForTest();
    forgetPlanAnnotationsForSession(SA);
    forgetPlanAnnotationsForSession(SB);
    useChatStore.setState({
      settings: initial.settings,
      sessions: initial.sessions,
      activeSessionId: initial.activeSessionId,
      planPreview: initial.planPreview,
      sending: initial.sending,
      dispatching: initial.dispatching,
      undoing: initial.undoing,
      deliverOrQueuePrompt: initial.deliverOrQueuePrompt,
      sendPromptTo: initial.sendPromptTo,
      setPlanMode: initial.setPlanMode,
    });
    vi.restoreAllMocks();
  });

  it('按 (sessionId, previewMsgId) 跨切会话/卸载保留批注、footInput 与 scrollTop，且零写入 WebStorage', async () => {
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    const planTextA = '# 计划 A\n\n第一段：实现内存中心。\n\n第二段：补充异步代次校验。';
    const planTextB = '# 计划 B\n\n独立分支内容。';

    await act(async () => {
      root.render(<PlanDocPanel sessionId={SA} text={planTextA} width={520} onClose={() => undefined} />);
    });
    await flushUi();

    const scrollEl = host.querySelector<HTMLElement>('.overflow-y-auto');
    expect(scrollEl).toBeTruthy();
    await act(async () => {
      scrollEl!.scrollTop = 145;
      scrollEl!.dispatchEvent(new Event('scroll'));
    });

    const input = host.querySelector<HTMLTextAreaElement>(`textarea[placeholder="${translate('planAnnotatePlaceholder')}"]`);
    expect(input).toBeTruthy();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(input, '记得处理边界情况');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(peekPlanDocMemory(SA, 'msg-1')?.footInput).toBe('记得处理边界情况');
    expect(peekPlanDocMemory(SA, 'msg-1')?.scrollTop).toBe(145);

    // 切到会话 B：零串台
    await act(async () => {
      root.render(<PlanDocPanel sessionId={SB} text={planTextB} width={520} onClose={() => undefined} />);
    });
    await flushUi();
    const inputB = host.querySelector<HTMLTextAreaElement>(`textarea[placeholder="${translate('planAnnotatePlaceholder')}"]`);
    expect(inputB?.value).toBe('');

    // 切回会话 A（先卸载再重挂）：footInput 与 scrollTop 仍原样恢复
    await act(async () => {
      root.unmount();
    });
    roots.length = 0;
    const host2 = document.createElement('div');
    document.body.appendChild(host2);
    const root2 = createRoot(host2);
    roots.push(root2);
    await act(async () => {
      root2.render(<PlanDocPanel sessionId={SA} text={planTextA} width={520} onClose={() => undefined} />);
    });
    await flushUi();

    const restoredInput = host2.querySelector<HTMLTextAreaElement>(`textarea[placeholder="${translate('planAnnotatePlaceholder')}"]`);
    expect(restoredInput?.value).toBe('记得处理边界情况');
    expect(host2.querySelector<HTMLElement>('.overflow-y-auto')?.scrollTop).toBe(145);
    expect(setItemSpy).not.toHaveBeenCalled();
  });

  it('同 previewMsgId 正文突变：匹配项保活 anchored、消失引用降级 stale 并展示标签不丢失', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    const v1 = '# 架构方案\n\n步骤一：保留滚动快照。\n\n步骤二：删掉旧的临时字段。\n\n步骤三：校验终端恢复。';
    await act(async () => {
      root.render(<PlanDocPanel sessionId={SA} text={v1} width={520} onClose={() => undefined} />);
    });
    await flushUi();

    // 在文本选区添加两条批注（一条引用保留文字，一条引用即将被删文字）
    const paragraphs = [...host.querySelectorAll('.md-body p')];
    expect(paragraphs.length).toBeGreaterThanOrEqual(2);
    const selectAndSave = async (textNode: Node, start: number, end: number, comment: string): Promise<void> => {
      const range = document.createRange();
      range.setStart(textNode, start);
      range.setEnd(textNode, end);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      const mdBody = host.querySelector('.md-body')!;
      await act(async () => {
        mdBody.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: 100, clientY: 100 }));
      });
      const popInput = host.querySelector<HTMLTextAreaElement>('[data-annotation-popup] textarea');
      expect(popInput).toBeTruthy();
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
        setter.call(popInput, comment);
        popInput!.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        popInput!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      });
    };

    const p1Text = paragraphs[0]?.firstChild;
    const p2Text = paragraphs[1]?.firstChild;
    if (!p1Text || !p2Text) throw new Error('Expected paragraph text nodes');
    await selectAndSave(p1Text, 0, (p1Text.textContent ?? '').length, '滚动保持很关键');
    await selectAndSave(p2Text, 0, (p2Text.textContent ?? '').length, '这段会被修改');

    // 正文被更新（同 msg-1）：步骤二被改写导致第二条批注原文消失
    const v2 = '# 架构方案\n\n前面新增导语。\n\n步骤一：保留滚动快照。\n\n步骤二：改为直接清理缓存。\n\n步骤三：校验终端恢复。';
    await act(async () => {
      root.render(<PlanDocPanel sessionId={SA} text={v2} width={520} onClose={() => undefined} />);
    });
    await flushUi();

    // 两条批注均保留（总数 = 2）：消失原文的批注转成 stale pill 展现；仍锚定项点击高亮图标仍可打开编辑弹窗还原注释内容
    expect(host.textContent).toContain(`${translate('planReviewAnnotations')} (2)`);
    expect(host.textContent).toContain('这段会被修改');
    expect(host.textContent).toContain('步骤二：删掉旧的临时字段。');
    const pinBtn = host.querySelector<HTMLButtonElement>('button[title]') ?? [...host.querySelectorAll('button')].find((b) => b.textContent === '1');
    if (pinBtn) {
      await act(async () => {
        pinBtn.click();
      });
      expect(host.querySelector<HTMLTextAreaElement>('[data-annotation-popup] textarea')?.value).toBe('滚动保持很关键');
    }
  });

  it('点击发送批注或执行期间删除/切换会话，晚归异步结果不会误清他人内存', async () => {
    let resolveSend!: () => void;
    const sendSpy = vi.fn(
      () =>
        new Promise<void>((res) => {
          resolveSend = res;
        }),
    );
    const setPlanMode = vi.fn(async () => undefined);
    useChatStore.setState({
      sendPromptTo: sendSpy as never,
      setPlanMode: setPlanMode as never,
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(<PlanDocPanel sessionId={SA} text="# Plan" width={520} onClose={() => undefined} />);
    });
    await flushUi();

    const input = host.querySelector<HTMLTextAreaElement>(`textarea[placeholder="${translate('planAnnotatePlaceholder')}"]`)!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(input, '补充意见');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const reviewBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes(translate('planReviewAnnotations')),
    );
    expect(reviewBtn).toBeTruthy();

    await act(async () => {
      reviewBtn!.click();
    });
    // 异步在途时删除 SA（写入 tombstone）
    disposeRightPanelSession(SA, { tombstone: true });
    await act(async () => {
      resolveSend();
      await Promise.resolve();
    });

    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(isSessionMemoryDeleted(SA)).toBe(true);
    expect(peekPlanDocMemory(SA, 'msg-1')).toBeNull();
  });

  it('同会话切 previewMsgId (msg-1 -> msg-2) 不串写入新键、重审在途新输入不被成功/失败抹掉、恢复 popup 不抢焦点', async () => {
    const planA = '# Plan A\n\n保持消息 A 批注不串入消息 B。';
    const planB = '# Plan B\n\n这是完全独立的第二个计划。';
    annotationCache.set(`${SA}\0msg-1`, [
      { id: 'ann-a1', selectedText: '保持消息 A 批注不串入消息 B。', comment: 'A 的批注', status: 'anchored' },
    ]);
    // 预设一个恢复态 popupDraft，验证恢复挂载时不从外部输入框抢焦点
    const pm = getOrCreatePlanDocMemory(SA, 'msg-1')!;
    pm.annotationPopupDraft = { top: 40, left: 40, selectedText: '保持消息', inputValue: '草稿中' };

    const extInput = document.createElement('input');
    document.body.appendChild(extInput);
    extInput.focus();

    useChatStore.setState({
      sessions: [makeMeta(SA)],
      ui: {
        [SA]: {
          messages: [
            { id: 'msg-1', kind: 'text', text: planA },
            { id: 'msg-2', kind: 'text', text: planB },
          ] as never,
          draft: '',
          loading: false,
          hydrated: true,
          models: { current: 'sonnet', available: [] },
        } as never,
      },
      planPreview: { [SA]: 'msg-1' },
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(<PlanDocPanel sessionId={SA} text={planA} width={520} onClose={() => undefined} />);
    });
    await flushUi();

    // P1-7：恢复的 popupDraft 存在时，外部焦点不被抢走
    expect(document.activeElement).toBe(extInput);

    // P1-2：同一挂载内切到 msg-2（模拟同会话切预览消息）→ msg-2 绝不混入 msg-1 的批注
    await act(async () => {
      useChatStore.setState({ planPreview: { [SA]: 'msg-2' } });
      root.render(<PlanDocPanel sessionId={SA} text={planB} width={520} onClose={() => undefined} />);
    });
    await flushUi();
    expect(annotationCache.get(`${SA}\0msg-2`)).toBeUndefined();
    expect(annotationCache.get(`${SA}\0msg-1`)?.map((x) => x.comment)).toEqual(['A 的批注']);
    expect(host.textContent).not.toContain('A 的批注');

    // P1-3：切回 msg-1，点击发送重审 → 在途期用户改写 footInput 与新增批注 → 先试失败不回滚，再试成功仅清已提交项
    await act(async () => {
      useChatStore.setState({ planPreview: { [SA]: 'msg-1' } });
      root.render(<PlanDocPanel sessionId={SA} text={planA} width={520} onClose={() => undefined} />);
    });
    await flushUi();

    let rejectFirst!: (err: Error) => void;
    let resolveSecond!: () => void;
    let call = 0;
    const sendSpy = vi.fn(() => {
      call += 1;
      if (call === 1) {
        return new Promise<void>((_res, rej) => {
          rejectFirst = rej;
        });
      }
      return new Promise<void>((res) => {
        resolveSecond = res;
      });
    });
    useChatStore.setState({ sendPromptTo: sendSpy as never });

    const footArea = host.querySelector<HTMLTextAreaElement>(`textarea[placeholder="${translate('planAnnotatePlaceholder')}"]`)!;
    const setVal = (el: HTMLTextAreaElement, v: string): void => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, v);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    await act(async () => {
      setVal(footArea, '初版总意见');
    });
    const reviewBtn = () =>
      [...host.querySelectorAll('button')].find((b) => b.textContent?.includes(translate('planReviewAnnotations')))!;
    await act(async () => {
      reviewBtn().click();
    });
    // 在途期间补充新总意见并新增第二条批注
    await act(async () => {
      setVal(footArea, '在途补充的新意见');
      annotationCache.set(`${SA}\0msg-1`, [
        ...annotationCache.get(`${SA}\0msg-1`)!,
        { id: 'ann-midflight', selectedText: '', comment: '在途新增批注', status: 'anchored' },
      ]);
    });
    // 失败回调：保留用户最新在途输入，不回退到旧值
    await act(async () => {
      rejectFirst(new Error('network fail'));
      await Promise.resolve();
    });
    await flushUi();
    expect(footArea.value).toBe('在途补充的新意见');

    // 重新提交（此时包含 '在途补充的新意见'）；在途期间再改成 '第二次在途保留意见'
    await act(async () => {
      reviewBtn().click();
    });
    await act(async () => {
      setVal(footArea, '第二次在途保留意见');
    });
    await act(async () => {
      resolveSecond();
      await Promise.resolve();
    });
    await flushUi();
    // 成功仅清匹配旧提交：新输入 '第二次在途保留意见' 与在途未提交批注 'ann-midflight' 均保留
    expect(footArea.value).toBe('第二次在途保留意见');
    expect(annotationCache.get(`${SA}\0msg-1`)?.some((x) => x.id === 'ann-midflight')).toBe(true);
    expect(annotationCache.get(`${SA}\0msg-1`)?.some((x) => x.id === 'ann-a1')).toBe(false);
  });

  it('已提交批注在重审在途被二次打开编辑（未保存或已保存新内容），成功后新编辑与 popupDraft 必须保留', async () => {
    const planDoc = '# Plan Edit In-Flight\n\n- 当前保留条目\n- 未修改条目';
    annotationCache.set(`${SA}\0msg-1`, [
      { id: 'ann-edit', selectedText: '已被改写的旧条目A', comment: '旧意见', status: 'stale' },
      { id: 'ann-untouched', selectedText: '未修改条目', comment: '未改意见', status: 'anchored' },
      { id: 'ann-save-mid', selectedText: '已被改写的旧条目B', comment: '初稿V1', status: 'stale' },
    ]);

    let resolveReview!: () => void;
    const sendSpy = vi.fn(
      () =>
        new Promise<void>((res) => {
          resolveReview = res;
        }),
    );
    useChatStore.setState({
      sessions: [makeMeta(SA)],
      ui: {
        [SA]: {
          messages: [{ id: 'msg-1', kind: 'text', text: planDoc }] as never,
          draft: '',
          loading: false,
          hydrated: true,
          models: { current: 'sonnet', available: [] },
        } as never,
      },
      planPreview: { [SA]: 'msg-1' },
      sendPromptTo: sendSpy as never,
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(<PlanDocPanel sessionId={SA} text={planDoc} width={520} onClose={() => undefined} />);
    });
    await flushUi();

    const setVal = (el: HTMLTextAreaElement, v: string): void => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, v);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };

    const reviewBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes(translate('planReviewAnnotations')),
    )!;
    await act(async () => {
      reviewBtn.click();
    });

    // 在途先改并保存 ann-save-mid → '初稿V2'
    const staleSaveMidBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('初稿V1'),
    )!;
    await act(async () => {
      staleSaveMidBtn.click();
    });
    const popupBox1 = host.querySelector<HTMLElement>('[data-annotation-popup]')!;
    const popupTextarea1 = popupBox1.querySelector<HTMLTextAreaElement>('textarea')!;
    await act(async () => {
      setVal(popupTextarea1, '初稿V2');
    });
    const confirmBtn1 = [...popupBox1.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === translate('planConfirm'),
    )!;
    await act(async () => {
      confirmBtn1.click();
    });

    // 再打开已提交过的 ann-edit 并输入新内容，但在途期间尚未点击保存
    const staleEditBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('旧意见'),
    )!;
    await act(async () => {
      staleEditBtn.click();
    });
    const popupBox2 = host.querySelector<HTMLElement>('[data-annotation-popup]')!;
    const popupTextarea2 = popupBox2.querySelector<HTMLTextAreaElement>('textarea')!;
    await act(async () => {
      setVal(popupTextarea2, '补充后的新意见');
    });

    // 重审成功返回
    await act(async () => {
      resolveReview();
      await Promise.resolve();
    });
    await flushUi();

    // 未改动的 ann-untouched 应清除；已保存新意见的 ann-save-mid 与编辑态中的 ann-edit + popupDraft 必须全部保留
    const afterList = annotationCache.get(`${SA}\0msg-1`) ?? [];
    expect(afterList.some((x) => x.id === 'ann-untouched')).toBe(false);
    expect(afterList.find((x) => x.id === 'ann-save-mid')?.comment).toBe('初稿V2');
    expect(afterList.some((x) => x.id === 'ann-edit')).toBe(true);
    const livePopupTextarea = host.querySelector<HTMLTextAreaElement>('[data-annotation-popup] textarea');
    expect(livePopupTextarea).toBeTruthy();
    expect(livePopupTextarea?.value).toBe('补充后的新意见');
    expect(peekPlanDocMemory(SA, 'msg-1')?.annotationPopupDraft).toMatchObject({
      editingId: 'ann-edit',
      inputValue: '补充后的新意见',
    });

    // 最后点击保存，确认仍能写回原 ann-edit
    const livePopup = host.querySelector<HTMLElement>('[data-annotation-popup]')!;
    const confirmBtn2 = [...livePopup.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === translate('planConfirm'),
    )!;
    await act(async () => {
      confirmBtn2.click();
    });
    await flushUi();
    expect(annotationCache.get(`${SA}\0msg-1`)?.find((x) => x.id === 'ann-edit')?.comment).toBe('补充后的新意见');
  });
});
