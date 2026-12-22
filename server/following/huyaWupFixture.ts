import { HuyaTarsWriter } from '../platforms/huyaWup'
import { HUYA_WUP_FUNC, HUYA_WUP_SERVANT, type HuyaSubscribeItem } from './huyaWup'

export function buildHuyaSubscribeResponsePacket(options: {
  requestId?: number
  version?: number
  servant?: string
  func?: string
  returnCode?: number | null
  message?: string
  total?: number
  pageSize?: number
  pageIndex?: number
  items?: Partial<HuyaSubscribeItem>[]
  statusDesc?: string
  includeExtraFields?: boolean
  omitTRsp?: boolean
}): Uint8Array<ArrayBuffer> {
  const rsp = new HuyaTarsWriter()
  rsp.head(0, 10) // GetUserSubscribeToInfoListRsp
  rsp.string(0, options.message ?? 'ok')
  const items = options.items ?? []
  rsp.head(1, 9) // vItems vector
  rsp.int(0, items.length)
  for (const item of items) {
    rsp.head(0, 10)
    rsp.int64(0, BigInt(item.uid ?? '10001'))
    rsp.int64(1, BigInt(item.yyid ?? '20002'))
    rsp.string(2, item.nick ?? '主播')
    rsp.string(3, item.privateHost ?? '')
    rsp.string(4, item.avatar ?? '')
    rsp.int(5, item.roomId ?? 0)
    if (options.includeExtraFields) {
      rsp.string(6, 'ignored-field-6')
      rsp.int(7, 12345)
    }
    rsp.int(9, item.isLive ?? 0)
    rsp.string(11, item.gameName ?? '')
    rsp.string(12, item.liveDesc ?? '')
    rsp.int(14, item.attendeeCount ?? 0)
    rsp.int(15, item.startTime ?? 0)
    if (options.includeExtraFields) {
      rsp.string(20, 'future-field-20')
    }
    rsp.head(0, 11)
  }
  rsp.int(2, options.total ?? items.length)
  rsp.int(3, options.pageSize ?? 20)
  rsp.int(4, options.pageIndex ?? 0)
  if (options.includeExtraFields) {
    rsp.int(9, 777)
  }
  rsp.head(0, 11)

  const entries: Array<[string, Uint8Array]> = []
  if (options.returnCode !== null) {
    const ret = new HuyaTarsWriter()
    ret.int(0, options.returnCode ?? 0)
    entries.push(['', ret.finish()])
  }
  if (!options.omitTRsp) {
    entries.push(['tRsp', rsp.finish()])
  }

  const payload = new HuyaTarsWriter()
  payload.head(0, 8)
  payload.int(0, entries.length)
  for (const [key, val] of entries) {
    payload.string(0, key)
    payload.bytes(1, val)
  }

  const packet = new HuyaTarsWriter()
  packet.int(1, options.version ?? 3)
  packet.int(2, 0)
  packet.int(3, 0)
  packet.int(4, options.requestId ?? 1)
  packet.string(5, options.servant ?? HUYA_WUP_SERVANT)
  packet.string(6, options.func ?? HUYA_WUP_FUNC)
  packet.bytes(7, payload.finish())
  packet.int(8, 0)
  packet.head(9, 8); packet.int(0, 0)
  packet.head(10, 8)
  if (options.statusDesc) {
    packet.int(0, 1)
    packet.string(0, 'STATUS_RESULT_DESC')
    packet.string(1, options.statusDesc)
  } else {
    packet.int(0, 0)
  }

  const body = packet.finish()
  const len = Buffer.alloc(4)
  len.writeUInt32BE(body.length + 4)
  return new Uint8Array(Buffer.concat([len, body]))
}
