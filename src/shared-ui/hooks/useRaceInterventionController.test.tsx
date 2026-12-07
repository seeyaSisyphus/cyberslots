/**
 * @vitest-environment jsdom
 */
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  useRaceInterventionController,
  type UseRaceInterventionControllerOptions,
  type UseRaceInterventionControllerResult,
} from './useRaceInterventionController';

function Harness({
  options,
  onReady,
}: {
  options: UseRaceInterventionControllerOptions;
  onReady: (api: UseRaceInterventionControllerResult) => void;
}) {
  const api = useRaceInterventionController(options);
  useEffect(() => {
    onReady(api);
  });
  return null;
}

describe('useRaceInterventionController', () => {
  let host: HTMLElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('options 与默认档位随 steerNative 变化；steerNative 降级时自动裁剪 steer 并保留 after_turn / interrupt', async () => {
    let api!: UseRaceInterventionControllerResult;

    await act(async () => {
      root.render(<Harness options={{ steerNative: true }} onReady={(a) => (api = a)} />);
    });

    expect(api.options).toEqual(['steer', 'after_turn', 'interrupt']);
    expect(api.mode).toBe('steer');
    expect(api.isInterrupt).toBe(false);

    // 切到 interrupt 再把 steerNative 降级为 false：interrupt 在两档中均合法，应保留且 isInterrupt=true
    await act(async () => {
      api.setMode('interrupt');
    });
    expect(api.mode).toBe('interrupt');
    expect(api.isInterrupt).toBe(true);

    await act(async () => {
      root.render(<Harness options={{ steerNative: false }} onReady={(a) => (api = a)} />);
    });
    expect(api.options).toEqual(['after_turn', 'interrupt']);
    expect(api.mode).toBe('interrupt');
    expect(api.isInterrupt).toBe(true);

    // 若在 steerNative=false 下尝试切回 steer，必须被裁剪到 after_turn
    await act(async () => {
      api.setMode('steer');
    });
    expect(api.mode).toBe('after_turn');
    expect(api.isInterrupt).toBe(false);

    // 从 steerNative=true 选中 steer 后降级为 false，立即自动裁剪为 after_turn
    await act(async () => {
      root.render(<Harness options={{ steerNative: true }} onReady={(a) => (api = a)} />);
    });
    await act(async () => {
      api.setMode('steer');
    });
    expect(api.mode).toBe('steer');

    await act(async () => {
      root.render(<Harness options={{ steerNative: false }} onReady={(a) => (api = a)} />);
    });
    expect(api.mode).toBe('after_turn');
    expect(api.isInterrupt).toBe(false);
  });

  it('canSubmit 综合考量草稿文本、附件摘要、处理中状态、发送状态与 steerable', async () => {
    let api!: UseRaceInterventionControllerResult;

    await act(async () => {
      root.render(<Harness options={{ steerNative: true }} onReady={(a) => (api = a)} />);
    });
    expect(api.canSubmit).toBe(false);
    expect(api.attachmentSummary).toEqual({
      imageCount: 0,
      docCount: 0,
      keptCount: 0,
      totalCount: 0,
      hasAttachments: false,
      hasKeptAttachments: false,
      processing: false,
    });

    // 只有空白字符不能提交
    await act(async () => {
      api.setText('   \n  ');
    });
    expect(api.canSubmit).toBe(false);

    // 有有效文本可以提交
    await act(async () => {
      api.setText('  补充一步检查  ');
    });
    expect(api.canSubmit).toBe(true);

    // 清空文本但存在文档附件 → 允许提交
    await act(async () => {
      api.setText('');
      root.render(
        <Harness
          options={{
            steerNative: true,
            attachments: { imageCount: 0, docCount: 2, processing: false },
          }}
          onReady={(a) => (api = a)}
        />,
      );
    });
    expect(api.attachmentSummary.totalCount).toBe(2);
    expect(api.attachmentSummary.hasAttachments).toBe(true);
    expect(api.canSubmit).toBe(true);

    // 附件仍在处理中或外部 busy → 禁止提交
    await act(async () => {
      root.render(
        <Harness
          options={{
            steerNative: true,
            attachments: { imageCount: 1, docCount: 1, processing: true },
          }}
          onReady={(a) => (api = a)}
        />,
      );
    });
    expect(api.canSubmit).toBe(false);

    await act(async () => {
      root.render(
        <Harness
          options={{
            steerNative: true,
            attachments: { imageCount: 1, docCount: 0, processing: false },
            busy: true,
          }}
          onReady={(a) => (api = a)}
        />,
      );
    });
    expect(api.sending).toBe(true);
    expect(api.canSubmit).toBe(false);

    // steerable=false 时强制关闭且禁止提交
    await act(async () => {
      root.render(
        <Harness
          options={{
            steerNative: true,
            steerable: true,
            attachments: { imageCount: 1 },
          }}
          onReady={(a) => (api = a)}
        />,
      );
    });
    await act(async () => {
      api.setOpen(true);
    });
    expect(api.open).toBe(true);

    await act(async () => {
      root.render(
        <Harness
          options={{
            steerNative: true,
            steerable: false,
            attachments: { imageCount: 1 },
          }}
          onReady={(a) => (api = a)}
        />,
      );
    });
    expect(api.open).toBe(false);
    expect(api.canSubmit).toBe(false);
  });

  it('submit()：成功清空草稿与替换标记并收起；返回 false 或抛错时保留草稿并复位 sending', async () => {
    let resolveSubmit!: (ok: boolean) => void;
    const onSubmit = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveSubmit = resolve;
        }),
    );
    let api!: UseRaceInterventionControllerResult;

    await act(async () => {
      root.render(
        <Harness
          options={{
            steerNative: true,
            attachments: { docCount: 1 },
            onSubmit,
          }}
          onReady={(a) => (api = a)}
        />,
      );
    });

    await act(async () => {
      api.setOpen(true);
      api.setMode('interrupt');
      api.setText('  立即改用方案 A  ');
    });

    // 发起提交：in-flight 期间 sending=true、重复 submit 被防抖拦截
    let firstPromise!: Promise<boolean>;
    let duplicateResult!: boolean;
    await act(async () => {
      firstPromise = api.submit();
      duplicateResult = await api.submit();
    });
    expect(duplicateResult).toBe(false);
    expect(api.sending).toBe(true);
    expect(api.canSubmit).toBe(false);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith({
      text: '立即改用方案 A',
      mode: 'interrupt',
      isInterrupt: true,
      attachmentCount: 1,
    });

    // 首次返回 false（投递被拒）：草稿与展开态必须保留
    await act(async () => {
      resolveSubmit(false);
      await expect(firstPromise).resolves.toBe(false);
    });
    expect(api.sending).toBe(false);
    expect(api.text).toBe('  立即改用方案 A  ');
    expect(api.open).toBe(true);

    // 再次提交返回 true：草稿清空并自动收起
    onSubmit.mockResolvedValueOnce(true);
    await act(async () => {
      await expect(api.submit()).resolves.toBe(true);
    });
    expect(api.sending).toBe(false);
    expect(api.text).toBe('');
    expect(api.open).toBe(false);

    // 抛错分支：sending 必须复位且草稿保留
    onSubmit.mockRejectedValueOnce(new Error('network down'));
    await act(async () => {
      api.setOpen(true);
      api.setText('重试一条');
    });
    await act(async () => {
      await expect(api.submit()).rejects.toThrow('network down');
    });
    expect(api.sending).toBe(false);
    expect(api.text).toBe('重试一条');
    expect(api.open).toBe(true);
  });

  it('beginEdit 复原已退回指令（含保留附件计数与模式裁剪）；resetKey 变更隔离在途提交并重置状态', async () => {
    let resolveStale!: (ok: boolean) => void;
    const onSubmit = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveStale = resolve;
        }),
    );
    let api!: UseRaceInterventionControllerResult;

    await act(async () => {
      root.render(
        <Harness
          options={{
            steerNative: false,
            resetKey: 'r1:builder',
            onSubmit,
          }}
          onReady={(a) => (api = a)}
        />,
      );
    });

    // 编辑一条带 2 个附件、原模式为 steer 的退回指令 → steerNative=false 自动裁剪为 after_turn
    await act(async () => {
      api.beginEdit({
        id: 'steer-old-1',
        text: '补充测试',
        mode: 'steer',
        attachmentCount: 2,
      });
    });
    expect(api.open).toBe(true);
    expect(api.text).toBe('补充测试');
    expect(api.replacingSteerId).toBe('steer-old-1');
    expect(api.mode).toBe('after_turn');
    expect(api.attachmentSummary.hasKeptAttachments).toBe(true);
    expect(api.attachmentSummary.keptCount).toBe(2);
    expect(api.attachmentSummary.totalCount).toBe(2);

    // 开始提交后尚未返回即切换 resetKey（切到另一个角色）
    let stalePromise!: Promise<boolean>;
    await act(async () => {
      stalePromise = api.submit();
    });
    expect(api.sending).toBe(true);
    expect(onSubmit).toHaveBeenCalledWith({
      text: '补充测试',
      mode: 'after_turn',
      isInterrupt: false,
      replaceSteerId: 'steer-old-1',
      attachmentCount: 2,
    });

    await act(async () => {
      root.render(
        <Harness
          options={{
            steerNative: true,
            resetKey: 'r1:auditor',
            onSubmit,
          }}
          onReady={(a) => (api = a)}
        />,
      );
    });
    expect(api.sending).toBe(false);
    expect(api.text).toBe('');
    expect(api.open).toBe(false);
    expect(api.replacingSteerId).toBeNull();
    expect(api.mode).toBe('steer');

    // 在新目标下写新草稿，此时旧目标的延迟回执才到达，不得影响新目标草稿
    await act(async () => {
      api.setOpen(true);
      api.setText('审计员新指令');
    });
    await act(async () => {
      resolveStale(true);
      await expect(stalePromise).resolves.toBe(false);
    });
    expect(api.text).toBe('审计员新指令');
    expect(api.open).toBe(true);
    expect(api.sending).toBe(false);
  });

  it('受控 open / onOpenChange 与 closeOnSuccess（false 保留、默认关闭）协同工作', async () => {
    const onOpenChange = vi.fn();
    const onSubmit = vi.fn().mockResolvedValue(true);
    let api!: UseRaceInterventionControllerResult;

    await act(async () => {
      root.render(
        <Harness
          options={{
            steerNative: true,
            open: true,
            onOpenChange,
            closeOnSuccess: false,
            onSubmit,
          }}
          onReady={(a) => (api = a)}
        />,
      );
    });

    expect(api.open).toBe(true);
    await act(async () => {
      api.setText('仅清空草稿不关闭');
    });
    await act(async () => {
      await expect(api.submit()).resolves.toBe(true);
    });
    expect(api.text).toBe('');
    expect(onOpenChange).not.toHaveBeenCalled();

    await act(async () => {
      api.toggleOpen();
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);

    // closeOnSuccess 默认 true：受控态提交成功后必须回调关闭
    onOpenChange.mockClear();
    await act(async () => {
      root.render(
        <Harness
          options={{ steerNative: true, open: true, onOpenChange, onSubmit }}
          onReady={(a) => (api = a)}
        />,
      );
    });
    await act(async () => {
      api.setText('提交后收起');
    });
    await act(async () => {
      await expect(api.submit()).resolves.toBe(true);
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);

    // reset()：受控态同样回调关闭并清空草稿
    await act(async () => {
      api.setText('待清空');
    });
    onOpenChange.mockClear();
    await act(async () => {
      api.reset();
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(api.text).toBe('');

    // 受控态切到不可介入：steerable 变化时主动回调关闭
    onOpenChange.mockClear();
    await act(async () => {
      root.render(
        <Harness
          options={{ steerNative: true, open: true, onOpenChange, onSubmit, steerable: false }}
          onReady={(a) => (api = a)}
        />,
      );
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('setReplacingSteerId / clearDraft 清空草稿与保留附件；steerable=false 时 setOpen/beginEdit 被拒绝', async () => {
    let api!: UseRaceInterventionControllerResult;
    await act(async () => {
      root.render(<Harness options={{ steerNative: true }} onReady={(a) => (api = a)} />);
    });

    // 再编辑一条带 3 个附件的已退回指令：锚点与保留附件计数同时生效
    await act(async () => {
      api.beginEdit({ id: 's-1', text: '原指令', mode: 'steer', attachmentCount: 3 });
    });
    expect(api.text).toBe('原指令');
    expect(api.replacingSteerId).toBe('s-1');
    expect(api.attachmentSummary.keptCount).toBe(3);
    expect(api.open).toBe(true);

    // 放弃替换：清空锚点同时清空保留附件计数
    await act(async () => {
      api.setReplacingSteerId(null);
    });
    expect(api.replacingSteerId).toBeNull();
    expect(api.attachmentSummary.keptCount).toBe(0);

    // 重新编辑后 clearDraft：文本 / 锚点 / 保留附件全部清空
    await act(async () => {
      api.beginEdit({ id: 's-2', text: '第二条', mode: 'interrupt', attachmentCount: 1 });
    });
    expect(api.attachmentSummary.keptCount).toBe(1);
    await act(async () => {
      api.clearDraft();
    });
    expect(api.text).toBe('');
    expect(api.replacingSteerId).toBeNull();
    expect(api.attachmentSummary.keptCount).toBe(0);

    await act(async () => {
      api.setOpen(false);
    });
    expect(api.open).toBe(false);

    // steerable=false：展开与再编辑都必须被拒绝
    await act(async () => {
      root.render(<Harness options={{ steerNative: true, steerable: false }} onReady={(a) => (api = a)} />);
    });
    await act(async () => {
      api.setOpen(true);
    });
    expect(api.open).toBe(false);
    await act(async () => {
      api.beginEdit({ id: 's-3', text: '不该生效', mode: 'steer', attachmentCount: 1 });
    });
    expect(api.text).toBe('');
    expect(api.replacingSteerId).toBeNull();

    // 恢复可介入后，此前被拒绝的 setOpen 不得在内部留下「已展开」状态
    await act(async () => {
      root.render(<Harness options={{ steerNative: true }} onReady={(a) => (api = a)} />);
    });
    expect(api.open).toBe(false);
  });
});
