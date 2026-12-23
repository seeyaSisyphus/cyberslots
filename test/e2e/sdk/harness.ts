import type { Page } from 'playwright-core';

import type { CyberSlotsApi } from '../../../src/shared/ipc';
import type { SessionMeta } from '../../../src/shared/types';
import { act, callApi, createUidRegistry, findInSnapshot, layoutLint, snapshot, withCdp } from '../../../scripts/harness/cdp.mjs';
import { downProfile, harnessRequest, profilePaths, readLiveInstance, restartProfile, settleSession, upProfile } from '../../../scripts/harness/profile.mjs';

export interface HarnessInstance {
  pid: number;
  bootId: string;
  harnessPort: number;
  cdpPort: number;
  token: string;
  canonicalUserData: string;
  profileDir: string;
  sandboxDir: string;
}

type InvokeMethodName = {
  [K in keyof CyberSlotsApi]: CyberSlotsApi[K] extends (...args: never[]) => unknown ? K : never;
}[keyof CyberSlotsApi];

type InvokeArgs<K extends InvokeMethodName & keyof CyberSlotsApi> = CyberSlotsApi[K] extends (...args: infer P) => unknown ? P : never;
type InvokeResult<K extends InvokeMethodName & keyof CyberSlotsApi> = CyberSlotsApi[K] extends (...args: never[]) => infer R ? R : never;

export class Harness {
  private constructor(
    readonly paths: ReturnType<typeof profilePaths>,
    public instance: HarnessInstance,
  ) {}

  static async up(profile = process.env.CS_HARNESS_E2E_PROFILE || 'e2e'): Promise<Harness> {
    const paths = profilePaths(profile);
    const instance = await upProfile(paths, { live: false });
    return new Harness(paths, instance as HarnessInstance);
  }

  static async attach(profile = process.env.CS_HARNESS_E2E_PROFILE || 'e2e'): Promise<Harness> {
    const paths = profilePaths(profile);
    const instance = await readLiveInstance(paths, { rendererReady: true });
    if (!instance) throw new Error(`Harness ${profile} is not running`);
    return new Harness(paths, instance as HarnessInstance);
  }

  private async page<T>(fn: (page: Page) => Promise<T>): Promise<T> {
    const { value, errors } = await withCdp(this.instance, fn);
    if (errors.length > 0) throw new Error(`Renderer errors: ${errors.map((item) => String(item.error?.message ?? item.error)).join('; ')}`);
    return value as T;
  }

  async api<K extends InvokeMethodName & keyof CyberSlotsApi>(method: K, ...args: InvokeArgs<K>): Promise<InvokeResult<K>> {
    return this.page((page) => callApi(page, method, args)) as Promise<InvokeResult<K>>;
  }

  async createSession(title: string): Promise<SessionMeta> {
    await this.api('trustConfirm', { engine: 'kimi', cwd: this.paths.demoRepo });
    const session = await this.api('sessionCreate', {
      engine: 'kimi',
      cwd: this.paths.demoRepo,
      modelId: 'kimi/k3.1-pro',
      permissionMode: 'default',
      title,
    });
    if ((await this.find('Skip tour')).matches > 0) await this.act('click-css', 'text=Skip tour');
    return session;
  }

  async settle(sessionId: string, turnId?: number, options: { timeoutMs?: number } = {}): Promise<{ settled: boolean; reason: string }> {
    return settleSession(this.instance, { sessionId, turnId, timeoutMs: options.timeoutMs ?? 0 });
  }

  async snap(options: { targetUid?: number; maxChars?: number } = {}): Promise<unknown> {
    return this.page(async (page) => snapshot(page, await createUidRegistry(), options));
  }

  async find(query: string): Promise<{ text: string; matches: number }> {
    return this.page(async (page) => findInSnapshot(page, await createUidRegistry(), query));
  }

  async act(action: string, ...args: unknown[]): Promise<unknown> {
    return this.page(async (page) => {
      const registry = await createUidRegistry();
      const current = await snapshot(page, registry);
      return act(page, registry, current.backendByKey, action, args);
    });
  }

  async layout(selector?: string): Promise<unknown> {
    return this.page((page) => layoutLint(page, selector));
  }

  async flush(): Promise<unknown> {
    return harnessRequest(this.instance, 'POST', '/logs/flush', {});
  }

  async state(): Promise<unknown> {
    return harnessRequest(this.instance, 'GET', '/state');
  }

  async restart(): Promise<void> {
    this.instance = await restartProfile(this.paths, { live: false }) as HarnessInstance;
  }

  async down(): Promise<void> {
    await downProfile(this.paths);
  }
}
