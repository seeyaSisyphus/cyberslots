// @vitest-environment node
/**
 * Windows 注册命令的「启动目标 exe」解析守卫。
 *
 * 钉住 2026-10-14 故障的**源头**：开发态把 `electron.exe "<appPath>" "%1"` 写进注册表，
 * argv 里因此多出一个 appPath，进而引发「右键打开错目录 + 广播给打包版后两边认知不一致」。
 * 修复要求：注册到**实际发布版 CyberSlots.exe**，但只有在它真的存在时才改（否则会把菜单
 * 指向不存在的 exe → 点了完全没反应，比错目录更难排查）。
 *
 * 变异自检（实跑记录，2026-10-14）：把 `resolveRegisteredExe` 的 `isPackaged` 分支改成
 * 恒返回开发态 execPath → 用例①②转红；把「存在性」判断去掉（直接取第一个候选）→ 用例③转红。
 */
import { describe, expect, it } from 'vitest';

import {
  buildRegisteredCommand,
  dirNameAny,
  isCompleteRelease,
  joinAny,
  releaseExeCandidates,
  resolveRegisteredExe,
} from './win32Exe';

const EXE = 'D:\\demo\\cyberslots\\node_modules\\electron\\dist\\electron.exe';
const APP = 'D:\\demo\\cyberslots';
const RELEASE = 'D:\\demo\\cyberslots\\dist\\win-unpacked\\CyberSlots.exe';

describe('resolveRegisteredExe（注册目标 exe）', () => {
  /** 造一份「完整产物」的存在性探针：必需文件齐备。 */
  const completeAt = (outDir: string) => (p: string) =>
    p.startsWith(outDir) && (p === RELEASE || !p.endsWith('.exe'));

  it('① 打包版：注册自己（短路，不看候选）', () => {
    expect(
      resolveRegisteredExe({ isPackaged: true, execPath: 'D:\\app\\CyberSlots.exe', appPath: APP, exists: () => false }),
    ).toBe('D:\\app\\CyberSlots.exe');
  });

  it('② 开发态 + 完整发布版产物：注册发布版（不再注册 electron.exe）', () => {
    const exe = resolveRegisteredExe({
      isPackaged: false,
      execPath: EXE,
      appPath: APP,
      exists: completeAt('D:\\demo\\cyberslots\\dist\\win-unpacked'),
    });
    expect(exe).toBe(RELEASE);
    expect(exe).not.toBe(EXE);
  });

  it('③ 开发态 + 没有发布版产物：返回 undefined（调用方退回开发态命令并记日志）', () => {
    expect(resolveRegisteredExe({ isPackaged: false, execPath: EXE, appPath: APP, exists: () => false })).toBeUndefined();
  });

  /**
   * 半成品产物（electron-builder 先 emptyDir 再 copyDir，中途被 kill 就会留下「exe 在、
   * 运行时缺一半」）绝不能作为注册目标 —— 指向它等于右键后完全没反应。判据复用
   * `scripts/dist.mjs` 的必需文件清单。
   */
  it('③b 开发态 + 半成品产物（exe 在、缺运行时）→ 不用，退回 undefined', () => {
    const halfBuilt = (p: string) => p === RELEASE; // 只有 exe
    expect(
      resolveRegisteredExe({ isPackaged: false, execPath: EXE, appPath: APP, exists: halfBuilt }),
    ).toBeUndefined();
    expect(isCompleteRelease('D:\\demo\\cyberslots\\dist\\win-unpacked', halfBuilt)).toBe(false);
    expect(isCompleteRelease('D:\\demo\\cyberslots\\dist\\win-unpacked', completeAt('D:\\demo\\cyberslots\\dist\\win-unpacked'))).toBe(true);
  });

  it('④ 候选只剩工程内两处（不再包含 node_modules 旁路），且取 mtime 最新的一份', () => {
    expect(releaseExeCandidates(EXE, APP)).toEqual([RELEASE, 'D:\\demo\\cyberslots\\CyberSlots.exe']);
    const rootExe = 'D:\\demo\\cyberslots\\CyberSlots.exe';
    const exists = (p: string) => p === RELEASE || p === rootExe;
    // 两份都「完整」（用假的完整性探针路径会失败，故这里让必需文件都在）
    const existsFull = (p: string) =>
      exists(p) || p.startsWith('D:\\demo\\cyberslots\\dist\\win-unpacked\\') || p.startsWith('D:\\demo\\cyberslots\\');
    const mtime = (p: string) => (p === rootExe ? 200 : 100);
    expect(
      resolveRegisteredExe({ isPackaged: false, execPath: EXE, appPath: APP, exists: existsFull, mtimeMs: mtime }),
    ).toBe(rootExe);
    expect(
      resolveRegisteredExe({
        isPackaged: false,
        execPath: EXE,
        appPath: APP,
        exists: existsFull,
        mtimeMs: (p) => (p === RELEASE ? 999 : 1),
      }),
    ).toBe(RELEASE);
  });

  it('⑤ 存在性/时间探针抛错不炸（按不存在/0 处理）', () => {
    expect(
      resolveRegisteredExe({
        isPackaged: false,
        execPath: EXE,
        appPath: APP,
        exists: () => {
          throw new Error('EACCES');
        },
      }),
    ).toBeUndefined();
  });
});

describe('buildRegisteredCommand（注册表 command 值）', () => {
  it('发布版：不补 appPath（argv 里不会多出目录参数）', () => {
    expect(buildRegisteredCommand(RELEASE, '"%1"', undefined)).toBe(`"${RELEASE}" "%1"`);
    expect(buildRegisteredCommand(RELEASE, '"%V"', undefined)).toBe(`"${RELEASE}" "%V"`);
  });

  it('开发态兜底：补 appPath（历史形态，目标解析端会排除它）', () => {
    expect(buildRegisteredCommand(EXE, '"%1"', APP)).toBe(`"${EXE}" "${APP}" "%1"`);
  });
});

/**
 * 路径数学必须在**任何编译平台**上都按 Windows 语义工作（回归锚点）：
 * 本仓日常在 Linux 上开发，用 `node:path` 的 `dirname`/`join` 处理 `D:\…` 会得到
 * `dirname` 不变、`join` 产出 `D:\a/x` 反斜杠正斜杠混用（2026-10-14 本机实测，正是
 * 这条用例先红才发现的），于是「候选发布版 exe 路径」在 Linux 上静默算错。
 */
describe('dirNameAny / joinAny — 平台无关的 Windows 路径数学', () => {
  it('dirNameAny：两种分隔符都认，无分隔符返回空串', () => {
    expect(dirNameAny('D:\\demo\\electron\\dist\\electron.exe')).toBe('D:\\demo\\electron\\dist');
    expect(dirNameAny('D:/demo/electron/dist/electron.exe')).toBe('D:/demo/electron/dist');
    expect(dirNameAny('electron.exe')).toBe('');
  });

  it('joinAny：沿用基准的分隔符风格', () => {
    expect(joinAny('D:\\demo\\cyberslots', 'dist', 'win-unpacked', 'CyberSlots.exe')).toBe(
      'D:\\demo\\cyberslots\\dist\\win-unpacked\\CyberSlots.exe',
    );
    expect(joinAny('/opt/cyberslots', 'dist', 'CyberSlots.exe')).toBe('/opt/cyberslots/dist/CyberSlots.exe');
    // 基准自带尾分隔符不产生双分隔符
    expect(joinAny('D:\\demo\\cyberslots\\', 'a.exe')).toBe('D:\\demo\\cyberslots\\a.exe');
  });
});
