/**
 * Slash commands, MCP/skills registry, skill proposals, managed browser/computer, terminal & HTML preview IPC domain registration.
 */

import { app, BrowserWindow, dialog } from 'electron';
import { join } from 'node:path';
import type { HtmlPreviewPublishRequest, SkillConflictAction, SkillProposalSaveFailureCode, SkillProposalSaveRequest, SkillProposalSaveResult, SkillProposalStatusRequest, SkillProposalStatusResult, SlashListRequest } from '@shared/ipc';
import { IPC } from '@shared/ipc';
import { isErrorToolResultText, validateProposal } from '@shared/skillProposal';
import type { SkillTargetId } from '@shared/types';
import { DialogDirKey, rememberDirFrom, withRememberedDir } from '../dialogDir';
import { importEngineMcpConfig } from '../extension/mcpImport';
import { testMcpServer } from '../extension/mcpTest';
import { normalizeExpectedHash, skillProposalStatuses } from '../extension/skillProposalStatus';
import { openPreviewExternal, publishPreview, releasePreview, savePreviewAs } from '../preview/PreviewProtocol';
import { listSlashItems } from '../slash/slashService';
import { handleIpc as handle } from '../util/ipcHandle';
import { nativePickFallback, type IpcRegisterContext } from './types';

/** 技能提案保存的结构化失败（主进程不向 IPC 抛异常）。 */
function saveProposalFailure(code: SkillProposalSaveFailureCode, error: string): SkillProposalSaveResult {
  return { ok: false, code, error };
}

