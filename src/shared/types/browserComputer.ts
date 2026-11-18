// -------------------------------------------------- browser / computer use & pet

import type { BrowserToolTier, ComputerToolTier, ResolvedMode } from '../types';

/** 数据采集工具读取策略（settings.browserUse.devToolsReadPolicy）：
 *  ask = inspect 档逐次审批（可经「本会话允许该域」手工记域）；
 *  session = 首次审批后同 host 本会话免批（localStorage values 除外）；
 *  off = inspect 档工具不进 MCP 清单，引擎不可见（最小暴露面）。 */
export type DevtoolsReadPolicy = 'ask' | 'session' | 'off';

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

/** 渲染层「浏览器」面板状态快照（browserGetState 返回 / browserEvent 全量推送）。 */
export interface BrowserPanelState {
  /** 当前宿主模式（面板据此提示「日常浏览器」语义）。 */
  mode?: BrowserUseMode;
  /** 最近活动的页面所属会话（pageTitle/pageUrl/screenshot 均来自该会话的标签页；
   *  面板 actions 按会话过滤，页面信息可能来自其他会话 —— 渲染层据此打标签）。 */
  focusSessionId?: string;
  status: BrowserServiceStatus;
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
  | { kind: 'wheel'; x: number; y: number; deltaY: number }
  | { kind: 'key'; key: string }
  | { kind: 'text'; text: string };

/** 渲染层「电脑」面板状态快照（computerGetState 返回 / computerEvent 全量推送）。 */
export interface ComputerPanelState {
  /** 当前占用电脑控制的会话（write 独占：首个写动作获取，空闲超时/会话关闭释放）；无 = 空闲。 */
  ownerSessionId?: string;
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
