import type { PermissionMode, SessionRuntimeView } from '../rpc/protocol';
import { client } from '../store/remoteStore';

/** 模型显示名 —— 同桌面 modelDisplayLabel 的精简版：目录 displayName 不可得时，
 *  对带 provider/ 前缀的 slug（opencode/omp/dsh 等）去前缀只显示模型名；
 *  kimi/codex/claude 的 id 本身无前缀，原样显示。 */
export function modelDisplayLabel(engine: string | undefined, id: string): string {
  if (!id) return '';
  if (engine === 'kimi' || engine === 'codex' || engine === 'claude') return id;
  const slash = id.indexOf('/');
  if (slash > 0 && slash < id.length - 1) return id.slice(slash + 1);
  return id;
}

/** ModelPicker — 模型选择（runtime.models；running 切换 toast 下一条生效）。
 *  选项显示名去 provider/ 前缀（同桌面），提交仍用完整 slug。 */
export function ModelPicker({ sessionId, runtime, onToast }: { sessionId: string; runtime: SessionRuntimeView | undefined; onToast: (s: string) => void }): JSX.Element | null {
  if (!runtime) return null;
  const label = (id: string): string => modelDisplayLabel(undefined, id);
  return (
    <select
      value={runtime.models.current}
      onChange={(e) => {
        void client.call('session.setModel', { sessionId, modelId: e.target.value }, 60_000).catch(() => onToast('切换失败'));
        onToast('已切换 · 下一条消息生效');
      }}
      className="max-w-[38vw] truncate rounded-lg px-2 py-1 text-[11.5px] outline-none"
      style={{ background: 'var(--bg-input)', border: '1px solid var(--line)', color: 'var(--ink)' }}
    >
      {!runtime.models.available.includes(runtime.models.current) && (
        <option value={runtime.models.current}>{label(runtime.models.current)}</option>
      )}
      {runtime.models.available.map((m) => (
        <option key={m} value={m}>
          {label(m)}
        </option>
      ))}
    </select>
  );
}

/** EffortPicker — 思考深度（runtime.thinking 缺省 = 不支持，隐藏）。 */
export function EffortPicker({ sessionId, runtime, onToast }: { sessionId: string; runtime: SessionRuntimeView | undefined; onToast: (s: string) => void }): JSX.Element | null {
  if (!runtime?.thinking) return null;
  return (
    <select
      value={runtime.thinking.current}
      onChange={(e) => {
        void client
          .call('session.setEffort', { sessionId, effort: e.target.value || null }, 60_000)
          .then(() => client.call('session.getRuntime', { sessionId }, 60_000))
          .catch(() => onToast('切换失败'));
        onToast('已切换 · 下一条消息生效');
      }}
      className="rounded-lg px-2 py-1 text-[11.5px] outline-none"
      style={{ background: 'var(--bg-input)', border: '1px solid var(--line)', color: 'var(--ink)' }}
    >
      <option value="">默认</option>
      {runtime.thinking.available.map((m) => (
        <option key={m} value={m}>
          {m}
        </option>
      ))}
    </select>
  );
}

const MODE_LABELS: Record<PermissionMode, string> = { default: '普通', auto: '自动', yolo: 'YOLO' };

/** ModeSwitch — 权限模式 + 计划模式开关（可用值以 runtime.modes 为准）。 */
export function ModeSwitch({ sessionId, runtime, onToast }: { sessionId: string; runtime: SessionRuntimeView | undefined; onToast: (s: string) => void }): JSX.Element | null {
  if (!runtime) return null;
  const refresh = (): void => {
    void client.call('session.getRuntime', { sessionId }, 60_000).catch(() => undefined);
  };
  return (
    <div className="flex items-center gap-1.5">
      <select
        value={runtime.modes.current}
        onChange={(e) => {
          void client.call('session.setMode', { sessionId, mode: e.target.value }, 60_000).then(refresh).catch(() => onToast('切换失败'));
        }}
        className="rounded-lg px-2 py-1 text-[11.5px] outline-none"
        style={{ background: 'var(--bg-input)', border: '1px solid var(--line)', color: 'var(--ink)' }}
      >
        {(runtime.modes.available.length ? runtime.modes.available : [runtime.modes.current]).map((m) => (
          <option key={m} value={m}>
            {MODE_LABELS[m] ?? m}
          </option>
        ))}
      </select>
      <button
        onClick={() => {
          void client
            .call('session.setPlanMode', { sessionId, active: !runtime.modes.planMode }, 60_000)
            .then((r) => {
              const effective = (r as { planMode?: boolean })?.planMode;
              if (effective !== runtime.modes.planMode) onToast(effective ? 'Plan 已开启' : 'Plan 已关闭');
              refresh();
            })
            .catch(() => onToast('该引擎不支持 Plan'));
        }}
        className="rounded-full px-2 py-1 text-[11px]"
        style={{
          background: runtime.modes.planMode ? 'var(--accent)' : 'transparent',
          color: runtime.modes.planMode ? '#fff' : 'var(--ink-faint)',
          border: '1px solid var(--line)',
        }}
      >
        Plan
      </button>
    </div>
  );
}
