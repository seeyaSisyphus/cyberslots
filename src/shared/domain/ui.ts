/** 桌面与跨端外观、Browser/Computer use 面板与动作、萌宠、通知、弹窗类型。 */

/** 工具服务层动作分级（以服务层 schema 元数据声明，不做 toolName 字符串匹配）：
 *  read = 只读（screenshot / listTabs）——按当前 PermissionMode 放行；
 *  navigate = 导航单列（改变页面状态且有钓鱼风险）——域名白名单内按
 *  PermissionMode 放行，白名单外强制审批；
 *  write = 写动作（click / type / scroll / eval）——必须走审批。 */
export type BrowserToolTier = 'read' | 'navigate' | 'inspect' | 'write';

/** 数据采集工具读取策略（settings.browserUse.devToolsReadPolicy）：
 *  ask = inspect 档逐次审批（可经「本会话允许该域」手工记域）；
 *  session = 首次审批后同 host 本会话免批（localStorage values 除外）；
 *  off = inspect 档工具不进 MCP 清单，引擎不可见（最小暴露面）。 */
export type DevtoolsReadPolicy = 'ask' | 'session' | 'off';

/** 浏览器全自动免批等级（桌面专属持久化设置；仅在 yolo && !planMode 生效）。 */
export type BrowserAutomationLevel = 'off' | 'whitelist' | 'all';

/** 本地开发默认白名单预置（显式协议 + 精确 loopback 主机 + 通配端口；IPv6 必须带方括号）。 */
export const BROWSER_LOCAL_DEV_WHITELIST_PRESET = [
  'http://localhost:*',
  'http://127.0.0.1:*',
  'http://[::1]:*',
] as const;

/** browser use 设置组（settings.browserUse）。 */
export interface BrowserUseSettings {
  /** 全局开关（默认关）。 */
  enabled: boolean;
  /** 宿主模式。 */
  mode: BrowserUseMode;
  /** 会话创建时后台预热受管 Chrome。 */
  warmStart: boolean;
  /** navigate 域名白名单。 */
  navWhitelist: string[];
  /** 数据采集域名白名单：命中站点的 get_network / get_storage 免审批
   *  （含 includeBody / values 深读档，用户预授权）；get_console 不参与。 */
  devtoolsWhitelist: string[];
  /** builtin 多页签能力开关：关闭 = 恢复 new_page 拒绝分支。 */
  agentTabs: boolean;
  /** 数据采集工具读取策略。 */
  devtoolsReadPolicy: DevtoolsReadPolicy;
  /** 可选 MCP 工具清单分层 Profile（缺省 'full' 全量暴露，向后兼容）。 */
  toolProfile?: 'full' | 'core' | 'testing';
  /** 桌面专属全自动免批等级（缺省 'off'；升级至 'all' 须经主进程原生确认对话框）。 */
  automationLevel?: BrowserAutomationLevel;
  /** 全自动精确源站白名单（协议 + 主机/DNS 子域 + 端口或 :*，不复用 navWhitelist）。 */
  automationWhitelist?: string[];
}

/** 浏览器工具审批卡片上的动作回放/知悉信息（origin='browser' 时随
 *  permission.request 下发）。 */
export interface BrowserActionPreview {
  tool: string;
  tier: BrowserToolTier;
  /** 人类可读动作摘要（选择器/坐标/目标 URL 等；输入文本只给长度，绝不带内容）。 */
  summary: string;
  selector?: string;
  x?: number;
  y?: number;
  /** type 目标为 password/支付类字段时置 true —— 审批卡片高亮警示。 */
  sensitive?: boolean;
  /** 审批时刻抓取的当前页截图（压缩 jpeg data URL）—— 卡片动作回放用。 */
  previewImage?: string;
  /** 截图/结果外发知悉：将捕获什么、发往哪个模型端点。 */
  outbound?: { captures: string; endpoint: string };
  /** inspect 档数据访问卡：目标 tab + 数据类别 + 预算/键名预览（只名不值）。 */
  dataAccess?: {
    category: 'console' | 'network' | 'localStorage' | 'sessionStorage' | 'cookies' | 'indexeddb';
    title: string;
    url: string;
    /** 预计读取条数（console/network 的 limit；storage 为键数）。 */
    count?: number;
    /** storage 键名 chips（只名不值）。 */
    keys?: string[];
    /** 缓冲中包含的第三方跨域请求 host 清单（审批放行知悉）。 */
    crossOriginHosts?: string[];
    /** true = get_storage(values=true)，恒审批且不提供「本会话允许」。 */
    values?: boolean;
    /** true = get_network(includeBody=true)：恒审批不吃直通档，但提供
     *  「本会话允许所有 network」（session 记忆键 inspect:get_network_body:host）。 */
    includeBody?: boolean;
  };
}

