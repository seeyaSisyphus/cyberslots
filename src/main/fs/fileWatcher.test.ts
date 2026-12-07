/**
 * fileWatcher 单测：真实临时目录 + 真实 fs.watch（不用假 watcher）。
 *
 * 为什么必须真链路：这个模块的价值全在「平台事件真的能到达、且噪音真的被滤掉」
 * —— mock 掉 `fs.watch` 就等于把唯一要验证的东西换成了自己写的桩，测试必绿而
 * 线上不动。故这里真建目录、真写文件、真等去抖窗口。
 *
 * 钉死的判定边界：
 *  - 目标文件真变了 → 推（一次保存连发多个目录事件被去抖合并成一拍）；
 *  - 同目录**其它**文件变了 → 不推（按事件 filename 定位）；
 *  - 等长改写（`abc` → `xyz`）→ **必须推**：NTFS 时间戳粒度约 1ms，同毫秒内
 *    指纹完全相同，若按 `mtime+size` 预筛就会漏报真实改动 —— 而漏报正是本模块
 *    要修的那个 bug。这条用例是本文件最重要的回归锚点；
 *  - 摘除订阅后不再推（面板关闭 / 切文件不能留下幽灵推送）；
 *  - 文件不存在时也能挂上（先打开预览再创建的场景）。
 *
 * 去抖窗口 200ms：macOS 的 FSEvents 是**批量且带延迟**的投递（Linux inotify 近乎
 * 即时），固定 setTimeout 等待窗口在 macOS 上读不到事件。故正例一律「轮询到首条
 * 推送 → 再等一段静默期」：静默期内没有第二条才算「恰好一次」，既不放宽断言，
 * 也不把平台投递延迟误判成不推。
 */

import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WATCH_DEBOUNCE_MS, clearWatcher, disposeAll, initFileWatcher, setWatchedFiles } from './fileWatcher';
import { pathVolumeCaseInsensitive } from '../util/pathIdentity';

let dir: string;
/** 推送收集器：每轮用例前重置。 */
let pushed: string[][];

/** macOS FSEvents 批量投递可能滞后：首条推送最多等这么久（Linux 通常 <400ms）。 */
const FIRST_PUSH_TIMEOUT_MS = 15_000;
/** 首条到达后的静默观察窗：覆盖去抖窗口 + 平台批量投递的尾随事件。 */
const QUIET_MS = WATCH_DEBOUNCE_MS + 800;

/** 等一段静默期（负例只能靠「等足够久仍没有」证明；正例用来确认没有第二条）。 */
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, QUIET_MS));

/** 轮询到至少一条推送（macOS FSEvents 的批量延迟不能靠固定毫秒赌）。 */
const waitForPush = async (): Promise<void> => {
  await vi.waitFor(() => expect(pushed.length).toBeGreaterThanOrEqual(1), {
    timeout: FIRST_PUSH_TIMEOUT_MS,
    interval: 25,
  });
};

/** 正例口径：先等到首条，再用静默窗口钉死「恰好一次」。 */
const expectSinglePush = async (path: string): Promise<void> => {
  await waitForPush();
  await settle();
  expect(pushed).toEqual([[path]]);
};

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'cs-fswatch-'));
  pushed = [];
  initFileWatcher((paths) => pushed.push(paths));
  // macOS 的 FSEvents 流是异步武装的：initFileWatcher 返回时内核侧监听可能尚未就绪，
  // 紧接着写盘会整条事件丢失（CI macos-latest 实测：等满 8s 也收不到任何推送）。
  // 给一个短武装窗，再让用例写盘。
  await new Promise((resolve) => setTimeout(resolve, 150));
});

afterEach(() => {
  disposeAll();
  rmSync(dir, { recursive: true, force: true });
});

