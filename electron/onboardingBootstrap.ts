import fs from 'node:fs'
import path from 'node:path'
import { LEGACY_COOKIES_DIR, LOGIN_COOKIES_DIR } from './privateStorage'

export interface OnboardingBootstrap {
  /** True only when the userData directory had no pre-existing user profile files at startup. */
  firstLaunchEligible: boolean
}

/**
 * User-created or legacy profile files inside `userData`.
 * Deliberately excludes Chromium caches, `startup-guard.json`, and `rooms/notice-settings.json`
 * (which Studio syncs automatically on every mount).
 */
const EXISTING_USER_FILES = [
  'network-preferences.json',
  'decoder-preferences.json',
  'presentation-preferences.json',
  'backend.json',
  'tools.json',
  'rooms/saved.json',
  'rooms/saved-room-order.json',
  'douyu/accounts.json',
  'douyu/tasks.json',
  'douyu/danmaku-features.json',
  'douyu/activity-preferences.json',
] as const

const APP_COOKIE_FILES = [
  'youtube.txt',
  'twitch.txt',
  'douyu.txt',
  'bilibili.txt',
  'huya.txt',
  'douyin.txt',
  'douyin-signing.json',
] as const

function fileExists(target: string): boolean {
  try {
    return fs.statSync(target).isFile()
  } catch {
    return false
  }
}

export function hasExistingUserProfile(userDataDir: string): boolean {
  if (!userDataDir) return false
  try {
    if (!fs.statSync(userDataDir).isDirectory()) return false
  } catch {
    return false
  }
  for (const rel of EXISTING_USER_FILES) {
    if (fileExists(path.join(userDataDir, rel))) return true
  }
  for (const dir of [LOGIN_COOKIES_DIR, LEGACY_COOKIES_DIR]) {
    const base = path.join(userDataDir, dir)
    for (const file of APP_COOKIE_FILES) {
      if (fileExists(path.join(base, file))) return true
    }
  }
  return false
}

export function buildOnboardingBootstrap(userDataDir: string): OnboardingBootstrap {
  return {
    firstLaunchEligible: !hasExistingUserProfile(userDataDir),
  }
}
