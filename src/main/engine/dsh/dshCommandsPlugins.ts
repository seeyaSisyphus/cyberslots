/**
 * dshCommandsPlugins — DSH 斜杠命令目录拉取 / 派发与插件配置变更 / 加载失败健康回声。
 *
 * 把 `DshAdapter` 中的命令注册表（`commands/list`、`commands/execute`、`commandsReady`
 * 与 epoch 守卫）以及插件目录监控（`pluginManager/listBundles`、`pluginsChangeNoticed`）
 * 收口为独立运行时模块。
 */

import { basename } from 'node:path';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import { readInlineImage } from '../attachments';
import { compatAudit } from '../compatAudit';
import type { CanonicalFrameSink } from '../ir';
import {
  COMMANDS_EXECUTE_ENDPOINT,
  COMMANDS_LIST_ENDPOINT,
  commandsExecuteArgs,
  commandsListArgs,
  dshRpc,
  parseBundleList,
  parseCommandExecution,
  parseCommandList,
  PLUGIN_BUNDLES_LIST_ENDPOINT,
  type DshConnection,
  type DshCommandEntry,
} from './protocol';
import type { DshServerHost } from './DshServerHost';

export interface DshCommandsPluginsHost {
  conn: () => DshConnection | undefined;
  isDisposed: () => boolean;
  getSessionId: () => string;
  emitFrame: CanonicalFrameSink;
  onCommandsChanged: DshServerHost['onCommandsChanged'];
  onPluginsChanged: DshServerHost['onPluginsChanged'];
  runCompact: () => Promise<void>;
  controlTimeoutMs: number;
}

export class DshCommandsPlugins {
  /** **首次**命令目录拉取的落地信号（一次性 promise，冷启动首条 `/命令` 等待它）。 */
  readonly commandsReady: Promise<void>;
  private markCommandsReady: (() => void) | undefined;
  /** 命令注册表变更（`commands/change`）订阅句柄。 */
  private commandsSignalUnsub: (() => void) | undefined;
  /** 命令目录拉取代次（迟到/换代响应据此作废）。 */
  private commandsEpoch = 0;
  /** 最近一次成功归一化的命令条目（派发前检查 `input.attachments`）。 */
  private commandRegistry: DshCommandEntry[] = [];
  /** 插件配置/组合变更（`plugin-manager/changed`）订阅句柄。 */
  private pluginsSignalUnsub: (() => void) | undefined;
  /** 插件加载状态复读代次。 */
  private pluginEpoch = 0;
  /** 「插件配置已变更，请新建会话」是否已提示过（每适配器实例至多一次）。 */
  private pluginsChangeNoticed = false;
  /** 上一次已如实回声的加载失败集合签名（`名字:码` 排序拼接）。 */
  private reportedBundleFailures: string | undefined;

  constructor(private readonly host: DshCommandsPluginsHost) {
    this.commandsReady = new Promise<void>((resolve) => {
      this.markCommandsReady = resolve;
    });
  }

  /** 启动期先订阅命令与插件变更信号、再异步拉取目录并复读插件加载状态。 */
  async startSignals(): Promise<void> {
    this.commandsSignalUnsub?.();
    this.commandsSignalUnsub = this.host.onCommandsChanged(() => void this.refreshCommands());
    void this.refreshCommands();

    this.pluginsSignalUnsub?.();
    this.pluginsSignalUnsub = this.host.onPluginsChanged(() => {
      void this.checkPluginHealth().then((reportedFailure) => {
        if (!reportedFailure) this.noticePluginsChanged();
      });
    });
    await this.checkPluginHealth();
  }

  /** server 换代或重连后重置监听与 epoch（best-effort 重拉，不阻塞发送）。 */
  refreshAfterReconnect(): void {
    void this.refreshCommands();
    void this.checkPluginHealth();
  }

  /** 会话销毁：退订信号并作废所有在途拉取、放行 `commandsReady` 等待者。 */
  dispose(): void {
    this.commandsSignalUnsub?.();
    this.commandsSignalUnsub = undefined;
    this.commandsEpoch++;
    this.markCommandsReady?.();
    this.pluginsSignalUnsub?.();
    this.pluginsSignalUnsub = undefined;
    this.pluginEpoch++;
  }

