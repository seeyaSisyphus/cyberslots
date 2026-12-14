/**
 * webBrowser — 内置浏览器（WebContentsView dock + 页面批注）共享类型与常量。
 * 与受管浏览器（browser use，agent 自动化）完全独立：本模块服务
 * 「用户验证页面 + 指哪改哪批注反馈」闭环。方案见 docs/内置浏览器与页面批注方案.md。
 *
 * 隐私红线：浏览历史 / URL / 页面内容 / 截图不进遥测、不进日志；
 * 功能性落盘（URL 池 / partition）允许，但 URL 一律剥离 query/hash。
 */

/** 内置浏览器默认页签上限（新建/链接打开/Agent 页签共用）。 */
export const WEB_TAB_LIMIT_DEFAULT = 20;
/** 内置浏览器页签上限允许区间。 */
export const WEB_TAB_LIMIT_MIN = 1;
export const WEB_TAB_LIMIT_MAX = 50;
/** 内置浏览器默认常驻视图 LRU 上限。 */
export const WEB_VIEW_LRU_LIMIT_DEFAULT = 3;
/** 内置浏览器常驻视图 LRU 上限允许区间。 */
export const WEB_VIEW_LRU_LIMIT_MIN = 1;
export const WEB_VIEW_LRU_LIMIT_MAX = 20;

/** 视口预设档位。adaptive = 跟随 dock 容器宽度（默认，不做设备模拟）。 */
export type WebViewportPreset = 'adaptive' | '1280' | '1440' | 'iphone14' | 'ipad';

export interface WebViewportPresetDef {
  id: Exclude<WebViewportPreset, 'adaptive'>;
  width: number;
  height: number;
  deviceScaleFactor: number;
  mobile: boolean;
}

