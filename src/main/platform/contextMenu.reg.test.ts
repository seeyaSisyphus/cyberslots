import { beforeEach, describe, expect, it, vi } from 'vitest';

import { extractCommandExe, win32CommandDrifted } from './contextMenu/backend-win32';

// 真实 reg.exe 无法在单测里稳定复现「超时被杀/被安全软件拦截」—— mock 掉
// child_process 逐个出队预设结果，覆盖查询三态解析（退出码 1=确定未启用 vs
// killed=未知态）与启动自愈编排。真机注册表幂等往返由 contextMenu.test.ts 覆盖。

type RegOutcome = { stdout?: string; code?: number; killed?: boolean };
const reg = vi.hoisted(() => ({ calls: [] as string[][], outcomes: [] as RegOutcome[] }));
/** 可变的 electron 替身状态（个别用例需要临时切 isPackaged / appPath）。 */
const appState = vi.hoisted(() => ({ isPackaged: true, appPath: 'C:\\cyberslots' }));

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
vi.mock('electron', () => ({
  // 必须给全 facade 间接用到的 electron 面：`getPath` 供 Linux 自启动模块（被门面静态
  // 引入）在模块级解析路径用，缺了会在 Windows CI 上「import 即抛」，把整套契约 301
  // 用例炸掉 —— 而它们只在 Windows 跑，Linux 本地看不见（2026-10-12 自审补全）。
  app: {
    get isPackaged() {
      return appState.isPackaged;
    },
    getAppPath: () => appState.appPath,
    getPath: () => 'C:\\cyberslots-data',
  },
}));
vi.mock('../log/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { enableContextMenu, ensureContextMenuRegistration, getContextMenuStatus } from './contextMenu';
import { WIN32_REG_KEYS } from './contextMenu/backend-win32';

/**
 * 模拟 reg query 的输出行：命令形态与 `buildLaunchCommand(argToken)` 的真实产物一致 ——
 * **字段码是独立参数**（`"exe" "%1"`）。判据现在会连参数一起比对，写成只给 exe 会被
 * 正确判成漂移（2026-10-14 实测：把字段码漏掉时套件当场变红，这正是判据生效的证据）。
 */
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

  /**
   * **写入 → 查询 round-trip**：把 `enable` 真正写进注册表的值喂回查询，必须被判成「已对齐」。
   *
   * 这条是 2026-10-14 评审给出的最小 ship gate：只数 `add` 次数、从不看 `add` 写了什么值的
   * 用例看不出「写入侧拼错命令」——评审当场抓到 `enable` 把字段码当 appPath，写出
   * `"…\CyberSlots.exe" "%1" "%1"`，于是判据永远判漂移（设置页黄标消不掉、每次启动重写 9 个值），
   * 而当时 18/18 全绿。
   */
  it('写入→查询 round-trip：enable 写下的命令必须被判为「已对齐」（否则自愈永远抖动）', async () => {
    // 1) 开启：捕获三个键位各自写入的 command 值（`reg add <key>\command /ve /d <cmd> /f`）
    await enableContextMenu('zh');
    const queriedKey = `${WIN32_REG_KEYS[0]}\\command`;
    const written = reg.calls
      .filter((a) => a[0] === 'add' && a[1] === queriedKey)
      .map((a) => a[a.indexOf('/d') + 1]);
    expect(written.length).toBe(1);
    const command = written[0]!;
    // 打包版（本套件 appState.isPackaged=true）：**不得**出现重复字段码/多余 appPath 参数
    expect(command).toBe(`"${process.execPath}" "%1"`);

    // 2) 把这个值当查询结果喂回：状态必须是 enabled + 无漂移
    reg.calls.length = 0;
    reg.outcomes.length = 0;
    reg.outcomes.push({ stdout: `    (默认)    REG_SZ    ${command}\r\n` });
    const status = await getContextMenuStatus(true);
    expect(status.enabled).toBe(true);
    expect(status.pathMismatch).toBe(false);

    // 3) 再跑一次自愈：已对齐 → 一个写操作都不该发生（契约 301 的幂等性）
    reg.calls.length = 0;
    reg.outcomes.length = 0;
    reg.outcomes.push({ stdout: `    (默认)    REG_SZ    ${command}\r\n` });
    await ensureContextMenuRegistration(true, 'zh');
    expect(reg.calls.filter((a) => a[0] === 'add').length).toBe(0);
  });

  /**
   * 2026-10-14 Windows 实测故障的坏条目：注册命令是**开发态**命令行
   * `"…\electron.exe" "D:\demo\cyberslots" "%1"`。旧判据（命令字符串是否包含当前
   * execPath）会把这条真失配判成一致 → **自愈永远不纠正**，用户右键任意目录都打开
   * `D:\demo\cyberslots`。
   */
  it('开发态坏条目（argv 里多出 appPath）→ 判漂移并触发自愈重写', async () => {
    // 用一段**明确虚构**的开发态路径，避免依赖本机是否真有 electron 构建产物
    // （打包版 electron-builder 下进程自身可能就是 CyberSlots.exe，取 process.execPath 不稳定）。
    const devCmd = '"C:\\tmp\\electron\\electron.exe" "C:\\tmp\\app" "%1"';
    appState.isPackaged = false;
    try {
      reg.outcomes.push({ stdout: `    (默认)    REG_SZ    ${devCmd}\r\n` });
      const status = await getContextMenuStatus(true);
      // 关键：argv 里有 appPath 而期望命令没有 → 必须判漂移（旧实现这里返回 false）。
      expect(status.enabled).toBe(true);
      expect(status.pathMismatch).toBe(true);
      expect(status.registeredPath).toBe(devCmd);
    } finally {
      appState.isPackaged = true;
    }
  });

  it('打包版读到开发态坏条目 → 判漂移（首实例自愈的入口）', async () => {
    const devCmd = '"C:\\tmp\\electron\\electron.exe" "C:\\tmp\\app" "%1"';
    reg.outcomes.push({ stdout: `    (默认)    REG_SZ    ${devCmd}\r\n` });
    const status = await getContextMenuStatus(true);
    expect(status.pathMismatch).toBe(true);
    expect(status.registeredPath).toContain('electron.exe');
  });
});

