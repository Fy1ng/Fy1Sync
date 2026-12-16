/** A stream plays once its channel is known; until then the sheet says why, and event icons sit beside the names. */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StreamSyncerBridge } from '../../../electron/contracts'
import type { Cs2Match, Cs2Schedule, Cs2Stream } from '../../../electron/featureContracts'
import { ScheduleSheet } from './ScheduleSheet'

const NOW = Date.parse('2026-11-01T06:30:00Z')
const ICON = 'app://app/team-logo/gc?v=1'
const twitch = (over: Partial<Cs2Stream> = {}): Cs2Stream =>
  ({ platform: 'twitch', entry: 'Gamers_Club', channel: null, url: null, missing: 'finding', videoId: null, ...over })
function match(id: string, left: string, streams: Cs2Stream[]): Cs2Match {
  return { id, startsAt: NOW - 600_000, state: 'live', teams: [{ name: left, short: null, logo: null }, { name: 'Rival', short: null, logo: null }],
    score: [0, 1], bestOf: 3, streams,
    tournament: { name: 'Gamers Club Masters VII', stage: 'Playoffs', tier: 3, url: 'https://liquipedia.net/counterstrike/Gamers_Club/Masters/VII#Playoffs', logo: ICON } }
}
const schedule = (matches: Cs2Match[]): Cs2Schedule =>
  ({ fetchedAt: NOW, source: 'liquipedia', attribution: '赛程数据来自 Liquipedia（CC-BY-SA 3.0）', stale: false, matches })

let invoke: ReturnType<typeof vi.fn>
let reply: Cs2Schedule
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
  vi.setSystemTime(NOW)
  invoke = vi.fn(async (method: string) => method === 'getCs2Schedule' ? { ok: true, value: reply } : { ok: true, value: [] })
  vi.stubGlobal('streamSyncer', {
    invoke, subscribeDanmaku: () => () => {}, subscribeFeatures: () => () => {},
  } as unknown as StreamSyncerBridge)
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals() })
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0) })

