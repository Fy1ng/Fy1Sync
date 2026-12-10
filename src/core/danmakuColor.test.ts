import { describe, expect, it } from 'vitest'
import {
  BILIBILI_DEFAULT_COLOR,
  DOUYU_DEFAULT_COLOR,
  HUYA_DEFAULT_COLOR,
  clearRememberedDanmakuColorsForAccount,
  danmakuColorHex,
  isValidPlatformDanmakuColor,
  loadRememberedDanmakuColor,
  rgbIntToHex,
  saveRememberedDanmakuColor,
} from './danmakuColor'

function memoryStorage() {
  const store = new Map<string, string>()
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value) },
    raw: store,
  }
}

describe('danmakuColor helpers and account-scoped memory', () => {
  it('zero-pads 24-bit RGB hex values cleanly (including short values like Bilibili cyan 65532)', () => {
    expect(rgbIntToHex(65532)).toBe('#00fffc')
    expect(rgbIntToHex(0)).toBe('#000000')
    expect(rgbIntToHex(0xffffff)).toBe('#ffffff')
    expect(danmakuColorHex('bilibili', 65532)).toBe('#00fffc')
    expect(danmakuColorHex('huya', HUYA_DEFAULT_COLOR)).toBe('#ffffff')
    expect(danmakuColorHex('huya', 0x66ff99)).toBe('#66ff99')
    expect(danmakuColorHex('douyu', 1)).toBe('#ff0000')
    expect(danmakuColorHex('douyu', 0)).toBe('#ffffff')
  })

  it('validates platform-specific color ranges strictly', () => {
    expect(isValidPlatformDanmakuColor('douyu', 0)).toBe(true)
    expect(isValidPlatformDanmakuColor('douyu', 6)).toBe(true)
    expect(isValidPlatformDanmakuColor('douyu', -1)).toBe(false)
    expect(isValidPlatformDanmakuColor('douyu', 7)).toBe(false)

    expect(isValidPlatformDanmakuColor('bilibili', 0)).toBe(true)
    expect(isValidPlatformDanmakuColor('bilibili', BILIBILI_DEFAULT_COLOR)).toBe(true)
    expect(isValidPlatformDanmakuColor('bilibili', -1)).toBe(false)
    expect(isValidPlatformDanmakuColor('bilibili', 0x1000000)).toBe(false)

    expect(isValidPlatformDanmakuColor('huya', HUYA_DEFAULT_COLOR)).toBe(true)
    expect(isValidPlatformDanmakuColor('huya', 0)).toBe(true)
    expect(isValidPlatformDanmakuColor('huya', 0xffffff)).toBe(true)
    expect(isValidPlatformDanmakuColor('huya', -2)).toBe(false)
    expect(isValidPlatformDanmakuColor('huya', 0x1000000)).toBe(false)
  })

  it('isolates remembered colors by (platform, account, room) and clears on default or logout', () => {
    const storage = memoryStorage()
    saveRememberedDanmakuColor('douyu', 'acct-a', '6979222', 1, storage)
    saveRememberedDanmakuColor('douyu', 'acct-b', '6979222', 2, storage)
    saveRememberedDanmakuColor('bilibili', 'uid-1', 'bilibili:6', 0x00fffc, storage)

    expect(loadRememberedDanmakuColor('douyu', 'acct-a', '6979222', storage)).toBe(1)
    expect(loadRememberedDanmakuColor('douyu', 'acct-b', '6979222', storage)).toBe(2)
    expect(loadRememberedDanmakuColor('douyu', 'acct-c', '6979222', storage)).toBeNull()
    expect(loadRememberedDanmakuColor('bilibili', 'uid-1', 'bilibili:6', storage)).toBe(0x00fffc)
    expect(loadRememberedDanmakuColor('bilibili', 'uid-2', 'bilibili:6', storage)).toBeNull()

    // Resetting to default removes the entry instead of leaving stale values behind.
    saveRememberedDanmakuColor('douyu', 'acct-a', '6979222', DOUYU_DEFAULT_COLOR, storage)
    expect(loadRememberedDanmakuColor('douyu', 'acct-a', '6979222', storage)).toBeNull()
    expect(loadRememberedDanmakuColor('douyu', 'acct-b', '6979222', storage)).toBe(2)

    // Clearing one account does not affect other accounts or platforms.
    clearRememberedDanmakuColorsForAccount('douyu', 'acct-b', storage)
    expect(loadRememberedDanmakuColor('douyu', 'acct-b', '6979222', storage)).toBeNull()
    expect(loadRememberedDanmakuColor('bilibili', 'uid-1', 'bilibili:6', storage)).toBe(0x00fffc)
  })
})
