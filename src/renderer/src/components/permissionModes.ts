/**
 * usePermissionModes — 权限档位值域/当前档/可见性/切换的单一读取口。
 *
 * 真源 = 引擎 `modes.update.available`；未收到 runtime 声明时按
 * `@shared/permissionModes.permissionModesFor(engine)` 兜底（Pi → ['default']，
 * 其余引擎现有三档）。禁止在消费点写 engine 特判。
 *
 * 为什么单独成文件：底栏 PermissionPicker、加号菜单的「权限」行与父组件的可见性
 * 判定需要**同一份**计算；三处各写一遍会把 Composer 的分支/语句推高（体量棘轮），
 * 也容易让三处对「引擎声明了几档」得出不同结论。
 */

import { useCallback } from 'react';

import { permissionModesFor } from '@shared/permissionModes';
import type { PermissionMode } from '@shared/types';

import { useChatStore } from '../store/chatStore';

export interface PermissionModesView {
  /** 引擎声明的可选档位（未声明 = 全量兜底）。 */
  options: PermissionMode[];
  /** 当前档（不在值域内时收敛到首档，避免显示一个不可选的档）。 */
  current: PermissionMode;
  /** 是否渲染权限入口：只有一档 = 没有可切换的权限面（Pi）。 */
  visible: boolean;
  /** 选中指定档位（运行中切换会弹生效说明）。 */
  select: (mode: PermissionMode) => void;
  /** 加号菜单的循环切换。 */
  cycle: () => void;
}

export function usePermissionModes(sessionId: string): PermissionModesView {
  const modesAvailable = useChatStore((s) => s.ui[sessionId]?.modes.available);
  const modesCurrent = useChatStore((s) => s.ui[sessionId]?.modes.current);
  const engine = useChatStore((s) => s.sessions.find((m) => m.id === sessionId)?.engine);
  const metaMode = useChatStore((s) => s.sessions.find((m) => m.id === sessionId)?.permissionMode);
  const effectBusy = useChatStore((s) => {
    const st = s.sessions.find((m) => m.id === sessionId)?.status;
    return st === 'running' || st === 'awaiting';
  });
  const setMode = useChatStore((s) => s.setMode);
  // runtime 未声明时按引擎能力面兜底（单一真源）：Pi → ['default']，其余三档。
  // engine 缺失（无会话 meta）时给空值域 → 权限入口隐藏，不猜别家语义。
  const fallback = engine ? [...permissionModesFor(engine)] : [];
  const options = modesAvailable?.length ? modesAvailable : fallback;
  const rawCurrent = modesCurrent ?? metaMode ?? 'default';
  const current = options.includes(rawCurrent) ? rawCurrent : (options[0] ?? 'default');
  const visible = options.length > 1;

  const select = useCallback(
    (mode: PermissionMode) => {
      if (effectBusy && mode !== current) {
        useChatStore.getState().raiseSettingEffectNotice(engine, 'permission');
      }
      void setMode(mode, sessionId);
    },
    [current, effectBusy, engine, sessionId, setMode],
  );

  const cycle = useCallback(() => {
    if (options.length <= 1) return;
    const idx = options.indexOf(current);
    const next = options[(idx + 1) % options.length]!;
    select(next);
  }, [current, options, select]);

  return { options, current, visible, select, cycle };
}
