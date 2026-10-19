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
import type { RemoteMessage, RemoteSkillProposalItem } from '../rpc/protocol';

type ToolCallMsg = Extract<RemoteMessage, { kind: 'tool_call' }>;

const MD = '---\nname: review-loop\ndescription: "Iterate"\n---\n\n## Steps\n\nBODY-MARKER\n';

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

function findButton(el: HTMLElement, text: string): HTMLButtonElement | undefined {
  return buttons(el).find((b) => (b.textContent ?? '').includes(text));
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
  vi.spyOn(client, 'call').mockResolvedValue({
    ok: true,
    targets: [{ target: 'claude', status: 'projected' }],
    alreadySaved: false,
  });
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
    expect(client.call).not.toHaveBeenCalled();
    expect(el.textContent).toContain('确认覆盖 review-loop');

    await click(findButton(el, '确认覆盖 review-loop'));
    expect(client.call).toHaveBeenCalledTimes(1);
  });

  it('赛马/无人值守泳道只读：隐藏保存按钮、显示只读说明、不发请求', async () => {
    const el = await render(msg([item({ kind: 'improvement', target: 'review-loop' })]), { lane: true });
    expect(el.textContent).toContain('赛马泳道只读，不能保存');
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
});
