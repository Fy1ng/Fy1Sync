import type { SavedRoom, SavedRoomMetadata } from '../../electron/featureContracts'
import type { RoomMetadataCollector } from '../../electron/savedRoomsMonitor'
import { SavedRoomImages } from '../../electron/savedRoomImages'
import { savedRoomTarget } from '../../src/core/savedRoomIdentity'
import { parseDouyinInput } from '../../src/core/douyinInput'
import { type ProxyConfig, hostAllowed } from '../config'
import { safeFetch } from '../safeFetch'
import { networkContext } from '../networkPolicy'
import { MAX_PLATFORM_RESPONSE_BYTES, readPlatformText } from '../platformResponse'
import { parseDouyuRoom, type ResolveDouyuRoom } from './douyuRoom'
import { parseDouyuRoomStatus } from '../douyu/roomStatus'
import { parseBilibiliRoom } from './bilibili'
import { decodeHuyaHtmlEntities, parseHuyaJson, parseHuyaRoom } from './huya'
import { parseTwitchChannel } from './twitch'
import { parseYouTubeUrl } from './youtube'
import { parseDouyinPage, parseDouyinWebResponse, asRecord, type DouyinRoomData } from './douyinPage'
import type { PlatformKind } from './types'
import { FeatureApiError } from '../featureApiError'
import type { Resolver } from '../safeFetch'
import type { PlatformHostRouter } from '../../electron/plugins/platformHost'

type Metadata = Omit<SavedRoomMetadata, 'collectedAt' | 'startTimeSource'>
const AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/144.0.0.0 Safari/537.36'
const HOSTS: Record<string, string[]> = {
  douyu: ['m.douyu.com', 'www.douyu.com', 'apic.douyucdn.cn', '*.douyucdn.cn', '*.douyucdn2.cn'],
  bilibili: ['api.live.bilibili.com', '*.hdslb.com'],
  huya: ['www.huya.com', 'huya.com', '*.huya.com', '*.msstatic.com'],
  douyin: ['live.douyin.com', 'v.douyin.com', 'webcast.amemv.com', '*.douyinpic.com', '*.douyincdn.com', '*.byteimg.com', '*.bytecdn.cn'],
  twitch: ['gql.twitch.tv', 'static-cdn.jtvnw.net'],
  youtube: ['www.youtube.com', 'youtube.com', 'yt3.ggpht.com', 'yt3.googleusercontent.com', 'i.ytimg.com'],
}
const fail = (): never => { throw new Error('无法确认平台返回的直播间资料') }
const text = (value: unknown, max = 500): string => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim().slice(0, max) : ''
const id = (value: unknown): string => typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value) ? value
  : typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? String(value) : ''
export function metadataTime(value: unknown, now: number): number | null {
  let time: number
  if (typeof value === 'string' && !/^\d+(?:\.\d+)?$/.test(value)) {
    // Locale timestamps without an offset use the platform's China time zone.
    const normalized = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value) ? value.replace(' ', 'T') + '+08:00' : value
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(normalized)) return null
    time = Date.parse(normalized)
  } else {
    const numeric = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN
    time = numeric < 100_000_000_000 ? numeric * 1000 : numeric
  }
  return Number.isSafeInteger(time) && time >= 946_684_800_000 && time <= now ? time : null
}
function imageUrl(value: unknown, platform: string, extraHosts?: readonly string[]): string | null {
  const raw = text(value, 2048)
  if (!raw) return null
  const allowedHosts = extraHosts?.length
    ? [...new Set([...(HOSTS[platform] ?? []), ...extraHosts])]
    : (HOSTS[platform] ?? [])
  if (allowedHosts.length === 0) return null
  try {
    const url = new URL(raw.startsWith('//') ? `https:${raw}` : raw)
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port || !hostAllowed(url.hostname, allowedHosts)) return null
    url.protocol = 'https:'
    return url.href
  } catch { return null }
}