/** 受管浏览器动作历史记录（摘要-only：动作类型、目标选择器/坐标、耗时、
 *  成功否；绝不携带输入文本/截图/DOM payload）。 */
export interface BrowserActionRecord {
  /** 触发动作的会话（全局单例服务跨会话共享，面板按此过滤）。 */
  sessionId?: string;
  id: string;
  tool: string;
  tier: BrowserToolTier;
  /** 人类可读动作摘要（输入文本只给长度，绝不带内容）。 */
  summary: string;
  at: number;
  durationMs?: number;
  ok: boolean;
  error?: string;
}

export type BrowserServiceStatus = 'off' | 'starting' | 'running' | 'error';

/** browser use 宿主模式：managed = 受管 Chrome（独立 profile，隔离）；
 *  everyday = 日常浏览器（附加正在运行的 Chrome/Edge，或以真实 profile 启动，
 *  共享登录态与已开标签页）；builtin = 内置浏览器（agent 操作调用方会话内置
 *  浏览器的活动标签页，CDP 桥平移，用户可实时观看）。 */
export type BrowserUseMode = 'managed' | 'everyday' | 'builtin';

/** Computer use 操作模式（settings.computerUseMode）：
 *  foreground = 激活目标窗口 + 真实键鼠注入（现状默认）；
 *  background = 不移动鼠标、不抢占焦点：UIA 模式级联 + PostMessage 窗口消息投递。 */
export type ComputerUseMode = 'foreground' | 'background';

/** 屏幕边缘发光指示范围（settings.controlGlow）：browser / computer use 工具执行
 *  期间程序窗口四周的品牌色脉冲光晕（渲染层 ControlGlow 覆盖层）。
 *  off = 完全关闭；browser = 仅浏览器控制时点亮；computer = 仅桌面控制时点亮（默认）；
 *  both = 两种控制源都点亮。 */
export type ControlGlowScope = 'off' | 'browser' | 'computer' | 'both';

/** 桌面萌宠显示模式（settings.pet）：
 *  overlay = 覆盖模式：置顶，可盖在其他程序之上（默认，保持现有行为）；
 *  desktop = 桌面模式：不置顶，只出现在桌面、被打开的程序自然遮挡；
 *  off = 关闭萌宠（不创建、不显示）。 */
export type PetMode = 'overlay' | 'desktop' | 'off';

/** 桌面萌宠运行状态心境。 */
export type PetMood =
  | 'idle'
  | 'running'
  | 'analyzing'
  | 'awaiting'
  | 'completed'
  | 'error'
  | 'dragging';

/** 桌面萌宠多任务并发项（供抽屉展开列表点选）。 */
export interface PetTaskItem {
  id: string; // sessionId
  title: string;
  kind: 'working' | 'awaiting' | 'error';
  body: string;
}

/** 桌面萌宠气泡提示载荷。 */
export interface PetBubblePayload {
  id: string;
  kind: 'info' | 'working' | 'analyzing' | 'awaiting' | 'completed' | 'error';
  title: string;
  body?: string;
  sessionId?: string;
  requestId?: string;
  duration?: number;
  /** 多任务并发时的完整活跃任务列表（供展开抽屉展示）。 */
  tasks?: PetTaskItem[];
  /** 是否在气泡出现时默认展开多任务列表（悬停且活跃任务 ≥ 2 时由主进程置位）。 */
  autoExpand?: boolean;
  /** 同步主窗口外观主题，供桌面气泡适配 dark / light / white。 */
  theme?: ResolvedMode;
}

