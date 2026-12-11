import { describe, expect, it, vi } from 'vitest'
import { FeatureApi } from '../server/featureApi'
import { createOnlineUpdateHandlers } from './onlineUpdateHandlers'
import type { OnlineUpdateState } from './onlineUpdateContracts'

function fixture() {
  const item = { phase: 'ready' as const, mode: 'full' as const, fallbackReason: null, version: '0.3.0', notes: '', downloadedBytes: 1024, totalBytes: 1024, message: '' }
  const state: OnlineUpdateState = { phase: 'idle', source: 'github', availableSources: ['github', 'gitcode'], currentAppVersion: '0.2.0',
    checkedAt: null, message: '', application: item }
  const options = {
    service: { state: vi.fn(() => state), setSource: vi.fn(() => state), check: vi.fn(async () => state),
      download: vi.fn(async () => state), cancel: vi.fn(async () => state) },
    isPrimary: (id: number | undefined) => id === 1,
    apply: vi.fn(async () => false),
  }
  const api = new FeatureApi(createOnlineUpdateHandlers(options))
  return { options, state, call: (method: string, args: unknown = undefined, senderId = 1) => api.invoke(method, args, { senderId }) }
}

describe('online update IPC boundary', () => {
  it.each([
    ['getOnlineUpdateState', undefined],
    ['setOnlineUpdateSource', { source: 'gitcode' }],
    ['checkOnlineUpdate', undefined],
    ['downloadOnlineUpdate', { kind: 'application' }],
    ['cancelOnlineUpdate', undefined],
    ['applyOnlineUpdate', { kind: 'application' }],
  ] as const)('rejects non-primary window %s with valid args', async (method, args) => {
    const f = fixture()
    expect(await f.call(method, args, 2)).toMatchObject({ ok: false, code: 'forbidden' })
    expect(f.options.apply).not.toHaveBeenCalled()
    expect(f.options.service.download).not.toHaveBeenCalled()
  })

  it.each([
    ['getOnlineUpdateState', {}],
    ['checkOnlineUpdate', { url: 'https://bad.example/' }],
    ['setOnlineUpdateSource', { source: 'other' }],
    ['setOnlineUpdateSource', { source: 'github', publicKey: 'evil' }],
    ['downloadOnlineUpdate', { kind: 'frontend' }],
    ['downloadOnlineUpdate', { kind: 'application', path: 'malware.exe' }],
    ['downloadOnlineUpdate', { kind: 'arbitrary' }],
    ['applyOnlineUpdate', { kind: 'frontend' }],
    ['applyOnlineUpdate', { kind: 'application', url: 'evil' }],
    ['cancelOnlineUpdate', null],
  ])('rejects invalid or removed-channel data for %s', async (method, args) => {
    expect(await fixture().call(method as string, args)).toMatchObject({ ok: false, code: 'invalid-arguments' })
  })

  it('rejects removed frontend methods as not-found on FeatureApi', async () => {
    const f = fixture()
    expect(await f.call('rollbackFrontendUpdate', undefined)).toMatchObject({ ok: false, code: 'not-found' })
    expect(await f.call('reportFrontendReady', { bridgeVersion: 1 })).toMatchObject({ ok: false, code: 'not-found' })
  })

  it('downloads application updates without asking to apply or executing a file, and allows cancellation', async () => {
    const f = fixture()
    expect(await f.call('downloadOnlineUpdate', { kind: 'application' })).toMatchObject({ ok: true })
    expect(await f.call('cancelOnlineUpdate')).toMatchObject({ ok: true })
    expect(f.options.service.download).toHaveBeenCalledWith()
    expect(f.options.apply).not.toHaveBeenCalled()
  })

  it('holds mutations during native confirmation and releases them when declined', async () => {
    const f = fixture()
    let confirm!: (accepted: boolean) => void
    f.options.apply.mockImplementation(() => new Promise(resolve => { confirm = resolve }))
    const first = f.call('applyOnlineUpdate', { kind: 'application' })
    expect(await f.call('applyOnlineUpdate', { kind: 'application' })).toMatchObject({ ok: false, code: 'busy' })
    expect(await f.call('downloadOnlineUpdate', { kind: 'application' })).toMatchObject({ ok: false, code: 'busy' })
    expect(await f.call('setOnlineUpdateSource', { source: 'gitcode' })).toMatchObject({ ok: false, code: 'busy' })
    expect(await f.call('getOnlineUpdateState')).toMatchObject({ ok: true })
    confirm(false)
    expect(await first).toMatchObject({ ok: true, value: { accepted: false } })
    expect(await f.call('checkOnlineUpdate')).toMatchObject({ ok: true })
  })

  it('never applies an incomplete or non-ready application update', async () => {
    const f = fixture()
    f.state.application = { ...f.state.application, phase: 'downloading' }
    expect(await f.call('applyOnlineUpdate', { kind: 'application' })).toMatchObject({ ok: false, code: 'busy' })
    f.state.application = { ...f.state.application, phase: 'available' }
    expect(await f.call('applyOnlineUpdate', { kind: 'application' })).toMatchObject({ ok: false, code: 'not-available' })
    expect(f.options.apply).not.toHaveBeenCalled()
  })
})
