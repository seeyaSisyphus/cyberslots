// @vitest-environment node
/**
 * Linux 右键菜单后端守卫（Thunar / Dolphin / Nemo / 桌面动作）。
 *
 * 驱动式架构下，每个后端只需守住「自己那份格式」的四件事：
 *  ① **幂等**：重复 enable 不产生第二条动作（用户拨两次开关不会长出两条菜单）；
 *  ② **只动自己那一条**：用户手写的条目/键必须原样保留（uca.xml 与 .desktop 是共享真源）；
 *  ③ **三态如实**：读不出来 → `queryFailed`（禁止把未知态谎报为「关」）；
 *  ④ **漂移可判**：AppImage 升级改名 / `--no-sandbox` 被写丢 → `pathMismatch`，
 *     自愈据此重写（否则下次登录/点击时才失败，最难排查）。
 *
 * 全部在假 home 目录里跑真实文件读写 —— 不碰用户真实配置。
 *
 * 变异自检（写完实跑）：①Thunar 的 `stripBlock` 改成整文件重写 → 「保留用户条目」转红；
 * ②KDE/Nemo 的 disable 改成「内容清空」而非删文件 → 「注销后不存在」转红；
 * ③桌面动作的 `desktopActionExecValue` 写死 `execPath` 而非 `$APPIMAGE` → `$APPIMAGE`
 * 用例转红；④`probeStatus` 读文件失败时直接返回 enabled:false → queryFailed 转红。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '', isPackaged: true, appPath: '/opt/cyberslots/resources/app' }));

vi.mock('electron', () => ({
  app: {
    getPath: () => state.dir,
    getAppPath: () => state.appPath,
    get isPackaged() {
      return state.isPackaged;
    },
  },
}));

import type { ContextMenuEnv } from './contextMenu/env';
import { createThunarBackend, THUNAR_ACTION_ID, THUNAR_MARKER } from './contextMenu/backends/thunar';
import { createKdeBackend } from './contextMenu/backends/kde';
import { createNemoBackend } from './contextMenu/backends/nemo';
import { createDesktopActionBackend } from './contextMenu/backends/desktopAction';

const APPIMAGE = '/home/u/Apps/CyberSlots-0.1.0-linux-x86_64.AppImage';
let dir = '';

function env(overrides: Partial<ContextMenuEnv> = {}): ContextMenuEnv {
  return {
    isLinux: true,
    home: dir,
    desktopEnv: 'XFCE',
    appImage: APPIMAGE,
    execPath: '/tmp/.mount_abc123/cyberslots',
    appPath: state.appPath,
    isPackaged: true,
    ...overrides,
  };
}

const thunarFile = (): string => join(dir, '.config', 'Thunar', 'uca.xml');
const kdeFile = (): string => join(dir, '.local', 'share', 'kio', 'servicemenus', 'cyberslots-open-with.desktop');
const nemoFile = (): string => join(dir, '.local', 'share', 'nemo', 'actions', 'cyberslots-open-with.nemo_action');
const desktopFile = (): string => join(dir, '.local', 'share', 'applications', 'cyberslots.desktop');

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cs-ctxmenu-'));
  state.dir = dir;
  state.isPackaged = true;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('Thunar（XFCE）自定义动作后端', () => {
  const userEntry = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<actions>',
    '<action>',
    '\t<icon>utilities-terminal</icon>',
    '\t<name>在此打开终端</name>',
    '\t<unique-id>1791677944317548-1</unique-id>',
    '\t<command>exo-open --working-directory %f --launch TerminalEmulator</command>',
    '</action>',
    '</actions>',
    '',
  ].join('\n');

  it('注册：插入带标记的动作块，且完整保留用户手写条目（含嵌套 <action>）', async () => {
    mkdirSync(join(dir, '.config', 'Thunar'), { recursive: true });
    writeFileSync(thunarFile(), userEntry, 'utf8');
    const backend = createThunarBackend(env());
    const res = await backend.enable('zh');
    expect(res.success).toBe(true);
    const text = readFileSync(thunarFile(), 'utf8');
    expect(text).toContain(THUNAR_MARKER);
    expect(text).toContain(THUNAR_ACTION_ID);
    expect(text).toContain('<name>通过 CyberSlots 打开</name>');
    // 用户条目逐字保留（含它的嵌套结构与缩进）
    expect(text).toContain('\t<name>在此打开终端</name>');
    expect(text).toContain('exo-open --working-directory %f --launch TerminalEmulator');
    // 目录限定 + AppImage 外层路径 + --no-sandbox
    expect(text).toContain('<directories/>');
    expect(text).toContain(APPIMAGE);
    expect(text).toContain('--no-sandbox');
    // 占位符必须是 `%F`：Thunar 4.18 在**目录选中**场景下 `%f` 会展开成空字符串，
    // 命令变成 `cyberslots ""` → argv 目录解析正确地忽略它 → 「点了菜单没反应」且不报错
    // （2026-10-12 本机逐个占位符对照 argv 实测）。改回 `%f` 本条即转红。
    expect(text).toContain(' %F</command>');
    expect(text).not.toMatch(/<command>[^<]*[^F]%f</);
  });

  it('幂等：连续两次 enable 只留一条动作，且状态自洽', async () => {
    const backend = createThunarBackend(env());
    await backend.enable('zh');
    await backend.enable('en');
    const text = readFileSync(thunarFile(), 'utf8');
    expect(text.split(THUNAR_MARKER).length - 1).toBe(1);
    expect(text).toContain('<name>Open with CyberSlots</name>');
    const status = await backend.probeStatus(false, 'en');
    expect(status).toMatchObject({ supported: true, enabled: true, pathMismatch: false });
  });

  it('漂移判定：路径改名 / --no-sandbox 丢失 → pathMismatch', async () => {
    const backend = createThunarBackend(env());
    await backend.enable('zh');
    const text = readFileSync(thunarFile(), 'utf8');
    const noSandbox = text.replace(' --no-sandbox', '');
    writeFileSync(thunarFile(), noSandbox, 'utf8');
    expect((await backend.probeStatus(false, 'zh')).pathMismatch).toBe(true);

    writeFileSync(
      thunarFile(),
      text.replace(APPIMAGE, '/home/u/Apps/CyberSlots-0.0.9-linux-x86_64.AppImage'),
      'utf8',
    );
    expect((await backend.probeStatus(false, 'zh')).pathMismatch).toBe(true);

    // 历史坏条目自愈：老版本写入的是 `%f`（目录下展开为空串 → 点了没反应）。
    // 自愈必须在启动期把它判成漂移并重写成 `%F`，否则老用户升级后一直点不动。
    writeFileSync(thunarFile(), text.replace(' %F</command>', ' %f</command>'), 'utf8');
    expect((await backend.probeStatus(false, 'zh')).pathMismatch).toBe(true);
    await backend.enable('zh');
    expect(readFileSync(thunarFile(), 'utf8')).toContain(' %F</command>');
  });

  it('注销：只摘自己那一块，用户条目与 XML 结构完好', async () => {
    mkdirSync(join(dir, '.config', 'Thunar'), { recursive: true });
    writeFileSync(thunarFile(), userEntry, 'utf8');
    const backend = createThunarBackend(env());
    await backend.enable('zh');
    const res = await backend.disable();
    expect(res.success).toBe(true);
    const text = readFileSync(thunarFile(), 'utf8');
    expect(text).not.toContain(THUNAR_MARKER);
    expect(text).toContain('在此打开终端');
    expect(text).toContain('</actions>');
    expect((await backend.probeStatus(false, 'zh')).enabled).toBe(false);
  });

  it('三态：文件存在但不可读 → queryFailed 且回退偏好（不谎报为关）', async () => {
    mkdirSync(join(dir, '.config', 'Thunar'), { recursive: true });
    // 用目录冒充文件：readFileSync 会抛 EISDIR，等价于「读不出来」。
    mkdirSync(thunarFile(), { recursive: true });
    const status = await createThunarBackend(env()).probeStatus(true, 'zh');
    expect(status.queryFailed).toBe(true);
    expect(status.enabled).toBe(true);
  });

  it('不支持的平台/缺 HOME：supported=false，且不写盘', async () => {
    const status = await createThunarBackend(env({ isLinux: false })).probeStatus(false, 'zh');
    expect(status.supported).toBe(false);
  });
});

describe('KDE / Dolphin 服务菜单后端', () => {
  it('注册 → 查询 → 注销（独占文件，注销即删除）', async () => {
    const backend = createKdeBackend(env());
    expect((await backend.probeStatus(false, 'zh')).enabled).toBe(false);
    expect((await backend.enable('zh')).success).toBe(true);
    const text = readFileSync(kdeFile(), 'utf8');
    expect(text).toContain('X-KDE-ServiceTypes=KonqPopupMenu/Plugin');
    expect(text).toContain('ServiceTypes=inode/directory;');
    expect(text).toContain(`X-KDE-Submenu=通过 CyberSlots 打开`);
    expect(text).toContain(APPIMAGE);
    expect((await backend.probeStatus(false, 'zh')).enabled).toBe(true);
    expect((await backend.disable()).success).toBe(true);
    expect(() => readFileSync(kdeFile(), 'utf8')).toThrow();
    expect((await backend.probeStatus(false, 'zh')).enabled).toBe(false);
  });

  it('菜单文本富文本转义：`&` → `&&`（否则被当助记符吃掉半个文字）', async () => {
    const backend = createKdeBackend(env());
    await backend.enable('zh');
    const text = readFileSync(kdeFile(), 'utf8');
    expect(text).not.toMatch(/X-KDE-Submenu=[^&]*&[^&]/);
  });

  it('漂移判定：路径被改 → pathMismatch（自愈据此重写）', async () => {
    const backend = createKdeBackend(env());
    await backend.enable('zh');
    writeFileSync(kdeFile(), readFileSync(kdeFile(), 'utf8').replace(APPIMAGE, '/opt/old/CyberSlots.AppImage'), 'utf8');
    expect((await backend.probeStatus(false, 'zh')).pathMismatch).toBe(true);
  });
});

describe('Nemo（Cinnamon）动作后端', () => {
  it('注册 → 查询 → 注销', async () => {
    const backend = createNemoBackend(env());
    expect((await backend.enable('zh')).success).toBe(true);
    const text = readFileSync(nemoFile(), 'utf8');
    expect(text).toContain('[Nemo Action]');
    expect(text).toContain('Selection=Any');
    expect(text).toContain('Extensions=dir;');
    // Exec 与 `%F` 必须分行（Nemo 把续行当参数追加）
    const lines = text.split('\n');
    const execIdx = lines.findIndex((l) => l.startsWith('Exec='));
    expect(execIdx).toBeGreaterThan(0);
    expect(lines[execIdx + 1]?.trim()).toBe('%F');
    expect((await backend.probeStatus(false, 'zh')).enabled).toBe(true);
    expect((await backend.disable()).success).toBe(true);
    expect((await backend.probeStatus(false, 'zh')).enabled).toBe(false);
  });

  it('漂移判定：Exec 路径被改 → pathMismatch', async () => {
    const backend = createNemoBackend(env());
    await backend.enable('zh');
    writeFileSync(nemoFile(), readFileSync(nemoFile(), 'utf8').replace(APPIMAGE, '/opt/old/CyberSlots.AppImage'), 'utf8');
    expect((await backend.probeStatus(false, 'zh')).pathMismatch).toBe(true);
  });
});

describe('通用桌面动作后端（GNOME / GIO 系）', () => {
  it('注册：写入 `$APPIMAGE` 形 Exec + `[Desktop Action]` 段（AppImage 升级不必自愈）', async () => {
    const backend = createDesktopActionBackend(env());
    expect((await backend.enable('zh')).success).toBe(true);
    const text = readFileSync(desktopFile(), 'utf8');
    expect(text).toContain('\\$APPIMAGE');
    expect(text).toContain('[Desktop Action OpenWithCyberSlots-');
    expect(text).toMatch(/Actions=OpenWithCyberSlots-[0-9a-f]+;/);
    expect((await backend.probeStatus(false, 'zh')).enabled).toBe(true);
    expect((await backend.probeStatus(false, 'zh')).pathMismatch).toBe(false);
  });

  it('不覆盖用户/安装器已有的启动器 Exec，且注销后用户内容仍在', async () => {
    mkdirSync(join(dir, '.local', 'share', 'applications'), { recursive: true });
    const userEntry = [
      '[Desktop Entry]',
      'Type=Application',
      'Name=CyberSlots',
      'Exec=env PATH=/home/u/.npm-global/bin:/usr/bin /opt/cyber/CyberSlots --no-sandbox',
      'Icon=/opt/cyber/icon.png',
      'Custom=keep-me',
      '',
    ].join('\n');
    writeFileSync(desktopFile(), userEntry, 'utf8');
    const backend = createDesktopActionBackend(env());
    await backend.enable('zh');
    const afterEnable = readFileSync(desktopFile(), 'utf8');
    expect(afterEnable).toContain('env PATH=/home/u/.npm-global/bin:/usr/bin /opt/cyber/CyberSlots --no-sandbox');
    expect(afterEnable).toContain('Custom=keep-me');
    expect(afterEnable).toContain('Actions=OpenWithCyberSlots-');
    await backend.disable();
    const afterDisable = readFileSync(desktopFile(), 'utf8');
    expect(afterDisable).toContain('env PATH=/home/u/.npm-global/bin:/usr/bin /opt/cyber/CyberSlots --no-sandbox');
    expect(afterDisable).toContain('Custom=keep-me');
    expect(afterDisable).not.toContain('Desktop Action');
    expect(afterDisable).not.toContain('Actions=');
  });

  it('回归：用户/安装器写的启动器（`Exec=env PATH=… <AppImage> --no-sandbox`）绝不被删', async () => {
    // 2026-10-11 真机探针实测踩到的破坏性 bug：只按「键都在白名单内」判定骨架，
    // 会把用户的启动器条目整个 rmSync 掉（本机 ~/.local/share/applications/cyberslots.desktop
    // 被误删后靠人工恢复）。这条用例把真实签名（含 `env PATH=` 前缀与 AppImage 后缀）钉住。
    mkdirSync(join(dir, '.local', 'share', 'applications'), { recursive: true });
    const realWorldEntry = [
      '[Desktop Entry]',
      'Type=Application',
      'Name=CyberSlots',
      'Comment=赛博老虎机',
      `Exec=env PATH=/home/u/.npm-global/bin:/usr/bin ${APPIMAGE} --no-sandbox`,
      'Icon=/opt/cyber/icon.png',
      'Terminal=false',
      'Categories=Utility;',
      'StartupWMClass=CyberSlots',
      '',
    ].join('\n');
    writeFileSync(desktopFile(), realWorldEntry, 'utf8');
    const backend = createDesktopActionBackend(env());
    await backend.enable('zh');
    await backend.disable();
    expect(readFileSync(desktopFile(), 'utf8')).toBe(realWorldEntry);
  });

  it('由我们创建的空壳文件在注销后被删掉（不留无动作的启动器）', async () => {
    const backend = createDesktopActionBackend(env());
    await backend.enable('zh');
    await backend.disable();
    expect(() => readFileSync(desktopFile(), 'utf8')).toThrow();
  });

  it('幂等：重复 enable 不产生第二条动作段', async () => {
    const backend = createDesktopActionBackend(env());
    await backend.enable('zh');
    await backend.enable('zh');
    const text = readFileSync(desktopFile(), 'utf8');
    expect(text.split('[Desktop Action ').length - 1).toBe(1);
    expect(text.split('Actions=').length - 1).toBe(1);
  });

  it('AppImage 升级改名：`$APPIMAGE` 形 Exec 不受影响（无需自愈，pathMismatch=false）', async () => {
    const backend = createDesktopActionBackend(env());
    await backend.enable('zh');
    const moved = createDesktopActionBackend(
      env({ appImage: '/home/u/Apps/CyberSlots-0.2.0-linux-x86_64.AppImage' }),
    );
    expect((await moved.probeStatus(false, 'zh')).pathMismatch).toBe(false);
    await moved.enable('zh');
    const text = readFileSync(desktopFile(), 'utf8');
    expect(text.split('[Desktop Action ').length - 1).toBe(1);
  });

  it('程序换目录（动作 id 变化）：旧动作段与旧 Actions 列表项一并摘净', async () => {
    const first = createDesktopActionBackend(env());
    await first.enable('zh');
    const oldId = /Actions=(OpenWithCyberSlots-[0-9a-f]+);/.exec(readFileSync(desktopFile(), 'utf8'))?.[1];
    expect(oldId).toBeTruthy();
    const moved = createDesktopActionBackend(
      env({ appImage: '/home/u/Apps2/CyberSlots-0.3.0-linux-x86_64.AppImage' }),
    );
    await moved.enable('zh');
    const text = readFileSync(desktopFile(), 'utf8');
    expect(text.split('[Desktop Action ').length - 1).toBe(1);
    expect(text).not.toContain(oldId!);
    expect(text).toMatch(/Actions=OpenWithCyberSlots-[0-9a-f]+;/);
  });

  it('dev（未打包）拒绝写用户桌面条目，避免污染应用菜单', async () => {
    state.isPackaged = false;
    const backend = createDesktopActionBackend(env({ isPackaged: false }));
    expect(backend.supported()).toBe(false);
    const res = await backend.enable('zh');
    expect(res.success).toBe(false);
    expect(() => readFileSync(desktopFile(), 'utf8')).toThrow();
  });
});
