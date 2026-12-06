import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildOnboardingBootstrap,
  hasExistingUserProfile,
} from './onboardingBootstrap'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fy1sync-onboarding-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('onboardingBootstrap', () => {
  it('treats a brand-new or empty userData directory as first-launch eligible', () => {
    const dir = makeTempDir()
    expect(hasExistingUserProfile(dir)).toBe(false)
    expect(buildOnboardingBootstrap(dir)).toEqual({ firstLaunchEligible: true })
    expect(hasExistingUserProfile(path.join(dir, 'missing'))).toBe(false)
  })

  it('ignores boot-generated files like rooms/notice-settings.json and startup-guard.json', () => {
    const dir = makeTempDir()
    fs.mkdirSync(path.join(dir, 'rooms'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'rooms', 'notice-settings.json'), '{"version":1,"enabled":true}')
    fs.writeFileSync(path.join(dir, 'startup-guard.json'), '{}')
    expect(hasExistingUserProfile(dir)).toBe(false)
    expect(buildOnboardingBootstrap(dir)).toEqual({ firstLaunchEligible: true })
  })

  it('detects existing user profiles across preferences, saved rooms, douyu tasks, and cookies', () => {
    for (const rel of [
      'network-preferences.json',
      'decoder-preferences.json',
      'rooms/saved.json',
      'douyu/accounts.json',
      'douyu/tasks.json',
      'login-cookies/bilibili.txt',
      'cookies/douyu.txt',
    ]) {
      const dir = makeTempDir()
      const file = path.join(dir, rel)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, 'existing')
      expect(hasExistingUserProfile(dir), `expected ${rel} to mark existing profile`).toBe(true)
      expect(buildOnboardingBootstrap(dir).firstLaunchEligible).toBe(false)
    }
  })
})
