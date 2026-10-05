/**
 * VisionService.releaseSession 回归测试（2026-09-29 残留审计修复）。
 *
 * 背景：vision 是三个 MCP 工具服务里**唯一没实现 `releaseSession`** 的
 * （browser/computer 都有），而 `SessionManager.close` 只对那两个调了回收 ——
 * 于是每开一个会话就在 `userData/vision-mcp/` 漏一个 `claude-mcp-<sid>.json`。
 *
 * 判据边界（本文件锁死）：
 *  · 只删**本会话物化的** `claude-mcp-<sid>.json`（claude 合并配置的输入源，
 *    每次 spawn 会重新物化，删之安全）；
 *  · `server.mjs` / `endpoint.json` 是**全局单份**（非会话键控），绝不能删；
 *  · 其他会话的文件不受影响；幂等（文件不存在不抛）。
 */

import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({
  app: { getPath: () => state.dir },
  nativeImage: { createFromBuffer: () => ({ isEmpty: () => true }) },
  screen: { getPrimaryDisplay: () => ({ scaleFactor: 1 }) },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { VisionService } from './VisionService';

const dirs: string[] = [];
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'vision-release-'));
  dirs.push(state.dir);
});
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeService(): VisionService {
  const settings = { get: () => ({ vision: { enabled: true, targets: [] } }) };
  const directUsage = { record: () => undefined };
  return new VisionService(settings as never, directUsage as never);
}

const mcpDir = (): string => join(state.dir, 'vision-mcp');
const perSessionFile = (sid: string): string => join(mcpDir(), `claude-mcp-${sid}.json`);

describe('VisionService.releaseSession', () => {
  it('★ 删本会话物化的 claude-mcp-<sid>.json', async () => {
    const svc = makeService();
    svc.claudeMcpConfigPath('s1');
    svc.claudeMcpConfigPath('s2');
    expect(existsSync(perSessionFile('s1'))).toBe(true);

    await svc.releaseSession('s1');

    expect(existsSync(perSessionFile('s1'))).toBe(false);
    // 其他会话的文件不受影响。
    expect(existsSync(perSessionFile('s2'))).toBe(true);
  });

  it('★ 绝不删全局单份文件（server.mjs / endpoint.json）', async () => {
    const svc = makeService();
    svc.claudeMcpConfigPath('s1');
    // 物化 server.mjs（全局单份），并手工造一个 endpoint.json 模拟已预热。
    const script = svc['mcpScriptPath']();
    writeFileSync(join(mcpDir(), 'endpoint.json'), '{"port":1}');
    expect(existsSync(script)).toBe(true);

    await svc.releaseSession('s1');

    // 两个全局文件必须都还在（只按 claude-mcp-<sid>.json 精确匹配删除）。
    expect(existsSync(script)).toBe(true);
    expect(existsSync(join(mcpDir(), 'endpoint.json'))).toBe(true);
    // 会话文件确实被删了 —— 证明这条断言不是因为「什么都没删」而通过。
    expect(existsSync(perSessionFile('s1'))).toBe(false);
  });

  it('幂等：文件不存在时不抛', async () => {
    const svc = makeService();
    await expect(svc.releaseSession('never-created')).resolves.toBeUndefined();
  });

  it('空 sessionId 安全早退（守卫去掉即会删掉 claude-mcp-.json 这个文件）', async () => {
    // 旧写法断言「s1 的文件还在」是**恒真**的：releaseSession('') 删的是
    // `claude-mcp-.json`（另一个文件名），有没有守卫都绿。改为把那个文件名
    // **真造出来**：有守卫 → 零调用、文件存活；无守卫 → 被删 → 用例红。
    const svc = makeService();
    svc.claudeMcpConfigPath('s1');
    const emptyIdFile = join(mcpDir(), 'claude-mcp-.json');
    writeFileSync(emptyIdFile, '{}');

    await svc.releaseSession('');

    expect(existsSync(emptyIdFile)).toBe(true);
    expect(existsSync(perSessionFile('s1'))).toBe(true);
  });

  it('删后再次物化可自愈（下次 spawn 重新写回）', async () => {
    const svc = makeService();
    svc.claudeMcpConfigPath('s1');
    await svc.releaseSession('s1');
    expect(existsSync(perSessionFile('s1'))).toBe(false);

    svc.claudeMcpConfigPath('s1');

    expect(existsSync(perSessionFile('s1'))).toBe(true);
  });
});
