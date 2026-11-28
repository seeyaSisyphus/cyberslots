/**
 * changedFilePath — 变更清单行内「目录前缀 + 文件名」展示。
 * ChangesBar（输入框上方变更条）与 WorkspacePanel 的 ChangesList 共用
 * FileLabel / relativeDirLabel，保证两处路径显示规则一致：
 * 相对目录前缀（弱化色，过长截断省略）+ 文件名（恒完整可见），title 给完整路径。
 */

import { Tip } from './Tip';

/**
 * 返回 path 相对 root 的目录部分（posix 分隔符、尾带 '/'），如 `src/main/engine/`。
 * 文件就在 root 下返回 ''；path 不在 root 内（嵌套 git 仓库/目录外的
 * tracked:false 条目）回退为绝对目录部分 —— 仍给用户位置信息。
 * showRootName（多根 workspace）：目录前缀前补 root 的 basename，如
 * `cyberslots/src/main/engine/`，root 直接子文件得 `cyberslots/`；
 * root 之外的绝对目录回退维持不加项目名。
 */
export function relativeDirLabel(path: string, root: string, showRootName = false): string {
  const norm = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '');
  const p = norm(path);
  const r = norm(root);
  const lower = p.toLowerCase();
  const rl = r.toLowerCase();
  // Windows 大小写不敏感；`rl + '/'` 前缀比较避免 root 同名前缀误命中（D:\proj vs D:\proj2）。
  const inside = r !== '' && lower.startsWith(rl + '/');
  const rel = inside ? p.slice(r.length + 1) : p;
  const i = rel.lastIndexOf('/');
  const dir = i < 0 ? '' : rel.slice(0, i + 1);
  if (!showRootName || !inside) return dir;
  return r.slice(r.lastIndexOf('/') + 1) + '/' + dir;
}

/** 行内路径标签（行容器需 items-baseline，文本项天然基线对齐）。
 *  faint = tracked:false 条目整行弱化；showRootName = 多根 workspace 补项目名前缀。
 *  tip = 是否自带悬浮完整路径 Tip（外层整行已套 Tip 时可设为 false 防双弹窗重叠）。
 *  截断优先级：弱化目录前缀先收缩截断（可收至 0）；仅当连文件名本身都超出可用宽度时，
 *  文件名才按 max-w-full + truncate 就地省略，避免向外溢出盖住右侧按钮。 */
export function FileLabel({
  path,
  name,
  root,
  faint,
  showRootName,
  tip = true,
}: {
  path: string;
  name: string;
  root: string;
  faint?: boolean;
  showRootName?: boolean;
  tip?: boolean;
}): JSX.Element {
  const dir = relativeDirLabel(path, root, showRootName);
  const label = (
    <span className="flex min-w-0 flex-1 items-baseline">
      {dir !== '' && <span className="min-w-0 truncate text-ink-faint">{dir}</span>}
      <span className={`max-w-full shrink-0 truncate${faint ? ' text-ink-faint' : ''}`}>{name}</span>
    </span>
  );
  if (!tip) return label;
  return <Tip content={path}>{label}</Tip>;
}
