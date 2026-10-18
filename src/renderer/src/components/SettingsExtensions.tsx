/**
 * SettingsExtensions — 统一扩展管理设置页：「MCP 服务器」与「技能」两个 Section。
 *
 * MCP：settings.mcpServers 注册表是 SSOT，UI 直接 commit 编辑；内置
 *   browser/computer 条目由 builtinMcpEntries 按 flag 现合成（只读展示，
 *   开关即 browserUse/computerUse）。注册表变更对进行中会话不生效。
 * 技能：写操作（安装/接管/投影/删除/清理）全部走主进程 skill* IPC（主进程
 *   直写 settings + 维护磁盘投影），渲染层每次 op 成功后 refreshSettings +
 *   重拉 skillState/skillDiscovered。
 * Section/Segmented/Toggle 复用 SettingsView 的导出（双向 import，render 期引用）。
 */

import { useEffect, useMemo, useState } from 'react';
import { Check, Download, FileJson, FolderInput, Import, Pencil, Plus, RefreshCw, Trash2, TriangleAlert, Wrench, X } from 'lucide-react';

import type { AppSettings, EngineId, ManagedSkillEntry, McpEngineId, McpServerEntry, McpTransport, SkillTargetId } from '@shared/types';
import { ENGINE_LABELS } from '@shared/types';
import type { SkillConflictAction, SkillOpResult, SkillStateItem, SlashItem } from '@shared/ipc';
import { BUILTIN_MCP_SERVER_NAMES, MCP_ENGINE_IDS, SKILL_TARGET_IDS, builtinMcpEntries, isValidMcpName, isValidSkillName, validateMcpEntry } from '@shared/extensionRegistry';
import { useT } from '../i18n';
import { rlog } from '../log/logger';
import { useChatStore } from '../store/chatStore';
import { useEscClose } from '../hooks/useEscClose';
import { BrandSpinner } from './brand';
import { Section, Segmented, Toggle } from './SettingsView';
import { IconButton } from './IconButton';

interface ExtPaneProps {
  settings: AppSettings;
  commit: (patch: Partial<AppSettings>) => void;
}

// 行内混排对齐（强制规范）：行容器 items-baseline，图标/chip/spinner/按钮一律 self-center；
// svg 直子的纯图标按钮 flex items-center justify-center。
const INPUT_CLS = 'rounded-lg border border-line bg-bg-input px-2.5 py-1.5 text-ui outline-none placeholder:text-ink-faint';
const KV_INPUT_CLS = 'rounded-lg border border-line bg-bg-input px-2 py-1 font-mono text-[12px] outline-none placeholder:text-ink-faint';
const BTN_CLS = 'flex items-baseline gap-1.5 rounded-lg px-2 py-1 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-40';
const PRIMARY_BTN_CLS = 'flex items-baseline gap-1.5 rounded-lg bg-accent px-3 py-1 text-ui font-medium text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40';
/** 小按钮（20px 定高：text-[11.5px]/leading-16px + py-0.5）——与 text-ui(13/20) 文本行对齐。 */
const SMALL_BTN_CLS = 'flex items-baseline gap-1.5 self-center rounded-lg px-1.5 py-0.5 text-[11.5px] leading-[16px] text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-40';
const ICON_BTN_CLS = 'flex h-5 w-5 items-center justify-center self-center rounded-md text-ink-faint transition hover:bg-bg-hover hover:text-ink';
const CHIP_CLS = 'self-center rounded-full border border-line px-1.5 py-px text-[10px] text-ink-soft';
const WARN_CHIP_CLS = 'self-center rounded bg-warn/15 px-1.5 py-px text-[10px] text-warn';

// ------------------------------------------------------------ MCP 服务器

/** 新建/编辑表单草稿 —— stdio 与 url 系字段分开存，Segmented 切换传输方式。 */
interface McpFormDraft {
  id: string;
  name: string;
  type: McpTransport['type'];
  command: string;
  args: string;
  env: Array<{ k: string; v: string }>;
  url: string;
  headers: Array<{ k: string; v: string }>;
  engines: Record<McpEngineId, boolean>;
  disabledTools: string;
}

function emptyDraft(): McpFormDraft {
  return {
    id: '',
    name: '',
    type: 'stdio',
    command: '',
    args: '',
    env: [],
    url: '',
    headers: [],
    engines: { codex: true, kimi: true, omp: true, 'omp-rpc': true, claude: true },
    disabledTools: '',
  };
}

function draftFromEntry(entry: McpServerEntry): McpFormDraft {
  const tp = entry.transport;
  const engines = {} as Record<McpEngineId, boolean>;
  for (const id of MCP_ENGINE_IDS) engines[id] = entry.engines[id] === true;
  return {
    id: entry.id,
    name: entry.name,
    type: tp.type,
    command: tp.type === 'stdio' ? tp.command : '',
    args: tp.type === 'stdio' ? tp.args.join(' ') : '',
    env: tp.type === 'stdio' ? Object.entries(tp.env).map(([k, v]) => ({ k, v })) : [],
    url: tp.type === 'stdio' ? '' : tp.url,
    headers: tp.type === 'stdio' ? [] : Object.entries(tp.headers).map(([k, v]) => ({ k, v })),
    engines,
    disabledTools: (entry.disabledTools ?? []).join(', '),
  };
}

function kvRecord(rows: Array<{ k: string; v: string }>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const { k, v } of rows) if (k.trim()) out[k.trim()] = v;
  return out;
}

