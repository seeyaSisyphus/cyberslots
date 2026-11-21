import { describe, expect, it } from 'vitest';

import { EngineStartError, attributeStartupError } from './engineError';

describe('attributeStartupError', () => {
  it('typed EngineStartError 原样信任', () => {
    const err = new EngineStartError(
      { source: 'engine', cause: 'engine-config', impact: 'blocking', phase: 'config', code: 'x' },
      'x',
    );
    const a = attributeStartupError(err, 'start');
    expect(a.detail).toEqual(err.detail);
    expect(a.message).toBe('x');
  });

  it('WorkspaceMissingError 归 app，正文只写事实（不含请/建议）', () => {
    const err = new Error('工作目录不存在（可能已删除或移动）：/tmp/x');
    err.name = 'WorkspaceMissingError';
    (err as Error & { cwd?: string; reason?: 'missing' | 'file' }).cwd = '/tmp/x';
    (err as Error & { cwd?: string; reason?: 'missing' | 'file' }).reason = 'missing';
    const a = attributeStartupError(err, 'preflight');
    expect(a.detail.cause).toBe('app');
    expect(a.detail.phase).toBe('config');
    expect(a.detail.code).toBe('workspace.missing');
    expect(a.message).toContain('/tmp/x');
    expect(a.message).not.toMatch(/请|建议|重试/);
  });

  it('spawn ENOENT/EACCES 归 environment', () => {
    const enoent = Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT', path: 'claude' });
    expect(attributeStartupError(enoent, 'start').detail).toMatchObject({
      cause: 'environment',
      phase: 'spawn',
      code: 'cli.not-found',
    });
    const eacces = Object.assign(new Error('spawn claude EACCES'), { code: 'EACCES', path: '/x/claude' });
    expect(attributeStartupError(eacces, 'start').detail).toMatchObject({
      cause: 'environment',
      phase: 'spawn',
      code: 'cli.not-executable',
    });
  });

  it('端口冲突归 environment/ready；版本闸门归 engine/version-gate', () => {
    expect(attributeStartupError(new Error('Failed to start server. Is port 43111 in use?'), 'start').detail).toMatchObject({
      cause: 'environment',
      phase: 'ready',
      code: 'port.in-use',
    });
    expect(attributeStartupError(new Error('opencode CLI 版本过低（1.0.0）'), 'start').detail).toMatchObject({
      cause: 'engine',
      phase: 'version-gate',
      code: 'engine.version-gate',
    });
  });

  it('无证据的 start 错误回退 engine，不硬编码 client', () => {
    const a = attributeStartupError(new Error('boom'), 'start');
    expect(a.detail.source).toBe('engine');
    expect(a.detail.cause).toBe('engine');
    expect(a.detail.phase).toBe('spawn');
  });

  it('超过 1000 字且多行的启动错误在 fullMessage 中完整保留（含脱敏），message 维持卡面单行收口', () => {
    const raw = `line1 token=sk-live-SECRET\n${'M'.repeat(1_400)}-END`;
    const typed = new EngineStartError(
      { source: 'engine', cause: 'engine', impact: 'blocking', phase: 'spawn', code: 'x' },
      raw,
    );
    expect(typed.message.length).toBeLessThanOrEqual(1_000);
    expect(typed.message).not.toContain('\n');
    expect(typed.fullMessage).toContain('\n');
    expect(typed.fullMessage).not.toContain('sk-live-SECRET');
    expect(typed.fullMessage).toContain(`${'M'.repeat(1_400)}-END`);

    const attrTyped = attributeStartupError(typed, 'start');
    expect(attrTyped.fullMessage).toBe(typed.fullMessage);

    const attrPlain = attributeStartupError(new Error(raw), 'start');
    expect(attrPlain.message.length).toBeLessThanOrEqual(1_000);
    expect(attrPlain.fullMessage).toContain(`${'M'.repeat(1_400)}-END`);
    expect(attrPlain.fullMessage).toContain('\n');
    expect(attrPlain.fullMessage).not.toContain('sk-live-SECRET');
  });
});