/** 单会话浏览器活动状态（按优先级收敛：待确认 > 操作中 > 最近出错 > 空闲活页）。 */
export type BrowserSessionActivityState = 'awaiting' | 'acting' | 'error' | 'idle';

/** 单会话所持有的页签摘要（用于多页签展开详情与逐页查看；含 Wave 4.1 污点判别联合）。 */
export interface BrowserSessionTabSummaryNormal {
  pageId: string;
  tainted?: false;
  title?: string;
  url?: string;
  /** 是否为该会话当前绑定的动作页（ref.page）。 */
  active: boolean;
  /** builtin 宿主下的页签归属（agent / user）。 */
  tabOwner?: 'user' | 'agent';
  /** 是否支持在内置浏览器中查看。 */
  canReveal: boolean;
}

export interface BrowserSessionTabSummaryTainted {
  pageId: string;
  tainted: true;
  title?: undefined;
  url?: undefined;
  active: boolean;
  tabOwner?: 'user' | 'agent';
  canReveal: false;
}

export type BrowserSessionTabSummary =
  | BrowserSessionTabSummaryNormal
  | BrowserSessionTabSummaryTainted;

/** 渲染层「浏览器活动中心」单会话活动投影。 */
export interface BrowserSessionActivity {
  sessionId: string;
  /** 派生子会话归属的宿主可见会话 ID（如 xagent → 父会话 ID）。 */
  hostSessionId?: string;
  /** 派生子会话附加来源标签（如 Codex · reviewer）。 */
  hostLabel?: string;
  /** 会话首次进入浏览器服务的单调序号，供同优先级桶内防跳动稳定排序。 */
  order: number;
  state: BrowserSessionActivityState;
  /** 当前绑定活页 ID（存在有效活页时填写，供 reveal 身份校验）。 */
  pageId?: string;
  pageTitle?: string;
  pageUrl?: string;
  /** 该会话关联的活跃与休眠页签数。 */
  tabCount: number;
  /** 该会话关联的活跃与休眠页签摘要列表（当前页置首）。 */
  tabs: BrowserSessionTabSummary[];
  /** 在途执行动作摘要（execute 期间更新）。 */
  inFlight?: {
    tool: string;
    summary: string;
    startedAt: number;
  };
  /** 挂起中的浏览器审批摘要（ApprovalBroker 只读快照）。 */
  pendingApproval?: {
    requestId: string;
    summary: string;
    requestedAt: number;
  };
  /** 最近一次已完成/失败的动作。 */
  lastAction?: BrowserActionRecord;
  /** 最近最多 5 条动作记录（最新在前）。 */
  recentActions: BrowserActionRecord[];
  /** 当前绑定活页是否支持内置浏览器查看。 */
  canReveal: boolean;
}

/** 内置浏览器只读查看页面（browserRevealSessionPage）回执。 */
export interface BrowserRevealResult {
  ok: boolean;
  /** dock = 已切至目标 tab，由渲染层展开主窗右侧网页面板；popup = 已激活并置前独立弹出窗。 */
  mode?: 'dock' | 'popup';
  tabId?: string;
  pageId?: string;
  /** 派生子会话 dock 态应切回并展开右侧网页面板的宿主会话 ID。 */
  hostSessionId?: string;
  reason?: 'stale' | 'unsupported' | 'unavailable';
}

/** 渲染层「浏览器」面板状态快照（browserGetState 返回 / browserEvent 全量推送）。 */
export interface BrowserPanelState {
  /** 当前宿主模式（面板据此提示「日常浏览器」语义）。 */
  mode?: BrowserUseMode;
  /** 最近活动的页面所属会话（pageTitle/pageUrl/screenshot 均来自该会话的标签页；
   *  面板 actions 按会话过滤，页面信息可能来自其他会话 —— 渲染层据此打标签）。 */
  focusSessionId?: string;
  status: BrowserServiceStatus;
  /** 焦点页处于秘密凭据污点态时置 true，且严格省略 pageTitle / pageUrl / screenshot。 */
  tainted?: true;
  pageId?: string;
  pageTitle?: string;
  pageUrl?: string;
  /** 最近一张截图（压缩 jpeg data URL）；无 = 尚未截图。 */
  screenshot?: string;
  actions: BrowserActionRecord[];
  /** 工具正在执行中（边缘发光提示用）：execute 进入 true、结束回 false。 */
  acting?: boolean;
  /** 正在观测该画面流的手机设备数（>0 时面板展示「手机观测中」知悉徽标）。 */
  remoteObservers?: number;
  error?: string;
  /** 按会话投影的浏览器活动列表（不含空桶；用于顶栏浏览器活动中心）。 */
  sessions?: BrowserSessionActivity[];
}

