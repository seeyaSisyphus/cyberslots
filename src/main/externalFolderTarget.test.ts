// @vitest-environment node
/**
 * 外部目标目录解析守卫 —— 「通过 CyberSlots 打开」打开错目录（2026-10-14 Windows 故障）。
 *
 * 钉住五件在真机上「错了就静默打开错目录」的事：
 *  1. **开发态启动命令** argv 里第一个位置参数是 appPath，目标目录在最后 —— 取「首个
 *     存在的目录」会选中 appPath（本轮故障的机理），必须取**末位**有效目录；
 *  2. 即使目标目录**排在 appPath 之前**，也必须靠「排除本应用自身路径」跳过 appPath；
 *  3. 解析不出目标时返回 null（调用方据此**不投递任何事件**，避免退回解析再选错）；
 *  4. 只认目录：文件、不存在的路径、纯开关一律不算目标；
 *  5. Windows 大小写不敏感（`D:\Repo` 与 `d:\repo` 视为同一路径）。
 *
 * 变异自检（实跑记录，2026-10-14）：
 *  - 把扫描方向改回「从 argv[1] 起取首个存在的目录」→ 用例①②转红；
 *  - 去掉 `selfPaths` 排除 → 用例②转红；
 *  - 把 `isExistingDirectory` 的存在性判断去掉（直接返回 true）→ 用例④转红。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  executableDir,
  normalizeForCompare,
  pickExternalFolder,
  resolveSecondInstanceFolder,
  validateExternalTarget,
} from './externalFolderTarget';

let root = '';
/** 三类路径：app 自身（要排除）、目标工程、无关的另一个目录。 */
let appPath = '';
let target = '';
let other = '';
let filePath = '';