describe('schedule streams', () => {
  it('plays a matched channel and says why the others cannot play yet', async () => {
    reply = schedule([
      match('ok', 'Matched', [twitch({ channel: 'gamersclubcs', url: 'https://www.twitch.tv/gamersclubcs', missing: null }),
        { platform: 'youtube', entry: 'Gamers_Club', channel: null, url: null, missing: 'unmatched', videoId: null }]),
      match('finding', 'Finding', [twitch()]),
      match('failed', 'Failed', [twitch({ missing: 'failed', errorDetail: { status: 429, message: 'Rate Limited' } })]),
      match('unmatched', 'Unmatched', [twitch({ missing: 'unmatched' })]),
    ])
    const onWatch = vi.fn(), onClose = vi.fn()
    render(<ScheduleSheet onClose={onClose} onWatch={onWatch} />)
    await settle()

    const row = (name: string) => screen.getByRole('listitem', { name: `${name} 对 Rival` })
    // With one stream to play, its button leads and no note is shown; the one without a channel waits.
    expect(within(row('Matched')).getByRole('button', { name: /YouTube/ })).toBeDisabled()
    expect(within(row('Matched')).queryByText(/直播频道/)).toBeNull()
    fireEvent.click(within(row('Matched')).getByRole('button', { name: /Twitch.*gamersclubcs/ }))
    expect(onWatch).toHaveBeenCalledWith('https://www.twitch.tv/gamersclubcs')
    expect(onClose).toHaveBeenCalled()

    expect(within(row('Finding')).getByRole('button', { name: /Twitch.*Gamers_Club/ })).toBeDisabled()
    expect(within(row('Finding')).getByText('正在查找直播频道')).toBeInTheDocument()
    expect(within(row('Failed')).getByText('直播频道读取失败')).toBeInTheDocument()
    fireEvent.click(within(row('Failed')).getByRole('button', { name: '查看原始错误' }))
    expect(within(row('Failed')).getByRole('region', { name: '原始错误信息' })).toHaveTextContent('429')
    expect(within(row('Unmatched')).getByText('未找到直播频道，可在添加直播间中粘贴链接')).toBeInTheDocument()

    // Titles are asked for the matched channel only.
    const asked = invoke.mock.calls.filter(([method]) => method === 'getStreamTitles').map(([, args]) => args)
    expect(asked).toEqual([{ streams: [{ platform: 'twitch', channel: 'gamersclubcs', videoId: null }] }])
  })

  it('shows the event icon beside its name in the list and over its matches, and leaves the box empty when it fails', async () => {
    reply = schedule([match('m', 'Team', [twitch()])])
    const { container } = render(<ScheduleSheet onClose={() => {}} onWatch={() => {}} />)
    await settle()
    const icons = () => [...container.querySelectorAll('img.sched-icon')] as HTMLImageElement[]
    expect(icons().map((icon) => icon.getAttribute('src'))).toEqual([ICON, ICON])
    expect(within(screen.getByRole('tab')).getByText('Gamers Club Masters VII')).toBeInTheDocument()
    fireEvent.error(icons()[0]!)
    expect(icons()).toHaveLength(1)
  })

  it('renders a dedicated Major badge ahead of S-tier and places Huya rightmost with live room verification', async () => {
    const majorLive: Cs2Match = {
      id: 'major-live',
      startsAt: NOW - 600_000,
      state: 'live',
      teams: [
        { name: 'MOUZ', short: 'MOUZ', logo: null },
        { name: '100 Thieves', short: null, logo: null },
      ],
      score: [1, 0],
      bestOf: 3,
      tournament: {
        name: 'PGL Major Singapore 2026',
        stage: 'Round 2',
        tier: 1,
        major: true,
        huyaRooms: ['825801', '825802'],
        url: 'https://liquipedia.net/counterstrike/PGL/2026/Singapore/Stage_3#Round_2',
        logo: ICON,
      },
      streams: [
        { platform: 'twitch', entry: 'PGL_CS2', channel: 'pgl_cs2', url: 'https://www.twitch.tv/pgl_cs2', missing: null, videoId: null },
        { platform: 'youtube', entry: 'PGL', channel: 'PGL', url: 'https://www.youtube.com/watch?v=mouzVideo11', missing: null, videoId: 'mouzVideo11' },
        { platform: 'huya', entry: '825802', channel: '825802', url: 'https://www.huya.com/825802', missing: null, videoId: null },
      ],
    }
    const regularS: Cs2Match = {
      id: 's-live',
      startsAt: NOW - 900_000,
      state: 'live',
      teams: [{ name: 'NAVI', short: 'NAVI', logo: null }, { name: 'FaZe', short: 'FaZe', logo: null }],
      score: [0, 0],
      bestOf: 3,
      tournament: {
        name: 'IEM Cologne 2026',
        stage: 'Group A',
        tier: 1,
        url: 'https://liquipedia.net/counterstrike/IEM/2026/Cologne',
        logo: null,
      },
      streams: [],
    }
    reply = schedule([regularS, majorLive])
    invoke.mockImplementation(async (method: string) => {
      if (method === 'getCs2Schedule') return { ok: true, value: reply }
      if (method === 'getStreamTitles') {
        return {
          ok: true,
          value: [
            { platform: 'youtube', channel: 'PGL', videoId: 'mouzVideo11', title: '[B] MOUZ vs. 100 Thieves', stage: 'B', live: null },
            { platform: 'huya', channel: '825801', videoId: null, title: 'MOUZ vs 100T PGL新加坡Major2026 Stage3', stage: '主舞台', live: true },
            { platform: 'huya', channel: '825802', videoId: null, title: 'Spirit vs Nemiga PGL新加坡Major2026 Stage3', stage: '副舞台', live: true },
          ],
        }
      }
      return { ok: true, value: [] }
    })

    const onWatch = vi.fn(), onClose = vi.fn()
    render(<ScheduleSheet onClose={onClose} onWatch={onWatch} />)
    await settle()

    const tabs = screen.getAllByRole('tab')
    expect(tabs[0]).toHaveTextContent('PGL Major Singapore 2026')
    expect(tabs[0]).toHaveTextContent('Major')
    expect(within(tabs[0]!).getByLabelText('Major 赛事')).toHaveAttribute('data-tier', 'major')
    expect(tabs[1]).toHaveTextContent('IEM Cologne 2026')
    expect(within(tabs[1]!).getByLabelText('S 级赛事')).toHaveAttribute('data-tier', '1')

    // Heading shows "Valve Major" plate (not "Major 级").
    const heading = screen.getByRole('heading', { level: 3 })
    expect(heading).toHaveTextContent('PGL Major Singapore 2026')
    expect(heading).toHaveTextContent('Valve Major')
    expect(heading).not.toHaveTextContent('Major 级')

    const row = screen.getByRole('listitem', { name: 'MOUZ 对 100 Thieves' })
    const buttons = within(row).getAllByRole('button')
    expect(buttons.map((button) => button.textContent)).toEqual(['YouTube', 'Twitch', '虎牙'])
    // Live Huya title matched MOUZ vs 100T on room 825801, overriding initial 825802.
    fireEvent.click(buttons[2]!)
    expect(onWatch).toHaveBeenCalledWith('https://www.huya.com/825801')
    expect(onClose).toHaveBeenCalled()
  })

  it('refreshes live Huya titles periodically while open and keeps upcoming rows from borrowing live Huya titles', async () => {
    const upcomingMatch: Cs2Match = {
      id: 'major-upcoming',
      startsAt: NOW + 3_600_000,
      state: 'upcoming',
      teams: [{ name: 'Team Spirit', short: 'Spirit', logo: null }, { name: 'Nemiga Gaming', short: 'Nemiga', logo: null }],
      score: null,
      bestOf: 3,
      tournament: {
        name: 'PGL Major Singapore 2026',
        stage: 'Round 2',
        tier: 1,
        major: true,
        huyaRooms: ['825801', '825802'],
        url: 'https://liquipedia.net/counterstrike/PGL/2026/Singapore/Stage_3#Round_2',
        logo: ICON,
      },
      streams: [
        { platform: 'twitch', entry: 'PGL_CS2', channel: 'pgl_cs2', url: 'https://www.twitch.tv/pgl_cs2', missing: null, videoId: null },
        { platform: 'huya', entry: '825802', channel: '825802', url: 'https://www.huya.com/825802', missing: null, videoId: null },
      ],
    }
    const liveMatch: Cs2Match = {
      id: 'major-live-swap',
      startsAt: NOW - 600_000,
      state: 'live',
      teams: [{ name: 'MOUZ', short: 'MOUZ', logo: null }, { name: '100 Thieves', short: null, logo: null }],
      score: [1, 0],
      bestOf: 3,
      tournament: upcomingMatch.tournament,
      streams: [
        { platform: 'twitch', entry: 'PGL', channel: 'pgl', url: 'https://www.twitch.tv/pgl', missing: null, videoId: null },
        { platform: 'huya', entry: '825801', channel: '825801', url: 'https://www.huya.com/825801', missing: null, videoId: null },
      ],
    }
    reply = schedule([liveMatch, upcomingMatch])
    let swapped = false
    invoke.mockImplementation(async (method: string) => {
      if (method === 'getCs2Schedule') return { ok: true, value: reply }
      if (method === 'getStreamTitles') {
        return {
          ok: true,
          value: [
            { platform: 'huya', channel: '825801', videoId: null, title: swapped ? 'FaZe vs Vitality' : 'MOUZ vs 100T', stage: '主舞台', live: true },
            { platform: 'huya', channel: '825802', videoId: null, title: swapped ? 'MOUZ vs 100T' : 'FaZe vs Vitality', stage: '副舞台', live: true },
          ],
        }
      }
      return { ok: true, value: [] }
    })

    const onWatch = vi.fn()
    render(<ScheduleSheet onClose={() => {}} onWatch={onWatch} />)
    await settle()

    // Upcoming row keeps Huya rightmost without borrowing the live room's "FaZe vs Vitality" title or "副舞台".
    const upRow = screen.getByRole('listitem', { name: 'Team Spirit 对 Nemiga Gaming' })
    expect(within(upRow).getAllByRole('button').map((button) => button.textContent)).toEqual(['Twitch', '虎牙'])
    expect(within(upRow).queryByText(/FaZe vs Vitality/)).toBeNull()
    expect(within(upRow).queryByText('副舞台')).toBeNull()

    // After 120s while sheet stays open, title refresh picks up the stage swap from 825801 to 825802.
    swapped = true
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000) })
    const liveRow = screen.getByRole('listitem', { name: 'MOUZ 对 100 Thieves' })
    fireEvent.click(within(liveRow).getByRole('button', { name: /虎牙/ }))
    expect(onWatch).toHaveBeenCalledWith('https://www.huya.com/825802')
  })

  it('does not attach a shared Twitch channel rerun title to upcoming rows, while keeping live Twitch and dedicated YouTube video titles', async () => {
    const upcomingTwitchOnly: Cs2Match = {
      id: 'upcoming-twitch-rerun',
      startsAt: NOW + 3_600_000,
      state: 'upcoming',
      teams: [{ name: 'Lynn Vision', short: null, logo: null }, { name: 'Ex-Alter Ego', short: null, logo: null }],
      score: null,
      bestOf: 3,
      tournament: {
        name: 'ECL Season 52: Asia-Pacific',
        stage: null,
        tier: 3,
        url: 'https://liquipedia.net/counterstrike/ECL/Season_52/Asia',
        logo: null,
      },
      streams: [
        { platform: 'twitch', entry: 'ESL_CS2', channel: 'esl_cs2_rerun', url: 'https://www.twitch.tv/esl_cs2_rerun', missing: null, videoId: null },
      ],
    }
    const upcomingDedicatedYoutube: Cs2Match = {
      id: 'upcoming-yt-video',
      startsAt: NOW + 7_200_000,
      state: 'upcoming',
      teams: [{ name: 'NEXVOID', short: null, logo: null }, { name: 'TYLOO', short: null, logo: null }],
      score: null,
      bestOf: 3,
      tournament: upcomingTwitchOnly.tournament,
      streams: [
        { platform: 'youtube', entry: 'ESL', channel: 'ESL', url: 'https://www.youtube.com/watch?v=eclVideo123', missing: null, videoId: 'eclVideo123' },
        { platform: 'twitch', entry: 'ESL_CS2', channel: 'esl_cs2_rerun', url: 'https://www.twitch.tv/esl_cs2_rerun', missing: null, videoId: null },
      ],
    }
    const liveTwitch: Cs2Match = {
      id: 'live-twitch-row',
      startsAt: NOW - 600_000,
      state: 'live',
      teams: [{ name: 'Alliance', short: null, logo: null }, { name: 'Coinstep United', short: null, logo: null }],
      score: [1, 0],
      bestOf: 3,
      tournament: upcomingTwitchOnly.tournament,
      streams: [
        { platform: 'twitch', entry: 'ESL_CS2', channel: 'esl_cs2_rerun', url: 'https://www.twitch.tv/esl_cs2_rerun', missing: null, videoId: null },
      ],
    }
    reply = schedule([liveTwitch, upcomingTwitchOnly, upcomingDedicatedYoutube])
    invoke.mockImplementation(async (method: string) => {
      if (method === 'getCs2Schedule') return { ok: true, value: reply }
      if (method === 'getStreamTitles') {
        return {
          ok: true,
          value: [
            { platform: 'twitch', channel: 'esl_cs2_rerun', videoId: null, title: 'RERUN: MOUZ vs. PVISION - IEM Beijing 2026', stage: 'A', live: true },
            { platform: 'youtube', channel: 'ESL', videoId: 'eclVideo123', title: '[B] NEXVOID vs TYLOO Scheduled Stream', stage: 'B', live: null },
          ],
        }
      }
      return { ok: true, value: [] }
    })

    render(<ScheduleSheet onClose={() => {}} onWatch={() => {}} />)
    await settle()

    const upcomingRow = screen.getByRole('listitem', { name: 'Lynn Vision 对 Ex-Alter Ego' })
    expect(within(upcomingRow).queryByText(/RERUN:/)).toBeNull()
    expect(within(upcomingRow).queryByText('A 舞台')).toBeNull()

    const upcomingYtRow = screen.getByRole('listitem', { name: 'NEXVOID 对 TYLOO' })
    expect(within(upcomingYtRow).getByText('[B] NEXVOID vs TYLOO Scheduled Stream')).toBeInTheDocument()
    expect(within(upcomingYtRow).getByText('B 舞台')).toBeInTheDocument()
    expect(within(upcomingYtRow).queryByText(/RERUN:/)).toBeNull()

    const liveRow = screen.getByRole('listitem', { name: 'Alliance 对 Coinstep United' })
    expect(within(liveRow).getByText('RERUN: MOUZ vs. PVISION - IEM Beijing 2026')).toBeInTheDocument()
  })
})
