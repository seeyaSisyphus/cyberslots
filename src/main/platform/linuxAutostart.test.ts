// @vitest-environment node
/**
 * Linux 开机自启（XDG Autostart）守卫 —— 契约 392。
 *
 * 钉住四件在真机上「错了就静默失效」的事：
 *  1. AppImage 场景**必须**把 `process.env.APPIMAGE`（外层 .AppImage 本体）写进 Exec ——
 *     `process.execPath` 是 `/tmp/.mount_XXXXXX/cyberslots` 这种一次性 FUSE 挂载点，
 *     写进去下次登录必然指向不存在的路径（2026-10-11 本机 AppImage 产物实测）；
 *  2. AppImage 必须带 `--no-sandbox`（FUSE 里的 chrome-sandbox 不可能 setuid，
 *     Ubuntu 24.04 起又限制非特权 userns），非 AppImage 不得带（避免无谓降权）；
 *  3. Exec 必须**两层叠加**转义（Exec 层引号转义 + GKeyFile 层反斜杠翻倍），含 `%` 的路径
 *     一律判为不支持，且生成的 Exec 能被反解回原值；
 *  4. 启动期自愈只认「条目存在 + 启用 + 路径漂移」三条同时成立：条目不存不创建、
 *     用户已在系统面板停用（`Hidden=true` / `X-GNOME-Autostart-enabled=false`）不复活、
 *     路径一致时不重写（幂等，否则每次启动都改文件）。
 *
 * 变异自检（2026-10-11 实跑）：①把 `resolveLaunchTarget` 的 APPIMAGE 分支删掉退回
 * `execPath` → 「AppImage 必须取外层路径」转红；②去掉 `--no-sandbox` → 参数断言转红；
 * ③`escapeExecArg` 去掉 GKeyFile 层反斜杠翻倍（退回规范单层）→ 转义用例转红；
 * ④`resolveLaunchTarget` 去掉 `%` 拒绝判据 → 百分号用例转红；
 * ⑤`healLinuxAutostart` 去掉 `parseAutostartEnabled` 判断 → 「不复活已停用条目」转红；
 * ⑥去掉 `needsExecRefresh` 判断 → 「路径一致不重写」转红。
 *
 * 另有一套**真链路**验证不在此文件内（需要 GLib/GIO，单测环境没有）：把生成的条目交给
 * `Gio.DesktopAppInfo.launch()` 真启动、逐字符比对 argv —— 空格/单引号/双引号/`$`/反引号/
 * 反斜杠六类字符全部逐字正确，含 `%` 的路径则确认两种写法都会失败（故代码里直接拒绝）。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '', isPackaged: true }));
vi.mock('electron', () => ({
  app: {
    getPath: () => state.dir,
    get isPackaged() {
      return state.isPackaged;
    },
  },
}));

import {
  AUTOSTART_FILE_NAME,
  buildAutostartEntry,
  buildExecLine,
  escapeExecArg,
  healLinuxAutostart,
  linuxAutostartEnabled,
  linuxAutostartFilePath,
  needsExecRefresh,
  parseAutostartEnabled,
  parseExecArgs,
  resolveLaunchTarget,
  setLinuxAutostartEnabled,
  type LaunchTarget,
} from './linuxAutostart';

const APPIMAGE = '/home/u/Apps/CyberSlots-0.1.0-linux-x86_64.AppImage';
const ORIGINAL_APPIMAGE = process.env.APPIMAGE;
const ORIGINAL_EXEC_PATH = process.execPath;

function entryFile(): string {
  return linuxAutostartFilePath();
}

function writeEntry(target: LaunchTarget): void {
  mkdirSync(join(state.dir, 'autostart'), { recursive: true });
  writeFileSync(entryFile(), buildAutostartEntry(target), 'utf8');
}

const appImageTarget = (execPath: string): LaunchTarget => ({ execPath, args: ['--no-sandbox'], kind: 'appimage' });

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'cs-autostart-'));
  state.isPackaged = true;
  process.env.APPIMAGE = APPIMAGE;
});

afterEach(() => {
  if (ORIGINAL_APPIMAGE === undefined) delete process.env.APPIMAGE;
  else process.env.APPIMAGE = ORIGINAL_APPIMAGE;
  process.execPath = ORIGINAL_EXEC_PATH;
  rmSync(state.dir, { recursive: true, force: true });
});

describe('Exec 转义与条目生成', () => {
  it('普通路径不加引号', () => {
    expect(escapeExecArg('/home/u/Apps/CyberSlots.AppImage')).toBe('/home/u/Apps/CyberSlots.AppImage');
    expect(buildExecLine('/usr/bin/cyberslots', [])).toBe('/usr/bin/cyberslots');
  });

  it('含空格与保留字符的路径加引号，且反斜杠按「Exec 层 + GKeyFile 层」双重转义', () => {
    expect(escapeExecArg('/home/u/My Apps/CyberSlots.AppImage')).toBe('"/home/u/My Apps/CyberSlots.AppImage"');
    // 双引号：Exec 层 \" → GKeyFile 层 \\"（否则 GLib 报 value cannot be interpreted，条目加载失败）
    expect(escapeExecArg('a"b')).toBe('"a\\\\"b"');
    // 美元符：Exec 层 \$ → GKeyFile 层 \\$
    expect(escapeExecArg('a$b')).toBe('"a\\\\$b"');
    // 反引号：Exec 层 \` → GKeyFile 层 \\`
    expect(escapeExecArg('a`b')).toBe('"a\\\\`b"');
    // 反斜杠：Exec 层 \\ → GKeyFile 层 \\\\（四个反斜杠，GLib 还原成两个、shell 还原成一个）
    expect(escapeExecArg('a\\b')).toBe('"a\\\\\\\\b"');
  });

  it('转义函数不重写 %（含 % 的路径在 resolveLaunchTarget 已被判不支持，不会走到写盘）', () => {
    expect(escapeExecArg('/home/u/100%/CyberSlots.AppImage')).toBe('/home/u/100%/CyberSlots.AppImage');
  });

  it('生成的 Exec 能被反解回原值（空格/单引号/双引号/$/反引号/反斜杠/百分号全覆盖）', () => {
    const paths = [
      '/home/u/Apps/CyberSlots.AppImage',
      '/home/u/My Apps/CyberSlots.AppImage',
      "/home/u/o'brien/App.AppImage",
      '/home/u/a"b/App.AppImage',
      '/home/u/$X/`tick`/App.AppImage',
      '/home/u/back\\slash/App.AppImage',
      '/home/u/mix "q" $X `t` \\s 100%/App.AppImage',
    ];
    for (const p of paths) {
      expect(parseExecArgs(buildExecLine(p, ['--no-sandbox']))).toEqual([p, '--no-sandbox']);
    }
  });

  it('条目正文含品牌名、GNOME 启用键与 AppImage 参数', () => {
    const text = buildAutostartEntry(appImageTarget(APPIMAGE));
    expect(text).toContain('[Desktop Entry]');
    expect(text).toContain('Name=CyberSlots');
    expect(text).toContain('StartupWMClass=CyberSlots');
    expect(text).toContain('X-GNOME-Autostart-enabled=true');
    expect(text).toContain(`Exec=${APPIMAGE} --no-sandbox`);
  });
});

describe('resolveLaunchTarget：AppImage 必须取外层路径', () => {
  it('APPIMAGE 存在 → 外层 .AppImage + --no-sandbox（execPath 是临时挂载点，不可用）', () => {
    expect(resolveLaunchTarget({ APPIMAGE }, '/tmp/.mount_CyberS1/cyberslots')).toEqual({
      execPath: APPIMAGE,
      args: ['--no-sandbox'],
      kind: 'appimage',
    });
  });

  it('无 APPIMAGE 的常规可执行文件 → 不加 --no-sandbox', () => {
    expect(resolveLaunchTarget({}, '/opt/cyberslots/cyberslots')).toEqual({
      execPath: '/opt/cyberslots/cyberslots',
      args: [],
      kind: 'binary',
    });
    expect(resolveLaunchTarget({ APPIMAGE: '   ' }, '/opt/cyberslots/cyberslots')?.kind).toBe('binary');
  });

  it('落在一次性挂载点又拿不到 APPIMAGE → 放弃（宁可不支持，不写坏条目）', () => {
    expect(resolveLaunchTarget({}, '/tmp/.mount_CyberS1/cyberslots')).toBeNull();
    expect(resolveLaunchTarget({ APPIMAGE: '' }, '/tmp/.mount_CyberS1/cyberslots')).toBeNull();
  });

  it('路径含 % → 放弃（GLib 下 %% 加载失败、raw % 启动时被当字段码吃掉，两种写法都指向错程序）', () => {
    expect(resolveLaunchTarget({ APPIMAGE: '/home/u/100%/CyberSlots.AppImage' }, '/x')).toBeNull();
    expect(resolveLaunchTarget({ APPIMAGE: '/home/u/50%Up/CyberSlots.AppImage' }, '/x')).toBeNull();
    expect(resolveLaunchTarget({}, '/opt/cyber%slots/cyberslots')).toBeNull();
  });
});

describe('状态解析：两种停用键都认', () => {
  it('无停用键 = 启用', () => {
    expect(parseAutostartEnabled(buildAutostartEntry(appImageTarget(APPIMAGE)))).toBe(true);
  });

  it('Hidden=true（KDE/XFCE）判停用', () => {
    expect(parseAutostartEnabled('[Desktop Entry]\nName=CyberSlots\nHidden=true\n')).toBe(false);
    expect(parseAutostartEnabled('[Desktop Entry]\nHidden=TRUE\n')).toBe(false);
  });

  it('X-GNOME-Autostart-enabled=false（GNOME）判停用', () => {
    expect(parseAutostartEnabled('[Desktop Entry]\nX-GNOME-Autostart-enabled=false\n')).toBe(false);
  });

  it('Hidden=false 且 GNOME 键为 true = 启用', () => {
    expect(parseAutostartEnabled('[Desktop Entry]\nHidden=false\nX-GNOME-Autostart-enabled=true\n')).toBe(true);
  });

  it('别的组里的 Hidden 不算数（只认 [Desktop Entry]）', () => {
    expect(parseAutostartEnabled('[Desktop Entry]\nName=CyberSlots\n[Desktop Action x]\nHidden=true\n')).toBe(true);
  });

  it('重复键后见覆盖先见（对齐 GLib GKeyFile：DE 按哪个执行，我们就按哪个判）', () => {
    expect(parseAutostartEnabled('[Desktop Entry]\nX-GNOME-Autostart-enabled=true\nX-GNOME-Autostart-enabled=false\n')).toBe(false);
    expect(parseAutostartEnabled('[Desktop Entry]\nHidden=true\nHidden=false\n')).toBe(true);
  });
});

describe('needsExecRefresh：自愈判据', () => {
  it('Exec 缺失 → 需要重写', () => {
    expect(needsExecRefresh('[Desktop Entry]\nName=CyberSlots\n', appImageTarget(APPIMAGE))).toBe(true);
  });

  it('路径与参数一致 → 不重写（幂等前提）', () => {
    expect(needsExecRefresh(buildAutostartEntry(appImageTarget(APPIMAGE)), appImageTarget(APPIMAGE))).toBe(false);
  });

  it('AppImage 升级后文件名变化 → 需要重写', () => {
    const text = buildAutostartEntry(appImageTarget('/home/u/Apps/CyberSlots-0.0.9-linux-x86_64.AppImage'));
    expect(needsExecRefresh(text, appImageTarget(APPIMAGE))).toBe(true);
  });

  it('参数漂移（缺 --no-sandbox）→ 需要重写', () => {
    const text = buildAutostartEntry({ execPath: APPIMAGE, args: [], kind: 'appimage' });
    expect(needsExecRefresh(text, appImageTarget(APPIMAGE))).toBe(true);
  });
});

describe('真实文件系统行为', () => {
  it('条目落在 appData/autostart 下（Linux 即 $XDG_CONFIG_HOME/autostart）', () => {
    expect(linuxAutostartFilePath()).toBe(join(state.dir, 'autostart', AUTOSTART_FILE_NAME));
  });

  it('开启写条目、关闭删条目，状态与之一致', () => {
    expect(linuxAutostartEnabled()).toBe(false);
    expect(setLinuxAutostartEnabled(true)).toBe(true);
    expect(existsSync(entryFile())).toBe(true);
    expect(readFileSync(entryFile(), 'utf8')).toContain(`Exec=${APPIMAGE} --no-sandbox`);

    expect(setLinuxAutostartEnabled(false)).toBe(false);
    expect(existsSync(entryFile())).toBe(false);
    // 关闭后再关一次：文件已不存在也不得抛（IPC 可被重复触发）。
    expect(setLinuxAutostartEnabled(false)).toBe(false);
  });

  it('重复开启幂等：内容逐字节不变', () => {
    setLinuxAutostartEnabled(true);
    const first = readFileSync(entryFile(), 'utf8');
    setLinuxAutostartEnabled(true);
    expect(readFileSync(entryFile(), 'utf8')).toBe(first);
  });

  it('拿不到稳定启动目标时不开（返回真实状态 false，不谎报）', () => {
    delete process.env.APPIMAGE;
    process.execPath = '/tmp/.mount_CyberS1/cyberslots';
    expect(setLinuxAutostartEnabled(true)).toBe(false);
    expect(existsSync(entryFile())).toBe(false);
  });

  it('路径含 % 时不开（GLib 下无法表达，写下去只会指向错程序）', () => {
    process.env.APPIMAGE = '/home/u/100%/CyberSlots.AppImage';
    expect(setLinuxAutostartEnabled(true)).toBe(false);
    expect(existsSync(entryFile())).toBe(false);
  });

  it('用户在系统面板停用（Hidden=true）→ 读为关；显式开启可恢复', () => {
    writeEntry(appImageTarget(APPIMAGE));
    writeFileSync(entryFile(), `${readFileSync(entryFile(), 'utf8')}Hidden=true\n`, 'utf8');
    expect(linuxAutostartEnabled()).toBe(false);
    expect(setLinuxAutostartEnabled(true)).toBe(true);
    expect(readFileSync(entryFile(), 'utf8')).not.toContain('Hidden=true');
  });
});

describe('启动期自愈 healLinuxAutostart', () => {
  it('未打包（开发模式）→ 一概不触碰', () => {
    writeEntry(appImageTarget('/old/CyberSlots-0.0.9-linux-x86_64.AppImage'));
    const before = readFileSync(entryFile(), 'utf8');
    state.isPackaged = false;
    expect(healLinuxAutostart()).toBe(false);
    expect(readFileSync(entryFile(), 'utf8')).toBe(before);
  });

  it('条目不存 → 不创建（没开自启就不该凭空多出条目）', () => {
    expect(healLinuxAutostart()).toBe(false);
    expect(existsSync(entryFile())).toBe(false);
  });

  it('启用且路径漂移 → 重写为当前运行路径', () => {
    writeEntry(appImageTarget('/old/CyberSlots-0.0.9-linux-x86_64.AppImage'));
    expect(healLinuxAutostart()).toBe(true);
    expect(readFileSync(entryFile(), 'utf8')).toContain(`Exec=${APPIMAGE} --no-sandbox`);
  });

  it('启用且路径一致 → 不重写（否则每次启动都改文件）', () => {
    writeEntry(appImageTarget(APPIMAGE));
    const before = readFileSync(entryFile(), 'utf8');
    expect(healLinuxAutostart()).toBe(false);
    expect(readFileSync(entryFile(), 'utf8')).toBe(before);
  });

  it('已被用户停用 → 不复活（尊重系统面板里的关闭）', () => {
    // 停用键追加在末尾：既是 GLib 的「后见覆盖先见」形态，也是手改文件的常见写法。
    writeEntry(appImageTarget('/old/CyberSlots-0.0.9-linux-x86_64.AppImage'));
    writeFileSync(entryFile(), `${readFileSync(entryFile(), 'utf8')}X-GNOME-Autostart-enabled=false\n`, 'utf8');
    const before = readFileSync(entryFile(), 'utf8');
    expect(healLinuxAutostart()).toBe(false);
    expect(readFileSync(entryFile(), 'utf8')).toBe(before);
  });
});
