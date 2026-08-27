/** SettingsPage — 查看 + 修改桌面公开设置（像素级对齐桌面设置页的分段控件/开关/卡片行）。 */

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowDown, ArrowUp } from 'lucide-react';

import { BrandSpinner } from '../components/BrandSpinner';
import { EngineIcon } from '../components/EngineIcon';
import { PushDeviceManager } from '../components/PushDeviceManager';
import { PushSettings } from '../components/PushSettings';
import { client } from '../store/remoteStore';
import { useRemoteStore } from '../store/remoteStore';
import type { EngineId, PublicSettings, PublicSettingsPatch, RemoteEngineSettingsCatalog } from '../rpc/protocol';

function encodeBase64Url(json: string): string {
  return btoa(unescape(encodeURIComponent(json))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

const ENGINE_LABELS: Record<string, string> = {
  codex: 'Codex',
  kimi: 'Kimi Code',
  opencode: 'opencode',
  omp: 'Oh My Pi',
  antigravity: 'Antigravity',
  claude: 'Claude',
  dsh: 'DSH',
};

type Category = 'general' | 'permissions' | 'context' | 'engines' | 'notifications' | 'tools' | 'info';

const CATEGORIES: Array<{ id: Category; label: string }> = [
  { id: 'general', label: '通用' },
  { id: 'permissions', label: '权限' },
  { id: 'context', label: '上下文' },
  { id: 'engines', label: '引擎' },
  { id: 'notifications', label: '通知' },
  { id: 'tools', label: '工具' },
  { id: 'info', label: '设备' },
];


function applyPublicSettingsPatch(prev: PublicSettings, patch: PublicSettingsPatch): PublicSettings {
  const engineDefaults = { ...(prev.engineDefaults ?? {}) };
  if (patch.engineDefaults) {
    for (const [engine, entry] of Object.entries(patch.engineDefaults)) {
      if (!entry) continue;
      engineDefaults[engine as EngineId] = { ...engineDefaults[engine as EngineId], ...entry };
    }
  }
  return {
    ...prev,
    ...patch,
    notifications: patch.notifications ? { ...prev.notifications, ...patch.notifications } : prev.notifications,
    vision: patch.vision ? { ...prev.vision, ...patch.vision } : prev.vision,
    browserUse: patch.browserUse ? { ...prev.browserUse, ...patch.browserUse } : prev.browserUse,
    engineDefaults,
  };
}

function Section({ title, children }: { title: string; children: ReactNode }): JSX.Element {
  return (
    <section className="mt-5">
      <div className="mb-2 text-[12px] font-semibold" style={{ color: 'var(--ink-soft)' }}>
        {title}
      </div>
      {children}
    </section>
  );
}

function Segmented({
  value,
  options,
  onChange,
}: {
  value: string;
  options: Array<{ id: string; label: string }>;
  onChange: (id: string) => void;
}): JSX.Element {
  const btnRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [pill, setPill] = useState<{ left: number; top: number; width: number; height: number } | null>(null);

  useLayoutEffect(() => {
    const el = btnRefs.current[value];
    if (!el) return;
    setPill({ left: el.offsetLeft, top: el.offsetTop, width: el.offsetWidth, height: el.offsetHeight });
  }, [value, options]);

  return (
    <div className="relative inline-flex max-w-full flex-wrap items-center gap-0.5 rounded-lg border p-1" style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)' }}>
      {pill && (
        <div
          className="pointer-events-none absolute rounded-md transition-all duration-300 ease-out"
          style={{ left: pill.left, top: pill.top, width: pill.width, height: pill.height, background: 'var(--bg)', boxShadow: '0 1px 4px rgba(0,0,0,.18)' }}
        />
      )}
      {options.map((o) => {
        const active = o.id === value;
        return (
          <button
            key={o.id}
            ref={(el) => {
              btnRefs.current[o.id] = el;
            }}
            onClick={() => onChange(o.id)}
            className="relative rounded-md px-3 py-1.5 text-[12.5px] transition"
            style={{
              color: active ? 'var(--ink)' : 'var(--ink-soft)',
              fontWeight: active ? 500 : 400,
            }}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

function Toggle({ checked, onChange, disabled }: { checked: boolean; onChange: (v: boolean) => void; disabled?: boolean }): JSX.Element {
  return (
    <button
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className="h-5 w-9 shrink-0 rounded-full transition disabled:cursor-not-allowed disabled:opacity-40"
      style={{ background: checked ? 'var(--accent)' : 'var(--bg-active)' }}
      aria-pressed={checked}
    >
      <span
        className="block h-4 w-4 rounded-full bg-white shadow-sm transition"
        style={{ transform: checked ? 'translateX(18px)' : 'translateX(2px)' }}
      />
    </button>
  );
}

function SettingRow({ label, hint, children }: { label: string; hint?: string; children: ReactNode }): JSX.Element {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3" style={{ borderColor: 'var(--line)' }}>
      <div className="min-w-0">
        <div className="text-[13px] font-medium" style={{ color: 'var(--ink)' }}>
          {label}
        </div>
        {hint && (
          <div className="mt-0.5 text-[11.5px]" style={{ color: 'var(--ink-faint)' }}>
            {hint}
          </div>
        )}
      </div>
      <div className="min-w-0 max-w-full">{children}</div>
    </div>
  );
}

function NumberField({
  value,
  onCommit,
  min,
  max,
  step = 1,
}: {
  value: number;
  onCommit: (next: number) => void;
  min: number;
  max: number;
  step?: number;
}): JSX.Element {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);
  const commit = (): void => {
    const raw = draft.trim();
    const n = Math.round(Number(raw));
    const next = raw !== '' && Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : value;
    setDraft(String(next));
    if (next !== value) onCommit(next);
  };
  return (
    <input
      value={draft}
      inputMode="numeric"
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
      }}
      className="w-20 rounded-lg border px-2.5 py-1.5 text-right font-mono text-[12.5px] outline-none"
      style={{ borderColor: 'var(--line)', background: 'var(--bg-input)', color: 'var(--ink)' }}
    />
  );
}

export default function SettingsPage(): JSX.Element {
  const deviceName = useRemoteStore((s) => s.deviceName);
  const deviceId = useRemoteStore((s) => s.deviceId);
  const relayUrl = useRemoteStore((s) => s.relayUrl);
  const hostId = useRemoteStore((s) => s.hostId);
  const hostInfo = useRemoteStore((s) => s.hostInfo);
  const settings = useRemoteStore((s) => s.settings);
  const connState = useRemoteStore((s) => s.connState);
  const showToast = useRemoteStore((s) => s.showToast);
  const unpair = useRemoteStore((s) => s.unpair);
  const updateSettings = useRemoteStore((s) => s.updateSettings);
  const [copying, setCopying] = useState(false);
  const [pushRefreshKey, setPushRefreshKey] = useState(0);
  const [category, setCategory] = useState<Category>('general');
  const [selectedEngine, setSelectedEngine] = useState<string>(settings?.engineOrder[0] ?? 'codex');
  const [catalog, setCatalog] = useState<RemoteEngineSettingsCatalog | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(false);

  const commit = (patch: PublicSettingsPatch): void => {
    if (settings) useRemoteStore.setState({ settings: applyPublicSettingsPatch(settings, patch) });
    void updateSettings(patch);
  };

  const rows: Array<[string, string]> = [
    ['构建', __BUILD_AT__],
    ['主机', hostInfo?.hostName ?? ''],
    ['桌面版本', hostInfo?.appVersion ?? ''],
    ['协议版本', String(settings ? 1 : '')],
    ['中继地址', relayUrl],
    ['设备名称', deviceName],
    ['设备 ID', deviceId || ''],
  ];

  const copyTransferCode = async (): Promise<void> => {
    if (connState !== 'ready' || !client.isConnected()) {
      showToast('请先连接到桌面');
      return;
    }
    setCopying(true);
    try {
      const r = await client.call<{ ticket: string; expiresAt: number }>('device.createTransfer', {}, 20_000);
      const code = `cyberslots-transfer:v1:${encodeBase64Url(JSON.stringify({ v: 1, relay: relayUrl, hostId, ticket: r.ticket, expiresAt: r.expiresAt }))}`;
      await navigator.clipboard.writeText(code);
      showToast('迁移码已复制，10 分钟内有效');
    } catch {
      showToast('生成迁移码失败，请重试');
    } finally {
      setCopying(false);
    }
  };

  useEffect(() => {
    if (category !== 'engines') return;
    let alive = true;
    setCatalogLoading(true);
    client
      .call<RemoteEngineSettingsCatalog>('engine.settingsCatalog', { force: false }, 30_000)
      .then((c) => {
        if (alive) setCatalog(c);
      })
      .catch(() => undefined)
      .finally(() => {
        if (alive) setCatalogLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [category, selectedEngine]);


  if (!settings) {
    return (
      <div className="mx-auto flex h-full w-full max-w-md flex-col items-center justify-center gap-2 px-5" style={{ color: 'var(--ink-faint)' }}>
        <BrandSpinner size={32} />
        <span className="text-[13px]">正在同步设置…</span>
      </div>
    );
  }

  const moveEngine = (index: number, dir: -1 | 1): void => {
    const order = [...settings.engineOrder];
    const to = index + dir;
    if (to < 0 || to >= order.length) return;
    const [item] = order.splice(index, 1);
    if (!item) return;
    order.splice(to, 0, item);
    commit({ engineOrder: order });
  };

  const engineDef = settings.engineDefaults?.[selectedEngine] ?? {};
  const engineModels = catalog?.[selectedEngine]?.models ?? [];
  const selectedModel = engineModels.find((m) => m.value === engineDef.modelId);
  const engineEfforts = selectedModel?.efforts ?? [];


  return (
    <div className="mx-auto flex h-full w-full max-w-md flex-col px-5 py-5" style={{ color: 'var(--ink)' }}>
      <div className="flex items-center justify-between">
        <h1 className="text-lg font-semibold">设置</h1>
        <button onClick={() => (location.hash = '#home')} className="rounded-lg px-3 py-1.5 text-[12.5px]" style={{ border: '1px solid var(--line)', color: 'var(--ink-soft)' }}>
          返回
        </button>
      </div>

        <div className="mt-3 flex flex-wrap gap-1.5">
          {CATEGORIES.map((c) => (
            <button
              key={c.id}
              onClick={() => setCategory(c.id)}
              className="rounded-lg px-3 py-1.5 text-[12.5px] transition"
              style={{
                background: category === c.id ? 'var(--bg-active)' : 'var(--bg-panel)',
                border: '1px solid var(--line)',
                color: category === c.id ? 'var(--ink)' : 'var(--ink-soft)',
                fontWeight: category === c.id ? 500 : 400,
              }}
            >
              {c.label}
            </button>
          ))}
        </div>


      <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto pb-4">
          {category === 'general' && (
            <>
        {/* 通用 */}
        <Section title="通用">
          <div className="space-y-3">
            <SettingRow label="语言">
              <Segmented
                value={settings.language}
                options={[
                  { id: 'zh', label: '中文' },
                  { id: 'en', label: 'English' },
                ]}
                onChange={(language) => commit({ language: language as PublicSettings['language'] })}
              />
            </SettingRow>
            <SettingRow label="主题">
              <Segmented
                value={settings.themeMode}
                options={[
                  { id: 'light', label: '浅色' },
                  { id: 'white', label: '白色' },
                  { id: 'dark', label: '深色' },
                  { id: 'system', label: '跟随系统' },
                ]}
                onChange={(themeMode) => commit({ themeMode: themeMode as PublicSettings['themeMode'] })}
              />
            </SettingRow>
            <SettingRow label="关闭窗口时" hint="Windows 桌面端生效">
              <Segmented
                value={settings.closeBehavior}
                options={[
                  { id: 'tray', label: '缩到托盘' },
                  { id: 'quit', label: '直接退出' },
                ]}
                onChange={(closeBehavior) => commit({ closeBehavior: closeBehavior as PublicSettings['closeBehavior'] })}
              />
            </SettingRow>
            <SettingRow label="回合超时（分钟）" hint="0 = 关闭，最大 720">
              <NumberField
                value={settings.engineTurnTimeoutMin}
                min={0}
                max={720}
                onCommit={(engineTurnTimeoutMin) => commit({ engineTurnTimeoutMin })}
              />
            </SettingRow>
          </div>
        </Section>

            </>
          )}

          {category === 'permissions' && (
            <>
        {/* 权限 */}
        <Section title="权限">
          <div className="space-y-3">
            <SettingRow label="默认计划模式">
              <Segmented
                value={settings.defaultPlanMode ? 'plan' : 'agent'}
                options={[
                  { id: 'agent', label: 'Agent' },
                  { id: 'plan', label: 'Plan' },
                ]}
                onChange={(v) => commit({ defaultPlanMode: v === 'plan' })}
              />
            </SettingRow>
            <SettingRow label="默认权限">
              <Segmented
                value={settings.defaultPermissionMode}
                options={[
                  { id: 'default', label: '手动' },
                  { id: 'auto', label: '自动' },
                  { id: 'yolo', label: 'YOLO' },
                ]}
                onChange={(defaultPermissionMode) => commit({ defaultPermissionMode: defaultPermissionMode as PublicSettings['defaultPermissionMode'] })}
              />
            </SettingRow>
          </div>
        </Section>
            </>
          )}


          {category === 'context' && (
            <>
        {/* 上下文 */}
        <Section title="上下文">
          <div className="space-y-3">
            <SettingRow label="自动压缩阈值" hint="上下文占用达该比例时自动压缩；0 = 关闭">
              <Segmented
                value={String(settings.autoCompactRatio)}
                options={[
                  { id: '0', label: '关闭' },
                  { id: '50', label: '50%' },
                  { id: '60', label: '60%' },
                  { id: '70', label: '70%' },
                  { id: '80', label: '80%' },
                  { id: '90', label: '90%' },
                  { id: '95', label: '95%' },
                ]}
                onChange={(v) => commit({ autoCompactRatio: Number(v) })}
              />
            </SettingRow>
          </div>
        </Section>

            </>
          )}

          {category === 'engines' && (
            <>
          {/* 引擎 */}
          <Section title="引擎">
            <div className="overflow-hidden rounded-xl border" style={{ borderColor: 'var(--line)' }}>
              {settings.engineOrder.map((id, i) => (
                <div
                  key={id}
                  className="flex items-center justify-between gap-2 px-3 py-2"
                  style={{ borderTop: i > 0 ? '1px solid var(--line)' : undefined, background: i % 2 === 0 ? 'var(--bg-panel)' : 'transparent' }}
                >
                  <span className="flex min-w-0 items-center gap-2 text-[12.5px]" style={{ color: 'var(--ink)' }}>
                    <EngineIcon engine={id} size={14} className="shrink-0" />
                    <span className="truncate">{ENGINE_LABELS[id] ?? id}</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1">
                    <button
                      onClick={() => moveEngine(i, -1)}
                      disabled={i === 0}
                      className="rounded-md p-1 disabled:opacity-30"
                      style={{ color: 'var(--ink-soft)' }}
                      aria-label="上移"
                    >
                      <ArrowUp size={14} />
                    </button>
                    <button
                      onClick={() => moveEngine(i, 1)}
                      disabled={i === settings.engineOrder.length - 1}
                      className="rounded-md p-1 disabled:opacity-30"
                      style={{ color: 'var(--ink-soft)' }}
                      aria-label="下移"
                    >
                      <ArrowDown size={14} />
                    </button>
                  </span>
                </div>
              ))}
            </div>
            <p className="mt-1.5 text-[11px]" style={{ color: 'var(--ink-faint)' }}>
              新会话引擎顺序，与桌面设置页一致。
            </p>
          </Section>

          <Section title="引擎默认">
            <div className="flex flex-wrap gap-1.5">
              {settings.engineOrder.map((id) => (
                <button
                  key={id}
                  onClick={() => setSelectedEngine(id)}
                  className="rounded-lg px-3 py-1.5 text-[12.5px] transition"
                  style={{
                    background: selectedEngine === id ? 'var(--bg-active)' : 'var(--bg-panel)',
                    border: '1px solid var(--line)',
                    color: selectedEngine === id ? 'var(--ink)' : 'var(--ink-soft)',
                    fontWeight: selectedEngine === id ? 500 : 400,
                  }}
                >
                  {ENGINE_LABELS[id] ?? id}
                </button>
              ))}
            </div>

            {catalogLoading ? (
              <div className="mt-3 rounded-xl border px-4 py-4 text-[12px]" style={{ borderColor: 'var(--line)', color: 'var(--ink-faint)' }}>
                正在加载模型目录
              </div>
            ) : (
              <div className="mt-3 space-y-3">
                <SettingRow label="默认模型" hint="不设置则跟随引擎默认">
                  <select
                    value={engineDef.modelId ?? ''}
                    onChange={(e) => {
                      const modelId = e.target.value;
                      commit({ engineDefaults: { ...settings.engineDefaults, [selectedEngine]: { ...engineDef, modelId: modelId || undefined, effort: '' } } });
                    }}
                    className="max-w-full rounded-lg border px-2 py-1.5 font-mono text-[12px] outline-none"
                    style={{ borderColor: 'var(--line)', background: 'var(--bg-input)', color: 'var(--ink)' }}
                  >
                    <option value="">跟随默认</option>
                    {engineModels.map((m) => (
                      <option key={m.value} value={m.value}>
                        {m.label}
                      </option>
                    ))}
                  </select>
                </SettingRow>
                <SettingRow label="思考深度" hint="模型支持时可选">
                  <select
                    value={engineDef.effort ?? ''}
                    onChange={(e) => {
                      const effort = e.target.value;
                      commit({ engineDefaults: { ...settings.engineDefaults, [selectedEngine]: { ...engineDef, effort: effort || undefined } } });
                    }}
                    disabled={!engineEfforts.length}
                    className="max-w-full rounded-lg border px-2 py-1.5 font-mono text-[12px] outline-none disabled:opacity-40"
                    style={{ borderColor: 'var(--line)', background: 'var(--bg-input)', color: 'var(--ink)' }}
                  >
                    <option value="">跟随默认</option>
                    {engineEfforts.map((ef) => (
                      <option key={ef} value={ef}>
                        {ef}
                      </option>
                    ))}
                  </select>
                </SettingRow>
              </div>
            )}
          </Section>
            </>
          )}

          {category === 'notifications' && (
            <>
        {/* 通知 */}
        <Section title="通知">
          <div className="space-y-3">
            <SettingRow label="任务完成时通知">
              <Toggle checked={settings.notifications.taskComplete} onChange={(v) => commit({ notifications: { ...settings.notifications, taskComplete: v } })} />
            </SettingRow>
            <SettingRow label="审批/提问时通知">
              <Toggle checked={settings.notifications.question} onChange={(v) => commit({ notifications: { ...settings.notifications, question: v } })} />
            </SettingRow>
            <SettingRow label="出错时通知">
              <Toggle checked={settings.notifications.error} onChange={(v) => commit({ notifications: { ...settings.notifications, error: v } })} />
            </SettingRow>
          </div>
        </Section>

        {/* 手机系统通知（Web Push） */}
        <PushSettings key={pushRefreshKey} />
        <PushDeviceManager onChanged={() => setPushRefreshKey((k) => k + 1)} />
            </>
          )}


          {category === 'tools' && (
            <>
        {/* 工具 */}
        <Section title="工具">
          <div className="space-y-3">
            <SettingRow label="视觉转写" hint="给纯文本模型补眼睛">
              <Toggle checked={settings.vision.enabled} onChange={(v) => commit({ vision: { ...settings.vision, enabled: v } })} />
            </SettingRow>
            <SettingRow label="浏览器工具" hint="受管 Chrome / 日常浏览器 / 内置浏览器">
              <Toggle checked={settings.browserUse.enabled} onChange={(v) => commit({ browserUse: { ...settings.browserUse, enabled: v } })} />
            </SettingRow>
            {settings.browserUse.enabled && (
              <SettingRow label="浏览器模式">
                <Segmented
                  value={settings.browserUse.mode}
                  options={[
                    { id: 'managed', label: '受管' },
                    { id: 'everyday', label: '日常' },
                    { id: 'builtin', label: '内置' },
                  ]}
                  onChange={(mode) => commit({ browserUse: { ...settings.browserUse, mode: mode as PublicSettings['browserUse']['mode'] } })}
                />
              </SettingRow>
            )}
            <SettingRow label="桌面控制" hint="Computer Use">
              <Toggle checked={settings.computerUse} onChange={(v) => commit({ computerUse: v })} />
            </SettingRow>
            {settings.computerUse && (
              <SettingRow label="桌面控制模式">
                <Segmented
                  value={settings.computerUseMode}
                  options={[
                    { id: 'foreground', label: '前台' },
                    { id: 'background', label: '后台' },
                  ]}
                  onChange={(computerUseMode) => commit({ computerUseMode: computerUseMode as PublicSettings['computerUseMode'] })}
                />
              </SettingRow>
            )}
            <SettingRow label="Kimi 优先 KAP">
              <Toggle checked={settings.kimiPreferKap} onChange={(v) => commit({ kimiPreferKap: v })} />
            </SettingRow>
            {settings.dshEnabled !== undefined && (
              <SettingRow label="DSH 引擎">
                <Toggle checked={settings.dshEnabled} onChange={(v) => commit({ dshEnabled: v })} />
              </SettingRow>
            )}
          </div>
        </Section>

            </>
          )}

          {category === 'info' && (
            <>
        {/* 设备信息 */}
        <Section title="设备信息">
          <div className="overflow-hidden rounded-xl border" style={{ borderColor: 'var(--line)' }}>
            {rows.map(([k, v], i) => (
              <div
                key={k}
                className="flex items-baseline justify-between gap-3 px-3 py-2.5 text-[12.5px]"
                style={{ background: i % 2 === 0 ? 'var(--bg-panel)' : 'transparent' }}
              >
                <span style={{ color: 'var(--ink-faint)' }}>{k}</span>
                <span className="min-w-0 truncate font-mono text-[11px]">{v}</span>
              </div>
            ))}
          </div>
        </Section>

        {/* 配对与迁移 */}
        <div className="mt-5 rounded-xl border p-3 text-[11.5px]" style={{ borderColor: 'var(--line)', color: 'var(--ink-faint)' }}>
          如果你把 PWA「安装到桌面」后发现要重新配对：先在已配对的浏览器页签打开本页，点下面复制迁移码，再到桌面 PWA 的配对页粘贴即可；迁移码 10 分钟内有效、只可使用一次。
        </div>

        <button
          onClick={() => void copyTransferCode()}
          disabled={copying || connState !== 'ready'}
          className="mt-3 w-full rounded-xl py-2.5 text-[13.5px] font-medium text-white"
          style={{ background: 'var(--accent)', opacity: copying || connState !== 'ready' ? 0.5 : 1 }}
        >
          {copying ? '生成中' : '复制迁移码（用于桌面 PWA）'}
        </button>

        <button
          onClick={() => {
            if (!window.confirm('断开配对？下次使用需重新扫码。')) return;
            unpair();
            location.hash = '#pair';
          }}
          className="mt-4 w-full rounded-xl py-2.5 text-[13.5px]"
          style={{ border: '1px solid var(--err)', color: 'var(--err)' }}
        >
          断开配对
        </button>

        <div className="mt-6 pb-2 text-center text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
          CyberSlots Remote  Phase 1
        </div>
            </>
          )}
      </div>
    </div>
  );
}
