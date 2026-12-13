// Help ▸ About FlowNote (#79): what the main process reports about the
// running app. Kept out of main.ts so it can be unit-tested without
// starting Electron.

export type AppPlatform = 'linux' | 'windows' | 'macos'

/** Node's `process.platform` in the IPCAdapter's terms; anything else is a Linux-like Unix. */
export function appPlatform(platform: NodeJS.Platform): AppPlatform {
  if (platform === 'win32') return 'windows'
  if (platform === 'darwin') return 'macos'
  return 'linux'
}
