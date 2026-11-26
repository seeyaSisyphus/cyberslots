/**
 * MobilePermissionTrigger — 手机端 Sidechat 底栏权限档位切换钮。
 *
 * 与主会话 `PermissionInlineTrigger` 保持同款视觉与语义（契约 479）：
 *  - 可用档位 ≤ 1（如 Pi 仅 default）时整颗隐藏；
 *  - 未收到 runtime 前以 `@shared/permissionModes.permissionModesFor` 兜底、
 *    当前档优先取 runtime，其次取分支继承的 `fallbackMode`；
 *  - 切换统一委托 `switchPermissionMode`（`session.setMode` → 刷新 runtime → 运行中提示生效时机）。
 */
import { Flame, Hand, ShieldCheck } from 'lucide-react';
import { normalizeEngineId } from '@shared/domain/engine';
import { permissionModesFor } from '@shared/permissionModes';
import type { PermissionMode } from '@shared/types';
import { useT } from '../i18n';
import type { SessionRuntimeView } from '../rpc/protocol';
import { switchPermissionMode } from './permissionSwitch';
import { MobileSelect } from './SelectSheet';

function modeLabel(mode: PermissionMode, t: ReturnType<typeof useT>): string {
  if (mode === 'auto') return t('permAuto');
  if (mode === 'yolo') return 'YOLO';
  return t('permAsk');
}

export function MobilePermissionTrigger({
  sessionId,
  engine,
  runtime,
  fallbackMode,
  busy,
}: {
  sessionId: string;
  engine: string;
  runtime: SessionRuntimeView | undefined;
  fallbackMode?: PermissionMode;
  busy: boolean;
}): JSX.Element | null {
  const t = useT();
  const engineId = normalizeEngineId(engine);
  const modes = runtime?.modes?.available?.length
    ? runtime.modes.available
    : engineId
      ? [...permissionModesFor(engineId)]
      : [];
  if (modes.length <= 1) return null;
  const rawCurrent = runtime?.modes?.current ?? fallbackMode ?? 'default';
  const mode = modes.includes(rawCurrent) ? rawCurrent : (modes[0] ?? 'default');
  const PermIcon = mode === 'yolo' ? Flame : mode === 'auto' ? ShieldCheck : Hand;
  const tint = mode === 'yolo' ? 'var(--warn)' : mode === 'auto' ? 'var(--ok)' : 'var(--info)';
  return (
    <MobileSelect
      title={t('permission')}
      value={mode}
      options={modes.map((m) => ({ value: m, label: modeLabel(m, t) }))}
      onChange={(m) =>
        switchPermissionMode({
          sessionId,
          engine,
          from: mode,
          to: m,
          busy,
        })
      }
      searchable={false}
      renderTrigger={(_selected, handleOpen) => (
        <button
          type="button"
          onPointerDown={(e) => e.preventDefault()}
          onClick={handleOpen}
          aria-label={t('permission')}
          className="flex h-8 w-8 shrink-0 items-center justify-center self-center rounded-full transition active:bg-bg-hover active:scale-90"
          style={{ color: tint }}
        >
          <PermIcon size={15} />
        </button>
      )}
    />
  );
}
