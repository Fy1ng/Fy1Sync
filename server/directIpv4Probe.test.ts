import { describe, expect, it, vi } from 'vitest'
import {
  analyzeDualStackAddresses,
  createDirectIpv4Controller,
  isDirectIpv4RetryableError,
  runWithDirectIpv4Fallback,
} from './directIpv4Probe'
import { StreamFailureError } from './networkFailure'
import { NetworkPolicy } from './networkPolicy'
import { DEFAULT_MEDIA_NETWORK, type MediaNetworkOptions } from './mediaNetworkOptions'
import { ProxyError } from './safeFetch'

describe('analyzeDualStackAddresses', () => {
  it('detects IPv6-first dual-stack ordering and ignores non-dual-stack or IPv4-first answers', () => {
    expect(analyzeDualStackAddresses(['2607:f8b0:4005:80b::200e', '142.250.72.142'])).toEqual({
      firstIpv6: '2607:f8b0:4005:80b::200e',
      firstIpv4: '142.250.72.142',
      ipv6FirstDualStack: true,
    })
    expect(analyzeDualStackAddresses(['142.250.72.142', '2607:f8b0:4005:80b::200e'])).toEqual({
      firstIpv4: '142.250.72.142',
      firstIpv6: '2607:f8b0:4005:80b::200e',
      ipv6FirstDualStack: false,
    })
    expect(analyzeDualStackAddresses(['2607:f8b0:4005:80b::200e'])).toEqual({
      firstIpv6: '2607:f8b0:4005:80b::200e',
      ipv6FirstDualStack: false,
    })
    expect(analyzeDualStackAddresses(['142.250.72.142'])).toEqual({
      firstIpv4: '142.250.72.142',
      ipv6FirstDualStack: false,
    })
    expect(analyzeDualStackAddresses(['not-an-ip', '2607:f8b0::1', '142.250.0.1'])).toEqual({
      firstIpv6: '2607:f8b0::1',
      firstIpv4: '142.250.0.1',
      ipv6FirstDualStack: true,
    })
  })
})