export function registerExtensionIpc({
  sessions,
  settings,
  skillService,
  browser,
  computer,
  terminal,
  broadcastSettings,
}: IpcRegisterContext): void {
  // 斜线命令候选（skills/commands 目录扫描，纯只读）。skillManager 开时叠加
  // 「受管」标记（realpath 解析进 userData/skills 托管根的投影项）。
  // 额外工作区根由主进程按 sessionId 解析（与引擎 spawn 侧同源）——多根会话
  // 里引擎会从其余根加载技能，菜单必须同样扫到并回贴来源，否则误标「引擎」。
  handle(IPC.slashList, (_e, req: SlashListRequest) =>
    listSlashItems(
      req.cwd,
      req.engine,
      req.pushedCommands,
      settings.get().skillManager ? join(app.getPath('userData'), 'skills') : undefined,
      req.sessionId ? sessions.extraRootsOf(req.sessionId) : [],
    ),
  );

  // 统一扩展管理（skill / MCP 注册表）：丢弃计数 / 引擎配置只读导入 / skill CRUD+投影。
  handle(IPC.extensionRegistryDropped, () => settings.registryDropped());
  handle(IPC.mcpImportEngine, (_e, engine: 'codex' | 'claude') => importEngineMcpConfig(engine));
  handle(IPC.mcpTest, async (_e, entry) => {
    const result = await testMcpServer(entry);
    const next = settings.get().mcpServers.map((e) =>
      e.id === entry.id
        ? {
            ...e,
            lastTestStatus: result.status,
            lastTestAt: Date.now(),
            ...(result.ok
              ? { tools: result.tools, lastTestError: undefined }
              : { lastTestError: result.error }),
          }
        : e,
    );
    settings.set({ mcpServers: next });
    return result;
  });
  handle(IPC.skillState, () => skillService.state());
  handle(IPC.skillDiscovered, () => skillService.discovered());
  handle(IPC.skillInstall, async (e, path?: string) => {
    let dir = path;
    if (!dir) {
      const win = BrowserWindow.fromWebContents(e.sender);
      // 同 dialogPickFolder：回填上次选过的目录，绕开 Electron 43 的「下载目录」默认。
      const opts = {
        ...withRememberedDir(DialogDirKey.PickFolder, nativePickFallback(settings)),
        properties: ['openDirectory' as const],
      };
      const result = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
      if (result.canceled || !result.filePaths[0]) return { ok: false, error: 'canceled' };
      rememberDirFrom(DialogDirKey.PickFolder, result);
      dir = result.filePaths[0];
    }
    return skillService.install(dir);
  });
  handle(IPC.skillUpdateMeta, (_e, id: string, patch: { name?: string; description?: string }) =>
    skillService.updateMeta(id, patch),
  );
  handle(IPC.skillSetTarget, (_e, id: string, target: SkillTargetId, enabled: boolean) =>
    skillService.setTarget(id, target, enabled),
  );
  handle(IPC.skillResolveConflict, (_e, id: string, target: SkillTargetId, action: SkillConflictAction, newName?: string) =>
    skillService.resolveConflict(id, target, action, newName),
  );
  handle(IPC.skillDelete, (_e, id: string) => skillService.delete(id));
  handle(IPC.skillAdopt, (_e, path: string) => skillService.adopt(path));
  handle(IPC.skillReproject, (_e, id: string, target?: SkillTargetId) => skillService.reproject(id, target));
  handle(IPC.skillCleanupAll, () => skillService.cleanupAll());

  // 技能提案（Claude ProposeSkills）保存：**渲染层只传定位信息**。
  // 主进程按 messageId 从 SessionManager 回读权威消息，校验卡终态后取提案正文；
  // 渲染层传来的 name/skillMd 一律不参与保存（防陈旧帧/篡改覆盖磁盘）。
  /** tool_result 正文的错误前缀判据（防御性兜底）。
   *  Claude 的 tool_result 已由适配器按 `is_error` 映射成 `status: failed`，
   *  这里再挡一层「status 仍是 completed 但正文明显是错误」的历史/异形数据；
   *  判据本体收口在 @shared/skillProposal（与远程 RPC 共用，契约 202）。 */
  handle(IPC.skillProposalSave, async (_e, req: SkillProposalSaveRequest): Promise<SkillProposalSaveResult> => {
    if (!req || typeof req.sessionId !== 'string' || !req.sessionId || typeof req.messageId !== 'string' || !req.messageId) {
      return saveProposalFailure('invalid-request', '缺少 sessionId / messageId');
    }
    if (!Number.isInteger(req.index) || req.index < 0) {
      return saveProposalFailure('invalid-request', '提案下标非法');
    }
    // 赛马角色会话（无人值守泳道）只读：与远程 RPC 同口径，先于消息回读拒绝。
    // 桌面 RaceLane 复用 MessageList 渲染审核卡，UI 只读态之外这里必须再挡一层，
    // 否则桌面入口会成为远程只读策略的绕过路径。
    const meta = sessions.list().find((s) => s.id === req.sessionId);
    if (meta?.raceId) {
      return saveProposalFailure('invalid-request', '赛马泳道只读，不能保存技能提案');
    }
    let messages;
    try {
      messages = sessions.getMessages(req.sessionId);
    } catch {
      return saveProposalFailure('message-not-found', '会话不存在或消息库不可读');
    }
    const msg = messages.find((m) => m.id === req.messageId);
    if (!msg) return saveProposalFailure('message-not-found', '找不到该技能提案消息');
    if (msg.kind !== 'tool_call' || msg.toolKind !== 'skill_proposal') {
      return saveProposalFailure('not-proposal', '该消息不是技能提案');
    }
    if (msg.status !== 'completed') {
      return saveProposalFailure('not-completed', '提案尚未完成或已失败，不能保存');
    }
    if (isErrorToolResultText(msg.content?.text)) {
      return saveProposalFailure('error-result', '工具结果为错误，不能保存');
    }
    const items = msg.content?.skillProposals?.items ?? [];
    if (req.index >= items.length) {
      return saveProposalFailure('index-out-of-range', '提案下标越界');
    }
    const proposal = validateProposal(items[req.index]);
    if (!proposal) return saveProposalFailure('invalid-proposal', '提案内容不合法，无法保存');
    // expectedHash 只接受 canonical 的 sha256 hex；非法/缺省 = 跳过复核（老客户端兼容）。
    const expectedHash = normalizeExpectedHash(req.expectedHash);
    const result = await skillService.saveProposal({
      sessionId: req.sessionId,
      messageId: req.messageId,
      index: req.index,
      targets: Array.isArray(req.targets) ? req.targets : [],
      proposal,
      // 发现技能就地改进需要与斜线菜单同源的 cwd / engine / 额外根；
      // 渲染层不传路径，主进程按会话元信息解析。
      cwd: meta?.cwd ?? '',
      engine: meta?.engine,
      extraRoots: sessions.extraRootsOf(req.sessionId),
      ...(expectedHash ? { expectedHash } : {}),
    });
    // 保存会写 settings.skills（注册表 + 投影状态）：只要落过盘就必须显式广播，
    // 桌面设置页与在线手机端据此重载，而不是等下次启动。判据不能只看
    // 「至少一个 target 投影成功」——新技能登记成功但全部 target 冲突时
    // settings 同样已变；`io-error` 也可能在写盘之后才抛（磁盘已变、注册表
    // 未必），广播是幂等重拉，宁可多推一次也不能让设置页停在旧快照。
    if (result.ok || result.targets !== undefined || result.code === 'io-error') {
      broadcastSettings?.(settings.get());
    }
    return result;
  });

  // 技能提案状态查询（只读）：与保存共用消息回读/目标解析/canonical hash，
  // 但**不写盘**。渲染层挂载/聚焦/手动重查时调用，避免重进对话后又显示可覆盖。
  handle(IPC.skillProposalStatus, async (_e, req: SkillProposalStatusRequest): Promise<SkillProposalStatusResult> => {
    if (!req || typeof req.sessionId !== 'string' || !req.sessionId || typeof req.messageId !== 'string' || !req.messageId) {
      return { ok: false, code: 'invalid-request', error: '缺少 sessionId / messageId' };
    }
    const meta = sessions.list().find((s) => s.id === req.sessionId);
    if (meta?.raceId) {
      return { ok: false, code: 'invalid-request', error: '赛马泳道只读' };
    }
    let messages;
    try {
      messages = sessions.getMessages(req.sessionId);
    } catch {
      return { ok: false, code: 'message-not-found', error: '会话不存在或消息库不可读' };
    }
    return skillProposalStatuses(
      skillService,
      {
        sessionId: req.sessionId,
        messageId: req.messageId,
        msg: messages.find((m) => m.id === req.messageId),
        cwd: meta?.cwd ?? '',
        engine: meta?.engine,
        extraRoots: sessions.extraRootsOf(req.sessionId),
        skillManager: settings.get().skillManager,
      },
      req.indexes,
    );
  });

  // 受管浏览器（browser use 工具服务）：状态查询 / 懒启动 / 停止；
  // 工具调用本体不走 IPC —— 引擎经 MCP → loopback HTTP 出口进 BrowserService。
  handle(IPC.browserGetState, () => browser.getState());
  handle(IPC.browserEnsure, () => browser.ensure());
  handle(IPC.browserStop, () => browser.stop());

  // 受管桌面（computer use 工具服务）：状态查询 / 懒启动 / 停止；
  // 工具调用本体不走 IPC —— 引擎经 MCP → loopback HTTP 出口进 ComputerService。
  handle(IPC.computerGetState, () => computer.getState());
  handle(IPC.computerEnsure, () => computer.ensure());
  handle(IPC.computerStop, () => computer.stop());

  // 面板内嵌终端：每会话一个管道式 shell（cwd = 会话目录）。
  // owner = 所属会话 id（手机端「只读查看桌面终端」按它分组投影）。
  handle(IPC.terminalCreate, (_e, id: string, cwd: string, owner?: string) => terminal.create(id, cwd, owner));
  handle(IPC.terminalInput, (_e, id: string, data: string) => terminal.input(id, data));
  handle(IPC.terminalResize, (_e, id: string, cols: number, rows: number) => terminal.resize(id, cols, rows));
  handle(IPC.terminalDispose, (_e, id: string) => terminal.dispose(id));

  // HTML 代码块预览：发布/释放走内存 store（cs-preview:// 协议承载），出口走
  // 系统浏览器与另存对话框。失败一律结构化结果，不向上抛（publish 侧自身吞异常）。
  handle(IPC.htmlPreviewPublish, (_e, req: HtmlPreviewPublishRequest) => publishPreview(req));
  handle(IPC.htmlPreviewRelease, (_e, id: string) => releasePreview(id));
  handle(IPC.htmlPreviewOpenExternal, (_e, id: string) => openPreviewExternal(id));
  handle(IPC.htmlPreviewSave, (e, id: string) => savePreviewAs(id, BrowserWindow.fromWebContents(e.sender)));
}
