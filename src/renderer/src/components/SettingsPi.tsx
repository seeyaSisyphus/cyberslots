/**
 * SettingsPi — 设置页 Pi 引擎子页的只读快照卡 + CLI 路径覆盖。
 *
 * 为什么单独成文件：SettingsView 已是体量棘轮在册的大文件；Pi 的桌面注册面
 * 集中在「CLI 路径 / 安装态 / 模型目录来源」三件事，独立组件便于定向测试。
 *
 * 三条纪律：
 *  ① 凭据与模型目录由 Pi 自身管理（`~/.pi`），本程序只读版本/可执行路径，
 *     不写用户全局配置；
 *  ② 模型目录由 Pi 的 `get_available_models` 提供（活会话或主进程一次性只读探针）。
 *     空目录如实说明来源与影响，绝不借用别家目录/静态表；
 *  ③ 版本与升级入口不在这里重复造一套 —— 由通用「引擎版本」区块
 *     （`EngineCliVersionSection`）承载。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FileLock2, RefreshCw } from 'lucide-react';

import { engineManifest, type EngineModelCatalogSource } from '@shared/engines';
import { modelProviderLabel } from '@shared/modelCatalog';
import type { EngineConfigsSnapshot, EngineId, PiConfigModelView, PiConfigSnapshot } from '@shared/types';
import { useT } from '../i18n';
import { useChatStore } from '../store/chatStore';
import { resetPiCatalogRevision } from '../store/piCatalogRevision';
import { BrandSpinner } from './brand';
import { AntigravityConfigCard } from './SettingsAntigravity';
import { ModelVisibility } from './SettingsEngineCards';

export function PiConfigCard({
  snap,
  onSnap,
}: {
  snap: PiConfigSnapshot | undefined;
  /** 保存 CLI 路径后把新快照写回父级 EnginePane（否则版本/CLI 行仍显示旧值）。 */
  onSnap?: (snap: EngineConfigsSnapshot) => void;
}): JSX.Element {
  const t = useT();
  const settings = useChatStore((s) => s.settings);
  const saveSettings = useChatStore((s) => s.saveSettings);
  const refreshEngineConfigsTracked = useChatStore((s) => s.refreshEngineConfigsTracked);
  const loadPiCatalog = useChatStore((s) => s.loadPiCatalog);
  const storeModels = useChatStore((s) => s.piModels);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(false);
  // 目录请求代际：A pending → blur B 后，A 的迟到结果不得覆盖 B 的错误/loading。
  const catalogReq = useRef(0);
  const cliPath = settings?.piCliPath ?? '';
  const [cliDraft, setCliDraft] = useState(cliPath);
  useEffect(() => setCliDraft(cliPath), [cliPath]);
  // Pi 设置页是「目录消费点」：进入时懒拉一次（无活会话 → 主进程一次性只读探针）。
  // 不在 app 启动时预热，避免为从不使用 Pi 的用户白起进程。
  const refreshCatalog = useCallback(
    (force: boolean): void => {
      const seq = ++catalogReq.current;
      setCatalogLoading(true);
      void loadPiCatalog(force)
        .then((snap) => {
          if (seq === catalogReq.current) setCatalogError(snap?.error ?? null);
        })
        .finally(() => {
          if (seq === catalogReq.current) setCatalogLoading(false);
        });
    },
    [loadPiCatalog],
  );
  useEffect(() => {
    refreshCatalog(false);
  }, [refreshCatalog]);
  // 路径变更 → 存盘后重拉快照（主进程探测缓存按入口 keying）。
  const saveCliPath = (): void => {
    const next = cliDraft.trim();
    if (next === cliPath) return;
    void saveSettings({ piCliPath: next })
      .then(async () => {
        // 路径变了：旧目录不再代表新入口 —— 先清展示态（连同 revision），再重拉快照/目录。
        // 主进程侧 warmPiCatalog 也会按路径键作废旧缓存（防旧模型冒充新路径）。
        useChatStore.setState({ piModels: [] });
        resetPiCatalogRevision();
        // 配置快照与目录探针**并行**发起：新路径的 force 目录请求不得等旧配置快照。
        const configPromise = refreshEngineConfigsTracked(true);
        refreshCatalog(true);
        const next = await configPromise;
        // 迟到的旧 A 快照不得回写 CLI/版本行；只有最新代际才 onSnap。
        if (!next.stale) onSnap?.(next.snap);
      })
      .catch(() => undefined);
  };
  const models = storeModels.length > 0 ? storeModels : (snap?.models ?? []);
  return (
    <div className="rounded-xl border border-line bg-bg-panel px-4 py-3.5">
      <div className="mb-1 flex items-center gap-3">
        <span className="min-w-0 flex-1 truncate text-[13px] font-semibold">Pi</span>
        <span className={`rounded-md px-1.5 text-[10px] ${snap?.installed ? 'bg-ok/10 text-ok' : 'bg-warn/10 text-warn'}`}>
          {snap?.installed ? `${t('setInstalled')} ${snap.version ?? ''}` : t('engineNotInstalled')}
        </span>
      </div>
      <div className="mb-3 flex items-start gap-1.5 text-[11px] leading-5 text-ink-faint">
        <FileLock2 size={13} className="mt-0.5 shrink-0" />
        <span>{t('piHint')}</span>
      </div>
      {/* CLI 路径覆盖：始终可见（自动探测失败时，设它正是修复手段）。仅对新开会话生效。 */}
      <div className="mb-3 flex items-center gap-2">
        <span className="w-20 shrink-0 text-[11px] text-ink-faint">{t('piCliPath')}</span>
        <input
          value={cliDraft}
          placeholder={t('piCliPathPlaceholder')}
          onChange={(e) => setCliDraft(e.target.value)}
          onBlur={saveCliPath}
          onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
          className="min-w-0 flex-1 rounded-lg border border-line bg-bg-input px-2.5 py-1 font-mono text-[11px] outline-none placeholder:text-ink-faint"
        />
      </div>
      {!snap?.installed ? (
        <div className="text-ui text-ink-faint">{t('piNotFound')}</div>
      ) : (
        <div className="space-y-1.5 text-[12px]">
          {snap.cliPath && <ReadonlyRow label="CLI" value={snap.cliPath} />}
          {snap.error && <div className="text-ui text-err">{snap.error}</div>}
          <div className="flex items-center gap-2">
            <span className="w-20 shrink-0 text-[11px] text-ink-faint">{t('piCatalogTitle')}</span>
            <span className="min-w-0 flex-1 text-[11.5px] leading-5 text-ink-soft">
              {models.length > 0 ? t('piCatalogCount', { n: models.length }) : t('piCatalogEmpty')}
            </span>
            <button
              onClick={() => refreshCatalog(true)}
              disabled={catalogLoading}
              aria-label={t('piCatalogRefresh')}
              className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-ink-faint transition hover:bg-bg-hover hover:text-ink disabled:cursor-default disabled:hover:bg-transparent"
            >
              {catalogLoading ? <BrandSpinner size={11} color="var(--accent)" /> : <RefreshCw size={11} />}
            </button>
          </div>
          {catalogError && (
            <div className="pl-[88px] text-[10.5px] leading-4 text-warn">{catalogError}</div>
          )}
          {models.length > 0 && <PiModelVisibility models={models} />}
        </div>
      )}
    </div>
  );
}