describe('createDirectIpv4Controller', () => {
  it('prefers IPv4 and caches the result when IPv6-first dual-stack IPv6 fails while IPv4 succeeds', async () => {
    let now = 1_000
    const resolve = vi.fn(async () => ['2607:f8b0::200e', '142.250.72.142'])
    const probeTls = vi.fn(async (address: string) => address === '142.250.72.142')
    const controller = createDirectIpv4Controller({ resolve, probeTls, now: () => now, cacheTtlMs: 60_000 })

    expect(controller.isPreferred()).toBe(false)
    expect(await controller.probe('www.youtube.com')).toBe(true)
    expect(controller.isPreferred()).toBe(true)
    expect(resolve).toHaveBeenCalledTimes(1)
    expect(probeTls).toHaveBeenCalledTimes(2)

    // Subsequent calls within TTL hit cache without re-probing.
    expect(await controller.probe('www.youtube.com')).toBe(true)
    expect(resolve).toHaveBeenCalledTimes(1)

    // After TTL expiry, probe runs again.
    now += 60_001
    expect(controller.isPreferred()).toBe(false)
    expect(await controller.probe('www.youtube.com')).toBe(true)
    expect(resolve).toHaveBeenCalledTimes(2)
  })

  it('keeps default dual-stack and aborts the IPv4 probe immediately when IPv6 succeeds', async () => {
    let ipv4Aborted = false
    const resolve = vi.fn(async () => ['2607:f8b0::200e', '142.250.72.142'])
    const probeTls = vi.fn(async (address: string, _host: string, _port: number, _timeout: number, signal: AbortSignal) => {
      if (address === '2607:f8b0::200e') return true
      return await new Promise<boolean>(resolvePromise => {
        signal.addEventListener('abort', () => { ipv4Aborted = true; resolvePromise(false) }, { once: true })
      })
    })
    const controller = createDirectIpv4Controller({ resolve, probeTls })

    expect(await controller.probe('www.youtube.com')).toBe(false)
    expect(ipv4Aborted).toBe(true)
    expect(controller.isPreferred()).toBe(false)
    // Cached keep-default prevents immediate re-probe.
    expect(await controller.probe('www.youtube.com')).toBe(false)
    expect(resolve).toHaveBeenCalledTimes(1)
  })

  it('does not cache inconclusive results when both IPv6 and IPv4 fail', async () => {
    let attempt = 0
    const resolve = vi.fn(async () => ['2607:f8b0::200e', '142.250.72.142'])
    const probeTls = vi.fn(async (address: string) => {
      if (attempt === 0) return false
      return address === '142.250.72.142'
    })
    const controller = createDirectIpv4Controller({ resolve, probeTls })

    expect(await controller.probe('www.youtube.com')).toBe(false)
    expect(controller.isPreferred()).toBe(false)
    attempt = 1
    expect(await controller.probe('www.youtube.com')).toBe(true)
    expect(resolve).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['IPv4-first dual-stack', ['142.250.72.142', '2607:f8b0::200e']],
    ['IPv4-only', ['142.250.72.142']],
    ['IPv6-only', ['2607:f8b0::200e']],
  ])('skips TLS probing on %s DNS results', async (_label, records) => {
    const resolve = vi.fn(async () => records)
    const probeTls = vi.fn(async () => true)
    const controller = createDirectIpv4Controller({ resolve, probeTls })

    expect(await controller.probe('www.youtube.com')).toBe(false)
    expect(probeTls).not.toHaveBeenCalled()
    expect(controller.isPreferred()).toBe(false)
  })

  it('deduplicates concurrent probes, cancels only when all waiters abort, and invalidates stale completions', async () => {
    let releaseV6!: (ok: boolean) => void
    let probeAborted = false
    const resolve = vi.fn(async () => ['2607:f8b0::200e', '142.250.72.142'])
    const probeTls = vi.fn(async (address: string, _host: string, _port: number, _timeout: number, signal: AbortSignal) => {
      if (address === '142.250.72.142') return true
      return await new Promise<boolean>(resolvePromise => {
        releaseV6 = resolvePromise
        signal.addEventListener('abort', () => { probeAborted = true; resolvePromise(false) }, { once: true })
      })
    })
    const controller = createDirectIpv4Controller({ resolve, probeTls })

    const abort1 = new AbortController()
    const p1 = controller.probe('www.youtube.com', abort1.signal)
    const p2 = controller.probe('www.youtube.com')
    await vi.waitFor(() => expect(probeTls).toHaveBeenCalledTimes(2))

    // Aborting caller 1 must not cancel caller 2's shared probe.
    abort1.abort()
    await expect(p1).rejects.toThrow()
    expect(probeAborted).toBe(false)

    // Invalidating mid-flight aborts the probe and prevents stale cache write.
    controller.invalidate()
    expect(probeAborted).toBe(true)
    releaseV6(false)
    expect(await p2).toBe(false)
    expect(controller.isPreferred()).toBe(false)
  })

  it('reports IPv4 DNS availability cleanly via hasIpv4Address', async () => {
    const resolve = vi.fn<(_: string) => Promise<string[]>>()
      .mockResolvedValueOnce(['2607:f8b0::1', '142.250.0.1'])
      .mockResolvedValueOnce(['2607:f8b0::1'])
      .mockRejectedValueOnce(new Error('ENOTFOUND'))
    const controller = createDirectIpv4Controller({ resolve, probeTls: async () => false })

    expect(await controller.hasIpv4Address('www.youtube.com')).toBe(true)
    expect(await controller.hasIpv4Address('ipv6-only.invalid')).toBe(false)
    expect(await controller.hasIpv4Address('broken.invalid')).toBe(false)
  })
})

