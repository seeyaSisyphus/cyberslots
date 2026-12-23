/**
 * ClaudeAdapter init.cwd 面审计的路径身份定向用例：
 *  - Windows 形态在 Linux 宿主也按 win32 比较（大小写/分隔符/尾分隔符不误报）；
 *  - 会话根目录下的子目录允许切换，根外路径只记固定脱敏指纹；
 *  - realpath 解符号链接；
 *  - POSIX 大小写仍是不同目录（不得无条件小写）。
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { ClaudeAdapter } from './ClaudeAdapter';
import { compatAudit } from '../compatAudit';
import { pathVolumeCaseInsensitive } from '../../util/pathIdentity';

type Internals = { handleLine(line: string): void };

const adapters: ClaudeAdapter[] = [];
const tempDirs: string[] = [];
let recordSpy: ReturnType<typeof vi.spyOn>;

function makeAdapter(cwd: string): Internals {
  const adapter = new ClaudeAdapter({ cwd }, () => undefined);
  adapters.push(adapter);
  return { handleLine: (line: string) => adapter.ingestStreamLine(line) };
}

const initLine = (cwd: string): string =>
  JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1', cwd });

const cwdDetails = (): string[] =>
  recordSpy.mock.calls
    .map((call: unknown[]) => String(call[2]))
    .filter((detail: string) => detail.startsWith('surface:init.cwd:'));

beforeEach(() => {
  recordSpy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
});

afterEach(async () => {
  for (const adapter of adapters.splice(0)) {
    await adapter.dispose().catch(() => undefined);
  }
  vi.restoreAllMocks();
});

afterAll(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('ClaudeAdapter init.cwd 路径身份', () => {
  it('Windows 形态：大小写/分隔符/尾分隔符不同不算漂移（Linux 宿主）', () => {
    const as = makeAdapter('Z:/Work');
    as.handleLine(initLine('z:\\work\\'));
    expect(cwdDetails()).toEqual([]);
  });

  it('Windows 形态：根目录下的子目录允许切换', () => {
    const as = makeAdapter('Z:/Work');
    as.handleLine(initLine('z:\\work\\Child\\'));
    expect(cwdDetails()).toEqual([]);
  });

  it('Windows 形态：不同盘符只记一次固定指纹，且不泄露本机路径', () => {
    const as = makeAdapter('Z:/Work');
    as.handleLine(initLine('Y:/Work'));
    as.handleLine(initLine('X:/Private/secret'));
    expect(cwdDetails()).toEqual(['surface:init.cwd:outside-workspace']);
    expect(JSON.stringify(recordSpy.mock.calls)).not.toContain('Y:/Work');
    expect(JSON.stringify(recordSpy.mock.calls)).not.toContain('X:/Private/secret');
  });

  it('realpath：会话根目录下的已有子目录不误报', () => {
    const base = mkdtempSync(join(tmpdir(), 'cs-claude-cwd-child-'));
    tempDirs.push(base);
    const root = join(base, 'root');
    const child = join(root, 'child');
    mkdirSync(child, { recursive: true });
    const as = makeAdapter(root);
    as.handleLine(initLine(child));
    expect(cwdDetails()).toEqual([]);
  });

  it('realpath：软链与目标同身份，不误报', (ctx) => {
    const base = mkdtempSync(join(tmpdir(), 'cs-claude-cwd-'));
    tempDirs.push(base);
    const real = join(base, 'real');
    const link = join(base, 'link');
    mkdirSync(real);
    let linked = false;
    try {
      symlinkSync(real, link, 'dir');
      linked = true;
    } catch {
      ctx.skip('当前环境不允许创建 symlink（Windows 权限）');
    }
    if (!linked) return;
    const as = makeAdapter(real);
    as.handleLine(initLine(link));
    expect(cwdDetails()).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('POSIX：大小写不同的 cwd 仍记漂移', (ctx) => {
    if (pathVolumeCaseInsensitive('/work')) {
      ctx.skip('当前 macOS 卷大小写不敏感（APFS 默认），/work 与 /Work 属同一路径身份');
    }
    const as = makeAdapter('/work');
    as.handleLine(initLine('/Work'));
    expect(cwdDetails()).toEqual(['surface:init.cwd:outside-workspace']);
  });
});
