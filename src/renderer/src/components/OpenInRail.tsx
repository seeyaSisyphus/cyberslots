/**
 * OpenInRail / OpenInList — 「用外部程序打开」入口，复用主进程已就绪的
 * openIn(target, path)（VS Code / 文件管理器 / Git Bash / Terminal）。
 * 图标与目标清单的真源在 ./openTargetIcons（与文件预览菜单共用同一份，
 * 杜绝两处菜单图标各长一副样子）。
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

import { useRef, useState } from 'react';
import { ExternalLink, Folder } from 'lucide-react';

import type { OpenTarget } from '@shared/ipc';
import { pathBaseName } from '@shared/remote';
import { needsDetect, OPEN_TARGETS, type OpenerIconComponent } from './openTargetIcons';
import { useChatStore } from '../store/chatStore';
import { useT } from '../i18n';
import { useEscClose } from '../hooks/useEscClose';
import { Tip } from './Tip';
import PopoverSurface from './PopoverSurface';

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
  // airspace：菜单向左展开可能伸进 dock「网页」原生 view 区域；PopoverSurface
  // 只在矩形真实相交时登记 popover reason（airspace 统一契约）。Esc 仍由本组件负责。
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  useEscClose(open, () => setOpen(false));

  if (folders.length === 0) return null;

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
      <PopoverSurface
        open={open}
        anchorRef={btnRef}
        align="left-end"
        gap={6}
        z="z-20"
        backdropZ="z-10"
        animated={false}
        onDismiss={() => setOpen(false)}
        source="rail.openIn"
        className={`pop-in max-h-[70vh] overflow-y-auto rounded-2xl border border-line/70 bg-bg-input p-1.5 shadow-2xl ${
          isMulti ? 'min-w-[320px] max-w-[380px]' : 'min-w-48'
        }`}
      >
        {isMulti && (
          <div className="mb-1 border-b border-line/40 px-2.5 pb-1.5 pt-1 text-[11px] font-medium tracking-wide text-ink-faint">
            {t('railOpenIn')}
          </div>
        )}
        <OpenInList folders={folders} onPick={() => setOpen(false)} />
      </PopoverSurface>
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

