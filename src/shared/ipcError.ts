const IPC_ERROR_WRAPPER_RE = /Error invoking remote method '[^']+':\s*(?:Error:\s*)?([\s\S]*)$/;

/**
 * 剥掉 Electron `ipcRenderer.invoke` 的包装前缀（`Error invoking remote method '<channel>': Error: …`），
 * 只把主进程的真实原因交给用户，避免界面贴一串技术噪声。
 */
export function stripIpcError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const m = IPC_ERROR_WRAPPER_RE.exec(raw);
  const stripped = m?.[1]?.trim();
  return stripped || raw.trim();
}
