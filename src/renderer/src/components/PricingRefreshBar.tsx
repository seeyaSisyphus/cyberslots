/**
 * PricingRefreshBar — 在线费率表现状条 + 手动刷新入口（设置页「费率」面板顶部）。
 *
 * 为什么需要它：自动刷新只有「启动后台 + 7 天节流」一条路，而用量页里费用显示
 * `—` 有两种完全不同的原因 —— 该模型上游还没有价，或本机缓存还没更新到。没有
 * 出口时用户只能重启或手删缓存（实测 `gemini-4-hydrogen` 发布次日用量页仍是 `—`，
 * 而缓存抓取早于发布一天、离下次自动刷新还有近 5 天）。这里把「更新于何时 /
 * 在线多少条 / 上次为什么失败」摆在明面上，并给一个跳过净流的刷新按钮。
 *
 * 失败不谎报：拉取失败时更新时刻**保持旧值**，另起一行说明失败原因 —— 绝不能
 * 让用户以为表已经是最新的（契约 384 同一取向：外部数据源降级必须显式透出）。
 */

import { useCallback, useEffect, useState } from 'react';
import { CircleAlert, Info, RefreshCw } from 'lucide-react';

import { timeAgoLong } from '@shared/format';
import type { PricingRefreshStatus } from '@shared/pricingRefresh';
import { useLang, useT } from '../i18n';
import { BrandSpinner } from './brand';
import { Tip } from './Tip';

export function PricingRefreshBar({ onRefreshed }: { onRefreshed?: () => void }): JSX.Element {
  const t = useT();
  const lang = useLang();
  /** undefined = 加载中 / null = 状态查询失败（按「未知」渲染，保留刷新入口）。 */
  const [status, setStatus] = useState<PricingRefreshStatus | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);

  const reload = useCallback((): void => {
    void window.cyberslots
      .pricingStatus()
      .then(setStatus)
      .catch(() => setStatus(null));
  }, []);
  useEffect(() => {
    reload();
  }, [reload]);

  const refresh = (): void => {
    setBusy(true);
    void window.cyberslots
      .pricingRefresh()
      .then((s) => {
        setStatus(s);
        // 表值可能整批变化（上游改价/新增型号）：让面板重拉生效表。
        onRefreshed?.();
      })
      .catch(() => reload())
      .finally(() => setBusy(false));
  };

  const updatedAt = status?.updatedAt ?? 0;
  const pending = busy || status?.refreshing === true;
  /** 从未成功拉过（或状态查询失败）：只有内置表生效，按降级态提示。 */
  const degraded = status === null || (status !== undefined && updatedAt === 0);

  return (
    <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px]">
      <span className="text-ink-faint">{t('pricingOnlineLabel')}</span>
      {degraded ? (
        <span className="flex items-center gap-1 text-warn">
          <CircleAlert size={12} />
          {t('pricingOnlineNever')}
        </span>
      ) : (
        status !== undefined && (
          <>
            <span className="text-ink-soft">{t('pricingOnlineUpdated', { ago: timeAgoLong(updatedAt, lang) })}</span>
            <span className="text-ink-faint">{t('pricingOnlineCount', { n: status.onlineCount })}</span>
          </>
        )
      )}
      {status?.lastError && (
        <span className="flex items-center gap-1 text-warn">
          <CircleAlert size={12} />
          {t('pricingOnlineFailed', { msg: status.lastError })}
        </span>
      )}
      <button
        onClick={refresh}
        disabled={pending}
        className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:opacity-50"
      >
        {pending ? <BrandSpinner size={11} /> : <RefreshCw size={11} />}
        {t('pricingOnlineRefresh')}
      </button>
      <Tip content={t('pricingOnlineTip')} side="bottom">
        <span className="cursor-help text-ink-faint">
          <Info size={12} />
        </span>
      </Tip>
    </div>
  );
}