/** 草稿 → 注册表条目（isValidMcpName 前端预检 + validateMcpEntry 兜底）；非法返回错误 i18n key。 */
function draftToEntry(draft: McpFormDraft): { entry: McpServerEntry } | { errorKey: 'mcpNameInvalid' | 'mcpFormRequired' } {
  const name = draft.name.trim();
  if (!isValidMcpName(name)) return { errorKey: 'mcpNameInvalid' };
  const transport: McpTransport =
    draft.type === 'stdio'
      ? { type: 'stdio', command: draft.command.trim(), args: draft.args.split(/\s+/).filter(Boolean), env: kvRecord(draft.env) }
      : { type: draft.type, url: draft.url.trim(), headers: kvRecord(draft.headers) };
  const engines: McpServerEntry['engines'] = {};
  for (const id of MCP_ENGINE_IDS) if (draft.engines[id]) engines[id] = true;
  const disabledTools = draft.disabledTools.split(',').map((s) => s.trim()).filter(Boolean);
  const entry = validateMcpEntry({
    id: draft.id || crypto.randomUUID(),
    name,
    transport,
    engines,
    ...(disabledTools.length ? { disabledTools } : {}),
  });
  if (!entry) return { errorKey: 'mcpFormRequired' };
  return { entry };
}

/** Claude/Cursor 风格 mcpServers JSON 值的宽容映射：type 字段 sse/streamableHttp/http
 *  均可；无 type 时按 command/url 猜测。无法识别返回 undefined（条目计入跳过）。 */
function mapJsonTransport(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const v = raw as Record<string, unknown>;
  const type = typeof v.type === 'string' ? v.type : '';
  if (type === 'stdio' || (!type && typeof v.command === 'string')) {
    return { type: 'stdio', command: v.command, args: Array.isArray(v.args) ? v.args : [], env: v.env };
  }
  if (type === 'sse') return { type: 'sse', url: v.url, headers: v.headers };
  if (type === 'streamableHttp' || type === 'http' || (!type && typeof v.url === 'string')) {
    return { type: 'streamableHttp', url: v.url, headers: v.headers };
  }
  return undefined;
}

/** 键值对编辑器（env / headers）—— value 一律 password 掩码；空 key 行提交时丢弃。 */
function KvEditor({ label, rows, onChange }: { label: string; rows: Array<{ k: string; v: string }>; onChange: (rows: Array<{ k: string; v: string }>) => void }): JSX.Element {
  const t = useT();
  const patchRow = (i: number, p: Partial<{ k: string; v: string }>): void => onChange(rows.map((r, j) => (j === i ? { ...r, ...p } : r)));
  return (
    <div>
      <div className="mb-1 text-[11px] text-ink-faint">{label}</div>
      <div className="space-y-1.5">
        {rows.map((row, i) => (
          <div key={i} className="flex items-baseline gap-1.5">
            <input value={row.k} placeholder={t('mcpKvKey')} onChange={(e) => patchRow(i, { k: e.target.value })} className={`${KV_INPUT_CLS} w-40`} />
            <input type="password" value={row.v} placeholder={t('mcpKvValue')} onChange={(e) => patchRow(i, { v: e.target.value })} className={`${KV_INPUT_CLS} min-w-0 flex-1`} />
            <IconButton bare
            label={t('remove')} onClick={() => onChange(rows.filter((_, j) => j !== i))} className={ICON_BTN_CLS}>
              <X size={12} />
            </IconButton>
          </div>
        ))}
        <button onClick={() => onChange([...rows, { k: '', v: '' }])} className={SMALL_BTN_CLS}>
          <Plus size={12} className="self-center" /> {t('mcpKvAdd')}
        </button>
      </div>
    </div>
  );
}

/** 新建/编辑行内表单（不做路由）。保存 = 前端预检 → onSave 由父级 commit。 */
function McpEntryForm({ initial, existingNames, onSave, onCancel }: {
  initial: McpFormDraft;
  /** 已占用名（编辑态不含自身）。 */
  existingNames: Set<string>;
  onSave: (entry: McpServerEntry) => void;
  onCancel: () => void;
}): JSX.Element {
  const t = useT();
  const [draft, setDraft] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const patch = (p: Partial<McpFormDraft>): void => setDraft((d) => ({ ...d, ...p }));
  const save = (): void => {
    if (existingNames.has(draft.name.trim())) {
      setError(t('mcpNameDup'));
      return;
    }
    const r = draftToEntry(draft);
    if ('errorKey' in r) {
      setError(t(r.errorKey));
      return;
    }
    onSave(r.entry);
  };
  return (
    <div className="space-y-2.5 rounded-xl border border-line bg-bg-panel px-4 py-3">
      <input value={draft.name} placeholder={t('mcpFieldName')} onChange={(e) => patch({ name: e.target.value })} className={`${INPUT_CLS} w-56 font-mono`} />
      <div>
        <div className="mb-1 text-[11px] text-ink-faint">{t('mcpTransportType')}</div>
        <Segmented
          small
          value={draft.type}
          options={[
            { id: 'stdio', label: 'stdio' },
            { id: 'sse', label: 'sse' },
            { id: 'streamableHttp', label: 'streamableHttp' },
          ]}
          onChange={(id) => patch({ type: id as McpFormDraft['type'] })}
        />
      </div>
      {draft.type === 'stdio' ? (
        <>
          <input value={draft.command} placeholder={t('mcpCommand')} onChange={(e) => patch({ command: e.target.value })} className={`${INPUT_CLS} w-full font-mono`} />
          <input value={draft.args} placeholder={t('mcpArgs')} onChange={(e) => patch({ args: e.target.value })} className={`${INPUT_CLS} w-full font-mono`} />
          <KvEditor label={t('mcpEnv')} rows={draft.env} onChange={(env) => patch({ env })} />
        </>
      ) : (
        <>
          <input value={draft.url} placeholder={t('mcpUrl')} onChange={(e) => patch({ url: e.target.value })} className={`${INPUT_CLS} w-full font-mono`} />
          <KvEditor label={t('mcpHeaders')} rows={draft.headers} onChange={(headers) => patch({ headers })} />
        </>
      )}
      <div>
        <div className="mb-1 text-[11px] text-ink-faint">{t('mcpEngines')}</div>
        <div className="flex flex-wrap gap-x-4 gap-y-1.5">
          {MCP_ENGINE_IDS.map((id) => (
            <label key={id} className="flex cursor-pointer items-center gap-1.5">
              <input type="checkbox" checked={draft.engines[id]} onChange={(e) => patch({ engines: { ...draft.engines, [id]: e.target.checked } })} />
              <span className="text-[12px]">{ENGINE_LABELS[id]}</span>
              {id === 'kimi' && <span className="text-[10px] text-ink-faint">{t('mcpKimiAcpOnly')}</span>}
            </label>
          ))}
        </div>
      </div>
      <input value={draft.disabledTools} placeholder={t('mcpDisabledTools')} onChange={(e) => patch({ disabledTools: e.target.value })} className={`${INPUT_CLS} w-full font-mono`} />
      {error && <div className="rounded-md bg-warn/10 px-2.5 py-1 text-[11px] text-warn">{error}</div>}
      <div className="flex items-baseline gap-2 pt-0.5">
        <button onClick={save} className={PRIMARY_BTN_CLS}>
          <Check size={13} className="self-center" /> {t('save')}
        </button>
        <button onClick={onCancel} className={BTN_CLS}>{t('cancel')}</button>
      </div>
    </div>
  );
}

