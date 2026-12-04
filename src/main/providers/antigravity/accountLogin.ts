import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import type { AntigravityLoginView } from '@shared/antigravity';
import { cutText } from '@shared/text';

import { awaitEngineTreeExit, killEngineTree } from '../../engine/killTree';
import type { AntigravityAccountEnvironment } from './accountEnvironment';
import { antigravityDiagnostic } from '../../engine/antigravity/antigravityProtocol';
import {
  antigravityCliMissingMessage,
  antigravitySpawnEnv,
  resolveAntigravityCli,
} from '../../engine/antigravity/resolveAntigravity';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import {
  managedChildPathHint,
  registerDarwinManagedChild,
  unregisterDarwinManagedChild,
} from '../../platform/processOwnership';

export function authorizationCodeFromInput(input: unknown): string {
  if (typeof input !== 'string') {
    throw new Error(
      L('请输入完整的 localhost 跳转地址或授权码', 'Please enter the full localhost redirect URL or authorization code'),
    );
  }
  const text = input.trim();
  if (!text || text.length > 8192 || /[\r\n\0]/.test(text)) {
    throw new Error(
      L('请输入完整的 localhost 跳转地址或授权码', 'Please enter the full localhost redirect URL or authorization code'),
    );
  }
  if (!/^https?:\/\//i.test(text)) return text;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error(
      L('回调地址格式不正确，请完整复制浏览器地址栏内容', 'Invalid callback URL format; copy the full address bar URL'),
    );
  }
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error(
      L('只接受 localhost 回调地址，不要粘贴其他网页地址', 'Only localhost callback URLs are accepted; do not paste other URLs'),
    );
  }
  const code = url.searchParams.get('code');
  if (!code) {
    throw new Error(
      L('这个回调地址没有 code 参数，请复制完整地址', 'Callback URL is missing the code parameter; copy the full URL'),
    );
  }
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

/**
 * Linux 上 `agy acp --login` 会忽略 `$BROWSER` 直接调 `xdg-open`；在无默认浏览器或隔离
 * `XDG_CONFIG_HOME` / `DBUS_SESSION_BUS_ADDRESS` 环境下，`exo-open` 等桌面打开器会弹出
 * 「无法执行默认网络浏览器」系统错误窗。这里在登录子进程 PATH 首项放置空操作 `xdg-open`，
 * 仅拦截拉起桌面浏览器的副作用，授权 URL 仍正常输出给 UI 复制。
 */
function prepareLoginEnvironment(baseEnv: NodeJS.ProcessEnv): { env: NodeJS.ProcessEnv; cleanup: () => void } {
  if (process.platform !== 'linux') return { env: baseEnv, cleanup: () => undefined };
  let binDir: string | undefined;
  try {
    binDir = mkdtempSync(join(tmpdir(), 'cyberslots-agy-login-'));
    const shim = join(binDir, 'xdg-open');
    writeFileSync(shim, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    chmodSync(shim, 0o755);
    const currentPath = baseEnv.PATH ?? '';
    return {
      env: { ...baseEnv, PATH: currentPath ? `${binDir}${delimiter}${currentPath}` : binDir },
      cleanup: () => {
        if (!binDir) return;
        const dir = binDir;
        binDir = undefined;
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {
          // Best-effort temp cleanup.
        }
      },
    };
  } catch {
    if (binDir) {
      try {
        rmSync(binDir, { recursive: true, force: true });
      } catch {
        // Best-effort temp cleanup.
      }
    }
    return { env: baseEnv, cleanup: () => undefined };
  }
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
  const loginEnv = prepareLoginEnvironment(options.account.env ?? process.env);
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(spec.command, spec.args, {
      cwd: process.cwd(),
      env: antigravitySpawnEnv(spec, loginEnv.env),
      shell: spec.shell === true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (error) {
    loginEnv.cleanup();
    throw error;
  }
  const childPid = child.pid;
  if (childPid && process.platform === 'darwin') {
    registerDarwinManagedChild({
      pid: childPid,
      pathHint: managedChildPathHint(spec.command, spec.args, 'agy'),
      kind: 'antigravity-login',
    });
  }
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
    void loginProcess?.cancel().then(() =>
      update({
        status: 'error',
        error: L('登录超时（10 分钟），请重试', 'Sign-in timed out (10 minutes); please retry'),
      }),
    );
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
    if (childPid) unregisterDarwinManagedChild(childPid);
    if (finished) return;
    finished = true;
    clearTimeout(readyTimer);
    clearTimeout(overallTimer);
    loginEnv.cleanup();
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
  child.once('exit', () => {
    if (childPid) unregisterDarwinManagedChild(childPid);
  });
  child.once('close', (code) => {
    if (code === 0) finish();
    else {
      finish(
        new Error(
          code === null
            ? L('登录进程已结束，请重试', 'Sign-in process exited; please retry')
            : stderr.trim() || L(`agy 登录失败（退出码 ${code}）`, `agy sign-in failed (exit code ${code})`),
        ),
      );
    }
  });
  loginProcess = {
    state,
    ready: ready.promise,
    async submit(input) {
      log.info('engine.antigravity', 'login authorization input received', { slot: options.account.slot, len: input.length });
      if (finished || cancelled) {
        throw new Error(L('登录已结束，请重新开始', 'Sign-in has ended; please start over'));
      }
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
