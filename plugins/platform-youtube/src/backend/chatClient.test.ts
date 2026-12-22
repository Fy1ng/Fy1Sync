import { describe, expect, it, vi } from 'vitest'
import type { PluginDanmakuSessionEmitter, PluginNetRequest, PluginNetResponse } from '../../../../packages/plugin-sdk'
import {
  parseWatchPageForLiveChat,
  readYouTubeLiveChat,
  YOUTUBE_CHAT_WRITE_CAPABILITIES,
  YouTubeChatSessionManager,
  youtubeVideoTarget,
  type YouTubeChatStatus,
} from './chatClient'
import {
  parseInnertubeChatActions,
  YouTubeChatReplay,
  type PluginYouTubeChatMessage,
  type YouTubeChatEvent,
} from './chatEvents'

function okJson(data: unknown, url = 'https://www.youtube.com/youtubei/v1/live_chat/get_live_chat', status = 200, headers: Record<string, string> = {}): PluginNetResponse {
  return {
    status,
    ok: status >= 200 && status < 300,
    url,
    headers: { 'content-type': 'application/json', ...headers },
    bodyText: JSON.stringify(data),
    dispatched: true,
  }
}

function makeWatchPageHtml(options: {
  videoId?: string
  topToken?: string
  liveToken?: string
  apiKey?: string
}): string {
  const videoId = options.videoId ?? 'abcdefghijk'
  const ytcfg = {
    INNERTUBE_API_KEY: options.apiKey ?? 'AIzaSyTestKey1234567890',
    INNERTUBE_CONTEXT: { client: { clientName: 'WEB', clientVersion: '2.20261201.00.00', visitorData: 'vis-1' } },
  }
  const ytInitialData = {
    currentVideoEndpoint: { watchEndpoint: { videoId } },
    contents: {
      twoColumnWatchNextResults: {
        conversationBar: {
          liveChatRenderer: {
            header: {
              liveChatHeaderRenderer: {
                viewSelector: {
                  sortFilterSubMenuRenderer: {
                    subMenuItems: [
                      {
                        title: '热门聊天',
                        continuation: { reloadContinuationData: { continuation: options.topToken ?? 'TOP-CHAT-CONT' } },
                      },
                      {
                        title: '实时聊天',
                        continuation: { reloadContinuationData: { continuation: options.liveToken ?? 'LIVE-CHAT-CONT' } },
                      },
                    ],
                  },
                },
              },
            },
            continuations: [{ reloadContinuationData: { continuation: options.topToken ?? 'TOP-CHAT-CONT' } }],
          },
        },
      },
    },
  }
  return `<!doctype html><html><script>ytcfg.set(${JSON.stringify(ytcfg)});</script><script>var ytInitialData = ${JSON.stringify(ytInitialData)};</script></html>`
}

