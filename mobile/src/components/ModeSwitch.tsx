import { useT } from '../i18n';
import type { PermissionMode, SessionRuntimeView } from '../rpc/protocol';
import { haptics } from '../services/haptics';
import { changeMobilePermissionMode, type MobileToastFn } from '../services/sessionSettingController';
import { getRuntimePushGen } from '../store/remoteRuntimePush';
import { client, loadRuntime, useRemoteStore } from '../store/remoteStore';
import { MobileSelect } from './SelectSheet';

/**
 * ModeSwitch — 权限模式 + 计划模式开关（兼容保留导出；生产入口已迁移至 `MobilePermissionTrigger` 与 `MobileSelect`）。
 * 权限写入仍走单出口 `sessionSettingController`。
 * @deprecated Compatibility export retained for legacy tests; production mounts `MobilePermissionTrigger` / `MobileSelect`.
 */
export function ModeSwitch({
  sessionId,
  runtime,
  engine,
  busy,
  onToast,
}: {
  sessionId: string;
  runtime: SessionRuntimeView | undefined;
  engine?: string;
  busy?: boolean;
  onToast: MobileToastFn;
}): JSX.Element | null {
  const t = useT();
  const resolvedEngine = useRemoteStore((s) => engine ?? s.sessions.find((m) => m.id === sessionId)?.engine);
  if (!runtime) return null;
  const refresh = (): void => {
    const expectedPushGen = getRuntimePushGen(sessionId);
    void loadRuntime(sessionId)
      .then((v) => useRemoteStore.getState().setRuntime(sessionId, v, { expectedPushGen }))
      .catch(() => undefined);
  };
  const modeLabel = (m: PermissionMode): string => {
    if (m === 'default') return t('permAsk');
    if (m === 'auto') return t('permAuto');
    return 'YOLO';
  };
  const currentMode = runtime.modes?.current ?? 'default';
  const permissionOptions = runtime.modes?.available?.length
    ? runtime.modes.available
    : [currentMode];
  return (
    <div className="flex items-center gap-1.5">
      {permissionOptions.length > 1 && (
        <MobileSelect
          title={t('permission')}
          value={currentMode}
          options={permissionOptions.map((m) => ({
            value: m,
            label: modeLabel(m),
          }))}
          onChange={(mode) => {
            void changeMobilePermissionMode({
              sessionId,
              engine: resolvedEngine,
              from: currentMode,
              to: mode,
              busy,
              onToast,
            });
          }}
          searchable={false}
          className="px-2 py-1 text-[11.5px]"
        />
      )}
      <button
        onClick={() => {
          haptics.impact('light');
          void client
            .call('session.setPlanMode', { sessionId, active: !runtime.modes.planMode }, 60_000)
            .then((r) => {
              const effective = r && typeof r === 'object' && 'planMode' in r ? Boolean(r.planMode) : !runtime.modes.planMode;
              if (effective !== runtime.modes.planMode) {
                onToast(effective ? t('planModeToastOn') : t('planModeToastOff'));
              }
              refresh();
            })
            .catch(() => onToast(t('planModeNotSupported')));
        }}
        className="rounded-full border border-line px-2.5 py-1 text-[11px] font-medium shadow-sm transition active:scale-95"
        style={{
          background: runtime.modes.planMode ? 'var(--accent)' : 'var(--bg-panel)',
          color: runtime.modes.planMode ? '#fff' : 'var(--ink-soft)',
        }}
      >
        {t('permModePlan')}
      </button>
    </div>
  );
}