export function bilibiliAvatarWebpFallbackUrl(rawUrl: string): string | null {
  try {
    const url = new URL(rawUrl)
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash) return null
    if (!hostAllowed(url.hostname, ['*.hdslb.com'])) return null
    if (/%40/i.test(url.pathname) || !/^\/bfs\/[^@]+\.(?:jpe?g|png|webp|gif|avif)$/i.test(url.pathname)) return null
    url.pathname += '@.webp'
    return url.href
  } catch { return null }
}

export function douyuMetadata(raw: unknown, expected: string, now: number): Metadata {
  const payload = asRecord(raw)
  if (Object.hasOwn(payload, 'error') && payload.error !== 0) return fail()
  const data = Object.hasOwn(payload, 'error')
    ? asRecord(Object.hasOwn(payload, 'data') ? payload.data : payload.room)
    : asRecord(payload.room)
  const status = parseDouyuRoomStatus(data, expected)
  if (!status || status.live === null || (status.live && status.replay === null)) return fail()
  const avatar = asRecord(data.avatar)
  const avatarRaw = typeof data.avatar === 'string' && data.avatar.trim()
    ? data.avatar
    : avatar.big || avatar.middle || data.avatar_big || data.owner_avatar
  return { roomId: expected, url: `https://www.douyu.com/${expected}`, nickname: text(data.nickname, 200),
    title: text(data.room_name), avatarUrl: imageUrl(avatarRaw, 'douyu'), coverUrl: null,
    status: status.live ? status.replay ? 'replay' : 'live' : 'offline', lastStartedAt: metadataTime(data.show_time, now) }
}

export function bilibiliMetadata(raw: unknown, now: number): Metadata {
  const payload = asRecord(raw), data = asRecord(payload.data), room = asRecord(data.room_info), anchor = asRecord(asRecord(data.anchor_info).base_info)
  const roomId = id(room.room_id), status = room.live_status
  if (payload.code !== 0 || !roomId || ![0, 1, 2].includes(status as number)) return fail()
  return { roomId, url: `https://live.bilibili.com/${roomId}`, nickname: text(anchor.uname, 200), title: text(room.title),
    avatarUrl: imageUrl(anchor.face, 'bilibili'), coverUrl: null,
    status: status === 1 ? 'live' : status === 2 ? 'replay' : 'offline', lastStartedAt: metadataTime(room.live_start_time, now) }
}

export function huyaMetadata(html: string, now: number): Metadata {
  const room = asRecord(parseHuyaJson(html, /\bTT_ROOM_DATA\s*=\s*/, 65_536))
  const profile = asRecord(parseHuyaJson(html, /\bTT_PROFILE_INFO\s*=\s*/, 65_536))
  const roomId = id(room.profileRoom)
  if (!roomId || !['ON', 'OFF', 'REPLAY'].includes(String(room.state))) return fail()
  return { roomId, url: `https://www.huya.com/${roomId}`, nickname: text(decodeHuyaHtmlEntities(String(profile.nick ?? room.nick ?? '')), 200),
    title: text(decodeHuyaHtmlEntities(String(room.introduction ?? room.roomName ?? ''))), avatarUrl: imageUrl(profile.avatar180 ?? profile.avatar ?? room.avatar180, 'huya'), coverUrl: null,
    status: room.state === 'OFF' ? 'offline' : room.state === 'REPLAY' || room.isReplay === true || room.isReplay === 1 ? 'replay' : 'live',
    lastStartedAt: metadataTime(room.liveStartTime ?? room.startTime, now) }
}

export function twitchMetadata(raw: unknown, expected: string, now: number): Metadata {
  const payload = asRecord(raw), user = asRecord(asRecord(payload.data).user)
  const stream = asRecord(user.stream)
  if (payload.errors || !id(user.id) || text(user.login).toLowerCase() !== expected || !Object.hasOwn(user, 'stream')) return fail()
  if (user.stream !== null && !id(stream.id)) return fail()
  return { roomId: text(user.login).toLowerCase(), url: `https://www.twitch.tv/${expected}`, nickname: text(user.displayName, 200),
    avatarUrl: imageUrl(user.profileImageURL, 'twitch'), title: text(stream.title ?? asRecord(user.broadcastSettings).title), coverUrl: null,
    status: user.stream === null ? 'offline' : stream.type === 'rerun' ? 'replay' : stream.type === 'live' ? 'live' : 'unknown',
    lastStartedAt: metadataTime(stream.createdAt, now) }
}

