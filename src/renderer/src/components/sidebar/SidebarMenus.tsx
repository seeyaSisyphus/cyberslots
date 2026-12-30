/**
 * SidebarMenus — 侧栏三套弹出菜单：分组头「+」引擎选择（EnginePick，含 dsh 模式
 * 子菜单）、筛选菜单（FilterMenu）、设置齿轮（GearMenu）。
 * 从 `Sidebar.tsx` 拆出的叶子模块（契约 448 / 452），全部收敛到 `PopoverSurface`
 * 统一底座（契约 445）：裸 fixed 遮罩 + body portal 在侧栏归零，弹层外观统一
 * 契约 259 同心圆角（外框 `rounded-[18px] p-1.5` + 内项 `rounded-xl`）。
 *
 * **悬浮开合的两侧必须同一事件族（pointer / mouse 不可混用，实测踩坑）**：
 * 触发行的进入/离开与浮层的进入/离开若一边 mouse 一边 pointer，指针「一步跨进浮层」
 * 时浏览器先派发 pointer 事件（浮层 pointerenter → 置 hover）、**后**派发兼容 mouse
 * 事件（触发行 mouseleave → 清 hover），落定结果反而是「不在悬浮」→ 宽限计时器
 * 到期把浮层收掉，表现为「鼠标刚移入就没了」。本文件的悬浮子菜单（dsh 模式 /
 * 齿轮二级）两侧一律用 pointer 事件。
 */

import { useEffect, useRef, useState } from 'react';
import { Check, ChevronRight, Filter, Languages, Moon, Plus, Settings } from 'lucide-react';

import type { AppLanguage, AppSettings, EngineId } from '@shared/types';
import { ACP_MANIFEST } from '@shared/engines';
import type { WorktreeInspectResult } from '@shared/ipc';
import { dshPresetLabel, filterDshPresetsForContext } from '@shared/dshPresets';

import { DEFAULT_FILTER, useChatStore, type SidebarFilter } from '../../store/chatStore';
import { selectEnabledCustomAcpProfiles, useCustomAcpStore } from '../../store/customAcpStore';
import { writeUiPreference } from '../../store/uiPreferenceStore';
import { useLang, useT, type MsgKey } from '../../i18n';
import { rlog } from '../../log/logger';
import { useEscClose } from '../../hooks/useEscClose';
import { useMenuAnimation } from '../../hooks/useMenuAnimation';
import { EngineIcon, ENGINE_LABELS, PseudoWorkspaceBadge, useEngineOrder } from '../EngineIcon';
import { Tip } from '../Tip';
import WorktreeToggle from '../WorktreeToggle';
import PopoverSurface from '../PopoverSurface';

/** 快捷创建的附加选项。**模式必须能在此选出来**：dsh 的 agent preset 是会话身份
 *  （引擎在会话跑过首回合后即锁死 `agent-preset/locked`），漏传即把该入口建出的
 *  dsh 会话静默钉死在设置默认模式上（用户反馈：「project 里新建 dsh 对话没有选择
 *  模式的地方」）。非 dsh 引擎恒缺省 —— 主进程按 engineDefaults 回退。 */
export interface EnginePickOpts {
  worktree?: boolean;
  agentPreset?: string;
  customAcpEngineId?: string;
}

/** dsh 模式子菜单的悬浮宽限：进入 120ms 才弹出（防划过误触），离开 200ms 才收起
 *  （够指针跨过行与浮层之间那 4px 间隙）。 */
const DSH_SUBMENU_OPEN_DELAY = 120;
const DSH_SUBMENU_CLOSE_DELAY = 200;

