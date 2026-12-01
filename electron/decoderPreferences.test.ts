import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DECODER_PREFERENCES_FILE, PRESENTATION_PREFERENCES_FILE, DecoderPreferences } from './decoderPreferences'

describe('process decoder preferences', () => {
  let directory: string
  beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'stream-sync-decoder-')) })
  afterEach(async () => { await rm(directory, { recursive: true, force: true }) })

  it('defaults to existing automatic decoding without creating any file', async () => {
    expect(new DecoderPreferences(directory).get()).toEqual({
      mode: 'auto',
      effectiveMode: 'auto',
      restartRequired: false,
      forcedByCommandLine: false,
      directComposition: 'auto',
      effectiveDirectComposition: 'auto',
      directCompositionRestartRequired: false,
      directCompositionForcedByCommandLine: false,
    })
    expect(await readdir(directory)).toEqual([])
  })

  it('persists decoder selections atomically in the strict 2-key v1 file and changes effective mode only at next startup', async () => {
    const preferences = new DecoderPreferences(directory)
    expect(await preferences.set('software')).toEqual({
      mode: 'software',
      effectiveMode: 'auto',
      restartRequired: true,
      forcedByCommandLine: false,
      directComposition: 'auto',
      effectiveDirectComposition: 'auto',
      directCompositionRestartRequired: false,
      directCompositionForcedByCommandLine: false,
    })
    expect(JSON.parse(await readFile(join(directory, DECODER_PREFERENCES_FILE), 'utf8'))).toEqual({ version: 1, mode: 'software' })
    expect(await readdir(directory)).toEqual([DECODER_PREFERENCES_FILE])
    const restarted = new DecoderPreferences(directory)
    expect(restarted.get()).toMatchObject({ mode: 'software', effectiveMode: 'software', restartRequired: false, directComposition: 'auto', effectiveDirectComposition: 'auto' })
    expect(await restarted.set('auto')).toMatchObject({ mode: 'auto', effectiveMode: 'software', restartRequired: true })
    expect(new DecoderPreferences(directory).get()).toMatchObject({ mode: 'auto', effectiveMode: 'auto', restartRequired: false })
  })

  it('persists Windows DirectComposition compatibility mode in a sibling file so older releases keep decoder-preferences.json', async () => {
    const preferences = new DecoderPreferences(directory)
    expect(await preferences.set({ directComposition: 'disabled' })).toEqual({
      mode: 'auto',
      effectiveMode: 'auto',
      restartRequired: false,
      forcedByCommandLine: false,
      directComposition: 'disabled',
      effectiveDirectComposition: 'auto',
      directCompositionRestartRequired: true,
      directCompositionForcedByCommandLine: false,
    })
    expect(await readdir(directory)).toEqual([PRESENTATION_PREFERENCES_FILE])
    expect(JSON.parse(await readFile(join(directory, PRESENTATION_PREFERENCES_FILE), 'utf8'))).toEqual({
      version: 1, directComposition: 'disabled',
    })
    expect(await preferences.set({ mode: 'software' })).toMatchObject({
      mode: 'software',
      effectiveMode: 'auto',
      restartRequired: true,
      directComposition: 'disabled',
      effectiveDirectComposition: 'auto',
      directCompositionRestartRequired: true,
    })
    // Strict 2-key v1 format preserved for downgrade safety.
    expect(JSON.parse(await readFile(join(directory, DECODER_PREFERENCES_FILE), 'utf8'))).toEqual({ version: 1, mode: 'software' })

    const restarted = new DecoderPreferences(directory)
    expect(restarted.get()).toEqual({
      mode: 'software',
      effectiveMode: 'software',
      restartRequired: false,
      forcedByCommandLine: false,
      directComposition: 'disabled',
      effectiveDirectComposition: 'disabled',
      directCompositionRestartRequired: false,
      directCompositionForcedByCommandLine: false,
    })
    expect(await restarted.set({ directComposition: 'auto' })).toMatchObject({
      mode: 'software',
      directComposition: 'auto',
      effectiveDirectComposition: 'disabled',
      directCompositionRestartRequired: true,
    })
    expect(JSON.parse(await readFile(join(directory, PRESENTATION_PREFERENCES_FILE), 'utf8'))).toEqual({
      version: 1, directComposition: 'auto',
    })
  })

  it.each(['{broken', 'null', '[]', '{"mode":"software"}', '{"version":2,"mode":"software"}',
    '{"version":1,"mode":"unknown"}', '{"version":1,"mode":true}', '{"version":1,"mode":"software","extra":1}', 'x'.repeat(4097)])(
    'falls back to auto for malformed, unknown or oversized decoder preference files', async text => {
      await writeFile(join(directory, DECODER_PREFERENCES_FILE), text)
      expect(new DecoderPreferences(directory).get().effectiveMode).toBe('auto')
    })

  it.each(['{broken', 'null', '[]', '{"directComposition":"disabled"}', '{"version":2,"directComposition":"disabled"}',
    '{"version":1,"directComposition":"enabled"}', '{"version":1,"directComposition":true}',
    '{"version":1,"directComposition":"disabled","extra":1}', 'x'.repeat(4097)])(
    'falls back to auto for malformed presentation preference files without affecting decoder mode', async text => {
      await writeFile(join(directory, DECODER_PREFERENCES_FILE), JSON.stringify({ version: 1, mode: 'software' }))
      await writeFile(join(directory, PRESENTATION_PREFERENCES_FILE), text)
      expect(new DecoderPreferences(directory).get()).toMatchObject({
        effectiveMode: 'software',
        effectiveDirectComposition: 'auto',
      })
    })

  it('reports software and DirectComposition command-line overrides separately from saved preferences', () => {
    expect(new DecoderPreferences(directory, true).get()).toEqual({
      mode: 'auto',
      effectiveMode: 'software',
      restartRequired: true,
      forcedByCommandLine: true,
      directComposition: 'auto',
      effectiveDirectComposition: 'auto',
      directCompositionRestartRequired: false,
      directCompositionForcedByCommandLine: false,
    })
    expect(new DecoderPreferences(directory, false, undefined, true).get()).toEqual({
      mode: 'auto',
      effectiveMode: 'auto',
      restartRequired: false,
      forcedByCommandLine: false,
      directComposition: 'auto',
      effectiveDirectComposition: 'disabled',
      directCompositionRestartRequired: true,
      directCompositionForcedByCommandLine: true,
    })
  })

  it('rejects empty or invalid runtime updates before writing', async () => {
    const preferences = new DecoderPreferences(directory)
    await expect(preferences.set({})).rejects.toThrow('Empty decoder preferences update')
    await expect(preferences.set('invalid' as never)).rejects.toThrow('Invalid decoder mode')
    await expect(preferences.set({ directComposition: 'invalid' as never })).rejects.toThrow('Invalid direct composition mode')
    expect(await readdir(directory)).toEqual([])
  })

  it('does not publish success when atomic rename fails and removes the temporary file', async () => {
    await mkdir(join(directory, DECODER_PREFERENCES_FILE))
    const preferences = new DecoderPreferences(directory)
    await expect(preferences.set('software')).rejects.toThrow()
    expect(preferences.get()).toMatchObject({ mode: 'auto', effectiveMode: 'auto', restartRequired: false })
    expect(await readdir(directory)).toEqual([DECODER_PREFERENCES_FILE])
  })

  it('preserves the previous disk and memory state when persistence fails', async () => {
    await new DecoderPreferences(directory).set('software')
    const preferences = new DecoderPreferences(directory, false, async () => { throw new Error('disk unavailable') })
    await expect(preferences.set('auto')).rejects.toThrow('disk unavailable')
    expect(preferences.get()).toMatchObject({ mode: 'software', effectiveMode: 'software', restartRequired: false })
    expect(new DecoderPreferences(directory).get().mode).toBe('software')
  })

  it('serializes concurrent partial updates without clobbering across fields and allows recovery after failure', async () => {
    let release!: () => void
    const writes: string[] = []
    const preferences = new DecoderPreferences(directory, false, async (_directory, _file, payload) => {
      const tag = 'mode' in payload ? `mode:${payload.mode}` : `dc:${payload.directComposition}`
      writes.push(tag)
      if (writes.length === 1) { await new Promise<void>(resolve => { release = resolve }); throw new Error('first write failed') }
    })
    const first = preferences.set({ mode: 'software' })
    const rejected = expect(first).rejects.toThrow('first write failed')
    const second = preferences.set({ mode: 'software' })
    const third = preferences.set({ directComposition: 'disabled' })
    await Promise.resolve()
    expect(writes).toEqual(['mode:software'])
    release()
    await rejected
    expect(await second).toMatchObject({ mode: 'software', directComposition: 'auto', restartRequired: true })
    expect(await third).toMatchObject({ mode: 'software', directComposition: 'disabled', restartRequired: true, directCompositionRestartRequired: true })
    expect(writes).toEqual(['mode:software', 'mode:software', 'dc:disabled'])
  })
})