/** JSON 批量导入面板：textarea → 逐条 validateMcpEntry 预检 → 预览 → 确认批量加入。 */
function JsonImportPanel({ existingNames, onImport, onClose }: {
  existingNames: Set<string>;
  onImport: (entries: McpServerEntry[]) => void;
  onClose: () => void;
}): JSX.Element {
  const t = useT();
  const [text, setText] = useState('');
  const [preview, setPreview] = useState<{ ok: McpServerEntry[]; skip: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const parse = (): void => {
    setError(null);
    try {
      const raw: unknown = JSON.parse(text);
      const servers = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>).mcpServers : undefined;
      if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
        setPreview(null);
        setError(t('mcpJsonInvalid'));
        return;
      }
      const ok: McpServerEntry[] = [];
      let skip = 0;
      const taken = new Set(existingNames);
      for (const [name, val] of Object.entries(servers)) {
        const entry = validateMcpEntry({
          id: crypto.randomUUID(),
          name,
          transport: mapJsonTransport(val),
          engines: { codex: true, kimi: true, omp: true, 'omp-rpc': true, claude: true },
        });
        if (entry && !taken.has(entry.name)) {
          ok.push(entry);
          taken.add(entry.name);
        } else skip++;
      }
      setPreview({ ok, skip });
    } catch {
      setPreview(null);
      setError(t('mcpJsonInvalid'));
    }
  };
  return (
    <div className="space-y-2.5 rounded-xl border border-line bg-bg-panel px-4 py-3">
      <p className="text-[11px] leading-5 text-ink-faint">{t('mcpJsonHint')}</p>
      <textarea
        value={text}
        rows={6}
        placeholder='{ "mcpServers": { "my-server": { "command": "npx", "args": ["-y", "my-mcp"] } } }'
        onChange={(e) => {
          setText(e.target.value);
          setPreview(null);
          setError(null);
        }}
        className="w-full rounded-lg border border-line bg-bg-input px-2.5 py-1.5 font-mono text-[12px] outline-none placeholder:text-ink-faint"
      />
      {error && <div className="rounded-md bg-warn/10 px-2.5 py-1 text-[11px] text-warn">{error}</div>}
      {preview && (
        <div className="space-y-1.5">
          <div className="text-[11px] text-ink-faint">{t('mcpJsonPreview', { ok: preview.ok.length, skip: preview.skip })}</div>
          {preview.ok.map((e) => (
            <div key={e.id} className="flex items-baseline gap-2">
              <span className="font-mono text-[12px] leading-[20px]">{e.name}</span>
              <span className="self-center rounded bg-bg-active px-1.5 py-px font-mono text-[10px] text-ink-faint">{e.transport.type}</span>
            </div>
          ))}
        </div>
      )}
      <div className="flex items-baseline gap-2">
        {preview ? (
          <button disabled={preview.ok.length === 0} onClick={() => onImport(preview.ok)} className={PRIMARY_BTN_CLS}>
            <Check size={13} className="self-center" /> {t('mcpJsonConfirm', { n: preview.ok.length })}
          </button>
        ) : (
          <button onClick={parse} className={PRIMARY_BTN_CLS}>{t('mcpJsonParse')}</button>
        )}
        <button onClick={onClose} className={BTN_CLS}>{t('cancel')}</button>
      </div>
    </div>
  );
}

/** 注册表行：名称 + transport 徽标 + 引擎徽标 + 测试连接 + 工具清单。
 *  内置行只读、开关绑 browserUse/computerUse；用户行有测试/编辑/删除。 */
