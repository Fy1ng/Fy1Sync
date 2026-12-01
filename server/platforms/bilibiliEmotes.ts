import { bilibiliCount, bilibiliId, bilibiliImageUrl, bilibiliRoomNumber, bilibiliText } from '../../src/core/bilibiliMetadata'
import { bilibiliObject, BilibiliWebError, fetchBilibiliWebData, type BilibiliCookieHeader } from './bilibiliWeb'

export type BilibiliEmoteItem = {
  id?: string
  text: string
  url: string
  requiredMedalLevel?: number
  unique?: string
  unlocked?: boolean
}

export type BilibiliEmotePackage = {
  name: string
  pkgType?: number
  emotes: BilibiliEmoteItem[]
}

export type BilibiliEmoteCatalog = {
  platform: 'bilibili'
  room: string
  accountRef: string
  checkedAt: number
  sendPermission: 'unverified'
  packages: BilibiliEmotePackage[]
}

export function parseBilibiliEmotePackages(raw: unknown): BilibiliEmoteCatalog['packages'] {
  if (!Array.isArray(raw)) throw new BilibiliWebError('unavailable', '哔哩哔哩未返回可用的表情目录')
  return raw.slice(0, 64).flatMap(item => {
    const group = bilibiliObject(item)
    const name = bilibiliText(group.pkg_name, 100)
    if (!name || !Array.isArray(group.emoticons)) return []
    const pkgType = bilibiliCount(group.pkg_type, 100)
    const emotes = group.emoticons.slice(0, 256).flatMap(rawEmote => {
      const emote = bilibiliObject(rawEmote)
      const url = bilibiliImageUrl(emote.url)
      const text = bilibiliText(emote.emoji, 100)
      if (!url || !text) return []
      const rawUnique = bilibiliText(emote.emoticon_unique, 128)?.trim()
      const unique = rawUnique && !/[\x00-\x1f\x7f]/.test(rawUnique) ? rawUnique : undefined
      const unlocked = emote.perm === 1 ? true : emote.perm === 0 ? false : undefined
      return [{
        id: bilibiliId(emote.emoticon_id),
        text,
        url,
        requiredMedalLevel: bilibiliCount(emote.unlock_need_level, 1000),
        ...(unique ? { unique } : {}),
        ...(unlocked !== undefined ? { unlocked } : {}),
      }]
    })
    return [{ name, ...(pkgType !== undefined ? { pkgType } : {}), emotes }]
  })
}

export async function readBilibiliEmoteCatalog(
  room: string, accountRef: string, cookieHeader: BilibiliCookieHeader, signal?: AbortSignal,
): Promise<BilibiliEmoteCatalog> {
  if (!bilibiliRoomNumber(room)) throw new BilibiliWebError('unavailable', '哔哩哔哩房间号无效')
  if (!accountRef) throw new BilibiliWebError('login-required', '请先登录哔哩哔哩')
  const data = await fetchBilibiliWebData(`https://api.live.bilibili.com/xlive/web-ucenter/v2/emoticon/GetEmoticons?platform=pc&room_id=${room}`, { cookieHeader, signal })
  return {
    platform: 'bilibili', room, accountRef, checkedAt: Date.now(), sendPermission: 'unverified',
    packages: parseBilibiliEmotePackages(data.data),
  }
}
