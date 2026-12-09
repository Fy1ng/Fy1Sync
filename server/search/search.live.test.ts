import { afterAll, describe, expect, it } from 'vitest'
import type { NetworkContext } from '../networkPolicy'
import { LiveSearchService } from './service'
import { SEARCH_PLATFORMS, type LiveSearchPlatform } from './types'

const enabled = process.env.STREAM_SYNC_LIVE_SEARCH_LIVE_TESTS === '1'
const proxyUrl = process.env.STREAM_SYNC_LIVE_SEARCH_PROXY?.trim()

function networkFor(platform: LiveSearchPlatform): NetworkContext {
  if ((platform === 'twitch' || platform === 'youtube') && proxyUrl) {
    return { route: async () => ({ kind: 'http', proxyUrl }) }
  }
  return { route: async () => ({ kind: 'direct' }) }
}

describe.skipIf(!enabled)('live 5-platform search smoke', () => {
  const service = new LiveSearchService({ networkFor })

  afterAll(() => {
    service.dispose()
  })

  it('searches all 5 platforms and proxies thumbnails cleanly', async () => {
    const result = await service.search({ query: 'CS2' })
    console.log('PLATFORMS:', JSON.stringify(result.platforms))
    for (const platform of SEARCH_PLATFORMS) {
      const state = result.platforms.find(entry => entry.platform === platform)
      expect(state?.ok, `${platform} failed: ${state?.error}`).toBe(true)
      const sample = result.items.find(item => item.platform === platform)
      expect(sample, `${platform} returned no items`).toBeDefined()
      const imagePath = sample?.coverUrl ?? sample?.avatarUrl
      if (imagePath) {
        const imageResponse = await service.images.response(new Request(`app://app${imagePath}`))
        const bytes = await imageResponse.arrayBuffer()
        console.log('SAMPLE', platform, {
          roomId: sample?.roomId,
          displayRoom: sample?.displayRoom,
          nickname: sample?.nickname,
          status: sample?.status,
          viewers: sample?.viewerCount,
          imgStatus: imageResponse.status,
          imgType: imageResponse.headers.get('content-type'),
          imgBytes: bytes.byteLength,
        })
        expect(imageResponse.status).toBe(200)
        expect(bytes.byteLength).toBeGreaterThan(0)
      }
    }
  }, 30_000)
})