function McpServerRow({ entry, settings, commit, onEdit, onDelete }: {
  entry: McpServerEntry;
  settings: AppSettings;
  commit: (patch: Partial<AppSettings>) => void;
  onEdit: () => void;
  onDelete: () => void;
}): JSX.Element {
  const t = useT();
  const [deleteArmed, setDeleteArmed] = useState(false);
  const [testing, setTesting] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  useEffect(() => {
    if (!deleteArmed) return;
    const timer = setTimeout(() => setDeleteArmed(false), 3000);
    return () => clearTimeout(timer);
  }, [deleteArmed]);
  const engines = MCP_ENGINE_IDS.filter((id) => entry.engines[id] === true);
  const builtinFlag =
    entry.builtin === 'browser'
        ? settings.browserUse.enabled
      : entry.builtin === 'computer'
        ? settings.computerUse
        : entry.builtin === 'vision'
          ? settings.vision.enabled
          : null;
  const status = entry.lastTestStatus;
  const statusCls =
    status === 'connected'
      ? 'bg-ok/15 text-ok'
      : status === 'testing'
        ? 'bg-info/15 text-info'
        : status === 'error' || status === 'timeout' || status === 'disconnected'
          ? 'bg-warn/15 text-warn'
          : '';
  const statusLabel =
    status === 'connected'
      ? t('mcpStatusConnected')
      : status === 'testing'
        ? t('mcpTesting')
        : status === 'timeout'
          ? t('mcpStatusTimeout')
          : status === 'disconnected'
            ? t('mcpStatusDisconnected')
            : status === 'error'
              ? t('mcpStatusError')
              : null;
  const test = async (): Promise<void> => {
    if (testing) return;
    setTesting(true);
    try {
      await window.cyberslots.mcpTest(entry);
      await useChatStore.getState().refreshSettings();
      setToolsOpen(true);
    } catch (err) {
      rlog.error('ui.error', 'mcpTest failed', { name: entry.name }, err);
    } finally {
      setTesting(false);
    }
  };
  const tools = entry.tools ?? [];
  return (
    <div className="px-4 py-2.5">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="font-mono text-ui">{entry.name}</span>
        <span className="self-center rounded bg-bg-active px-1.5 py-px font-mono text-[10px] text-ink-faint">{entry.transport.type}</span>
        {engines.map((id) => (
          <span key={id} className={CHIP_CLS}>{ENGINE_LABELS[id]}</span>
        ))}
        {entry.builtin && <span className="self-center rounded bg-accent/15 px-1.5 py-px text-[10px] text-accent">{t('mcpBuiltinChip')}</span>}
        <span className="flex-1" />
        {statusLabel && (
          <span title={entry.lastTestError} className={'self-center rounded px-1.5 py-px text-[10px] ' + statusCls}>{statusLabel}</span>
        )}
        {tools.length > 0 && (
          <IconButton
            bare
            label={t('mcpTools')}
            onClick={() => setToolsOpen((v) => !v)}
            className="flex items-center gap-1 self-center rounded px-1.5 py-px text-[10px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
          >
            <Wrench size={11} /> {tools.length} {t('mcpTools')}
          </IconButton>
        )}
        <span className="text-[10.5px] text-ink-faint">{t('extNewSession')}</span>
        {builtinFlag !== null ? (
          <span className="self-center">
            <Toggle
              checked={builtinFlag}
              onChange={(v) =>
                commit(
                  entry.builtin === 'browser'
                      ? { browserUse: { ...settings.browserUse, enabled: v } }
                    : entry.builtin === 'computer'
                      ? { computerUse: v }
                      : { vision: { ...settings.vision, enabled: v } },
                )
              }
            />
          </span>
        ) : (
          <>
            <IconButton
              bare
              label={testing ? t('mcpTesting') : t('mcpTest')}
              disabled={testing || entry.builtin === 'vision'}
              onClick={() => void test()}
              className={ICON_BTN_CLS}
            >
              {testing ? <BrandSpinner size={13} color="var(--accent)" className="self-center" /> : <RefreshCw size={13} className="self-center" />}
            </IconButton>
            <IconButton bare
            label={t('extEdit')} onClick={onEdit} className={ICON_BTN_CLS}>
              <Pencil size={13} />
            </IconButton>
            <IconButton
              bare
              label={deleteArmed ? t('confirmDelete') : t('remove')}
              onClick={() => (deleteArmed ? onDelete() : setDeleteArmed(true))}
              className={`${ICON_BTN_CLS} ${deleteArmed ? 'bg-warn/15 text-warn hover:bg-warn/25 hover:text-warn' : ''}`}
            >
              <Trash2 size={13} />
            </IconButton>
          </>
        )}
      </div>
      {toolsOpen && tools.length > 0 && (
        <div className="ml-1 mt-2 space-y-1.5 border-l border-line pl-3">
          {tools.map((tool) => (
            <div key={tool.name} className="flex items-baseline gap-2">
              <span className="shrink-0 font-mono text-[11.5px] leading-[18px] text-ink">{tool.name}</span>
              <span className="min-w-0 flex-1 truncate text-[11px] leading-[18px] text-ink-faint" title={tool.description ?? t('mcpToolNoDesc')}>
                {tool.description ?? t('mcpToolNoDesc')}
              </span>
            </div>
          ))}
        </div>
      )}
      {toolsOpen && tools.length === 0 && status === 'connected' && (
        <div className="ml-1 mt-2 border-l border-line pl-3 text-[11px] leading-[18px] text-ink-faint">{t('mcpToolsEmpty')}</div>
      )}
    </div>
  );
}

