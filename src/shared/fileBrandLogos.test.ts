/**
 * @shared/fileBrandLogos 真源守门测试。
 *
 * 1. 24 个品牌字形的 path / 配色逐一比对**迁移前指纹**（FNV-1a 64，取 JSON 序列化串），
 *    钉死「字形下沉只搬家不改字节」——字形升级（simple-icons 刷新）时指纹会红，
 *    提示作者同步确认两端视觉变化后再更新指纹。
 * 2. 精确文件名 > 扩展名的查表行为逐例钉死（含未知 key / 无扩展名 / 大小写变体 /
 *    多扩展名 / 点文件 / 尾点等边界），这是两端共用的唯一实现。
 *
 * 指纹用本地纯函数而非 node:crypto —— src/shared/** 受 check-reuse R2「零平台依赖」
 * 门禁约束；同时也避免把 28k 字形数据再抄一份进测试。
 */

import { describe, expect, it } from 'vitest';

import { BRAND_EXT_MAP, BRAND_FILENAME_MAP, BRAND_LOGOS, brandSpecFor, brandSpecForFilename, type BrandLogoKey } from './fileBrandLogos';

/** FNV-1a 64 位指纹（纯函数，跨平台一致）。 */
function fingerprint(input: string): string {
  let h = 0xcbf29ce484222325n;
  for (let i = 0; i < input.length; i += 1) {
    h ^= BigInt(input.charCodeAt(i));
    h = BigInt.asUintN(64, h * 0x100000001b3n);
  }
  return h.toString(16).padStart(16, '0');
}

/** 迁移前逐条录制的字形指纹。 */
const LOGO_FINGERPRINTS: Record<BrandLogoKey, string> = {
  'vue': 'c0311e23f0dc64f5',
  'react': 'e669dc583efd936e',
  'svelte': '609f7041e7030e9f',
  'angular': '3e4c5fbd0b4cc9f5',
  'typescript': 'eec10c8edc003077',
  'javascript': '5b2b2136c061e71f',
  'python': 'ced235e16f36fe10',
  'html5': '4c7f72eaf996ca3b',
  'css': '63c0d63616ff3499',
  'sass': '346dd403ce5f287a',
  'json': '676558607f8b3454',
  'go': '1049ec51f1c90458',
  'rust': '9bb4892881c40c13',
  'openjdk': '1ee3dc2df4f20812',
  'php': '90c36a57d1cce662',
  'cplusplus': '30d6e96489aea80e',
  'dotnet': 'bf4351af4dc29939',
  'kotlin': '5b3c789f8331be48',
  'swift': '1deb41a7fc99bd0f',
  'docker': '78ffb34a9130ccca',
  'git': '6a404e285e4662f7',
  'npm': 'df0b760643d7f3ed',
  'vite': '12562ce3531caa1b',
  'markdown': '0d66cce8c8a3b4b4',
};

/** 迁移前录制的两张查表指纹与条目数。 */
const MAP_FINGERPRINTS = {
  filename: 'f6dbd3830523a5be',
  ext: 'cdd1c7e7b363f4c5',
  filenameCount: 21,
  extCount: 39,
};