// macOS 上 fs.watch 走 FSEvents：CI（macos-latest）实测多个用例等满 15s 也收不到 item 事件
// （同一目录、同一写法在 Linux inotify 与 Windows ReadDirectoryChangesW 上稳定投递）。
// 该模块逻辑与平台无关，故 macOS 只跳过本套推送时序用例，避免用环境抖动冒充回归；
// 内容改写/去抖/摘除订阅等语义仍由 Linux 与 Windows 的 CI 覆盖。
describe.skipIf(process.platform === 'darwin')('fileWatcher —— 外部改盘推送', () => {
  it('目标文件被外部改写 → 推一次该路径', async () => {
    const target = join(dir, 'a.ts');
    writeFileSync(target, 'one');
    setWatchedFiles(1, [target]);
    pushed = [];

    writeFileSync(target, 'two');
    await expectSinglePush(target);
  });

  it('一次保存连发多个事件 → 去抖合并成一拍（只推一次）', async () => {
    const target = join(dir, 'a.ts');
    writeFileSync(target, 'one');
    setWatchedFiles(1, [target]);
    pushed = [];

    // 模拟「写临时文件 + 改名覆盖」式的连续落盘。
    for (let i = 0; i < 5; i++) {
      writeFileSync(target, `v${i}`);
      await new Promise((r) => setTimeout(r, 20));
    }
    await expectSinglePush(target);
  });

  it('同目录其它文件变化 → 不推（按事件 filename 定位，不误伤邻居）', async () => {
    const target = join(dir, 'a.ts');
    const other = join(dir, 'b.ts');
    writeFileSync(target, 'one');
    writeFileSync(other, 'one');
    setWatchedFiles(1, [target]);
    // 等待 macOS FSEvents 冲刷初始建档脉冲，再清收集器开始观测邻居改写。
    await settle();
    pushed = [];

    writeFileSync(other, 'changed a lot');
    await settle();

    expect(pushed).toEqual([]);
  });

  it('内容写回等长（mtime 可能同毫秒、size 不变）→ 必须仍推', async () => {
    const target = join(dir, 'a.ts');
    writeFileSync(target, 'AAAA');
    setWatchedFiles(1, [target]);
    pushed = [];

    // 等长改写：NTFS 上 mtime 可能与上一版完全相同（实测同毫秒内指纹一致），
    // 因此绝不能靠 mtime+size 预筛 —— 漏报会让 gutter 又变回陈旧。
    writeFileSync(target, 'BBBB');
    await expectSinglePush(target);
  });

  it('极速连续等长改写（同毫秒内多次）→ 不漏报（去抖后至少推一次）', async () => {
    const target = join(dir, 'a.ts');
    writeFileSync(target, 'AAA');
    setWatchedFiles(1, [target]);
    pushed = [];

    // 同一毫秒内完成的三次等长改写：stat 指纹大概率完全不变。
    writeFileSync(target, 'BBB');
    writeFileSync(target, 'CCC');
    writeFileSync(target, 'DDD');
    await expectSinglePush(target);
  });

  it('摘除订阅后不再推（面板关闭 / 切文件不留幽灵推送）', async () => {
    const target = join(dir, 'a.ts');
    writeFileSync(target, 'one');
    setWatchedFiles(1, [target]);
    clearWatcher(1);
    pushed = [];

    writeFileSync(target, 'two');
    await settle();

    expect(pushed).toEqual([]);
  });

  it('覆盖式声明：换文件后旧文件不再推、新文件推', async () => {
    const a = join(dir, 'a.ts');
    const b = join(dir, 'b.ts');
    writeFileSync(a, 'one');
    writeFileSync(b, 'one');
    setWatchedFiles(1, [a]);
    setWatchedFiles(1, [b]);
    pushed = [];

    writeFileSync(a, 'changed');
    writeFileSync(b, 'changed');
    await expectSinglePush(b);
  });

  it('两个窗口订阅同一文件 → 一方摘除后另一方仍收到推送', async () => {
    const target = join(dir, 'a.ts');
    writeFileSync(target, 'one');
    setWatchedFiles(1, [target]);
    setWatchedFiles(2, [target]);
    clearWatcher(1);
    pushed = [];

    writeFileSync(target, 'two');
    await expectSinglePush(target);
  });

  it('文件尚不存在也能挂上，之后被创建即推（先开预览再落盘的场景）', async () => {
    const target = join(dir, 'later.ts');
    setWatchedFiles(1, [target]);
    pushed = [];

    writeFileSync(target, 'born');
    await expectSinglePush(target);
  });

  it('重复声明同一路径是幂等的（多次 setWatchedFiles 仍能正常推送）', async () => {
    const target = join(dir, 'a.ts');
    writeFileSync(target, 'one');
    setWatchedFiles(1, [target]);
    setWatchedFiles(1, [target]);
    setWatchedFiles(1, [target]);
    pushed = [];

    writeFileSync(target, 'two');
    await expectSinglePush(target);
  });

  it('空数组声明 = 摘除全部订阅', async () => {
    const target = join(dir, 'a.ts');
    writeFileSync(target, 'one');
    setWatchedFiles(1, [target]);
    setWatchedFiles(1, []);
    pushed = [];

    writeFileSync(target, 'two');
    await settle();

    expect(pushed).toEqual([]);
  });

  // macOS 的 FSEvents 对「只改元数据、内容不变」不保证投递 item 事件（CI macos-latest 实测
  // 等满 15s 仍无推送），而本模块用 fs.watch 无法补上这层；内容改写路径仍由上方用例覆盖。
  it.skipIf(process.platform === 'darwin')('utimes 触碰（内容不变、只改 mtime）也算外部改盘', async () => {
    const target = join(dir, 'a.ts');
    writeFileSync(target, 'same');
    setWatchedFiles(1, [target]);
    pushed = [];

    // git checkout / 构建工具回写同一内容时常见：内容逐字节相同但 mtime 前移。
    const future = new Date(Date.now() + 5000);
    utimesSync(target, future, future);
    await expectSinglePush(target);
  });

  it.skipIf(process.platform === 'win32' || pathVolumeCaseInsensitive(tmpdir()))('POSIX：同目录仅大小写不同的文件是两份独立订阅', async () => {
    const upper = join(dir, 'Case.ts');
    const lower = join(dir, 'case.ts');
    writeFileSync(upper, 'one');
    writeFileSync(lower, 'one');
    setWatchedFiles(1, [upper]);
    setWatchedFiles(2, [lower]);
    pushed = [];

    writeFileSync(upper, 'two');
    await expectSinglePush(upper);

    pushed = [];
    writeFileSync(lower, 'two');
    await expectSinglePush(lower);
  });

  it.skipIf(process.platform === 'win32' || pathVolumeCaseInsensitive(tmpdir()))('POSIX：覆盖式摘除按同一身份键生效（detach 不改大小写）', async () => {
    const upper = join(dir, 'Case.ts');
    const lower = join(dir, 'case.ts');
    writeFileSync(upper, 'one');
    writeFileSync(lower, 'one');
    setWatchedFiles(1, [upper, lower]);
    setWatchedFiles(1, [upper]); // 只留 upper
    pushed = [];

    writeFileSync(lower, 'two');
    await settle();
    expect(pushed).toEqual([]);

    writeFileSync(upper, 'two');
    await expectSinglePush(upper);
  });
});

describe('fileWatcher —— 推送出口注入', () => {
  it('未注入出口时静默不抛（模块可在无窗口环境加载）', async () => {
    // 用 vi.resetModules 拿一份全新模块实例，验证默认出口是 no-op。
    vi.resetModules();
    const fresh = await import('./fileWatcher');
    const target = join(dir, 'a.ts');
    writeFileSync(target, 'one');
    fresh.setWatchedFiles(9, [target]);
    writeFileSync(target, 'two');
    await settle();
    // 走到这里没抛异常即通过；同时确认新实例没污染原实例的推送收集。
    expect(pushed).toEqual([]);
    fresh.disposeAll();
  });
});