export function douyinMetadata(room: DouyinRoomData, now: number): Metadata {
  const roomId = room.webRoom
  if (!roomId || ![2, '2', 4, '4'].includes(room.status as number)) return fail()
  return { roomId, url: `https://live.douyin.com/${roomId}`, nickname: text(room.nickname, 200),
    title: text(room.title), avatarUrl: imageUrl(room.avatarUrl, 'douyin'), coverUrl: null,
    status: room.status === 2 || room.status === '2' ? 'live' : 'offline', lastStartedAt: metadataTime(room.startedAt, now) }
}

/** Only one bounded data tree is traversed; recommendation and playback scripts never run. */
function findRecord(root: unknown, name: string): Record<string, unknown> | null {
  const stack: unknown[] = [root]
  let budget = 20_000
  while (stack.length && --budget > 0) {
    const value = stack.pop()
    if (!value || typeof value !== 'object') continue
    const record = asRecord(value)
    if (record[name] && typeof record[name] === 'object') return asRecord(record[name])
    stack.push(...Object.values(value).reverse())
  }
  return null
}
const ytText = (value: unknown): string => {
  const row = asRecord(value)
  return text(row.simpleText ?? row.content ?? (Array.isArray(row.runs) ? row.runs.map(item => text(asRecord(item).text)).join('') : ''))
}

const YOUTUBE_VIDEO_ID = /^[A-Za-z0-9_-]{11}$/
const YOUTUBE_CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/
function youtubeVideoId(raw: string): string | null {
  try {
    const parsed = new URL(raw)
    const host = parsed.hostname.toLowerCase()
    const path = parsed.pathname.replace(/\/+$/, '')
    const videoId = host === 'youtu.be' || host === 'www.youtu.be'
      ? /^\/([^/]+)$/.exec(path)?.[1]
      : ['youtube.com', 'www.youtube.com', 'm.youtube.com'].includes(host)
        ? path === '/watch' ? parsed.searchParams.get('v') : /^\/(?:live|embed)\/([^/]+)$/.exec(path)?.[1]
        : null
    return videoId && YOUTUBE_VIDEO_ID.test(videoId) ? videoId : null
  } catch { return null }
}
function youtubeChannelId(raw: string): string | null {
  try {
    const parsed = new URL(raw)
    if (!['youtube.com', 'www.youtube.com', 'm.youtube.com'].includes(parsed.hostname.toLowerCase())) return null
    const match = /^\/channel\/(UC[A-Za-z0-9_-]{22})(?:\/|$)/.exec(parsed.pathname)
    return match?.[1] ?? null
  } catch { return null }
}

