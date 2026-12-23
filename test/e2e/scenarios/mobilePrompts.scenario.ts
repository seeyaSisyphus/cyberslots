import { readFile } from 'node:fs/promises';

import { describe, expect, it } from 'vitest';

import { callApi, withCdp } from '../../../scripts/harness/cdp.mjs';
import { mobileDown, mobileUp } from '../../../scripts/harness/mobile.mjs';
import { downProfile, profilePaths, upProfile } from '../../../scripts/harness/profile.mjs';
import type { RemoteStatusView } from '../../../src/shared/remote';
import type { HarnessInstance } from '../sdk/harness';

async function desktopApi<T>(instance: HarnessInstance, method: string, args: unknown[] = []): Promise<T> {
  const { value, errors } = await withCdp(instance, (page: import('playwright-core').Page) => callApi(page, method, args));
  if (errors.length > 0) {
    throw new AggregateError(errors.map((entry) => entry.error), `Desktop renderer failed during ${method}`);
  }
  return value as T;
}

describe('E2E 移动端提示词真实配对与插入', () => {
  it('PWA 经真实 PairPage 配对后打开自动任务表单插入提示词，连续配对不累积设备', async () => {
    const paths = profilePaths('mobile-prompt-test');
    let failure: unknown;
    let evidenceRunId: string | undefined;
    try {
      const instance = await upProfile(paths, { withRemote: true, fresh: true });
      const result = await mobileUp({
        profile: paths.profile,
        pair: true,
        onPage: async (page: import('playwright-core').Page, { desktopInstance }: { desktopInstance: HarnessInstance | undefined }) => {
          if (!desktopInstance) throw new Error('Desktop Harness is required for mobile prompt verification');
          const marker = `Mobile prompt ${crypto.randomUUID()}`;
          const content = `Mobile prompt body ${crypto.randomUUID()}`;
          const saved = await desktopApi<{ id: string; usageCount: number }>(desktopInstance, 'promptsSave', [{ title: marker, content, tags: ['e2e'] }]);
          await page.locator('button[aria-label="设置"],button[aria-label="Settings"]').first().click();
          await page.getByText(/自动任务|Automations/).first().click();
          await page.getByText(/新建(?:定时|自动)任务|New scheduled task|New Task/).first().click();
          await page.locator('[data-testid="mobile-prompt-insert-trigger"]').click();
          await page.locator('[data-testid="mobile-prompt-row"]').filter({ hasText: marker }).first().click();
          await page.waitForFunction(
            (expected) => [...document.querySelectorAll('textarea')].some((textarea) => textarea.value.includes(expected)),
            content,
            { timeout: 15_000 },
          );
          let usageCount = 0;
          for (let attempt = 0; attempt < 60 && usageCount < 1; attempt += 1) {
            const items = await desktopApi<Array<{ id: string; usageCount?: number }>>(desktopInstance, 'promptsList');
            usageCount = items.find((item) => item.id === saved.id)?.usageCount ?? 0;
            if (usageCount < 1) await new Promise((resolve) => setTimeout(resolve, 100));
          }
          if (usageCount < 1) throw new Error(`Mobile prompts.recordUse was not persisted for ${saved.id}`);
        },
      });
      expect(result.paired).toBe(true);
      expect(result.screenshot).toBeTruthy();
      expect(result.evidenceRunId).toBeTruthy();
      evidenceRunId = result.evidenceRunId;
      const evidence = JSON.parse(await readFile(`.dev/test-runs/${result.evidenceRunId}/manifest.json`, 'utf8')) as {
        hmr: boolean;
        mobile: { status: string; paired: boolean; logAck: string };
        coverage: { mobile: { status: string } };
        artifactRecords: Array<{ file: string; action: string }>;
        degradedStreams: string[];
        blind: string[];
      };
      expect(evidence.hmr).toBe(false);
      expect(evidence.mobile).toMatchObject({ status: 'observed', paired: true, logAck: 'unavailable' });
      expect(evidence.coverage.mobile.status).toBe('observed');
      expect(evidence.artifactRecords.some((artifact) => artifact.file === result.screenshot && artifact.action === 'mobile:pair')).toBe(true);
      expect(evidence.degradedStreams).toContain('mobile-log-ack');
      expect(evidence.degradedStreams).not.toContain('mobile');
      expect(evidence.blind).toContain('mobileLogAck:not-connected');
      const second = await mobileUp({ profile: paths.profile, pair: true, screenshot: false });
      expect(result.deviceId).toBeTruthy();
      expect(second.deviceId).toBeTruthy();
      expect(second.deviceId, `first=${result.deviceId} second=${second.deviceId}`).not.toBe(result.deviceId);
      const status = await desktopApi<RemoteStatusView>(instance, 'remoteGetStatus');
      expect(status.devices.map((device) => device.deviceId), JSON.stringify(status.devices.map((device) => device.deviceId))).toEqual([second.deviceId]);
      expect(status.relayProviders?.map((provider) => provider.id)).toEqual(['lan']);
      expect(status.relayUrl).toBe('');
      expect(status.relayExtraUrls).toEqual([]);
      const unpaired = await mobileUp({ profile: paths.profile, pair: false, screenshot: false });
      expect(unpaired.paired).toBe(false);
      expect(unpaired.deviceId).toBeUndefined();
      const afterUnpaired = await desktopApi<RemoteStatusView>(instance, 'remoteGetStatus');
      expect(afterUnpaired.devices, JSON.stringify(afterUnpaired.devices.map((device) => device.deviceId))).toEqual([]);
      const attached = await mobileUp({ profile: paths.profile, pair: false, screenshot: false });
      expect(attached.attached, JSON.stringify(attached)).toBe(true);
      expect(attached.paired).toBe(false);
      expect(attached.screenshot).toBeNull();
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      const errors: unknown[] = [];
      await mobileDown({ profile: paths.profile }).catch((error) => errors.push(error));
      if (evidenceRunId && errors.length === 0) {
        const cleaned = JSON.parse(await readFile(`.dev/test-runs/${evidenceRunId}/manifest.json`, 'utf8')) as { cleanupOk?: boolean };
        expect(cleaned.cleanupOk).toBe(true);
      }
      await downProfile(paths).catch((error) => errors.push(error));
      if (errors.length > 0) {
        throw new AggregateError([...(failure ? [failure] : []), ...errors], 'Mobile prompt scenario cleanup failed');
      }
    }
  });
});
