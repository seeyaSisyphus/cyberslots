import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

import type { AntigravityLoginView } from '@shared/antigravity';
import { cutText } from '@shared/text';

import { awaitEngineTreeExit, killEngineTree } from '../../engine/killTree';
import type { AntigravityAccountEnvironment } from './accountEnvironment';
import { antigravityDiagnostic } from '../../engine/antigravity/antigravityProtocol';
import { resolveAntigravityCli, antigravityCliMissingMessage } from '../../engine/antigravity/resolveAntigravity';
import { L } from '../../i18n';
import { log } from '../../log/logger';

export function authorizationCodeFromInput(input: unknown): string {
  if (typeof input !== 'string') throw new Error('请输入完整的 localhost 跳转地址或授权码');
  const text = input.trim();
  if (!text || text.length > 8192 || /[\r\n\0]/.test(text)) throw new Error('请输入完整的 localhost 跳转地址或授权码');
  if (!/^https?:\/\//i.test(text)) return text;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error('回调地址格式不正确，请完整复制浏览器地址栏内容');
  }
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('只接受 localhost 回调地址，不要粘贴其他网页地址');
  const code = url.searchParams.get('code');
  if (!code) throw new Error('这个回调地址没有 code 参数，请复制完整地址');
  return code;
}

function googleAuthorizationUrl(output: string): string | undefined {
  for (const candidate of output.match(/https:\/\/[^\s<>"']+/g) ?? []) {
    try {
      const url = new URL(candidate.replace(/[),.;]+$/, ''));
      if (url.protocol === 'https:' && url.hostname === 'accounts.google.com') return url.toString();
    } catch {
      // Ignore non-URL output from the CLI.
    }
  }
  return undefined;
}

export interface AntigravityLoginProcess {
  readonly state: AntigravityLoginView;
  readonly ready: Promise<void>;
  submit(input: string): Promise<void>;
  cancel(): Promise<void>;
}

export function startAntigravityLogin(options: {
  account: AntigravityAccountEnvironment;
  cliPath?: string;
  onState: (state: AntigravityLoginView) => void;
  onSuccess: () => Promise<void>;
}): AntigravityLoginProcess {
  const spec = resolveAntigravityCli([...options.account.acpArgs, '--login'], options.cliPath);
  // 未安装时不得 spawn（Windows 上 .cmd 是同步 EINVAL）：直接给可读的「未安装」错误，
  // 而不是把 spawn 的底层错误码扁给用户（账号池 `startLogin` 在 async 链上，会落成 RPC 错误）。
  if (spec.missing) throw new Error(antigravityCliMissingMessage(options.cliPath));
  const child: ChildProcessWithoutNullStreams = spawn(spec.command, spec.args, {
    cwd: process.cwd(),
    env: options.account.env ?? process.env,
    shell: spec.shell === true,
    detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const state: AntigravityLoginView = { status: 'starting' };
  log.info('engine.antigravity', 'login process spawned', { slot: options.account.slot, pid: child.pid });
  let output = '';
  let stderr = '';
  let finished = false;
  let cancelled = false;
  const ready = Promise.withResolvers<void>();
  const readyTimer = setTimeout(() => ready.resolve(), 5_000);
  readyTimer.unref?.();
  let loginProcess: AntigravityLoginProcess | undefined;
  const overallTimer = setTimeout(() => {
    void loginProcess?.cancel().then(() => update({ status: 'error', error: '登录超时（10 分钟），请重试' }));
  }, 10 * 60_000);
  overallTimer.unref?.();
  const update = (patch: Partial<AntigravityLoginView>): void => {
    log.info('engine.antigravity', 'login state', { slot: options.account.slot, status: patch.status ?? state.status });
    Object.assign(state, patch);
    options.onState({ ...state });
    ready.resolve();
  };
  const onOutput = (chunk: string): void => {
    output = cutText(output + chunk, 65_536);
    const url = googleAuthorizationUrl(output);
    if (url && state.authorizationUrl !== url) update({ status: 'waiting-for-code', authorizationUrl: url });
    else if (/please enter the authorization code/i.test(output) && state.status === 'starting') update({ status: 'waiting-for-code' });
  };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', onOutput);
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr = cutText(stderr + chunk, 8192);
    onOutput(chunk);
  });
  const finish = (error?: Error): void => {
    if (finished) return;
    finished = true;
    clearTimeout(readyTimer);
    clearTimeout(overallTimer);
    if (cancelled) {
      ready.resolve();
      return;
    }
    if (!error) {
      void options.onSuccess().then(() => update({ status: 'ready' })).catch((cause: unknown) => {
        update({ status: 'error', error: cause instanceof Error ? cause.message : String(cause) });
      }).finally(() => ready.resolve());
      return;
    }
    const detail = antigravityDiagnostic(error);
    update({
      status: 'error',
      error: /authentication failed|authorization.*(?:invalid|expired)|invalid_grant|timed out/i.test(detail)
        ? L('登录未完成：授权码无效、已使用或已过期。请重新点击“登录”，获取新的授权链接后粘贴最新授权码。', 'Sign-in incomplete: the authorization code is invalid, used, or expired. Click Sign in again for a new URL, then paste the newest code.')
        : detail,
    });
  };
  child.once('error', (error) => finish(error));
  child.once('close', (code) => {
    if (code === 0) finish();
    else finish(new Error(code === null ? '登录进程已结束，请重试' : stderr.trim() || `agy 登录失败（退出码 ${code}）`));
  });
  loginProcess = {
    state,
    ready: ready.promise,
    async submit(input) {
      log.info('engine.antigravity', 'login authorization input received', { slot: options.account.slot, len: input.length });
      if (finished || cancelled) throw new Error('登录已结束，请重新开始');
      const code = authorizationCodeFromInput(input);
      update({ status: 'finishing', error: undefined });
      await new Promise<void>((resolve, reject) => child.stdin.write(`${code}\n`, 'utf8', (error) => error ? reject(error) : resolve()));
    },
    async cancel() {
      if (finished || cancelled) return;
      cancelled = true;
      log.info('engine.antigravity', 'login cancelled', { slot: options.account.slot });
      child.stdin.end();
      killEngineTree(child, { group: process.platform !== 'win32' });
      await awaitEngineTreeExit(child);
      finish();
    },
  };
  return loginProcess;
}
