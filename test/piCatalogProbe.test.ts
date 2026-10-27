/**
 * piCatalogProbe 定向回归 —— 无活会话时的只读模型目录探针。
 *
 * 全部走假通道（零 spawn / 零凭据），钉住四件事：
 *  ① 版本门：低于 1.4.0 直接跳过，不 spawn；
 *  ② 启动参数：no-session/no-extensions/no-mcp/no-tools/no-approve 与临时 cwd；
 *  ③ 成功：`get_available_models` 归一进进程级 `piCatalog` 缓存；
 *  ④ 失败：短 TTL 冷却 + `force` 绕过，避免设置页每次重开都白起进程。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FakePiChannel, PI_TEST_MODELS } from '../src/main/engine/pi/fixtures/fakeChannel';
import type { PiTransportOptions } from '../src/main/engine/pi/PiTransport';
import { clearPiCatalog, getPiCatalog } from '../src/main/engine/pi/piCatalog';
import { PI_CATALOG_PROBE_ARGS, resetPiCatalogProbe, warmPiCatalog } from '../src/main/engine/pi/piCatalogProbe';

let cwd = '';
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'cs-pi-catalog-test-'));
  clearPiCatalog();
  resetPiCatalogProbe();
});
afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
  clearPiCatalog();
  resetPiCatalogProbe();
});

const okVersion = async (): Promise<string> => '1.4.0';

describe('warmPiCatalog', () => {
  it('★ 1.4.0 + 假通道：拉目录 → 归一进 piCatalog 缓存，探针参数无副作用', async () => {
    const channel = new FakePiChannel();
    let spawnArgs: string[] = [];
    const result = await warmPiCatalog({
      cwd,
      probeVersion: okVersion,
      resolveSpawn: (args) => {
        spawnArgs = args;
        return { command: 'fake-pi', args: [] };
      },
      createChannel: (opts) => channel.attach(opts),
    });
    expect(result.ok).toBe(true);
    expect(result.models).toBe(PI_TEST_MODELS.length);
    expect(channel.types()).toEqual(['get_available_models']);
    expect(channel.exited).toBe(true);
    // 无副作用边界：不落会话、不加载扩展/技能/模板/项目上下文/MCP/工具。
    expect(spawnArgs).toEqual([...PI_CATALOG_PROBE_ARGS]);
    expect(spawnArgs).toContain('--no-session');
    expect(spawnArgs).toContain('--no-extensions');
    expect(spawnArgs).toContain('--no-mcp');
    expect(spawnArgs).toContain('--no-tools');
    expect(spawnArgs).not.toContain('--session');
    expect(spawnArgs).not.toContain('--session-dir');
    const cached = getPiCatalog();
    expect(cached?.models.map((m) => m.slug)).toEqual([
      'anthropic/claude-sonnet-4',
      'anthropic/claude-haiku-4',
      'local/text-only',
    ]);
    expect(cached?.models[0]?.contextWindow).toBe(200_000);
  });

  it('★ 版本低于 1.4.0：跳过且不 spawn（版本门在解析/启动之前）', async () => {
    let spawned = false;
    const result = await warmPiCatalog({
      cwd,
      probeVersion: async () => '1.3.9',
      resolveSpawn: () => {
        spawned = true;
        return { command: 'fake-pi', args: [] };
      },
      createChannel: () => new FakePiChannel(),
    });
    expect(result.ok).toBe(false);
    expect(result.skipped).toBe('version');
    expect(spawned).toBe(false);
    expect(getPiCatalog()).toBeUndefined();
  });

  it('★ 失败后短 TTL 冷却；force 绕过冷却重新探测', async () => {
    let calls = 0;
    const failChannel = (): FakePiChannel => {
      calls += 1;
      const ch = new FakePiChannel(() => ({ success: false, error: 'no credentials' }));
      return ch;
    };
    const opts = {
      cwd,
      probeVersion: okVersion,
      resolveSpawn: () => ({ command: 'fake-pi', args: [] }),
      createChannel: (o: PiTransportOptions) => failChannel().attach(o),
    };
    const first = await warmPiCatalog(opts);
    expect(first.ok).toBe(false);
    expect(first.error).toContain('no credentials');
    const second = await warmPiCatalog(opts);
    expect(second.skipped).toBe('cooldown');
    expect(calls).toBe(1);
    const forced = await warmPiCatalog({ ...opts, force: true });
    expect(forced.ok).toBe(false);
    expect(calls).toBe(2);
  });

  it('★ 空目录不写缓存（未配置凭据 ≠ 没有模型）', async () => {
    const channel = new FakePiChannel(() => ({ success: true, data: { models: [] } }));
    const result = await warmPiCatalog({
      cwd,
      probeVersion: okVersion,
      resolveSpawn: () => ({ command: 'fake-pi', args: [] }),
      createChannel: (o) => channel.attach(o),
    });
    expect(result.ok).toBe(false);
    expect(getPiCatalog()).toBeUndefined();
  });
});
