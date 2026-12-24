import { describe, expect, it, vi } from 'vitest'
import type { MediaDescriptor, SourceRole } from '../../core/types'
import type { StreamSessionView } from '../../../electron/streamSessions'
import {
  ComboRestoreCoordinator,
  MAX_WATCH_COMBOS,
  WATCH_COMBOS_STORAGE_KEY,
  captureWatchCombo,
  planExtraStreamDiff,
  readWatchCombos,
  sanitizeComboSource,
  writeWatchCombos,
  type ComboRestoreDeps,
  type SanitizedComboSource,
  type WatchCombo,
} from './combos'
import { createPresetTree } from './splitTree'
import { createInitialWorkspace, planPresetApply } from './workspaceState'

const S1 = `stream-${'a'.repeat(32)}` as StreamSessionView['id']
const S2 = `stream-${'b'.repeat(32)}` as StreamSessionView['id']
const S3 = `stream-${'c'.repeat(32)}` as StreamSessionView['id']

function memoryStorage(): Storage {
  const map = new Map<string, string>()
  return {
    get length() { return map.size },
    clear: () => map.clear(),
    getItem: (k) => map.get(k) ?? null,
    key: (i) => [...map.keys()][i] ?? null,
    removeItem: (k) => { map.delete(k) },
    setItem: (k, v) => { map.set(k, v) },
  }
}

function makeSession(id: StreamSessionView['id'], platform: 'douyu' | 'bilibili' | 'direct', channel: string, input: string): StreamSessionView {
  return {
    id,
    input,
    phase: 'ready',
    stream: {
      platform,
      url: `/media/${id}.m3u8`,
      kind: 'hls',
      label: `${platform} ${channel}`,
      channel,
      requiresProxy: false,
      qualities: [{ id: 'origin', label: '原画' }, { id: 'hd', label: '超清' }],
      quality: 'origin',
    },
    buffer: null,
    error: null,
  }
}

function makeDescriptor(platform: 'douyu' | 'bilibili' | 'direct' | 'file', input: string, url = `/media/${platform}.m3u8`): MediaDescriptor {
  return {
    platform,
    kind: 'hls',
    input,
    url,
    label: `${platform} ${input}`,
    loop: false,
    viaProxy: false,
  }
}

