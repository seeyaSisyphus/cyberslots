/**
 * autostart/core.ts —— 桌面开机自启的**平台中立门面内核**。
 *
 * 设计（与 `platform/contextMenu` 同款，但不复制它的注册体系）：
 *  - 本文件只定义「一个开机自启后端要满足什么」与「如何把后端投影成 IPC 状态」，
 *    不认识 Windows 注册表、不认识 Linux 的 XDG 文件、也不认识 Electron。
 *  - 各平台差异收敛在 `backends.ts`（Windows / macOS 登录项）与 `linux.ts`
 *    （XDG Autostart 薄包装，复用既有 `linuxAutostart` 真源）。
 *  - 状态只读后端：未打包或平台无后端时一律 `supported: false`，门面**绝不**
 *    在「不支持」时静默写系统（契约 392 / 166）。
 */

import type { LoginItemStatus } from '@shared/ipc';

/** 开机自启状态直接复用 IPC 契约类型：字段漂移由 typecheck 抓住，不引运行时依赖。 */
export type { LoginItemStatus };

/**
 * 一个平台后端。
 *
 * `setEnabled` / `heal` 由门面在「已打包 + 平台受支持」时调用；后端内部仍须自己
 * 兜底开发态不写系统（防御性，避免将来多一条调用路径时污染用户环境）。
 */
export interface AutostartBackend {
  /** 稳定后端 id（日志与用例判别用，不随语言变化）。 */
  id: string;
  /** 读取系统真源（纯读，不写）。 */
  readEnabled(): boolean;
  /** 可区分「确定关闭」与「读取失败」的后端提供三态。 */
  readState?(): 'enabled' | 'disabled' | 'unknown';
  /** 写入开关（幂等；失败按后端能力选择抛出或如实回读）。 */
  setEnabled(enabled: boolean): void;
  /** 启动期幂等自愈（品牌迁移 / Exec 漂移重写）；无自愈面的后端为空实现。 */
  heal(): void;
}

/** 门面每次调用时解析的生产依赖（平台/打包态/后端由装配层决定）。 */
export interface AutostartDeps {
  platform: string;
  isPackaged: boolean;
  backend: AutostartBackend | null;
  /** 自愈失败上报（装配层接 logger；内核不 import 全局单例，契约 448）。 */
  onHealError?: (backendId: string, platform: string, err: unknown) => void;
}

/** 门面公开面（与 `windowState` 历史导出保持同名同形）。 */
export interface AutostartFacade {
  loginItemStatus(): LoginItemStatus;
  setLoginItemEnabled(enabled: boolean): LoginItemStatus;
  healAutostart(): void;
}

/** 把依赖投影成 IPC 状态：未打包 / 平台无后端一律 `supported: false`。 */
function projectStatus(deps: AutostartDeps): LoginItemStatus {
  const { platform, isPackaged, backend } = deps;
  if (!isPackaged || !backend) {
    return { supported: false, enabled: false, isPackaged, platform };
  }
  const state = backend.readState?.();
  return {
    supported: true,
    enabled: state ? state === 'enabled' : backend.readEnabled(),
    isPackaged,
    platform,
    ...(state === 'unknown' ? { queryFailed: true } : {}),
  };
}

/** 造一个门面；依赖用函数解析，测试可注入任意平台/打包态/后端。 */
export function createAutostartFacade(resolveDeps: () => AutostartDeps): AutostartFacade {
  return {
    loginItemStatus(): LoginItemStatus {
      return projectStatus(resolveDeps());
    },

    setLoginItemEnabled(enabled: boolean): LoginItemStatus {
      const deps = resolveDeps();
      const status = projectStatus(deps);
      // 不支持时**不写**（未知平台 / 开发态）：静默写入用户系统是最难排查的形态。
      if (!status.supported || !deps.backend) return status;
      deps.backend.setEnabled(enabled);
      // 回读系统真源：写入失败时不得停在「已开」（契约 392 的如实回显纪律）。
      return projectStatus(resolveDeps());
    },

    healAutostart(): void {
      const deps = resolveDeps();
      if (!deps.isPackaged || !deps.backend) return;
      try {
        deps.backend.heal();
      } catch (err) {
        // 启动期自愈失败只上报日志，不阻塞主进程启动（契约 166 / 392）。
        deps.onHealError?.(deps.backend.id, deps.platform, err);
      }
    },
  };
}
