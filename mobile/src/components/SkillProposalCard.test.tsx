/**
 * @vitest-environment jsdom
 *
 * 移动端技能提案卡（Claude ProposeSkills）审核闭环：
 *   · 列表渲染 name/kind/description，保存走权威 RPC（只传 messageId + index）；
 *   · improvement 两击确认（第一击只进入待确认态，不发请求）；
 *   · 赛马/无人值守泳道只读：隐藏保存按钮、显示中性说明、绝不发保存请求；
 *   · `skillMdDeferred`：展开详情时经 messageBody 取回完整 SKILL.md 再渲染。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useI18nStore } from '../i18n';
import { client, useRemoteStore } from '../store/remoteStore';
import { MessageBodyFetcherContext, SessionIdContext } from './sessionScope';
import { SkillProposalCard } from './SkillProposalCard';
import type { RemoteMessage, RemoteSkillProposalItem, RemoteSkillProposalStatusResult } from '../rpc/protocol';

type ToolCallMsg = Extract<RemoteMessage, { kind: 'tool_call' }>;

const MD = '---\nname: review-loop\ndescription: "Iterate"\n---\n\n## Steps\n\nBODY-MARKER\n';
const READY_HASH = 'a'.repeat(64);

function statusResult(
  state: 'ready' | 'saved' | 'drifted' | 'conflict' | 'unsupported' | 'unknown',
  extra: Record<string, unknown> = {},
): RemoteSkillProposalStatusResult {
  const target = { kind: 'managed' as const, name: 'review-loop' };
  const base = { index: 0, target, currentHash: READY_HASH, ...extra };
  const items = (() => {
    switch (state) {
      case 'saved':
        return [{ ...base, state: 'saved', savedAt: 1 }];
      case 'drifted':
        return [{ ...base, state: 'drifted', savedAt: 1, reason: 'content-changed' }];
      case 'conflict':
        return [{ index: 0, state: 'conflict', code: 'conflict-name', message: '同名技能已存在', ...extra }];
      case 'unsupported':
        return [{ index: 0, state: 'unsupported', reason: 'manager-off', message: '技能管理器已关闭', ...extra }];
      case 'unknown':
        return [{ index: 0, state: 'unknown', message: '无法确认保存状态', ...extra }];
      default:
        return [{ ...base, state: 'ready' }];
    }
  })();
  return { ok: true, items } as RemoteSkillProposalStatusResult;
}

const item = (overrides: Partial<RemoteSkillProposalItem> = {}): RemoteSkillProposalItem => ({
  name: 'review-loop',
  kind: 'new',
  description: 'Iterate until clean',
  ...overrides,
});

const msg = (items: RemoteSkillProposalItem[], extra: Partial<ToolCallMsg> = {}): ToolCallMsg =>
  ({
    kind: 'tool_call',
    id: 'm-skill',
    turnId: 1,
    title: 'propose_skills',
    toolKind: 'skill_proposal',
    status: 'completed',
    createdAt: 1,
    skillProposals: { items },
    ...extra,
  }) as ToolCallMsg;

let host: HTMLDivElement;
let root: Root;

async function render(m: ToolCallMsg, opts: { lane?: boolean } = {}): Promise<HTMLElement> {
  const tree = (
    <SessionIdContext.Provider value="s-1">
      {opts.lane ? (
        <MessageBodyFetcherContext.Provider value={async () => true}>
          <SkillProposalCard msg={m} />
        </MessageBodyFetcherContext.Provider>
      ) : (
        <SkillProposalCard msg={m} />
      )}
    </SessionIdContext.Provider>
  );
  await act(async () => {
    root.render(tree);
  });
  return host;
}

function buttons(el: HTMLElement): HTMLButtonElement[] {
  return Array.from(el.querySelectorAll('button')) as HTMLButtonElement[];
}

function saveCalls(): unknown[][] {
  return vi.mocked(client.call).mock.calls.filter(([method]) => method === 'skill.proposalSave') as unknown[][];
}

function mockStatus(state: 'ready' | 'saved' | 'drifted' | 'conflict' | 'unsupported' | 'unknown'): void {
  vi.mocked(client.call).mockImplementation(((method: string) => {
    if (method === 'skill.proposalStatus') return Promise.resolve(statusResult(state));
    return Promise.resolve({
      ok: true,
      targets: [{ target: 'claude', status: 'projected' }],
      alreadySaved: false,
    });
  }) as never);
}

function findButton(el: HTMLElement, text: string): HTMLButtonElement | undefined {
  // 卡头折叠按钮的 textContent 也包含状态 chip（如「待保存」「已保存」），
  // 这里排除 aria-expanded 的卡头按钮，只找行内/详情里的动作按钮。
  return buttons(el).find((b) => !b.hasAttribute('aria-expanded') && (b.textContent ?? '').includes(text));
}

async function click(button: HTMLButtonElement | undefined): Promise<void> {
  if (!button) throw new Error('button not found');
  await act(async () => {
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

beforeEach(() => {
  // jsdom 的 navigator.language 是 en-US；本仓库移动端测试统一钉中文断言。
  useI18nStore.setState({ locale: 'zh' });
  useRemoteStore.setState({ messageBodies: {}, showToast: vi.fn() } as never);
  vi.spyOn(client, 'call').mockImplementation(((method: string) => {
    if (method === 'skill.proposalStatus') return Promise.resolve(statusResult('ready'));
    return Promise.resolve({
      ok: true,
      targets: [{ target: 'claude', status: 'projected' }],
      alreadySaved: false,
    });
  }) as never);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

describe('SkillProposalCard（移动端）', () => {
  it('重启兜底提案卡显示状态未知，不再显示加载中', async () => {
    const el = await render(msg([], { status: 'in_progress', bgFallbackSettled: true }));
    expect(el.textContent).toContain('状态未知');
    expect(el.textContent).not.toContain('正在生成提案');
    expect(el.querySelector('svg[aria-label="loading"]')).toBeNull();
  });

  it('列表渲染提案，保存只传定位信息（messageId + index）', async () => {
    const el = await render(msg([item()]));
    expect(el.textContent).toContain('技能提案');
    expect(el.textContent).toContain('review-loop');
    expect(el.textContent).toContain('Iterate until clean');

    await click(findButton(el, '保存'));
    expect(client.call).toHaveBeenCalledWith(
      'skill.proposalSave',
      { sessionId: 's-1', messageId: 'm-skill', index: 0, targets: ['claude'] },
      120_000,
    );
    expect(el.textContent).toContain('已保存');
  });

  it('improvement 两击确认：第一击不发请求，第二击才保存', async () => {
    const el = await render(msg([item({ kind: 'improvement', target: 'review-loop' })]));
    const first = findButton(el, '覆盖 review-loop');
    expect(first).toBeTruthy();
    await click(first);
    expect(saveCalls()).toHaveLength(0);
    expect(el.textContent).toContain('确认覆盖 review-loop');

    await click(findButton(el, '确认覆盖 review-loop'));
    expect(saveCalls()).toHaveLength(1);
  });

  it('赛马/无人值守泳道只读：隐藏保存按钮、显示只读说明、不发请求', async () => {
    const el = await render(msg([item({ kind: 'improvement', target: 'review-loop' })]), { lane: true });
    expect(el.textContent).toContain('赛马泳道只读，不能保存');
    expect(el.textContent).not.toContain('待保存');
    expect(findButton(el, '保存')).toBeUndefined();
    expect(findButton(el, '覆盖')).toBeUndefined();
    expect(client.call).not.toHaveBeenCalled();
  });

  it('终态失败时禁用保存', async () => {
    const el = await render(msg([item()], { status: 'failed' }));
    const save = findButton(el, '保存');
    expect(save?.disabled).toBe(true);
    expect(el.textContent).toContain('提案工具执行失败');
    expect(el.textContent).toContain('工具尚未成功完成，暂不能保存');
    expect(el.textContent).not.toContain('待保存');
  });

  it('skillMdDeferred：展开详情时经 messageBody 取回完整 SKILL.md', async () => {
    vi.spyOn(useRemoteStore.getState(), 'loadMessageBody').mockImplementation(async (sessionId, messageId) => {
      useRemoteStore.setState({
        messageBodies: {
          [`${sessionId}:${messageId}`]: {
            skillProposals: { items: [{ name: 'review-loop', kind: 'new', description: 'Iterate until clean', skillMd: MD }] },
          },
        },
      } as never);
      return true;
    });
    const el = await render(msg([item({ skillMdDeferred: true })]));

    await click(findButton(el, '预览'));
    // 等按需取回落地（真实 store 写入 → 卡片重渲染）。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(useRemoteStore.getState().loadMessageBody).toHaveBeenCalledWith('s-1', 'm-skill');
    // 详情 Sheet portal 到 document.body：正文断言必须查 body，而不是卡片的宿主节点。
    expect(document.body.textContent).toContain('BODY-MARKER');
  });

  it('挂载即 saved：显示已保存且禁用，点击不发保存请求', async () => {
    mockStatus('saved');
    const el = await render(msg([item({ kind: 'improvement', target: 'review-loop' })]));
    const saved = findButton(el, '已保存');
    expect(saved?.disabled).toBe(true);
    await click(saved);
    expect(saveCalls()).toHaveLength(0);
    expect(el.textContent).toContain('已写入');
  });

  it('卸载后重挂载仍 saved（主进程状态查询，不靠组件内集合）', async () => {
    mockStatus('saved');
    const first = await render(msg([item({ kind: 'improvement', target: 'review-loop' })]));
    expect(findButton(first, '已保存')?.disabled).toBe(true);

    await act(async () => root.unmount());
    host.remove();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    const second = await render(msg([item({ kind: 'improvement', target: 'review-loop' })]));
    expect(findButton(second, '已保存')?.disabled).toBe(true);
  });

  it('drifted：两击重新覆盖并带 expectedHash', async () => {
    mockStatus('drifted');
    const el = await render(msg([item({ kind: 'improvement', target: 'review-loop' })]));
    expect(el.textContent).toContain('保存后目标已被修改');
    await click(findButton(el, '重新覆盖 review-loop'));
    expect(saveCalls()).toHaveLength(0);
    expect(el.textContent).toContain('确认覆盖 review-loop');
    await click(findButton(el, '确认覆盖 review-loop'));
    expect(saveCalls()).toHaveLength(1);
    expect(saveCalls()[0]![1]).toMatchObject({ expectedHash: READY_HASH });
    expect(el.textContent).toContain('已保存');
  });

  it('状态查询失败 → 禁用 + 无法确认，绝不默认可覆盖', async () => {
    vi.mocked(client.call).mockImplementation(((method: string) => {
      if (method === 'skill.proposalStatus') return Promise.reject(new Error('rpc down'));
      return Promise.resolve({ ok: true, targets: [], alreadySaved: false });
    }) as never);
    const el = await render(msg([item({ kind: 'improvement', target: 'review-loop' })]));
    expect(el.textContent).toContain('无法确认保存状态');
    expect(findButton(el, '保存')?.disabled).toBe(true);
  });

  it('工具完成时自动重查（msg.status 翻转，不重挂载）', async () => {
    const el = await render(msg([item()], { status: 'in_progress' }));
    expect(saveCalls()).toHaveLength(0);
    await act(async () => {
      root.render(
        <SessionIdContext.Provider value="s-1">
          <SkillProposalCard msg={msg([item()])} />
        </SessionIdContext.Provider>,
      );
      await Promise.resolve();
    });
    expect(findButton(el, '保存')?.disabled).toBe(false);
  });

  it('manager-off 显示「不可保存」而不是「待保存」', async () => {
    mockStatus('unsupported');
    const el = await render(msg([item()]));
    expect(el.textContent).toContain('技能管理器已关闭');
    expect(el.textContent).toContain('不可保存');
    expect(el.textContent).not.toContain('待保存');
  });

  it('查询失败显示「状态未知」而不是「待保存」', async () => {
    vi.mocked(client.call).mockImplementation(((method: string) => {
      if (method === 'skill.proposalStatus') return Promise.reject(new Error('rpc down'));
      return Promise.resolve({ ok: true, targets: [], alreadySaved: false });
    }) as never);
    const el = await render(msg([item()]));
    expect(el.textContent).toContain('状态未知');
    expect(el.textContent).not.toContain('待保存');
  });

  it('手动重新检查会再次查询主进程', async () => {
    const statusCalls = (): unknown[][] =>
      vi.mocked(client.call).mock.calls.filter(([method]) => method === 'skill.proposalStatus') as unknown[][];
    const el = await render(msg([item()]));
    expect(statusCalls()).toHaveLength(1);
    const recheck = el.querySelector('[aria-label="重新检查"]') as HTMLButtonElement | null;
    expect(recheck).toBeTruthy();
    await click(recheck ?? undefined);
    expect(statusCalls()).toHaveLength(2);
  });
});