describe('isDirectIpv4RetryableError', () => {
  it('accepts direct connect/timeout/TLS-reset errors and rejects cert, DNS, HTTP, and refusal errors', () => {
    for (const retryable of [
      new StreamFailureError({ stage: 'connect', code: 'connection-timeout', message: '网络连接超时' }),
      new StreamFailureError({ stage: 'connect', code: 'connection-failed', message: '网络连接中断' }),
      new StreamFailureError({ stage: 'connect', code: 'connection-refused', message: '网络连接被拒绝' }),
      new StreamFailureError({ stage: 'connect', code: 'tls-failed', message: 'TLS 握手失败或连接被中断' }),
      Object.assign(new Error('yt-dlp 超时或已取消'), { code: 'timeout' }),
      new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }),
      new TypeError('fetch failed', { cause: { code: 'ETIMEDOUT' } }),
      new TypeError('fetch failed', { cause: { code: 'ERR_TLS_HANDSHAKE_TIMEOUT' } }),
    ]) {
      expect(isDirectIpv4RetryableError(retryable)).toBe(true)
    }

    for (const nonRetryable of [
      new StreamFailureError({ stage: 'connect', code: 'tls-certificate', message: '服务器证书校验失败' }),
      new StreamFailureError({ stage: 'connect', code: 'dns-failed', message: '域名解析失败' }),
      new StreamFailureError({ stage: 'http', code: 'http-403', message: '服务器返回 HTTP 403', status: 403 }),
      new StreamFailureError({ stage: 'http', code: 'http-429', message: '服务器返回 HTTP 429', status: 429 }),
      new StreamFailureError({ stage: 'resolve', code: 'restricted', reason: 'bot-check', message: 'bot' }),
      new TypeError('fetch failed', { cause: { code: 'CERT_HAS_EXPIRED' } }),
      new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } }),
      Object.assign(new Error('YouTube 取流失败，请检查直播状态和网络'), { code: 'extractor-failed' }),
      new ProxyError('dns-failed', 'no ipv4', 403, true),
      new DOMException('Aborted', 'AbortError'),
    ]) {
      expect(isDirectIpv4RetryableError(nonRetryable)).toBe(false)
    }
  })
})