/** 快捷创建的引擎选择 — 建会话时定引擎，避免进会话后切引擎走 forkToEngine 产生分支。
 *  列表顺序跟随设置 engineOrder。multiRootBadge = 目标是多目录工作区，
 *  无原生多根的引擎（opencode/kimi）行尾挂「非原生工作区」徽标。
 *  worktreeTarget（项目 cwd / 工作区 workspaceId）存在时弹层底部带「隔离
 *  worktree」开关行：打开菜单即重置为关并预查 git 可用性；勾选后点引擎
 *  创建请求带 worktree:{mode:'new'}。
 *  无目录目标（Chats 组 / 先选引擎后选目录的 Projects 组头）不传 target，
 *  开关行不显示。
 *  dsh 行展开为**模式子项**（每个子项 = 一次「以该模式建 dsh 会话」，与会话内
 *  切引擎下拉 Composer 同构）：模式是会话身份、事后改不了，故必须是可选入口而
 *  不是设置里的隐藏默认值。清单未就绪时回退为普通引擎行（不阻塞建会话）。 */
export function EnginePick({
  title,
  onPick,
  btnClass,
  iconSize,
  multiRootBadge,
  worktreeTarget,
  allowChatPreset = false,
  onOpenChange,
}: {
  title?: string;
  onPick: (engine: EngineId, opts?: EnginePickOpts) => void;
  btnClass: string;
  iconSize: number;
  multiRootBadge?: boolean;
  worktreeTarget?: { cwd?: string; workspaceId?: string };
  /** 仅纯聊天（Chats）快捷创建允许展示 DSH chat-only preset；项目/工作区默认 false。 */
  allowChatPreset?: boolean;
  /** 菜单开合通知父级组头（打开期锁定组头高亮与触发按钮可见）。 */
  onOpenChange?: (open: boolean) => void;
}): JSX.Element {
  const t = useT();
  const lang = useLang();
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const { menuOpen, leaving } = useMenuAnimation(open);
  const availability = useChatStore((s) => s.engineAvailability);
  const engineOrder = useEngineOrder();
  const customAcpSnapshot = useCustomAcpStore((s) => s.snapshot);
  const enabledCustomAcpProfiles = selectEnabledCustomAcpProfiles(customAcpSnapshot);
  const customAcpAnchor = customAcpSnapshot.groupAnchor.afterBuiltin;
  const anchorInOrder = Boolean(customAcpAnchor && engineOrder.includes(customAcpAnchor));
  // dsh 模式清单：悬浮子菜单的数据源（其余引擎不读）。
  const dshCatalog = useChatStore((s) => s.dshCatalog);
  const loadDshCatalog = useChatStore((s) => s.loadDshCatalog);
  // 「默认模式」真源 = settings.engineDefaults.dsh.agentPreset（空 = 由 dsh 侧 roster
  // 默认兜底）。它与主进程的回退链同源，故子菜单徽标就标在它上面。
  const dshConfiguredDefault = useChatStore((s) => s.settings?.engineDefaults?.dsh?.agentPreset ?? '');
  // 只有 dsh 真在可选引擎表里时才起子菜单（否则每次渲染都白算一遍）。
  const dshPresets = engineOrder.includes('dsh')
    ? filterDshPresetsForContext(dshCatalog?.presets, allowChatPreset)
    : [];
  const dshDefaultPresetId = dshPresets.some((p) => p.id === dshConfiguredDefault)
    ? dshConfiguredDefault
    // 配置值已失效/不在清单：主进程按 agent-preset/not-found 降级重建（= 引擎默认），
    // 故此刻真正生效的是 roster 默认项 —— 徽标跟实际一致，不跟着配置撒谎。
    : (dshPresets.find((p) => p.isDefault)?.id ?? '');
  // 模式子菜单：一级行只负责「用默认模式建会话」，悬浮 120ms 才浮出模式清单
  // （离开留 200ms 宽限，够指针跨过行与浮层之间那 4px 间隙）。
  const [dshSubmenu, setDshSubmenu] = useState(false);
  const [dshHover, setDshHover] = useState(false);
  const dshRowRef = useRef<HTMLButtonElement>(null);
  // 清单此前只有落地页/设置页会拉（本菜单原先不展示模式）——首次打开且清单未就绪
  // 时补拉一次，否则侧栏这条新建入口永远选不了模式。
  useEffect(() => {
    if (open && !dshCatalog && availability?.dsh) void loadDshCatalog();
  }, [open, dshCatalog, availability?.dsh, loadDshCatalog]);
  // 悬浮 → 延时弹出。`dshPresets.length` 在依赖里是有意的：补拉在途时清单迟到
  // （悬浮期间到达）也要能弹出，靠指针再动一次才出浮层会显得「第一次悬浮没反应」。
  useEffect(() => {
    if (!open || !dshHover || dshSubmenu || dshPresets.length === 0) return;
    const timer = setTimeout(() => setDshSubmenu(true), DSH_SUBMENU_OPEN_DELAY);
    return () => clearTimeout(timer);
  }, [open, dshHover, dshSubmenu, dshPresets.length]);
  // 指针既不在行上也不在浮层上 → 宽限后收起（宽限内回到任一侧，上面的 cleanup 撤销它）。
  useEffect(() => {
    if (dshHover || !dshSubmenu) return;
    const timer = setTimeout(() => setDshSubmenu(false), DSH_SUBMENU_CLOSE_DELAY);
    return () => clearTimeout(timer);
  }, [dshHover, dshSubmenu]);
  // 菜单一关，子菜单同帧消失（否则浮层留在屏上，还能点着建会话）。
  useEffect(() => {
    if (open) return;
    setDshHover(false);
    setDshSubmenu(false);
  }, [open]);
  const close = (): void => {
    setOpen(false);
    setDshHover(false);
    setDshSubmenu(false);
    onOpenChange?.(false);
  };
  useEscClose(menuOpen, close);
  // worktree 开关无状态：每次打开菜单重置为关；inspect 结果按 nonce 防陈旧回包。
  const [worktreeOn, setWorktreeOn] = useState(false);
  const [wtInspect, setWtInspect] = useState<WorktreeInspectResult | null>(null);
  const wtNonce = useRef(0);
  // 混合模式文案要算 git 目录数：项目 = 1；工作区 = 实体目录数。
  const wtFolderCount = useChatStore((s) =>
    worktreeTarget?.workspaceId
      ? (s.settings?.workspaces.find((w) => w.id === worktreeTarget.workspaceId)?.folders.length ?? 1)
      : 1,
  );
  const toggle = (): void => {
    if (!open) {
      setWorktreeOn(false);
      setWtInspect(null);
      if (worktreeTarget) {
        const nonce = ++wtNonce.current;
        window.cyberslots
          .worktreeInspect(worktreeTarget)
          .then((r) => {
            if (wtNonce.current === nonce) setWtInspect(r);
          })
          .catch((err) => {
            rlog.error('chat', 'worktreeInspect ipc failed', { ...worktreeTarget }, err);
            if (wtNonce.current === nonce) setWtInspect({ available: false, nonGitFolders: [] });
          });
      }
    }
    const next = !open;
    setOpen(next);
    onOpenChange?.(next);
  };
  const widthCls = worktreeTarget ? 'w-52' : multiRootBadge ? 'w-44' : 'w-36';
  return (
    <div className="relative shrink-0">
      <Tip content={title}>
        <button
          ref={btnRef}
          onClick={(e) => {
            e.stopPropagation();
            toggle();
          }}
          className={`${btnClass} ${open ? 'opacity-100 text-ink' : ''}`}
        >
          <Plus size={iconSize} />
        </button>
      </Tip>
      <PopoverSurface
        open={menuOpen}
        leaving={leaving}
        anchorRef={btnRef}
        align="bottom-end"
        gap={2}
        fitViewport
        z="z-20"
        backdropZ="z-10"
        onDismiss={close}
        source="sidebar.enginePick"
        className={`${widthCls} max-h-[70vh] overflow-y-auto rounded-[18px] border border-line/70 bg-bg-input p-1.5 shadow-xl`}
      >
        <MenuSection label={t('pickEngine')} />
        {(() => {
          const renderCustomAcpItems = (): JSX.Element | null => {
            if (enabledCustomAcpProfiles.length === 0) return null;
            return (
              <>
                {enabledCustomAcpProfiles.map((profile) => (
                  <button
                    key={`acp:${profile.id}`}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      setDshHover(false);
                      setDshSubmenu(false);
                      close();
                      onPick(ACP_MANIFEST.id, {
                        worktree: worktreeOn && wtInspect?.available === true,
                        customAcpEngineId: profile.id,
                      });
                    }}
                    className="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-ui text-ink transition hover:bg-bg-hover"
                  >
                    <EngineIcon engine={ACP_MANIFEST.id} customIcon={profile.icon} size={13} />
                    <span className="min-w-0 flex-1 truncate">{profile.label}</span>
                    {multiRootBadge && <PseudoWorkspaceBadge engine={ACP_MANIFEST.id} />}
                  </button>
                ))}
              </>
            );
          };
          return (
            <>
              {engineOrder.map((id) => {
                // 未安装置灰展示（可见不可选）；尚未探测（null）时不置灰。
                const unavailable = availability ? !availability[id] : false;
                // dsh 是唯一有「模式」的引擎：一级行与其它引擎同形（点它 = 用**默认模式**
                // 一步直达），悬浮才浮出模式子菜单 —— 常驻展开会把菜单撑长、把别家引擎挤下去。
                const hasDshSubmenu = id === 'dsh' && dshPresets.length > 0 && !unavailable;
                return (
                  <div key={id}>
                    <Tip content={unavailable ? t('engineNotDetectedTitle') : undefined}>
                      <button
                        ref={id === 'dsh' ? dshRowRef : undefined}
                        disabled={unavailable}
                        // 与浮层同一事件族（pointer）：混用会让「跨行进入浮层」的落定状态
                        // 变成「已离开」（pointerenter 先到、mouseleave 后到），见文件头说明。
                        onPointerEnter={hasDshSubmenu ? () => setDshHover(true) : undefined}
                        onPointerLeave={hasDshSubmenu ? () => setDshHover(false) : undefined}
                        onClick={(ev) => {
                          ev.stopPropagation();
                          setDshHover(false);
                          setDshSubmenu(false);
                          close();
                          // dsh 不带 agentPreset：主进程按 settings.engineDefaults.dsh.agentPreset
                          // → dsh 侧 roster 默认 回退（即子菜单里带「默认」徽标的那一项）。
                          onPick(id, {
                            worktree: worktreeOn && wtInspect?.available === true,
                          });
                        }}
                        className={`flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-ui transition ${unavailable ? 'cursor-not-allowed text-ink-faint opacity-40' : 'text-ink hover:bg-bg-hover'
                          }`}
                      >
                        <EngineIcon engine={id} size={13} />
                        <span className="min-w-0 flex-1 truncate">{ENGINE_LABELS[id]}</span>
                        {/* 有模式可选的行挂 Chevron：否则「悬浮还有下一级」纯靠碰运气。 */}
                        {hasDshSubmenu && <ChevronRight size={12} className="shrink-0 text-ink-faint" />}
                        {multiRootBadge && <PseudoWorkspaceBadge engine={id} />}
                      </button>
                    </Tip>
                    {anchorInOrder && id === customAcpAnchor && renderCustomAcpItems()}
                  </div>
                );
              })}
              {!anchorInOrder && renderCustomAcpItems()}
            </>
          );
        })()}
        {worktreeTarget && (
          <>
            <div className="mx-1.5 my-1 border-t border-line/60" />
            <div className="px-1.5 py-1">
              <WorktreeToggle
                checked={worktreeOn}
                onChange={setWorktreeOn}
                available={wtInspect?.available ?? false}
                checking={wtInspect === null}
                nonGitFolders={wtInspect?.nonGitFolders}
                totalFolders={wtFolderCount}
              />
            </div>
          </>
        )}
      </PopoverSurface>
      {/* dsh 模式子菜单（悬浮浮层）：向右外弹（锚定 dsh 行右缘），与菜单同为
          PopoverSurface —— 无裸 portal、无全屏遮罩（指针进浮层 = 仍在悬浮，
          离开走同一套 200ms 宽限）。点模式 = 以该模式建 dsh 会话
          （模式是会话身份，只能在这里/其它入口创建时定）。 */}
      <PopoverSurface
        open={dshSubmenu}
        anchorRef={dshRowRef}
        align="right-start"
        gap={4}
        z="z-30"
        animated={false}
        source="sidebar.enginePreset"
        className="w-48 max-h-[60vh] overflow-y-auto rounded-[18px] border border-line/70 bg-bg-input p-1.5 shadow-xl"
      >
        {/* -m-1.5 p-1.5：把悬浮命中区扩到面板内边距外沿，指针从行跨过 4px 间隙
            进入面板时不会先落在「无事件的内边距」上触发误收起。 */}
        <div className="-m-1.5 p-1.5" onPointerEnter={() => setDshHover(true)} onPointerLeave={() => setDshHover(false)}>
          <MenuSection label={t('agentPreset')} />
          {dshPresets.map((p) => (
            <button
              key={p.id}
              onClick={(ev) => {
                ev.stopPropagation();
                setDshHover(false);
                setDshSubmenu(false);
                close();
                onPick('dsh', {
                  worktree: worktreeOn && wtInspect?.available === true,
                  agentPreset: p.id,
                });
              }}
              className="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-ui text-ink transition hover:bg-bg-hover"
            >
              <span className="min-w-0 flex-1 truncate">{dshPresetLabel(p, lang)}</span>
              {/* 徽标 = 一级行那一步会走的模式（与主进程回退链同源）。 */}
              {p.id === dshDefaultPresetId && (
                <span className="shrink-0 rounded bg-accent/15 px-1.5 text-[10px] text-accent">
                  {t('defaultBadge')}
                </span>
              )}
            </button>
          ))}
        </div>
      </PopoverSurface>
    </div>
  );
}