/** Pi 的模型展示管理 — 与 opencode / omp 同款 UI；黑名单为 `piHiddenModels`。
 *  只影响本程序内的选择器/赛马配置，不修改 ~/.pi。
 *
 *  导出供单测。 */
export function PiModelVisibility({ models }: { models: readonly PiConfigModelView[] }): JSX.Element {
  const t = useT();
  const hiddenList = useChatStore((s) => s.settings?.piHiddenModels);
  const saveSettings = useChatStore((s) => s.saveSettings);
  const rows = useMemo(
    () =>
      models.map((m) => ({
        slug: m.slug,
        providerID: m.provider,
        providerName: modelProviderLabel(m.provider),
        label: m.displayName ?? m.modelID,
        contextWindow: m.contextWindow,
      })),
    [models],
  );
  return (
    <ModelVisibility
      rows={rows}
      hiddenList={hiddenList}
      hint={t('piHideHint')}
      onPersist={(delta) => void saveSettings({ piHiddenModelsDelta: delta })}
    />
  );
}

function ReadonlyRow({ label, value }: { label: string; value: string }): JSX.Element {
  return (
    <div className="flex items-center gap-2">
      <span className="w-20 shrink-0 text-[11px] text-ink-faint">{label}</span>
      <span className="min-w-0 truncate font-mono text-[11.5px] text-ink">{value}</span>
    </div>
  );
}

