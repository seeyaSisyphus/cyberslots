import { describe, expect, it, vi } from 'vitest';

import type { PermissionMode } from '@shared/types';
import { OmpApprovalMode } from './approvalMode';

function makeController(initialMode: PermissionMode = 'default') {
  let active = false;
  let disposed = false;
  let session = true;
  const emitModes = vi.fn();
  const approve = vi.fn();
  const respawn = vi.fn(async (): Promise<PermissionMode> => controller.mode);
  const controller = new OmpApprovalMode(initialMode, {
    hasActiveTurn: () => active,
    hasSession: () => session,
    isDisposed: () => disposed,
    emitModes,
    pendingApprovalIds: () => [],
    approve,
    respawn,
    reportError: vi.fn(),
    reportStatus: vi.fn(),
    logError: vi.fn(),
  });
  return {
    controller,
    respawn,
    emitModes,
    setActive(value: boolean) {
      active = value;
    },
    setDisposed(value: boolean) {
      disposed = value;
    },
    setSession(value: boolean) {
      session = value;
    },
  };
}

describe('OmpApprovalMode 重启对账', () => {
  it('在途 default→yolo→default 切回后，收尾不做无用重启', async () => {
    const { controller, respawn, setActive } = makeController();
    setActive(true);
    await controller.setMode('yolo');
    await controller.setMode('default');

    setActive(false);
    controller.turnSettled();
    await controller.beforePrompt();

    expect(respawn).not.toHaveBeenCalled();
  });

  it('重启失败保留重试依据，同档再次设置会真正重试', async () => {
    const { controller, respawn } = makeController();
    respawn.mockRejectedValueOnce(new Error('boom'));

    await expect(controller.setMode('yolo')).rejects.toThrow('boom');
    await controller.setMode('yolo');

    expect(respawn).toHaveBeenCalledTimes(2);
  });

  it('重启途中切回已生效档，只执行一次重启', async () => {
    const { controller, respawn } = makeController();
    let release: (() => void) | undefined;
    respawn.mockImplementationOnce(
      () =>
        new Promise<PermissionMode>((resolve) => {
          release = () => resolve(controller.mode);
        }),
    );

    const first = controller.setMode('yolo');
    const second = controller.setMode('default');
    release?.();
    await Promise.all([first, second]);

    expect(respawn).toHaveBeenCalledTimes(1);
  });

  it('普通 start 回报实际档位后，切回 default 会真实重启', async () => {
    const { controller, respawn, setSession } = makeController();
    setSession(false);
    await controller.setMode('yolo');
    expect(respawn).not.toHaveBeenCalled();

    controller.noteSpawned('yolo');
    setSession(true);
    await controller.setMode('default');

    expect(respawn).toHaveBeenCalledTimes(1);
  });

  it('重启失败后切回原档，仍保留恢复进程所需的重启', async () => {
    const { controller, respawn } = makeController();
    respawn.mockRejectedValueOnce(new Error('boom'));

    await expect(controller.setMode('yolo')).rejects.toThrow('boom');
    await controller.setMode('default');

    expect(respawn).toHaveBeenCalledTimes(2);
  });

  it('首轮已按旧档 spawn 时，drain 会按最新目标再重启一次', async () => {
    const { controller, respawn } = makeController();
    let release: (() => void) | undefined;
    respawn.mockImplementationOnce(
      () =>
        new Promise<PermissionMode>((resolve) => {
          release = () => resolve('yolo');
        }),
    );

    const first = controller.setMode('yolo');
    const second = controller.setMode('default');
    release?.();
    await Promise.all([first, second]);

    expect(respawn).toHaveBeenCalledTimes(2);
  });

  it('disposed 后不再启动恢复进程', async () => {
    const { controller, respawn, setDisposed } = makeController();
    setDisposed(true);

    await controller.setMode('yolo');

    expect(respawn).not.toHaveBeenCalled();
  });
});