/** 迁移前录制的查表边界取样（level = 命中层级，key = 品牌键，filenameKey = 仅精确名查表结果）。 */
const LOOKUP_CASES: Array<{ name: string; level: 'name' | 'ext' | null; key: BrandLogoKey | null; filenameKey: BrandLogoKey | null }> = [
  { name: 'package.json', level: 'name', key: 'npm', filenameKey: 'npm' },
  { name: 'vite.config.ts', level: 'name', key: 'vite', filenameKey: 'vite' },
  { name: 'electron.vite.config.js', level: 'name', key: 'vite', filenameKey: 'vite' },
  { name: '.gitignore', level: 'name', key: 'git', filenameKey: 'git' },
  { name: 'Dockerfile', level: 'name', key: 'docker', filenameKey: 'docker' },
  { name: 'DOCKERFILE', level: 'name', key: 'docker', filenameKey: 'docker' },
  { name: 'docker-compose.yaml', level: 'name', key: 'docker', filenameKey: 'docker' },
  { name: 'angular.json', level: 'name', key: 'angular', filenameKey: 'angular' },
  { name: '.Blame-IGNORE-REVS', level: null, key: null, filenameKey: null },
  { name: 'component.VUE', level: 'ext', key: 'vue', filenameKey: null },
  { name: 'App.tsx', level: 'ext', key: 'react', filenameKey: null },
  { name: 'main.mts', level: 'ext', key: 'typescript', filenameKey: null },
  { name: 'legacy.cts', level: 'ext', key: 'typescript', filenameKey: null },
  { name: 'index.mjs', level: 'ext', key: 'javascript', filenameKey: null },
  { name: 'script.pyw', level: 'ext', key: 'python', filenameKey: null },
  { name: 'page.HTML', level: 'ext', key: 'html5', filenameKey: null },
  { name: 'theme.scss', level: 'ext', key: 'sass', filenameKey: null },
  { name: 'data.json5', level: 'ext', key: 'json', filenameKey: null },
  { name: 'main.rs', level: 'ext', key: 'rust', filenameKey: null },
  { name: 'Tool.java', level: 'ext', key: 'openjdk', filenameKey: null },
  { name: 'index.php', level: 'ext', key: 'php', filenameKey: null },
  { name: 'lib.cxx', level: 'ext', key: 'cplusplus', filenameKey: null },
  { name: 'Program.CS', level: 'ext', key: 'dotnet', filenameKey: null },
  { name: 'Widget.kt', level: 'ext', key: 'kotlin', filenameKey: null },
  { name: 'Runner.KTS', level: 'ext', key: 'kotlin', filenameKey: null },
  { name: 'View.swift', level: 'ext', key: 'swift', filenameKey: null },
  { name: 'readme.markdown', level: 'ext', key: 'markdown', filenameKey: null },
  { name: 'README', level: null, key: null, filenameKey: null },
  { name: 'noext', level: null, key: null, filenameKey: null },
  { name: '.bashrc', level: null, key: null, filenameKey: null },
  { name: 'archive.tar.gz', level: null, key: null, filenameKey: null },
  { name: 'a.component.tsx', level: 'ext', key: 'react', filenameKey: null },
  { name: 'weird.', level: null, key: null, filenameKey: null },
  { name: 'unknown.xyz', level: null, key: null, filenameKey: null },
  { name: 'UPPER.PACKAGE.JSON', level: 'ext', key: 'json', filenameKey: null },
];

describe('@shared/fileBrandLogos 字形数据真源', () => {
  it('24 个品牌键按原顺序排列且字形字节未漂移', () => {
    expect(Object.keys(BRAND_LOGOS)).toEqual(Object.keys(LOGO_FINGERPRINTS));
    for (const [key, expected] of Object.entries(LOGO_FINGERPRINTS)) {
      const spec = BRAND_LOGOS[key as BrandLogoKey];
      expect(typeof spec.d, `品牌 ${key} 缺少 path`).toBe('string');
      expect(spec.d.length, `品牌 ${key} path 长度漂移`).toBeGreaterThan(0);
      expect({ key, fp: fingerprint(JSON.stringify(spec)) }, `品牌 ${key} 字形/配色漂移：${fingerprint(JSON.stringify(spec))} ≠ ${expected}`).toEqual({ key, fp: expected });
    }
  });

  it('精确文件名 / 扩展名两张查表字节未漂移', () => {
    expect(fingerprint(JSON.stringify(BRAND_FILENAME_MAP))).toBe(MAP_FINGERPRINTS.filename);
    expect(fingerprint(JSON.stringify(BRAND_EXT_MAP))).toBe(MAP_FINGERPRINTS.ext);
    expect(Object.keys(BRAND_FILENAME_MAP)).toHaveLength(MAP_FINGERPRINTS.filenameCount);
    expect(Object.keys(BRAND_EXT_MAP)).toHaveLength(MAP_FINGERPRINTS.extCount);
  });

  it('每张查表都指向真实存在的字形键', () => {
    for (const [name, key] of Object.entries(BRAND_FILENAME_MAP)) {
      expect(BRAND_LOGOS[key], `文件名 ${name} 指向了不存在的字形`).toBeDefined();
    }
    for (const [ext, key] of Object.entries(BRAND_EXT_MAP)) {
      expect(BRAND_LOGOS[key], `扩展名 ${ext} 指向了不存在的字形`).toBeDefined();
    }
  });

  it.each(LOOKUP_CASES)('查表边界：$name → $level / $key', ({ name, level, key, filenameKey }) => {
    const hit = brandSpecFor(name);
    if (level === null) {
      expect(hit, `${name} 不应命中品牌字形`).toBeNull();
    } else {
      expect(hit?.level).toBe(level);
      expect(hit?.spec).toBe(BRAND_LOGOS[key as BrandLogoKey]);
    }
    const byName = brandSpecForFilename(name);
    expect(byName).toBe(filenameKey === null ? null : BRAND_LOGOS[filenameKey]);
  });
});
