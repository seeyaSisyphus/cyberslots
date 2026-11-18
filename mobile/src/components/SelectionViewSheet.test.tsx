/**
 * @vitest-environment jsdom
 *
 * SelectionViewSheet 选区/批注快照查看抽屉测试：
 *  - 打开时经 session.selectionSnapshot 按需拉取快照（携带 messageId/selectionId）；
 *  - 代码选区：行号列从 startLine 起编、快照正文渲染、复制内容为快照原文；
 *  - 批注：渲染 <browser-annotation> 结构化块；
 *  - 快照超 MAX_SELECTION_CHARS 时显示截断警示。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SelectionViewSheet, type SelectionViewTarget } from './SelectionViewSheet';
import { client } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import { MAX_SELECTION_CHARS } from '@shared/selectionChips';

const baseTarget: SelectionViewTarget = {
  messageId: 'msg-1',
  ref: { id: 's1', kind: 'code', marker: 'main.ts#L10-11(D:/p/main.ts)', name: 'main.ts', rangeLabel: '#L10-11', path: 'D:/p/main.ts' },
};

async function renderSheet(target: SelectionViewTarget): Promise<{ host: HTMLDivElement; cleanup: () => Promise<void> }> {
  useI18nStore.setState({ locale: 'zh' });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(<SelectionViewSheet open onClose={() => {}} sessionId="sess-1" target={target} />);
  });
  // 等快照拉取落地
  await act(async () => {
    await Promise.resolve();
  });
  return {
    host,
    cleanup: async () => {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    },
  };
}

describe('SelectionViewSheet', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('代码选区：按需拉取快照并渲染行号与正文', async () => {
    const callSpy = vi.spyOn(client, 'call').mockResolvedValue({
      selection: { id: 's1', path: 'D:/p/main.ts', fileName: 'main.ts', ext: 'ts', startLine: 10, endLine: 11, text: 'const a = 1;\nconst b = 2;' },
    });
    const { host, cleanup } = await renderSheet(baseTarget);

    expect(callSpy).toHaveBeenCalledWith(
      'session.selectionSnapshot',
      { sessionId: 'sess-1', messageId: 'msg-1', selectionId: 's1' },
      30_000,
    );
    expect(host.textContent).toContain('main.ts');
    expect(host.textContent).toContain('const a = 1;');
    // 行号列 10 / 11
    expect(host.textContent).toContain('10');
    expect(host.textContent).toContain('11');
    // 未超上限无截断警示
    expect(host.textContent).not.toContain('发送时已按前 2000 字符截断');

    await cleanup();
  });

  it('批注：渲染结构化定位块（Request/Target/Page）', async () => {
    vi.spyOn(client, 'call').mockResolvedValue({
      selection: { id: 's3', kind: 'annotation', instruction: '改这个按钮', url: 'https://a.b/c', selector: '#btn' },
    });
    const { host, cleanup } = await renderSheet({
      messageId: 'msg-2',
      ref: { id: 's3', kind: 'annotation', marker: '页面批注：改这个按钮(https://a.b/c)', name: '页面批注：改这个按钮', path: 'https://a.b/c' },
    });

    expect(host.textContent).toContain('<browser-annotation>');
    expect(host.textContent).toContain('Request: 改这个按钮');
    expect(host.textContent).toContain('Target: #btn');
    expect(host.textContent).toContain('Page: https://a.b/c');

    await cleanup();
  });

  it('快照超 MAX_SELECTION_CHARS 显示截断警示', async () => {
    vi.spyOn(client, 'call').mockResolvedValue({
      selection: { id: 's2', termId: 't1', cwd: 'D:/p', fileName: 'p', text: 'x'.repeat(MAX_SELECTION_CHARS + 10) },
    });
    const { host, cleanup } = await renderSheet({
      messageId: 'msg-3',
      ref: { id: 's2', kind: 'terminal', marker: 'p 5 行(D:/p)', name: 'p', rangeLabel: ' 5 行', path: 'D:/p' },
    });

    expect(host.textContent).toContain('发送时已按前 2000 字符截断');

    await cleanup();
  });

  it('赛马产物：按需拉取快照并以 Markdown 渲染（显示角色标签、不显示 WrapText 切换）', async () => {
    vi.spyOn(client, 'call').mockResolvedValue({
      selection: {
        id: 'rs-1',
        kind: 'race_artifact',
        raceId: 'race-1',
        artifactKind: 'finalPlan',
        title: '最终方案 v1',
        roleLabel: '裁判',
        text: '## 核心结论\n\n采用魔法贴通道。',
      },
    });
    const { host, cleanup } = await renderSheet({
      messageId: 'msg-race-1',
      ref: {
        id: 'rs-1',
        kind: 'race_artifact',
        marker: '最终方案 v1 (裁判)(race:race-1:finalPlan)',
        name: '最终方案 v1',
        rangeLabel: ' (裁判)',
        path: 'race:race-1:finalPlan',
      },
    });

    expect(host.textContent).toContain('最终方案 v1');
    expect(host.textContent).toContain('(裁判)');
    expect(host.textContent).toContain('核心结论');
    expect(host.querySelector('button[aria-label="自动换行"]')).toBeNull();

    await cleanup();
  });

  it('赛马产物草稿本地预览：携带 localSelection 时直接渲染，不发 session.selectionSnapshot', async () => {
    const callSpy = vi.spyOn(client, 'call');
    const { host, cleanup } = await renderSheet({
      messageId: 'draft',
      ref: {
        id: 'rs-draft',
        kind: 'race_artifact',
        marker: '独立审计 (审计未通过)(race:race-1:audit)',
        name: '独立审计',
        rangeLabel: ' (审计未通过)',
        path: 'race:race-1:audit',
      },
      localSelection: {
        id: 'rs-draft',
        kind: 'race_artifact',
        raceId: 'race-1',
        artifactKind: 'audit',
        title: '独立审计',
        roleLabel: '审计未通过',
        text: '**问题清单**：需要补充单测。',
      },
    });

    expect(callSpy).not.toHaveBeenCalled();
    expect(host.textContent).toContain('独立审计');
    expect(host.textContent).toContain('(审计未通过)');
    expect(host.textContent).toContain('问题清单');

    await cleanup();
  });
});
