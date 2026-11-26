import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  antigravityFailureError,
  antigravityFailureLogMark,
  antigravityTerminalFailure,
  parseAntigravityFailureLog,
  parseAntigravityTerminalNotice,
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

  it('识别 agy 1.5.9 末尾的 NOT_FOUND 终止状态，正文引用不误判', () => {
    const notice = '⚠ NOT_FOUND (code 404): Requested entity was not found.';
    expect(antigravityTerminalFailure(`已完成部分修改。\n${notice}\n`)).toBe(notice);
    expect(antigravityTerminalFailure(`${notice} 这只是引用。`)).toBeUndefined();
  });

  it('从真实 404 日志提取上游失败，不误判为额度耗尽', () => {
    const detail = parseAntigravityFailureLog(
      'E1116 12:45:31.293253 731 errorreport.go:307] agent executor error: generating and executing: NOT_FOUND (code 404): Requested entity was not found.',
    );
    expect(detail).toEqual({ kind: 'upstream', detail: 'NOT_FOUND (code 404): Requested entity was not found.' });
    expect(antigravityFailureError(detail)).toMatchObject({ code: 'antigravity-upstream-terminated' });
    expect(antigravityFailureError(detail).quotaExhausted).toBeUndefined();
  });

  it('通用 429 归 transient，官方 Individual quota 通知仍归硬额度', () => {
    const generic = parseAntigravityFailureLog(
      'E1123 13:50:02.211187 13043 errorreport.go:307] agent executor error: generating and executing: RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).',
    );
    expect(generic).toMatchObject({ kind: 'transient' });
    expect(antigravityFailureError(generic)).toMatchObject({ code: 'antigravity-transient', transient: true });
    expect(antigravityFailureError(generic).quotaExhausted).toBeUndefined();

    const official = parseAntigravityTerminalNotice(
      '⚠ RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h7m24s.',
    );
    expect(official).toMatchObject({ kind: 'quota' });
    expect(antigravityFailureError(official)).toMatchObject({ code: 'antigravity-quota-exhausted', quotaExhausted: true });
  });

  it('从真实执行器 INTERNAL 日志提取上游失败', () => {
    expect(parseAntigravityFailureLog(
      'E1123 13:50:02.211187 13043 errorreport.go:307] agent executor error: generating and executing: INTERNAL (code 500): backend failure',
    )).toEqual({ kind: 'upstream', detail: 'INTERNAL (code 500): backend failure' });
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

  it.each([
    'E1123 13:50:02.211187 13043 errorreport.go:282] Post "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchUserInfo": net/http: TLS handshake timeout',
    'E1123 13:57:06.732176 19421 errorreport.go:282] Post "https://daily-cloudcode-pa.googleapis.com/v1internal:recordTrajectoryAnalytics": EOF',
    'E1123 13:58:06.732176 19421 errorreport.go:282] Post "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchUserInfo": UNAVAILABLE',
    'E1123 13:59:06.732176 19421 errorreport.go:282] Failed to poll ListExperiments: UNAVAILABLE',
    'E1123 14:00:06.732176 19421 errorreport.go:100] minor internal error ignored',
  ])('后台辅助 RPC 与小写 internal 噪音不触发回合失败：%s', (line) => {
    expect(parseAntigravityFailureLog(line)).toBeUndefined();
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

describe('pollAntigravityFailureLog', () => {
  it('按 pid 增量追踪日志游标，同一条错误不重复上报，并切换读取新日志文件', async () => {
    const { mkdtempSync, appendFileSync, rmSync, utimesSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { pollAntigravityFailureLog } = await import('./antigravityFailure');

    const dir = mkdtempSync(join(tmpdir(), 'ag-failure-poll-'));
    try {
      expect(pollAntigravityFailureLog(undefined, dir, 4321)).toEqual({ mark: undefined, detail: undefined });

      const firstLog = join(dir, 'acp-server-first-4321.log');
      writeFileSync(firstLog, '');
      const t0 = pollAntigravityFailureLog(undefined, dir, 4321);
      expect(t0.mark).toEqual({ file: firstLog, offset: 0 });
      expect(t0.detail).toBeUndefined();

      appendFileSync(
        firstLog,
        'E1110 errorreport.go: agent executor error: generating and executing: FAILED_PRECONDITION (code 400): User location is not supported for the API use.\n',
      );
      const t1 = pollAntigravityFailureLog(t0.mark, dir, 4321);
      expect(t1.detail).toMatchObject({ kind: 'location', detail: 'User location is not supported for the API use.' });
      expect((t1.mark?.offset ?? 0) > 0).toBe(true);

      // 游标已推进：未追加新内容时重复轮询不再重复报错
      const t2 = pollAntigravityFailureLog(t1.mark, dir, 4321);
      expect(t2.mark).toEqual(t1.mark);
      expect(t2.detail).toBeUndefined();

      // 同 pid 新日志文件出现且 mtime 更新：切到新文件从 0 读取
      const secondLog = join(dir, 'acp-server-second-4321.log');
      writeFileSync(
        secondLog,
        'E1110 errorreport.go: agent executor error: RESOURCE_EXHAUSTED (code 429): Quota exceeded for model\n',
      );
      const future = new Date(Date.now() + 10_000);
      utimesSync(secondLog, future, future);

      const t3 = pollAntigravityFailureLog(t2.mark, dir, 4321);
      expect(t3.mark?.file).toBe(secondLog);
      expect((t3.mark?.offset ?? 0) > 0).toBe(true);
      expect(t3.detail).toMatchObject({ kind: 'quota' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('从真实日志提取模型不可用 / Pro 掉级错误，映射到 antigravity-model-unavailable', () => {
    const detail = parseAntigravityFailureLog(
      'E1116 15:05:10.000000 101 errorreport.go:307] agent executor error: generating and executing: INVALID_ARGUMENT (code 400): selected model "gemini-4-hydrogen" is not among the models available to this account',
    );
    expect(detail).toMatchObject({ kind: 'model-unavailable' });
    expect(antigravityFailureError(detail)).toMatchObject({
      code: 'antigravity-model-unavailable',
      transient: false,
    });
  });

  it('识别末尾 ⚠ UNAUTHENTICATED (code 401) 终止提示行，并区分回合中 access token 过期与真正登录失效', () => {
    const notice =
      '⚠ UNAUTHENTICATED (code 401): Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential. See https://developers.google.com/identity/sign-in/web/devconsole-project.';
    expect(antigravityTerminalFailure(`已完成检查。\n${notice}\n`)).toBe(notice);
    expect(antigravityTerminalFailure(`${notice} 正文引用而已`)).toBeUndefined();
    expect(antigravityTerminalFailure('⚠ Agent execution terminated due to error.')).toBe(
      '⚠ Agent execution terminated due to error.',
    );

    const logLine =
      'E1123 14:27:39.914543 1024078 errorreport.go:307] agent executor error: generating and executing: UNAUTHENTICATED (code 401): Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential.';
    const expiredDetail = parseAntigravityFailureLog(logLine);
    expect(expiredDetail).toMatchObject({ kind: 'token-expired' });
    expect(antigravityFailureError(expiredDetail)).toMatchObject({
      code: 'antigravity-token-expired',
      transient: true,
    });
    expect(antigravityFailureError(expiredDetail).message).toContain('自动刷新并重试');

    const revokedLog = `${logLine}\nW1123 14:27:40.000000 1024078 browser.go:265] oauth2: "invalid_grant" Token has been expired or revoked.`;
    const revokedDetail = parseAntigravityFailureLog(revokedLog);
    expect(revokedDetail).toMatchObject({ kind: 'auth' });
    const revokedErr = antigravityFailureError(revokedDetail);
    expect(revokedErr.code).toBe('antigravity-auth-required');
    expect(revokedErr.transient).toBeUndefined();

    expect(parseAntigravityTerminalNotice(notice)).toMatchObject({ kind: 'token-expired' });
    expect(parseAntigravityTerminalNotice('⚠ Agent execution terminated due to error.')).toBeUndefined();
  });

  it('识别 agy 1.5.17 预付费余额不足为 quota，503 MODEL_CAPACITY_EXHAUSTED 为 transient', () => {
    const prepaid = parseAntigravityFailureLog(
      'E1125 10:00:00.000000 101 errorreport.go:307] agent executor error: generating and executing: FAILED_PRECONDITION (code 400): Your organization\'s prepaid balance is insufficient. Contact your administrator to add funds.',
    );
    expect(prepaid).toMatchObject({ kind: 'quota' });
    expect(antigravityFailureError(prepaid)).toMatchObject({
      code: 'antigravity-quota-exhausted',
      quotaExhausted: true,
    });

    const capacity = parseAntigravityFailureLog(
      'E1125 10:01:00.000000 101 errorreport.go:307] agent executor error: generating and executing: UNAVAILABLE (code 503): MODEL_CAPACITY_EXHAUSTED',
    );
    expect(capacity).toMatchObject({ kind: 'transient' });
    expect(antigravityFailureError(capacity)).toMatchObject({
      code: 'antigravity-transient',
      transient: true,
    });
  });

  it('识别无 gRPC code 前缀的 agent executor error Quota reached 文案为 quota', () => {
    const bareThirdPartyLog = parseAntigravityFailureLog(
      'E1126 17:17:30.000000 101 errorreport.go:307] agent executor error: Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 4h56m47s.',
    );
    expect(bareThirdPartyLog).toMatchObject({ kind: 'quota' });
    expect(antigravityFailureError(bareThirdPartyLog)).toMatchObject({
      code: 'antigravity-quota-exhausted',
      quotaExhausted: true,
    });

    const bareIndividualNotice = parseAntigravityTerminalNotice(
      '⚠ failed to construct executor: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h10m.',
    );
    expect(bareIndividualNotice).toMatchObject({ kind: 'quota' });
    expect(antigravityFailureError(bareIndividualNotice)).toMatchObject({
      code: 'antigravity-quota-exhausted',
      quotaExhausted: true,
    });
  });
});