/** Computer use 工具分级：read = 截图/桌面控件树（只读，按 PermissionMode 放行）；
 *  write = 键鼠注入/启动应用/快捷键等改变系统状态的动作 —— 必须走审批；
 *  锁屏状态下 write 一律拒绝（SendInput 在 Winlogon 安全桌面下静默丢失）。 */
export type ComputerToolTier = 'read' | 'write';

/** Computer use 审批卡片动作回放/知悉信息（origin='computer' 时随
 *  permission.request 下发）。 */
export interface ComputerActionPreview {
  tool: string;
  tier: ComputerToolTier;
  /** 人类可读动作摘要（坐标/元素名/目标应用；输入文本只给长度，绝不带内容）。 */
  summary: string;
  x?: number;
  y?: number;
  /** 目标元素所在窗口/应用名（审批知悉用）。 */
  targetApp?: string;
  /** 审批时刻抓取的屏幕截图（压缩 jpeg data URL）—— 卡片动作回放用。 */
  previewImage?: string;
  /** 截图外发知悉：将捕获什么、发往哪个模型端点。 */
  outbound?: { captures: string; endpoint: string };
}

/** 受管桌面动作历史记录（摘要-only，同 browser 侧规范）。 */
export interface ComputerActionRecord {
  /** 触发动作的会话（全局单例服务跨会话共享，面板按此过滤）。 */
  sessionId?: string;
  id: string;
  tool: string;
  tier: ComputerToolTier;
  summary: string;
  at: number;
  durationMs?: number;
  ok: boolean;
  error?: string;
}

export type ComputerServiceStatus = 'off' | 'starting' | 'running' | 'error';

/** 远程用户触控注入动作（browser/computer 共用；坐标已换算为目标空间：
 *  browser = CSS 视口像素，computer = 桌面物理像素）。用户亲自操作通道：
 *  不产生审批，审计只记摘要（文本只记长度）。 */
export type RemoteInputAction =
  | { kind: 'click' | 'rightClick'; x: number; y: number }
  | { kind: 'wheel'; x: number; y: number; deltaY: number; deltaX?: number }
  | { kind: 'key'; key: string }
  | { kind: 'text'; text: string };

/** 渲染层「电脑」面板状态快照（computerGetState 返回 / computerEvent 全量推送）。 */
export interface ComputerPanelState {
  /** 当前占用电脑控制的会话（write 独占：首个写动作获取，空闲超时/会话关闭释放）；无 = 空闲。 */
  ownerSessionId?: string;
  /** 派生子会话占用时关联的宿主可见会话 ID（跳转目标）。 */
  ownerHostSessionId?: string;
  /** 派生子会话占用时的来源标签（如 Codex · reviewer）。 */
  ownerHostLabel?: string;
  /** 占用空闲释放时间戳（ms）；无 = 不过期。 */
  ownerExpiresAt?: number;
  status: ComputerServiceStatus;
  /** 当前 Windows 会话是否锁屏（锁屏下 write 工具直接拒绝）。 */
  locked: boolean;
  /** 最近一张屏幕截图（压缩 jpeg data URL）；无 = 尚未截图。 */
  screenshot?: string;
  actions: ComputerActionRecord[];
  /** 工具正在执行中（边缘发光提示用）：execute 进入 true、结束回 false。 */
  acting?: boolean;
  /** 正在观测该画面流的手机设备数（>0 时面板展示「手机观测中」知悉徽标）。 */
  remoteObservers?: number;
  error?: string;
}