// ------------------------------------------------------------ filter menu

export function FilterMenu(): JSX.Element {
  const t = useT();
  const filter = useChatStore((s) => s.filter);
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  useEscClose(open, () => setOpen(false));
  const { menuOpen, leaving } = useMenuAnimation(open);
  const dirty = JSON.stringify(filter) !== JSON.stringify(DEFAULT_FILTER);
  const didMountRef = useRef(false);
  const patch = (p: Partial<SidebarFilter>): void => useChatStore.setState({ filter: { ...filter, ...p } });
  // 「隐藏无对话分组」是长期视图偏好：跨启动记住（其余筛选仍按会话级临时条件）。
  useEffect(() => {
    writeUiPreference('sidebarHideEmptyGroups', filter.hideEmptyGroups, { preserveOnFailure: didMountRef.current });
    didMountRef.current = true;
  }, [filter.hideEmptyGroups]);

  const statusItems: Array<{ id: SidebarFilter['status']; label: string }> = [
    { id: 'all', label: t('all') },
    { id: 'running', label: t('statusRunning') },
    { id: 'awaiting', label: t('statusAwaiting') },
    { id: 'error', label: t('statusError') },
    { id: 'done', label: t('statusDone') },
  ];

  /** 「仅看待合流」开关：开启即拉汇总表（action 自 gate 防重复无所谓——
   *  这里只在开启沿触发）；数据刷新其余靠菜单打开 + 回合收尾挂钩。 */
  const togglePendingMerge = (): void => {
    const next = !filter.pendingMergeOnly;
    patch({ pendingMergeOnly: next });
    if (next) void useChatStore.getState().refreshWorktreePending();
  };

  return (
    <div className="relative flex">
      <Tip content={t('filter')}>
        <button
          ref={btnRef}
          onClick={() => {
            const opening = !open;
            setOpen(opening);
            // 菜单打开且筛选生效中 → 重拉一次保新鲜（覆盖外部 git 提交场景）。
            if (opening && filter.pendingMergeOnly) void useChatStore.getState().refreshWorktreePending();
          }}
          className={`rounded-md p-1 transition hover:bg-bg-hover ${dirty ? 'text-accent' : 'text-ink-faint hover:text-ink'}`}
        >
          <Filter size={14} />
        </button>
      </Tip>
      <PopoverSurface
        open={menuOpen}
        leaving={leaving}
        anchorRef={btnRef}
        align="bottom-end"
        z="z-50"
        backdropZ="z-40"
        onDismiss={() => setOpen(false)}
        source="sidebar.filterMenu"
        className="w-52 max-h-[calc(100vh-80px)] overflow-y-auto scroll-quiet rounded-[18px] border border-line/70 bg-bg-input p-1.5 shadow-xl"
      >
        <MenuSection label={t('sortBy')} />
        {/* 顺序 = 优先级：默认项「进行中优先」置顶（DEFAULT_FILTER.sort）。 */}
        <MenuCheck label={t('sortStatus')} checked={filter.sort === 'status'} onClick={() => patch({ sort: 'status' })} />
        <MenuCheck label={t('sortUpdated')} checked={filter.sort === 'updated'} onClick={() => patch({ sort: 'updated' })} />
        <MenuCheck label={t('sortCreated')} checked={filter.sort === 'created'} onClick={() => patch({ sort: 'created' })} />
        <MenuSection label={t('filterStatus')} />
        {statusItems.map((s) => (
          <MenuCheck key={s.id} label={s.label} checked={filter.status === s.id} onClick={() => patch({ status: s.id })} />
        ))}
        <MenuSection label={t('filterUnread')} />
        <MenuCheck label={t('unreadOnly')} checked={filter.unreadOnly} onClick={() => patch({ unreadOnly: !filter.unreadOnly })} />
        <MenuSection label={t('filterMerge')} />
        <MenuCheck label={t('pendingMergeOnly')} checked={filter.pendingMergeOnly} onClick={togglePendingMerge} />
        <MenuSection label={t('filterView')} />
        <MenuCheck label={t('hideEmptyGroups')} checked={filter.hideEmptyGroups} onClick={() => patch({ hideEmptyGroups: !filter.hideEmptyGroups })} />
        <div className="mx-1.5 my-1 border-t border-line/60" />
        <button
          onClick={() => {
            useChatStore.setState({ filter: DEFAULT_FILTER });
            setOpen(false);
          }}
          className="block w-full rounded-xl px-2.5 py-1.5 text-left text-ui text-ink-soft transition hover:bg-bg-hover"
        >
          {t('reset')}
        </button>
      </PopoverSurface>
    </div>
  );
}

