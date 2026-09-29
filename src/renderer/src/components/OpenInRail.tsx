/**
 * OpenInRail / OpenInList — 「用外部程序打开」入口，复用主进程已就绪的
 * openIn(target, path)（VS Code / 文件管理器 / Git Bash / Antigravity）。
 * 菜单主体 OpenInList：
 *   - 单文件夹（普通项目）：直接平铺 4 个工具，点一下打开该目录。
 *   - 多文件夹 workspace：按文件夹分组，每组一个小标题（primary 徽标 +
 *     完整路径 tooltip）下列全部工具 —— 一次点击直达指定文件夹。
 *
 * OpenInRail：ChatView 右侧图标 rail 的按钮，菜单向左弹出，用 fixed 定位
 * 规避祖先 overflow 裁剪（同 RightDock 的 dropAt 技巧）。
 * 侧栏 workspace/project 行不再有独立入口，OpenInList 作为 DotMenu 的
 * footer 分区并入「⋯」菜单（见 Sidebar）。
 */

import { useRef, type ComponentType } from 'react';
import { ExternalLink, Folder } from 'lucide-react';

import type { OpenerId, OpenTarget } from '@shared/ipc';
import { pathBaseName } from '@shared/remote';
import { useChatStore } from '../store/chatStore';
import { useT } from '../i18n';
import { useEscClose } from '../hooks/useEscClose';
import { useAirspaceMenu } from '../hooks/useAirspaceMenu';
import { Tip } from './Tip';

type OpenerIconComponent = ComponentType<{ size?: number; className?: string }>;

/** 官方 VS Code 经典蓝领结图标（识别度极高） */
function VsCodeIcon({ size = 15, className = '' }: { size?: number; className?: string }): JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" className={className}>
      <path
        d="M23.15 2.587L18.21.21a1.494 1.494 0 0 0-1.705.29l-9.46 8.63-4.12-3.128a.999.999 0 0 0-1.276.057L.327 7.261A1 1 0 0 0 .326 8.74L3.899 12 .326 15.26a1 1 0 0 0 .001 1.479L1.65 17.94a.999.999 0 0 0 1.276.057l4.12-3.128 9.46 8.63a1.492 1.492 0 0 0 1.704.29l4.94-2.377A1.5 1.5 0 0 0 24 20.06V3.939a1.5 1.5 0 0 0-.85-1.352zm-5.146 14.861L10.826 12l7.178-5.448v10.896z"
        fill="#007ACC"
      />
    </svg>
  );
}

/** 经典 Windows 文件资源管理器图标（黄蓝双层文件夹立体造型，区分于普通的纯线稿文件夹） */
function ExplorerIcon({ size = 15, className = '' }: { size?: number; className?: string }): JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" className={className} fill="none">
      <path
        d="M2.5 5.5A1.5 1.5 0 0 1 4 4h4.379a1.5 1.5 0 0 1 1.06.44l1.622 1.62a1.5 1.5 0 0 0 1.06.44H20a1.5 1.5 0 0 1 1.5 1.5v2H2.5v-4.5z"
        fill="#FFA000"
      />
      <rect x="5" y="6.5" width="14" height="6.5" rx="1" fill="#00A4EF" opacity="0.9" />
      <path
        d="M2 10h20l-1.6 9.6a1.5 1.5 0 0 1-1.48 1.25H5.08a1.5 1.5 0 0 1-1.48-1.25L2 10z"
        fill="#FFCA28"
      />
    </svg>
  );
}

/** 官方 Git 菱形节点分支图标（识别度 100% 的 Git 灵魂标志） */
function GitBashIcon({ size = 15, className = '' }: { size?: number; className?: string }): JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" className={className}>
      <path
        d="M13.09 23.549a1.54 1.54 0 0 1-2.18 0L.451 13.089a1.54 1.54 0 0 1 0-2.179l7.191-7.19 2.733 2.733a1.85 1.85 0 0 0 .964 2.326v6.66a1.849 1.849 0 1 0 1.54 0V8.957l2.508 2.508a1.85 1.85 0 1 0 1.09-1.09l-2.634-2.634a1.85 1.85 0 0 0-2.378-2.377L8.73 2.63 10.91.451a1.54 1.54 0 0 1 2.179 0l10.459 10.46a1.54 1.54 0 0 1 0 2.179z"
        fill="#F05032"
      />
    </svg>
  );
}

/** 打开目标（含真实具象的品牌图标）。explorer 的显示名走 i18n（fileManager）。 */
const OPEN_TARGETS = [
  { id: 'vscode' as const, labelKey: null, label: 'VS Code', icon: VsCodeIcon },
  { id: 'explorer' as const, labelKey: 'fileManager' as const, label: '', icon: ExplorerIcon },
  { id: 'gitbash' as const, labelKey: null, label: 'Git Bash', icon: GitBashIcon },
] satisfies Array<{ id: OpenTarget; labelKey: 'fileManager' | null; label: string; icon: OpenerIconComponent }>;

/** explorer/wt 系统自带、无需检测；其余（OpenerId）按本机可用性过滤。 */
function needsDetect(id: OpenTarget): id is OpenerId {
  return id === 'vscode' || id === 'cursor' || id === 'gitbash';
}