describe('watch-scene combos sanitization & storage', () => {
  it('strips RTMP stream keys, URL credentials, file/blob URLs, and direct HTTP headers while saving clean sources', () => {
    expect(sanitizeComboSource({ input: 'rtmp://live.example/app/secret_key_123', platform: 'direct', label: 'RTMP' })).toBeNull()
    expect(sanitizeComboSource({ input: 'rtmps://live.example/app/secret_key_123', platform: 'direct', label: 'RTMPS' })).toBeNull()
    expect(sanitizeComboSource({ input: 'https://user:pass@cdn.example/live.m3u8', platform: 'direct', label: 'Creds' })).toBeNull()
    expect(sanitizeComboSource({ input: 'file:///C:/video.mp4', platform: 'direct', label: 'File' })).toBeNull()
    expect(sanitizeComboSource({ input: 'blob:app://app/1234', platform: 'direct', label: 'Blob' })).toBeNull()
    expect(sanitizeComboSource({
      input: 'https://cdn.example/live.m3u8',
      platform: 'direct',
      label: 'With Headers',
      hasDirectHeaders: true,
    })).toBeNull()

    const clean = sanitizeComboSource({
      input: 'https://www.douyu.com/6979222',
      platform: 'douyu',
      label: '玩机器Machine',
      quality: 'origin',
    })
    expect(clean).toEqual({
      input: 'https://www.douyu.com/6979222',
      platform: 'douyu',
      label: '玩机器Machine',
      quality: 'origin',
    })

    // Synced direct descriptor carrying custom HTTP headers (e.g. Authorization) must NOT be persisted.
    const authedDescriptor: MediaDescriptor = {
      ...makeDescriptor('direct', 'https://cdn.example/private.m3u8'),
      directHeaders: { Authorization: 'Bearer secret-token' },
    }
    const { combo: headerCombo } = captureWatchCombo({
      name: 'Auth Test',
      workspace: createInitialWorkspace(),
      sessions: [],
      sourceIntentById: new Map(),
      readExtraAudio: () => ({ muted: true, volume: 1 }),
      synced: {
        mainRole: 'official',
        official: { descriptor: authedDescriptor, muted: false, volume: 1 },
        commentary: { descriptor: null, muted: true, volume: 1 },
      },
    })
    expect(headerCombo.synced.official).toBeNull()

    // Capture skips RTMP sources and reports `skippedRtmpCount` without leaking them to localStorage.
    const base = planPresetApply(createInitialWorkspace(), '1x3', [S1, S2], false).nextState
    const rtmpSession = makeSession(S2, 'direct', 'rtmp', 'rtmp://push.example/live/super-secret')
    const normalSession = makeSession(S1, 'douyu', '6979222', 'https://www.douyu.com/6979222')
    const { combo, skippedRtmpCount } = captureWatchCombo({
      name: 'Major 主舞台',
      workspace: base,
      sessions: [normalSession, rtmpSession],
      sourceIntentById: new Map(),
      readExtraAudio: () => ({ muted: false, volume: 0.7 }),
      synced: {
        mainRole: 'official',
        official: { descriptor: makeDescriptor('bilibili', 'https://live.bilibili.com/6'), muted: false, volume: 1 },
        commentary: { descriptor: makeDescriptor('direct', 'rtmps://secret.example/live/key'), muted: true, volume: 0.5 },
      },
    })
    expect(skippedRtmpCount).toBe(2)
    expect(combo.synced.commentary).toBeNull()
    expect(combo.slots.find((s) => s.slotId === 'slot-2')).toEqual({ slotId: 'slot-2', kind: 'empty' })

    const storage = memoryStorage()
    writeWatchCombos([combo], storage)
    expect(storage.getItem(WATCH_COMBOS_STORAGE_KEY)).not.toContain('super-secret')
    expect(storage.getItem(WATCH_COMBOS_STORAGE_KEY)).not.toContain('secret.example')
    expect(readWatchCombos(storage)).toHaveLength(1)
  })

  it('persists ytdlp-generic and dynamic plugin platforms in watch combos while rejecting spoofed, RTMP, credential, or invalid-id sources', () => {
    const generic = sanitizeComboSource({
      input: 'https://www.nicovideo.jp/watch/sm12345',
      platform: 'ytdlp-generic',
      label: '通用取流 / www.nicovideo.jp',
      quality: '1080p',
    })
    const customPlugin = sanitizeComboSource({
      input: 'https://kick.com/xqc',
      platform: 'kick',
      label: 'Kick / xqc',
    })
    expect(generic).toEqual({
      input: 'https://www.nicovideo.jp/watch/sm12345',
      platform: 'ytdlp-generic',
      label: '通用取流 / www.nicovideo.jp',
      quality: '1080p',
    })
    expect(customPlugin).toEqual({
      input: 'https://kick.com/xqc',
      platform: 'kick',
      label: 'Kick / xqc',
    })

    // Reject spoofing mainstream platform as ytdlp-generic, RTMP, credentials, DASH .mpd, and invalid platform IDs.
    expect(sanitizeComboSource({ input: 'https://live.bilibili.com/6', platform: 'ytdlp-generic', label: 'spoof' })).toBeNull()
    expect(sanitizeComboSource({ input: 'rtmps://edge.example/live/secret', platform: 'ytdlp-generic', label: 'rtmp' })).toBeNull()
    expect(sanitizeComboSource({ input: 'https://user:pass@example.com/live', platform: 'kick', label: 'creds' })).toBeNull()
    expect(sanitizeComboSource({ input: 'https://cdn.example/live.mpd', platform: 'ytdlp-generic', label: 'dash' })).toBeNull()
    expect(sanitizeComboSource({ input: 'https://example.com/live', platform: 'file', label: 'file' })).toBeNull()
    expect(sanitizeComboSource({ input: 'https://example.com/live', platform: 'Bad_Platform', label: 'bad' })).toBeNull()

    const genericSession: StreamSessionView = {
      id: S1,
      input: 'https://www.nicovideo.jp/watch/sm12345',
      phase: 'ready',
      stream: {
        platform: 'ytdlp-generic',
        url: '/media/s1.m3u8',
        kind: 'hls',
        label: '通用取流 / www.nicovideo.jp',
        channel: 'www.nicovideo.jp',
        requiresProxy: false,
        qualities: [{ id: '1080p', label: '1080p' }],
        quality: '1080p',
      },
      buffer: null,
      error: null,
    }
    const base = planPresetApply(createInitialWorkspace(), '1x2', [S1], false).nextState
    const { combo } = captureWatchCombo({
      name: '通用站点组合',
      workspace: base,
      sessions: [genericSession],
      sourceIntentById: new Map(),
      readExtraAudio: () => ({ muted: false, volume: 0.8 }),
      synced: {
        mainRole: 'official',
        official: {
          descriptor: {
            platform: 'ytdlp-generic',
            kind: 'hls',
            input: 'https://vimeo.com/123456',
            url: '/media/vimeo.m3u8',
            label: '通用取流 / vimeo.com',
            loop: false,
            viaProxy: false,
          },
          muted: false,
          volume: 1,
        },
        commentary: {
          descriptor: {
            platform: 'kick',
            kind: 'hls',
            input: 'https://kick.com/xqc',
            url: '/media/kick.m3u8',
            label: 'Kick / xqc',
            loop: false,
            viaProxy: false,
          },
          muted: false,
          volume: 0.9,
        },
      },
    })
    const storage = memoryStorage()
    writeWatchCombos([combo], storage)
    const restored = readWatchCombos(storage)
    expect(restored).toHaveLength(1)
    expect(restored[0]!.synced.official?.source).toMatchObject({ platform: 'ytdlp-generic', input: 'https://vimeo.com/123456' })
    expect(restored[0]!.synced.commentary?.source).toMatchObject({ platform: 'kick', input: 'https://kick.com/xqc' })
    expect(restored[0]!.slots.find(s => s.slotId === 'slot-1')?.extra?.source).toMatchObject({
      platform: 'ytdlp-generic',
      input: 'https://www.nicovideo.jp/watch/sm12345',
      quality: '1080p',
    })
  })

  it('caps stored combos at MAX_WATCH_COMBOS and performs 1-to-1 greedy diff without double-assigning sessions', () => {
    const storage = memoryStorage()
    const base = createInitialWorkspace()
    const many: WatchCombo[] = Array.from({ length: MAX_WATCH_COMBOS + 5 }, (_, i) => captureWatchCombo({
      id: `combo-${i}`,
      name: `组合 ${i}`,
      workspace: base,
      sessions: [],
      sourceIntentById: new Map(),
      readExtraAudio: () => ({ muted: true, volume: 1 }),
      synced: {
        mainRole: 'official',
        official: { descriptor: null, muted: false, volume: 1 },
        commentary: { descriptor: null, muted: true, volume: 1 },
      },
    }).combo)
    writeWatchCombos(many, storage)
    expect(readWatchCombos(storage)).toHaveLength(MAX_WATCH_COMBOS)

    // Duplicate desired room with only 1 live session -> reuses once, opens a second, closes unrelated.
    const live1 = makeSession(S1, 'douyu', '6979222', 'https://www.douyu.com/6979222')
    const liveUnrelated = makeSession(S2, 'bilibili', '999', 'https://live.bilibili.com/999')
    const desiredRoom: SanitizedComboSource = { input: 'https://www.douyu.com/6979222', platform: 'douyu', label: '6979222' }
    const plan = planExtraStreamDiff(
      [
        { slotId: 'slot-0', kind: 'primary' },
        { slotId: 'slot-1', kind: 'extra', extra: { source: desiredRoom, muted: false, volume: 0.8 } },
        { slotId: 'slot-2', kind: 'extra', extra: { source: desiredRoom, muted: true, volume: 0.5 } },
      ],
      [live1, liveUnrelated],
      new Map(),
    )
    expect(plan.reused.map((r) => ({ slotId: r.slotId, id: r.session.id }))).toEqual([{ slotId: 'slot-1', id: S1 }])
    expect(plan.toOpen.map((o) => o.slotId)).toEqual(['slot-2'])
    expect(plan.toClose.map((s) => s.id)).toEqual([S2])

    // Failed live sessions are NEVER reused — they are scheduled for close + fresh open on retry.
    const failedLive = { ...live1, phase: 'failed' as const, error: '拉流失败' }
    const retryPlan = planExtraStreamDiff(
      [
        { slotId: 'slot-0', kind: 'primary' },
        { slotId: 'slot-1', kind: 'extra', extra: { source: desiredRoom, muted: false, volume: 0.8 } },
      ],
      [failedLive],
      new Map(),
    )
    expect(retryPlan.reused).toEqual([])
    expect(retryPlan.toClose.map((s) => s.id)).toEqual([S1])
    expect(retryPlan.toOpen.map((o) => o.slotId)).toEqual(['slot-1'])
  })
})

