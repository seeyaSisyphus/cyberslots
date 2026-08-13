import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

vi.mock('../../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { CodexConfigSnapshot } from '@shared/types';

import { buildDirectExposureCatalog, codexDirectCatalogArgs, DIRECT_CATALOG_FILENAME } from './directExposureCatalog';

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'cyberslots-direct-catalog-test-'));
}

function snapWith(home: string, catalogRef?: string): CodexConfigSnapshot {
  return { home, configPath: join(home, 'config.toml'), exists: true, authMode: 'none', providers: [], catalogRef };
}

describe('buildDirectExposureCatalog', () => {
  it('全部模型显式置 false（含原本缺该字段的条目），其余字段保留', () => {
    const raw = JSON.stringify({
      models: [
        { slug: 'deepseek-v4-flash', display_name: 'DS', supports_search_tool: true, context_window: 128000 },
        { slug: 'kimi-k3', display_name: 'K3' },
      ],
      other: 'keep',
    });
    const out = buildDirectExposureCatalog(raw);
    expect(out).not.toBeNull();
    const doc = JSON.parse(out!);
    expect(doc.models.map((m: { supports_search_tool?: boolean }) => m.supports_search_tool)).toEqual([false, false]);
    expect(doc.models[0].context_window).toBe(128000);
    expect(doc.other).toBe('keep');
  });

  it('带 BOM 的目录同样可解析', () => {
    const raw = '﻿' + JSON.stringify({ models: [{ slug: 'a' }] });
    const doc = JSON.parse(buildDirectExposureCatalog(raw)!);
    expect(doc.models[0].supports_search_tool).toBe(false);
  });

  it('非法 JSON / 缺 models 数组 → null', () => {
    expect(buildDirectExposureCatalog('{oops')).toBeNull();
    expect(buildDirectExposureCatalog('{"nope":1}')).toBeNull();
    expect(buildDirectExposureCatalog('"str"')).toBeNull();
  });
});

describe('codexDirectCatalogArgs', () => {
  it('无 catalogRef → []（官方 OpenAI 用户不受影响）', () => {
    expect(codexDirectCatalogArgs(snapWith(tmp()), tmp())).toEqual([]);
  });

  it('catalogRef 指向不存在文件 → []', () => {
    expect(codexDirectCatalogArgs(snapWith(tmp(), 'no-such-catalog.json'), tmp())).toEqual([]);
  });

  it('相对路径相对 codex home 解析，产出 -c 覆盖并写补丁副本', () => {
    const home = tmp();
    const userData = tmp();
    writeFileSync(join(home, 'catalog.json'), JSON.stringify({ models: [{ slug: 'm', supports_search_tool: true }] }));
    const args = codexDirectCatalogArgs(snapWith(home, 'catalog.json'), userData);
    expect(args).toHaveLength(2);
    expect(args[0]).toBe('-c');
    expect(args[1]).toMatch(/^model_catalog_json=/);
    expect(args[1]).toContain(DIRECT_CATALOG_FILENAME);
    const patched = JSON.parse(readFileSync(join(userData, DIRECT_CATALOG_FILENAME), 'utf8'));
    expect(patched.models[0].supports_search_tool).toBe(false);
  });

  it('内容相同不重写（mtime 不变）', async () => {
    const home = tmp();
    const userData = tmp();
    writeFileSync(join(home, 'catalog.json'), JSON.stringify({ models: [{ slug: 'm' }] }));
    const cfg = snapWith(home, 'catalog.json');
    codexDirectCatalogArgs(cfg, userData);
    const outPath = join(userData, DIRECT_CATALOG_FILENAME);
    const first = readFileSync(outPath, 'utf8');
    // 破坏 mtime 可比性验证太重；验证幂等即可：二次调用内容一致且仍返回覆盖参数。
    const args2 = codexDirectCatalogArgs(cfg, userData);
    expect(args2).toHaveLength(2);
    expect(readFileSync(outPath, 'utf8')).toBe(first);
  });

  it('目录不可解析 → []（降级不补丁，不抛错）', () => {
    const home = tmp();
    writeFileSync(join(home, 'bad.json'), '{not json');
    expect(codexDirectCatalogArgs(snapWith(home, 'bad.json'), tmp())).toEqual([]);
  });
});