export function McpServersSection({ settings, commit }: ExtPaneProps): JSX.Element {
  const t = useT();
  const enabled = settings.mcpManager;
  const [dropped, setDropped] = useState(0);
  const [form, setForm] = useState<{ mode: 'new' } | { mode: 'edit'; entry: McpServerEntry } | null>(null);
  const [jsonOpen, setJsonOpen] = useState(false);
  const [importing, setImporting] = useState<'codex' | 'claude' | null>(null);
  const [notice, setNotice] = useState<{ warn: boolean; text: string } | null>(null);

  useEffect(() => {
    void window.cyberslots.extensionRegistryDropped().then((d) => setDropped(d.mcp)).catch(() => undefined);
  }, []);

  const entries = useMemo(() => [...builtinMcpEntries(settings), ...settings.mcpServers], [settings]);

  const saveEntry = (entry: McpServerEntry): void => {
    const exists = settings.mcpServers.some((e) => e.id === entry.id);
    commit({ mcpServers: exists ? settings.mcpServers.map((e) => (e.id === entry.id ? entry : e)) : [...settings.mcpServers, entry] });
    setForm(null);
    setNotice(null);
  };

  const importEngine = async (engine: 'codex' | 'claude'): Promise<void> => {
    setImporting(engine);
    setNotice(null);
    try {
      const res = await window.cyberslots.mcpImportEngine(engine);
      if (res.error) {
        setNotice({ warn: true, text: t('mcpImportError', { msg: res.error }) });
        return;
      }
      // 按 name 去重：已有注册表条目（含本次批量内重复）跳过计数
      const taken = new Set(settings.mcpServers.map((e) => e.name));
      const fresh = res.entries.filter((e) => !taken.has(e.name));
      const dup = res.entries.length - fresh.length;
      if (fresh.length > 0) commit({ mcpServers: [...settings.mcpServers, ...fresh] });
      setNotice({
        warn: false,
        text: [
          t('mcpImportDone', { n: fresh.length }),
          res.skipped > 0 ? t('mcpImportSkipped', { n: res.skipped }) : '',
          dup > 0 ? t('mcpImportDupSkipped', { n: dup }) : '',
        ]
          .filter(Boolean)
          .join(' · '),
      });
    } catch (e) {
      rlog.error('ui.error', 'mcpImportEngine failed', { engine }, e);
      setNotice({ warn: true, text: t('mcpImportError', { msg: e instanceof Error ? e.message : String(e) }) });
    } finally {
      setImporting(null);
    }
  };

  const existingNames = new Set([...settings.mcpServers.map((e) => e.name), ...Object.values(BUILTIN_MCP_SERVER_NAMES)]);
  const formNames = new Set(existingNames);
  if (form?.mode === 'edit') formNames.delete(form.entry.name);

  return (
    <Section title={t('mcpSection')}>
      <div className="space-y-3">
        <div className="flex items-center justify-between gap-6 rounded-xl border border-line px-4 py-3">
          <div className="min-w-0 flex-1">
            <div className="text-ui font-medium">{t('mcpManagerLabel')}</div>
            <div className="mt-0.5 text-[11.5px] text-ink-faint">{t('mcpManagerHint')}</div>
          </div>
          <Toggle checked={settings.mcpManager} onChange={(v) => commit({ mcpManager: v })} />
        </div>
        {dropped > 0 && (
          <div className="flex items-baseline gap-1.5 rounded-xl border border-warn/40 bg-warn/10 px-4 py-2 text-[11.5px] text-warn">
            <TriangleAlert size={12} className="self-center" />
            {t('extDroppedWarn', { n: dropped })}
          </div>
        )}
        <div className={`space-y-3 ${enabled ? '' : 'pointer-events-none opacity-50'}`}>
          <div className="flex flex-wrap items-baseline gap-2">
            <button
              onClick={() => {
                setForm({ mode: 'new' });
                setJsonOpen(false);
                setNotice(null);
              }}
              className={BTN_CLS}
            >
              <Plus size={13} className="self-center" /> {t('mcpAddBtn')}
            </button>
            <button
              onClick={() => {
                setJsonOpen((v) => !v);
                setForm(null);
                setNotice(null);
              }}
              className={BTN_CLS}
            >
              <FileJson size={13} className="self-center" /> {t('mcpJsonBtn')}
            </button>
            <span className="flex-1" />
            <button disabled={importing !== null} onClick={() => void importEngine('codex')} className={BTN_CLS}>
              {importing === 'codex' ? <BrandSpinner size={13} color="var(--accent)" className="self-center" /> : <Import size={13} className="self-center" />} {t('mcpImportCodex')}
            </button>
            <button disabled={importing !== null} onClick={() => void importEngine('claude')} className={BTN_CLS}>
              {importing === 'claude' ? <BrandSpinner size={13} color="var(--accent)" className="self-center" /> : <Import size={13} className="self-center" />} {t('mcpImportClaude')}
            </button>
          </div>
          {notice && <div className={`rounded-md px-2.5 py-1 text-[11px] ${notice.warn ? 'bg-warn/10 text-warn' : 'bg-bg-input text-ink-soft'}`}>{notice.text}</div>}
          {jsonOpen && (
            <JsonImportPanel
              existingNames={existingNames}
              onImport={(fresh) => {
                if (fresh.length > 0) commit({ mcpServers: [...settings.mcpServers, ...fresh] });
                setJsonOpen(false);
                setNotice({ warn: false, text: t('mcpImportDone', { n: fresh.length }) });
              }}
              onClose={() => setJsonOpen(false)}
            />
          )}
          {form && (
            // key 强制重挂载：切换编辑对象/新建时草稿整体重置（useState(initial) 不随 prop 更新）
            <McpEntryForm key={form.mode === 'edit' ? form.entry.id : 'new'} initial={form.mode === 'new' ? emptyDraft() : draftFromEntry(form.entry)} existingNames={formNames} onSave={saveEntry} onCancel={() => setForm(null)} />
          )}
          <div className="rounded-xl border border-line">
            {entries.map((entry, i) => (
              <div key={entry.id} className={i > 0 ? 'border-t border-line/60' : ''}>
                <McpServerRow
                  entry={entry}
                  settings={settings}
                  commit={commit}
                  onEdit={() => {
                    setForm({ mode: 'edit', entry });
                    setJsonOpen(false);
                    setNotice(null);
                  }}
                  onDelete={() => commit({ mcpServers: settings.mcpServers.filter((e) => e.id !== entry.id) })}
                />
              </div>
            ))}
          </div>
          {settings.mcpServers.length === 0 && <p className="text-[11px] leading-5 text-ink-faint">{t('mcpEmpty')}</p>}
        </div>
        {!enabled && <p className="text-[11px] leading-5 text-ink-faint">{t('mcpManagerOffHint')}</p>}
      </div>
    </Section>
  );
}

// ------------------------------------------------------------ 技能

