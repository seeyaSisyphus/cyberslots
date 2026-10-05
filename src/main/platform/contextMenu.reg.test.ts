import { beforeEach, describe, expect, it, vi } from 'vitest';

// 真实 reg.exe 无法在单测里稳定复现「超时被杀/被安全软件拦截」—— mock 掉
// child_process 逐个出队预设结果，覆盖查询三态解析（退出码 1=确定未启用 vs
// killed=未知态）与启动自愈编排。真机注册表幂等往返由 contextMenu.test.ts 覆盖。

type RegOutcome = { stdout?: string; code?: number; killed?: boolean };
const reg = vi.hoisted(() => ({ calls: [] as string[][], outcomes: [] as RegOutcome[] }));

vi.mock('node:child_process', () => ({
  execFile: (
    _file: string,
    args: string[],
    _opts: unknown,
    cb: (err: Error | null, out?: { stdout: string; stderr: string }) => void,
  ) => {
    reg.calls.push(args);
    const next = reg.outcomes.shift();
    if (next && (next.code !== undefined || next.killed)) {
      cb(Object.assign(new Error('reg.exe failed'), { code: next.code, killed: next.killed }), undefined);
    } else {
      cb(null, { stdout: next?.stdout ?? '', stderr: '' });
    }
  },
}));
vi.mock('electron', () => ({ app: { isPackaged: true, getAppPath: () => 'C:\\cyberslots' } }));
vi.mock('../log/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { ensureContextMenuRegistration, getContextMenuStatus } from './contextMenu';

const REG_SZ_LINE = (exe: string) => `    (默认)    REG_SZ    "${exe}" "%1"\r\n`;

describe.skipIf(process.platform !== 'win32')('contextMenu 查询三态与启动自愈', () => {
  beforeEach(() => {
    reg.calls.length = 0;
    reg.outcomes.length = 0;
  });

  it('退出码 1 = 确定未启用（非查询失败），且不再多查一次', async () => {
    reg.outcomes.push({ code: 1 });
    const status = await getContextMenuStatus(true);
    expect(status.enabled).toBe(false);
    expect(status.queryFailed).toBeUndefined();
    expect(reg.calls.length).toBe(1);
  });

  it('查询持续失败（超时被杀）→ queryFailed + enabled 回退偏好，不再谎报「关」', async () => {
    reg.outcomes.push({ killed: true }, { killed: true });
    const status = await getContextMenuStatus(true);
    expect(status.queryFailed).toBe(true);
    expect(status.enabled).toBe(true); // 偏好回退而非实测
    expect(reg.calls.length).toBe(2); // 失败重试一次
  });

  it('查询持续失败且无偏好回退 → enabled:false + queryFailed', async () => {
    reg.outcomes.push({ killed: true }, { killed: true });
    const status = await getContextMenuStatus();
    expect(status.queryFailed).toBe(true);
    expect(status.enabled).toBe(false);
  });

  it('瞬态失败重试后命中 → 按实测返回且无 queryFailed', async () => {
    reg.outcomes.push({ killed: true }, { stdout: REG_SZ_LINE(process.execPath) });
    const status = await getContextMenuStatus(true);
    expect(status.enabled).toBe(true);
    expect(status.queryFailed).toBeUndefined();
    expect(status.pathMismatch).toBe(false);
    expect(status.registeredPath).toBe(`"${process.execPath}" "%1"`);
  });

  it('注册命令指向别的 exe → pathMismatch', async () => {
    reg.outcomes.push({ stdout: REG_SZ_LINE('C:\\other\\app.exe') });
    const status = await getContextMenuStatus();
    expect(status.enabled).toBe(true);
    expect(status.pathMismatch).toBe(true);
  });

  it('自愈：偏好关闭 → 不查也不写', async () => {
    await ensureContextMenuRegistration(false, 'zh');
    expect(reg.calls.length).toBe(0);
  });

  it('自愈：偏好开启但键丢失 → 静默重注册（3 键 × 3 值）', async () => {
    reg.outcomes.push({ code: 1 });
    await ensureContextMenuRegistration(true, 'zh');
    expect(reg.calls[0]?.[0]).toBe('query');
    const adds = reg.calls.filter((a) => a[0] === 'add');
    expect(adds.length).toBe(9);
  });

  it('自愈：状态未知（查询失败）→ 不动注册表', async () => {
    reg.outcomes.push({ killed: true }, { killed: true });
    await ensureContextMenuRegistration(true, 'zh');
    expect(reg.calls.every((a) => a[0] === 'query')).toBe(true);
  });

  it('自愈：健康在册且路径一致 → 不重复注册', async () => {
    reg.outcomes.push({ stdout: REG_SZ_LINE(process.execPath) });
    await ensureContextMenuRegistration(true, 'zh');
    expect(reg.calls.filter((a) => a[0] === 'add').length).toBe(0);
  });

  it('自愈：路径漂移失配 → 重注册对齐', async () => {
    reg.outcomes.push({ stdout: REG_SZ_LINE('C:\\old-location\\CyberSlots.exe') });
    await ensureContextMenuRegistration(true, 'zh');
    expect(reg.calls.filter((a) => a[0] === 'add').length).toBe(9);
  });
});
