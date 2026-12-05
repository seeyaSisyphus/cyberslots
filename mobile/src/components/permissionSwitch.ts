/**
 * permissionSwitch — 手机端「切换权限模式」的薄委托入口（单一写出口在 sessionSettingController）。
 *
 * 保留既有 `switchPermissionMode` 签名，避免上游多入口改动；生效判定与忙碌口径
 * 均收敛于 `@shared/settingSwitchEffect` + `mobile/src/services/sessionSettingController.ts`。
 */
import type { PermissionMode } from '@shared/types';

import { changeMobilePermissionMode } from '../services/sessionSettingController';

export function switchPermissionMode(args: {
  sessionId: string;
  engine: string | undefined;
  /** 切换前的档（同档重选不提示）。 */
  from: PermissionMode;
  to: PermissionMode;
  /** 执行中（running / awaiting，与桌面 `isSettingEffectBusy` 同口径）。 */
  busy: boolean;
  /** 选中即关掉承载它的抽屉/菜单（在异步链之前同步执行）。 */
  closeMenu?: () => void;
}): void {
  void changeMobilePermissionMode(args);
}
