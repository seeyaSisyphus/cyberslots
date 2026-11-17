import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const userData = vi.hoisted(() => {
  const sep = process.platform === 'win32' ? '\\' : '/';
  const raw = process.env.TEMP || process.env.TMP || (process.platform === 'win32' ? process.cwd() : '/tmp');
  const base = /^([A-Za-z]:[\\/]|\\|\/)/.test(raw) ? raw : `${process.cwd()}${sep}${raw}`;
  return `${base}${sep}cs-shadow-gc-${process.pid}-${Date.now()}`;
});

vi.mock('electron', () => ({
  app: { getPath: () => userData },
}));

import { ShadowGit } from './shadowGit';
import { shadowEventBus } from './shadowGitObserver';
import type { ShadowGitAllEvent } from './shadowGitObserver';

type GcEvent = Extract<ShadowGitAllEvent, { scope: 'gc' }>;
type GitResult = { code: number; stdout: string; stderr: string; timedOut: boolean };

describe('ShadowGit.gc failure reporting', () => {
  const root = join(userData, 'work');

  beforeAll(() => {
    mkdirSync(root, { recursive: true });
  });

  afterAll(() => {
    rmSync(userData, { recursive: true, force: true });
  });

  it('prune 失败向上抛出，main 不再误报 success', async () => {
    const git = new ShadowGit();
    writeFileSync(join(root, 'a.txt'), 'before\n');
    const hash = await git.snapshot(root);
    expect(hash).toBeTruthy();

    const rawGit = Reflect.get(git, 'git') as (gitdir: string, root: string, args: string[]) => Promise<GitResult>;
    const realGit = rawGit.bind(git);
    Reflect.set(
      git,
      'git',
      vi.fn(async (gitdir: string, gitRoot: string, args: string[]) => {
        if (args[0] === 'gc') return { code: 1, stdout: '', stderr: 'simulated prune failure', timedOut: false };
        return realGit(gitdir, gitRoot, args);
      }),
    );

    const events: GcEvent[] = [];
    const onEvent = (event: ShadowGitAllEvent): void => {
      if (event.scope === 'gc') events.push(event);
    };
    shadowEventBus.on('shadow-git-event', onEvent);
    try {
      await expect(git.gc(root, [hash!])).rejects.toThrow('simulated prune failure');
    } finally {
      shadowEventBus.off('shadow-git-event', onEvent);
    }

    const prune = events.find((event) => event.phase === 'prune' && event.status === 'error');
    expect(prune?.error).toBe('simulated prune failure');
    const main = events.find((event) => event.phase === 'main' && event.status === 'error');
    expect(main?.traceId).toBe(prune?.traceId);
    expect(main?.error).toContain('simulated prune failure');
    expect(events.some((event) => event.traceId === prune?.traceId && event.phase === 'main' && event.status === 'success')).toBe(false);
  });
});