/** 审批弹窗危险脚本/命令的 AI 意图与风险解读结果。 */
export interface ScriptExplanation {
  /** 脚本意图的精炼通俗总结（1-2 句话）。 */
  summary: string;
  /** 风险评级：low = 只读/查询/常规构建，medium = 常规文件写入/普通配置变更，high = 递归删除/终止进程/外联下载执行/修改系统关键配置。 */
  riskLevel: 'low' | 'medium' | 'high';
  /** 关键操作特征或潜在风险要点（如：“递归删除目标目录”、“终止指定 PID 进程”）。 */
  risks?: string[];
}

/** 主窗口尺寸/位置记忆（normal bounds；最大化/最小化不覆盖）。 */
export interface WindowBounds {
  x?: number;
  y?: number;
  width: number;
  height: number;
}

/** 通知事件类别（NotificationSettings 开关逐项控制 + 通知中心/悬浮窗共用） */
export type NotificationKind = 'taskComplete' | 'question' | 'error' | 'goal' | 'cron';

/** 应用内通知中心条目（永不丢兜底通道）：事件无论如何落库
 *  notifications.json 并推送渲染层；失焦时另弹自绘悬浮窗（非 OS toast） */
export interface NotificationCenterItem {
  id: string;
  /** 关联会话 id（点击通知定位到该会话/执行现场用） */
  sessionId?: string;
  kind: NotificationKind;
  title: string;
  body: string;
  createdAt: number;
  read: boolean;
  /** 创建时主窗是否聚焦：聚焦期由渲染层 NotificationBanner 浮出气泡，
   *  失焦才弹自绘悬浮窗 */
  focusedAtCreate: boolean;
  /** question 类通知对应的 permission.request 的 requestId：审批/回答完成时
   *  按此精确置已读，避免同会话多张待审批卡互相误清。 */
  requestId?: string;
}

export type AppLanguage = 'zh' | 'en';

export type ThemeMode = 'light' | 'white' | 'dark' | 'system';

/** system 解析后的实际外观值；'white' = 纯白中性浅色（与米色浅色并存，用户显式选择，
 *  system 只解析出 light/dark，永不到 white）。 */
export type ResolvedMode = 'light' | 'white' | 'dark';

/** 渲染进程推给主进程的已解析外观（原生标题栏/窗口底色联动）。 */
export interface WindowAppearance {
  mode: ResolvedMode;
}

/** 文件夹选择器起始位置：'home' = 主目录（~），'roots' = 此电脑根层
 *  （Windows 盘符列表 / posix `/`）。 */
export type FolderPickerStart = 'home' | 'roots';

/** 系统右键菜单「通过 CyberSlots 打开」状态（跨平台；后端由主进程按桌面环境选择）。 */
export interface ContextMenuStatus {
  /** 当前平台/桌面环境是否有集成的落点（Windows 资源管理器、Linux 文件管理器）。 */
  supported: boolean;
  /** 是否已注册（Windows = 注册表键在位；Linux = 文件管理器动作文件在位）。 */
  enabled: boolean;
  /** 注册物绑定的启动路径与当前运行路径是否失配（便携版换目录 / AppImage 升级改名 /
   *  参数被写改，如 `--no-sandbox` 丢失）。 */
  pathMismatch: boolean;
  /** 注册物里已绑定的命令（失配时提示用户）。 */
  registeredPath?: string;
  /** 当前程序可执行文件实际路径。 */
  currentPath: string;
  /** 查询失败（Windows 注册表被安全软件拦截 / Linux 配置文件不可读等）：enabled 是用户
   *  偏好回退值而非实测，状态未知。消费端必须据此提示，严禁把未知态谎报成「关」。 */
  queryFailed?: boolean;
  /** 当前平台标识（`process.platform`）：UI 按平台选文案提示。 */
  platform?: string;
  /** 生效后端的稳定 id（如 `linux-thunar` / `win32-registry`），日志与排查用。 */
  backendId?: string;
  /** 生效后端的本地化显示名（如「Thunar（XFCE）自定义动作」），用于「已接入 XXX」文案。 */
  backendLabel?: string;
  /** 有集成落点但当前不允许写（开发模式不污染用户配置）：开关应禁用并提示「打包版可用」。 */
  readOnly?: boolean;
}

