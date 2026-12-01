/**
 * computer-sidecar 预编译（dist 打包期执行，由 scripts/dist.mjs 调用）。
 *
 * 用系统 .NET Framework 4.x 自带 csc.exe 把 resources/computer-sidecar/
 * DesktopSidecar.cs 预编译为 sidecar.exe 随包分发：
 *   - 嵌入版本资源 / asInvoker 清单 / 品牌图标，消掉「裸 PE」启发式误报信号；
 *   - 全用户同一份哈希（用户机上运行时编译每次生成随机 MVID，哈希各不相同，
 *     杀软云信誉与误报白名单永远积累不起来），厂商误报提交一次全用户受益。
 * 运行时 ComputerHost 校验 sidecar.dist.json 里的源码 sha1，匹配则直接拷贝
 * 到 userData 免编译；缺失/不匹配回退运行时 csc 编译。
 *
 * csc.exe 不存在（非 Windows 构建机等）时仅告警跳过，不阻断打包。
 * 编译参数必须与 src/main/computer/ComputerHost.ts 的运行时编译保持同步。
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SRC_DIR = join(ROOT, 'resources', 'computer-sidecar');
const SRC = join(SRC_DIR, 'DesktopSidecar.cs');
const EXE = join(SRC_DIR, 'sidecar.exe');
const STAMP = join(SRC_DIR, 'sidecar.dist.json');

if (process.platform !== 'win32') {
  console.log(`[sidecar] ${process.platform}: no prebuild step (script sidecar runs directly without compilation)`);
  process.exit(0);
}

function locateCsc() {
  const windir = process.env.WINDIR || 'C:\\Windows';
  const candidates = [
    join(windir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    join(windir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  return candidates.find((p) => existsSync(p));
}

const sha1 = createHash('sha1').update(readFileSync(SRC)).digest('hex');

// 幂等：exe 与指纹都在且匹配则跳过。
if (existsSync(EXE) && existsSync(STAMP)) {
  try {
    if (JSON.parse(readFileSync(STAMP, 'utf8')).sha1 === sha1) {
      console.log('[sidecar] up-to-date, skip');
      process.exit(0);
    }
  } catch {
    /* 指纹损坏 → 重编译 */
  }
}

const csc = locateCsc();
if (!csc) {
  console.warn('[sidecar] csc.exe not found — skip prebuild, runtime fallback will compile on the user machine');
  process.exit(0);
}

const fwDir = dirname(csc);
const manifest = join(SRC_DIR, 'sidecar.manifest');
const icon = join(ROOT, 'resources', 'icon.ico');
const args = [
  '/nologo',
  '/target:exe',
  '/optimize+',
  ...(existsSync(manifest) ? [`/win32manifest:${manifest}`] : []),
  ...(existsSync(icon) ? [`/win32icon:${icon}`] : []),
  `/out:${EXE}`,
  `/r:${join(fwDir, 'WPF', 'UIAutomationClient.dll')}`,
  `/r:${join(fwDir, 'WPF', 'UIAutomationTypes.dll')}`,
  `/r:${join(fwDir, 'WPF', 'WindowsBase.dll')}`,
  '/r:System.Drawing.dll',
  '/r:System.Windows.Forms.dll',
  SRC,
];
console.log(`[sidecar] compile: ${csc}`);
execFileSync(csc, args, { stdio: 'inherit', timeout: 60_000 });
writeFileSync(STAMP, JSON.stringify({ sha1 }), 'utf8');
console.log(`[sidecar] built ${EXE}`);