export function youtubeMetadata(html: string, url: string, now: number, requestedUrl?: string): Metadata {
  const player = asRecord(youtubeData(html, 'ytInitialPlayerResponse'))
  const details = asRecord(player.videoDetails), live = asRecord(asRecord(player.microformat).playerMicroformatRenderer)
  const broadcast = asRecord(live.liveBroadcastDetails)
  const data = asRecord(youtubeData(html, 'ytInitialData'))
  // Playback can require login while the public watch results still expose the
  // current broadcast. Never take identity or live status from recommendations.
  const watch = asRecord(data.contents).twoColumnWatchNextResults
  const primaryResults = asRecord(asRecord(watch).results).results
  const owner = findRecord(primaryResults, 'videoOwnerRenderer')
  const primary = findRecord(primaryResults, 'videoPrimaryInfoRenderer')
  const currentVideo = text(asRecord(asRecord(data.currentVideoEndpoint).watchEndpoint).videoId)
  const detailsVideo = text(details.videoId)
  const pageUrl = new URL(url)
  const requestedVideo = requestedUrl ? youtubeVideoId(requestedUrl) : null
  const requestedChannel = requestedUrl ? youtubeChannelId(requestedUrl) : null
  const pageVideo = youtubeVideoId(url)
  if (requestedVideo && pageVideo !== requestedVideo) return fail()
  const expectedVideo = requestedVideo ?? (pageUrl.pathname.replace(/\/+$/, '') === '/watch' ? pageUrl.searchParams.get('v') : null) ?? pageVideo
  if (expectedVideo && currentVideo && currentVideo !== expectedVideo) return fail()
  if (expectedVideo && detailsVideo && detailsVideo !== expectedVideo) return fail()
  const publicChannel = currentVideo && (!expectedVideo || currentVideo === expectedVideo)
    ? text(asRecord(asRecord(owner?.navigationEndpoint).browseEndpoint).browseId) : ''
  const channelId = text(details.channelId) || publicChannel
  if (channelId && YOUTUBE_CHANNEL_ID.test(channelId)) {
    if (publicChannel && publicChannel !== channelId) return fail()
    if (requestedChannel && channelId !== requestedChannel) return fail()
    const publicLive = publicChannel && asRecord(asRecord(primary?.viewCount).videoViewCountRenderer).isLive === true
    const status = broadcast.isLiveNow === true || publicLive ? 'live'
      : details.isLiveContent === true && (broadcast.endTimestamp || asRecord(player.playabilityStatus).status === 'LIVE_STREAM_OFFLINE') ? 'offline' : 'unknown'
    const thumbnails = asRecord(owner?.thumbnail).thumbnails
    const videoTarget = requestedUrl ? requestedVideo : pageVideo
    const canonicalUrl = videoTarget ? `https://www.youtube.com/watch?v=${videoTarget}` : `https://www.youtube.com/channel/${channelId}/live`
    return { roomId: channelId, url: canonicalUrl, nickname: text(details.author || ytText(owner?.title), 200),
      title: text(details.title) || ytText(primary?.title), avatarUrl: imageUrl(Array.isArray(thumbnails) ? asRecord(thumbnails.at(-1)).url : null, 'youtube'),
      coverUrl: null, status, lastStartedAt: metadataTime(broadcast.startTimestamp, now) }
  }
  // A channel with no current broadcast still exposes its own identity and profile.
  // The caller reads /streams (not the /live error page) before accepting offline.
  if (!pageUrl.pathname.endsWith('/streams')) return fail()
  const metadata = asRecord(asRecord(data.metadata).channelMetadataRenderer)
  const channel = text(metadata.externalId)
  if (!YOUTUBE_CHANNEL_ID.test(channel) || !data.contents) return fail()
  if (requestedChannel && channel !== requestedChannel) return fail()
  const thumbnails = asRecord(metadata.avatar).thumbnails
  // A populated channel page alone cannot prove offline: require the selected streams tab.
  const selected = findSelectedTab(data.contents)
  const selectedUrl = text(asRecord(asRecord(asRecord(selected?.endpoint).commandMetadata).webCommandMetadata).url)
  if (!selected?.content || (selectedUrl && !selectedUrl.replace(/\/$/, '').endsWith('/streams'))) return fail()
  const videos = youtubeVideos(selected.content)
  const current = videos.find(video => /"style":"(?:BADGE_STYLE_TYPE_LIVE_NOW|LIVE)"|"badgeStyle":"THUMBNAIL_OVERLAY_BADGE_STYLE_LIVE"/.test(JSON.stringify(video)))
  const video = current ?? videos[0]
  return { roomId: channel, url: `https://www.youtube.com/channel/${channel}/live`, nickname: text(metadata.title, 200),
    title: ytText(video?.title ?? asRecord(asRecord(video?.metadata).lockupMetadataViewModel).title), avatarUrl: imageUrl(Array.isArray(thumbnails) ? asRecord(thumbnails.at(-1)).url : null, 'youtube'), coverUrl: null,
    status: current ? 'live' : 'offline', lastStartedAt: null }
}