describe('InnerTube live chat parsing & session polling', () => {
  it('parses watch page bootstrap preferring live-chat continuation over top-chat', () => {
    const boot = parseWatchPageForLiveChat(makeWatchPageHtml({}), 'https://www.youtube.com/watch?v=abcdefghijk')
    expect(boot).toMatchObject({
      continuation: 'LIVE-CHAT-CONT',
      apiKey: 'AIzaSyTestKey1234567890',
      videoId: 'abcdefghijk',
      visitorData: 'vis-1',
    })
  })

  it('parses text, custom emoji, SuperChat, SuperSticker, membership, milestone, gift, badges, and deletion actions', () => {
    const now = 1_795_000_000_000
    const parsed = parseInnertubeChatActions([
      {
        addChatItemAction: {
          item: {
            liveChatTextMessageRenderer: {
              id: 'msg-text-1',
              timestampUsec: String(now * 1000),
              authorName: { simpleText: 'AliceMod' },
              authorExternalChannelId: 'UC1111111111111111111111',
              authorBadges: [
                { liveChatAuthorBadgeRenderer: { icon: { iconType: 'MODERATOR' }, tooltip: 'Moderator' } },
                { liveChatAuthorBadgeRenderer: { customThumbnail: { thumbnails: [] }, tooltip: 'Member (6 months)' } },
              ],
              message: {
                runs: [
                  { text: 'GG ' },
                  { emoji: { emojiId: 'custom_1', isCustomEmoji: true, shortcuts: [':gg:'] } },
                  { text: ' ' },
                  { emoji: { emojiId: '🔥', isCustomEmoji: false } },
                ],
              },
            },
          },
        },
      },
      {
        addChatItemAction: {
          item: {
            liveChatPaidMessageRenderer: {
              id: 'msg-sc-1',
              timestampUsec: String(now * 1000),
              authorName: { simpleText: 'SuperFan' },
              purchaseAmountText: { simpleText: 'NT$75.00' },
              headerBackgroundColor: 0xffffca28,
              message: { runs: [{ text: '加油冲刺!' }] },
            },
          },
        },
      },
      {
        addChatItemAction: {
          item: {
            liveChatPaidStickerRenderer: {
              id: 'msg-sticker-1',
              timestampUsec: String(now * 1000),
              authorName: { simpleText: 'StickerFan' },
              purchaseAmountText: { simpleText: '$5.00' },
              sticker: { accessibility: { accessibilityData: { label: '鼓掌贴纸' } } },
            },
          },
        },
      },
      {
        addChatItemAction: {
          item: {
            liveChatMembershipItemRenderer: {
              id: 'msg-mem-1',
              timestampUsec: String(now * 1000),
              authorName: { simpleText: 'NewMember' },
              headerPrimaryText: { runs: [{ text: '成为会员 6 个月' }] },
              headerSubtext: { simpleText: '银级会员' },
              message: { runs: [{ text: '一直支持!' }] },
            },
          },
        },
      },
      {
        addChatItemAction: {
          item: {
            liveChatSponsorshipsGiftPurchaseAnnouncementRenderer: {
              id: 'msg-gift-1',
              timestampUsec: String(now * 1000),
              header: {
                liveChatSponsorshipsHeaderRenderer: {
                  authorName: { simpleText: 'GenerousFan' },
                  primaryText: { runs: [{ text: '赠送了 5 份频道会员' }] },
                },
              },
            },
          },
        },
      },
      {
        addChatItemAction: {
          item: {
            liveChatModeChangeMessageRenderer: {
              id: 'msg-mode-1',
              timestampUsec: String(now * 1000),
              text: { simpleText: '已开启会员专属模式' },
            },
          },
        },
      },
      {
        markChatItemAsDeletedAction: { targetItemId: 'msg-text-1' },
      },
    ], 'youtube:abcdefghijk', now)

    expect(parsed.ended).toBe(false)
    expect(parsed.messages).toHaveLength(6)
    expect(parsed.messages[0]).toMatchObject({
      id: 'msg-text-1',
      username: 'AliceMod',
      text: 'GG :gg: 🔥',
      room: 'youtube:abcdefghijk',
      platform: 'youtube',
      system: false,
      level: 2,
      youtube: { kind: 'text', moderator: true, member: true, badges: ['Moderator', 'Member (6 months)'] },
    })
    expect(parsed.messages[1]).toMatchObject({
      id: 'msg-sc-1',
      text: '[SC NT$75.00] 加油冲刺!',
      color: 0xffca28,
      youtube: { kind: 'super-chat', amountDisplay: 'NT$75.00' },
    })
    expect(parsed.messages[2]).toMatchObject({
      id: 'msg-sticker-1',
      text: '[贴纸 $5.00] 鼓掌贴纸',
      youtube: { kind: 'super-sticker', amountDisplay: '$5.00' },
    })
    expect(parsed.messages[3]).toMatchObject({
      id: 'msg-mem-1',
      text: '[会员] 成为会员 6 个月 · 银级会员 · 一直支持!',
      youtube: { kind: 'membership-milestone', member: true, memberLevel: '银级会员' },
    })
    expect(parsed.messages[4]).toMatchObject({
      id: 'msg-gift-1',
      text: '[赠礼会员] 赠送了 5 份频道会员',
      youtube: { kind: 'membership-gift' },
    })
    expect(parsed.messages[5]).toMatchObject({
      id: 'msg-mode-1',
      system: true,
      username: 'YouTube',
      text: '已开启会员专属模式',
    })
    expect(parsed.signals).toEqual([
      { platform: 'youtube', kind: 'message-deleted', room: 'youtube:abcdefghijk', receivedAt: now, messageId: 'msg-text-1' },
    ])
  })

  it('polls get_live_chat with networkPurpose api, deduplicates messages, backs off on 503, and stops on chat end', async () => {
    const requests: PluginNetRequest[] = []
    const states: Array<{ state: string; detail?: string }> = []
    const messages: PluginYouTubeChatMessage[] = []
    const signals: Record<string, unknown>[] = []
    const waits: number[] = []
    let pollStep = 0

    const manager = new YouTubeChatSessionManager({
      minPollIntervalMs: 10,
      wait: async (ms, signal) => {
        waits.push(ms)
        if (signal.aborted) throw new Error('aborted')
      },
      net: {
        request: async (req) => {
          requests.push(req)
          if (req.method === 'GET') {
            return {
              status: 200,
              ok: true,
              url: req.url,
              headers: { 'content-type': 'text/html' },
              bodyText: makeWatchPageHtml({}),
              dispatched: true,
            }
          }
          pollStep++
          if (pollStep === 1) {
            return okJson({
              continuationContents: {
                liveChatContinuation: {
                  continuations: [{ invalidationContinuationData: { continuation: 'CONT-2', timeoutMs: 2500 } }],
                  actions: [{
                    addChatItemAction: {
                      item: {
                        liveChatTextMessageRenderer: {
                          id: 'm1',
                          authorName: { simpleText: 'Viewer1' },
                          message: { runs: [{ text: 'Hello YouTube!' }] },
                        },
                      },
                    },
                  }],
                },
              },
            })
          }
          if (pollStep === 2) {
            return okJson({ error: 'temporary' }, req.url, 503)
          }
          // Step 3: returns duplicate m1 + new m2 and no next continuation (ended).
          return okJson({
            continuationContents: {
              liveChatContinuation: {
                continuations: [],
                actions: [
                  {
                    addChatItemAction: {
                      item: {
                        liveChatTextMessageRenderer: {
                          id: 'm1',
                          authorName: { simpleText: 'Viewer1' },
                          message: { runs: [{ text: 'Hello YouTube!' }] },
                        },
                      },
                    },
                  },
                  {
                    addChatItemAction: {
                      item: {
                        liveChatTextMessageRenderer: {
                          id: 'm2',
                          authorName: { simpleText: 'Viewer2' },
                          message: { runs: [{ text: 'Final message' }] },
                        },
                      },
                    },
                  },
                ],
              },
            },
          })
        },
      },
    })

    const emitter: PluginDanmakuSessionEmitter = {
      message: (msg) => messages.push(msg as unknown as PluginYouTubeChatMessage),
      observedMessage: () => {},
      signal: (sig) => signals.push(sig),
      state: (state, detail) => states.push({ state, detail }),
    }

    manager.openSession({ sessionId: 'sess-1', platform: 'youtube', room: 'abcdefghijk' }, emitter)
    await vi.waitFor(() => expect(states.at(-1)?.state).toBe('closed'))

    expect(requests.every(r => r.networkPurpose === 'api')).toBe(true)
    expect(messages.map(m => m.id)).toEqual(['m1', 'm2'])
    expect(states.map(s => s.state)).toEqual(['connecting', 'connected', 'reconnecting', 'connected', 'closed'])
    expect(waits).toEqual([2500, 2000])
    expect(signals).toContainEqual(expect.objectContaining({ platform: 'youtube', kind: 'chat-ended' }))
    expect(manager.activeSessionCount()).toBe(0)
  })

  it('aborts in-flight requests and cancels pending timers cleanly on closeSession', async () => {
    const states: string[] = []
    const messages: unknown[] = []
    let capturedAbortSignal: AbortSignal | undefined
    let pollCount = 0

    const manager = new YouTubeChatSessionManager({
      minPollIntervalMs: 5_000,
      net: {
        request: async (req, signal) => {
          if (req.method === 'GET') {
            return {
              status: 200,
              ok: true,
              url: req.url,
              headers: { 'content-type': 'text/html' },
              bodyText: makeWatchPageHtml({}),
              dispatched: true,
            }
          }
          pollCount++
          capturedAbortSignal = signal
          return okJson({
            continuationContents: {
              liveChatContinuation: {
                continuations: [{ timedContinuationData: { continuation: `CONT-${pollCount + 1}`, timeoutMs: 10_000 } }],
                actions: [{
                  addChatItemAction: {
                    item: {
                      liveChatTextMessageRenderer: {
                        id: `msg-${pollCount}`,
                        authorName: { simpleText: 'Tester' },
                        message: { runs: [{ text: `ping ${pollCount}` }] },
                      },
                    },
                  },
                }],
              },
            },
          })
        },
      },
    })

    manager.openSession(
      { sessionId: 'sess-abort', platform: 'youtube', room: 'abcdefghijk' },
      {
        message: (msg) => messages.push(msg),
        observedMessage: () => {},
        signal: () => {},
        state: (state) => states.push(state),
      },
    )

    await vi.waitFor(() => expect(messages).toHaveLength(1))
    expect(manager.activeSessionCount()).toBe(1)
    expect(capturedAbortSignal?.aborted).toBe(false)

    // Close session while waiting on 10s poll timer -> must abort immediately & emit no further events.
    manager.closeSession('sess-abort')
    expect(manager.activeSessionCount()).toBe(0)
    expect(capturedAbortSignal?.aborted).toBe(true)

    await new Promise(resolve => setTimeout(resolve, 40))
    expect(pollCount).toBe(1)
    expect(messages).toHaveLength(1)
  })

  it('transitions reconnecting -> connected when live chat resumes after a 400/404 continuation re-bootstrap', async () => {
    const states: string[] = []
    const messages: PluginYouTubeChatMessage[] = []
    let bootstrapCount = 0
    let pollStep = 0

    const manager = new YouTubeChatSessionManager({
      minPollIntervalMs: 10,
      wait: async (_ms, signal) => {
        if (signal.aborted) throw new Error('aborted')
      },
      net: {
        request: async (req) => {
          if (req.method === 'GET') {
            bootstrapCount += 1
            return {
              status: 200,
              ok: true,
              url: req.url,
              headers: { 'content-type': 'text/html' },
              bodyText: makeWatchPageHtml({ liveToken: `LIVE-CONT-${bootstrapCount}` }),
              dispatched: true,
            }
          }
          pollStep += 1
          if (pollStep === 1) {
            return okJson({
              continuationContents: {
                liveChatContinuation: {
                  continuations: [{ timedContinuationData: { continuation: 'STALE-CONT', timeoutMs: 10 } }],
                  actions: [{
                    addChatItemAction: {
                      item: {
                        liveChatTextMessageRenderer: {
                          id: 'before-400',
                          authorName: { simpleText: 'ViewerA' },
                          message: { runs: [{ text: 'before expiry' }] },
                        },
                      },
                    },
                  }],
                },
              },
            })
          }
          if (pollStep === 2) {
            // Expired continuation triggers 400 -> reconnecting -> watch-page re-bootstrap!
            return okJson({ error: 'invalid continuation' }, req.url, 400)
          }
          // Poll 3 succeeds with fresh continuation from re-bootstrap, then ends.
          const body = JSON.parse(String(req.body ?? '{}')) as { continuation?: string }
          expect(body.continuation).toBe('LIVE-CONT-2')
          return okJson({
            continuationContents: {
              liveChatContinuation: {
                continuations: [],
                actions: [{
                  addChatItemAction: {
                    item: {
                      liveChatTextMessageRenderer: {
                        id: 'after-rebootstrap',
                        authorName: { simpleText: 'ViewerB' },
                        message: { runs: [{ text: 'resumed cleanly' }] },
                      },
                    },
                  },
                }],
              },
            },
          })
        },
      },
    })

    manager.openSession(
      { sessionId: 'sess-rebootstrap', platform: 'youtube', room: 'abcdefghijk' },
      {
        message: (msg) => messages.push(msg as unknown as PluginYouTubeChatMessage),
        observedMessage: () => {},
        signal: () => {},
        state: (state) => states.push(state),
      },
    )

    await vi.waitFor(() => expect(states.at(-1)).toBe('closed'))
    expect(bootstrapCount).toBe(2)
    expect(states).toEqual(['connecting', 'connected', 'reconnecting', 'connected', 'closed'])
    expect(messages.map(m => m.id)).toEqual(['before-400', 'after-rebootstrap'])
    expect(manager.activeSessionCount()).toBe(0)
  })
})

