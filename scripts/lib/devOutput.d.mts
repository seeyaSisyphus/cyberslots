export declare function resolveDevOutputRoot(
  command: 'serve' | 'build',
  env?: NodeJS.ProcessEnv,
  root?: string,
  argv?: string[],
): string | undefined;

export declare function resolveDevMainEntry(
  command: 'serve' | 'build',
  env?: NodeJS.ProcessEnv,
  root?: string,
): string | undefined;