function youtubeVideos(root: unknown): Record<string, unknown>[] {
  const stack: unknown[] = [root], videos: Record<string, unknown>[] = []
  let budget = 20_000
  while (stack.length && --budget > 0) {
    const value = stack.pop()
    if (!value || typeof value !== 'object') continue
    const row = asRecord(value)
    const video = row.videoRenderer ?? row.gridVideoRenderer ?? (asRecord(row.lockupViewModel).contentType === 'LOCKUP_CONTENT_TYPE_VIDEO' ? row.lockupViewModel : undefined)
    if (video) videos.push(asRecord(video))
    else stack.push(...Object.values(value).reverse())
  }
  if (stack.length) return fail()
  return videos
}
function findSelectedTab(root: unknown): Record<string, unknown> | null {
  const stack: unknown[] = [root]
  let budget = 20_000
  while (stack.length && --budget > 0) {
    const value = stack.pop()
    if (!value || typeof value !== 'object') continue
    const tab = asRecord(asRecord(value).tabRenderer)
    if (tab.selected === true) return tab
    stack.push(...Object.values(value).reverse())
  }
  return null
}

/** Parse complete JSON assignments, without evaluating any surrounding JavaScript. */
function youtubeData(html: string, variable: string): unknown {
  if (Buffer.byteLength(html) > MAX_PLATFORM_RESPONSE_BYTES) return undefined
  const assignment = new RegExp(`^(?:var\\s+)?${variable}\\s*=\\s*`)
  for (const script of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    const body = script[1]!.trim()
    const match = assignment.exec(body)
    if (!match) continue
    // YouTube appends DOM setup statements after player JSON in the same script.
    // Scan one bounded JSON value without evaluating any trailing JavaScript.
    const start = match[0].length, stack: string[] = []
    let quoted = false, escaped = false
    for (let index = start; index < body.length; index++) {
      const char = body[index]!
      if (quoted) {
        if (escaped) escaped = false
        else if (char === '\\') escaped = true
        else if (char === '"') quoted = false
      } else if (char === '"') quoted = true
      else if (char === '{' || char === '[') {
        stack.push(char === '{' ? '}' : ']')
        if (stack.length > 128) return undefined
      } else if (char === '}' || char === ']') {
        if (stack.pop() !== char) return undefined
        if (!stack.length) {
          if (!/^\s*(?:;|$)/.test(body.slice(index + 1))) return undefined
          try { return JSON.parse(body.slice(start, index + 1)) as unknown } catch { return undefined }
        }
      } else if (!stack.length && !/\s/.test(char)) return undefined
    }
    return undefined
  }
  return undefined
}

