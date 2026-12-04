import { describe, expect, it, vi } from 'vitest';

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  LOGIN_SHELL_ENV_END,
  LOGIN_SHELL_ENV_START,
  applyDarwinStaticPathFallback,
  darwinStaticBinDirs,
  hydrateDarwinLoginShellEnv,
  mergeDarwinPath,
  parseLoginShellEnvMarker,
  readUserNpmrcPrefix,
  resolveLoginShellCommand,
  resolveNpmConfigPrefix,
} from './loginShellPath';

describe('loginShellPath', () => {
  it('parses allowlisted variables between markers and ignores MOTD / unknown keys', () => {
    const stdout = [
      'Last login: Fri Nov 28 10:00:00 on ttys001',
      LOGIN_SHELL_ENV_START,
      'PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin',
      'HOMEBREW_PREFIX=/opt/homebrew',
      'UNTRUSTED_SECRET=should-not-pass',
      'LANG=en_US.UTF-8',
      LOGIN_SHELL_ENV_END,
      'trailing banner noise',
    ].join('\n');

    expect(parseLoginShellEnvMarker(stdout)).toEqual({
      PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin',
      HOMEBREW_PREFIX: '/opt/homebrew',
      LANG: 'en_US.UTF-8',
    });
  });

  it('returns empty object when markers are incomplete or missing', () => {
    expect(parseLoginShellEnvMarker(`${LOGIN_SHELL_ENV_START}\nPATH=/usr/bin`)).toEqual({});
    expect(parseLoginShellEnvMarker('plain output')).toEqual({});
  });

  it('merges PATH segments preserving order and deduplicating empty or duplicate segments', () => {
    expect(
      mergeDarwinPath('/opt/homebrew/bin::/usr/bin:', ['/usr/bin:/usr/local/bin', '/Users/u/.bun/bin']),
    ).toBe('/opt/homebrew/bin:/usr/bin:/usr/local/bin:/Users/u/.bun/bin');
  });

  it('enumerates existing macOS toolchain dirs including ~/.local/node/bin, NPM_CONFIG_PREFIX, and newest nvm node first', () => {
    const existing = new Set([
      '/opt/homebrew/bin',
      '/Users/alice/.local/bin',
      '/Users/alice/.local/node/bin',
      '/Users/alice/.local/node/lib/node_modules/.bin',
      '/Users/alice/custom-npm/bin',
      '/Users/alice/.nvm/versions/node/v20.11.0/bin',
      '/Users/alice/.nvm/versions/node/v22.14.0/bin',
      '/usr/bin',
      '/bin',
    ]);
    const dirs = darwinStaticBinDirs(
      '/Users/alice',
      { NPM_CONFIG_PREFIX: '/Users/alice/custom-npm' },
      {
        dirExists: (p) => existing.has(p),
        readDir: (p) =>
          p === '/Users/alice/.nvm/versions/node' ? ['v20.11.0', 'v22.14.0', 'README'] : [],
      },
    );

    expect(dirs).toEqual([
      '/opt/homebrew/bin',
      '/Users/alice/.local/bin',
      '/Users/alice/.local/node/bin',
      '/Users/alice/.local/node/lib/node_modules/.bin',
      '/Users/alice/custom-npm/bin',
      '/Users/alice/.nvm/versions/node/v22.14.0/bin',
      '/Users/alice/.nvm/versions/node/v20.11.0/bin',
      '/usr/bin',
      '/bin',
    ]);
  });

  it('applyDarwinStaticPathFallback appends static dirs on darwin and leaves non-darwin untouched', () => {
    const envDarwin: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin' };
    const result = applyDarwinStaticPathFallback({
      platform: 'darwin',
      env: envDarwin,
      homeDir: '/Users/alice',
      dirExists: (p) => p === '/opt/homebrew/bin' || p === '/usr/bin' || p === '/bin',
      readDir: () => [],
    });
    expect(result).toBe('/usr/bin:/bin:/opt/homebrew/bin');
    expect(envDarwin.PATH).toBe('/usr/bin:/bin:/opt/homebrew/bin');

    const envLinux: NodeJS.ProcessEnv = { PATH: '/usr/bin' };
    expect(
      applyDarwinStaticPathFallback({
        platform: 'linux',
        env: envLinux,
        homeDir: '/home/alice',
        dirExists: () => true,
        readDir: () => [],
      }),
    ).toBe('/usr/bin');
    expect(envLinux.PATH).toBe('/usr/bin');
  });

  it('hydrateDarwinLoginShellEnv runs shell -ilc with shell:false and merges login PATH ahead of Finder PATH', async () => {
    const env: NodeJS.ProcessEnv = {
      SHELL: '/bin/zsh',
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    };
    const execFile = vi.fn(async () => ({
      stdout: `${LOGIN_SHELL_ENV_START}\nPATH=/Users/alice/.nvm/versions/node/v22.14.0/bin:/opt/homebrew/bin:/usr/bin\nHOMEBREW_PREFIX=/opt/homebrew\n${LOGIN_SHELL_ENV_END}\n`,
      stderr: '',
    }));

    const res = await hydrateDarwinLoginShellEnv({
      platform: 'darwin',
      env,
      homeDir: '/Users/alice',
      fileExists: (p) => p === '/bin/zsh',
      dirExists: (p) => p === '/usr/local/bin' || p === '/bin',
      readDir: () => [],
      execFile,
    });

    expect(res.applied).toBe(true);
    expect(execFile).toHaveBeenCalledWith(
      '/bin/zsh',
      expect.arrayContaining(['-ilc']),
      expect.objectContaining({ shell: false }),
    );
    expect(env.PATH).toBe(
      '/Users/alice/.nvm/versions/node/v22.14.0/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin',
    );
    expect(env.HOMEBREW_PREFIX).toBe('/opt/homebrew');
  });

  it('hydrateDarwinLoginShellEnv fails open to static fallback when shell times out', async () => {
    const env: NodeJS.ProcessEnv = {
      SHELL: '/bin/zsh',
      PATH: '/usr/bin:/bin',
    };
    const res = await hydrateDarwinLoginShellEnv({
      platform: 'darwin',
      env,
      homeDir: '/Users/alice',
      fileExists: (p) => p === '/bin/zsh',
      dirExists: (p) => p === '/opt/homebrew/bin',
      readDir: () => [],
      execFile: async () => {
        throw new Error('ETIMEDOUT');
      },
    });

    expect(res.applied).toBe(false);
    expect(res.path).toBe('/usr/bin:/bin:/opt/homebrew/bin');
    expect(env.PATH).toBe('/usr/bin:/bin:/opt/homebrew/bin');
  });

  it('resolveLoginShellCommand quotes unset variables with ${VAR-} for set -u / nounset compatibility', () => {
    const cmd = resolveLoginShellCommand({
      env: { SHELL: '/bin/zsh' },
      fileExists: (p) => p === '/bin/zsh',
    });
    expect(cmd).not.toBeNull();
    expect(cmd!.args[1]).toContain('${HOMEBREW_PREFIX-}');
    expect(cmd!.args[1]).toContain('${NVM_DIR-}');
    expect(cmd!.args[1]).toContain('${npm_config_prefix-}');
    expect(cmd!.args[1]).not.toMatch(/[^$]"\$HOMEBREW_PREFIX"/);
  });

  it('supports lowercase npm_config_prefix, ~/.npmrc prefix= fallback, and refreshes staticDirs after shell extraction', async () => {
    expect(
      readUserNpmrcPrefix('/Users/alice', (p) =>
        p === '/Users/alice/.npmrc' ? '# comment\nprefix = "~/.custom-npm"\n' : undefined,
      ),
    ).toBe('/Users/alice/.custom-npm');

    expect(
      resolveNpmConfigPrefix('/Users/alice', { npm_config_prefix: '/Users/alice/.lower-npm' }, () => undefined),
    ).toBe('/Users/alice/.lower-npm');

    const staticFromNpmrc = darwinStaticBinDirs('/Users/alice', {}, {
      dirExists: (p) => p === '/Users/alice/.custom-npm/bin' || p === '/Users/alice/.custom-npm/lib/node_modules/.bin',
      readDir: () => [],
      readFile: (p) => (p === '/Users/alice/.npmrc' ? 'prefix=~/.custom-npm\n' : undefined),
    });
    expect(staticFromNpmrc).toContain('/Users/alice/.custom-npm/bin');
    expect(staticFromNpmrc).toContain('/Users/alice/.custom-npm/lib/node_modules/.bin');

    const env: NodeJS.ProcessEnv = { SHELL: '/bin/zsh', PATH: '/usr/bin:/bin' };
    const res = await hydrateDarwinLoginShellEnv({
      platform: 'darwin',
      env,
      homeDir: '/Users/alice',
      fileExists: (p) => p === '/bin/zsh',
      dirExists: (p) => p === '/Users/alice/.extracted-npm/bin',
      readDir: () => [],
      readFile: () => undefined,
      execFile: async () => ({
        stdout: `${LOGIN_SHELL_ENV_START}\nPATH=/usr/bin:/bin\nnpm_config_prefix=/Users/alice/.extracted-npm\n${LOGIN_SHELL_ENV_END}\n`,
        stderr: '',
      }),
    });
    expect(res.applied).toBe(true);
    expect(env.npm_config_prefix).toBe('/Users/alice/.extracted-npm');
    expect(env.PATH).toContain('/Users/alice/.extracted-npm/bin');
  });
});