const noSelf = () => [] as string[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cs-extfolder-'));
  appPath = join(root, 'demo', 'cyberslots');
  target = join(root, 'projects', 'scanner');
  other = join(root, 'projects', 'other');
  filePath = join(root, 'projects', 'notes.md');
  for (const dir of [appPath, target, other]) mkdirSync(dir, { recursive: true });
  writeFileSync(filePath, 'x', 'utf8');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** 模拟 Windows 下 `electron.exe "<appPath>" "<target>"` 的真实 argv。 */
const devArgv = (exe = join(root, 'demo', 'node_modules', 'electron', 'dist', 'electron.exe')) => [
  exe,
  appPath,
  target,
];

describe('pickExternalFolder（外部目标目录解析）', () => {
  it('① 开发态 electron 命令行：排除 appPath，取末位有效目录（本轮故障的回归锚点）', () => {
    expect(pickExternalFolder(devArgv(), [appPath])).toBe(target);
    // 不传 selfPaths 也必须对：目标在末位，「取末位」这条判据本身就挡住 appPath。
    expect(pickExternalFolder(devArgv(), noSelf())).toBe(target);
  });

  it('② 目标排在 appPath 之前时，靠「排除自身路径」跳过 appPath', () => {
    const argv = [join(root, 'electron.exe'), target, appPath];
    expect(pickExternalFolder(argv, [appPath])).toBe(target);
  });

  it('③ 目标就是 appPath 本机（含尾部反斜杠）→ 视为不是用户目标，返回 null', () => {
    expect(pickExternalFolder([join(root, 'electron.exe'), appPath], [appPath])).toBeNull();
    expect(
      pickExternalFolder([join(root, 'electron.exe'), `${appPath}\\`], [appPath]),
    ).toBeNull();
  });

  it('④ 只认目录：文件 / 不存在路径 / 纯开关一律返回 null', () => {
    expect(
      pickExternalFolder([join(root, 'electron.exe'), filePath], [appPath]),
    ).toBeNull();
    expect(
      pickExternalFolder([join(root, 'electron.exe'), join(root, 'nope')], [appPath]),
    ).toBeNull();
    expect(
      pickExternalFolder([join(root, 'electron.exe'), '--user-data-dir=' + target], [appPath]),
    ).toBeNull();
    expect(pickExternalFolder([join(root, 'electron.exe')], [appPath])).toBeNull();
    expect(pickExternalFolder([], [appPath])).toBeNull();
  });

  it('⑤ Windows 大小写不敏感：appPath 只差大小写也照样排除', () => {
    // 注意：Linux 的 existsSync 大小写敏感，故该用例用**真实存在**的全大写路径来验证
    // 「平台口径决定比较方式」；若哪天为了 win32 语义把平台分支写死成小写比较，
    // 下面的 linux 对照断言会转红。
    const upperRoot = mkdtempSync(join(tmpdir(), 'CS-EXTFOLDER-'));
    mkdirSync(join(upperRoot, 'DEMO', 'CYBERSLOTS'), { recursive: true });
    const upperApp = join(upperRoot, 'DEMO', 'CYBERSLOTS');
    const exe = join(root, 'electron.exe');
    const lower = upperApp.toLowerCase();
    expect(upperApp).not.toBe(lower);
    // win32 口径：大小写不同仍是同一个 appPath → 排除掉，取末位目标
    expect(pickExternalFolder([exe, upperApp, target], [lower], process.cwd(), 'win32')).toBe(target);
    // linux 口径：大小写不同即不同路径 → 排除不生效，该目录本身成为目标
    expect(pickExternalFolder([exe, upperApp], [lower], process.cwd(), 'linux')).toBe(upperApp);
    rmSync(upperRoot, { recursive: true, force: true });
  });

  it('⑥ 多目录参数：取末位那个（启动器把目标追加在最后）', () => {
    const argv = [join(root, 'electron.exe'), other, target];
    expect(pickExternalFolder(argv, noSelf())).toBe(target);
    // 反过来（目标在前）则取末位的 other —— 判据是「末位有效目录」，不做业务猜测。
    expect(pickExternalFolder([join(root, 'electron.exe'), target, other], noSelf())).toBe(other);
  });

  it('⑦ 相对路径按注入的 cwd 解析', () => {
    const argv = [join(root, 'electron.exe'), 'scanner'];
    expect(pickExternalFolder(argv, noSelf(), join(root, 'projects'))).toBe(target);
    // cwd 下没有该相对路径 → 解析不出目标
    expect(pickExternalFolder(argv, noSelf(), root)).toBeNull();
  });

  /**
   * 自身路径排除必须按**归一化后**的绝对路径比对。旧写法拿原始字面量去比绝对 selfPath，
   * `D:\app\.`（或 cwd 恰为 appPath 时的 `.`）会漏过去 —— 而旧实现里恰好有 `raw === '.'`
   * 这条特例，说明该形态在真实启动方式里出现过（electron-vite 就是 `electron .`）。
   */
  it('⑦b `.` 与 `appPath/.`：归一化后仍是 appPath → 跳过（旧特例的等价收口）', () => {
    // cwd 即 appPath 时，`.` 就是 appPath 本身
    expect(pickExternalFolder([join(root, 'electron.exe'), '.'], [appPath], appPath)).toBeNull();
    // 显式 `appPath/.` 写法同样跳过
    expect(pickExternalFolder([join(root, 'electron.exe'), `${appPath}${sep}.`], [appPath])).toBeNull();
    // 但后面还有真正目标时必须仍取到它
    expect(pickExternalFolder([join(root, 'electron.exe'), '.', target], [appPath], appPath)).toBe(target);
  });

  it('⑧ 首实例收到打包版自己的 argv（`exe "%1"`）同样解析正确', () => {
    // 打包版命令行没有多余 appPath；selfPaths 仍包含 appPath 与 exe 目录，不得误伤目标。
    const exeDir = join(root, 'dist', 'win-unpacked');
    mkdirSync(exeDir, { recursive: true });
    const argv = [join(exeDir, 'CyberSlots.exe'), target];
    expect(pickExternalFolder(argv, [appPath, exeDir])).toBe(target);
  });
});

describe('executableDir / normalizeForCompare', () => {
  it('executableDir：Windows 与 POSIX 两种分隔符', () => {
    expect(executableDir('D:\\demo\\cyberslots\\node_modules\\electron\\dist\\electron.exe')).toBe(
      'D:\\demo\\cyberslots\\node_modules\\electron\\dist',
    );
    expect(executableDir('/opt/cyberslots/cyberslots')).toBe('/opt/cyberslots');
    // 无分隔符时原样返回（比较时自然不命中，不影响主判据）
    expect(executableDir('cyberslots')).toBe('cyberslots');
  });

  /**
   * 盘根特例（评审 nit）：`D:\CyberSlots.exe` 的父目录是盘相对 `D:`，而 `path.resolve`
   * 产出的盘根带分隔符 —— 必须补成 `D:\`，否则它与盘根**不是同一个字面量**（归一化后
   * 都是 `d:`，那是另一回事）。
   */
  it('executableDir：盘根 exe 的父目录补分隔符', () => {
    expect(executableDir('D:\\CyberSlots.exe')).toBe('D:\\');
    expect(executableDir('C:/Tools/CyberSlots.exe')).toBe('C:/Tools');
  });

  it('normalizeForCompare：尾部反斜杠对撞、盘根不被剥成空串', () => {
    expect(normalizeForCompare('D:\\repo\\', 'win32')).toBe('d:\\repo');
    expect(normalizeForCompare('D:\\REPO', 'win32')).toBe('d:\\repo');
    expect(normalizeForCompare('D:\\repo\\', 'linux')).toBe('D:\\repo');
    expect(normalizeForCompare('/home/u/repo/', 'linux')).toBe('/home/u/repo');
    // 盘根剥成空串会让所有盘根互相「相等」→ 必须保留
    expect(normalizeForCompare('/', 'linux')).toBe('/');
    // `D:\` 剥成 `d:` 与 `D:\` 等价（都是该盘根），仍满足「不同盘根不互相相等」
    expect(normalizeForCompare('D:\\', 'win32')).toBe('d:');
    expect(normalizeForCompare('D:\\', 'win32')).not.toBe(normalizeForCompare('C:\\', 'win32'));
  });
});

/**
 * 首实例「如何确定目标」的核心分支（评审 F2：原先埋在 index.ts 里零覆盖 —— 把
 * `!== undefined` 改成 `!` 或删掉 null 分支，全套用例仍绿而线上退回「自解析 argv 选错目录」）。
 *
 * 三态语义必须逐条钉死：字段缺失 → argv 兜底；null → 不投递；字符串 → 校验后采用。
 */
describe('resolveSecondInstanceFolder（首实例目标求解的三态）', () => {
  /** 载荷校验用的假目录探针（不碰真实文件系统）。 */
  const isDir = (p: string) => p === target || p === other;

  it('① 载荷带字符串（广播方解析结果）→ 直接采用，不解析 argv', () => {
    const r = resolveSecondInstanceFolder({
      payloadFolder: target,
      // argv 里有一个「更早的、存在的」目录：若实现退回解析 argv 会选中它 → 这条断言就会红
      argv: [join(root, 'electron.exe'), appPath, other],
      selfPaths: [appPath],
      isDirectory: isDir,
    });
    expect(r).toEqual({ folder: target, targetFrom: 'payload' });
  });

  it('② 载荷 = null（广播方解析过、确实没有目标）→ 不投递，且**不**退回 argv 解析', () => {
    const r = resolveSecondInstanceFolder({
      payloadFolder: null,
      argv: [join(root, 'electron.exe'), other],
      isDirectory: isDir,
    });
    expect(r).toEqual({ folder: null, targetFrom: 'none' });
  });

  it('③ 载荷字段缺失（老版本广播方）→ 退回 argv 解析，并如实标注来源', () => {
    const r = resolveSecondInstanceFolder({
      payloadFolder: undefined,
      argv: [join(root, 'electron.exe'), appPath, target],
      selfPaths: [appPath],
      isDirectory: isDir,
    });
    expect(r).toEqual({ folder: target, targetFrom: 'argv' });
  });

  it('④ 载荷是不存在的目录 / 相对路径 / 文件 → 一律按「无目标」丢弃（不投递假 cwd）', () => {
    for (const bad of [join(root, 'gone'), 'relative\\dir', filePath]) {
      const r = resolveSecondInstanceFolder({ payloadFolder: bad, argv: [], isDirectory: isDir });
      expect(r).toEqual({ folder: null, targetFrom: 'none' });
    }
  });
});

describe('validateExternalTarget（载荷校验）', () => {
  it('存在的绝对目录 → 原样返回；相对路径/文件/空串/不存在 → null', () => {
    expect(validateExternalTarget(target)).toBe(target);
    expect(validateExternalTarget(`${target}${sep}.`)).toBe(target);
    expect(validateExternalTarget('relative')).toBeNull();
    expect(validateExternalTarget(filePath)).toBeNull();
    expect(validateExternalTarget('   ')).toBeNull();
    expect(validateExternalTarget(join(root, 'nope'))).toBeNull();
  });

  it('目录探针抛错按「不是目录」处理（不炸投递链路）', () => {
    expect(
      validateExternalTarget(target, {
        isDirectory: () => {
          throw new Error('EACCES');
        },
      }),
    ).toBeNull();
  });
});
