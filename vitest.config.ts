import react from '@vitejs/plugin-react'
import { buildWasm } from './scripts/build-wasm.mjs'
import { defineConfig } from 'vitest/config'

const sharedExclude = [
  '**/node_modules/**',
  '**/dist/**',
  'Stream Sync Player/**',
  'Stream Sync Player_Gemini/**',
]

// Pure TypeScript logic tests that do not touch jsdom, Web Worker globals, or src/test/setup.ts.
// Every pattern here is included in `logic` and excluded from `web` (mathematically disjoint, zero drops).
const logicInclude = [
  'src/core/**/*.test.ts',
  'src/studio/cameraQuickSwitch.test.ts',
  'src/studio/qrSvg.test.ts',
  'src/studio/selectionPolicy.test.ts',
  'src/studio/douyu/accountName.test.ts',
  'src/studio/douyu/durationSeconds.test.ts',
  'src/studio/schedule/model.test.ts',
  'src/studio/streams/combos.test.ts',
  'src/studio/streams/splitTree.test.ts',
  'src/studio/streams/workspaceState.test.ts',
  'src/sync/autoSwitchCommentary.test.ts',
  'src/sync/autoSync.test.ts',
  'src/sync/autoSyncLive.test.ts',
  'src/sync/clockSync.test.ts',
  'src/sync/liveDriftCatchup.test.ts',
  'src/sync/peerFingerprintCodec.test.ts',
  'src/sync/peerSyncModel.test.ts',
  'src/sync/playbackRateArbiter.test.ts',
  'src/sync/rateNudge.test.ts',
  'src/ui/bufferStatus.test.ts',
  'src/ui/cameraTighten.test.ts',
  'src/ui/floatingWindow.test.ts',
  'src/ui/regions/RoiWindow.test.ts',
  'src/ui/regions/stageViewport.test.ts',
]

export default defineConfig(async () => {
  await buildWasm()
  const webExclude = [...sharedExclude, 'src/wasm/auto.test.ts', ...logicInclude]
  if (process.env.STREAM_SYNC_SKIP_FIXTURE_PARITY === '1') {
    webExclude.push('src/wasm/replay.parity.test.ts')
  }
  return {
    test: {
      projects: [
        {
          plugins: [react()],
          test: {
            name: 'web',
            environment: 'jsdom',
            globals: false,
            setupFiles: ['./src/test/setup.ts'],
            include: ['src/**/*.test.{ts,tsx}', 'plugins/**/src/frontend/**/*.test.{ts,tsx}'],
            exclude: webExclude,
          },
        },
        {
          test: {
            name: 'logic',
            environment: 'node',
            globals: false,
            include: logicInclude,
            exclude: sharedExclude,
          },
        },
        {
          test: {
            name: 'server',
            environment: 'node',
            globals: false,
            include: ['server/**/*.test.ts', 'electron/**/*.test.ts', 'plugins/**/src/backend/**/*.test.ts', 'relay/**/*.test.ts', 'sync-relay/**/*.test.ts', 'src/wasm/auto.test.ts'],
            exclude: sharedExclude,
          },
        },
      ],
    },
  }
})
