/**
 * Desktop-only build stub replacing remote control modules when CS_BUILD_PROFILE=desktop-only.
 */
export const initRemoteSafely = (): undefined => undefined;
export const attachRemoteProjectionSubscriber = (): (() => void) => () => undefined;
export const registerRemoteIpc = (): void => undefined;
export const seedRemoteInitialQueues = (): void => undefined;
export const warmAntigravityAccountCatalog = () => ({
  raw: Promise.resolve({ models: [] }),
  settled: Promise.resolve(null),
});

export const diffAntigravityPoolRemoteInvalidations = (): 'all' => 'all';
export type RemoteService = import('./remote').RemoteService;
