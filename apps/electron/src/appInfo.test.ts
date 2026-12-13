import { describe, expect, it } from 'vitest'
import { appPlatform } from './appInfo'

// #79 AC2: About shows the platform the app is running on.
describe('appPlatform', () => {
  it('names Windows, macOS and Linux the way the About dialog expects', () => {
    expect(appPlatform('win32')).toBe('windows')
    expect(appPlatform('darwin')).toBe('macos')
    expect(appPlatform('linux')).toBe('linux')
  })

  it('treats other Unixes as Linux', () => {
    expect(appPlatform('freebsd')).toBe('linux')
  })
})
