/**
 * settings 单测：onboardingCompleted 首启引导标记的迁移/消毒（04-48）——
 * 新装默认 false、老配置缺字段回填 false（老用户由渲染层「无会话」判定兜住，
 * 不会误弹）、已存 true 保留、非法值回退、set() 通道写入并落盘。
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => join(tmpdir(), 'cyberslots-settings-test') },
}));

import { SettingsStore } from './settings';

const dirs: string[] = [];

/** 建临时 userData 目录并可选预写 settings.json（raw=undefined 模拟新装）。 */
function storeWith(raw: unknown): SettingsStore {
  const dir = mkdtempSync(join(tmpdir(), 'cyberslots-settings-'));
  dirs.push(dir);
  if (raw !== undefined) writeFileSync(join(dir, 'settings.json'), JSON.stringify(raw), 'utf8');
  return new SettingsStore(dir);
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  rmSync(join(tmpdir(), 'cyberslots-settings-test'), { recursive: true, force: true });
});

describe('onboardingCompleted 迁移与消毒', () => {
  it('新装（无 settings.json）默认 false', () => {
    expect(storeWith(undefined).get().onboardingCompleted).toBe(false);
  });

  it('老配置缺字段 → 回填 false 且不丢既有字段', () => {
    const s = storeWith({ themeMode: 'dark', language: 'en' }).get();
    expect(s.onboardingCompleted).toBe(false);
    expect(s.themeMode).toBe('dark');
    expect(s.language).toBe('en');
  });

  it('已存 true 保留', () => {
    expect(storeWith({ onboardingCompleted: true }).get().onboardingCompleted).toBe(true);
  });

  it('非法值（非布尔）回退 false', () => {
    expect(storeWith({ onboardingCompleted: 'yes' }).get().onboardingCompleted).toBe(false);
  });

  it('set() 写入并持久化（新实例重读同目录可见）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cyberslots-settings-'));
    dirs.push(dir);
    const store = new SettingsStore(dir);
    const next = store.set({ onboardingCompleted: true });
    expect(next.onboardingCompleted).toBe(true);
    expect(new SettingsStore(dir).get().onboardingCompleted).toBe(true);
  });
});
