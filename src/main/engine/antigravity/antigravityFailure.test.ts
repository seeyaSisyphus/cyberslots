import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  antigravityFailureError,
  antigravityFailureLogMark,
  antigravityTerminalFailure,
  parseAntigravityFailureLog,
  readAntigravityFailureLog,
} from './antigravityFailure';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'agy-failure-'));
  roots.push(root);
  return root;
}

describe('antigravityFailure · 通用终止与真实错误提取', () => {
  it('只把完整通用终止句判为失败，正文继续输出时不误判', () => {
    expect(antigravityTerminalFailure('\n⚠ Agent execution terminated due to error.\n')).toBe('⚠ Agent execution terminated due to error.');
    expect(antigravityTerminalFailure('分析如下：\n⚠ Agent execution terminated due to error.\n然后我继续执行。')).toBeUndefined();
    expect(antigravityTerminalFailure('Agent execution terminated due to error. 这只是引用。')).toBeUndefined();
  });

  it('从真实 400 日志提取地区限制，而不是只显示通用终止', () => {
    const log = 'E1110 16:24:53.739492 684 errorreport.go:273] agent executor error: generating and executing: FAILED_PRECONDITION (code 400): User location is not supported for the API use.';
    expect(parseAntigravityFailureLog(log)).toEqual({
      kind: 'location',
      detail: 'User location is not supported for the API use.',
    });
  });

  it('从本回合 errorreport 的 403 LOCATION_NOT_ELIGIBLE 提取地区码', () => {
    const log = 'E1110 16:25:17 errorreport.go:273] PERMISSION_DENIED LOCATION_NOT_ELIGIBLE\n"message": "Your location is not eligible for this service at this time. Detected location: CN."';
    expect(parseAntigravityFailureLog(log)).toMatchObject({ kind: 'location', location: 'CN', detail: 'PERMISSION_DENIED LOCATION_NOT_ELIGIBLE' });
  });

  it('后台 FetchConfig / ListExperiments 的地区 403 不冒充本回合真实错误', () => {
    const log = 'W1110 16:25:17 code_assist_client.go:429] AICode FetchConfig failed: "403 Forbidden" LOCATION_NOT_ELIGIBLE Detected location: CN';
    expect(parseAntigravityFailureLog(log)).toBeUndefined();
  });

  it('地区限制错误条显示地区码与原始错误，并明确不应切换账号', () => {
    const error = antigravityFailureError({
      kind: 'location',
      location: 'CN',
      detail: 'User location is not supported for the API use.',
    });
    expect(error.code).toBe('antigravity-location-unsupported');
    expect(error.message).toContain('当前网络位置（CN）不受支持');
    expect(error.message).toContain('切换账号不会解决');
    expect(error.message).toContain('原始错误：User location is not supported for the API use.');
  });

  it('普通日志、启动期未登录警告和正文中的状态词不得冒充真实错误', () => {
    expect(parseAntigravityFailureLog('error getting token source: You are not logged into Antigravity.')).toBeUndefined();
    expect(parseAntigravityFailureLog('user transcript: FAILED_PRECONDITION (code 400): example only')).toBeUndefined();
    expect(parseAntigravityFailureLog('quota analysis in normal assistant output')).toBeUndefined();
  });

  it('只读取回合开始后新增的日志，不复用历史错误', () => {
    const root = tempRoot();
    const file = join(root, 'acp-server-20261110_000000-123.log');
    writeFileSync(file, 'E old errorreport.go: agent executor error: RESOURCE_EXHAUSTED history\n');
    const mark = antigravityFailureLogMark(root, 123);
    expect(mark).toBeDefined();
    writeFileSync(file, `${'E old errorreport.go: agent executor error: RESOURCE_EXHAUSTED history\n'}E now errorreport.go: agent executor error: generating and executing: FAILED_PRECONDITION (code 400): User location is not supported for the API use.\n`);
    expect(readAntigravityFailureLog(mark!)).toMatchObject({ kind: 'location', detail: 'User location is not supported for the API use.' });
  });
});
