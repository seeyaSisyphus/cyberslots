import { downProfile, profilePaths, upProfile } from '../../scripts/harness/profile.mjs';

export default async function globalSetup(): Promise<() => Promise<void>> {
  const profile = `e2e-${process.pid}`;
  process.env.CS_HARNESS_E2E_PROFILE = profile;
  const paths = profilePaths(profile);
  await upProfile(paths, { fresh: true, live: false });
  return async () => {
    await downProfile(paths);
  };
}
