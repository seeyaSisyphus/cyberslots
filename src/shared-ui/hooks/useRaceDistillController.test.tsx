// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RaceDistillEvent, RaceDistillJobSnapshot, RaceDistillStartRequest } from '@shared/raceDistill';
import {
  advanceDistillAnchor,
  extractUserPrefixForDistill,
  remapInheritedImageRefs,
  spliceDistilledSpec,
  useRaceDistillController,
  type RaceDistillControllerResult,
  type RaceDistillTransport,
} from './useRaceDistillController';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mountedRoot: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (mountedRoot) {
    act(() => {
      mountedRoot!.unmount();
    });
    mountedRoot = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
});

describe('advanceDistillAnchor（双段 Diff 锚点纯核）', () => {
  const baseSpec = '## 目标\n完成 A';

  it('前缀插入（含同字符 # 在 start 边界不滑移）、后缀追加、块内编辑、跨界失效', () => {
    const spliced = spliceDistilledSpec('前置', baseSpec, null, true, 'conversation', ['u1']);
    expect(spliced.anchor).toMatchObject({ start: 4, end: 4 + baseSpec.length, leadingSepLen: 2, editedInBlock: false });

    // 1a. 恰好在 start 边界插入普通文本 → 严格归属块外前缀，整体平移
    const atStart = spliced.nextPrompt.slice(0, spliced.anchor.start) + '补充：' + spliced.nextPrompt.slice(spliced.anchor.start);
    const shifted = advanceDistillAnchor(spliced.nextPrompt, atStart, spliced.anchor);
    expect(shifted).toMatchObject({ start: 7, end: 7 + baseSpec.length, editedInBlock: false });

    // 1b. 恰好在 `## 目标` 的 start 边界插入同字符 `#` → 纯前缀分支命中，绝不滑移进块内
    const sameCharAtStart = spliced.nextPrompt.slice(0, spliced.anchor.start) + '#' + spliced.nextPrompt.slice(spliced.anchor.start);
    const shiftedSameChar = advanceDistillAnchor(spliced.nextPrompt, sameCharAtStart, spliced.anchor);
    expect(shiftedSameChar).toMatchObject({ start: 5, end: 5 + baseSpec.length, editedInBlock: false });

    // 2. 恰好在 end 边界追加 → 严格归属块外后缀，锚点不变
    const atEnd = spliced.nextPrompt + '\n附言';
    const stayed = advanceDistillAnchor(spliced.nextPrompt, atEnd, spliced.anchor);
    expect(stayed).toEqual(spliced.anchor);

    // 3. 严格块内编辑（不触碰首尾边界）→ editedInBlock=true，仅调整 end
    const innerNext = spliced.nextPrompt.replace('完成', '实现并验证');
    const inner = advanceDistillAnchor(spliced.nextPrompt, innerNext, spliced.anchor);
    expect(inner?.editedInBlock).toBe(true);
    expect(inner?.start).toBe(spliced.anchor.start);
    expect(inner?.end).toBe(spliced.anchor.end + 3);

    // 4. 跨边界删除（替换块前分隔符与块首字符）→ 安全失效
    const crossed = spliced.nextPrompt.slice(0, spliced.anchor.start - 1) + 'X' + spliced.nextPrompt.slice(spliced.anchor.start + 1);
    expect(advanceDistillAnchor(spliced.nextPrompt, crossed, spliced.anchor)).toBeNull();

    // 5. 纯用户前缀不含系统插入块
    expect(extractUserPrefixForDistill(atEnd, stayed)).toBe('前置\n附言');
  });
});