export function createRoomMetadataCollector(options: {
  proxy: ProxyConfig
  userDataDir: string
  resolveRoom: ResolveDouyuRoom
  platformHost?: PlatformHostRouter
  builtinPlatformsEnabled?: boolean
  fetchImpl?: typeof fetch
  resolve?: Resolver
  now?: () => number
}): RoomMetadataCollector {
  const images = new SavedRoomImages(options.userDataDir)
  return async (room: SavedRoom, signal: AbortSignal): Promise<SavedRoomMetadata> => {
    const platform = room.platform
    if (!options.proxy.enabled) return fail()
    const now = (options.now ?? Date.now)()
    const input = savedRoomTarget(room)
    const platformHost = options.platformHost
    const builtinEnabled = options.builtinPlatformsEnabled ?? platformHost?.builtinPlatformsEnabled ?? false
    if (platformHost?.whenCatalogPrepared) {
      const prep = await platformHost.whenCatalogPrepared(signal)
      if (signal.aborted || (!prep.ok && prep.reason === 'aborted')) {
        throw new Error('Metadata request cancelled')
      }
      if (!prep.ok) {
        const err = new Error(prep.message) as Error & { code?: string }
        err.code = 'plugin-host-unavailable'
        throw err
      }
    }
    const dynamicMediaHosts = platformHost?.getMediaHosts(platform) ?? []
    const allowedHosts = [...new Set([...(HOSTS[platform] ?? []), ...dynamicMediaHosts])]

    const request = async (url: string, init?: RequestInit): Promise<{ response: Response; finalUrl: string }> => {
      if (allowedHosts.length === 0) return fail()
      const result = await safeFetch(url, { ...options.proxy, hosts: allowedHosts, maxRedirects: 3, allowNonStandardPorts: false }, {
        signal, network: networkContext(platform as PlatformKind), method: init?.method,
        body: typeof init?.body === 'string' ? init.body : undefined,
        headers: { 'User-Agent': AGENT, ...Object.fromEntries(new Headers(init?.headers).entries()) },
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.resolve ? { resolve: options.resolve } : {}),
      })
      if (!result.response.ok) { await result.response.body?.cancel(); return fail() }
      return { response: result.response, finalUrl: result.finalUrl.href }
    }
    const read = async (url: string, init?: RequestInit) => {
      const result = await request(url, init)
      return { text: await readPlatformText(result.response, signal), finalUrl: result.finalUrl }
    }
    const json = async (url: string, init?: RequestInit): Promise<unknown> => JSON.parse((await read(url, init)).text) as unknown

    let result: Metadata
    let pluginStartSource: SavedRoomMetadata['startTimeSource'] | undefined
    if (platformHost && (platformHost.isPluginOwned(platform) || !builtinEnabled)) {
      const delegated = await platformHost.collectRoomMetadata(platform, {
        input,
        ...(room.metadata?.roomId ? { roomId: room.metadata.roomId } : {}),
        ...(room.metadata?.url ? { url: room.metadata.url } : {}),
      }, signal)
      if (!delegated.handled) throw new FeatureApiError('plugin-required')
      const m = delegated.metadata
      const cleanRoomId = text(m.roomId, 160)
      const cleanUrl = text(m.url, 500)
      if (!cleanRoomId || !cleanUrl || !/^https:\/\//.test(cleanUrl)) return fail()
      if (!['live', 'offline', 'replay', 'unknown'].includes(String(m.status))) return fail()
      const lastStartedAt = m.lastStartedAt === null || m.lastStartedAt === undefined ? null : metadataTime(m.lastStartedAt, now)
      result = {
        roomId: cleanRoomId,
        url: cleanUrl,
        nickname: text(m.nickname, 200),
        title: text(m.title, 500),
        avatarUrl: imageUrl(m.rawAvatarUrl, platform, dynamicMediaHosts),
        coverUrl: imageUrl(m.rawCoverUrl, platform, dynamicMediaHosts),
        status: m.status,
        lastStartedAt,
      }
      pluginStartSource = lastStartedAt === null ? null : (m.startTimeSource ?? 'platform')
    } else if (!builtinEnabled) {
      throw new FeatureApiError('plugin-required')
    } else {
      if (!HOSTS[platform]) return fail()
      platformHost?.recordBuiltinCall(platform, 'room-metadata')
      if (platform === 'douyu') {
        const identity = await options.resolveRoom(input)
        if (!identity.ok || !parseDouyuRoom(identity.identity.room)) return fail()
        result = douyuMetadata(await json(`https://www.douyu.com/betard/${identity.identity.room}`), identity.identity.room, now)
      } else if (platform === 'bilibili') {
        const target = parseBilibiliRoom(input)
        if (!target) return fail()
        try { result = bilibiliMetadata(await json(`https://api.live.bilibili.com/xlive/web-room/v1/index/getInfoByRoom?room_id=${target}`, { headers: { Referer: `https://live.bilibili.com/${target}` } }), now) }
        catch {
          if (signal.aborted) return fail()
          const legacy = asRecord(await json(`https://api.live.bilibili.com/room/v1/Room/get_info?room_id=${target}`))
          const info = asRecord(legacy.data)
          if (legacy.code !== 0 || !id(info.room_id)) return fail()
          const anchor = asRecord(await json(`https://api.live.bilibili.com/live_user/v1/UserInfo/get_anchor_in_room?roomid=${info.room_id as number}`))
          if (anchor.code !== 0) return fail()
          result = bilibiliMetadata({ code: 0, data: { room_info: { ...info, live_start_time: info.live_time }, anchor_info: { base_info: asRecord(anchor.data).info } } }, now)
        }
      } else if (platform === 'huya') {
        const target = parseHuyaRoom(input)
        if (!target) return fail()
        result = huyaMetadata((await read(`https://www.huya.com/${target}`)).text, now)
      } else if (platform === 'twitch') {
        const target = parseTwitchChannel(input)
        if (!target) return fail()
        result = twitchMetadata(await json('https://gql.twitch.tv/gql', { method: 'POST', headers: { 'Client-ID': 'kimne78kx3ncx6brgo4mv6wki5h1ko', 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: 'query RoomMetadata($login:String!){user(login:$login){id login displayName profileImageURL(width:150) broadcastSettings{title} stream{id title type createdAt}}}', variables: { login: target } }) }), target, now)
      } else if (platform === 'douyin') {
        const target = parseDouyinInput(input)
        if (!target) return fail()
        const page = await read(target.url)
        const final = parseDouyinInput(page.finalUrl)
        let data = parseDouyinPage(page.text, target.kind === 'room' ? target.room : final?.kind === 'room' ? final.room : undefined)
        const webRoom = data?.webRoom ?? (target.kind === 'room' ? target.room : final?.kind === 'room' ? final.room : undefined)
        if (!data && webRoom) data = parseDouyinWebResponse(await json(`https://live.douyin.com/webcast/room/web/enter/?aid=6383&app_name=douyin_web&live_id=1&device_platform=web&web_rid=${webRoom}`), webRoom)
        if (!data) return fail()
        result = douyinMetadata(data, now)
      } else {
        const target = parseYouTubeUrl(input)
        if (!target) return fail()
        const isChannelLive = target.endsWith('/live')
        let page = await read(target)
        try {
          result = youtubeMetadata(page.text, page.finalUrl, now, target)
          if (result.status === 'unknown' && isChannelLive && result.url.endsWith('/live')) {
            const streams = result.url.slice(0, -5) + '/streams'
            const streamsPage = await read(streams)
            result = youtubeMetadata(streamsPage.text, streamsPage.finalUrl, now, streams)
          }
        }
        catch {
          if (!isChannelLive) throw new Error('无法读取 YouTube 直播资料')
          const streams = target.slice(0, -5) + '/streams'
          page = await read(streams)
          result = youtubeMetadata(page.text, page.finalUrl, now, streams)
        }
      }
    }
    // Avatar/cover failures preserve the previous local image while other metadata can refresh.
    let avatarUrl = room.metadata?.avatarUrl ?? null
    if (result.avatarUrl) {
      const fallback = platform === 'bilibili' ? bilibiliAvatarWebpFallbackUrl(result.avatarUrl) : null
      const candidates = fallback ? [result.avatarUrl, fallback] : [result.avatarUrl]
      for (const candidate of candidates) {
        if (signal.aborted) throw new Error('Metadata request cancelled')
        try {
          const cached = await images.cache(candidate, async url => (await request(url, {
            headers: { Accept: 'image/webp,image/png,image/jpeg,image/gif,*/*;q=0.8' },
          })).response, signal)
          if (cached) { avatarUrl = cached; break }
        } catch {
          if (signal.aborted) throw new Error('Metadata request cancelled')
        }
        if (signal.aborted) throw new Error('Metadata request cancelled')
      }
    }
    let coverUrl = room.metadata?.coverUrl ?? null
    if (result.coverUrl) {
      try {
        const cached = await images.cache(result.coverUrl, async url => (await request(url, {
          headers: { Accept: 'image/webp,image/png,image/jpeg,image/gif,*/*;q=0.8' },
        })).response, signal)
        if (cached) coverUrl = cached
      } catch {
        if (signal.aborted) throw new Error('Metadata request cancelled')
      }
    }
    if (signal.aborted) return fail()
    return {
      ...result,
      nickname: result.nickname || room.metadata?.nickname || '',
      title: result.title || room.metadata?.title || '',
      avatarUrl,
      coverUrl,
      collectedAt: (options.now ?? Date.now)(),
      startTimeSource: pluginStartSource !== undefined ? pluginStartSource : (result.lastStartedAt === null ? null : 'platform'),
    }
  }
}
