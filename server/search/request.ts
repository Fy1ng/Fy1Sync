import { types as utilTypes } from 'node:util'
import { FeatureApiError } from '../featureApiError'
import {
  SEARCH_PLATFORMS,
  isLiveSearchPlatform,
  type LiveSearchPlatform,
  type LiveSearchRequest,
} from './types'

const MAX_QUERY_LENGTH = 100
const INVALID_CONTROL_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/

export function parseLiveSearchRequest(raw: unknown): LiveSearchRequest {
  if (!raw || typeof raw !== 'object' || utilTypes.isProxy(raw) || Array.isArray(raw)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(raw) as object | null)) {
    throw new FeatureApiError('invalid-arguments')
  }
  const allowedKeys = new Set(['query', 'platforms', 'refresh'])
  for (const key of Reflect.ownKeys(raw)) {
    if (typeof key !== 'string' || !allowedKeys.has(key)) {
      throw new FeatureApiError('invalid-arguments')
    }
    const descriptor = Object.getOwnPropertyDescriptor(raw, key)
    if (!descriptor || !('value' in descriptor)) {
      throw new FeatureApiError('invalid-arguments')
    }
  }
  const record = raw as Record<string, unknown>
  if (typeof record.query !== 'string' || INVALID_CONTROL_RE.test(record.query)) {
    throw new FeatureApiError('invalid-arguments')
  }
  const query = record.query.trim()
  if (!query || query.length > MAX_QUERY_LENGTH) {
    throw new FeatureApiError('invalid-arguments')
  }

  let platforms: LiveSearchPlatform[] | undefined
  if (record.platforms !== undefined) {
    if (!Array.isArray(record.platforms) || record.platforms.length === 0 || record.platforms.length > SEARCH_PLATFORMS.length) {
      throw new FeatureApiError('invalid-arguments')
    }
    const seen = new Set<LiveSearchPlatform>()
    platforms = []
    for (const entry of record.platforms) {
      if (!isLiveSearchPlatform(entry) || seen.has(entry)) {
        throw new FeatureApiError('invalid-arguments')
      }
      seen.add(entry)
      platforms.push(entry)
    }
  }

  if (record.refresh !== undefined && typeof record.refresh !== 'boolean') {
    throw new FeatureApiError('invalid-arguments')
  }

  return {
    query,
    ...(platforms ? { platforms } : {}),
    ...(record.refresh === true ? { refresh: true } : {}),
  }
}
