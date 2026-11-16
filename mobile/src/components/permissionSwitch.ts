/**
 * 手机端「切换权限模式」的唯一出口：`session.setMode` → 刷新 runtime → 执行中给
 * 「生效时机」说明。
 *
 * 判定唯一真源在 `@shared/permissionSwitchEffect`（即时放行 / 回合结束后重启 / 下一条
 * 消息起生效）；本文件只做 kind → 本地化文案键的映射，**不得**按引擎名分派（契约 311）。
 * 桌面 `SettingEffectToast` 的逐引擎文案更长，但时机口径同源。
 *
 * 为什么抽成模块：把这段塞回会话页会让基线封顶的 `SessionPage.tsx` 继续膨胀
 *（arch-budget 棘轮），也容易被第二个权限入口再抄一份。
 */
import type { PermissionMode } from '@shared/types';
import { permissionSwitchEffect, type PermissionSwitchEffect } from '@shared/permissionSwitchEffect';

import { translate, useI18nStore, type MobileMsgKey } from '../i18n';
import type { SessionRuntimeView } from '../rpc/protocol';
import { getRuntimePushGen } from '../store/remoteRuntimePush';
import { client, useRemoteStore } from '../store/remoteStore';

const EFFECT_KEYS: Record<PermissionSwitchEffect, MobileMsgKey> = {
  live: 'settingEffectPermLive',
  'live-pending': 'settingEffectPermLivePending',
  'omp-yolo': 'settingEffectPermOmpYolo',
  'turn-end': 'settingEffectPermTurnEnd',
  'next-turn': 'settingEffectPermNextTurn',
  none: 'settingEffectPermNone',
};

export function switchPermissionMode(args: {
  sessionId: string;
  engine: string | undefined;
  /** 切换前的档（同档重选不提示）。 */
  from: PermissionMode;
  to: PermissionMode;
  /** 执行中（running / awaiting，与桌面 `effectBusy` 同口径）。 */
  busy: boolean;
  /** 选中即关掉承载它的抽屉/菜单（在异步链之前同步执行）。 */
  closeMenu?: () => void;
}): void {
  const { sessionId, engine, from, to, busy, closeMenu } = args;
  closeMenu?.();
  void client
    .call('session.setMode', { sessionId, mode: to }, 60_000)
    .then(() => {
      const expectedPushGen = getRuntimePushGen(sessionId);
      return client.call('session.getRuntime', { sessionId }, 60_000).then((v) => ({ v, expectedPushGen }));
    })
    .then(({ v, expectedPushGen }) => {
      useRemoteStore.getState().setRuntime(sessionId, v as SessionRuntimeView, { expectedPushGen });
      // 空闲态不弹：切换即生效，不必每次点选都给一条提示（与桌面同口径）。
      if (busy && to !== from) {
        const effect = permissionSwitchEffect(engine, to);
        useRemoteStore.getState().showToast(translate(EFFECT_KEYS[effect]), { duration: 4500 });
      }
    })
    .catch(() => {
      const en = useI18nStore.getState().locale === 'en';
      useRemoteStore.getState().showToast(en ? 'Failed to switch' : '切换失败');
    });
}
