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
import type { EngineId, PermissionMode } from '@shared/types';

import { useChatStore } from '../store/chatStore';

/** 无交互式审批、`default` 档不可用的引擎（antigravity headless）。Record 表而非
 *  engine 字面量比较（契约 311/450）。 */
const NO_MANUAL_APPROVAL_ENGINES: Partial<Record<EngineId, true>> = { antigravity: true };

export interface PermissionModesView {
  /** 引擎声明的可选档位（未声明 = 全量兜底）。 */
  options: PermissionMode[];
  /** 当前档（不在值域内时收敛到首档，避免显示一个不可选的档）。 */
  current: PermissionMode;
  /** 是否渲染权限入口：只有一档 = 没有可切换的权限面（Pi）。 */
  visible: boolean;
  /** 该档是否被引擎形态禁用（antigravity 的 default）。 */
  isDisabled: (mode: PermissionMode) => boolean;
  /** 选中指定档位（运行中切换会弹生效说明）。 */
  select: (mode: PermissionMode) => void;
  /** 加号菜单的循环切换（antigravity 跳过 default）。 */
  cycle: () => void;
}

export function usePermissionModes(sessionId: string): PermissionModesView {
  const ui = useChatStore((s) => s.ui[sessionId]);
  const engine = useChatStore((s) => s.sessions.find((m) => m.id === sessionId)?.engine);
  const effectBusy = useChatStore((s) => {
    const st = s.sessions.find((m) => m.id === sessionId)?.status;
    return st === 'running' || st === 'awaiting';
  });
  const setMode = useChatStore((s) => s.setMode);
  // runtime 未声明时按引擎能力面兜底（单一真源）：Pi → ['default']，其余三档。
  // engine 缺失（无会话 meta）时给空值域 → 权限入口隐藏，不猜别家语义。
  const fallback = engine ? [...permissionModesFor(engine)] : [];
  const options = ui?.modes.available?.length ? ui.modes.available : fallback;
  const rawCurrent = ui?.modes.current ?? 'default';
  const current = options.includes(rawCurrent) ? rawCurrent : (options[0] ?? 'default');
  const visible = options.length > 1;
  const noManual = !!engine && NO_MANUAL_APPROVAL_ENGINES[engine] === true;

  const isDisabled = useCallback((mode: PermissionMode) => noManual && mode === 'default', [noManual]);

  const select = useCallback(
    (mode: PermissionMode) => {
      if (isDisabled(mode)) return;
      if (effectBusy && mode !== current) {
        useChatStore.getState().raiseSettingEffectNotice(engine, 'permission');
      }
      void setMode(mode);
    },
    [current, effectBusy, engine, isDisabled, setMode],
  );

  const cycle = useCallback(() => {
    const opts = noManual ? options.filter((m) => m !== 'default') : options;
    if (opts.length <= 1) return;
    const idx = opts.indexOf(current);
    const next = opts[(idx + 1) % opts.length]!;
    select(next);
  }, [current, noManual, options, select]);

  return { options, current, visible, isDisabled, select, cycle };
}
