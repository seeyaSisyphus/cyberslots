/**
 * Slash commands, MCP/skills registry, skill proposals, managed browser/computer, terminal & HTML preview IPC domain registration.
 */

import { BrowserWindow, dialog } from 'electron';
import type { HtmlPreviewPublishRequest, SkillConflictAction, SkillProposalSaveRequest, SkillProposalSaveResult, SkillProposalStatusRequest, SkillProposalStatusResult, SlashListRequest } from '@shared/ipc';
import { IPC } from '@shared/ipc';
import type { SkillTargetId } from '@shared/types';
import { DialogDirKey, rememberDirFrom, withRememberedDir } from '../dialogDir';
import { importEngineMcpConfig } from '../extension/mcpImport';
import { testMcpServer } from '../extension/mcpTest';
import { openPreviewExternal, publishPreview, releasePreview, savePreviewAs } from '../preview/PreviewProtocol';
import { handleIpc as handle } from '../util/ipcHandle';
import { waitForDarwinLoginShellEnv } from '../platform/loginShellPath';
import { nativePickFallback, type IpcRegisterContext } from './types';

export function registerExtensionIpc({
  settings,
  skillService,
  browser,
  computer,
  terminal,
  apps,
}: IpcRegisterContext): void {
  // 斜线命令候选（skills/commands 目录扫描，纯只读）：统一委托 SkillProposalAppService。
  handle(IPC.slashList, (_e, req: SlashListRequest) => apps.skillProposal.listSlash(req));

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

  // 技能提案（Claude ProposeSkills）保存与状态查询：统一经 SkillProposalAppService。
  handle(IPC.skillProposalSave, (_e, req: SkillProposalSaveRequest): Promise<SkillProposalSaveResult> =>
    apps.skillProposal.save(req),
  );
  handle(IPC.skillProposalStatus, (_e, req: SkillProposalStatusRequest): Promise<SkillProposalStatusResult> =>
    apps.skillProposal.status(req),
  );

  // 受管浏览器（browser use 工具服务）：状态查询 / 懒启动 / 停止；
  // 工具调用本体不走 IPC —— 引擎经 MCP → loopback HTTP 出口进 BrowserService。
  handle(IPC.browserGetState, () => browser.getState());
  handle(IPC.browserEnsure, () => browser.ensure());
  handle(IPC.browserStop, () => browser.stop());
  handle(IPC.browserRevealSessionPage, (_e, sessionId: string, pageId?: string) => {
    if (
      typeof sessionId !== 'string' ||
      !sessionId.trim() ||
      sessionId.length > 200 ||
      (pageId !== undefined && (typeof pageId !== 'string' || pageId.length > 200))
    ) {
      return { ok: false as const, reason: 'unavailable' as const };
    }
    return browser.revealSessionPage(sessionId, pageId);
  });

  // 受管桌面（computer use 工具服务）：状态查询 / 懒启动 / 停止；
  // 工具调用本体不走 IPC —— 引擎经 MCP → loopback HTTP 出口进 ComputerService。
  handle(IPC.computerGetState, () => computer.getState());
  handle(IPC.computerEnsure, () => computer.ensure());
  handle(IPC.computerStop, () => computer.stop());

  // 面板内嵌终端：每会话一个管道式 shell（cwd = 会话目录）。
  // owner = 所属会话 id（手机端「只读查看桌面终端」按它分组投影）。
  handle(IPC.terminalCreate, async (_e, id: string, cwd: string, owner?: string) => {
    await waitForDarwinLoginShellEnv();
    return terminal.create(id, cwd, owner);
  });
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
