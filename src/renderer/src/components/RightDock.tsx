/**
 * RightDock — 右侧统一辅助面板（按 tab 化设计）：
 * 文件/变更/Agents（work 会话固定 tab）与多个终端、多个 sidechat、
 * plan 预览并列为同级 tab；"+" 菜单可选工作区任一文件夹新开终端
 * （多根 workspace 每个 root 一项，默认 primary），或新开 sidechat。
 * sidechat 的只读说明不常驻，悬浮其 tab 时以 tooltip 展示。
 *
 * tab 数量不设上限：tab 栏用 w-0 min-w-full 避免撑宽 dock（dock 宽度
 * 始终由内容面板决定），装不下时栏内横向滚动 + 「全部标签页」下拉兜底；
 * dock 左缘拖拽把手调整所有 tab 全局统一的面板宽度（全部 tab 共用一份
 * 宽度，切换 tab 不跳宽、拖拽后所有 tab 处处生效）。
 */

import { memo, useEffect, useRef, useState } from 'react';
import { Bot, ChevronDown, FileDiff, FolderTree, Globe, MessagesSquare, Monitor, NotebookText, Plus, Search, SquareTerminal, X } from 'lucide-react';

import type { SessionMeta } from '@shared/types';
import { useChatStore, type TerminalTab } from '../store/chatStore';
import { useSidebarLayoutStore } from '../store/sidebarLayoutStore';
import { useWebAcceptStore } from '../store/webAcceptStore';
import { useT } from '../i18n';
import { activeFirstRoots, sessionWorkspaceRoots } from '../workspaceContext';
import { useMenuAnimation } from '../hooks/useMenuAnimation';
import { useEdgeFade } from '../hooks/useEdgeFade';
import PopoverSurface from './PopoverSurface';
import WorkspacePanel, { type PanelTab } from './workspace/WorkspacePanel';
import { useChangedFiles } from './workspace/useChangedFiles';
import SearchPanel from './workspace/SearchPanel';
import SideChatPanel from './SideChatPanel';
import TerminalPanel from './TerminalPanel';
import PlanDocPanel from './PlanDocPanel';
import BrowserPanel from './BrowserPanel';
import ComputerPanel from './ComputerPanel';
import WebBrowserPanel from './WebBrowserPanel';
import { BrandHero, BrandSpinner } from './brand';
import { Tip } from './Tip';
import { EdgeFade } from './FadeScroll';
import {
  PANEL_DEF,
  clampNormalPanelWidth,
  focusMaxPanelWidth,
  resolveDraggedPanelWidth,
  resolvePersistedPanelWidthOnDragEnd,
  resolveRestoredPanelWidthOnFocusExit,
} from './rightDockWidth';

/** tab id 约定：固定 tab 用字面量；动态 tab 用 `term:<id>` / `side:<会话id>`。 */
export const TERM_PREFIX = 'term:';
export const SIDE_PREFIX = 'side:';
/** sidechat fork 进行中的占位 tab id（乐观先开面板，fork 完成后替换）。 */
export const SIDE_PENDING = `${SIDE_PREFIX}pending`;

/** 放大模式进入前宽度（模块级，跨 RightDock 卸载/重建仍能恢复）。 */
let dockFocusRestoreWidth: number | null = null;

/** 面板宽度动态钳制：正常模式受 PANEL_MAX（1140）与「窗口宽 - 420」双重上限。 */
const clampPanelWidth = (w: number): number => clampNormalPanelWidth(w, window.innerWidth);


interface Props {
  sessionId: string;
  meta: SessionMeta;
  activeTab: string;
  terms: TerminalTab[];
  sidechatIds: string[];
  /** sidechat fork 进行中 — 展示占位 tab + loading 面板。 */
  pendingSidechat?: boolean;
  /** plan 预览文本；有值时展示 plan tab。 */
  planText?: string;
  /** 分支 fork 进行中 — 禁用"+"里的新建 sidechat。 */
  creating: boolean;
  onSelectTab: (tab: string) => void;
  onCloseTab: (tab: string) => void;
  onAddTerminal: (cwd: string) => void;
  onAddSidechat: () => void;
}

