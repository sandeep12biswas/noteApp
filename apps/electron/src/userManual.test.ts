import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { planUserManual, userCacheDir, type UserManualEnv } from './userManual'

const base: UserManualEnv = {
  packaged: true,
  resourcesPath: '/opt/FlowNote/resources',
  repoRoot: '/src/noteApp',
  cacheDir: '/home/me/.cache/flownote',
  version: '1.0.0',
  exists: () => true,
}

describe('planUserManual (#80)', () => {
  it('AC2: a packaged .deb install opens the guide bundled in its resources', () => {
    expect(planUserManual(base)).toEqual({ kind: 'open', path: join('/opt/FlowNote/resources', 'docs', 'FlowNote-Guide.pdf') })
  })

  it('AC2: an AppImage copies the guide to the cache first, one copy per version', () => {
    const plan = planUserManual({ ...base, resourcesPath: '/tmp/.mount_FlowNoXYZ/resources', appImage: '/home/me/FlowNote.AppImage' })
    expect(plan).toEqual({
      kind: 'copyThenOpen',
      from: join('/tmp/.mount_FlowNoXYZ/resources', 'docs', 'FlowNote-Guide.pdf'),
      to: join('/home/me/.cache/flownote', 'FlowNote-Guide-1.0.0.pdf'),
    })
  })

  it('AC4: an unpackaged development build falls back to the repo guide', () => {
    expect(planUserManual({ ...base, packaged: false, appImage: '/ignored' })).toEqual({ kind: 'open', path: join('/src/noteApp', 'docs', 'FlowNote-Guide.pdf') })
  })

  it('AC4: reports a missing guide instead of opening nothing', () => {
    const checked: string[] = []
    const plan = planUserManual({ ...base, exists: (p) => (checked.push(p), false) })
    expect(plan).toEqual({ kind: 'missing' })
    expect(checked).toEqual([join('/opt/FlowNote/resources', 'docs', 'FlowNote-Guide.pdf')])
  })
})

describe('userCacheDir', () => {
  it('uses XDG_CACHE_HOME when it is an absolute path', () => {
    expect(userCacheDir({ XDG_CACHE_HOME: '/data/cache' }, '/home/me')).toBe(join('/data/cache', 'flownote'))
  })
  it('falls back to ~/.cache (and ignores a relative XDG_CACHE_HOME)', () => {
    expect(userCacheDir({}, '/home/me')).toBe(join('/home/me', '.cache', 'flownote'))
    expect(userCacheDir({ XDG_CACHE_HOME: 'rel' }, '/home/me')).toBe(join('/home/me', '.cache', 'flownote'))
  })
})