/** 托管 skill 行：五目标勾选 + 漂移/缺失警示 + 行内改名改描述 + 两次点击删除。 */
function ManagedSkillRow({ entry, overlay, busyKey, onToggleTarget, onReproject, onUpdateMeta, onDelete }: {
  entry: ManagedSkillEntry;
  overlay: SkillStateItem | undefined;
  busyKey: string | null;
  onToggleTarget: (target: SkillTargetId, on: boolean) => void;
  onReproject: () => void;
  onUpdateMeta: (patch: { name?: string; description?: string }) => Promise<boolean>;
  onDelete: () => void;
}): JSX.Element {
  const t = useT();
  const [editing, setEditing] = useState(false);
  const [nameDraft, setNameDraft] = useState(entry.name);
  const [descDraft, setDescDraft] = useState(entry.description);
  const [editErr, setEditErr] = useState<string | null>(null);
  const [deleteArmed, setDeleteArmed] = useState(false);
  useEffect(() => {
    if (!deleteArmed) return;
    const timer = setTimeout(() => setDeleteArmed(false), 3000);
    return () => clearTimeout(timer);
  }, [deleteArmed]);

  const drifted = overlay?.driftedTargets.length ?? 0;
  const reprojectBusy = busyKey === `${entry.id}:reproject`;
  const metaBusy = busyKey === `${entry.id}:meta`;

  const saveMeta = async (): Promise<void> => {
    const name = nameDraft.trim();
    if (name !== entry.name && !isValidSkillName(name)) {
      setEditErr(t('skillNameInvalid'));
      return;
    }
    setEditErr(null);
    const ok = await onUpdateMeta({ name, description: descDraft.trim() });
    if (ok) setEditing(false);
  };

  return (
    <div className="mt-2.5 border-t border-line/60 pt-2.5">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="font-mono text-ui">{entry.name}</span>
        {overlay?.missing && <span className={WARN_CHIP_CLS}>{t('skillMissingChip')}</span>}
        {drifted > 0 && <span className={WARN_CHIP_CLS}>{t('skillDriftChip')}</span>}
        {drifted > 0 && (
          <button onClick={onReproject} disabled={busyKey !== null} className={SMALL_BTN_CLS}>
            {reprojectBusy ? <BrandSpinner size={12} color="var(--accent)" className="self-center" /> : <RefreshCw size={11} className="self-center" />} {t('skillReproject')}
          </button>
        )}
        <span className="flex-1" />
        <IconButton
          bare
          label={t('extEdit')}
          onClick={() => {
            setEditing((v) => !v);
            setNameDraft(entry.name);
            setDescDraft(entry.description);
            setEditErr(null);
          }}
          className={ICON_BTN_CLS}
        >
          <Pencil size={13} />
        </IconButton>
        <IconButton
          bare
          label={deleteArmed ? t('confirmDelete') : t('remove')}
          onClick={() => (deleteArmed ? onDelete() : setDeleteArmed(true))}
          className={`${ICON_BTN_CLS} ${deleteArmed ? 'bg-warn/15 text-warn hover:bg-warn/25 hover:text-warn' : ''}`}
        >
          <Trash2 size={13} />
        </IconButton>
      </div>
      {editing ? (
        <div className="mt-1.5 space-y-1.5">
          <input value={nameDraft} placeholder={t('skillNamePlaceholder')} onChange={(e) => setNameDraft(e.target.value)} className={`${INPUT_CLS} w-56 font-mono`} />
          <input value={descDraft} placeholder={t('skillDescPlaceholder')} onChange={(e) => setDescDraft(e.target.value)} className={`${INPUT_CLS} w-full`} />
          {editErr && <div className="rounded-md bg-warn/10 px-2.5 py-1 text-[11px] text-warn">{editErr}</div>}
          <div className="flex items-baseline gap-2">
            <button disabled={metaBusy} onClick={() => void saveMeta()} className={PRIMARY_BTN_CLS}>
              {metaBusy ? <BrandSpinner size={13} color="#fff" className="self-center" /> : <Check size={13} className="self-center" />} {t('save')}
            </button>
            <button onClick={() => setEditing(false)} className={BTN_CLS}>{t('cancel')}</button>
          </div>
        </div>
      ) : (
        entry.description !== '' && <div className="mt-0.5 text-[11.5px] text-ink-faint">{entry.description}</div>
      )}
      <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1.5">
        {SKILL_TARGET_IDS.map((target) => {
          const busy = busyKey === `${entry.id}:${target}`;
          return (
            <label key={target} className="flex cursor-pointer items-center gap-1.5">
              {busy ? (
                <BrandSpinner size={13} color="var(--accent)" />
              ) : (
                <input type="checkbox" checked={entry.engines[target] === true} disabled={busyKey !== null} onChange={(e) => onToggleTarget(target, e.target.checked)} />
              )}
              <span className="text-[12px]">{target === 'generic' ? t('skillTargetGeneric') : ENGINE_LABELS[target as EngineId]}</span>
              {target === 'generic' && <span className="text-[10px] text-ink-faint">{t('skillTargetGenericNote')}</span>}
            </label>
          );
        })}
      </div>
    </div>
  );
}

/** 发现列表行（只读）：名称 + 来源徽标（引擎/通用 + scope）+ 描述 + 接管。 */
function DiscoveredSkillRow({ item, busy, onAdopt }: { item: SlashItem; busy: boolean; onAdopt: () => void }): JSX.Element {
  const t = useT();
  return (
    <div className="mt-2 flex flex-wrap items-baseline gap-x-2 gap-y-1 border-t border-line/60 pt-2">
      <span className="font-mono text-ui">{item.name}</span>
      <span className={CHIP_CLS}>{item.engine === 'generic' ? t('skillSourceGeneric') : ENGINE_LABELS[item.engine]}</span>
      <span className="text-[10.5px] text-ink-faint">{item.scope === 'global' ? t('skillScopeGlobal') : t('skillScopeProject')}</span>
      <span className="min-w-0 flex-1 truncate text-[11px] text-ink-faint" title={item.path}>
        {item.description}
      </span>
      <button disabled={busy} onClick={onAdopt} className={SMALL_BTN_CLS}>
        {busy ? <BrandSpinner size={12} color="var(--accent)" className="self-center" /> : <Download size={11} className="self-center" />} {t('skillAdopt')}
      </button>
    </div>
  );
}

