/**
 * 会话页面桶类型（契约 448 叶子下沉）：`PageRef` / `BuiltinPageMeta` 原先定义在
 * `BrowserService.ts`，导致 `pageTools.ts` 只能 type-only 反向 import 宿主。类型搬到
 * 本叶子后，页面工具层只依赖「账本 + 页面桶形状」，不再在编译期绑回宿主。
 *
 * 边界：只 type import playwright-core / snapshot / snapshotWire / mockRouteSpec，零运行时依赖。
 */

import type { Browser, CDPSession, Page } from "playwright-core";

import type { UidRegistry } from "./snapshot";
import type { DomInfoEntry } from "./snapshotWire";
import type { MockRouteBucket } from "./mockRouteSpec";

/** builtin 多页桶里的单页元数据（来自 WebBrowserService.agentListTargets）。 */
export interface BuiltinPageMeta {
  targetId: string;
  tabId: string;
  /** 组代次（`WebGroup.epoch`）：与 tabId 组成账本稳定身份键 `(epoch, tabId)`。 */
  epoch: number;
  owner: "user" | "agent";
  active: boolean;
  url: string;
  title: string;
}

/**
 * 会话标签页桶（sessionId → PageRef）：每会话独立的页面句柄 + 页面信息 +
 * uid 注册表/快照底稿。多会话并发时 A 导航不再拽走 B 的页面、B 的 uid 不失效。
 * 惰性创建（首个工具调用时在同一 BrowserContext newPage），releaseSession 回收。
 * origin='app'（CDP 接管）时桶内持有多页（appPages）：ref.page 始终是「活动页」
 * —— 面板截图/页面状态与全部工具动作都作用于它；活动页被关时落位桶内剩余页。
 */
export interface PageRef extends MockRouteBucket {
  /** 惰性创建去重：并发首个调用共享同一次 newPage()（防重复开页）。 */
  creating: Promise<Page> | undefined;
  pageUrl: string | undefined;
  pageTitle: string | undefined;
  screenshot: string | undefined;
  /** 最近一次截图写入时间（审批卡复用与面板新鲜度判定）。 */
  screenshotAt: number;
  /** 最近一次截图像素尺寸 → 页面 CSS 视口尺寸（click_at/hover 坐标反算）。 */
  shotScale?: { shotW: number; shotH: number; cssW: number; cssH: number };
  /** 页面级 CDP 会话缓存（快照/uid 回指/离屏截图共用；换页/清桶时 detach）。 */
  cdp?: CDPSession;
  /** 缓存 CDP 会话绑定的页面（防换页后误用旧会话）。 */
  cdpForPage?: Page;
  /** backendNodeId → loaderId/password 的 DOM 信息缓存（loader 集不变时跨快照复用，
   *  避免每轮 snapshot 都整树 DOM.getDocument；SPA 新节点出现时自动补采）。 */
  domInfo?: Map<number, DomInfoEntry>;
  /** domInfo 对应的 loaderId 签名（frame 树变化 = 签名变化 = 缓存失效）。 */
  domInfoLoaders?: string;
  /** 最近快照中判定为敏感（password/支付）的 uid 集合，审批豁免判定用。 */
  readonly sensitiveUids: Set<number>;
  /** 页面来源：'browser' = 受管 Chrome 标签页（默认）；'app' = CDP 接管的桌面应用窗口。 */
  origin: "browser" | "app" | "builtin" | undefined;
  /** 当前页面是否由本服务新建（true = 会话回收时关掉；false = 用户原有
   *  标签/接管页面，回收时只摘监听绝不关闭）。 */
  ownsPage: boolean;
  /** 摘除当前页 close/crash 监听（select_page 换页 / releaseSession 回收用）。 */
  offPage?: () => void;
  /** origin='app' 时的应用名（launch 目标 basename；list_pages/日志标注用）。 */
  appLabel: string | undefined;
  /** origin='app' 时当前接管连接的代次 id（CdpAppRef.connId 唯一真源）：同会话换
   *  app / 旧连接迟到事件（popup、disconnected）按它判身份，绝不误入新桶。 */
  appConnId: number | undefined;
  /** origin='app' 时接管连接 context 内的全部页面（含活动页）：attach 时
   *  contexts()[0].pages() 全量入桶，应用新开窗口/popup 经 context 'page'
   *  事件自动入桶，page close/crash 出桶；断开/回收时整桶清空。
   *  受管桶（origin='browser'）恒为空集 —— 单页语义不变。 */
  readonly appPages: Set<Page>;
  /** app 每页 close/crash 监听摘除（反复 attach/换页不得累积）。 */
  appPageOff?: Map<Page, () => void>;
  /** builtin 模式复用 appPages 多页桶：Page → 桥目标/归属 tab 元数据。 */
  readonly builtinPageMeta: Map<Page, BuiltinPageMeta>;
  /** uid ↔ `${loaderId}_${backendNodeId}` 注册表（按会话分桶，跨快照稳定，每轮快照 prune；
   *  绑定活动页 —— 活动页切换即清表，见 repointAppPage）。 */
  readonly uidRegistry: UidRegistry;
  /** 最近一次快照的页面（换页即重置桶内注册表与快照文本）。 */
  snapPage: Page | undefined;
  /** 最近一次 snapshot 文本（find 的搜索底稿，按会话存）。 */
  lastSnapshotText: string | undefined;
}

/** CDP 接管的桌面应用连接（port 归一桶）。 */
export interface CdpAppRef {
  browser: Browser;
  sessionId: string;
  port: number;
  label: string;
  pid: number | undefined;
  connId: number;
  offPage: () => void;
}

export interface AttachCdpRequest {
  port: number;
  label: string;
  pid?: number;
  sessionId: string;
}

export type AttachCdpResult = { ok: true } | { ok: false; error: string };
