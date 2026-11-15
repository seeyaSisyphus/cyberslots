/**
 * PermissionRouter — 按 requestId 前缀分派工具服务 / 宿主审批应答的通用路由器。
 *
 * 替代散落的单槽 `setPermissionInterceptor` 内联 if 链：browser / computer /
 * xagent 等各自注册前缀与应答函数，SessionManager 零域感知。
 */
export type PermissionHandler = (
  requestId: string,
  optionId?: string | string[],
  note?: string,
) => boolean;

export class PermissionRouter {
  private readonly handlers = new Map<string, PermissionHandler>();

  register(prefix: string, handler: PermissionHandler): () => void {
    this.handlers.set(prefix, handler);
    return () => {
      if (this.handlers.get(prefix) === handler) this.handlers.delete(prefix);
    };
  }

  dispatch(requestId: string, optionId?: string | string[], note?: string): boolean {
    for (const [prefix, handler] of this.handlers) {
      if (requestId.startsWith(prefix)) {
        return note !== undefined
          ? handler(requestId, optionId, note)
          : handler(requestId, optionId);
      }
    }
    return false;
  }
}