  /** 拉取命令目录并经 epoch / sessionId 守卫后发布 `commands.update`。 */
  async refreshCommands(): Promise<void> {
    let epoch = 0;
    let sid = '';
    try {
      if (this.host.isDisposed() || !this.host.getSessionId()) return;
      sid = this.host.getSessionId();
      try {
        const conn = this.host.conn();
        if (!conn) return;
        epoch = ++this.commandsEpoch;
        const call = await dshRpc(conn, COMMANDS_LIST_ENDPOINT, commandsListArgs(sid), this.host.controlTimeoutMs).catch(
          (err): { ok: false; transport: string } => ({
            ok: false,
            transport: err instanceof Error ? err.message : String(err),
          }),
        );
        if (epoch !== this.commandsEpoch || this.host.isDisposed() || this.host.getSessionId() !== sid) return;
        if (!call.ok) {
          const message = 'transport' in call ? call.transport : `${call.error.code}: ${call.error.message}`;
          log.warn('dsh', 'commands/list failed — previous directory kept', { sessionId: sid, message });
          compatAudit.record('dsh', 'rejected-method', 'commands/list', message);
          return;
        }
        const parsed = parseCommandList(call.value);
        if (!parsed.ok) {
          log.warn('dsh', 'commands/list malformed — previous directory kept', { sessionId: sid, reason: parsed.reason });
          compatAudit.record('dsh', 'parse-error', 'commands/list:value', parsed.reason);
          return;
        }
        if (parsed.dropped) {
          compatAudit.record('dsh', 'parse-error', 'commands/list:item', `dropped ${parsed.dropped} malformed descriptor(s)`);
          log.warn('dsh', 'commands/list dropped malformed descriptors', { sessionId: sid, dropped: parsed.dropped });
        }
        this.commandRegistry = parsed.commands;
        this.host.emitFrame({ kind: 'commands.update', commands: parsed.commands });
        log.info('dsh', 'command registry fetched', { sessionId: sid, commands: parsed.commands.length });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.warn('dsh', 'commands/list threw', { sessionId: sid, message });
        compatAudit.record('dsh', 'rejected-method', 'commands/list', message);
      }
    } finally {
      if (epoch !== 0 && epoch === this.commandsEpoch && this.host.getSessionId() === sid) {
        this.markCommandsReady?.();
      }
    }
  }

  /**
   * 插件加载失败如实回声；仅当本次刚投递了新的失败公告时返回 `true`。
   *
   * 判据：`BundleInfo.enabled && error`（如被选中但无 patch 的 `{code:'not-bundle'}`）；
   * 未选中条目的诊断不报，能力缺失按 rejected-method 记审计。
   */
  async checkPluginHealth(): Promise<boolean> {
    if (this.host.isDisposed() || !this.host.getSessionId()) return false;
    const sid = this.host.getSessionId();
    try {
      const conn = this.host.conn();
      if (!conn) return false;
      const epoch = ++this.pluginEpoch;
      const call = await dshRpc(conn, PLUGIN_BUNDLES_LIST_ENDPOINT, {}, this.host.controlTimeoutMs).catch(
        (err): { ok: false; transport: string } => ({
          ok: false,
          transport: err instanceof Error ? err.message : String(err),
        }),
      );
      if (epoch !== this.pluginEpoch || this.host.isDisposed() || this.host.getSessionId() !== sid) return false;
      if (!call.ok) {
        const message = 'transport' in call ? call.transport : `${call.error.code}: ${call.error.message}`;
        log.warn('dsh', 'pluginManager/listBundles unavailable — plugin load state not echoed', {
          sessionId: sid,
          message,
        });
        compatAudit.record('dsh', 'rejected-method', PLUGIN_BUNDLES_LIST_ENDPOINT, message);
        return false;
      }
      const parsed = parseBundleList(call.value);
      if (!parsed.ok) {
        log.warn('dsh', 'pluginManager/listBundles malformed — load state not echoed', {
          sessionId: sid,
          reason: parsed.reason,
        });
        compatAudit.record('dsh', 'parse-error', `${PLUGIN_BUNDLES_LIST_ENDPOINT}:value`, parsed.reason);
        return false;
      }
      const signature = parsed.failed
        .map((b) => `${b.name}:${b.code}`)
        .sort()
        .join(',');
      if (signature === this.reportedBundleFailures) return false;
      this.reportedBundleFailures = signature;
      if (!signature) return false;
      const names = parsed.failed.map((b) => b.name).join('、');
      this.host.emitFrame({
        kind: 'system.notice',
        turnId: -1,
        text: L(
          `插件加载失败：${names}。已在 dsh 配置里启用的插件未能生效，请检查该插件的说明或 dsh 的输出。`,
          `Plugin failed to load: ${names}. The plugin enabled in your dsh configuration did not take effect — check the plugin's notes or the dsh output.`,
        ),
      });
      log.warn('dsh', 'configured plugin bundles failed to load', { sessionId: sid, failed: signature });
      compatAudit.record('dsh', 'rejected-method', `plugin-load-failed:${signature}`, signature);
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.warn('dsh', 'pluginManager/listBundles threw', { sessionId: sid, message });
      compatAudit.record('dsh', 'rejected-method', PLUGIN_BUNDLES_LIST_ENDPOINT, message);
      return false;
    }
  }

