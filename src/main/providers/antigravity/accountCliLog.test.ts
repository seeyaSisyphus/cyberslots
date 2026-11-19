import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { detectTransientAuthNetworkError, readProfileEmailFromLog } from './accountCliLog';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeLogDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agy-cli-log-'));
  dirs.push(dir);
  return dir;
}

describe('accountCliLog', () => {
  it('识别本次探测中 token 刷新 TLS 握手超时为瞬态网络故障（不误判登录失效）', () => {
    const dir = makeLogDir();
    const startedAt = Date.now();
    const file = join(dir, 'cli-20261118_124335.log');
    writeFileSync(
      file,
      [
        'I1118 12:43:35.918335 1 printmode.go:409] Print mode: not authenticated, trying silent auth',
        'I1118 12:43:35.919001 192 keyring.go:64] keyringAuth: loaded token, expiry=2026-11-18 12:47:36 +0800 CST expired=false',
        'W1118 12:43:45.918798 1 keyring.go:111] keyringAuth: timed out after 10s, skipping keyring auth',
        'W1118 12:43:45.919964 192 browser.go:256] token refresh failed due to network error: Post "https://oauth2.googleapis.com/token": net/http: TLS handshake timeout',
        'I1118 12:43:45.918852 1 printmode.go:432] Print mode: triggering interactive OAuth',
      ].join('\n'),
    );

    const detail = detectTransientAuthNetworkError(dir, startedAt - 500);
    expect(detail).toBe('net/http: TLS handshake timeout');
  });

  it('存在 invalid_grant / revoked 明确凭据拒收时，不按瞬态网络故障放行', () => {
    const dir = makeLogDir();
    const startedAt = Date.now();
    writeFileSync(
      join(dir, 'cli-20261118_124500.log'),
      [
        'W1118 12:45:01.000 1 keyring.go:111] keyringAuth: timed out after 10s, skipping keyring auth',
        'E1118 12:45:01.100 1 browser.go:256] oauth2: "invalid_grant" "Token has been expired or revoked."',
      ].join('\n'),
    );

    expect(detectTransientAuthNetworkError(dir, startedAt - 500)).toBeUndefined();
  });

  it('忽略本次探测之前留下的旧日志文件', () => {
    const dir = makeLogDir();
    const oldFile = join(dir, 'cli-20261118_100000.log');
    writeFileSync(oldFile, 'W1118 10:00:10 1 browser.go:256] token refresh failed due to network error: net/http: TLS handshake timeout\n');
    const oldDate = new Date(Date.now() - 60_000);
    utimesSync(oldFile, oldDate, oldDate);

    expect(detectTransientAuthNetworkError(dir, Date.now())).toBeUndefined();
  });

  it('readProfileEmailFromLog 读取邮箱并按 (file, mtime, size) 命中缓存', () => {
    const dir = makeLogDir();
    const file = join(dir, 'cli-20261118_130000.log');
    writeFileSync(file, 'I1118 13:00:01 1 server_oauth.go:226] OAuth: authenticated successfully as user@example.com\n');

    const first = readProfileEmailFromLog(dir);
    expect(first.email).toBe('user@example.com');
    expect(first.cache).toBeDefined();

    const second = readProfileEmailFromLog(dir, first.cache);
    expect(second.email).toBe('user@example.com');
    expect(second.cache).toBe(first.cache);
  });
});
