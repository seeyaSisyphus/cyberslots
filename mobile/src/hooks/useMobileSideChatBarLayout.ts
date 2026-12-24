/**
 * useMobileSideChatBarLayout — 移动端 SideChat 迷你输入框的宽度退避 hook。
 *
 * 抽出独立 hook 避免 `SideChatOverlay.tsx` 膨胀超分支预算（arch-budget 400）；
 * 展示与求解全部复用 `resolveMobileSessionModelPresentation` 与 `@shared/composerLayout`。
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import {
  MOBILE_SIDECHAT_BAR_METRICS,
  resolveComposerBarLayout,
  resolveComposerModelProviderMode,
  resolveComposerShowModelProvider,
  resolveComposerShowProviderHost,
  type ComposerBarLayoutResult,
} from '@shared/composerLayout';
import { effortLabel } from '@shared/format';
import { resolveMobileSessionModelPresentation } from '../components/SessionToolbar';
import { useI18nStore, useT } from '../i18n';
import type { SessionRuntimeView } from '../rpc/protocol';
import { useRemoteStore } from '../store/remoteStore';

export interface MobileSideChatBarLayout {
  /** Callback ref：兼容 SideChatOverlay 条件挂载（首帧 mounted=false / branch=null）。 */
  cardRef: (node: HTMLDivElement | null) => void;
  hideModelProvider: boolean;
  hideEffort: boolean;
  hideContextRing: boolean;
}

export function useMobileSideChatBarLayout(input: {
  engine: string | undefined;
  runtime: SessionRuntimeView | undefined;
  canMutateMode: boolean;
  hasVoice: boolean;
}): MobileSideChatBarLayout {
  const t = useT();
  const locale = useI18nStore((s) => s.locale);
  const layout = useRemoteStore((s) => s.settings?.composerLayout);
  const [cardEl, setCardEl] = useState<HTMLDivElement | null>(null);
  const cardRef = useCallback((node: HTMLDivElement | null) => {
    setCardEl((prev) => (prev === node ? prev : node));
  }, []);
  const prevRef = useRef<ComposerBarLayoutResult | null>(null);
  const [cardWidth, setCardWidth] = useState(0);

  useLayoutEffect(() => {
    if (!cardEl) {
      setCardWidth(0);
      return;
    }
    setCardWidth(cardEl.clientWidth > 0 ? cardEl.clientWidth : 0);
  }, [cardEl]);

  useEffect(() => {
    if (!cardEl || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (cardEl.clientWidth > 0) setCardWidth(cardEl.clientWidth);
    });
    ro.observe(cardEl);
    return () => ro.disconnect();
  }, [cardEl]);

  const showModelProvider = resolveComposerShowModelProvider(layout, 'mobile');
  const modelProviderMode = resolveComposerModelProviderMode(layout, 'mobile');
  const showProviderHost = resolveComposerShowProviderHost(layout, 'mobile');
  const pres = resolveMobileSessionModelPresentation({
    runtime: input.runtime,
    engine: input.engine,
    locale,
    langAutoLabel: t('langAuto'),
    showModelProvider,
    modelProviderMode,
    showProviderHost,
    customFallbackLabel: t('composerSettingsProviderCustomFallback'),
  });
  const effortAvailable = input.runtime?.thinking?.available.filter(Boolean) ?? [];
  const currentEffort = input.runtime?.thinking?.current ?? '';
  /** 单档也带后缀（与桌面底栏同口径）：值域非空即视为有思考深度面。 */
  const effortName =
    effortAvailable.length >= 1
      ? !currentEffort || !effortAvailable.includes(currentEffort)
        ? t('engineDefaultFollow')
        : effortLabel(currentEffort)
      : '';
  const hasContextRing = Boolean(input.runtime?.usage && input.runtime.usage.size > 0);
  const effectiveCardWidth = cardWidth > 0 ? cardWidth : 347;

  const next = resolveComposerBarLayout({
    platform: 'mobile',
    cardWidth: effectiveCardWidth,
    supported: {},
    hasVoice: input.hasVoice,
    modelProviderLabel: cardWidth > 0 ? pres.providerLabelForLayout : '',
    modelLabel: pres.activeShortParts.model,
    effortLabel: effortName,
    hasContextRing,
    metrics: {
      ...MOBILE_SIDECHAT_BAR_METRICS,
      baseFixedPx: MOBILE_SIDECHAT_BAR_METRICS.baseFixedPx + (input.canMutateMode ? 36 : 0),
    },
    prev: prevRef.current,
  });
  useLayoutEffect(() => {
    prevRef.current = next;
  }, [next]);

  return {
    cardRef,
    hideModelProvider: next.hideModelProvider,
    hideEffort: next.hideEffort,
    hideContextRing: next.hideContextRing,
  };
}
