// @vitest-environment jsdom
// 需要 jsdom：chatStore 的依赖链（logger.ts 等）模块级访问 window。

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { WebRecordingStep } from '@shared/webBrowser';

import { isAnnotationSelection } from '../selections';

import { useChatStore } from './chatStore';

const step = (id: string): WebRecordingStep => ({
  id,
  createdAt: Date.now(),
  action: 'click',
  selector: `#${id}`,
  url: 'https://example.com/flow',
  title: 'Flow',
  ownership: 'local',
});

describe('deliverWebRecording · 复核弹层载荷', () => {
  beforeEach(() => {
    // 最小 IPC 面：录制补图（本用例步骤无 box，不会被调用）与裁图脱离登记。
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      // attach 回包 = { steps, evidence }：证据随消息输出，不能当成裸数组吞。
      webRecordAttach: vi.fn(async () => ({
        steps: [step('a'), step('b')],
        evidence: { from: 0, to: 1000, consoleErrors: 0, consoleWarns: 0, requests: 0, posts: 0 },
      })),
      webRecordClear: vi.fn(async () => undefined),
    };
    useChatStore.setState({
      sessions: [],
      selections: {},
      composerAppends: {},
      composerDrafts: {},
      webRecordings: { s1: [step('a'), step('b')] },
    });
  });

  it('tochat：备注/粘贴图走追加通道，且粘贴图绝不进 attachmentPaths（防重复上送）', async () => {
    await useChatStore
      .getState()
      .deliverWebRecording('s1', 'tochat', { note: '  照这个流程改  ', attachments: ['C:/tmp/paste.png'] });

    const st = useChatStore.getState();
    // 备注与粘贴图 → Composer 追加载荷（非破坏性回填）。
    expect(st.composerAppends.s1?.text).toBe('照这个流程改');
    expect(st.composerAppends.s1?.images).toEqual(['C:/tmp/paste.png']);
    // 录制本体 → 输入框胶囊（选区引用），清单镜像同帧清空。
    const ann = st.selections.s1?.[0];
    expect(ann && isAnnotationSelection(ann)).toBe(true);
    if (ann && isAnnotationSelection(ann)) {
      expect(ann.recording).toHaveLength(2);
      // 证据必须随选区落舱：tochat 要等用户真正发送才序列化，不存就永远缺
      expect(ann.evidence).toMatchObject({ requests: 0 });
      // 粘贴图只走附件行通道：写进 attachmentPaths 会被 Composer 再合并一次 → 重复附件。
      expect(ann.attachmentPaths ?? []).toEqual([]);
    }
    expect(st.webRecordings.s1).toEqual([]);
  });

  it('附带网络明细：显式勾选才把 includeNetwork 传给主进程', async () => {
    await useChatStore.getState().deliverWebRecording('s1', 'send', { includeNetwork: true });
    const attach = (window as unknown as { cyberslots: { webRecordAttach: ReturnType<typeof vi.fn> } }).cyberslots.webRecordAttach;
    expect(attach).toHaveBeenCalledWith('s1', expect.any(Array), true);
  });

  it('丢弃：清空镜像并调用主进程清空（未交付裁图一并回收）', async () => {
    await useChatStore.getState().discardWebRecording('s1');
    const st = useChatStore.getState();
    expect(st.webRecordings.s1).toEqual([]);
    expect(
      (window as unknown as { cyberslots: { webRecordClear: ReturnType<typeof vi.fn> } }).cyberslots.webRecordClear,
    ).toHaveBeenCalled();
  });
});
