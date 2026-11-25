/**
 * onboarding — 新手引导引擎三态推导与摘要（双端共享纯函数，无 UI/Node 依赖）。
 */

import { engineManifest, type EngineOnboardingReading, type EngineOnboardingSpec, type OnboardingEngineStatus } from './engines';
import type { EngineConfigsSnapshot, EngineId, EngineMap } from './types';

export interface OnboardingEngineEntry {
  readonly id: EngineId;
  readonly status: OnboardingEngineStatus;
  readonly version?: string;
  readonly spec: EngineOnboardingSpec;
}

export interface OnboardingEnginesSummary {
  readonly entries: readonly OnboardingEngineEntry[];
  readonly ready: readonly EngineId[];
  readonly needsAuth: readonly EngineId[];
  readonly missing: readonly EngineId[];
  readonly checking: boolean;
  /** 是否存在至少 1 个立即可用的引擎（首屏探测未返回时按 true 兜底，避免闪烁降级）。 */
  readonly anyUsable: boolean;
}

/** 根据当前平台挑选安装命令（Windows 优先 win32InstallCmd，其余用默认 installCmd）。 */
export function resolveOnboardingInstallCmd(
  spec: EngineOnboardingSpec,
  platform?: string,
): string | undefined {
  if (platform === 'win32' && spec.win32InstallCmd) return spec.win32InstallCmd;
  return spec.installCmd;
}

/** 推导单个引擎在欢迎面板中的三态（checking / ready / needs-auth / missing）。 */
export function resolveOnboardingEngineState(
  id: EngineId,
  availability: EngineMap<boolean> | null,
  snap: EngineConfigsSnapshot | null,
): EngineOnboardingReading {
  if (!availability) return { status: 'checking' };
  const manifest = engineManifest(id);
  if (!manifest) {
    return { status: availability[id] ? 'ready' : 'missing' };
  }
  if (!snap) {
    return { status: availability[id] ? 'ready' : 'missing' };
  }
  const reading = manifest.onboarding.readStatus(snap);
  // 若外部探测标记可用（例如定制配置），避免在引导中把可用引擎误降级为 missing。
  if (availability[id] && reading.status === 'missing') {
    return { status: 'ready', version: reading.version };
  }
  return reading;
}

/** 汇总所有引擎的三态分组，驱动欢迎页自适应分支（Fast Path vs Full Accordion）。 */
export function summarizeOnboardingEngines(
  order: readonly EngineId[],
  availability: EngineMap<boolean> | null,
  snap: EngineConfigsSnapshot | null,
): OnboardingEnginesSummary {
  const checking = !availability;
  const entries: OnboardingEngineEntry[] = [];
  const ready: EngineId[] = [];
  const needsAuth: EngineId[] = [];
  const missing: EngineId[] = [];

  for (const id of order) {
    const manifest = engineManifest(id);
    if (!manifest) continue;
    const reading = resolveOnboardingEngineState(id, availability, snap);
    entries.push({
      id,
      status: reading.status,
      version: reading.version,
      spec: manifest.onboarding,
    });
    if (reading.status === 'ready') ready.push(id);
    else if (reading.status === 'needs-auth') needsAuth.push(id);
    else if (reading.status === 'missing') missing.push(id);
  }

  return {
    entries,
    ready,
    needsAuth,
    missing,
    checking,
    anyUsable: checking || ready.length > 0,
  };
}