describe('runWithDirectIpv4Fallback for YouTube auth verification', () => {
  it('applies manual force-IPv4 directly without probing, while preserving strict no-media context and proxy bypass', async () => {
    const probeTls = vi.fn(async () => true)
    const directIpv4 = createDirectIpv4Controller({ resolve: async () => ['2607:f8b0::1', '142.250.0.1'], probeTls })
    let media: MediaNetworkOptions = { ...DEFAULT_MEDIA_NETWORK, youtubeForceIpv4: true }
    let proxyResult = 'DIRECT'
    const policy = new NetworkPolicy(async () => proxyResult, () => 'direct', Date.now, 15_000, undefined, () => media, undefined, directIpv4)

    // Manual force on direct route: strict ipFamily 4, no probe, no media relaxations.
    const seenRoutes: unknown[] = []
    await runWithDirectIpv4Fallback({
      url: 'https://www.youtube.com/account',
      network: policy.youtubeAuthContext(),
      directIpv4,
      run: async net => {
        expect(net.media).toBeUndefined()
        seenRoutes.push(await net.route('https://www.youtube.com/account'))
        return 'ok'
      },
    })
    expect(seenRoutes).toEqual([{ kind: 'direct', ipFamily: 4, ipFamilyStrict: true }])
    expect(probeTls).not.toHaveBeenCalled()

    // Proxy route: never applies ipFamily 4 and never probes.
    proxyResult = 'PROXY 127.0.0.1:7890'
    policy.invalidate()
    media = { ...DEFAULT_MEDIA_NETWORK, youtubeForceIpv4: true }
    const proxyRoutes: unknown[] = []
    await runWithDirectIpv4Fallback({
      url: 'https://www.youtube.com/account',
      network: policy.youtubeAuthContext(),
      directIpv4,
      run: async net => {
        proxyRoutes.push(await net.route('https://www.youtube.com/account'))
        return 'ok'
      },
    })
    expect(proxyRoutes).toEqual([{ kind: 'http', proxyUrl: 'http://127.0.0.1:7890/' }])
    expect(probeTls).not.toHaveBeenCalled()
  })

  it('auto-falls back to IPv4 on direct transport reset during auth verification, but never retries tls-certificate', async () => {
    const resolve = vi.fn(async () => ['142.250.0.1', '2607:f8b0::1'])
    const directIpv4 = createDirectIpv4Controller({ resolve, probeTls: async () => false })
    const policy = new NetworkPolicy(async () => 'DIRECT', () => 'direct', Date.now, 15_000, undefined, () => DEFAULT_MEDIA_NETWORK, undefined, directIpv4)

    // Transport reset retries once with IPv4 and records session preference.
    const attempts: unknown[] = []
    const value = await runWithDirectIpv4Fallback({
      url: 'https://www.youtube.com/account',
      network: policy.youtubeAuthContext(),
      directIpv4,
      run: async net => {
        const route = await net.route('https://www.youtube.com/account')
        attempts.push(route)
        if (attempts.length === 1) throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } })
        return 'verified'
      },
    })
    expect(value).toBe('verified')
    expect(attempts).toEqual([{ kind: 'direct' }, { kind: 'direct', ipFamily: 4 }])
    expect(directIpv4.isPreferred()).toBe(true)

    // Certificate failure must NOT trigger IPv4 retry.
    policy.invalidate()
    const certAttempts: unknown[] = []
    await expect(runWithDirectIpv4Fallback({
      url: 'https://www.youtube.com/account',
      network: policy.youtubeAuthContext(),
      directIpv4,
      run: async net => {
        certAttempts.push(await net.route('https://www.youtube.com/account'))
        throw new TypeError('fetch failed', { cause: { code: 'CERT_HAS_EXPIRED' } })
      },
    })).rejects.toThrow('fetch failed')
    expect(certAttempts).toHaveLength(1)
    expect(directIpv4.isPreferred()).toBe(false)
  })

  it('guards markPreferred against concurrent invalidate() and falls back when a stale auto IPv4 route fails', async () => {
    const directIpv4 = createDirectIpv4Controller({
      resolve: async () => ['142.250.0.1', '2607:f8b0::1'],
      probeTls: async () => false,
    })
    const policy = new NetworkPolicy(async () => 'DIRECT', () => 'direct', Date.now, 15_000, undefined, () => DEFAULT_MEDIA_NETWORK, undefined, directIpv4)

    // 1. Concurrent invalidate() during IPv4 fallback retry prevents stale cache write.
    let raceStep = 0
    await runWithDirectIpv4Fallback({
      url: 'https://www.youtube.com/account',
      network: policy.youtubeAuthContext(),
      directIpv4,
      run: async () => {
        raceStep++
        if (raceStep === 1) throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } })
        policy.invalidate()
        return 'ok'
      },
    })
    expect(raceStep).toBe(2)
    expect(directIpv4.isPreferred()).toBe(false)

    // 2. Stale auto-preferred IPv4 route failing with transport error clears cache and retries once on unconstrained direct.
    directIpv4.markPreferred()
    const staleAttempts: unknown[] = []
    const recovered = await runWithDirectIpv4Fallback({
      url: 'https://www.youtube.com/account',
      network: policy.youtubeAuthContext(),
      directIpv4,
      run: async net => {
        const route = await net.route('https://www.youtube.com/account')
        staleAttempts.push(route)
        if (staleAttempts.length === 1) throw new TypeError('fetch failed', { cause: { code: 'ENETUNREACH' } })
        return 'recovered-on-default'
      },
    })
    expect(recovered).toBe('recovered-on-default')
    expect(staleAttempts).toEqual([{ kind: 'direct', ipFamily: 4 }, { kind: 'direct' }])
    expect(directIpv4.isPreferred()).toBe(false)
  })
})
