import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { describe, expect, it } from 'vitest';

import { Harness } from '../sdk/harness';

const execFileAsync = promisify(execFile);

describe('E2E 主进程权威隔离', () => {
  it('真实路径、数据目录、终端和日常 Chrome 均在写前拒绝', async () => {
    const harness = await Harness.attach();
    await expect(harness.api('fsWrite', '/tmp/harness-escape.txt', 'sentinel', '/')).rejects.toThrow(/Harness blocked/);
    await expect(harness.api('dataDirSet', '/tmp/production-data')).rejects.toThrow(/Harness blocked/);
    await expect(harness.api('terminalCreate', 'terminal-e2e', harness.paths.demoRepo, 'e2e')).rejects.toThrow(/Harness blocked/);
    await expect(harness.api('attachmentDataUrl', '/etc/hosts')).rejects.toThrow(/Harness blocked/);
    await expect(harness.api('fsGitStatus', '/real-project')).rejects.toThrow(/Harness blocked/);
    await expect(harness.api('webExternalCapture', 'any-window')).resolves.toBeNull();
    await expect(harness.api('settingsSet', {
      browserUse: {
        enabled: false,
        mode: 'everyday',
        warmStart: true,
        navWhitelist: [],
        devtoolsWhitelist: [],
        agentTabs: false,
        devtoolsReadPolicy: 'ask',
      },
    })).rejects.toThrow(/Harness blocked/);
    await expect(harness.api('fsWrite', `${harness.paths.demoRepo}/safe.txt`, 'safe', harness.paths.demoRepo)).resolves.toBeUndefined();
  });

  it('附着已有实例后的启动失败不得回滚关闭原实例', async () => {
    const harness = await Harness.attach();
    const bootId = harness.instance.bootId;
    let failed = false;
    try {
      await execFileAsync(process.execPath, ['scripts/harness/cli.mjs', 'up', '--with-mobile', '--pair', '--profile', harness.paths.profile], {
        cwd: process.cwd(),
        env: process.env,
        timeout: 30_000,
      });
    } catch (error) {
      failed = true;
      expect(String(error)).toContain('--with-remote');
    }
    expect(failed).toBe(true);
    expect((await Harness.attach()).instance.bootId).toBe(bootId);
  });
});