/** 「每引擎新会话默认」卡里的目录来源提示（仅 Pi 注册；表驱动避免新增 engine 字面量比较）。 */
export function PiCatalogHint(): JSX.Element | null {
  const t = useT();
  const piModels = useChatStore((s) => s.piModels);
  const installed = useChatStore((s) => s.engineAvailability?.pi);
  if (installed === false || piModels.length > 0) return null;
  return <p className="pl-26 text-[11px] leading-4 text-ink-faint">{t('piCatalogEmpty')}</p>;
}

/** 引擎子页「↻ 刷新」时的目录强制重拉（表驱动：omp/opencode/dsh/Pi）。
 *  抽成 hook 避免 SettingsView 再长一份 loader 表与分支（体量棘轮）。 */
export function useEngineCatalogReload(engine: EngineId): (force: boolean) => Promise<void> {
  const loadOmpCatalog = useChatStore((s) => s.loadOmpCatalog);
  const loadOpencodeCatalog = useChatStore((s) => s.loadOpencodeCatalog);
  const loadDshCatalog = useChatStore((s) => s.loadDshCatalog);
  const loadPiCatalog = useChatStore((s) => s.loadPiCatalog);
  const loadAntigravityCatalog = useChatStore((s) => s.loadAntigravityCatalog);
  return useCallback(
    (force: boolean): Promise<void> => {
      if (!force) return Promise.resolve();
      const loaders: Partial<Record<EngineModelCatalogSource, (force: boolean) => Promise<void>>> = {
        'omp-catalog': loadOmpCatalog,
        'opencode-catalog': loadOpencodeCatalog,
        'dsh-catalog': loadDshCatalog,
        'pi-probe': (force) => loadPiCatalog(force).then(() => undefined),
        'antigravity-probe': (force) => loadAntigravityCatalog(force).then(() => undefined),
      };
      const source = engineManifest(engine)?.modelCatalogSource;
      return (source ? loaders[source]?.(true) : undefined) ?? Promise.resolve();
    },
    [engine, loadOmpCatalog, loadOpencodeCatalog, loadDshCatalog, loadPiCatalog, loadAntigravityCatalog],
  );
}

/** 引擎子页的「额外配置卡」表（按 manifest.modelCatalogSource 分派）。 */
export const ENGINE_CONFIG_CARDS: Partial<
  Record<EngineModelCatalogSource, (snap: EngineConfigsSnapshot, onSnap: (snap: EngineConfigsSnapshot) => void) => JSX.Element>
> = {
  'pi-probe': (snap, onSnap) => <PiConfigCard snap={snap.pi} onSnap={onSnap} />,
  'antigravity-probe': (snap, onSnap) => <AntigravityConfigCard snap={snap.antigravity} onSnap={onSnap} />,
};

/** 「每引擎新会话默认」卡内的目录来源提示（按 manifest.modelCatalogSource 分派）。 */
export const ENGINE_DEFAULTS_HINTS: Partial<Record<EngineModelCatalogSource, () => JSX.Element>> = {
  'pi-probe': () => <PiCatalogHint />,
};
