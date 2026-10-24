/**
 * settings.usageGrouping 迁移/消毒/落盘单测。
 *
 * 重点钉住 `migrate()` 的显式字面量陷阱：漏写字段 = 重启丢值（无任何报错）；
 * 以及 IPC/手机载荷的信任边界：非布尔一律回退关闭。
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => join(tmpdir(), 'cyberslots-settings-usage-group') },
}));

import { SettingsStore } from './settings';

const dirs: string[] = [];

function storeWith(raw?: unknown): SettingsStore {
  const dir = mkdtempSync(join(tmpdir(), 'cyberslots-settings-usage-group-'));
  dirs.push(dir);
  if (raw !== undefined) writeFileSync(join(dir, 'settings.json'), JSON.stringify(raw), 'utf8');
  return new SettingsStore(dir);
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  rmSync(join(tmpdir(), 'cyberslots-settings-usage-group'), { recursive: true, force: true });
});

describe('settings.usageGrouping', () => {
  it('新装默认关闭', () => {
    expect(storeWith().get().usageGrouping).toEqual({ enabled: false });
  });

  it('老配置缺字段 → 回填关闭且不丢既有字段', () => {
    const s = storeWith({ language: 'en', cnyRate: 7.5 });
    expect(s.get().usageGrouping).toEqual({ enabled: false });
    expect(s.get().language).toBe('en');
    expect(s.get().cnyRate).toBe(7.5);
  });

  it('非法载荷（非对象/非布尔）一律回退关闭', () => {
    expect(storeWith({ usageGrouping: { enabled: 'yes' } }).get().usageGrouping).toEqual({ enabled: false });
    expect(storeWith({ usageGrouping: 'on' }).get().usageGrouping).toEqual({ enabled: false });
    expect(storeWith({ usageGrouping: { enabled: 1 } }).get().usageGrouping).toEqual({ enabled: false });
  });

  it('set 打开后落盘，新实例重读仍为开（migrate 未漏字段）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cyberslots-settings-usage-group-'));
    dirs.push(dir);
    const store = new SettingsStore(dir);
    expect(store.set({ usageGrouping: { enabled: true } }).usageGrouping).toEqual({ enabled: true });
    expect(new SettingsStore(dir).get().usageGrouping).toEqual({ enabled: true });
  });

  it('set 关闭后落盘为关', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cyberslots-settings-usage-group-'));
    dirs.push(dir);
    const store = new SettingsStore(dir);
    store.set({ usageGrouping: { enabled: true } });
    expect(store.set({ usageGrouping: { enabled: false } }).usageGrouping).toEqual({ enabled: false });
    expect(new SettingsStore(dir).get().usageGrouping).toEqual({ enabled: false });
  });
});