/** 固定档位预设（§8.3）；顺序 = 面板选择器展示顺序。 */
export const WEB_VIEWPORT_PRESETS: readonly WebViewportPresetDef[] = [
  { id: '1280', width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
  { id: '1440', width: 1440, height: 900, deviceScaleFactor: 1, mobile: false },
  { id: 'iphone14', width: 390, height: 844, deviceScaleFactor: 3, mobile: true },
  { id: 'ipad', width: 820, height: 1180, deviceScaleFactor: 2, mobile: true },
];

/** 窄视口阈值：dock 宽度低于此值时页面呈移动布局，面板提示防「假 bug」批注。 */
export const WEB_NARROW_VIEWPORT_PX = 768;

/** 内置浏览器 Agent 后台虚拟视口默认尺寸（1080p 桌面基准，独立于受管模式 BUDGET.viewport）。 */
export const WEB_AGENT_DEFAULT_VIEWPORT = {
  width: 1920,
  height: 1080,
  deviceScaleFactor: 1,
  mobile: false,
} as const;

/** 内置浏览器 Agent 标签页在前台围观时的宽屏提醒阈值（低于此宽提示放大或弹窗）。 */
export const WEB_AGENT_WIDE_VIEWPORT_PX = 1280;

/** URL 归属三态（§6）：工程本地 / 工程环境 / 外部站点。 */
export type WebUrlOwnership = 'local' | 'env' | 'external';

/** 归属规则表条目（用户声明；pattern 匹配主机名，支持 `*.` 前缀后缀匹配）。 */
export interface WebOwnershipRule {
  pattern: string;
  kind: 'local' | 'env';
}

/** 证书白名单条目：host + 证书 SPKI/指纹（证书变更后需重新确认）。 */
export interface WebTrustedCert {
  host: string;
  fingerprint: string;
}

/** 内置浏览器网页权限（§7.4 权限 API；V1 支持常见浏览器权限的策略配置）。 */
export type WebPermission = 'geolocation' | 'notifications' | 'media' | 'pointerLock' | 'fullscreen' | 'openExternal';
export type WebPermissionPolicy = 'allow' | 'deny' | 'ask';

/** 设置页「浏览器」分组（settings.browser；§11）。 */
export interface WebBrowserSettings {
  /** 终端 URL 默认打开方式。 */
  urlOpenPreference: 'internal' | 'external' | 'ask';
  /** 登录态共享粒度：工程级共享 / 会话级隔离（切换 = 新 partition 从空开始）。 */
  partitionScope: 'project' | 'session';
  /** 归属规则表（pattern → 工程环境/工程本地）。 */
  ownershipRules: WebOwnershipRule[];
  /** 证书白名单（host + fingerprint；入口 = 证书错误页「信任此站点」按钮）。 */
  trustedCerts: WebTrustedCert[];
  /** tab 上限（默认 20；每组 tab 数上限，超限提示并禁新建）。 */
  tabLimit: number;
  /** 常驻视图 LRU 上限（默认 3 = 当前 + 最近 2）；同时约束每组存活（非冻结）view 数，超出自动冻结最久未活动的后台 tab。 */
  viewLruLimit: number;
  /** 默认视口档位。 */
  viewportDefault: WebViewportPreset;
  /** DevTools 默认模式。 */
  devtoolsMode: 'detach' | 'bottom' | 'right';
  /** 批注输入卡的默认主按钮（发送 / 加入清单）。 */
  annotateDefaultAction: 'send' | 'collect';
  /** 工程环境 URL 批注发送前确认（脱敏提示）。 */
  envAnnotateConfirm: boolean;
  /** 密码管理器（V2）：记住页面输入的密码，再次访问自动带出；safeStorage 加密落盘。 */
  passwordManager: boolean;
  /**
   * 抓取网页通知：页面 `new Notification()` 由应用自绘顶部卡片呈现（替代
   * Electron 内置 presenter 的 OS toast）。与 `permissions.notifications` 并存 ——
   * 后者管「网页能不能发通知」，本项管「应用要不要把它显示出来」。默认开。
   */
  pageNotifications: boolean;
  /** 网页权限策略（allow = 直接放行；deny = 直接拒绝；ask = 弹系统确认）。 */
  permissions: Partial<Record<WebPermission, WebPermissionPolicy>>;
  /** NTLM/Kerberos 静默 SSO 域名白名单（逗号分隔；app ready 前生效 = 改后需重启）。 */
  ntlmWhitelist: string;
  /** 弹出窗口位置记忆（V1b；null = 从未弹出过，用默认尺寸由系统摆放）。 */
  popupBounds: { x: number; y: number; width: number; height: number } | null;
  /** 重启时恢复上次打开的用户页签（默认 true，类 Chrome「继续浏览上次打开的网页」）。 */
  restoreTabs?: boolean;
}

export type WebTabOwner = 'user' | 'agent';

/** 内置浏览器新建/打开页签结果（webOpen / webTabNew 共用）。 */
export interface WebTabOpenResult {
  ok: boolean;
  reason?: 'tab-limit' | 'invalid-url';
  limit?: number;
  epoch?: number;
  tabId?: string;
}

/** 内置浏览器写操作确认回执（main → renderer，用于三游标 settled 结算与失败回滚）。 */
export interface WebWriteAck {
  ok: boolean;
  sessionId: string;
  epoch?: number;
  tabId?: string;
  reason?: 'missing' | 'tab-limit' | 'invalid-url' | 'unavailable';
}

/** tab rail 展示用的单 tab 摘要（WebViewState.tabs 元素；§4 多 tab）。 */
export interface WebTabInfo {
  id: string;
  title: string;
  url: string;
  /** 已冻结（view 已销毁释放内存，激活时惰性重建并加载 url）。 */
  frozen: boolean;
  /** 保活（**默认 true**）：该 tab 不被组内 LRU 自动冻结、后台不节流，切走后仍
   *  能收消息/发通知。用户手动点雪花休眠后置 false（此后可被 LRU 回收）。 */
  keepAlive: boolean;
  /** tab 归属：agent tab 由 browser use 会话创建并随会话回收。 */
  owner: WebTabOwner;
  /** 创建/归属会话 id。 */
  sessionId: string;
}

/** 下载状态机（对齐 Chromium DownloadItem；paused 是 progressing 的用户暂停态）。 */
export type WebDownloadState = 'progressing' | 'paused' | 'completed' | 'cancelled' | 'interrupted';

/** 单条下载动作（渲染层 → 主进程统一入口）。 */
export type WebDownloadCmd = 'open' | 'reveal' | 'cancel' | 'pause' | 'resume' | 'retry' | 'remove';

/**
 * 单条下载的渲染层投影（主进程 downloadStore 为 SSOT）。
 *
 * 隐私红线：**不含落盘路径**（也无 webContents id）—— 路径只在主进程，
 * 渲染层只能凭 id 请求「打开 / 在文件夹中显示」，杜绝任意路径打开。
 */
export interface WebDownloadItem {
  id: string;
  /** 文件名（展示用；已剥目录）。 */
  filename: string;
  /** 来源 host（展示用；绝不落日志）。 */
  host: string;
  url: string;
  state: WebDownloadState;
  receivedBytes: number;
  /** 0 = 服务端未给 Content-Length（进度按不确定态呈现）。 */
  totalBytes: number;
  startedAt: number;
  /** 终态时刻（progressing / paused 为空）。 */
  endedAt?: number;
  /** Electron canResume —— 暂停 / 断点重试的可用性。 */
  resumable: boolean;
  /** 终态且用户尚未查看过（工具条徽标计数来源；打开抽屉即清零）。 */
  unread: boolean;
}

/**
 * 下载增量事件（主进程 → 渲染层）：新增 / 进度 / 终态统一 upsert，
 * 移除与清空走 id 列表 —— 明细不塞进 WebViewState（避免逐帧全量推送）。
 */
export interface WebDownloadEvent {
  sessionId: string;
  /** upsert 的条目（进度事件已按 ~200ms 节流）。 */
  item?: WebDownloadItem;
  /** 被移除的条目 id（单条移除 / 清空）。 */
  removed?: string[];
}

/** 内置浏览器视图状态（main → renderer 全量推送，按 sessionId 分桶）。 */
export interface WebViewState {
  sessionId: string;
  status: 'off' | 'loading' | 'ready' | 'error' | 'crashed' | 'unresponsive';
  url: string;
  title: string;
  canBack: boolean;
  canForward: boolean;
  /** did-fail-load 错误（status==='error' 时有值）。 */
  errorCode?: number;
  errorText?: string;
  /** 证书错误（ERR_CERT_*）：信任按钮的 host + fingerprint 来源。 */
  certError?: WebTrustedCert;
  /** 批注模式激活中。 */
  annotating: boolean;
  /** 待发送批注计数（SSOT 在主进程；内嵌与弹出态工具条同源展示）。 */
  annotationCount?: number;
  /** 页面录制状态（明细经 webRecordingEvent 增量推送 + webRecordSnapshot 拉取）。 */
  recording: WebRecordingState;
  /** error 级 console 输出计数（明细留主进程内存，批注勾选时附带）。 */
  consoleErrorCount: number;
  /** 网络错误计数（4xx/5xx/连接失败；明细留主进程内存，一键反馈时附带）。 */
  netErrorCount: number;
  /** 在途下载数（progressing + paused；明细留主进程 —— webDownloadSnapshot 拉取 + webDownloadEvent 增量）。 */
  downloadActive: number;
  /** 终态未读下载数（工具条徽标计数；打开下载抽屉即清零）。 */
  downloadUnread: number;
  /** 未读里的失败数（> 0 徽标转红）。 */
  downloadFailed: number;
  /** 容器宽度 < 768px（页面呈移动布局提示）。 */
  narrowViewport: boolean;
  viewportPreset: WebViewportPreset;
  /** 当前挂载/可见中（false = 视图存活但已隐藏）。 */
  visible: boolean;
  /** 已弹出到独立窗口（V1b：view 迁挂到 popup BrowserWindow，主窗面板显示占位）。 */
  popped: boolean;
  /** 当前 URL 归属（§6；批注消息标注/外部站守卫用）。 */
  ownership: WebUrlOwnership;
  /** 当前页面支持批注（http/https 且非崩溃）。 */
  annotateSupported: boolean;
  /** DevTools 已打开。 */
  devtoolsOpen: boolean;
  /** 当前 DevTools 停靠模式（全局设置快照；弹出窗工具条的模式图标据此切换）。 */
  devtoolsMode: WebBrowserSettings['devtoolsMode'];
  /** 组内 tab 列表（§4 多 tab；创建序；顶部字段恒等于活动 tab 的同名状态）。 */
  tabs: WebTabInfo[];
  /** 当前活动 tab id（tabs 非空时必有对应项）。 */
  activeTabId: string;
  /** tab 上限设置快照（弹出窗页签条的「+」据此禁用）。 */
  tabLimit: number;
  /** 视图组代次（组关闭/重建时递增；off 态为 0，与 tabId 构成前端 (epoch, tabId) 键）。 */
  readonly epoch?: number;
}

export const WEB_VIEW_OFF: Omit<WebViewState, 'sessionId'> = {
  epoch: 0,
  status: 'off',
  url: '',
  title: '',
  canBack: false,
  canForward: false,
  annotating: false,
  annotationCount: 0,
  recording: { active: false, paused: false, stepCount: 0 },
  consoleErrorCount: 0,
  netErrorCount: 0,
  downloadActive: 0,
  downloadUnread: 0,
  downloadFailed: 0,
  narrowViewport: false,
  viewportPreset: 'adaptive',
  visible: false,
  popped: false,
  ownership: 'external',
  annotateSupported: false,
  devtoolsOpen: false,
  devtoolsMode: 'detach',
  tabs: [],
  activeTabId: '',
  tabLimit: WEB_TAB_LIMIT_DEFAULT,
};

/** 单条页面批注（点选元素 + 用户指令 + 裁剪图附件）。 */
export interface WebAnnotation {
  id: string;
  /** 采集时刻页面 URL 与标题。 */
  url: string;
  title: string;
  ownership: WebUrlOwnership;
  /** selector 降级链最优解。 */
  selector: string;
  /** iframe 路径（根文档 → 叶子文档）；每段是父文档中的 iframe 元素 selector。 */
  framePath?: string[];
  /** 开放 shadow root 路径（外层 → 内层）；每段是 shadow host selector。 */
  shadowPath?: string[];
  /** 框架组件树路径（React/Vue，dev 可得时），如 "LoginForm > Button"。 */
  componentPath?: string;
  /** 框架源码定位（dev 构建可得：data-v-inspector / SFC __file / JSX _debugSource；主进程已归一化），如 "src/views/LoginForm.vue:88"。 */
  componentSource?: string;
  /** 京东 micro-app 子应用上下文（命中 <micro-app> 宿主时附带 name/url）。 */
  microApp?: { name: string; url: string };
  /** 元素可见文本截断。 */
  elementText?: string;
  /** 元素盒（CSS px，视口坐标系）。 */
  box: { x: number; y: number; width: number; height: number };
  /** 关键计算样式子集一行（display/font/color/padding…）。 */
  styleSummary?: string;
  viewport: { width: number; height: number; dpr: number };
  scroll: { x: number; y: number };
  /** 用户指令（改成什么）。 */
  instruction: string;
  /** 元素裁剪图（1x PNG）落盘后的附件绝对路径。 */
  attachmentPath?: string;
  /** 用户在批注卡片里粘贴的图片（主进程落 userData/pasted 后的绝对路径，随消息附件发送）。 */
  pastedPaths?: string[];
  /** 清单缩略图（data URL；元素裁剪图尺寸小，随事件携带省去读盘 IPC）。 */
  thumbDataUrl?: string;
  /** 用户勾选附带的最近 error 级 console 输出。 */
  consoleErrors?: string[];
  /** 用户勾选附带的目标元素 outerHTML 片段（可选；大节点按字符上限截断）。 */
  html?: string;
  /** 元素 HTML 片段是否已被截断。 */
  htmlTruncated?: boolean;
  /** 自由框选截图批注（用户框的就是精确区域，裁剪不留边、无元素定位信息）。 */
  region?: boolean;
  /** 帧指纹不匹配（批注期间页面被 HMR 改过）—— UI 打 ⚠ 标记。 */
  frameStale: boolean;
  createdAt: number;
}

/** main → renderer：批注提交事件（注入层 binding → 主进程补全后推送）。 */
export interface WebAnnotationEvent {
  sessionId: string;
  /** send = 立即进发送队列；collect = 加入批注清单；tochat = 作为批注引用进当前会话输入框。 */
  action: 'send' | 'collect' | 'tochat';
  annotation: WebAnnotation;
}

/* ------------------------------------------------------------------ 页面操作录制 */

/**
 * 录制步骤的语义动作。**原始事件流绝不外传**：`mousemove`/逐字符 `input`/`scroll`
 * 在页面侧即被丢弃，只有「用户可复述的一步」才上报。
 */
export type WebRecordAction =
  | 'click'
  | 'dblclick'
  | 'fill'
  | 'select'
  | 'press'
  | 'check'
  | 'uncheck'
  | 'setInputFiles'
  | 'navigate';

/** 单条录制步骤（页面侧聚合 + 主进程补全；敏感字段值在采集时刻即已脱敏）。 */
export interface WebRecordingStep {
  id: string;
  action: WebRecordAction;
  /** selector 降级链最优解（navigate 无）。 */
  selector?: string;
  /** iframe 路径（根文档 → 叶子文档）；与批注同构。 */
  framePath?: string[];
  /** 开放 shadow root 路径（外层 → 内层）。 */
  shadowPath?: string[];
  /** 框架组件树路径（React/Vue，dev 可得时）。 */
  componentPath?: string;
  /** 框架源码定位（主进程已归一化为工程相对路径）。 */
  componentSource?: string;
  /** 元素可见文本 / 选中项 label（截断）。 */
  elementText?: string;
  /** 元素 role = **显式** `getAttribute('role')` || **隐式角色白名单**（button/link/
   *  textbox/combobox/option/menuitem…，见 annotationLayer 的 implicitRole）。
   *  只采显式 role 时 `<button>`/`<a>` 会整类丢角色（实测 `## 5 click 「发布」` 无 button）。 */
  role?: string;
  /** 数据测试锚点（data-testid / data-cy / data-test 首个非空）：模型口径第一优先级
   *  —— 比 role+name 更稳（文案改了也不漂），但页面未必提供。 */
  testId?: string;
  /** 目标元素的 aria 快照行（`combobox "分支" [expanded=false]`）。只在与步骤行
   *  （role+name）单调重复时**不进消息**，避免纯冗余。 */
  ariaSnapshot?: string;
  /** 语义上下文：最近的 dialog 标题 / 表单字段 label / 表格行（`dialog "确认发布"`）。 */
  context?: string;
  /** 自定义下拉：点击选项时展开态里可见的选项 label（按可见性过滤、去重、截断）。 */
  optionsSeen?: string[];
  /** 可见选项总数（> optionsSeen.length 时说明被截断）。 */
  optionsTotal?: number;
  /** 交付时按录制窗口关联到的网络摘要（`POST /api/x → 200 (412ms)`）——
   *  「这一步真正干了什么」比截图有信息量；路径已剥 query/hash。 */
  effect?: string;
  /** 该步触发的那条请求的**结构形状**（键名 + 类型，**永不含值**）。
   *  为什么零值：请求体可能是业务数据或凭据本身，键名才是写 CLI 需要的参数名。 */
  flow?: { req?: string; res?: string };
  /** 该步触发的那条请求**失败**时的摘要（`POST /api/x → 500 · {脱敏响应体}`）。
   *  只在非 2xx / 网络失败时出现——「定位问题」最需要的就是这一段。 */
  error?: string;
  /** 动作之后**新出现**的页面表面（`dialog "确认发布"` / `toast "发布成功"` / 校验错误）。
   *  `['(none)']` = 已观测且无新增；字段缺省 = 未采样（跨文档跳转等），二者不可混同。 */
  ui?: string[];
  /** 可访问名（aria-label → aria-labelledby 引用文本 → 原生 `<label>`/`el.labels` →
   *  表单项 label（.el-form-item__label 等）→ title → alt → placeholder → 自身文本
   *  （仅 name-from-content 角色，如 button/link/option），截 120）。
   *  序列化优先于 elementText —— 「用户点了什么」比「DOM 在哪」更贴模型口径。
   *  敏感字段只取显式 aria-label / title 属性，引用解析与文本派生一律剥离（同 elementText 红线）。 */
  accessibleName?: string;
  /** fill 的最终值 / select 的选项 label / press 的键名 / setInputFiles 的文件名（`,` 连接）。
   *  命中敏感字段时不携带（见 redacted）。 */
  value?: string;
  /** 点击时按下的修饰键（`Ctrl`/`Shift`/`Alt`/`Meta`，按浏览器语义取首个；无则不出现）。
   *  多选、开新标签、范围选择都靠它区分语义 —— 丢了这个信息，流程在换人复现时会走成单选。 */
  modifiers?: string[];
  /** 鼠标键：缺省 = 左键；右键走 `contextmenu` 通道（录制不拦截页面菜单，仅旁路记录）。 */
  button?: 'middle' | 'right';
  /** **采集时刻**在页面里验证过：该语义定位器唯一命中这一步的目标元素。
   *  `false` = 能构造出定位器但它命中了多个/零个元素（消息里明示 ambiguous，不冒充可用）。 */
  locatorResolved?: boolean;
  /** 值被就地脱敏（password / cc-* / one-time-code / inputmode=numeric / 字段名含密码语义）。
   *  **产物从生成起就不含明文**——脱敏发生在采集时刻，不依赖发送闸。 */
  redacted?: boolean;
  /** 元素盒（CSS px，视口坐标系）；press / navigate 无。 */
  box?: { x: number; y: number; width: number; height: number };
  /** 采集时刻顶层站点 URL（navigate 步为目标 URL；**每步都带**——序列化的 `Site:` 行由它折叠，
   *  「哪个站」是外站录制唯一能定位对象的信息）。主进程按导航边沿/当前站点补入。 */
  url?: string;
  /** 采集时刻页面标题。 */
  title?: string;
  /** 该步由 AI（browser use 桥命令）注入产生 —— 清单中标记，可由用户剔除。
   *  由主进程在 `agentCdpSend` 的输入类命令时间窗内打标（页面侧无法区分人机：
   *  CDP 注入的事件 `isTrusted` 实测恒为 true）。 */
  byAgent?: boolean;
  /** 采集时刻页面归属（外部站点与批注平级复用脱敏闸）。 */
  ownership: WebUrlOwnership;
  createdAt: number;
  /** 清单缩略图（data URL，小尺寸**不落盘**；全分辨率图仅交付时按需生成）。 */
  thumbDataUrl?: string;
  /** 全分辨率裁图附件路径（交付时生成）。 */
  attachmentPath?: string;
}

/** main → renderer：单步增量（注入层 binding → 主进程补全后推送）。 */
export interface WebRecordingEvent {
  sessionId: string;
  /** 视图组代次（组重建递增，防旧组同号 tab-1 异步事件串入新组）。 */
  readonly epoch?: number;
  /** 步骤归属 tab（录制按 tab 持有清单；渲染层据此丢弃后台 tab 的收口步）。 */
  tabId: string;
  step: WebRecordingStep;
  /** 该步在权威清单中的下标（页内条步数与之一致）。 */
  index: number;
  /** 权威清单总步数（随事件带上，渲染层无需另拉）。 */
  total: number;
}

/** 录制权威快照（切会话/重挂恢复；主进程持有 SSOT，渲染层镜像）。 */
export interface WebRecordingSnapshot {
  sessionId: string;
  active: boolean;
  paused: boolean;
  /** 起录时刻（页内条计时基准）。 */
  startedAt: number;
  steps: WebRecordingStep[];
}

/** 录制态标量投影（进 WebViewState，随状态全量推送）。 */
export interface WebRecordingState {
  active: boolean;
  paused: boolean;
  stepCount: number;
}

/**
 * 录制交付证据（交付时算一次；信息维度与 playwright-mcp 的 stop 产物对齐）。
 *
 * 为什么在交付时算：`tab.consoleLog` / `tab.netLog` 是**面板调试缓冲**，录制期照常在采，
 * 但 `did-start-navigation` 会清空它 —— 所以这里只能取「录制窗口内仍在缓冲里」的条目，
 * 跨页流程会只剩最后一页。**这是 best-effort 关联，不是因果证明**（条目落在窗口内不
 * 等于由录制步骤触发：debounce / 轮询 / 上一步的异步回调都会落在同一窗口）。
 */
export interface WebRecordingEvidence {
  /** 录制窗口（毫秒时间戳：起录 → 交付）。 */
  from: number;
  to: number;
  /** 窗口内 error / warn 级 console 条数（正文绝不进消息：可能是页面回显的令牌）。 */
  consoleErrors: number;
  consoleWarns: number;
  /** 窗口内网络条目总数 / 写操作（POST/PUT/PATCH/DELETE）数。 */
  requests: number;
  posts: number;
  /** 首屏数据来源（录制窗口前 3 秒内的 xhr/fetch，`METHOD /path → status`）。 */
  dataSources?: string[];
  /** 最后一步之后的连带请求（列表刷新 / 轮询），`METHOD /path → status`。 */
  followUp?: string[];
  /** 错误面（L1）：窗口内非 2xx / 网络失败的请求摘要 + console error 正文，各已脱敏截断。 */
  errors?: string[];
  /** 按需附带的网络明细文件（L2）：仅用户勾选时出现，本机临时文件、24h 清理。 */
  net?: WebRecordingNetDetails;
  /** 录制窗口内的页面级信号（playwright-mcp 的 dialog / popup / download）。
   *  这些**不是步骤**（没有可点的目标元素），但丢了它们流程就会「凭空跳转」。 */
  signals?: WebRecordingSignal[];
  /** 停止录制那一刻的页面骨架（landmark + 可交互控件的 `role "name"` 列表，已截断）。 */
  outline?: string;
}

/** 按需附带的网络明细文件（HAR-lite）。**只给本机可读路径**，远端引擎读不到。 */
export interface WebRecordingNetDetails {
  /** 本机绝对路径（引擎的 read 工具可直接读）。 */
  path: string;
  /** 展示用文件名。 */
  name: string;
  bytes: number;
  entries: number;
}

/** 页面级信号：JS 弹窗（confirm/alert/prompt）、新窗口/客窗、下载。 */
export interface WebRecordingSignal {
  /** 发生时刻（毫秒时间戳；序列化时映射到最近的一步）。 */
  at: number;
  kind: 'dialog' | 'popup' | 'download';
  /** 人类可读摘要：`confirm "确定删除？"` / `popup` / `report.pdf`。 */
  detail?: string;
}

/** `webRecordAttach` 回包：**全量权威清单** + 证据。证据不参与步骤编辑，只随消息输出。 */
export interface WebRecordingAttachResult {
  steps: WebRecordingStep[];
  evidence?: WebRecordingEvidence;
}

/**
 * 网页通知（页面 `new Notification()` 经主世界注入层回传，main → renderer）。
 *
 * **隐私/安全红线**：`title` / `body` 是**不可信页面数据**（站点及其上游可控）——
 * 渲染层必须当纯文本处理（绝不 `dangerouslySetInnerHTML`），绝不进 agent 上下文，
 * 绝不落日志（日志只记长度摘要）。本类型不进通知中心（`NotificationCenterItem`），
 * 走独立通道，不落 `notifications.json`。
 */
export interface WebNotifyEvent {
  sessionId: string;
  /** 产生通知的 tab（点击定位时激活它）。 */
  tabId: string;
  title: string;
  body: string;
  tag: string;
  /** 页面侧创建时刻（不可信，仅用于展示排序）。 */
  ts: number;
}

/** 验收闭环「复验」重裁请求（§5.6：同 selector/区域重截当前元素图，与批注原图并排对比）。 */
export interface WebRecaptureRequest {
  sessionId: string;
  /** 元素批注：在活动 tab 重定位该 selector 后按新 rect 裁剪；缺省/空 = 按 box 换算。 */
  selector?: string;
  /** iframe 路径（与 WebAnnotation.framePath 同构）。 */
  framePath?: string[];
  /** shadow root 路径（与 WebAnnotation.shadowPath 同构）。 */
  shadowPath?: string[];
  /** 自由框选批注（无 selector）：box + scroll 换算当前视口位置重裁。 */
  region?: boolean;
  /** 批注时刻元素盒（CSS px，视口坐标系）。 */
  box?: WebAnnotation['box'];
  /** 批注时刻页面滚动位置（region 换算用）。 */
  scroll?: WebAnnotation['scroll'];
  /** 整视口截图兜底（selector 失效时 UI 提供的降级对比）。 */
  full?: boolean;
  /** 可选基线图（data:image/*），用于主进程计算 YIQ 像素级差异率与 diff 热力图。 */
  baselineDataUrl?: string;
}

/** 复验重裁结果（回传方式与批注裁剪一致：落盘路径 + data URL + 可选像素差异分析）。 */
export interface WebRecaptureResult {
  ok: boolean;
  /** stale = selector 在当前页面未命中；noView = 视图不在/零尺寸；error = 截图失败。 */
  reason?: 'stale' | 'no-view' | 'error';
  attachmentPath?: string;
  dataUrl?: string;
  diffStatus?: 'match' | 'different' | 'dimension-mismatch';
  diffRatio?: number;
  diffPixels?: number;
  totalPixels?: number;
  diffDataUrl?: string;
}

/** 一键反馈报错的载荷（主进程内存缓冲快照；URL 已剥 query/hash）。 */
export interface WebErrorReport {
  url: string;
  title: string;
  ownership: WebUrlOwnership;
  /** view 当前 DIP 尺寸（近似视口，供响应式问题定位）。 */
  viewport: { width: number; height: number };
  consoleErrors: string[];
  netErrors: string[];
}

// ---------- 调试抽屉（console/network 捕获；仅内存缓冲，不落盘不进日志） ----------

/** 单条 console 输出（全级别捕获；text 截 1KB）。 */
export interface WebConsoleEntry { id: number; level: 'log' | 'info' | 'warn' | 'error' | 'debug'; text: string; source?: string; ts: number }

/** 单条网络请求（CDP Network 域；postData 截 8KB、body 截 64KB）。 */
export interface WebNetworkEntry { id: string; method: string; url: string; type: string; status?: number; error?: string; reqHeaders: Record<string, string>; postData?: string; resHeaders?: Record<string, string>; body?: string; bodyTruncated?: boolean; ts: number;
  /** 请求侧事件漏采（只拿到响应，故 method='?' 且 reqHeaders 为空）——面板据此明写原因，
   *  而不是笼统显示「无数据」（见 onNetResponse 的 stub 分支）。 */
  partial?: boolean;
  /** 子 target（OOPIF / Worker）归属：非空表示该请求发生在这个 session 里，
   *  面板据此把跨域 iframe / worker 的请求与页面自身的请求区分开。 */
  sessionId?: string;
  targetKind?: string;
  /** CDP 发起方类型（parser / script / other 等，B-17）。 */
  initiatorType?: string;
  /** CDP 发起方脚本/文档 URL（已脱敏，B-17）。 */
  initiatorUrl?: string;
  /** 该条目是「一次主帧导航之后的第一条」——面板在其上方画一条导航分隔线
   *  （preserve 开时不清空缓冲，没有这条线两页的请求读不出边界）。 */
  navStart?: boolean }

/** 调试数据全量快照（webDebugSnapshot 返回）。 */
export interface WebDebugSnapshot { console: WebConsoleEntry[]; network: WebNetworkEntry[] }

/** 调试数据增量推送（main → renderer；带 `(epoch, tabId)` 隔离切 tab/重建组尾随包）。 */
export interface WebDebugEvent {
  sessionId: string;
  epoch?: number;
  tabId?: string;
  console: WebConsoleEntry[];
  network: WebNetworkEntry[];
  reset?: boolean;
}

/** view 内白名单快捷键触发（main → renderer；地址栏聚焦/查找条等渲染层 UI 动作）。 */
export interface WebShortcutEvent {
  sessionId: string;

  key: 'addressbar' | 'settings' | 'debugdrawer' | 'downloaddrawer' | 'weberrorreport' | 'find' | 'record-review' | 'annotate-send-all' | 'annotate-list';
}

/** URL 池条目（按工程 root 分组持久化；query/hash 已剥离）。 */
export interface WebUrlPoolEntry {
  url: string;
  lastSeen: number;
  /** 记录时的会话 id（地址栏下拉按「本会话历史 → 同工程其他会话」分组）。 */
  sessionId?: string;
  /** 探活结果（webUrlProbe 填充；undefined = 未探测）。 */
  alive?: boolean;
}

// ---------- Chrome 数据导入（书签 + 历史到地址栏建议） ----------
// 只读 Chrome/Edge 本机 profile 的 Bookmarks JSON 与 History SQLite，
// 一次性显式导入；cookies/密码绝不自动读取（安全边界见 chromeImport.ts）。

/** 可导入的 Chrome/Edge profile（设置页下拉数据源）。 */
export interface WebChromeProfile {
  /** 稳定 id：`<browser>-<profileDir 相对名>`（Default / Profile 1 …）。 */
  id: string;
  browser: 'chrome' | 'edge';
  /** 展示名：Chrome / Edge。 */
  browserLabel: string;
  /** profile 目录名（如 Default）。 */
  profileName: string;
  profileDir: string;
  hasHistory: boolean;
  hasBookmarks: boolean;
}

/** 从 Chrome History 导入的地址栏建议条目（query/hash 已剥离，与 URL 池同红线）。 */
export interface WebChromeHistoryEntry {
  url: string;
  title: string;
  visitCount: number;
  /** 最近访问时间（ms epoch）。 */
  lastVisitTime: number;
  /** 导入时间（ms epoch）。 */
  importedAt: number;
}

/** 内置浏览器书签。source = user（面板星标） / chrome（从 Chrome 导入）。 */
export interface WebBookmark {
  id: string;
  url: string;
  title: string;
  source: 'user' | 'chrome';
  /** Chrome 书签文件夹路径（如 bookmark_bar/Dev；用户书签为空）。 */
  folder?: string;
  createdAt: number;
}

export interface WebChromeImportRequest {
  profileId: string;
  /** 至少一项；历史与书签独立解析，单项失败不影响另一项。 */
  kinds: Array<'history' | 'bookmarks'>;
}

export interface WebChromeImportResult {
  ok: boolean;
  profileName: string;
  historyImported: number;
  bookmarksImported: number;
  errors: string[];
}

/** 归属规则表 / 证书白名单之外的运行时会话信息（webSyncSessions 负载）。 */
export interface WebSessionInfo {
  id: string;
  /** 会话工程根（chat 模式为 ''）。 */
  root: string;
  archived: boolean;
}

// ---------- 来源 2：外部窗口批注（V1.5 无 CDP 降级形态：整窗截图 + 手动画框） ----------
// 对系统里任意浏览器窗口（日常 Chrome 等，无 CDP）做批注：desktopCapturer 整窗
// 截图 → 渲染层在截图上拖框 + 写指令 → 合并一条 user 消息。没有 DOM/selector
// 信息（刻意降级，消息里明说）；坐标一律截图像素系，渲染层按显示缩放换算。

/** 可批注外部窗口摘要（desktopCapturer 枚举；选择浮层展示用）。 */
export interface WebExternalWindow {
  /** 窗口源 id（Windows 上 = HWND 十进制串；desktopCapturer 源 id 与 EnumWindows HWND 同源）。 */
  id: string;
  /** 窗口标题。 */
  name: string;
  /** 所属进程名（PS EnumWindows 通道提供；desktopCapturer 兜底通道无）。 */
  app?: string;
  /** 最小化中（截不到图；UI 提示还原后重试）。 */
  minimized?: boolean;
  /** 选择浮层缩略图（小尺寸 data URL；desktopCapturer 无该源时缺省，UI 给占位）。 */
  thumbDataUrl?: string;
}

/** 外部窗口整窗截图结果（原分辨率 PNG 已落盘附件目录 + dataUrl 供编辑浮层展示/裁剪）。 */
export interface WebExternalCapture {
  /** 采集时刻窗口标题（消息 Window 行用）。 */
  windowTitle: string;
  /** 整窗截图落盘路径（发送时作末位附件，给 agent 全局上下文）。 */
  attachmentPath: string;
  /** 原分辨率 PNG data URL（编辑浮层展示 + canvas 裁剪的图源）。 */
  dataUrl: string;
  /** 截图像素宽/高（框坐标系上限 + 消息 Screenshot 行）。 */
  width: number;
  height: number;
}

/** 外部窗口批注单条（一个框 + 指令 + 裁剪图附件路径；box 为截图像素坐标）。 */
export interface WebExternalAnnotationItem {
  instruction: string;
  box: { x: number; y: number; width: number; height: number };
  attachmentPath: string;
}

/** 外部窗口批注发送载荷（渲染层裁剪落盘后交 chatStore 组装消息）。 */
export interface WebExternalAnnotationPayload {
  windowTitle: string;
  width: number;
  height: number;
  /** 整窗截图落盘路径（末位附件）。 */
  fullShotPath: string;
  /** 用户在指令输入框里粘贴的图片（绝对路径，附在整窗截图之后发送）。 */
  extraAttachmentPaths?: string[];
  items: WebExternalAnnotationItem[];
}

// ---------- 密码管理器（V2） ----------
// 安全红线：密码明文只在 ① 页面 preload 上报 IPC ② 主进程确认后加密前
// ③ 自动填充回传 三处短暂存在；永不进日志、永不进调试捕获/批注附件、
// 永不经任何 agent 消息通道。渲染层只见 origin/username，不见密码本体。

/** 已存凭据条目（渲染层展示用——永不含密码本体）。 */
export interface WebPasswordEntry {
  id: string;
  origin: string;
  username: string;
  /** 上次使用（保存/填充刷新）时刻。 */
  lastUsed: number;
  useCount: number;
}

/** 密码库快照（webPasswordList 返回）。available=false = safeStorage 不可用，整功能禁用。 */
export interface WebPasswordSnapshot {
  available: boolean;
  entries: WebPasswordEntry[];
  /** 「永不保存此站」黑名单（origin 级）。 */
  blacklist: string[];
}

/** web view preload 捕获上报（webPasswordCapture；含明文密码，仅此一跳存在）。 */
export interface WebPasswordCapture {
  origin: string;
  username: string;
  password: string;
}

/** 保存确认请求（main → renderer 事件；永不含密码）。 */
export interface WebPasswordSaveAsk {
  requestId: string;
  origin: string;
  username: string;
}

/** 渲染层答复（webPasswordSaveAnswer）：保存 / 永不保存此站（进黑名单）/ 取消。 */
export type WebPasswordSaveDecision = 'save' | 'never' | 'cancel';

/**
 * 网页权限确认请求（main → renderer 事件，统一自绘闸）。
 * 覆盖 geolocation/notifications/media/pointerLock/fullscreen/openExternal 及未来未知类型；
 * openExternal 额外携带协议/应用名/链接（appName 为注册表尽力解析，可空）。
 */
export interface WebPermissionAsk {
  requestId: string;
  /** WebGroup 所属会话；弹出窗（popup.html）按此过滤是否归自己展示。 */
  sessionId: string;
  /** 发起页面 origin。 */
  origin: string;
  /** 权限类型原始名（'geolocation' | 'media' | 'openExternal' | 未来新类型）。 */
  permission: string;
  /** media 细分（details.mediaTypes：'audio'/'video'），其余类型缺省。 */
  mediaTypes?: string[];
  /** openExternal 专属：协议名（'zoommtg'，不带冒号；解析失败缺省）。 */
  scheme?: string;
  /** openExternal 专属：注册表友好名（尽力解析，可空）。 */
  appName?: string | null;
  /** openExternal 专属：完整 externalURL，仅供界面截断展示——可能携带 SSO token，绝不进日志。 */
  url?: string;
}

/** 渲染层答复（webPermissionAnswer）：allow/deny = 仅本次；always-* = 记忆（本对话 × 权限类型；openExternal 为 本对话 × 协议）。 */
export type WebPermissionDecision = 'allow' | 'deny' | 'always-allow' | 'always-deny';

const NET_SHAPE_KEY_MAX = 24;
const NET_SHAPE_MAX_KEYS = 8;
const NET_SHAPE_MAX_LINE = 200;

function netShapeCleanKey(raw: string): string {
  const k = String(raw ?? '')
    .replace(/[^\x21-\x7e]/g, '_')
    .replace(/[{}\[\]"'`:,\\<>#|=&]/g, '_')
    .trim();
  if (!k) return '?';
  return k.length > NET_SHAPE_KEY_MAX ? k.slice(0, NET_SHAPE_KEY_MAX) + '…' : k;
}

function netShapeDescribe(value: unknown, depth: number, budget: { left: number }): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return `array(${value.length})`;
  const t = typeof value;
  if (t === 'string') return 'string';
  if (t === 'number') return 'number';
  if (t === 'boolean') return 'boolean';
  if (t !== 'object') return 'unknown';
  if (depth >= 1) return 'object';
  return netShapeObject(value as Record<string, unknown>, depth + 1, budget);
}

function netShapeObject(obj: Record<string, unknown>, depth: number, budget: { left: number }): string {
  const entries = Object.entries(obj);
  const parts: string[] = [];
  for (const [rawKey, v] of entries) {
    if (parts.length >= NET_SHAPE_MAX_KEYS || budget.left <= 0) break;
    const piece = `${netShapeCleanKey(rawKey)}: ${netShapeDescribe(v, depth, budget)}`;
    budget.left -= piece.length + 2;
    parts.push(piece);
  }
  if (entries.length > parts.length) parts.push('…');
  return `{${parts.join(', ')}}`;
}

function netShapeDecodeURIComponentSafe(v: string): string {
  try {
    return decodeURIComponent(v.replace(/\+/g, ' '));
  } catch {
    return v;
  }
}

function netShapeForm(raw: string): string | undefined {
  if (!/^[^\s{<>]+=[^&]*(&[^\s{<>]+=[^&]*)*$/.test(raw)) return undefined;
  const parts: string[] = [];
  for (const pair of raw.split('&')) {
    if (parts.length >= NET_SHAPE_MAX_KEYS) break;
    const key = pair.slice(0, pair.indexOf('='));
    if (!key) continue;
    parts.push(`${netShapeCleanKey(netShapeDecodeURIComponentSafe(key))}: string`);
  }
  if (!parts.length) return undefined;
  return parts.join(', ');
}

function netShapeMultipart(raw: string): string {
  const files = raw.match(/filename=/g)?.length ?? 0;
  return files > 0 ? `files(${files})` : 'form-data';
}

/**
 * 请求/响应体 → 单行结构摘要（只出键名与类型，永不输出值）。`undefined` = 没有可描述的内容。
 */
export function shapeOf(raw: string | undefined): string | undefined {
  const text = (raw ?? '').trim();
  if (!text) return undefined;
  if (/^--+[-\w]+/.test(text) && /content-disposition/i.test(text)) return netShapeMultipart(text);
  const budget = { left: NET_SHAPE_MAX_LINE };
  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (Array.isArray(parsed)) return `array(${parsed.length})`;
      if (parsed && typeof parsed === 'object') {
        const out = netShapeObject(parsed as Record<string, unknown>, 0, budget);
        return out.length > NET_SHAPE_MAX_LINE ? out.slice(0, NET_SHAPE_MAX_LINE - 1) + '…' : out;
      }
      return 'scalar';
    } catch {
      return '(unparsed)';
    }
  }
  const form = netShapeForm(text);
  if (form) return form;
  return '(unparsed)';
}
