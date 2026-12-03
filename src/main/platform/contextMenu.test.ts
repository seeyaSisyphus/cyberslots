// @vitest-environment node
/**
 * 跨平台门面守卫（`platform/contextMenu.ts`）。
 *
 * 门面是「平台/桌面环境 → 后端」这个映射的**唯一判据处**，所以这里只钉映射与投影：
 *  ① Linux 下按 `XDG_CURRENT_DESKTOP` 选中对应文件管理器后端，未知环境回落到
 *     「上次注册过的那个」，都没有才落到首个候选；
 *  ② 端到端：enable → status(enabled/pathMismatch/backendId) → disable 的投影正确，
 *     且 `platform` / `backendLabel` 如实下发（渲染层据此选文案，不自己猜平台）；
 *  ③ **自愈幂等**：已对齐时不重写文件（否则每次启动都改用户配置）；用户手工删掉条目
 *     （偏好仍开）时按偏好重建；查询失败（配置不可读）时**不触碰**任何东西；
 *  ④ win32 回归：Windows 上仍能幂等启用/查询/注销 HKCU 注册表（原用例保留）。
 *
 * 变异自检（写完实跑）：①`pickContextMenuBackend` 去掉桌面环境优先、改成永远取第一个
 * → KDE/Nemo 选择用例转红；②自愈去掉 `status.enabled && !pathMismatch` 短路 →
 * 「不重写已对齐条目」转红；③自愈不判 `queryFailed` → 「查询失败不动注册物」转红。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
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

import {
  __resetContextMenuAssemblyForTest,
  __setContextMenuEnvForTest,
  contextMenuBackendById,
  disableContextMenu,
  enableContextMenu,
  ensureContextMenuRegistration,
  getContextMenuStatus,
} from './contextMenu';

const APPIMAGE = '/home/u/Apps/CyberSlots-0.1.0-linux-x86_64.AppImage';
let dir = '';

const thunarFile = (): string => join(dir, '.config', 'Thunar', 'uca.xml');
const kdeFile = (): string => join(dir, '.local', 'share', 'kio', 'servicemenus', 'cyberslots-open-with.desktop');
const nemoFile = (): string => join(dir, '.local', 'share', 'nemo', 'actions', 'cyberslots-open-with.nemo_action');

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cs-ctxmenu-facade-'));
  state.dir = dir;
  state.isPackaged = true;
  process.env.HOME = dir;
  process.env.APPIMAGE = APPIMAGE;
  process.env.XDG_CURRENT_DESKTOP = 'XFCE';
  __resetContextMenuAssemblyForTest();
});

afterEach(() => {
  __setContextMenuEnvForTest(undefined);
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  delete process.env.APPIMAGE;
  delete process.env.XDG_CURRENT_DESKTOP;
});

describe('contextMenu platform registrar', () => {
  it('getContextMenuStatus 返回符合 ContextMenuStatus 结构的对象', async () => {
    const status = await getContextMenuStatus();
    expect(typeof status.supported).toBe('boolean');
    expect(typeof status.enabled).toBe('boolean');
    expect(typeof status.pathMismatch).toBe('boolean');
    expect(typeof status.currentPath).toBe('string');
  });

  if (process.platform === 'win32') {
    it('win32 下能够幂等启用、查询并注销 HKCU 注册表右键菜单', async () => {
      // 1. 启用
      const enableRes = await enableContextMenu('通过 CyberSlots 测试打开');
      expect(enableRes.success).toBe(true);

      // 2. 查询启用状态
      const statusAfter = await getContextMenuStatus();
      expect(statusAfter.supported).toBe(true);
      expect(statusAfter.enabled).toBe(true);

      // 3. 注销清理
      const disableRes = await disableContextMenu();
      expect(disableRes.success).toBe(true);

      // 4. 查询确认注销状态
      const statusClean = await getContextMenuStatus();
      expect(statusClean.enabled).toBe(false);
    });
  }
});

describe('门面 · 桌面环境 → 后端映射', () => {
  beforeEach(() => {
    __setContextMenuEnvForTest({ isLinux: true, platform: 'linux' });
    __resetContextMenuAssemblyForTest();
  });

  it('XFCE → Thunar 后端（含 platform/backendLabel 投影）', async () => {
    const status = await getContextMenuStatus(false, 'zh');
    expect(status.supported).toBe(true);
    expect(status.backendId).toBe('linux-thunar');
    expect(status.backendLabel).toBe('Thunar（XFCE）自定义动作');
    expect(status.platform).toBe('linux');
    expect(status.enabled).toBe(false);
  });

  it('KDE → Dolphin servicemenu 后端', async () => {
    process.env.XDG_CURRENT_DESKTOP = 'KDE';
    const status = await getContextMenuStatus(false, 'zh');
    expect(status.backendId).toBe('linux-kde');
    expect(status.backendLabel).toBe('Dolphin 服务菜单（KDE）');
  });

  it('Cinnamon → Nemo 后端；未知环境回落到已注册过的后端', async () => {
    process.env.XDG_CURRENT_DESKTOP = 'X-Cinnamon';
    expect((await getContextMenuStatus(false, 'zh')).backendId).toBe('linux-nemo');
    // 用户换到无提示的环境（SSH / 自启场景该变量为空）：认「上次注册过的那份」，
    // 开关不会突然指向另一个文件管理器。
    await enableContextMenu(undefined, 'zh');
    __resetContextMenuAssemblyForTest();
    delete process.env.XDG_CURRENT_DESKTOP;
    const status = await getContextMenuStatus(true, 'zh');
    expect(status.backendId).toBe('linux-nemo');
    expect(status.enabled).toBe(true);
  });

  it('未知桌面环境的干净机器 → 首个候选', async () => {
    delete process.env.XDG_CURRENT_DESKTOP;
    expect((await getContextMenuStatus(false, 'zh')).backendId).toBe('linux-thunar');
  });
});

describe('门面 · 端到端开关与自愈', () => {
  beforeEach(() => {
    __setContextMenuEnvForTest({ isLinux: true, platform: 'linux' });
    __resetContextMenuAssemblyForTest();
  });

  it('enable → 状态如实 → disable', async () => {
    const enabled = await enableContextMenu(undefined, 'zh');
    expect(enabled.success).toBe(true);
    const status = await getContextMenuStatus(false, 'zh');
    expect(status).toMatchObject({ supported: true, enabled: true, pathMismatch: false });
    expect(status.registeredPath).toContain('CyberSlots');
    const disabled = await disableContextMenu('zh');
    expect(disabled.success).toBe(true);
    expect((await getContextMenuStatus(false, 'zh')).enabled).toBe(false);
  });

  it('自愈幂等：条目已对齐时**不重写**用户文件（mtime 不变）', async () => {
    await enableContextMenu(undefined, 'zh');
    const before = statSync(thunarFile()).mtimeMs;
    // 等一小会儿再比对 mtime，避免同毫秒误判。
    await new Promise((r) => setTimeout(r, 20));
    await ensureContextMenuRegistration(true, 'zh');
    expect(statSync(thunarFile()).mtimeMs).toBe(before);
  });

  it('自愈补注册：用户手工删掉条目但偏好仍开 → 静默重建', async () => {
    await enableContextMenu(undefined, 'zh');
    rmSync(thunarFile(), { force: true });
    await ensureContextMenuRegistration(true, 'zh');
    expect(existsSync(thunarFile())).toBe(true);
    expect(readFileSync(thunarFile(), 'utf8')).toContain('cyberslots:open-with');
  });

  it('自愈对齐漂移：AppImage 升级改名后重写为新路径，且不产生第二条', async () => {
    await enableContextMenu(undefined, 'zh');
    expect(readFileSync(thunarFile(), 'utf8')).toContain(APPIMAGE);
    process.env.APPIMAGE = '/home/u/Apps/CyberSlots-0.2.0-linux-x86_64.AppImage';
    __resetContextMenuAssemblyForTest();
    await ensureContextMenuRegistration(true, 'zh');
    const text = readFileSync(thunarFile(), 'utf8');
    expect(text).toContain('CyberSlots-0.2.0');
    expect(text.split('cyberslots:open-with').length - 1).toBe(1);
  });

  it('自愈不复活：偏好关闭时什么都不做', async () => {
    await ensureContextMenuRegistration(false, 'zh');
    expect(existsSync(thunarFile())).toBe(false);
  });

  it('dev（未打包）：状态 supported+readOnly、开关语义如实，且自愈也不写盘', async () => {
    // 状态与行为必须同源：开关禁用并提示「打包版可用」，启动期自愈就不能偷偷写文件。
    state.isPackaged = false;
    __resetContextMenuAssemblyForTest();
    const status = await getContextMenuStatus(true, 'zh');
    expect(status.supported).toBe(true);
    expect(status.readOnly).toBe(true);
    expect(status.enabled).toBe(false);
    await ensureContextMenuRegistration(true, 'zh');
    expect(existsSync(thunarFile())).toBe(false);
  });

  it('查询失败（配置不可读）时自愈不触碰任何文件，状态带 queryFailed', async () => {
    mkdirSync(thunarFile(), { recursive: true }); // 目录冒充文件 → 读取必失败
    const before = statSync(join(dir, '.config', 'Thunar')).mtimeMs;
    await ensureContextMenuRegistration(true, 'zh');
    expect(statSync(join(dir, '.config', 'Thunar')).mtimeMs).toBe(before);
    // 查询失败 → 状态未知，回退偏好展示并带 queryFailed（严禁谎报为关）
    const status = await getContextMenuStatus(true, 'zh');
    expect(status.queryFailed).toBe(true);
    expect(status.enabled).toBe(true);
  });

  it('注销后再查询：各后端文件都不复存在（不留残渣）', async () => {
    await enableContextMenu(undefined, 'zh');
    await disableContextMenu('zh');
    expect(existsSync(thunarFile())).toBe(false);
    expect(existsSync(kdeFile())).toBe(false);
    expect(existsSync(nemoFile())).toBe(false);
  });

  it('后端显示名随语言变化（英文环境用英文名）', async () => {
    // 后端是在门面首次装配时注册的：先查一次状态，注册表才有东西。
    await getContextMenuStatus(false, 'zh');
    const thunar = contextMenuBackendById('linux-thunar');
    expect(thunar?.displayName('en')).toBe('Thunar (XFCE) custom actions');
  });
});
