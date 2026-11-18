// ----------------------------------------------------- extension registry

import type { EngineId } from '../types';

/** 统一扩展管理（skill / MCP）：应用内注册表为唯一事实源（SSOT），按会话
 *  创建时向各引擎投影注入；永不改写任何引擎 live 配置文件（codex.toml /
 *  opencode.json / ~/.claude.json 等保持只读政策）。 */

/** MCP server 传输方式判别联合 —— 杜绝「type=stdio 缺 command」到运行时才炸。 */
export type McpTransport =
  | { type: 'stdio'; command: string; args: string[]; env: Record<string, string> }
  | { type: 'sse'; url: string; headers: Record<string, string> }
  | { type: 'streamableHttp'; url: string; headers: Record<string, string> };

/** MCP 条目可投影的引擎（opencode 无注入面，不入集；kimi 仅 ACP
 *  通道有注入面）。启用一律为 per-engine 显式布尔 —— 新引擎接入时存量条目
 *  默认不挂载，不静默扩权。 */
export type McpEngineId = 'codex' | 'kimi' | 'omp' | 'antigravity' | 'claude' | 'pi';
export type McpEngineFlags = Partial<Record<McpEngineId, boolean>>;

/** MCP tools/list 返回的工具摘要（连接测试成功后缓存到注册表条目）。
 *  inputSchema 原样保留（引擎注入与设置页展示共用）。 */
export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

/** MCP 连接测试结果（主进程直连 stdio/HTTP，不依赖任何引擎会话）。 */
export interface McpTestResult {
  ok: boolean;
  status: 'connected' | 'error' | 'disconnected' | 'timeout';
  /** 失败/超时的人类可读原因（不包含密钥与 env 值）。 */
  error?: string;
  /** 成功时 tools/list 的工具清单；失败为空数组。 */
  tools: McpToolInfo[];
  /** 测试耗时 ms。 */
  ms: number;
}

/** 主窗口尺寸/位置记忆（normal bounds；最大化/最小化不覆盖）。 */
export interface WindowBounds {
  x?: number;
  y?: number;
  width: number;
  height: number;
}

/** MCP 服务器注册表条目（settings.mcpServers）。连接规范与启用态分离：
 *  transport 是连接参数，engines 是「对哪些引擎启用」，启停不丢配置。 */
export interface McpServerEntry {
  id: string;
  name: string;
  transport: McpTransport;
  engines: McpEngineFlags;
  /** 内置条目标记（browser/computer 工具服务层收编）：仅数据与 UI 层 ——
   *  只读展示、不参与注册表投影计算（投影仍由 BrowserService/ComputerService
   *  原链路产生），browserUse/computerUse flag 是其启停的唯一事实源。
   *  持久化里的 builtin 条目不信任（migrate 剔除；读取时按 flag 现合成）。 */
  builtin?: 'browser' | 'computer';
  /** 工具级黑名单（字段先行；Phase 3 与工具清单缓存一起生效）。 */
  disabledTools?: string[];
  /** 最近一次连接测试状态（设置页测试按钮维护）。 */
  lastTestStatus?: McpTestResult['status'] | 'testing';
  /** 最近一次失败原因（人类可读，不含密钥/env 值）。 */
  lastTestError?: string;
  /** 最近一次测试完成时间（ms）。 */
  lastTestAt?: number;
  /** 最近一次成功测试缓存到的工具清单。 */
  tools?: McpToolInfo[];
}

/** 文档附件处理模式：auto = 按引擎/模型能力自动判定；native = 强制走引擎
 *  原生附件通道；extract = 强制客户端本地提取文本后发送。 */
export type DocumentAttachmentMode = 'auto' | 'native' | 'extract';

/** 模型级文档附件覆盖：优先于自动识别与引擎通道默认值。 */
export interface DocumentModelOverride {
  engine: EngineId;
  /** 模型 slug 或通配模式（如 kimi-k3* / provider/model-*）。 */
  modelPattern: string;
  /** native = 强制不提取；extract = 强制本地提取。 */
  mode: 'native' | 'extract';
  /** 可选限定扩展名（小写、含点，如 ['.pdf','.docx']）；空 = 该引擎全部原生文档类型。 */
  extensions?: string[];
}

/** 文档附件处理配置。只有引擎协议层有原生文档通道的组合才需要这些开关：
 *  Kimi KAP（全部 Office/PDF 上传）与 opencode（PDF file part）。其余引擎
 *  当前只能发送路径，模型能力再强也会走本地文本提取。 */
export interface DocumentAttachmentSettings {
  /** Kimi KAP 通道默认策略（无模型级能力元数据，auto = 信任 KAP 原生上传）。 */
  kimiKap: DocumentAttachmentMode;
  /** opencode PDF 默认策略（auto = 有 catalog 能力元数据就自动判定，缺省信任原生）。 */
  opencodePdf: DocumentAttachmentMode;
  /** 模型级覆盖（按 engine + modelPattern 匹配，优先于上面两个默认值）。 */
  overrides: DocumentModelOverride[];
}

/** skill 投影目标：引擎目录 + generic 跨引擎便捷项（~/.agents/skills，
 *  codex/kimi/opencode 加载、claude 不加载）。omp 聚合引擎无本引擎目录、
 *  generic 通道经 omp 聚合推送待实测 —— 暂不开放（UI 置灰）。 */
export type SkillTargetId = 'codex' | 'kimi' | 'claude' | 'opencode' | 'generic';
export type SkillEngineFlags = Partial<Record<SkillTargetId, boolean>>;

export type SkillProjectionMethod = 'symlink' | 'copy';

/** 单次投影的持久化记录 —— 清理以清单为准逐一校验后删除，不做全盘扫描猜测。 */
export interface SkillProjectionRecord {
  target: SkillTargetId;
  path: string;
  method: SkillProjectionMethod;
  /** 投影时刻的 contentHash（copy 模式漂移检测基准）。 */
  hash: string;
}

/** 托管 skill 注册表条目（settings.skills）：实体在 userData/skills/<name>/，
 *  启用 = 投影（symlink 优先、copy 回退）到目标目录；禁用 = 移除自己的投影。 */
export interface ManagedSkillEntry {
  id: string;
  name: string;
  description: string;
  engines: SkillEngineFlags;
  /** 托管目录内容 SHA-256（更新与漂移检测基准）。 */
  contentHash: string;
  installedAt: number;
  projections: SkillProjectionRecord[];
}
