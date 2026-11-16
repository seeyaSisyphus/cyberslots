/**
 * B8 回归：`resolveDsh` 的源码树直读路径 (`readDirect`) 也必须挂载 `fingerprint`
 * （`apps/cli/package.json` 的 `statFileIdentity`），否则仅修改 `package.json` 中的
 * `version` 字段而不改变 `sourceDir` 字符串时，5 分钟缓存不会失效。
 */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { assertDshProtocolVersion, peekDshVersion } from './resolveDsh';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('resolveDsh B8 · 源码树 package.json 指纹变化立即作废版本缓存', () => {
  it('改写 apps/cli/package.json 版本号后再次探测立即反映新版本', async () => {
    const src = mkdtempSync(join(tmpdir(), 'dsh-src-fp-'));
    tempDirs.push(src);
    mkdirSync(join(src, 'apps', 'cli', 'src'), { recursive: true });
    writeFileSync(join(src, 'apps', 'cli', 'src', 'bin.ts'), '// dummy\n');
    const pkgPath = join(src, 'apps', 'cli', 'package.json');

    writeFileSync(pkgPath, JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.1.0' }));
    await expect(assertDshProtocolVersion({ sourceDir: src })).rejects.toThrow(/0\.1\.0/);
    expect(peekDshVersion()).toBe('0.1.0');

    // 同一 sourceDir 升级为兼容版本（刻意改变字节长度与 mtime，模拟真实更新/git pull）
    writeFileSync(pkgPath, JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.15-alpha.1' }));
    const future = new Date(Date.now() + 2000);
    utimesSync(pkgPath, future, future);

    await expect(assertDshProtocolVersion({ sourceDir: src })).resolves.toBeUndefined();
    expect(peekDshVersion()).toBe('0.2.15-alpha.1');
  });
});