describe('ComboRestoreCoordinator concurrency guarantees', () => {
  function comboFixture(options: {
    id: string
    officialInput?: string | null
    extraInputs?: string[]
  }): WatchCombo {
    const extras = options.extraInputs ?? []
    const presetId = extras.length === 0 ? '1x1' : extras.length === 1 ? '1x2' : '1x3'
    const tree = createPresetTree(presetId)
    return {
      id: options.id,
      name: options.id,
      updatedAt: Date.now(),
      tree,
      presetId,
      borderless: false,
      secondaryInSplit: false,
      synced: {
        mainRole: 'official',
        official: options.officialInput
          ? { source: { input: options.officialInput, platform: 'douyu', label: options.officialInput }, muted: false, volume: 0.9 }
          : null,
        commentary: null,
      },
      slots: [
        { slotId: 'slot-0', kind: 'primary' },
        ...extras.map((input, idx) => ({
          slotId: `slot-${idx + 1}`,
          kind: 'extra' as const,
          extra: {
            source: { input, platform: 'douyu' as const, label: input },
            muted: false,
            volume: 0.8,
          },
        })),
      ],
    }
  }

  it('Blocker 1: reuses synced role when clean, supersedes & restores backend when tainted, and unloads even empty roles on cancel', async () => {
    const coordinator = new ComboRestoreCoordinator()
    let resolveLoadA!: (ok: boolean) => void
    const supersedeSyncedRole = vi.fn()
    const unloadSyncedRole = vi.fn()
    const setSyncedAudio = vi.fn()
    let currentOfficial: MediaDescriptor | null = makeDescriptor('douyu', 'https://www.douyu.com/100')
    let loadCalls = 0

    const deps: ComboRestoreDeps = {
      getCurrentSyncedDescriptor: (role: SourceRole) => (role === 'official' ? currentOfficial : null),
      getCurrentMainRole: () => 'official',
      supersedeSyncedRole,
      unloadSyncedRole,
      loadSyncedRole: vi.fn(async (_role, source) => {
        loadCalls += 1
        if (source.input.includes('/200')) {
          return await new Promise<boolean>((resolve) => { resolveLoadA = resolve })
        }
        return true
      }),
      swapSyncedRoles: vi.fn(),
      setSyncedAudio,
      fetchLiveExtraSessions: vi.fn(async () => []),
      getExtraSourceIntent: () => undefined,
      rememberExtraSourceIntent: vi.fn(),
      closeExtraSession: vi.fn(async () => {}),
      openExtraSession: vi.fn(async () => ({ ok: false as const, message: 'unused' })),
      switchExtraQuality: vi.fn(async () => {}),
      applyExtraAudio: vi.fn(),
      applyWorkspaceLayout: vi.fn(),
      assignExtraToSlot: vi.fn(),
    }

    // 1) Clean non-overlapping restore wanting room 100 reuses official with ZERO reload.
    const cleanRes = await coordinator.restore(comboFixture({ id: 'clean', officialInput: 'https://www.douyu.com/100' }), deps)
    expect(cleanRes.status).toBe('completed')
    expect(loadCalls).toBe(0)
    setSyncedAudio.mockClear()

    // 2) Overlapping restore: A starts switching official to room 200 (slow, tainting backend role).
    const promiseA = coordinator.restore(comboFixture({ id: 'A', officialInput: 'https://www.douyu.com/200' }), deps)
    await Promise.resolve()
    await Promise.resolve()

    // Before A finishes, B arrives wanting room 100: B immediately supersedes A AND re-resolves 100
    // because A's backend attempt may have retired 100's backend buffer.
    const promiseB = coordinator.restore(comboFixture({ id: 'B', officialInput: 'https://www.douyu.com/100' }), deps)
    expect(supersedeSyncedRole).toHaveBeenCalledWith('official')

    resolveLoadA(true)
    const [resA, resB] = await Promise.all([promiseA, promiseB])

    expect(resA.status).toBe('cancelled')
    expect(resB.status).toBe('completed')
    expect(loadCalls).toBe(2)
    expect(setSyncedAudio).toHaveBeenCalledTimes(1)

    // 3) Empty-target overlapping cancel: official is initially empty, A starts loading 200,
    //    then C arrives with official = null -> unloadSyncedRole MUST run even when currentDesc is null!
    currentOfficial = null
    unloadSyncedRole.mockClear()
    const promiseA2 = coordinator.restore(comboFixture({ id: 'A2', officialInput: 'https://www.douyu.com/200' }), deps)
    await Promise.resolve()
    await Promise.resolve()
    const promiseC = coordinator.restore(comboFixture({ id: 'C', officialInput: null }), deps)
    resolveLoadA(true)
    const [resA2, resC] = await Promise.all([promiseA2, promiseC])
    expect(resA2.status).toBe('cancelled')
    expect(resC.status).toBe('completed')
    expect(unloadSyncedRole).toHaveBeenCalledWith('official')
  })

  it('Blocker 2: serializes extra stream opens, closes A newly opened session before opening B sessions, and leaks zero ghost streams', async () => {
    const coordinator = new ComboRestoreCoordinator()
    const live = new Map<string, StreamSessionView>()
    const callOrder: string[] = []
    let releaseOpenA1!: () => void

    const deps: ComboRestoreDeps = {
      getCurrentSyncedDescriptor: () => null,
      getCurrentMainRole: () => 'official',
      supersedeSyncedRole: vi.fn(),
      unloadSyncedRole: vi.fn(),
      loadSyncedRole: vi.fn(async () => true),
      swapSyncedRoles: vi.fn(),
      setSyncedAudio: vi.fn(),
      fetchLiveExtraSessions: vi.fn(async () => [...live.values()]),
      getExtraSourceIntent: () => undefined,
      rememberExtraSourceIntent: vi.fn(),
      closeExtraSession: vi.fn(async (streamId: string) => {
        callOrder.push(`close:${streamId}`)
        live.delete(streamId)
      }),
      openExtraSession: vi.fn(async (source: SanitizedComboSource) => {
        callOrder.push(`open-start:${source.input}`)
        if (source.input === 'https://www.douyu.com/111') {
          await new Promise<void>((resolve) => { releaseOpenA1 = resolve })
          const created = makeSession(S1, 'douyu', '111', source.input)
          live.set(S1, created)
          callOrder.push(`open-done:${S1}`)
          return { ok: true as const, view: created }
        }
        const id = source.input === 'https://www.douyu.com/333' ? S3 : S2
        const created = makeSession(id, 'douyu', source.input.slice(-3), source.input)
        live.set(id, created)
        callOrder.push(`open-done:${id}`)
        return { ok: true as const, view: created }
      }),
      switchExtraQuality: vi.fn(async () => {}),
      applyExtraAudio: vi.fn(),
      applyWorkspaceLayout: vi.fn(),
      assignExtraToSlot: vi.fn(),
    }

    // Restore A wants 2 streams: 111 and 222.
    const promiseA = coordinator.restore(
      comboFixture({ id: 'A', extraInputs: ['https://www.douyu.com/111', 'https://www.douyu.com/222'] }),
      deps,
    )
    // Wait until A has dispatched open for 111.
    while (!releaseOpenA1) {
      await Promise.resolve()
    }

    // While 111 is in flight, Restore B arrives wanting only 333.
    const promiseB = coordinator.restore(
      comboFixture({ id: 'B', extraInputs: ['https://www.douyu.com/333'] }),
      deps,
    )

    // Release 111; B awaits A's entire in-flight open tail and closes ALL streams A opened
    // BEFORE opening 333, leaking zero ghost sessions!
    releaseOpenA1()
    const [resA, resB] = await Promise.all([promiseA, promiseB])

    expect(resA.status).toBe('cancelled')
    expect(resB.status).toBe('completed')
    const openBIndex = callOrder.indexOf('open-start:https://www.douyu.com/333')
    expect(openBIndex).toBeGreaterThan(-1)
    expect(callOrder.indexOf(`close:${S1}`)).toBeGreaterThan(-1)
    expect(callOrder.indexOf(`close:${S1}`)).toBeLessThan(openBIndex)
    expect(callOrder.indexOf(`close:${S2}`)).toBeGreaterThan(-1)
    expect(callOrder.indexOf(`close:${S2}`)).toBeLessThan(openBIndex)
    // Final live sessions contain ONLY B's stream S3 — zero leaked ghost sessions!
    expect([...live.keys()]).toEqual([S3])
  })

  it('completes with partial failure report when one extra room fails while placing succeeded rooms', async () => {
    const coordinator = new ComboRestoreCoordinator()
    const assignExtraToSlot = vi.fn()
    const deps: ComboRestoreDeps = {
      getCurrentSyncedDescriptor: () => null,
      getCurrentMainRole: () => 'official',
      supersedeSyncedRole: vi.fn(),
      unloadSyncedRole: vi.fn(),
      loadSyncedRole: vi.fn(async () => true),
      swapSyncedRoles: vi.fn(),
      setSyncedAudio: vi.fn(),
      fetchLiveExtraSessions: vi.fn(async () => []),
      getExtraSourceIntent: () => undefined,
      rememberExtraSourceIntent: vi.fn(),
      closeExtraSession: vi.fn(async () => {}),
      openExtraSession: vi.fn(async (source: SanitizedComboSource) => {
        if (source.input.includes('404')) return { ok: false as const, message: '未开播' }
        return { ok: true as const, view: makeSession(S1, 'douyu', '6979222', source.input) }
      }),
      switchExtraQuality: vi.fn(async () => {}),
      applyExtraAudio: vi.fn(),
      applyWorkspaceLayout: vi.fn(),
      assignExtraToSlot,
    }

    const res = await coordinator.restore(
      comboFixture({ id: 'partial', extraInputs: ['https://www.douyu.com/6979222', 'https://www.douyu.com/404'] }),
      deps,
    )
    expect(res.status).toBe('completed')
    expect(res.failures).toHaveLength(1)
    expect(res.failures[0]).toContain('未开播')
    expect(assignExtraToSlot).toHaveBeenCalledWith('slot-1', S1)
    expect(assignExtraToSlot).toHaveBeenCalledTimes(1)
  })

  it('caps concurrent extra-stream opens to 2 and prevents launching queued opens after supersession', async () => {
    const coordinator = new ComboRestoreCoordinator()
    const live = new Map<string, StreamSessionView>()
    let inFlight = 0
    let maxInFlight = 0
    const startedInputs: string[] = []
    const resolvers: Array<() => void> = []

    const deps: ComboRestoreDeps = {
      getCurrentSyncedDescriptor: () => null,
      getCurrentMainRole: () => 'official',
      supersedeSyncedRole: vi.fn(),
      unloadSyncedRole: vi.fn(),
      loadSyncedRole: vi.fn(async () => true),
      swapSyncedRoles: vi.fn(),
      setSyncedAudio: vi.fn(),
      fetchLiveExtraSessions: vi.fn(async () => [...live.values()]),
      getExtraSourceIntent: () => undefined,
      rememberExtraSourceIntent: vi.fn(),
      closeExtraSession: vi.fn(async (id: string) => { live.delete(id) }),
      openExtraSession: vi.fn(async (source: SanitizedComboSource) => {
        startedInputs.push(source.input)
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        await new Promise<void>((resolve) => { resolvers.push(resolve) })
        inFlight -= 1
        const suffix = source.input.slice(-3)
        const id = `stream-${suffix.padEnd(32, '0')}` as StreamSessionView['id']
        const view = makeSession(id, 'douyu', suffix, source.input)
        live.set(id, view)
        return { ok: true as const, view }
      }),
      switchExtraQuality: vi.fn(async () => {}),
      applyExtraAudio: vi.fn(),
      applyWorkspaceLayout: vi.fn(),
      assignExtraToSlot: vi.fn(),
    }

    const restoreOld = coordinator.restore(
      comboFixture({
        id: 'old-4',
        extraInputs: [
          'https://www.douyu.com/101',
          'https://www.douyu.com/102',
          'https://www.douyu.com/103',
          'https://www.douyu.com/104',
        ],
      }),
      deps,
    )

    while (resolvers.length < 2) {
      await Promise.resolve()
    }
    expect(maxInFlight).toBe(2)
    expect(startedInputs).toEqual([
      'https://www.douyu.com/101',
      'https://www.douyu.com/102',
    ])

    // Supersede while 2 opens are in flight: 103 & 104 must never start.
    const restoreNew = coordinator.restore(
      comboFixture({ id: 'new-1', extraInputs: ['https://www.douyu.com/999'] }),
      deps,
    )

    resolvers.splice(0, 2).forEach((fn) => fn())
    while (resolvers.length < 1) {
      await Promise.resolve()
    }
    resolvers.splice(0).forEach((fn) => fn())

    const [resOld, resNew] = await Promise.all([restoreOld, restoreNew])
    expect(resOld.status).toBe('cancelled')
    expect(resNew.status).toBe('completed')
    expect(startedInputs).not.toContain('https://www.douyu.com/103')
    expect(startedInputs).not.toContain('https://www.douyu.com/104')
    expect(startedInputs).toContain('https://www.douyu.com/999')
    expect([...live.values()].map(s => s.input)).toEqual(['https://www.douyu.com/999'])
  })

  it('continues opening queued streams when openExtraSession rejects on an earlier room', async () => {
    const coordinator = new ComboRestoreCoordinator()
    const assignExtraToSlot = vi.fn()
    const deps: ComboRestoreDeps = {
      getCurrentSyncedDescriptor: () => null,
      getCurrentMainRole: () => 'official',
      supersedeSyncedRole: vi.fn(),
      unloadSyncedRole: vi.fn(),
      loadSyncedRole: vi.fn(async () => true),
      swapSyncedRoles: vi.fn(),
      setSyncedAudio: vi.fn(),
      fetchLiveExtraSessions: vi.fn(async () => []),
      getExtraSourceIntent: () => undefined,
      rememberExtraSourceIntent: vi.fn(),
      closeExtraSession: vi.fn(async () => {}),
      openExtraSession: vi.fn(async (source: SanitizedComboSource) => {
        if (source.input.includes('101') || source.input.includes('102')) {
          throw new Error('IPC rejected')
        }
        const suffix = source.input.slice(-3)
        return { ok: true as const, view: makeSession(`stream-${suffix.padEnd(32, '0')}` as StreamSessionView['id'], 'douyu', suffix, source.input) }
      }),
      switchExtraQuality: vi.fn(async () => {}),
      applyExtraAudio: vi.fn(),
      applyWorkspaceLayout: vi.fn(),
      assignExtraToSlot,
    }

    const res = await coordinator.restore(
      comboFixture({
        id: 'reject-resilience',
        extraInputs: [
          'https://www.douyu.com/101',
          'https://www.douyu.com/102',
          'https://www.douyu.com/103',
        ],
      }),
      deps,
    )
    expect(res.status).toBe('completed')
    expect(res.failures).toHaveLength(2)
    expect(assignExtraToSlot).toHaveBeenCalledTimes(1)
  })
})