/** 冲突三选弹层：目标目录已存在非我方投影 → 重命名安装 / 接管现有 / 取消。 */
function SkillConflictDialog({ conflict, onClose, onResolved }: {
  conflict: { id: string; target: SkillTargetId; path: string };
  onClose: () => void;
  onResolved: () => Promise<void>;
}): JSX.Element {
  const t = useT();
  const [mode, setMode] = useState<'pick' | 'rename'>('pick');
  const [newName, setNewName] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const choose = async (action: SkillConflictAction): Promise<void> => {
    if (busy) return;
    const name = newName.trim();
    if (action === 'rename-install' && !isValidSkillName(name)) {
      setErr(t('skillNameInvalid'));
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      const res = await window.cyberslots.skillResolveConflict(conflict.id, conflict.target, action, action === 'rename-install' ? name : undefined);
      if (res.ok) {
        onClose();
        await onResolved();
        return;
      }
      // 重命名仍撞名：留在弹层内提示（conflict.path 是撞名目标路径）
      if ('conflict' in res) setErr(res.conflict.path);
      else setErr(t('skillOpError', { msg: res.error }));
    } catch (e) {
      rlog.error('ui.error', 'skillResolveConflict failed', { id: conflict.id, action }, e);
      setErr(t('skillOpError', { msg: e instanceof Error ? e.message : String(e) }));
    } finally {
      setBusy(false);
    }
  };

  useEscClose(true, () => {
    void choose('cancel');
  });

  const targetLabel = conflict.target === 'generic' ? t('skillSourceGeneric') : ENGINE_LABELS[conflict.target as EngineId];

  return (
    /* 冲突弹层带重命名输入：点击空白处不关闭（防误触丢失输入的新名字并取消安装） */
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/30">
      <div onClick={(e) => e.stopPropagation()} className="w-[460px] rounded-2xl border border-line bg-bg p-5 shadow-2xl">
        <div className="mb-1 flex items-baseline gap-2">
          <TriangleAlert size={14} className="self-center text-warn" />
          <span className="text-sm font-semibold">{t('skillConflictTitle')}</span>
        </div>
        <div className="mb-3 text-[12px] leading-5 text-ink-soft">
          {t('skillConflictBody', { target: targetLabel })}
          <span className="mt-0.5 block break-all font-mono text-[11px] text-ink-faint">{conflict.path}</span>
        </div>
        {mode === 'rename' && (
          <input
            autoFocus
            value={newName}
            placeholder={t('skillConflictNewName')}
            onChange={(e) => {
              setNewName(e.target.value);
              setErr(null);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void choose('rename-install');
            }}
            className={`${INPUT_CLS} mb-3 w-full font-mono`}
          />
        )}
        {err && <div className="mb-3 break-all rounded-md bg-warn/10 px-2.5 py-1 text-[11px] text-warn">{err}</div>}
        <div className="flex items-baseline justify-end gap-2">
          {mode === 'pick' ? (
            <>
              <button disabled={busy} onClick={() => setMode('rename')} className={BTN_CLS}>
                {t('skillConflictRename')}
              </button>
              <button disabled={busy} onClick={() => void choose('adopt-existing')} className={BTN_CLS}>
                {busy ? <BrandSpinner size={13} color="var(--accent)" className="self-center" /> : null}
                {t('skillConflictAdopt')}
              </button>
              <button disabled={busy} onClick={() => void choose('cancel')} className={BTN_CLS}>
                {t('cancel')}
              </button>
            </>
          ) : (
            <>
              <button disabled={busy} onClick={() => void choose('rename-install')} className={PRIMARY_BTN_CLS}>
                {busy ? <BrandSpinner size={13} color="#fff" className="self-center" /> : <Check size={13} className="self-center" />} {t('skillConflictRename')}
              </button>
              <button disabled={busy} onClick={() => setMode('pick')} className={BTN_CLS}>
                {t('cancel')}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export function SkillsSection({ settings, commit }: ExtPaneProps): JSX.Element {
  const t = useT();
  const refreshSettings = useChatStore((s) => s.refreshSettings);
  const enabled = settings.skillManager;
  const [dropped, setDropped] = useState(0);
  const [stateMap, setStateMap] = useState<Map<string, SkillStateItem>>(new Map());
  const [discovered, setDiscovered] = useState<SlashItem[]>([]);
  // 全局 op 串行锁（`${id}:${target}` / `${id}:reproject|meta|delete` / `adopt:${path}`）——
  // 投影写操作不并发，避免主进程 settings 写入交错。
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ warn: boolean; text: string } | null>(null);
  const [installing, setInstalling] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [cleanArmed, setCleanArmed] = useState(false);
  const [conflict, setConflict] = useState<{ id: string; target: SkillTargetId; path: string } | null>(null);

  const reload = async (): Promise<void> => {
    const [st, disc] = await Promise.all([window.cyberslots.skillState(), window.cyberslots.skillDiscovered()]);
    setStateMap(new Map(st.map((s) => [s.entry.id, s])));
    setDiscovered(disc.filter((d) => !d.managed));
  };

  useEffect(() => {
    void window.cyberslots.extensionRegistryDropped().then((d) => setDropped(d.skills)).catch(() => undefined);
    reload().catch((e) => rlog.error('ui.error', 'skill state load failed', undefined, e));
  }, []);

  /** skill 写操作后主进程已直写 settings：重拉注册表 + 运行态叠加 + 发现列表。 */
  const afterOp = async (): Promise<void> => {
    await refreshSettings();
    await reload();
  };

  const failText = (msg: string): void => setNotice({ warn: true, text: t('skillOpError', { msg }) });

  /** 统一 op 结果处理：ok → afterOp；conflict → 三选弹层；error → 提示。返回是否 ok。 */
  const handleOp = async (id: string, res: SkillOpResult): Promise<boolean> => {
    if (res.ok) {
      await afterOp();
      return true;
    }
    if ('conflict' in res) setConflict({ id, target: res.conflict.target, path: res.conflict.path });
    else failText(res.error);
    return false;
  };

  const runOp = async (key: string, id: string, op: () => Promise<SkillOpResult>): Promise<boolean> => {
    setBusyKey(key);
    setNotice(null);
    try {
      return await handleOp(id, await op());
    } catch (e) {
      rlog.error('ui.error', 'skill op failed', { key }, e);
      failText(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      setBusyKey(null);
    }
  };

  const install = async (): Promise<void> => {
    setInstalling(true);
    setNotice(null);
    try {
      const res = await window.cyberslots.skillInstall();
      // error==='canceled' = 用户取消目录选择框 —— 静默
      if (res.ok) await afterOp();
      else if (res.error && res.error !== 'canceled') failText(res.error);
    } catch (e) {
      rlog.error('ui.error', 'skillInstall failed', undefined, e);
      failText(e instanceof Error ? e.message : String(e));
    } finally {
      setInstalling(false);
    }
  };

  const cleanup = async (): Promise<void> => {
    setCleaning(true);
    setNotice(null);
    try {
      const res = await window.cyberslots.skillCleanupAll();
      if (res.ok) {
        setNotice({ warn: false, text: t('skillCleanupDone', { n: res.removed }) });
        await afterOp();
      } else {
        failText(res.error ?? 'cleanup');
      }
    } catch (e) {
      rlog.error('ui.error', 'skillCleanupAll failed', undefined, e);
      failText(e instanceof Error ? e.message : String(e));
    } finally {
      setCleaning(false);
      setCleanArmed(false);
    }
  };

  const adopt = (item: SlashItem): void => {
    const key = `adopt:${item.path}`;
    setBusyKey(key);
    setNotice(null);
    window.cyberslots
      .skillAdopt(item.path)
      .then(async (res) => {
        if (res.ok) await afterOp();
        else if (res.error && res.error !== 'canceled') failText(res.error);
      })
      .catch((e: unknown) => {
        rlog.error('ui.error', 'skillAdopt failed', undefined, e);
        failText(e instanceof Error ? e.message : String(e));
      })
      .finally(() => setBusyKey(null));
  };

  useEffect(() => {
    if (!cleanArmed) return;
    const timer = setTimeout(() => setCleanArmed(false), 3000);
    return () => clearTimeout(timer);
  }, [cleanArmed]);

  return (
    <Section title={t('skillSection')}>
      <div className="space-y-3">
        <div className="flex items-center justify-between gap-6 rounded-xl border border-line px-4 py-3">
          <div className="min-w-0 flex-1">
            <div className="text-ui font-medium">{t('skillManagerLabel')}</div>
            <div className="mt-0.5 text-[11.5px] text-ink-faint">{t('skillManagerHint')}</div>
          </div>
          <Toggle checked={settings.skillManager} onChange={(v) => commit({ skillManager: v })} />
        </div>
        {dropped > 0 && (
          <div className="flex items-baseline gap-1.5 rounded-xl border border-warn/40 bg-warn/10 px-4 py-2 text-[11.5px] text-warn">
            <TriangleAlert size={12} className="self-center" />
            {t('extDroppedWarn', { n: dropped })}
          </div>
        )}
        <div className={`space-y-3 ${enabled ? '' : 'pointer-events-none opacity-50'}`}>
          {notice && <div className={`rounded-md px-2.5 py-1 text-[11px] ${notice.warn ? 'bg-warn/10 text-warn' : 'bg-bg-input text-ink-soft'}`}>{notice.text}</div>}
          <div className="rounded-xl border border-line px-4 py-3">
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
              <span className="text-[11px] font-medium leading-[20px] text-ink-faint">{t('skillManagedList')}</span>
              <span className="text-[10.5px] text-ink-faint">· {t('skillNewSessionHint')}</span>
              <span className="flex-1" />
              <button disabled={installing || cleaning} onClick={() => void install()} className={SMALL_BTN_CLS}>
                {installing ? <BrandSpinner size={12} color="var(--accent)" className="self-center" /> : <FolderInput size={12} className="self-center" />} {t('skillInstallBtn')}
              </button>
              <button
                disabled={installing || cleaning}
                onClick={() => (cleanArmed ? void cleanup() : setCleanArmed(true))}
                className={`${SMALL_BTN_CLS} ${cleanArmed ? 'text-warn hover:text-warn' : ''}`}
              >
                {cleaning ? <BrandSpinner size={12} color="var(--err)" className="self-center" /> : <Trash2 size={12} className="self-center" />}
                {cleanArmed ? t('skillCleanupConfirm') : t('skillCleanupBtn')}
              </button>
            </div>
            {/* omp 聚合引擎无本引擎目录、generic 通道待实测 —— 不是合法 target，仅置灰说明 */}
            <div className="mt-1 text-[10.5px] text-ink-faint/70">{t('skillOmpNote')}</div>
            {settings.skills.length === 0 ? (
              <div className="mt-2 text-[11.5px] text-ink-faint">{t('skillEmpty')}</div>
            ) : (
              settings.skills.map((entry) => (
                <ManagedSkillRow
                  key={entry.id}
                  entry={entry}
                  overlay={stateMap.get(entry.id)}
                  busyKey={busyKey}
                  onToggleTarget={(target, on) => void runOp(`${entry.id}:${target}`, entry.id, () => window.cyberslots.skillSetTarget(entry.id, target, on))}
                  onReproject={() => void runOp(`${entry.id}:reproject`, entry.id, () => window.cyberslots.skillReproject(entry.id))}
                  onUpdateMeta={(patch) => runOp(`${entry.id}:meta`, entry.id, () => window.cyberslots.skillUpdateMeta(entry.id, patch))}
                  onDelete={() => void runOp(`${entry.id}:delete`, entry.id, () => window.cyberslots.skillDelete(entry.id))}
                />
              ))
            )}
          </div>
          {discovered.length > 0 && (
            <div className="rounded-xl border border-line px-4 py-3">
              <div className="text-[11px] font-medium text-ink-faint">{t('skillDiscoveredList')}</div>
              {discovered.map((item) => (
                <DiscoveredSkillRow key={`${item.engine}:${item.scope}:${item.path}`} item={item} busy={busyKey === `adopt:${item.path}`} onAdopt={() => adopt(item)} />
              ))}
            </div>
          )}
        </div>
        {!enabled && <p className="text-[11px] leading-5 text-ink-faint">{t('skillManagerOffHint')}</p>}
      </div>
      {conflict && <SkillConflictDialog conflict={conflict} onClose={() => setConflict(null)} onResolved={afterOp} />}
    </Section>
  );
}