/**
 * 菜单主体：工具 × 文件夹。单文件夹平铺工具；多文件夹按文件夹分组，
 * 每组标题为文件夹名（primary 徽标 + 完整路径 tooltip）。
 * OpenInRail 与 Sidebar 的 DotMenu footer 共用。
 */
export function OpenInList({ folders, onPick }: { folders: string[]; onPick?: () => void }): JSX.Element {
  const t = useT();
  const avail = useChatStore((s) => s.openerAvailability);
  // 未探测（null）先全显；探测后隐藏未安装的（explorer 系统自带，永远保留）。
  const targets = OPEN_TARGETS.filter((tg) => !needsDetect(tg.id) || !avail || avail[tg.id]);
  const openAt = (target: OpenTarget, folder: string): void => {
    onPick?.();
    void window.cyberslots.openIn(target, folder);
  };
  if (folders.length <= 1) {
    const folder = folders[0] ?? '';
    return (
      <div className="space-y-0.5">
        {targets.map((tg) => (
          <MenuItem
            key={tg.id}
            icon={tg.icon}
            label={tg.labelKey ? t(tg.labelKey) : tg.label}
            onClick={() => openAt(tg.id, folder)}
          />
        ))}
      </div>
    );
  }
  return (
    <div className="space-y-1">
      {folders.map((folder) => {
        const name = pathBaseName(folder);
        return (
          <div
            key={folder}
            className="flex items-center justify-between gap-3 rounded-xl px-2.5 py-1.5 transition hover:bg-bg-hover/60 group"
          >
            {/* 项目名（突出醒目，主语地位） */}
            <div className="flex min-w-0 flex-1 items-center gap-2" title={folder}>
              <Folder size={14} className="shrink-0 text-accent/80" />
              <span className="min-w-0 truncate text-[12.5px] font-medium text-ink">
                {name}
              </span>
            </div>

            {/* 横向操作栏（紧凑图标按钮，hover 浮出 Tooltip） */}
            <div className="flex shrink-0 items-center gap-1">
              {targets.map((tg) => {
                const label = tg.labelKey ? t(tg.labelKey) : tg.label;
                const Icon = tg.icon;
                return (
                  <Tip key={tg.id} content={label} side="top">
                    <button
                      type="button"
                      onClick={() => openAt(tg.id, folder)}
                      aria-label={`${label} - ${name}`}
                      className="flex h-7 w-7 items-center justify-center rounded-lg transition hover:bg-bg-hover active:scale-95"
                    >
                      <Icon size={15} />
                    </button>
                  </Tip>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** ChatView 图标 rail 的「用外部程序打开」按钮；菜单向左弹出。 */
export default function OpenInRail({ folders, active }: { folders: string[]; active?: boolean }): JSX.Element | null {
  const t = useT();
  // airspace：菜单向左展开会盖住 dock「网页」原生 view 区域，走计数开关
  // 让 WebBrowserPanel 在打开期间隐藏网页（useAirspaceMenu 详见其文件头）。
  const [open, setOpen] = useAirspaceMenu();
  const btnRef = useRef<HTMLButtonElement>(null);
  useEscClose(open, () => setOpen(false));

  if (folders.length === 0) return null;

  // 下拉锚点：rail 在最右列且外层 overflow-clip，absolute 会被裁切；
  // fixed 的包含块是视口，向左展开（right 贴 rail 左缘）。
  const dropStyle = (): React.CSSProperties => {
    const r = btnRef.current?.getBoundingClientRect();
    if (!r) return {};
    return { position: 'fixed', top: r.top, right: Math.max(8, window.innerWidth - r.left + 6) };
  };

  const isMulti = folders.length > 1;

  return (
    <div className="relative">
      <Tip content={t('railOpenIn')} side="left">
        <button
          ref={btnRef}
          onClick={() => setOpen((v) => !v)}
          aria-label={t('railOpenIn')}
          className={`flex h-8 w-8 items-center justify-center rounded-lg transition ${
            active || open ? 'bg-accent-soft text-accent' : 'text-ink hover:bg-bg-hover hover:text-accent'
          }`}
        >
          <ExternalLink size={16} />
        </button>
      </Tip>
      {open && (
        <>
          <div className="fixed inset-0 z-10" onClick={() => setOpen(false)} />
          <div
            style={dropStyle()}
            className={`pop-in z-20 max-h-[70vh] overflow-y-auto rounded-2xl border border-line/70 bg-bg-input p-1.5 shadow-2xl ${
              isMulti ? 'min-w-[320px] max-w-[380px]' : 'min-w-48'
            }`}
          >
            {isMulti && (
              <div className="mb-1 border-b border-line/40 px-2.5 pb-1.5 pt-1 text-[11px] font-medium tracking-wide text-ink-faint">
                {t('railOpenIn')}
              </div>
            )}
            <OpenInList folders={folders} onPick={() => setOpen(false)} />
          </div>
        </>
      )}
    </div>
  );
}

function MenuItem({
  icon: Icon,
  label,
  onClick,
}: {
  icon: OpenerIconComponent;
  label: string;
  onClick: () => void;
}): JSX.Element {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-left text-[12.5px] text-ink transition hover:bg-bg-hover active:scale-[0.99]"
    >
      <Icon size={16} className="shrink-0" />
      <span className="min-w-0 flex-1 truncate">{label}</span>
    </button>
  );
}

