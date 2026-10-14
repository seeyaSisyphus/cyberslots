// @vitest-environment node
/**
 * 生成物的**真链路校验**（Xfce/GLib 真机工具链，非纯字符串断言）。
 *
 * 单测里的字符串断言只能证明「我们写了自己以为对的东西」；真正决定右键菜单会不会
 * 出现的是 GLib / KDE 解析器。这里用系统工具对生成物做一次独立复核：
 *  - `desktop-file-validate`（desktop-file-utils，Xfce/GNOME 系普遍预装）：
 *    KDE servicemenu 与 GNOME 桌面动作 .desktop 必须零 error；
 *  - `gio info`/`Gio` 侧不做 UI 断言（无法在无头环境弹菜单），但 Thunar 的 uca.xml
 *    必须是**合法 XML**（用 python3 的 xml.etree 独立解析，不依赖我们自己的正则）。
 *
 * 工具缺失（精简系统 / CI 容器）时**跳过而不是假绿**：`it.skipIf` 明确登记，
 * 并在报告里可见 —— 静默通过等于门禁失效（契约 203/205）。
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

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
import { createKdeBackend } from './contextMenu/backends/kde';
import { createNemoBackend } from './contextMenu/backends/nemo';
import { createDesktopActionBackend } from './contextMenu/backends/desktopAction';
import { createThunarBackend } from './contextMenu/backends/thunar';

const APPIMAGE = '/home/u/My Apps/CyberSlots-0.1.0-linux-x86_64.AppImage';
const dir = mkdtempSync(join(tmpdir(), 'cs-ctxmenu-real-'));

function env(): ContextMenuEnv {
  return {
    isLinux: true,
    home: dir,
    desktopEnv: 'XFCE',
    appImage: APPIMAGE,
    execPath: '/tmp/.mount_abc123/cyberslots',
    appPath: state.appPath,
    isPackaged: true,
  };
}

function hasTool(command: string): boolean {
  try {
    execFileSync('sh', ['-c', `command -v ${command}`], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

const hasDesktopFileValidate = hasTool('desktop-file-validate');
const hasPython = hasTool('python3');

/** 对 .desktop 文件跑官方校验器；返回 error 行（warning 不算失败）。 */
function validateDesktopFile(file: string): string {
  try {
    execFileSync('desktop-file-validate', [file], { stdio: 'pipe' });
    return '';
  } catch (err) {
    const e = err as { stdout?: Buffer; stderr?: Buffer };
    return `${e.stdout?.toString() ?? ''}${e.stderr?.toString() ?? ''}`;
  }
}

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('生成物真链路校验（系统解析器）', () => {
  it.skipIf(!hasDesktopFileValidate)(
    'KDE servicemenu：嵌套动作组合法，且仅剩 KDE 私有 Type=Service 的预期告警',
    async () => {
      await createKdeBackend(env()).enable('zh');
      const file = join(dir, '.local', 'share', 'kio', 'servicemenus', 'cyberslots-open-with.desktop');
      // desktop-file-utils 只认规范的 `Type=Application|Link`；KDE 的 `Type=Service`
      // 是 KDE 私有扩展（`X-KDE-ServiceTypes` 一族同理），因此这三条 error 是**校验器
      // 与 KDE 规范的分歧**，不是文件坏了 —— 逐条白名单化，任何其它 error 仍算失败。
      const KDE_NATIVE_ERRORS = [
        /required key "Name" in group "Desktop Entry" is not present/,
        /key "MimeType" is present in group "Desktop Entry", but the type is "Service"/,
        /key "Actions" is present in group "Desktop Entry", but the type is "Service"/,
      ];
      const unexpected = validateDesktopFile(file)
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.startsWith('error:'))
        .filter((l) => !KDE_NATIVE_ERRORS.some((re) => re.test(l)));
      expect(unexpected).toEqual([]);
      // 动作组本身必须过校验（Name/Exec 都在组内，是真正会被 KDE 读的表）。
      expect(readFileSync(file, 'utf8')).toContain('[Desktop Action openWithCyberSlots]');
    },
  );

  it.skipIf(!hasDesktopFileValidate)(
    'GNOME 桌面动作 .desktop 通过 desktop-file-validate（零 error）',
    async () => {
      await createDesktopActionBackend(env()).enable('zh');
      const file = join(dir, '.local', 'share', 'applications', 'cyberslots.desktop');
      const out = validateDesktopFile(file);
      expect(out.trim()).toBe('');
    },
  );

  it.skipIf(!hasPython)('Thunar uca.xml 是合法 XML 且动作段可被独立解析器读出', async () => {
    await createThunarBackend(env()).enable('zh');
    const file = join(dir, '.config', 'Thunar', 'uca.xml');
    const py = [
      'import sys, xml.etree.ElementTree as ET',
      'root = ET.parse(sys.argv[1]).getroot()',
      'assert root.tag == "actions", root.tag',
      'acts = root.findall("action")',
      'assert len(acts) == 1, len(acts)',
      'a = acts[0]',
      'assert a.findtext("unique-id") == "cyberslots-open-with-1"',
      'assert a.find("directories") is not None',
      'cmd = a.findtext("command") or ""',
      'assert "CyberSlots" in cmd, cmd',
      'assert "--no-sandbox" in cmd, cmd',
      'print("OK")',
    ].join('\n');
    const out = execFileSync('python3', ['-c', py, file], { encoding: 'utf8' });
    expect(out.trim()).toBe('OK');
  });

  it.skipIf(!hasDesktopFileValidate)(
    'Nemo action 的键值能被独立解析器读出（Nemo 私有 INI 方言，至少服务端格式自洽）',
    async () => {
      await createNemoBackend(env()).enable('zh');
      const file = join(dir, '.local', 'share', 'nemo', 'actions', 'cyberslots-open-with.nemo_action');
      const text = readFileSync(file, 'utf8');
      expect(text.startsWith('[Nemo Action]')).toBe(true);
      expect(text).toMatch(/\nExec=.+\n%F\n/);
      // 顺手把文件交给 desktop-file-validate 之外的「语法自查」：键值行必须都能切成 key=value。
      for (const line of text.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('[')) continue;
        if (trimmed === '%F') continue;
        expect(trimmed).toMatch(/^[A-Za-z0-9-]+=/);
      }
    },
  );

  it('工具可用性登记（缺失时必须显式可见，不允许静默假绿）', () => {
    if (!hasDesktopFileValidate) {
      console.warn('[contextMenu.real] desktop-file-validate 不可用：.desktop 真链路校验被跳过');
    }
    if (!hasPython) {
      console.warn('[contextMenu.real] python3 不可用：uca.xml XML 校验被跳过');
    }
    // 本机（Ubuntu/Xfce）两者都在位；断言只要求「至少有一个真链路校验真的跑过」。
    expect(hasDesktopFileValidate || hasPython).toBe(true);
    writeFileSync(join(dir, 'tooling.txt'), `${hasDesktopFileValidate} ${hasPython}`, 'utf8');
  });
});
