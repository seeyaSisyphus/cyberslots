export interface SubmitRenameDeps {
  text: string;
  renaming: boolean;
  setRenaming: (value: boolean) => void;
  setShowRename: (value: boolean) => void;
  showToast: (message: string) => void;
  isZh: boolean;
  sessionId: string;
  renameSession: (sessionId: string, title: string) => Promise<boolean>;
}

/** 重命名提交：成功才关弹层并提示成功；失败回滚由 store action 处理，这里保留输入与弹层。 */
export async function submitRenameFlow(deps: SubmitRenameDeps): Promise<void> {
  const next = deps.text.trim();
  if (!next || deps.renaming) return;
  deps.setRenaming(true);
  const ok = await deps.renameSession(deps.sessionId, next).catch(() => false);
  deps.setRenaming(false);
  if (ok) deps.setShowRename(false);
  deps.showToast(ok ? (deps.isZh ? '已重命名' : 'Renamed') : (deps.isZh ? '重命名失败' : 'Rename failed'));
}
