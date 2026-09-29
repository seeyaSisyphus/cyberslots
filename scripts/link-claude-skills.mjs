/**
 * link-claude-skills.mjs — 把项目技能目录挂到 Claude Code 的发现路径。
 *
 * 背景（2026-09-25 本机实测，claude 2.1.274 原生二进制）：
 *   · Claude Code 只扫 `.claude/skills/<name>/SKILL.md`（个人档 `~/.claude/skills`
 *     另算），**不读** `.agents/skills` —— 项目根只有 `.agents/skills` 时
 *     加载 0 个项目技能（实测 stream-json 的 skills 数组为空）；
 *   · 该扫描显式接受链接项（`isDirectory() || isSymbolicLink()`），SKILL.md 用
 *     stat（跟随链接）判定，所以目录链接可用；
 *   · 无 skillDirs / additionalSkill 之类设置键或环境变量可指定额外技能目录
 *     （二进制里的 skillsDirs 属 memory store 特性，team-scope 且 Windows 禁用）。
 *
 * 为什么是 junction 而不是目录符号链接：
 *   Windows 建目录符号链接需要管理员或开发者模式，本机两者都没有
 *   （`fs.symlinkSync(dir)` → EPERM；`mklink /D` → 权限不足）。junction 无需提权，
 *   Node 的 lstat 与 PowerShell 的 Get-Item 都按链接识别（LinkType=Junction），
 *   Claude 侧同样加载成功。**junction 目标必须是绝对路径** —— 相对目标会按当前
 *   工作目录解析而失效（实测踩过）。
 *
 * 为什么需要脚本：
 *   `.claude/` 被 .gitignore 整体忽略，链接**不随仓库分发**；换机器/新克隆需要
 *   一键重建，而不是靠记忆手敲 mklink。
 *
 * 安全语义（幂等 + 不越界）：
 *   · 已是**指向 .agents/skills 的链接** → 只报告，不动；
 *   · 目标不存在 → 建 junction；
 *   · 目标存在但不是链接（用户自己的文件/目录）→ **拒绝**，不覆盖不删除，只打印
 *     手工处置指引（与 skillProjector「绝不覆盖非我方目录」同一纪律）；
 *   · 全程不触碰 .agents/skills 内容，删除链接也不会带走源目录（已实测）。
 *
 * 运行：node scripts/link-claude-skills.mjs [--check]
 *   --check  只报告状态，不创建（供 CI / 自检使用）
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, symlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = join(ROOT, '.agents', 'skills');
const LINK = join(ROOT, '.claude', 'skills');
const CHECK_ONLY = process.argv.includes('--check');

function fail(message) {
  console.error('[link-claude-skills] ' + message);
  process.exit(1);
}

function info(message) {
  console.log('[link-claude-skills] ' + message);
}

/** 该路径是否是「指向 SOURCE 的链接」（junction / 目录符号链接都算）。 */
function isOurLink() {
  let stat;
  try {
    stat = lstatSync(LINK);
  } catch {
    return false;
  }
  if (!stat.isSymbolicLink()) return false;
  try {
    return realpathSync(LINK) === realpathSync(SOURCE);
  } catch {
    return false;
  }
}

if (!existsSync(SOURCE)) fail('源技能目录不存在：' + SOURCE);

const skillNames = readdirSync(SOURCE, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && existsSync(join(SOURCE, entry.name, 'SKILL.md')))
  .map((entry) => entry.name)
  .sort();

if (isOurLink()) {
  info('已就绪：' + LINK + ' -> ' + SOURCE);
  info('Claude Code 可见技能（' + skillNames.length + '）：' + skillNames.join(', '));
  process.exit(0);
}

if (existsSync(LINK)) {
  const stat = lstatSync(LINK);
  fail(
    LINK +
      ' 已存在（' +
      (stat.isDirectory() ? '目录' : '文件') +
      '）且不是本脚本创建的链接，拒绝覆盖。\n' +
      '  如需改用项目技能，请先自行备份并移走它，再重跑本脚本。'
  );
}

if (CHECK_ONLY) {
  fail('链接缺失（--check 模式不创建）：' + LINK);
}

mkdirSync(dirname(LINK), { recursive: true });
try {
  symlinkSync(SOURCE, LINK, 'junction');
} catch (error) {
  const code = error && error.code ? error.code : String(error);
  const hint =
    code === 'EPERM' || code === 'EACCES'
      ? '\n  权限不足。junction 通常无需提权；若被安全软件拦截，可在管理员终端手工执行：\n' +
        '    cmd /c mklink /J "' +
        LINK +
        '" "' +
        SOURCE +
        '"'
      : '';
  fail('创建链接失败（' + code + '）：' + error.message + hint);
}

info('已创建：' + LINK + ' -> ' + SOURCE);
info('Claude Code 可见技能（' + skillNames.length + '）：' + skillNames.join(', '));
info('提示：项目级技能在新会话生效；刚接受过工作区信任弹窗的话，可用 /reload-plugins 或重启会话。');
