/**
 * rpcSettingsPatch — 详细过程（CLI 风格）手机端开关白名单用例。
 *
 * 独立成文件（而非并入 rpcHandler.settingsPatch.test.ts）：本用例只钉「手机端只能改
 * 自己的 mobileVerboseTranscript、且桌面 verboseTranscript 永不放行」这一条边界。
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => 'C:/tmp/cyberslots-test', on: () => undefined, whenReady: () => Promise.resolve() },
  BrowserWindow: class {},
  powerMonitor: { on: () => undefined },
  safeStorage: { isEncryptionAvailable: () => false },
}));

import type { AppSettings } from '@shared/types';
import type { SettingsWritePatch } from '@shared/remote';

import { sanitizeRemotePublicPatch } from './rpcSettingsPatch';

function settings(extra: Record<string, unknown> = {}): AppSettings {
  return {
    language: 'zh',
    themeMode: 'dark',
    notifications: { taskComplete: true, question: true, error: true },
    browserUse: { enabled: false, mode: 'managed' },
    errorRetry: { enabled: false, maxAttempts: 3, initialDelayMs: 1000, maxDelayMs: 60_000, jitterRatio: 0.2 },
    remote: { enabled: false },
    ...extra,
  } as unknown as AppSettings;
}

const has = (patch: SettingsWritePatch | null, key: keyof SettingsWritePatch): boolean =>
  patch != null && Object.prototype.hasOwnProperty.call(patch, key);

describe('sanitizeRemotePublicPatch — 详细过程手机端开关', () => {
  it('合法表放行（逐引擎布尔）', () => {
    const patch = sanitizeRemotePublicPatch({ mobileVerboseTranscript: { kimi: true, codex: false } }, settings());
    expect(patch?.mobileVerboseTranscript).toEqual({ kimi: true, codex: false });
  });

  it('非法引擎键 / 非布尔值逐条丢弃，合法项保留', () => {
    const patch = sanitizeRemotePublicPatch(
      { mobileVerboseTranscript: { kimi: true, 'not-an-engine': true, codex: 'true', omp: 1 } },
      settings(),
    );
    expect(patch?.mobileVerboseTranscript).toEqual({ kimi: true });
  });

  it('全部非法（含非对象）时不写盘：字段缺席而非空对象', () => {
    for (const raw of [{ nope: true }, {}, [], null, 'kimi', 1]) {
      const patch = sanitizeRemotePublicPatch({ mobileVerboseTranscript: raw }, settings());
      expect(patch).not.toBeNull();
      expect(has(patch, 'mobileVerboseTranscript')).toBe(false);
    }
  });

  it('桌面 verboseTranscript 永不透传（手机端无权改桌面显示偏好）', () => {
    const patch = sanitizeRemotePublicPatch(
      { verboseTranscript: { codex: true }, mobileVerboseTranscript: { kimi: true } },
      settings({ verboseTranscript: { claude: true } }),
    );
    expect(has(patch, 'verboseTranscript')).toBe(false);
    expect(patch?.mobileVerboseTranscript).toEqual({ kimi: true });
  });
});
