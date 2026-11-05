import { spawn, type ChildProcess } from 'node:child_process';

/** 父进程退出或 stdin 断链时，终止独立进程组里的 dsh web。 */
export const DSH_PARENT_WATCHDOG_SCRIPT = String.raw`
import { spawn } from 'node:child_process';
const ownerPid = Number(process.argv[1]);
const serverPid = Number(process.argv[2]);
let retiring = false;
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const finish = () => process.exit(0);
const killServer = () => {
  if (!alive(serverPid)) {
    finish();
    return;
  }
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/pid', String(serverPid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    killer.once('error', () => {
      try { process.kill(serverPid, 'SIGKILL'); } catch { }
      finish();
    });
    killer.once('exit', finish);
    return;
  }
  const signal = (name) => {
    try {
      process.kill(-serverPid, name);
    } catch {
      try { process.kill(serverPid, name); } catch { }
    }
  };
  signal('SIGTERM');
  setTimeout(() => {
    signal('SIGKILL');
    finish();
  }, 3000);
};
const retire = () => {
  if (retiring) return;
  retiring = true;
  clearInterval(watch);
  killServer();
};
const watch = setInterval(() => {
  if (!alive(ownerPid) || !alive(serverPid)) retire();
}, 5000);
process.stdin.resume();
process.stdin.once('end', retire);
process.stdin.once('error', retire);
`;

export function spawnDshParentWatchdog(serverPid: number, ownerPid = process.pid): ChildProcess {
  return spawn(process.execPath, [
    '--input-type=module',
    '-e',
    DSH_PARENT_WATCHDOG_SCRIPT,
    String(ownerPid),
    String(serverPid),
  ], {
    detached: process.platform !== 'win32',
    windowsHide: true,
    stdio: ['pipe', 'ignore', 'ignore'],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
}