describe('Ported Data API v3 YouTubeChatReplay & readYouTubeLiveChat', () => {
  const identity = { videoId: 'abcdefghijk', channelId: 'UC1234567890123456789012', liveChatId: 'chat-id-1' }

  it('deduplicates, enforces broadcast start boundaries, and handles Data API v3 polling over ctx.net.request', async () => {
    expect(youtubeVideoTarget({ platform: 'youtube', channel: 'abcdefghijk', sourceRoom: 'UC1234567890123456789012' })).toEqual({
      videoId: 'abcdefghijk',
      channelId: 'UC1234567890123456789012',
    })
    expect(Object.values(YOUTUBE_CHAT_WRITE_CAPABILITIES).every(v => v === 'unsupported')).toBe(true)

    const replay = new YouTubeChatReplay(identity, Date.parse('2026-11-19T12:00:00Z'))
    const page1 = replay.applyPage({
      items: [
        {
          id: 'old-msg',
          snippet: { liveChatId: identity.liveChatId, type: 'textMessageEvent', publishedAt: '2026-11-19T11:59:59Z', displayMessage: 'stale' },
        },
        {
          id: 'live-msg-1',
          snippet: { liveChatId: identity.liveChatId, type: 'textMessageEvent', publishedAt: '2026-11-19T12:00:05Z', textMessageDetails: { messageText: 'live hi' } },
          authorDetails: { displayName: 'Viewer', isChatSponsor: true },
        },
      ],
    }, Date.parse('2026-11-19T12:00:06Z'))
    expect(page1).toHaveLength(1)
    expect(page1[0]).toMatchObject({ type: 'upsert', message: { id: 'live-msg-1', text: 'live hi', author: { name: 'Viewer', member: true } } })

    const states: YouTubeChatStatus[] = []
    const events: YouTubeChatEvent[] = []
    const requests: PluginNetRequest[] = []
    let call = 0
    await readYouTubeLiveChat({
      accountRef: 'acct-1',
      target: { videoId: identity.videoId, channelId: identity.channelId },
      grant: { accountRef: 'acct-1', accessToken: 'fake-bearer-token' },
      signal: new AbortController().signal,
      onStatus: s => states.push(s),
      onEvent: e => events.push(e),
      wait: async () => {},
      now: () => Date.parse('2026-11-19T12:01:00Z'),
      net: {
        request: async (req) => {
          requests.push(req)
          call++
          if (call === 1) {
            return okJson({
              items: [{
                id: identity.videoId,
                snippet: { channelId: identity.channelId },
                liveStreamingDetails: { activeLiveChatId: identity.liveChatId, actualStartTime: '2026-11-19T12:00:00Z' },
              }],
            }, req.url)
          }
          return okJson({
            nextPageToken: 'next-1',
            pollingIntervalMillis: 2000,
            items: [
              {
                id: 'api-msg-1',
                snippet: { liveChatId: identity.liveChatId, type: 'textMessageEvent', publishedAt: '2026-11-19T12:00:10Z', textMessageDetails: { messageText: 'api hello' } },
                authorDetails: { displayName: 'ApiUser' },
              },
              {
                id: 'api-end',
                snippet: { liveChatId: identity.liveChatId, type: 'chatEndedEvent', publishedAt: '2026-11-19T12:00:20Z' },
              },
            ],
          }, req.url)
        },
      },
    })

    expect(requests.every(r => r.networkPurpose === 'api')).toBe(true)
    expect(states.map(s => s.code)).toEqual(['connecting', 'connected', 'ended'])
    expect(events.map(e => e.type)).toEqual(['upsert', 'ended'])
    expect(JSON.stringify([states, events])).not.toContain('fake-bearer-token')
  })
})
