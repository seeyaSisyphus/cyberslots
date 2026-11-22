/**
 * 最低支持版本单一真源守卫（`scripts/engine-min-supported.json` ↔ 产品侧常量/门禁）。
 *
 * 目的：确保脚本侧的 `scripts/engine-min-supported.json` 与产品各引擎适配器的最低版本
 * 常量同步，避免两份表静默漂移；篡改 JSON 任意条目或漏配时本测试必须报红。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { MIN_SUPPORTED_PATH, readMinSupported } from '../scripts/engine-evidence.mjs';
import { ANTIGRAVITY_ACP_VERIFIED_VERSION } from '../src/main/engine/antigravity/resolveAntigravity';
import { MIN_DSH_VERSION } from '../src/main/engine/dsh/resolveDsh';
import { KAP_MIN_VERSION } from '../src/main/engine/kimi/kapWireProtocol';
import { isOpencodeV2 } from '../src/main/engine/opencode/opencodeProtocol';
import { rejectNonV2 } from '../src/main/engine/opencode/resolveOpencode';
import { PI_MIN_VERSION } from '../src/main/engine/pi/resolvePi';
import { parseSemver } from '../src/main/engine/semver';
import { ENGINE_TIER } from '../src/shared/engineTiers';
import type { EngineId } from '../src/shared/types';

const PRODUCT_EXACT_MIN_CONSTANTS: Partial<Record<EngineId, string>> = {
  antigravity: ANTIGRAVITY_ACP_VERIFIED_VERSION,
  dsh: MIN_DSH_VERSION,
  kimi: KAP_MIN_VERSION,
  pi: PI_MIN_VERSION,
};

const UNBOUNDED_ENGINES: readonly EngineId[] = ['claude', 'codex', 'omp'];

function assertMinSupportedTableMatchesProduct(table: Record<string, string>): void {
  const knownEngines = new Set<string>(Object.keys(ENGINE_TIER));
  for (const [engine, version] of Object.entries(table)) {
    if (!knownEngines.has(engine)) {
      throw new Error(`engine-min-supported.json 含未知引擎键：${engine}`);
    }
    if (!parseSemver(version)) {
      throw new Error(`engine-min-supported.json 的 ${engine} 版本非合法 semver：${version}`);
    }
  }

  for (const [engine, expected] of Object.entries(PRODUCT_EXACT_MIN_CONSTANTS)) {
    const actual = table[engine];
    if (actual !== expected) {
      throw new Error(
        `engine-min-supported.json 的 ${engine}=${String(actual)} 与产品常量 ${expected} 不一致`,
      );
    }
  }

  const ocMin = table.opencode;
  const ocParsed = parseSemver(ocMin);
  if (
    !ocMin ||
    !ocParsed ||
    ocParsed.major !== 2 ||
    ocParsed.minor !== 0 ||
    ocParsed.patch !== 0 ||
    ocParsed.prerelease !== null ||
    !isOpencodeV2(ocMin) ||
    rejectNonV2(ocMin) !== undefined ||
    isOpencodeV2('1.9.9') ||
    rejectNonV2('1.9.9') === undefined
  ) {
    throw new Error(
      `engine-min-supported.json 的 opencode=${String(ocMin)} 与产品 v2 协议门（major>=2 / '2.0.0'）不一致`,
    );
  }

  for (const engine of UNBOUNDED_ENGINES) {
    if (Object.prototype.hasOwnProperty.call(table, engine)) {
      throw new Error(`无下限引擎 ${engine} 不应出现在 engine-min-supported.json（收到 ${table[engine]}）`);
    }
  }
}

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('scripts/engine-min-supported.json 单一真源守卫', () => {
  it('磁盘 JSON 与产品侧全部最低版本常量/门禁逐项一致，且无下限引擎不列', () => {
    expect(resolve(MIN_SUPPORTED_PATH)).toBe(resolve(process.cwd(), 'scripts/engine-min-supported.json'));
    const raw = JSON.parse(readFileSync(MIN_SUPPORTED_PATH, 'utf8')) as Record<string, string>;
    const table = readMinSupported(MIN_SUPPORTED_PATH);
    expect(table).toEqual(raw);
    expect(() => assertMinSupportedTableMatchesProduct(table)).not.toThrow();
    expect(table.pi).toBe(PI_MIN_VERSION);
    expect(table.kimi).toBe(KAP_MIN_VERSION);
    expect(table.dsh).toBe(MIN_DSH_VERSION);
    expect(table.antigravity).toBe(ANTIGRAVITY_ACP_VERIFIED_VERSION);
    expect(table.opencode).toBe('2.0.0');
  });

  it('反例：篡改版本 / 缺失条目 / 多列无下限引擎 / 非法 semver 均必红', () => {
    const actual = readMinSupported(MIN_SUPPORTED_PATH);

    expect(() => assertMinSupportedTableMatchesProduct({ ...actual, pi: '1.5.2' })).toThrow(/pi=1\.5\.2/);
    expect(() => assertMinSupportedTableMatchesProduct({ ...actual, kimi: '2.7.0' })).toThrow(/kimi=2\.7\.0/);
    expect(() => assertMinSupportedTableMatchesProduct({ ...actual, opencode: '1.9.0' })).toThrow(/opencode=1\.9\.0/);
    expect(() => assertMinSupportedTableMatchesProduct({ ...actual, claude: '2.0.0' })).toThrow(/无下限引擎 claude/);
    expect(() => assertMinSupportedTableMatchesProduct({ ...actual, ghost: '1.0.0' })).toThrow(/未知引擎键/);

    const withoutPi = { ...actual };
    delete withoutPi.pi;
    expect(() => assertMinSupportedTableMatchesProduct(withoutPi)).toThrow(/pi=undefined/);

    const dir = mkdtempSync(join(tmpdir(), 'cs-min-supported-bad-'));
    tempDirs.push(dir);
    const badFile = join(dir, 'engine-min-supported.json');
    writeFileSync(badFile, JSON.stringify({ pi: 'not-semver' }));
    expect(() => readMinSupported(badFile)).toThrow(/合法 semver/);
  });
});