/**
 * 注册命令漂移判据本体（纯函数，平台无关地可测）。
 *
 * 放在 `describe.skipIf(win32)` **之外**是刻意的：该判据此前写成「命令字符串是否包含
 * 当前 execPath」，在 Windows 上把开发态坏条目判成一致（自愈不生效），在 Linux 上本
 * 地又完全跑不到 —— 所以这里显式传入平台口径，让本机（Linux）也能验 Windows 语义。
 */
describe('win32CommandDrifted — 注册命令漂移判据', () => {
  const DEV_EXE = 'D:\\demo\\cyberslots\\node_modules\\electron\\dist\\electron.exe';
  const DEV_APP = 'D:\\demo\\cyberslots';
  /** 本轮故障的坏条目：开发态命令行 + 多出来的 appPath。 */
  const DEV_CMD = `"${DEV_EXE}" "${DEV_APP}" "%1"`;
  const RELEASE = 'D:\\demo\\cyberslots\\dist\\win-unpacked\\CyberSlots.exe';
  /** 查询主键（Directory\shell\CyberSlots\command）的期望 arg 口径：字段码独立成参。 */
  // 对账口径是**去引号后的 token**（commandArgs 把双引号当分隔符）：字段码写 `%1`。
  const released = { exePath: RELEASE, args: ['%1'] };
  const devFallback = { exePath: DEV_EXE, args: [DEV_APP, '%1'] };

  it('从真实注册命令里解出 exe 路径（引号形态 / 无引号 / 空）', () => {
    expect(extractCommandExe(DEV_CMD)).toBe(DEV_EXE);
    expect(extractCommandExe('D:\\app\\CyberSlots.exe "%1"')).toBe('D:\\app\\CyberSlots.exe');
    expect(extractCommandExe('   ')).toBeUndefined();
    expect(extractCommandExe('')).toBeUndefined();
  });

  it('① exe 不同 → 漂移（开发态 electron.exe vs 发布版）', () => {
    expect(win32CommandDrifted(DEV_CMD, released, 'win32')).toBe(true);
  });

  /**
   * ② **本轮故障的核心回归锚点**：坏条目与正确命令的 exe 完全相同，只差一个 `appPath`。
   * 只比 exe 的判据（我第一版的写法）会把它判成一致 → 自愈永远不纠正。
   *
   * 注意区分：**期望本身就是开发态形态**时（无构建产物），这条命令算「已对齐」——
   * 它不再是坏条目，因为目标解析端已能排除 appPath（见 `externalFolderTarget`）。
   * 会漏判的是「期望为发布版」或「参数不同」的组合，即下面两条。
   */
  it('② exe 相同但参数不同（多/少 appPath）→ 漂移（只比 exe 会漏判）', () => {
    // 描述里的坏条目（electron.exe + appPath）对「发布版期望」必须漂移（exe 也不同）
    expect(win32CommandDrifted(DEV_CMD, released, 'win32')).toBe(true);
    // 少 appPath 的开发态条目对「开发态期望」也必须漂移（exe 完全相同，只差参数）
    expect(win32CommandDrifted(`"${DEV_EXE}" "%1"`, devFallback, 'win32')).toBe(true);
    // 对照：同 exe 同参数才算对齐
    expect(win32CommandDrifted(DEV_CMD, devFallback, 'win32')).toBe(false);
  });

  it('③ 完全一致（exe + 参数）→ 不算漂移；大小写差异在 win32 下不算', () => {
    expect(win32CommandDrifted(`"${RELEASE}" "%1"`, { exePath: RELEASE.toUpperCase(), args: ['%1'] }, 'win32')).toBe(false);
    // dev 形态对 dev 形态 = 一致（同 exe 同参数）
    expect(win32CommandDrifted(DEV_CMD, devFallback, 'win32')).toBe(false);
  });

  it('④ 字段码变化也算漂移（%V 被写成 %1 / 缺失）', () => {
    expect(win32CommandDrifted(`"${RELEASE}"`, released, 'win32')).toBe(true);
    expect(win32CommandDrifted(`"${RELEASE}" "%V"`, released, 'win32')).toBe(true);
    expect(win32CommandDrifted(`"${RELEASE}" "%1" "%1"`, released, 'win32')).toBe(true);
  });

  it('⑤ 非 win32 口径保留大小写差异（判据随平台，不硬编码）', () => {
    expect(win32CommandDrifted(`"${RELEASE}" "%1"`, { exePath: RELEASE.toLowerCase(), args: ['%1'] }, 'linux')).toBe(true);
  });
});