function MenuSection({ label }: { label: string }): JSX.Element {
  return <div className="px-2.5 pb-0.5 pt-2 text-[10.5px] font-semibold uppercase tracking-wider text-ink-faint">{label}</div>;
}

function MenuCheck({ label, checked, onClick }: { label: string; checked: boolean; onClick: () => void }): JSX.Element {
  return (
    <button onClick={onClick} className="flex w-full items-center justify-between rounded-xl px-2.5 py-1.5 text-left text-ui transition hover:bg-bg-hover">
      <span className={checked ? 'font-medium text-ink' : 'text-ink-soft'}>{label}</span>
      {checked && <Check size={13} className="text-accent" />}
    </button>
  );
}

// -------------------------------------------------------------- gear menu

const MODE_ITEMS: Array<{ id: AppSettings['themeMode']; key: MsgKey }> = [
  { id: 'light', key: 'modeLight' },
  { id: 'white', key: 'modeWhite' },
  { id: 'dark', key: 'modeDark' },
  { id: 'system', key: 'modeSystem' },
];

const LANG_ITEMS: Array<{ id: AppLanguage; key: MsgKey }> = [
  { id: 'zh', key: 'langZh' },
  { id: 'en', key: 'langEn' },
];

export function GearMenu(): JSX.Element {
  const t = useT();
  const settings = useChatStore((s) => s.settings);
  const saveSettings = useChatStore((s) => s.saveSettings);
  // 兼容性审计有条目 → 齿轮上小黄点（不打断的诊断入口，详情在设置→引擎对应子页）。
  const hasCompatIssues = useChatStore((s) =>
    Object.values(s.compatAudit?.engines ?? {}).some((list) => (list?.length ?? 0) > 0),
  );
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  useEscClose(open, () => setOpen(false));
  const { menuOpen, leaving } = useMenuAnimation(open);

  return (
    <div className="relative shrink-0">
      <Tip content={hasCompatIssues ? `${t('settings')}${t('compatNewEntries')}` : t('settings')} side="bottom">
        <button
          ref={btnRef}
          onClick={() => setOpen(!open)}
          className="relative rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
        >
          <Settings size={15} />
          {hasCompatIssues && <span className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-warn" />}
        </button>
      </Tip>
      <PopoverSurface
        open={menuOpen}
        leaving={leaving}
        anchorRef={btnRef}
        align="top-end"
        gap={6}
        z="z-20"
        backdropZ="z-10"
        onDismiss={() => setOpen(false)}
        source="sidebar.gearMenu"
        className="w-44 rounded-[18px] border border-line/70 bg-bg-input p-1.5 shadow-xl"
      >
        <SubMenu icon={<Languages size={13} />} label={t('language')}>
          {LANG_ITEMS.map((l) => (
            <MenuCheck
              key={l.id}
              label={t(l.key)}
              checked={settings?.language === l.id}
              onClick={() => void saveSettings({ language: l.id })}
            />
          ))}
        </SubMenu>
        <SubMenu icon={<Moon size={13} />} label={t('theme')} align="bottom">
          {MODE_ITEMS.map((m) => (
            <MenuCheck
              key={m.id}
              label={t(m.key)}
              checked={settings?.themeMode === m.id}
              onClick={() => void saveSettings({ themeMode: m.id })}
            />
          ))}
        </SubMenu>
        <div className="mx-1.5 my-1 border-t border-line/60" />
        <button
          onClick={() => {
            setOpen(false);
            useChatStore.getState().openSettings();
          }}
          className="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-ui text-ink transition hover:bg-bg-hover"
        >
          <Settings size={13} /> {t('settings')}
        </button>
      </PopoverSurface>
    </div>
  );
}

/** 悬停展开、向右飞出的下级子菜单；带短暂关闭延迟，斜向移动不闪关。
 *  **二级菜单同样是 `PopoverSurface`**（契约 445 收口）：原先它只是主菜单内部的
 *  `absolute left-full` 浮层，airspace 只测外层矩形 —— 子菜单向右伸进原生
 * `WebContentsView` 区域时不会被登记避让，会被网页盖住。迁到原语后每个浮层各自
 * 按真实矩形相交判定；`right-start/right-end` 分别对齐触发行顶边/底边。 */
function SubMenu({ icon, label, align = 'top', children }: {
  icon: React.ReactNode;
  label: string;
  align?: 'top' | 'bottom';
  children: React.ReactNode;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const show = (): void => {
    window.clearTimeout(timer.current);
    setOpen(true);
  };
  const hide = (): void => {
    timer.current = window.setTimeout(() => setOpen(false), 150);
  };

  return (
    // 与浮层同一事件族（pointer）：混用会让「跨行进入浮层」的落定状态变成
    // 「已离开」（pointerenter 先到、mouseleave 后到），见文件头说明。
    <div className="relative" onPointerEnter={show} onPointerLeave={hide}>
      <button
        ref={btnRef}
        onClick={() => setOpen(!open)}
        className={`flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-ui text-ink transition hover:bg-bg-hover ${open ? 'bg-bg-hover' : ''}`}
      >
        {icon}
        <span className="flex-1">{label}</span>
        <ChevronRight size={13} className="text-ink-faint" />
      </button>
      <PopoverSurface
        open={open}
        anchorRef={btnRef}
        align={align === 'top' ? 'right-start' : 'right-end'}
        gap={4}
        z="z-30"
        animated={false}
        source="sidebar.gearSubmenu"
        className="w-36 rounded-[18px] border border-line/70 bg-bg-input p-1.5 shadow-xl"
      >
        {/* -m-1.5 p-1.5：把悬浮命中区扩到面板内边距外沿，指针跨过间隙进入面板时
            不会先落在无事件的内边距上而误收起。 */}
        <div className="-m-1.5 p-1.5" onPointerEnter={show} onPointerLeave={hide}>
          {children}
        </div>
      </PopoverSurface>
    </div>
  );
}