describe('useRaceDistillController', () => {
  it('提炼写入自动收起原对话上下文并保留随行图轮次，支持手改确认与撤销恢复，按键不重发 distillGet', async () => {
    const listeners = new Set<(ev: RaceDistillEvent) => void>();
    const startMock = vi.fn(async (_req: RaceDistillStartRequest) => ({ taskId: 't-1' }));
    const getMock = vi.fn(async (): Promise<RaceDistillJobSnapshot | null> => null);
    const subscribeMock = vi.fn((cb: (ev: RaceDistillEvent) => void) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    });
    const transport: RaceDistillTransport = {
      start: startMock,
      cancel: vi.fn(async () => ({ cancelled: true })),
      get: getMock,
      subscribe: subscribeMock,
    };

    let prompt = '我的前缀';
    let withCtx = true;
    let seedMode: 'conversation' | 'user-only' = 'conversation';
    let latest!: RaceDistillControllerResult;

    function Harness({ runId, hostId, open = true }: { runId: number; hostId: string; open?: boolean }) {
      latest = useRaceDistillController({
        open,
        hostSessionId: hostId,
        mode: 'build_audit',
        launchRunId: runId,
        hasSourcePlan: false,
        prompt,
        // 故意传内联箭头函数验证 ref 化稳定性
        onPromptChange: (next) => {
          prompt = next;
        },
        getContextRecipe: () => JSON.stringify({ version: 1, mode: 'conversation', includedIds: ['u1', 'u2'] }),
        getWithContext: () => withCtx,
        getSeedMode: () => seedMode,
        getCheckedTurnIds: () => ['u1', 'u2'],
        setContextState: (s) => {
          withCtx = s.withContext;
          seedMode = s.seedMode;
        },
        transport,
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    mountedRoot = createRoot(container);

    await act(async () => {
      mountedRoot!.render(<Harness runId={1} hostId="h1" />);
    });
    expect(getMock).toHaveBeenCalledTimes(1);
    expect(subscribeMock).toHaveBeenCalledTimes(1);

    // 用户连续打字重渲染：绝不重发 distillGet 或重建订阅
    await act(async () => {
      latest.handlePromptChange('我的前缀1');
      mountedRoot!.render(<Harness runId={1} hostId="h1" />);
    });
    await act(async () => {
      latest.handlePromptChange('我的前缀12');
      mountedRoot!.render(<Harness runId={1} hostId="h1" />);
    });
    expect(getMock).toHaveBeenCalledTimes(1);
    expect(subscribeMock).toHaveBeenCalledTimes(1);

    // 发起提炼并收到完成事件 → 自动收起 withContext=false 且保留 inheritedAttachmentTurnIds
    await act(async () => {
      await latest.startDistill();
      mountedRoot!.render(<Harness runId={1} hostId="h1" />);
    });
    await act(async () => {
      for (const cb of listeners) {
        cb({
          hostSessionId: 'h1',
          taskId: 't-1',
          launchRunId: '1',
          mode: 'build_audit',
          status: 'done',
          snapshot: {
            taskId: 't-1',
            hostSessionId: 'h1',
            mode: 'build_audit',
            launchRunId: '1',
            status: 'done',
            spec: '## 目标\n完成 A\n\n## 待确认项\n- [ ] 端口？',
            startedAt: 1,
            endedAt: 2,
          },
          ts: 2,
        });
      }
      mountedRoot!.render(<Harness runId={1} hostId="h1" />);
    });
    expect(withCtx).toBe(false);
    expect(latest.inheritedAttachmentTurnIds).toEqual(['u1', 'u2']);
    expect(latest.pendingConfirmCount).toBe(1);
    expect(latest.userAuthoredPrefix).toBe('我的前缀12');

    // 在提炼块内勾选 `- [x]` → 待确认归零，仍保留撤销能力；点重提炼先弹确认而不直接覆写
    await act(async () => {
      latest.handlePromptChange(prompt.replace('- [ ] 端口？', '- [x] 端口？'));
      mountedRoot!.render(<Harness runId={1} hostId="h1" />);
    });
    expect(latest.pendingConfirmCount).toBe(0);
    expect(latest.editedInBlock).toBe(true);
    expect(latest.canUndo).toBe(true);

    await act(async () => {
      await latest.startDistill();
      mountedRoot!.render(<Harness runId={1} hostId="h1" />);
    });
    expect(latest.confirmRedistillPending).toBe(true);
    expect(startMock).toHaveBeenCalledTimes(1);

    // 确认重提炼后携带 userEdits 与 previousDraft
    await act(async () => {
      await latest.startDistill({ confirmOverwrite: true });
      mountedRoot!.render(<Harness runId={1} hostId="h1" />);
    });
    expect(startMock).toHaveBeenCalledTimes(2);
    expect(startMock.mock.calls[1]![0]).toMatchObject({
      userPrefix: '我的前缀12',
      userEdits: '## 目标\n完成 A\n\n## 待确认项\n- [x] 端口？',
      previousDraft: '## 目标\n完成 A\n\n## 待确认项\n- [ ] 端口？',
    });

    // 撤销 → 干净还原主框、恢复 withContext=true 且清空 inheritedAttachmentTurnIds
    await act(async () => {
      latest.undoDistill();
      mountedRoot!.render(<Harness runId={1} hostId="h1" />);
    });
    expect(prompt).toBe('我的前缀12');
    expect(withCtx).toBe(true);
    expect(latest.inheritedAttachmentTurnIds).toBeUndefined();
  });

  it('切宿主彻底复位隔离；关重开可原地接续 running 且完成时因 runId 不同退化为 offer；IME 与 invalidateAnchor 生效', async () => {
    const listeners = new Set<(ev: RaceDistillEvent) => void>();
    const jobsByHost: Record<string, RaceDistillJobSnapshot | null> = {
      h1: {
        taskId: 't-run-1',
        hostSessionId: 'h1',
        mode: 'build_audit',
        launchRunId: '1',
        status: 'running',
        startedAt: 1,
      },
      h2: null,
    };
    const transport: RaceDistillTransport = {
      start: vi.fn(async () => ({ taskId: 't-new' })),
      cancel: vi.fn(async () => ({ cancelled: true })),
      get: vi.fn(async (hostId) => jobsByHost[hostId] ?? null),
      subscribe: (cb) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
    };

    let prompt = '重开后的新输入';
    let latest!: RaceDistillControllerResult;

    function Harness({ runId, hostId, open = true, resyncToken = 0 }: { runId: number; hostId: string; open?: boolean; resyncToken?: number }) {
      latest = useRaceDistillController({
        open,
        resyncToken,
        hostSessionId: hostId,
        mode: 'build_audit',
        launchRunId: runId,
        hasSourcePlan: false,
        prompt,
        onPromptChange: (next) => {
          prompt = next;
        },
        getContextRecipe: () => undefined,
        getWithContext: () => true,
        getSeedMode: () => 'conversation',
        transport,
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    mountedRoot = createRoot(container);

    // 面板以新 runId=2 重开：即使 launchRunId 不同也能接续 h1 仍在跑的 running 状态
    await act(async () => {
      mountedRoot!.render(<Harness runId={2} hostId="h1" />);
    });
    expect(latest.status).toBe('running');
    expect(latest.snapshot?.taskId).toBe('t-run-1');

    // 在途任务跑完：因 launchRunId('1') !== '2'，不自动覆写主框，而是展示 pendingOffer
    await act(async () => {
      for (const cb of listeners) {
        cb({
          hostSessionId: 'h1',
          taskId: 't-run-1',
          launchRunId: '1',
          mode: 'build_audit',
          status: 'done',
          snapshot: {
            taskId: 't-run-1',
            hostSessionId: 'h1',
            mode: 'build_audit',
            launchRunId: '1',
            status: 'done',
            spec: '## 目标\n后台完成的结果',
            startedAt: 1,
            endedAt: 5,
          },
          ts: 5,
        });
      }
      mountedRoot!.render(<Harness runId={2} hostId="h1" />);
    });
    expect(prompt).toBe('重开后的新输入');
    expect(latest.pendingOffer?.taskId).toBe('t-run-1');

    // 采用 offer 后切换到宿主 h2（无提炼记录）→ 状态完全清零，不残留 h1 的 done/anchor
    await act(async () => {
      latest.applyOffer();
      mountedRoot!.render(<Harness runId={2} hostId="h1" />);
    });
    expect(latest.status).toBe('done');
    expect(latest.anchorValid).toBe(true);

    // 验证 IME 组合延后与 invalidateAnchor
    await act(async () => {
      latest.onCompositionStart();
      latest.handlePromptChange(prompt + '拼音');
      mountedRoot!.render(<Harness runId={2} hostId="h1" />);
    });
    await act(async () => {
      latest.onCompositionEnd(prompt);
      mountedRoot!.render(<Harness runId={2} hostId="h1" />);
    });
    expect(latest.anchorValid).toBe(true);

    await act(async () => {
      latest.invalidateAnchor();
      mountedRoot!.render(<Harness runId={2} hostId="h1" />);
    });
    expect(latest.anchorValid).toBe(false);
    expect(latest.status).toBe('idle');

    // 切换到 h2：彻底清空
    await act(async () => {
      prompt = 'B宿主手写';
      mountedRoot!.render(<Harness runId={3} hostId="h2" />);
    });
    expect(latest.status).toBe('idle');
    expect(latest.snapshot).toBeNull();
    expect(latest.pendingOffer).toBeNull();
    expect(latest.canUndo).toBe(false);
  });

  it('inheritedImageMode 支持 none 置空/all 恢复/latest 在原位重提炼保留，撤销与切宿主自动归位', async () => {
    const listeners = new Set<(ev: RaceDistillEvent) => void>();
    let seq = 0;
    const startMock = vi.fn(async (_req: RaceDistillStartRequest) => ({ taskId: `t-${++seq}` }));
    const transport: RaceDistillTransport = {
      start: startMock,
      cancel: vi.fn(async () => ({ cancelled: true })),
      get: vi.fn(async () => null),
      subscribe: (cb) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
    };
    let prompt = '';
    let latest!: RaceDistillControllerResult;
    function Harness({ hostId }: { hostId: string }) {
      latest = useRaceDistillController({
        open: true,
        hostSessionId: hostId,
        mode: 'build_audit',
        launchRunId: 1,
        hasSourcePlan: false,
        prompt,
        onPromptChange: (next) => {
          prompt = next;
        },
        getContextRecipe: () => undefined,
        getWithContext: () => true,
        getSeedMode: () => 'conversation',
        getCheckedTurnIds: () => ['u1', 'u2', 'u3'],
        getInheritedImageLimit: () => 2,
        transport,
      });
      return null;
    }
    container = document.createElement('div');
    document.body.appendChild(container);
    mountedRoot = createRoot(container);
    await act(async () => {
      mountedRoot!.render(<Harness hostId="h1" />);
    });
    const emitDone = async (taskId: string, spec: string, inheritedImageCount: number) => {
      await act(async () => {
        for (const cb of listeners) {
          cb({
            hostSessionId: 'h1',
            taskId,
            launchRunId: '1',
            mode: 'build_audit',
            status: 'done',
            snapshot: {
              taskId,
              hostSessionId: 'h1',
              mode: 'build_audit',
              launchRunId: '1',
              status: 'done',
              spec,
              inheritedImageCount,
              startedAt: 1,
              endedAt: 2,
            },
            ts: 2,
          });
        }
        mountedRoot!.render(<Harness hostId="h1" />);
      });
    };

    await act(async () => {
      await latest.startDistill();
      mountedRoot!.render(<Harness hostId="h1" />);
    });
    await emitDone('t-1', '## 目标\nv1', 26);
    expect(latest.rawInheritedImageCount).toBe(26);
    expect(latest.inheritedImageMode).toBe('all');
    expect(latest.inheritedAttachmentTurnIds).toEqual(['u1', 'u2', 'u3']);

    // 切到 none → 发出空数组，但保留 rawInheritedImageCount 以便一键恢复
    await act(async () => {
      latest.setInheritedImageMode('none');
      mountedRoot!.render(<Harness hostId="h1" />);
    });
    expect(latest.inheritedAttachmentTurnIds).toEqual([]);
    expect(latest.rawInheritedImageCount).toBe(26);

    // 恢复 all → 找回轮次；切到 latest → 原位重提炼保留用户选择
    await act(async () => {
      latest.setInheritedImageMode('all');
      mountedRoot!.render(<Harness hostId="h1" />);
    });
    expect(latest.inheritedAttachmentTurnIds).toEqual(['u1', 'u2', 'u3']);
    await act(async () => {
      latest.setInheritedImageMode('latest');
      await latest.startDistill();
      mountedRoot!.render(<Harness hostId="h1" />);
    });
    expect(startMock.mock.calls[1]![0]).toMatchObject({ inheritedImageLimit: 2 });
    const redistillRecipe = JSON.parse(startMock.mock.calls[1]![0].contextRecipe!);
    expect(redistillRecipe).toMatchObject({ mode: 'conversation', includedIds: ['u1', 'u2', 'u3'] });
    await emitDone('t-2', '## 目标\nv2', 26);
    expect(latest.inheritedImageMode).toBe('latest');
    expect(latest.inheritedAttachmentTurnIds).toEqual(['u1', 'u2', 'u3']);

    // 撤销 → 复位为 all 且清空计数
    await act(async () => {
      latest.undoDistill();
      mountedRoot!.render(<Harness hostId="h1" />);
    });
    expect(latest.inheritedImageMode).toBe('all');
    expect(latest.rawInheritedImageCount).toBe(0);
    expect(latest.inheritedAttachmentTurnIds).toBeUndefined();
  });
});


describe('useRaceDistillController · running 态元数据与流式预览透传', () => {
  it('连续 running 快照（引擎/模型/档位/滚尾预览）逐帧透传：不重拉 distillGet、不重建订阅、不干扰自动写入锚点', async () => {
    const listeners = new Set<(ev: RaceDistillEvent) => void>();
    const getMock = vi.fn(async (): Promise<RaceDistillJobSnapshot | null> => null);
    const subscribeMock = vi.fn((cb: (ev: RaceDistillEvent) => void) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    });
    const transport: RaceDistillTransport = {
      start: vi.fn(async () => ({ taskId: 't-1' })),
      cancel: vi.fn(async () => ({ cancelled: true })),
      get: getMock,
      subscribe: subscribeMock,
    };

    let prompt = '手写前缀';
    let latest!: RaceDistillControllerResult;

    function Harness({ runId, hostId }: { runId: number; hostId: string }) {
      latest = useRaceDistillController({
        open: true,
        hostSessionId: hostId,
        mode: 'build_audit',
        launchRunId: runId,
        hasSourcePlan: false,
        prompt,
        onPromptChange: (next) => {
          prompt = next;
        },
        getContextRecipe: () => undefined,
        getWithContext: () => true,
        getSeedMode: () => 'conversation',
        getCheckedTurnIds: () => ['u1'],
        transport,
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    mountedRoot = createRoot(container);

    await act(async () => {
      mountedRoot!.render(<Harness runId={1} hostId="h1" />);
    });
    expect(getMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      await latest.startDistill();
      mountedRoot!.render(<Harness runId={1} hostId="h1" />);
    });

    const emitRunning = async (preview: string, effort: string): Promise<void> => {
      await act(async () => {
        for (const cb of listeners) {
          cb({
            hostSessionId: 'h1',
            taskId: 't-1',
            launchRunId: '1',
            mode: 'build_audit',
            status: 'running',
            snapshot: {
              taskId: 't-1',
              hostSessionId: 'h1',
              mode: 'build_audit',
              launchRunId: '1',
              status: 'running',
              startedAt: 1,
              engine: 'claude',
              modelId: 'claude-sonnet',
              effort,
              streamPreview: preview,
            },
            ts: 1,
          });
        }
        mountedRoot!.render(<Harness runId={1} hostId="h1" />);
      });
    };

    await emitRunning('首帧预览', 'high');
    expect(latest.status).toBe('running');
    expect(latest.snapshot?.engine).toBe('claude');
    expect(latest.snapshot?.modelId).toBe('claude-sonnet');
    expect(latest.snapshot?.effort).toBe('high');
    expect(latest.snapshot?.streamPreview).toBe('首帧预览');

    await emitRunning('第二帧预览', 'medium');
    expect(latest.snapshot?.streamPreview).toBe('第二帧预览');
    expect(latest.snapshot?.effort).toBe('medium');

    // 逐帧透传不重拉 distillGet、不重建订阅；running 帧不写主框、不建锚点
    expect(getMock).toHaveBeenCalledTimes(1);
    expect(subscribeMock).toHaveBeenCalledTimes(1);
    expect(prompt).toBe('手写前缀');
    expect(latest.canUndo).toBe(false);

    // 终态：自动写入照旧（running 帧未污染锚点），终态快照已剥离预览
    await act(async () => {
      for (const cb of listeners) {
        cb({
          hostSessionId: 'h1',
          taskId: 't-1',
          launchRunId: '1',
          mode: 'build_audit',
          status: 'done',
          snapshot: {
            taskId: 't-1',
            hostSessionId: 'h1',
            mode: 'build_audit',
            launchRunId: '1',
            status: 'done',
            spec: '## 目标\n完成 A',
            startedAt: 1,
            endedAt: 2,
          },
          ts: 2,
        });
      }
      mountedRoot!.render(<Harness runId={1} hostId="h1" />);
    });
    expect(prompt).toContain('## 目标');
    expect(latest.anchorValid).toBe(true);
    expect(latest.canUndo).toBe(true);
    expect(latest.snapshot?.streamPreview).toBeUndefined();
  });

  it('关重开从 distillGet 立即恢复 running 元数据与当前最新预览', async () => {
    const job: RaceDistillJobSnapshot = {
      taskId: 't-run',
      hostSessionId: 'h1',
      mode: 'build_audit',
      launchRunId: '1',
      status: 'running',
      startedAt: 1,
      engine: 'codex',
      modelId: 'gpt-5-codex',
      effort: 'low',
      streamPreview: '恢复的预览',
    };
    const getMock = vi.fn(async (): Promise<RaceDistillJobSnapshot | null> => job);
    const transport: RaceDistillTransport = {
      start: vi.fn(async () => ({ taskId: 't-run' })),
      cancel: vi.fn(async () => ({ cancelled: true })),
      get: getMock,
      subscribe: () => () => {},
    };

    let latest!: RaceDistillControllerResult;
    function Harness({ open }: { open: boolean }) {
      latest = useRaceDistillController({
        open,
        hostSessionId: 'h1',
        mode: 'build_audit',
        launchRunId: 2,
        hasSourcePlan: false,
        prompt: '',
        onPromptChange: () => {},
        getContextRecipe: () => undefined,
        getWithContext: () => true,
        getSeedMode: () => 'conversation',
        transport,
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    mountedRoot = createRoot(container);

    await act(async () => {
      mountedRoot!.render(<Harness open={false} />);
    });
    expect(getMock).toHaveBeenCalledTimes(0);
    expect(latest.status).toBe('idle');

    await act(async () => {
      mountedRoot!.render(<Harness open />);
    });
    expect(getMock).toHaveBeenCalledTimes(1);
    expect(latest.status).toBe('running');
    expect(latest.snapshot?.engine).toBe('codex');
    expect(latest.snapshot?.modelId).toBe('gpt-5-codex');
    expect(latest.snapshot?.effort).toBe('low');
    expect(latest.snapshot?.streamPreview).toBe('恢复的预览');
  });

  it('重开遇到 done 但空规格时显式失败，不静默吞掉且主框不被污染', async () => {
    const job: RaceDistillJobSnapshot = {
      taskId: 't-empty',
      hostSessionId: 'h1',
      mode: 'build_audit',
      launchRunId: '1',
      status: 'done',
      spec: null,
      startedAt: 1,
      endedAt: 2,
    };
    const transport: RaceDistillTransport = {
      start: vi.fn(async () => ({ taskId: 't-empty' })),
      cancel: vi.fn(async () => ({ cancelled: true })),
      get: vi.fn(async () => job),
      subscribe: () => () => {},
    };
    let prompt = '保留我的手写草稿';
    let latest!: RaceDistillControllerResult;
    function Harness(): null {
      latest = useRaceDistillController({
        open: true,
        hostSessionId: 'h1',
        mode: 'build_audit',
        launchRunId: 1,
        hasSourcePlan: false,
        prompt,
        onPromptChange: (next) => { prompt = next; },
        getContextRecipe: () => undefined,
        getWithContext: () => true,
        getSeedMode: () => 'conversation',
        transport,
      });
      return null;
    }
    container = document.createElement('div');
    document.body.appendChild(container);
    mountedRoot = createRoot(container);
    await act(async () => {
      mountedRoot!.render(<Harness />);
    });
    expect(latest.status).toBe('error');
    expect(latest.error).toBe('distill_empty_output');
    expect(prompt).toBe('保留我的手写草稿');
  });

  it('切换最新 N 张或不重新提炼时也同步删除/重排主框图片引用', () => {
    const refs = [
      { index: 1, sourceTurnId: 'u1' },
      { index: 2, sourceTurnId: 'u2' },
      { index: 3, sourceTurnId: 'u3' },
    ];
    const text = '## 目标\n按 [图 1] 与 [图 2] 修改，同时参考 [图 3]。';
    const latest = remapInheritedImageRefs(text, refs, 'latest', 1);
    expect(latest).toContain('[图 1]');
    expect(latest).not.toContain('[图 2]');
    expect(latest).not.toContain('[图 3]');
    expect(remapInheritedImageRefs(text, refs, 'latest', 2)).toContain('[图 2]');
    const dropped = remapInheritedImageRefs(text, refs, 'none');
    expect(dropped).not.toMatch(/\[(?:图|Image)\s+\d+\]/i);
    expect(dropped).toContain('## 目标');
  });

  it('历史图裁剪与恢复可逆，连续切换始终从原规格重排图片引用', async () => {
    const spec = '## 目标\n首图 [图 1]，二图 [Image 2]。';
    const job: RaceDistillJobSnapshot = {
      taskId: 't-images-restore',
      hostSessionId: 'h1',
      mode: 'build_audit',
      launchRunId: '1',
      status: 'done',
      spec,
      inheritedImageCount: 2,
      inheritedImageRefs: [
        { index: 1, sourceTurnId: 'u1' },
        { index: 2, sourceTurnId: 'u2' },
      ],
      startedAt: 1,
      endedAt: 2,
    };
    const transport: RaceDistillTransport = {
      start: vi.fn(async () => ({ taskId: job.taskId })),
      cancel: vi.fn(async () => ({ cancelled: true })),
      get: vi.fn(async () => job),
      subscribe: () => () => {},
    };
    let prompt = '';
    let latest!: RaceDistillControllerResult;
    function Harness(): null {
      latest = useRaceDistillController({
        open: true,
        hostSessionId: 'h1',
        mode: 'build_audit',
        launchRunId: 1,
        hasSourcePlan: false,
        prompt,
        onPromptChange: (next) => { prompt = next; },
        getContextRecipe: () => undefined,
        getWithContext: () => true,
        getSeedMode: () => 'conversation',
        getCheckedTurnIds: () => ['u1', 'u2'],
        getInheritedImageLimit: () => 1,
        transport,
      });
      return null;
    }
    container = document.createElement('div');
    document.body.appendChild(container);
    mountedRoot = createRoot(container);
    await act(async () => {
      mountedRoot!.render(<Harness />);
    });
    expect(prompt).toBe(spec);

    await act(async () => {
      latest.setInheritedImageMode('none');
      mountedRoot!.render(<Harness />);
    });
    expect(prompt).not.toMatch(/\[(?:图|Image)\s+\d+\]/i);
    expect(latest.inheritedAttachmentTurnIds).toEqual([]);

    await act(async () => {
      latest.setInheritedImageMode('all');
      mountedRoot!.render(<Harness />);
    });
    expect(prompt).toBe(spec);
    expect(latest.inheritedAttachmentTurnIds).toEqual(['u1', 'u2']);

    await act(async () => {
      latest.setInheritedImageMode('latest');
      mountedRoot!.render(<Harness />);
    });
    expect(prompt).not.toContain('首图 [');
    expect(prompt).toContain('二图 [Image 1]');

    await act(async () => {
      latest.setInheritedImageMode('none');
      latest.setInheritedImageMode('latest');
      mountedRoot!.render(<Harness />);
    });
    expect(prompt).toContain('二图 [Image 1]');
    expect(prompt).not.toContain('[Image 2]');

    await act(async () => {
      latest.setInheritedImageMode('all');
      mountedRoot!.render(<Harness />);
    });
    expect(prompt).toBe(spec);
  });

  it('提炼完成后切模式仅提供采用/忽略，不自动覆写；重开也按 job.mode 判旧', async () => {
    const job: RaceDistillJobSnapshot = {
      taskId: 't-mode',
      hostSessionId: 'h1',
      mode: 'full',
      launchRunId: '1',
      status: 'done',
      spec: '## 目标\n保留这段规格',
      startedAt: 1,
      endedAt: 2,
    };
    const transport: RaceDistillTransport = {
      start: vi.fn(async () => ({ taskId: 't-mode' })),
      cancel: vi.fn(async () => ({ cancelled: true })),
      get: vi.fn(async () => job),
      subscribe: () => () => {},
    };
    let prompt = '';
    let latest!: RaceDistillControllerResult;
    function Harness({ mode }: { mode: 'full' | 'audit_repair' }): null {
      latest = useRaceDistillController({
        open: true,
        hostSessionId: 'h1',
        mode,
        launchRunId: 1,
        hasSourcePlan: false,
        prompt,
        onPromptChange: (next) => { prompt = next; },
        getContextRecipe: () => undefined,
        getWithContext: () => true,
        getSeedMode: () => 'conversation',
        transport,
      });
      return null;
    }
    container = document.createElement('div');
    document.body.appendChild(container);
    mountedRoot = createRoot(container);
    await act(async () => {
      mountedRoot!.render(<Harness mode="full" />);
    });
    expect(latest.status).toBe('done');
    expect(latest.pendingOffer).toBeNull();

    await act(async () => {
      mountedRoot!.render(<Harness mode="audit_repair" />);
    });
    expect(latest.pendingOffer?.taskId).toBe('t-mode');
    expect(prompt).toBe('## 目标\n保留这段规格');

    await act(async () => {
      latest.applyOffer();
    });
    expect(latest.pendingOffer).toBeNull();
    expect(prompt).toBe('## 目标\n保留这段规格');
  });
});
