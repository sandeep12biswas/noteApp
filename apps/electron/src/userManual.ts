// Help ▸ User manual (#80): where the FlowNote Guide PDF that ships with this
// copy of the app lives, and what main.ts must open. Kept free of `electron`
// imports so it can be unit-tested.
import { join } from 'node:path'

export const USER_MANUAL_FILE = 'FlowNote-Guide.pdf'

/** The message the frontend shows when there's no guide to open (AC4). */
export const USER_MANUAL_MISSING = "The user manual isn't installed with this copy of FlowNote."

export interface UserManualEnv {
  /** `app.isPackaged`. */
  packaged: boolean
  /** `process.resourcesPath`: electron-builder's `extraResources` put the guide in `<resources>/docs/`. */
  resourcesPath: string
  /** The repo root, for an unpackaged development build (`docs/FlowNote-Guide.pdf`). */
  repoRoot: string
  /** `process.env.APPIMAGE`: set when running from an AppImage, whose mount vanishes when the app quits. */
  appImage?: string
  /** Where an AppImage's copy goes (`$XDG_CACHE_HOME/flownote`, or `~/.cache/flownote`). */
  cacheDir: string
  /** `app.getVersion()`, so each version keeps its own copy. */
  version: string
  exists: (path: string) => boolean
}

export type UserManualPlan =
  | { kind: 'open'; path: string }
  | { kind: 'copyThenOpen'; from: string; to: string }
  | { kind: 'missing' }

/** Decides which guide to open: the one bundled in the app, or the repo's in development. */
export function planUserManual(env: UserManualEnv): UserManualPlan {
  const source = env.packaged ? join(env.resourcesPath, 'docs', USER_MANUAL_FILE) : join(env.repoRoot, 'docs', USER_MANUAL_FILE)
  if (!env.exists(source)) return { kind: 'missing' }
  // An AppImage's files live in a FUSE mount that disappears when FlowNote
  // closes, which would leave the PDF viewer with a dead file: open a copy.
  if (env.packaged && env.appImage) {
    return { kind: 'copyThenOpen', from: source, to: join(env.cacheDir, `FlowNote-Guide-${env.version}.pdf`) }
  }
  return { kind: 'open', path: source }
}

/** `$XDG_CACHE_HOME/flownote`, falling back to `~/.cache/flownote`. */
export function userCacheDir(env: { XDG_CACHE_HOME?: string }, home: string): string {
  const base = env.XDG_CACHE_HOME && env.XDG_CACHE_HOME.startsWith('/') ? env.XDG_CACHE_HOME : join(home, '.cache')
  return join(base, 'flownote')
}
