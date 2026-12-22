import { describe, expect, it, vi } from 'vitest'
import type { DouyuTaskManager } from '../../../../electron/douyuTasks'
import { DouyuInventoryService, inventorySnapshot, parseDouyuInventory } from './inventoryService'

const NOW = 1_800_000_000_000
const prop = (extra: Record<string, unknown> = {}) => ({ id: 777, name: '合成已有礼物', count: 3, propType: 1,
  isClick: 1, isValuable: 1, met: NOW / 1000 + 60, expiry: 1, price: 600, intimate: 60, batchInfo: {}, ...extra })

describe('complete inventory metadata without invented precision or currency', () => {
  it('separates the official day bucket from the second timestamp and preserves unknown currency', () => {
    const [item] = parseDouyuInventory({ list: [prop()] }, NOW)
    expect(item).toMatchObject({ propId: '777', quantity: 3, rawPrice: 600, unitValue: null, totalValue: null,
      intimacyPerUnit: 60, intimacyTotal: 180, canGift: true, batchSupported: false,
      expiration: { kind: 'timestamp', expiresAt: NOW + 60_000, dayBucket: 1 } })
    expect(JSON.stringify(item)).not.toContain('CNY')
  })

  it('retains known values per source currency and counts every unknown contribution', () => {
    const items = parseDouyuInventory({ list: [prop({ priceType: 'YUCHI' }), prop({ id: 778, priceType: 'YUWAN', price: 20 }),
      prop({ id: 779, price: undefined, intimate: undefined }), prop({ id: 780, price: 'bad', intimate: 'bad' })] }, NOW)
    const snapshot = inventorySnapshot('default', '100', NOW, items)
    expect(snapshot.totals).toEqual({ quantity: 12, knownValue: [
      { currency: 'YUCHI', amountMinor: 1800, scale: 100 }, { currency: 'YUWAN', amountMinor: 60, scale: 1 },
    ], unvaluedItems: 2, knownIntimacy: 360, unknownIntimacyItems: 2 })
    expect(items[2]).toMatchObject({ rawPrice: null, intimacyPerUnit: null, intimacyTotal: null })
  })

  it('keeps genuine zero intimacy distinct from missing intimacy', () => {
    const items = parseDouyuInventory({ list: [prop({ intimate: 0 }), prop({ id: 778, intimate: null })] }, NOW)
    expect(items.map(item => item.intimacyTotal)).toEqual([0, null])
  })

  it('does not turn expiry alone into a timestamp or permission to consume', () => {
    expect(parseDouyuInventory({ list: [prop({ met: undefined, expiry: 7 })] }, NOW)[0]).toMatchObject({ canGift: false,
      expiration: { kind: 'unknown', expiresAt: null, dayBucket: 7 } })
    expect(parseDouyuInventory({ list: [prop({ met: -1, expiry: 0 })] }, NOW)[0]).toMatchObject({ canGift: true,
      expiration: { kind: 'permanent', expiresAt: null, dayBucket: null } })
  })

  it.each([NOW / 1000, NOW / 1000 + 5, 'invalid', null, undefined])('refuses expired or unknown met=%s', met => {
    expect(parseDouyuInventory({ list: [prop({ met })] }, NOW)[0]?.canGift).toBe(false)
  })

  it.each([3, 4, 5, 6, 7, 8, 9, 10, 16, 18, 255, null])('reports nonordinary prop type=%s without using it', propType => {
    const item = parseDouyuInventory({ list: [prop({ propType })] }, NOW)[0]!
    expect(item.canGift).toBe(false)
    expect(item.unavailableReason).toBeTruthy()
    expect(item.quantity).toBe(3)
  })

  it.each([{ isClick: 0 }, { isClick: 2 }, { isClick: undefined }, { isValuable: undefined }, { extPropType: 'rightsProp' }, { count: 0 }])('blocks unknown, disabled or special use metadata %#', change => {
    expect(parseDouyuInventory({ list: [prop(change)] }, NOW)[0]?.canGift).toBe(false)
  })

  it('supports ordinary valuable inventory independently of the renewal whitelist', () => {
    const items = parseDouyuInventory({ list: [prop({ id: 99999, isValuable: 1, batchInfo: { '6': { batchNum: 6 } } })] }, NOW)
    expect(items[0]).toMatchObject({ propId: '99999', isValuable: true, batchSupported: true, canGift: true })
  })

  it.each([{}, { list: null }, { list: [prop(), prop()] }, { list: [prop({ count: -1 })] }, { list: [prop({ count: '1e3' })] },
    { list: [prop({ id: '0777' })] }, { error: 3, list: [] }, { list: [prop({ name: '' })] }])('never hides malformed required rows as an empty backpack %#', payload => {
    expect(() => parseDouyuInventory(payload, NOW)).toThrow()
  })

  it('does not invoke a getter or proxy while normalizing unknown input', () => {
    const getter = vi.fn(() => [prop()])
    expect(() => parseDouyuInventory(Object.defineProperty({}, 'list', { get: getter }), NOW)).toThrow()
    expect(() => parseDouyuInventory(new Proxy({ list: [] }, { get: getter }), NOW)).toThrow()
    expect(getter).not.toHaveBeenCalled()
  })

  it('returns no arbitrary upstream metadata or credentials', () => {
    const items = parseDouyuInventory({ list: [prop({ description: 'SYNTHETIC_PRIVATE', token: 'SYNTHETIC_PRIVATE', uid: '42' })] }, NOW)
    expect(JSON.stringify(inventorySnapshot('default', '100', NOW, items))).not.toMatch(/SYNTHETIC_PRIVATE|"uid"|"token"/)
  })

  it('classifies valueClass by Douyu isValuable & currency contract while keeping malformed or currency-tagged items fail-closed', () => {
    const [verifiedZero, verifiedRefPrice, verifiedMissingPrice, valuableFlag, valuableYuwan, unknownMissingValuable] = parseDouyuInventory({
      list: [
        prop({ id: 268, name: '粉丝荧光棒', isValuable: 0, price: 0, priceType: undefined }),
        prop({ id: 269, name: '粉丝荧光棒', isValuable: 0, price: 10, priceType: undefined }),
        prop({ id: 270, name: '活动免费道具', isValuable: 0, price: undefined, priceType: undefined }),
        prop({ id: 271, name: '贵重道具', isValuable: 1, price: 0 }),
        prop({ id: 272, name: '鱼丸估值道具', isValuable: 0, price: 100, priceType: 'YUWAN' }),
        prop({ id: 273, name: '缺少有价标记道具', isValuable: undefined, price: 0, priceType: undefined }),
      ],
    }, NOW)
    expect(verifiedZero?.valueClass).toBe('verified-free')
    expect(verifiedRefPrice?.valueClass).toBe('verified-free')
    expect(verifiedMissingPrice?.valueClass).toBe('verified-free')
    expect(valuableFlag?.valueClass).toBe('valuable')
    expect(valuableYuwan?.valueClass).toBe('valuable')
    expect(unknownMissingValuable?.valueClass).toBe('unknown')

    // Malformed / fractional / out-of-range prices or any present priceType must NEVER degrade into verified-free.
    const [fractionalNum, fractionalStr, overflowPrice, badStr, currencyOnly, paddedCurrency, unknownCurrency] = parseDouyuInventory({
      list: [
        prop({ id: 2358, name: '粉丝荧光棒', isValuable: 0, price: 0.5, priceType: undefined }),
        prop({ id: 269, name: '粉丝荧光棒', isValuable: 0, price: '0.5', priceType: undefined }),
        prop({ id: 270, name: '粉丝荧光棒', isValuable: 0, price: Number.MAX_SAFE_INTEGER + 100, priceType: undefined }),
        prop({ id: 271, name: '粉丝荧光棒', isValuable: 0, price: 'bad', priceType: undefined }),
        prop({ id: 272, name: '粉丝荧光棒', isValuable: 0, price: undefined, priceType: 'YUCHI' }),
        prop({ id: 273, name: '粉丝荧光棒', isValuable: 0, price: undefined, priceType: 'YUCHI ' }),
        prop({ id: 274, name: '粉丝荧光棒', isValuable: 0, price: undefined, priceType: 'OTHER' }),
      ],
    }, NOW)
    expect(fractionalNum?.valueClass).toBe('unknown')
    expect(fractionalStr?.valueClass).toBe('unknown')
    expect(overflowPrice?.valueClass).toBe('unknown')
    expect(badStr?.valueClass).toBe('unknown')
    expect(currencyOnly?.valueClass).toBe('unknown')
    expect(paddedCurrency?.valueClass).toBe('unknown')
    expect(unknownCurrency?.valueClass).toBe('unknown')
  })

  it('normalizes live Douyu backpack icon fields (propPicOrigin, propPic + picUrlPrefix, webIcon, http upgrade) and drops untrusted URLs', () => {
    const [originWebp, propPicRel, httpUpgrade, webIcon, relativeHimg, absolutePcIcon, evil] = parseDouyuInventory({
      picUrlPrefix: 'https://gfs-op.douyucdn.cn/dygift',
      list: [
        prop({
          id: 268,
          name: '粉丝荧光棒',
          picUrlPrefix: 'https://gfs-op.douyucdn.cn/dygift',
          propPic: '/2019/05/30/fallback.png',
          propPicOrigin: [
            { type: 'image/gif', src: 'https://gfs-op.douyucdn.cn/dygift/2019/05/30/anim.gif' },
            { type: 'image/webp', src: '/2019/05/30/glowstick.png/fmtwebp_rs144' },
          ],
        }),
        prop({ id: 300, picUrlPrefix: 'https://gfs-op.douyucdn.cn/dygift/', propPic: '/2026/01/prop.png' }),
        prop({ id: 304, propPic: 'http://gfs-op.douyucdn.cn/dygift/2026/01/http-icon.png' }),
        prop({ id: 305, webIcon: '//sta-op.douyucdn.cn/dygift/rights.png' }),
        prop({ id: 301, himg: '/2026/glowstick.png' }),
        prop({ id: 302, pcIcon: 'https://sta-op.douyucdn.cn/dygift/card.webp' }),
        prop({ id: 303, propPic: 'https://evil.example/a.png', himg: 'http://evil.example/x.png', pcIcon: 'https://evil.example/y.png' }),
      ],
    }, NOW)
    expect(originWebp?.iconUrl).toBe('https://gfs-op.douyucdn.cn/dygift/2019/05/30/glowstick.png/fmtwebp_rs144')
    expect(propPicRel?.iconUrl).toBe('https://gfs-op.douyucdn.cn/dygift/2026/01/prop.png')
    expect(httpUpgrade?.iconUrl).toBe('https://gfs-op.douyucdn.cn/dygift/2026/01/http-icon.png')
    expect(webIcon?.iconUrl).toBe('https://sta-op.douyucdn.cn/dygift/rights.png')
    expect(relativeHimg?.iconUrl).toBe('https://gfs-op.douyucdn.cn/dygift/2026/glowstick.png')
    expect(absolutePcIcon?.iconUrl).toBe('https://sta-op.douyucdn.cn/dygift/card.webp')
    expect(evil?.iconUrl).toBeNull()
  })

  it('parses live Douyu v5 backpack 粉丝荧光棒 (media-array propPic, numeric priceType=2, isValuable=0, price=10) as verified-free with native icon', () => {
    const [glowstick, emptyItemPrefix, sendPicOnly, chatPicOnly, focusPicOnly] = parseDouyuInventory({
      picUrlPrefix: 'https://gfs-op.douyucdn.cn/dygift',
      list: [
        prop({
          id: 268,
          name: '粉丝荧光棒',
          propType: 2,
          isClick: 1,
          isValuable: 0,
          priceType: 2,
          price: 10,
          expiry: 1,
          picUrlPrefix: 'https://gfs-op.douyucdn.cn/dygift',
          propPic: [
            { type: 'image/webp', src: '/1705/b63e879f49db157a4f17e6a3ab5c9e19.png/fmtwebp_rs144' },
            { type: 'image/png', src: '/1705/b63e879f49db157a4f17e6a3ab5c9e19.png/rs144' },
          ],
          chatPic: [
            { type: 'image/webp', src: '/1705/b63e879f49db157a4f17e6a3ab5c9e19.png/fmtwebp_rs144' },
          ],
          sendPic: '/1705/b63e879f49db157a4f17e6a3ab5c9e19.png',
        }),
        prop({
          id: 2358,
          name: '钻粉荧光棒',
          propType: 2,
          isValuable: 0,
          priceType: 0,
          price: 0,
          picUrlPrefix: '',
          propPic: [{ type: 'image/png', src: '/2026/diamond-stick.png' }],
        }),
        prop({ id: 269, isValuable: 0, priceType: 2, price: 0, sendPic: '/1705/send-only.png' }),
        prop({ id: 270, isValuable: 0, priceType: 2, price: 0, chatPic: [{ type: 'image/png', src: '/1705/chat-only.png' }] }),
        prop({ id: 271, isValuable: 0, priceType: 2, price: 0, focusPic: [{ type: 'image/gif', src: '/1808/focus-only.gif' }] }),
      ],
    }, NOW)

    expect(glowstick).toMatchObject({
      propId: '268',
      valueClass: 'verified-free',
      canGift: true,
      iconUrl: 'https://gfs-op.douyucdn.cn/dygift/1705/b63e879f49db157a4f17e6a3ab5c9e19.png/fmtwebp_rs144',
    })
    expect(emptyItemPrefix).toMatchObject({
      propId: '2358',
      valueClass: 'verified-free',
      iconUrl: 'https://gfs-op.douyucdn.cn/dygift/2026/diamond-stick.png',
    })
    expect(sendPicOnly?.iconUrl).toBe('https://gfs-op.douyucdn.cn/dygift/1705/send-only.png')
    expect(chatPicOnly?.iconUrl).toBe('https://gfs-op.douyucdn.cn/dygift/1705/chat-only.png')
    expect(focusPicOnly?.iconUrl).toBe('https://gfs-op.douyucdn.cn/dygift/1808/focus-only.gif')

    // Negative fail-closed controls: unrecognized numeric priceType, valuable flag, missing isValuable, or malformed/null/empty price MUST NOT become verified-free.
    const [valuableEvenWith2, missingValuableWith2, priceType1, priceType3, padded2, floatPriceWith2, nullPriceWith2, emptyPriceWith2] = parseDouyuInventory({
      list: [
        prop({ id: 310, isValuable: 1, priceType: 2, price: 10 }),
        prop({ id: 311, isValuable: undefined, priceType: 2, price: 10 }),
        prop({ id: 312, isValuable: 0, priceType: 1, price: 10 }),
        prop({ id: 313, isValuable: 0, priceType: 3, price: 10 }),
        prop({ id: 314, isValuable: 0, priceType: '2 ', price: 10 }),
        prop({ id: 315, isValuable: 0, priceType: 2, price: 0.5 }),
        prop({ id: 316, isValuable: 0, priceType: 2, price: null }),
        prop({ id: 317, isValuable: 0, priceType: 2, price: '' }),
      ],
    }, NOW)
    expect(valuableEvenWith2?.valueClass).toBe('valuable')
    expect(missingValuableWith2?.valueClass).toBe('unknown')
    expect(priceType1?.valueClass).toBe('unknown')
    expect(priceType3?.valueClass).toBe('unknown')
    expect(padded2?.valueClass).toBe('unknown')
    expect(floatPriceWith2?.valueClass).toBe('unknown')
    expect(nullPriceWith2?.valueClass).toBe('unknown')
    expect(emptyPriceWith2?.valueClass).toBe('unknown')
  })
})