  /** 引擎注册表斜杠命令派发（`/compact` 无参收口压缩卡，其余查附件准入闸后走 `commands/execute`）。 */
  async command(name: string, args: string, attachments?: string[]): Promise<void> {
    const bare = name.replace(/^\//, '');
    if (bare.trim().toLowerCase() === 'compact' && args.trim() === '' && (attachments?.length ?? 0) === 0) {
      await this.host.runCompact();
      return;
    }
    const submitted: Array<Record<string, unknown>> = [];
    const pathNotes: string[] = [];
    for (const path of attachments ?? []) {
      const img = readInlineImage(path);
      if (img) submitted.push({ type: 'image', mediaType: img.mediaType, data: img.data, name: basename(path) });
      else pathNotes.push(path);
    }
    if (submitted.length) {
      const entry = this.commandRegistry.find((c) => c.name.replace(/^\//, '').trim().toLowerCase() === bare.toLowerCase());
      if (entry && entry.attachments !== true) {
        throw new Error(
          L(`dsh 命令 /${bare} 不接受附件（该命令未声明 input.attachments）`, `dsh command /${bare} does not accept attachments`),
        );
      }
    }
    const line = `/${bare}${args ? ` ${args}` : ''}`;
    const tag = L('[附件]', '[Attachment]');
    const full = pathNotes.length ? [line, ...pathNotes.map((p) => `${tag} ${p}`)].join('\n') : line;
    await this.runSlashCommand(full, `/${bare}`, { attachments: submitted, receipt: true });
  }

  /** 发一条斜杠命令并解析回执（`/goal`、`/compact`、`/plan` 与注册表命令共用）。 */
  async runSlashCommand(
    line: string,
    label: string,
    opts: { timeoutMs?: number; notFound?: string; attachments?: Array<Record<string, unknown>>; receipt?: boolean } = {},
  ): Promise<string> {
    const conn = this.host.conn();
    if (!conn) throw new Error(L('dsh 宿主未就绪', 'dsh host is not ready'));
    const call = await dshRpc(
      conn,
      COMMANDS_EXECUTE_ENDPOINT,
      commandsExecuteArgs(this.host.getSessionId(), line, opts.attachments ?? []),
      opts.timeoutMs ?? this.host.controlTimeoutMs,
    );
    if (!call.ok) {
      const message = 'transport' in call ? call.transport : `${call.error.code}: ${call.error.message}`;
      compatAudit.record('dsh', 'rejected-method', `commands/execute(${label})`, message);
      throw new Error(message);
    }
    const exec = parseCommandExecution(call.value);
    if (!exec.matched) {
      compatAudit.record('dsh', 'rejected-method', `commands/execute(${label})`, 'command not registered');
      throw new Error(opts.notFound ?? L(`dsh 未注册 ${label} 命令`, `dsh has no ${label} command registered`));
    }
    if (!exec.ok) {
      throw new Error(exec.text || L(`${label} 被引擎拒绝`, `${label} was refused by the engine`));
    }
    const receipt = (exec.text ?? '').trim();
    if (opts.receipt && receipt) {
      this.host.emitFrame({ kind: 'system.notice', turnId: -1, text: receipt });
    }
    return receipt;
  }

  /** 插件配置变更的一次性「新建会话才生效」提示。 */
  private noticePluginsChanged(): void {
    if (this.host.isDisposed() || this.pluginsChangeNoticed) return;
    this.pluginsChangeNoticed = true;
    this.host.emitFrame({
      kind: 'system.notice',
      turnId: -1,
      text: L(
        '插件配置已变更：已打开的会话沿用原插件组合，新工具/新命令要新建会话才生效。',
        'Plugin configuration changed: this open session keeps its previous plugin composition — start a new session to pick up new tools or commands.',
      ),
    });
  }
}
