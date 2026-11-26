// @vitest-environment jsdom
/**
 * useComposerMediaAndDrafts 回归单测：
 * 验证队列「编辑」与气泡「回退」还原空正文纯批注消息（text === '' + selections）时：
 * 1. 向 ChipInput 写入对应 ann 胶囊段（用户继续打字不会清空 chatStore.selections）；
 * 2. 自动剔除批注自带裁剪图路径，避免回填成重复普通附件导致重发翻倍。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AnnotationSelection, ChatSelection } from '@shared/types';
import { translate } from '../../i18n';
import { useChatStore } from '../../store/chatStore';
import type { ChipDraftSnapshot, ChipSegment } from '../../chipMarkers';
import type { ChipInputHandle } from '../ChipInput';
import { NO_SELECTIONS } from './composerHelpers';
import { useComposerMediaAndDrafts } from './useComposerMediaAndDrafts';

const SID = 's-restore-ann';

describe('useComposerMediaAndDrafts — 纯批注回填（P0-2）', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    useChatStore.setState({
      selections: {},
      composerDrafts: {},
      composerAppends: {},
      pendingComposerFiles: {},
      draftSegments: {},
      drafts: {},
      draftAttachments: {},
    } as never);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  });

  it('restoreMessage 还原 text="" + AnnotationSelection 时写入 ann 胶囊且不重复回填批注自带图片', () => {
    const setSegments = vi.fn();
    const restoreAttachmentPaths = vi.fn();
    const setText = vi.fn();
    let api: ReturnType<typeof useComposerMediaAndDrafts> | null = null;

    const fakeChip: Partial<ChipInputHandle> = {
      setSegments,
      insertAnnotationChip: vi.fn(),
      insertSelectionChip: vi.fn(),
      insertFileChip: vi.fn(),
      focus: vi.fn(),
      getDraftSnapshot: () => ({ text: '', segments: [] }),
    };

    function Harness() {
      const selections = useChatStore((s) => s.selections[SID] ?? NO_SELECTIONS);
      api = useComposerMediaAndDrafts({
        sessionId: SID,
        archived: false,
        goalCapable: false,
        text: '',
        attachments: [],
        selections,
        setText,
        setAttachments: vi.fn(),
        restoreAttachmentPaths,
        setGoalMode: vi.fn(),
        setXagentOpen: vi.fn(),
        onXAgentSpecChange: vi.fn(),
        chipRef: { current: fakeChip as ChipInputHandle },
        draftSnapshotRef: { current: null as ChipDraftSnapshot | null },
        restoredDraft: { current: true },
        t: (k, p) => translate(k, p),
      });
      return null;
    }

    act(() => {
      root.render(<Harness />);
    });

    const ann: AnnotationSelection = {
      id: 'ann-edit-1',
      kind: 'annotation',
      instruction: '把标题改为深灰',
      url: 'http://localhost:5173',
      attachmentPath: '/tmp/ann-crop.png',
    };

    act(() => {
      api!.restoreMessage('', ['/tmp/ann-crop.png', '/tmp/extra-user.png'], [ann as ChatSelection]);
    });

    // 1. ChipInput 必须收到 ann 胶囊段（不再走 setText('') 丢胶囊）
    expect(setSegments).toHaveBeenCalledTimes(1);
    const segs = setSegments.mock.calls[0]![0] as ChipSegment[];
    expect(segs).toEqual([
      {
        type: 'ann',
        id: 'ann-edit-1',
        name: translate('annChipLabel', { text: '把标题改为深灰' }),
        path: 'http://localhost:5173',
      },
    ]);
    // 2. 普通附件恢复只保留非批注自带图片，防止重发重复附带
    expect(restoreAttachmentPaths).toHaveBeenCalledWith(['/tmp/extra-user.png']);
    // 3. chatStore.selections 完整保留该批注，且在 DOM 同步含 ann-edit-1 时不丢失
    expect(useChatStore.getState().selections[SID]).toEqual([ann]);
    act(() => {
      api!.syncSelChips(['ann-edit-1']);
    });
    expect(useChatStore.getState().selections[SID]).toEqual([ann]);

    // 4. 重复回填已存在的同 id 选区不应卡住 skipSelInsert，后续新增选区仍应自动插入胶囊
    act(() => {
      api!.restoreMessage('', ['/tmp/ann-crop.png'], [ann as ChatSelection]);
    });
    const ann2: AnnotationSelection = {
      id: 'ann-edit-2',
      kind: 'annotation',
      instruction: '新增一条批注',
      url: 'http://localhost:5173',
    };
    act(() => {
      useChatStore.getState().addSelection(SID, ann2 as ChatSelection);
    });
    expect(fakeChip.insertAnnotationChip).toHaveBeenCalledWith(
      ann2,
      translate('annChipLabel', { text: '新增一条批注' }),
    );
  });
});