/** tab 元数据 — 滚动条里的 tab 与「全部标签页」下拉共用一份。 */
interface TabDesc {
  id: string;
  icon: React.ReactNode;
  label: string;
  title?: React.ReactNode;
  closable?: boolean;
}

const basename = (p: string): string => p.split(/[\\/]/).filter(Boolean).pop() ?? p;

/** tab 条两端渐隐宽度（px）— 与 FadeScroll x 轴遮罩 w-4 保持一致。 */
const STRIP_FADE = 16;

function RightDock({
  sessionId,
  meta,
  activeTab,
  terms,
  sidechatIds,
  pendingSidechat,
  planText,
  creating,
  onSelectTab,
  onCloseTab,
  onAddTerminal,
  onAddSidechat,
}: Props): JSX.Element {
  const t = useT();
  const isWork = meta.chatMode === 'work';
  // "+"菜单的终端目录候选 / 文件树多根：优先会话级 workspaceRoots 快照
  // （旧数据回退工作区实体定义）；active cwd 在终端候选里置首。
  const workspace = useChatStore((s) => s.settings?.workspaces.find((w) => w.id === meta.workspaceId));
  const sessionRoots = isWork ? sessionWorkspaceRoots(meta, workspace) : [];
  // browser use 开关：关时浏览器 tab 不进入 tab 栏（UI 入口按开关显隐）。
  const browserUse = useChatStore((s) => s.settings?.browserUse.enabled ?? false);
  // computer use 开关：同 browser — 关时电脑 tab 不进入 tab 栏。
  const computerUse = useChatStore((s) => s.settings?.computerUse ?? false);
  const termFolders = isWork ? activeFirstRoots(meta, workspace) : [];
  // 两个下拉（「+」新终端菜单 / 全部标签页）从 tab 条向下展开，可能伸进
  // 「网页」tab 的原生 WebContentsView 区域 —— PopoverSurface 只在自身矩形
  // 与 dock 占位真实相交时才登记 airspace reason（airspace 统一契约）。
  const [menuOpen, setMenuOpen] = useState(false);
  const [listOpen, setListOpen] = useState(false);
  const { menuOpen: menuShown, leaving: menuLeaving } = useMenuAnimation(menuOpen);
  const { menuOpen: listShown, leaving: listLeaving } = useMenuAnimation(listOpen);
  // 关闭中的 tab id 集合：先播 tab-out 离场动画（160ms），动画结束后才真正
  // 从父状态移除 —— 与 CSS tab-out 时长同步（MENU_SWAP_MS 同款延迟卸载）。
  const [closingTabs, setClosingTabs] = useState<Set<string>>(new Set());
  const closingTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const requestCloseTab = (id: string): void => {
    if (closingTabs.has(id)) return;
    setClosingTabs((prev) => new Set(prev).add(id));
    closingTimers.current.set(
      id,
      setTimeout(() => {
        closingTimers.current.delete(id);
        setClosingTabs((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
        onCloseTab(id);
      }, 160),
    );
  };
  useEffect(() => () => {
    for (const timer of closingTimers.current.values()) clearTimeout(timer);
    closingTimers.current.clear();
  }, []);
  // 下拉锚点：按钮 ref + fixed 定位 + portal 到 body ——
  // ① absolute 会被 DockReveal 的 overflow 裁剪链切掉（窄窗口下 dock 盒子
  //    比菜单窄，菜单只剩右半截，实测踩坑）；fixed 的包含块本是视口，不受
  //    祖先 overflow 影响；
  // ② 但 ChatView 根常驻 view-enter 类（will-change: transform），fixed
  //    包含块退化为该视图根而非视口，按视口坐标定位的菜单会整体偏移
  //    （实测：菜单飘到按钮左下方，偏移量 = 侧栏宽 + 标题栏高）——portal
  //    到 body 后祖先链干净，fixed 重新以视口为包含块（同 DotMenu 模式）。
  const menuBtnRef = useRef<HTMLButtonElement>(null);
  const listBtnRef = useRef<HTMLButtonElement>(null);

  // 变更数据提升到此处：tab 徽标与内容面板共用一份（避免双拉取）。
  // 刷新 nonce 存 chatStore（changesRefreshTick）：接受/回退触发后
  // 本实例与 Composer 变更栏的 useChangedFiles 同步重取；同时经 props
  // 透传给 DiffView/FilePreview 作磁盘重读信号。
  const changesNonce = useChatStore((s) => s.changesRefreshTick[sessionId] ?? 0);
  const { entries: changes, loading: changesLoading } = useChangedFiles(sessionId);
  // tab 徽标只统计待接受文件；已接受文件保留在面板内展示，不再增加待办角标。
  const pendingChanges = changes.filter((c) => c.status !== 'accepted').length;
  // 验收闭环引导标记（§5.6：批注批次转待验收时 changes tab 出计数，不强制自动切 tab）。
  const acceptPending = useWebAcceptStore((s) => (s.batches[sessionId] ?? []).filter((b) => b.pending).length);

  const isPanelTab = activeTab === 'files' || activeTab === 'changes';

  // 面板宽度状态（所有 tab 统一）：拖动中直接改 state（无过渡），松手写穿 settings。
  const [panelWidth, setPanelWidth] = useState<number>(() =>
    clampPanelWidth(useChatStore.getState().settings?.panelDefaultWidth ?? PANEL_DEF));
  const drag = useRef<{ startX: number; startW: number } | null>(null);
  // WorkspacePanel 的树宽就是面板宽度：打开文件预览/diff 时只在其内部收窄
  // 文件树/变更清单，面板总宽始终不变；宽度不够时详情变小，由用户自行拖宽面板。

  // 网页调试模式（chatStore.dockFocus）：进入时记住当前面板宽度并拉到「窗口宽 - 420」，
  // 退出时按记忆恢复；settings 里的用户宽度全程不动。
  // 放大期间用户手动展开侧栏时，必须把侧栏实际宽度从可用宽度里扣掉：否则 panel 仍按
  // 侧栏收起时的宽布局，DockReveal 只能裁边，面板看起来像被对话区盖住。
  const dockFocus = useChatStore((s) => s.dockFocus);
  const sidebarCollapsed = useChatStore((s) => s.sidebarCollapsed);
  const sidebarWidth = useSidebarLayoutStore((s) => s.sidebarWidth);
  const panelWidthRef = useRef(panelWidth);
  panelWidthRef.current = panelWidth;

  // 设置页改 panelDefaultWidth → 面板实时跟随（拖拽写穿后回流同值即 no-op）。
  // dockFocus（网页调试放大）期间跳过：该模式临时拉宽，退出走 dockFocusRestoreWidth 恢复。
  const settingsPanelWidth = useChatStore((s) => s.settings?.panelDefaultWidth);
  useEffect(() => {
    if (dockFocus) return;
    if (settingsPanelWidth !== undefined) setPanelWidth(clampPanelWidth(settingsPanelWidth));
  }, [settingsPanelWidth, dockFocus]);

  useEffect(() => {
    if (!dockFocus) {
      const restored = resolveRestoredPanelWidthOnFocusExit(dockFocusRestoreWidth, window.innerWidth);
      if (restored !== undefined) {
        setPanelWidth(restored);
        dockFocusRestoreWidth = null;
      }
      return;
    }
    const applyFocusWidth = (): void => {
      // 进入放大前只记一次原始宽度；侧栏展开/窗口 resize 都不得覆盖它。
      if (dockFocusRestoreWidth === null) dockFocusRestoreWidth = panelWidthRef.current;
      // 420 = 中间对话区保底 340 + 右 rail/margin；侧栏展开时再让出其当前宽度
      // （可拖拽调宽 224~420，硬编码 256 会在扩宽后把对话区挤没）。
      const sidebar = sidebarCollapsed ? 0 : sidebarWidth;
      setPanelWidth(focusMaxPanelWidth(window.innerWidth, sidebar));
    };
    applyFocusWidth();
    window.addEventListener('resize', applyFocusWidth);
    return () => window.removeEventListener('resize', applyFocusWidth);
  }, [dockFocus, sidebarCollapsed, sidebarWidth]);

  // tab 描述集中生成（顺序 = 展示顺序）。
  const tabs: TabDesc[] = [];
  if (isWork) {
    tabs.push(
      { id: 'files', icon: <FolderTree size={13} />, label: t('tabFiles') },
      { id: 'changes', icon: <FileDiff size={13} />, label: `${t('tabChanges')}${pendingChanges > 0 ? ` ${pendingChanges}` : ''}${acceptPending > 0 ? ` · ${t('webAcceptBadge', { n: acceptPending })}` : ''}` },
      // 顺序与 ChatView allTabs 一致（files / changes / search → 终端…）：关 tab
      // 邻居回退与「全部标签页」下拉共用这份顺序。
      { id: 'search', icon: <Search size={13} />, label: t('tabSearch') },
    );
  }
  for (const tm of terms) {
    tabs.push({ id: `${TERM_PREFIX}${tm.id}`, icon: <SquareTerminal size={13} />, label: basename(tm.cwd), title: tm.cwd, closable: true });
  }
  sidechatIds.forEach((sid, i) => {
    const branchMeta = useChatStore.getState().sessions.find((m) => m.id === sid);
    const anchor = branchMeta?.forkAnchorText;
    const hint = t('sidechatHint');
    const tip: React.ReactNode = anchor
      ? <><div>{hint}</div><div className="mt-1">⑂ {anchor.length > 40 ? anchor.slice(0, 40) + '…' : anchor}</div></>
      : hint;
    tabs.push({
      id: `${SIDE_PREFIX}${sid}`,
      icon: <MessagesSquare size={13} />,
      label: sidechatIds.length > 1 ? `${t('sidechatTab')} ${i + 1}` : t('sidechatTab'),
      title: tip,
      closable: true,
    });
  });
  if (pendingSidechat) {
    tabs.push({ id: SIDE_PENDING, icon: <BrandSpinner size={13} className="text-accent" />, label: t('sidechatTab'), title: t('sidechatHint') });
  }
  if (planText !== undefined) {
    tabs.push({ id: 'plan', icon: <NotebookText size={13} />, label: t('planDocTitle'), closable: true });
  }
  // AI 工具组：内置浏览器（网页）置首，受管浏览器 / 电脑按开关显隐。
  // （与 ChatView 的 allTabs 顺序一致 — activeTab 回退/邻居选择共用这份顺序。）
  tabs.push({ id: 'web', icon: <Globe size={13} />, label: t('tabWeb') });
  if (browserUse) {
    tabs.push({ id: 'browser', icon: <Bot size={13} />, label: t('tabBrowser') });
  }
  if (computerUse) {
    tabs.push({ id: 'computer', icon: <Monitor size={13} />, label: t('tabComputer') });
  }

  // tab 溢出检测与两端渐隐统一走 useEdgeFade：装不下时露出「全部标签页」
  // 下拉兜底，哪侧还有被截断的 tab 就在哪侧淡出，消硬切残影。
  const stripFade = useEdgeFade<HTMLDivElement>('x');
  const stripRef = stripFade.ref;
  const overflowing = stripFade.overflowing;
  // 鼠标悬浮 tab 条滚轮 → 纵向滚轮转横向滚动（VS Code 同款交互）。
  // 原生监听 passive:false 才能 preventDefault —— 不拦截的话纵向滚动会
  // 穿透到下层内容（终端缓冲区等）；纯横向 deltaY=0 的触摸板滚动放行原生。
  useEffect(() => {
    const el = stripRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent): void => {
      if (e.deltaY === 0) return;
      if (el.scrollWidth <= el.clientWidth + 1) return; // 未溢出不拦，放行默认
      e.preventDefault();
      el.scrollLeft += e.deltaY;
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  return (
    <div className="relative flex min-h-0 shrink-0 flex-col border-x border-line bg-bg">
      {/* 左缘拖拽把手 — 始终控制全局面板宽度（所有 tab 共享） */}
      <div
        onPointerDown={(e) => {
          drag.current = { startX: e.clientX, startW: panelWidth };
          (e.target as HTMLElement).setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          const d = drag.current;
          if (!d) return;
          const raw = d.startW + (d.startX - e.clientX);
          setPanelWidth(
            resolveDraggedPanelWidth(
              raw,
              dockFocus,
              window.innerWidth,
              sidebarCollapsed ? 0 : sidebarWidth,
            ),
          );
        }}
        onPointerUp={() => {
          drag.current = null;
          const persisted = resolvePersistedPanelWidthOnDragEnd(
            panelWidthRef.current,
            dockFocus,
            window.innerWidth,
          );
          if (persisted === undefined) return;
          void useChatStore.getState().saveSettings({ panelDefaultWidth: persisted });
        }}
        className="absolute inset-y-0 left-0 z-30 w-1 cursor-col-resize touch-none transition-colors duration-150 hover:bg-accent/40 active:bg-accent/60"
      />

      {/* 统一 tab 栏 — w-0 min-w-full：不参与撑宽 dock，超宽时栏内横向滚动；
          「全部标签页」与 "+" 固定右侧不随滚动走。
          h-12 与左侧会话头部（ChatView header）同高：tab 文字/按钮中线
          与对话标题、执行中指示同落 y=24，栏内不再自设 py（父级 items-center 居中） */}
      <div className="flex h-12 w-0 min-w-full shrink-0 items-center border-b border-line">
        <div className="relative flex min-w-0 flex-1 items-center">
          <div
            ref={stripRef}
            className="no-scrollbar flex min-w-0 flex-1 items-center gap-1 overflow-x-auto px-2"
          >
            {tabs.map((tb) => (
            <DockTab
              key={tb.id}
              active={activeTab === tb.id}
              closing={closingTabs.has(tb.id)}
              icon={tb.icon}
              label={tb.label}
              title={tb.title}
              onClick={() => onSelectTab(tb.id)}
              onClose={tb.closable ? () => requestCloseTab(tb.id) : undefined}
            />
            ))}
          </div>
          {/* tab 溢出渐隐：覆盖式渐变，不再 mask 整个 tab 条（mask 会让
              tab 小字失去 ClearType，表现为右侧顶部文字发虚）。 */}
          <EdgeFade axis="x" from="main" start={stripFade.start} end={stripFade.end} />
        </div>

        <div className="flex shrink-0 items-center gap-0.5 pr-2">
          {/* 溢出兜底：列出全部 tab（含滚出视野的），一眼定位并跳转 */}
          {overflowing && (
            <div className="relative">
              <Tip content={t('dockAllTabs')}>
              <button
                ref={listBtnRef}
                onClick={() => setListOpen(!listOpen)}
                className="flex h-6 w-6 items-center justify-center rounded-md text-ink-soft transition hover:bg-bg-hover hover:text-ink"
              >
                <ChevronDown size={14} />
              </button>
              </Tip>
              <PopoverSurface
                open={listShown}
                leaving={listLeaving}
                anchorRef={listBtnRef}
                align="bottom-end"
                z="z-20"
                backdropZ="z-10"
                onDismiss={() => setListOpen(false)}
                source="dock.allTabs"
                className="max-h-80 min-w-44 overflow-y-auto rounded-lg border border-line bg-bg-input py-1 shadow-lg"
              >
                    {tabs.map((tb) => (
                      <div
                        key={tb.id}
                        className={`group flex items-center gap-1 pr-1.5 transition hover:bg-bg-hover ${activeTab === tb.id ? 'text-accent' : 'text-ink'}`}
                      >
                        <Tip content={tb.title}>
                        <button
                          onClick={() => {
                            setListOpen(false);
                            onSelectTab(tb.id);
                          }}
                          className="flex min-w-0 flex-1 items-center gap-2 py-1.5 pl-2.5 text-left text-[12px]"
                        >
                          <span className="shrink-0">{tb.icon}</span>
                          <span className={`min-w-0 truncate ${activeTab === tb.id ? 'font-medium' : ''}`}>{tb.label}</span>
                        </button>
                        </Tip>
                        {tb.closable && (
                          <Tip content={t('closeTab')}>
                          <button
                            onClick={() => requestCloseTab(tb.id)}
                            className="shrink-0 rounded p-0.5 text-transparent transition hover:bg-bg-active hover:text-ink group-hover:text-ink-faint"
                          >
                            <X size={11} />
                          </button>
                          </Tip>
                        )}
                      </div>
                    ))}
              </PopoverSurface>
            </div>
          )}

          {/* "+"：按文件夹新开终端 / 新开 sidechat（codex 的 New tab 菜单） */}
          <div className="relative">
            <Tip content={t('dockAddTab')}>
            <button
              ref={menuBtnRef}
              onClick={() => setMenuOpen(!menuOpen)}
              className="flex h-6 w-6 items-center justify-center rounded-md text-ink-soft transition hover:bg-bg-hover hover:text-ink"
            >
              <Plus size={15} strokeWidth={2.25} />
            </button>
            </Tip>
            <PopoverSurface
              open={menuShown}
              leaving={menuLeaving}
              anchorRef={menuBtnRef}
              align="bottom-end"
              z="z-20"
              backdropZ="z-10"
              onDismiss={() => setMenuOpen(false)}
              source="dock.addTab"
              className="min-w-52 rounded-lg border border-line bg-bg-input py-1 shadow-lg"
            >
                  {termFolders.map((f, i) => (
                    <Tip key={f} content={f}>
                    <button
                      onClick={() => {
                        setMenuOpen(false);
                        onAddTerminal(f);
                      }}
                      className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[12px] text-ink transition hover:bg-bg-hover"
                    >
                      <SquareTerminal size={13} className="shrink-0 text-ink-soft" />
                      <span className="min-w-0 flex-1 truncate">
                        {t('dockNewTerminal')} · {basename(f)}
                      </span>
                      {i === 0 && termFolders.length > 1 && (
                        <span className="shrink-0 rounded border border-line px-1 text-[9.5px] text-ink-faint">{t('primaryFolder')}</span>
                      )}
                    </button>
                    </Tip>
                  ))}
                  {termFolders.length > 0 && <div className="mx-2 my-1 h-px bg-line" />}
                  <Tip content={t('sidechatHint')}>
                  <button
                    disabled={creating}
                    onClick={() => {
                      setMenuOpen(false);
                      onAddSidechat();
                    }}
                    className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[12px] text-ink transition hover:bg-bg-hover disabled:opacity-40"
                  >
                    <MessagesSquare size={13} className="shrink-0 text-ink-soft" />
                    {t('dockNewSidechat')}
                  </button>
                  </Tip>
            </PopoverSurface>
          </div>
        </div>
      </div>

      {/* 内容区：workspace 三 tab 共用一个面板；终端全部挂载（hidden 保活缓冲） */}
      <div className="flex min-h-0 flex-1">
        {isPanelTab && isWork && (
          <WorkspacePanel
            sessionId={sessionId}
            roots={sessionRoots.length ? sessionRoots : [meta.cwd]}
            activeRoot={meta.cwd}
            tab={activeTab as PanelTab}
            treeWidth={panelWidth}
            changes={changes}
            changesLoading={changesLoading}
            changesNonce={changesNonce}
            onRefreshChanges={() => useChatStore.getState().refreshSessionChanges(sessionId)}
            onAddTerminal={onAddTerminal}
          />
        )}
        {isWork && (
          <SearchPanel
            sessionId={sessionId}
            roots={sessionRoots.length ? sessionRoots : [meta.cwd]}
            width={panelWidth}
            hidden={activeTab !== 'search'}
          />
        )}
        {terms.map((tm) => (
          <TerminalPanel key={tm.id} termId={tm.id} cwd={tm.cwd} width={panelWidth} hidden={activeTab !== `${TERM_PREFIX}${tm.id}`} sessionId={sessionId} />
        ))}
        {activeTab.startsWith(SIDE_PREFIX) && sidechatIds.includes(activeTab.slice(SIDE_PREFIX.length)) && (
          <SideChatPanel key={activeTab} sessionId={activeTab.slice(SIDE_PREFIX.length)} width={panelWidth} />
        )}
        {activeTab === SIDE_PENDING && pendingSidechat && (
          // 宽度对齐真实 sidechat 面板，fork 完成替换时不跳动；面板级等待按规范用 BrandHero
          <div className="panel-in flex shrink-0 flex-col items-center justify-center gap-2.5 text-ink-faint" style={{ width: panelWidth }}>
            <BrandHero size={48} />
            <span className="text-[12.5px]">{t('sidechatPending')}</span>
          </div>
        )}
        {activeTab === 'plan' && planText !== undefined && (
          <PlanDocPanel sessionId={sessionId} text={planText} width={panelWidth} onClose={() => onCloseTab('plan')} />
        )}
        {activeTab === 'browser' && browserUse && <BrowserPanel width={panelWidth} />}
        {activeTab === 'web' && <WebBrowserPanel sessionId={sessionId} meta={meta} width={panelWidth} />}
        {activeTab === 'computer' && computerUse && <ComputerPanel width={panelWidth} />}
      </div>
    </div>
  );
}

export default memo(RightDock);

function DockTab({
  active,
  closing = false,
  icon,
  label,
  title,
  onClick,
  onClose,
}: {
  active: boolean;
  closing?: boolean;
  icon: React.ReactNode;
  label: string;
  title?: React.ReactNode;
  onClick: () => void;
  onClose?: () => void;
}): JSX.Element {
  const t = useT();
  const ref = useRef<HTMLButtonElement>(null);
  // 激活时滚入视野 — tab 多时切换/新建不至于"失踪"在滚动区外。
  // 手动只滚 tab 条自身：不用 scrollIntoView —— 它会连带滚动所有可滚祖先，
  // 窄窗口下曾把 App 的 overflow 主容器横向滚出「面板可见但点击全部
  // 落空」的错位死态（hit-test 与渲染不同步，实测踩坑）。
  useEffect(() => {
    const el = ref.current;
    const strip = el?.parentElement; // tabs 是 stripRef 容器的直接子元素
    if (!active || !el || !strip) return;
    const align = (): void => {
      // 按内容盒对齐并避开两端渐隐区（STRIP_FADE），不让激活 tab 被淡出
      const cs = getComputedStyle(strip);
      const sr = strip.getBoundingClientRect();
      const tr = el.getBoundingClientRect();
      const left = sr.left + parseFloat(cs.paddingLeft) + STRIP_FADE;
      const right = sr.right - parseFloat(cs.paddingRight) - STRIP_FADE;
      if (tr.left < left) strip.scrollLeft += tr.left - left;
      else if (tr.right > right) strip.scrollLeft += tr.right - right;
    };
    align();
    // 「全部标签页」钮随溢出态迟一帧才出现，会挤窄 tab 条把刚对齐的
    // 激活 tab 右缘截掉一角 —— 激活期间监听条宽变化持续复位对齐。
    const ro = new ResizeObserver(align);
    ro.observe(strip);
    return () => ro.disconnect();
  }, [active]);
  return (
    <Tip content={title}>
    <button
      ref={ref}
      onClick={onClick}
      // 新增 tab 滑入（tab-in，挂载即播）；关闭中播 tab-out 反向滑出
      // （RightDock 延迟 160ms 卸载，与动画时长同步）。
      className={`group flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1 text-ui ${closing ? 'tab-out' : 'tab-in'} ${active ? 'bg-bg-active font-medium text-ink' : 'text-ink-soft hover:bg-bg-hover'
        }`}
    >
      {icon}
      <span className="max-w-28 truncate">{label}</span>
      {onClose && (
        <Tip content={t('closeTab')}>
        <span
          role="button"
          onClick={(e) => {
            e.stopPropagation();
            onClose();
          }}
          className={`-mr-1 rounded p-0.5 transition hover:bg-bg-hover hover:text-ink ${active ? 'text-ink-faint' : 'text-transparent group-hover:text-ink-faint'
            }`}
        >
          <X size={11} />
        </span>
        </Tip>
      )}
    </button>
    </Tip>
  );
}