describe('account-bound inventory reads', () => {
  function harness() {
    const state = { activeAccountId: 'default', currentRoom: '100', ready: true }
    const tasks = { snapshot: (): ReturnType<DouyuTaskManager['snapshot']> => ({ activeAccountId: state.activeAccountId, currentRoom: state.currentRoom,
      retainedRooms: [], runtime: { foreground: true, locked: false, suspended: false }, tasks: [] }) }
    const readBackpack = vi.fn(async () => ({ uid: '42', payload: { list: [prop()] } }))
    const resolveRoom = vi.fn(async (room: string) => ({ ok: true as const, identity: { room, inputRoom: room } }))
    const service = new DouyuInventoryService({ tasks, gateway: { readBackpack }, accountReady: () => state.ready, resolveRoom, now: () => NOW })
    return { service, state, readBackpack, resolveRoom }
  }

  it('reads only after canonical room resolution and returns the public snapshot', async () => {
    const h = harness()
    const result = await h.service.read('default')
    expect(result).toMatchObject({ accountId: 'default', room: '100', checkedAt: NOW })
    expect(h.readBackpack.mock.calls[0]?.slice(0, 2)).toEqual(['default', '100'])
    expect(JSON.stringify(result)).not.toContain('"uid"')
    h.service.dispose()
  })

  it('rejects account changes during the read', async () => {
    const h = harness()
    h.readBackpack.mockImplementationOnce(async () => { h.state.ready = false; return { uid: '42', payload: { list: [prop()] } } })
    await expect(h.service.read('default', '100')).rejects.toMatchObject({ code: 'account-changed' })
    h.service.dispose()
  })

  it('cancels a superseded private read and sanitizes provider exceptions', async () => {
    const h = harness()
    h.readBackpack.mockRejectedValueOnce(new Error('SYNTHETIC_PRIVATE'))
    await expect(h.service.read('default', '100')).rejects.toMatchObject({ code: 'invalid-data' })
    h.service.dispose()
    await expect(h.service.read('default', '100')).rejects.toMatchObject({ code: 'account-changed' })
  })
})
