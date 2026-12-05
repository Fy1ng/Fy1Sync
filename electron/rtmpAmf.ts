/**
 * Minimal, strictly memory- and CPU-bounded AMF0 encoder and decoder for RTMP 1.0 control messages.
 *
 * Enforces whole-message budgets across payload size, nesting depth, reference table size,
 * total decoded nodes, total decoded string/scalar bytes, and DAG reference expansion
 * (rejecting cyclic references and Billion-Laughs amplification).
 */

export type Amf0Value =
  | number
  | boolean
  | string
  | null
  | undefined
  | Amf0Value[]
  | { [key: string]: Amf0Value }

const MARKER_NUMBER = 0x00
const MARKER_BOOLEAN = 0x01
const MARKER_STRING = 0x02
const MARKER_OBJECT = 0x03
const MARKER_NULL = 0x05
const MARKER_UNDEFINED = 0x06
const MARKER_REFERENCE = 0x07
const MARKER_ECMA_ARRAY = 0x08
const MARKER_OBJECT_END = 0x09
const MARKER_STRICT_ARRAY = 0x0a
const MARKER_DATE = 0x0b
const MARKER_LONG_STRING = 0x0c
const MARKER_UNSUPPORTED = 0x0d
const MARKER_XML_DOCUMENT = 0x0f
const MARKER_TYPED_OBJECT = 0x10

export const MAX_AMF_PAYLOAD_BYTES = 256 * 1024
export const MAX_AMF_DEPTH = 16
export const MAX_AMF_VALUES = 64
export const MAX_AMF_ENTRIES = 1024
export const MAX_AMF_REFS = 256
export const MAX_AMF_TOTAL_NODES = 4096
export const MAX_AMF_TOTAL_BYTES = 256 * 1024

export class Amf0BudgetError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'Amf0BudgetError'
  }
}

export function encodeAmf0Values(values: readonly Amf0Value[]): Buffer {
  const seen = new Set<object>()
  return Buffer.concat(values.map(value => encodeAmf0Value(value, 0, seen)))
}

export function encodeAmf0Value(value: Amf0Value, depth = 0, seen = new Set<object>()): Buffer {
  if (depth > MAX_AMF_DEPTH) throw new Amf0BudgetError('AMF0 nesting depth exceeded')
  if (value === null) return Buffer.from([MARKER_NULL])
  if (value === undefined) return Buffer.from([MARKER_UNDEFINED])
  if (typeof value === 'boolean') return Buffer.from([MARKER_BOOLEAN, value ? 1 : 0])
  if (typeof value === 'number') {
    const out = Buffer.allocUnsafe(9)
    out[0] = MARKER_NUMBER
    out.writeDoubleBE(value, 1)
    return out
  }
  if (typeof value === 'string') {
    const bytes = Buffer.from(value, 'utf8')
    if (bytes.length <= 0xffff) {
      const header = Buffer.allocUnsafe(3)
      header[0] = MARKER_STRING
      header.writeUInt16BE(bytes.length, 1)
      return Buffer.concat([header, bytes])
    }
    const header = Buffer.allocUnsafe(5)
    header[0] = MARKER_LONG_STRING
    header.writeUInt32BE(bytes.length, 1)
    return Buffer.concat([header, bytes])
  }
  if (seen.has(value)) throw new Amf0BudgetError('AMF0 cyclic value cannot be encoded')
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      const header = Buffer.allocUnsafe(5)
      header[0] = MARKER_STRICT_ARRAY
      header.writeUInt32BE(value.length, 1)
      return Buffer.concat([header, ...value.map(item => encodeAmf0Value(item, depth + 1, seen))])
    }
    const parts: Buffer[] = [Buffer.from([MARKER_OBJECT])]
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue
      const keyBytes = Buffer.from(key, 'utf8')
      if (keyBytes.length > 0xffff) throw new Amf0BudgetError('AMF0 object key too long')
      const keyLength = Buffer.allocUnsafe(2)
      keyLength.writeUInt16BE(keyBytes.length, 0)
      parts.push(keyLength, keyBytes, encodeAmf0Value(item, depth + 1, seen))
    }
    parts.push(Buffer.from([0x00, 0x00, MARKER_OBJECT_END]))
    return Buffer.concat(parts)
  } finally {
    seen.delete(value)
  }
}

export function decodeAmf0Values(buffer: Buffer): Amf0Value[] {
  if (buffer.length > MAX_AMF_PAYLOAD_BYTES) {
    throw new Amf0BudgetError('AMF0 payload size exceeded')
  }
  const state: DecodeState = {
    buffer,
    offset: 0,
    totalNodes: 0,
    totalEntries: 0,
    totalBytes: 0,
    refs: [],
    refFinished: [],
    refWeightNodes: [],
    refWeightEntries: [],
    refWeightBytes: [],
    refSubtreeDepth: [],
  }
  const values: Amf0Value[] = []
  while (state.offset < buffer.length) {
    if (values.length >= MAX_AMF_VALUES) throw new Amf0BudgetError('AMF0 value count exceeded')
    values.push(readAmf0Value(state, 0).value)
  }
  return values
}

interface DecodeState {
  buffer: Buffer
  offset: number
  totalNodes: number
  totalEntries: number
  totalBytes: number
  refs: Amf0Value[]
  refFinished: boolean[]
  refWeightNodes: number[]
  refWeightEntries: number[]
  refWeightBytes: number[]
  refSubtreeDepth: number[]
}

interface DecodedNode {
  value: Amf0Value
  nodes: number
  entries: number
  bytes: number
  subtreeDepth: number
}

function requireBytes(state: DecodeState, count: number): void {
  if (count < 0 || state.offset + count > state.buffer.length) {
    throw new Error('AMF0 unexpected end of input')
  }
}

function chargeNodes(state: DecodeState, count: number): void {
  if (count < 0 || state.totalNodes + count > MAX_AMF_TOTAL_NODES) {
    throw new Amf0BudgetError('AMF0 total node budget exceeded')
  }
  state.totalNodes += count
}

function chargeEntries(state: DecodeState, count: number): void {
  if (count < 0 || state.totalEntries + count > MAX_AMF_ENTRIES) {
    throw new Amf0BudgetError('AMF0 total entry budget exceeded')
  }
  state.totalEntries += count
}

function chargeBytes(state: DecodeState, count: number): void {
  if (count < 0 || state.totalBytes + count > MAX_AMF_TOTAL_BYTES) {
    throw new Amf0BudgetError('AMF0 total byte budget exceeded')
  }
  state.totalBytes += count
}

function registerRef(state: DecodeState, value: Amf0Value): number {
  if (state.refs.length >= MAX_AMF_REFS) {
    throw new Amf0BudgetError('AMF0 reference table limit exceeded')
  }
  const index = state.refs.length
  state.refs.push(value)
  state.refFinished.push(false)
  state.refWeightNodes.push(0)
  state.refWeightEntries.push(0)
  state.refWeightBytes.push(0)
  state.refSubtreeDepth.push(0)
  return index
}

function readShortString(state: DecodeState): { text: string; byteLength: number } {
  requireBytes(state, 2)
  const length = state.buffer.readUInt16BE(state.offset)
  state.offset += 2
  requireBytes(state, length)
  chargeBytes(state, length)
  const text = state.buffer.toString('utf8', state.offset, state.offset + length)
  state.offset += length
  return { text, byteLength: length }
}

function readLongString(state: DecodeState): { text: string; byteLength: number } {
  requireBytes(state, 4)
  const length = state.buffer.readUInt32BE(state.offset)
  state.offset += 4
  requireBytes(state, length)
  chargeBytes(state, length)
  const text = state.buffer.toString('utf8', state.offset, state.offset + length)
  state.offset += length
  return { text, byteLength: length }
}

function readObjectEntries(
  state: DecodeState,
  target: Record<string, Amf0Value>,
  depth: number,
): { nodes: number; entries: number; bytes: number; subtreeDepth: number } {
  let subNodes = 0
  let subEntries = 0
  let subBytes = 0
  let maxSubtreeDepth = 0
  for (;;) {
    requireBytes(state, 2)
    const keyLength = state.buffer.readUInt16BE(state.offset)
    state.offset += 2
    if (keyLength === 0) {
      requireBytes(state, 1)
      const endMarker = state.buffer[state.offset++]!
      if (endMarker === MARKER_OBJECT_END) {
        return { nodes: subNodes, entries: subEntries, bytes: subBytes, subtreeDepth: maxSubtreeDepth }
      }
      throw new Error(`AMF0 expected object end marker, got ${endMarker}`)
    }
    chargeEntries(state, 1)
    requireBytes(state, keyLength)
    // Charge key bytes before allocating JS strings and even when prototype-polluting keys are discarded.
    chargeBytes(state, keyLength)
    const key = state.buffer.toString('utf8', state.offset, state.offset + keyLength)
    state.offset += keyLength
    const child = readAmf0Value(state, depth + 1)
    subNodes += child.nodes
    subEntries += 1 + child.entries
    subBytes += keyLength + child.bytes
    maxSubtreeDepth = Math.max(maxSubtreeDepth, 1 + child.subtreeDepth)
    if (key !== '__proto__' && key !== 'constructor' && key !== 'prototype') {
      target[key] = child.value
    }
  }
}

function readAmf0Value(state: DecodeState, depth: number): DecodedNode {
  if (depth > MAX_AMF_DEPTH) throw new Amf0BudgetError('AMF0 nesting depth exceeded')
  requireBytes(state, 1)
  chargeNodes(state, 1)
  const marker = state.buffer[state.offset++]!
  switch (marker) {
    case MARKER_NUMBER: {
      requireBytes(state, 8)
      chargeBytes(state, 8)
      const value = state.buffer.readDoubleBE(state.offset)
      state.offset += 8
      return { value, nodes: 1, entries: 0, bytes: 8, subtreeDepth: 0 }
    }
    case MARKER_BOOLEAN: {
      requireBytes(state, 1)
      chargeBytes(state, 1)
      return { value: state.buffer[state.offset++]! !== 0, nodes: 1, entries: 0, bytes: 1, subtreeDepth: 0 }
    }
    case MARKER_STRING: {
      const { text, byteLength } = readShortString(state)
      return { value: text, nodes: 1, entries: 0, bytes: byteLength, subtreeDepth: 0 }
    }
    case MARKER_OBJECT: {
      const target: Record<string, Amf0Value> = Object.create(null) as Record<string, Amf0Value>
      const refIndex = registerRef(state, target)
      const sub = readObjectEntries(state, target, depth)
      const nodes = 1 + sub.nodes
      const entries = sub.entries
      const bytes = sub.bytes
      state.refFinished[refIndex] = true
      state.refWeightNodes[refIndex] = nodes
      state.refWeightEntries[refIndex] = entries
      state.refWeightBytes[refIndex] = bytes
      state.refSubtreeDepth[refIndex] = sub.subtreeDepth
      return { value: target, nodes, entries, bytes, subtreeDepth: sub.subtreeDepth }
    }
    case MARKER_NULL:
      return { value: null, nodes: 1, entries: 0, bytes: 0, subtreeDepth: 0 }
    case MARKER_UNDEFINED:
    case MARKER_UNSUPPORTED:
      return { value: undefined, nodes: 1, entries: 0, bytes: 0, subtreeDepth: 0 }
    case MARKER_REFERENCE: {
      requireBytes(state, 2)
      const index = state.buffer.readUInt16BE(state.offset)
      state.offset += 2
      if (index >= state.refs.length) throw new Error('AMF0 invalid reference index')
      if (!state.refFinished[index]) {
        throw new Amf0BudgetError('AMF0 cyclic reference is not allowed')
      }
      const refDepth = state.refSubtreeDepth[index]!
      if (depth + refDepth > MAX_AMF_DEPTH) {
        throw new Amf0BudgetError('AMF0 expanded nesting depth exceeded')
      }
      const weightNodes = state.refWeightNodes[index]!
      const weightEntries = state.refWeightEntries[index]!
      const weightBytes = state.refWeightBytes[index]!
      chargeNodes(state, weightNodes)
      chargeEntries(state, weightEntries)
      chargeBytes(state, weightBytes)
      return {
        value: state.refs[index]!,
        nodes: 1 + weightNodes,
        entries: weightEntries,
        bytes: weightBytes,
        subtreeDepth: refDepth,
      }
    }
    case MARKER_ECMA_ARRAY: {
      requireBytes(state, 4)
      state.offset += 4
      const target: Record<string, Amf0Value> = Object.create(null) as Record<string, Amf0Value>
      const refIndex = registerRef(state, target)
      const sub = readObjectEntries(state, target, depth)
      const nodes = 1 + sub.nodes
      const entries = sub.entries
      const bytes = sub.bytes
      state.refFinished[refIndex] = true
      state.refWeightNodes[refIndex] = nodes
      state.refWeightEntries[refIndex] = entries
      state.refWeightBytes[refIndex] = bytes
      state.refSubtreeDepth[refIndex] = sub.subtreeDepth
      return { value: target, nodes, entries, bytes, subtreeDepth: sub.subtreeDepth }
    }
    case MARKER_STRICT_ARRAY: {
      requireBytes(state, 4)
      const length = state.buffer.readUInt32BE(state.offset)
      state.offset += 4
      chargeEntries(state, length)
      const items: Amf0Value[] = []
      const refIndex = registerRef(state, items)
      let subNodes = 0
      let subEntries = length
      let subBytes = 0
      let maxSubtreeDepth = 0
      for (let index = 0; index < length; index++) {
        const child = readAmf0Value(state, depth + 1)
        items.push(child.value)
        subNodes += child.nodes
        subEntries += child.entries
        subBytes += child.bytes
        maxSubtreeDepth = Math.max(maxSubtreeDepth, 1 + child.subtreeDepth)
      }
      const nodes = 1 + subNodes
      state.refFinished[refIndex] = true
      state.refWeightNodes[refIndex] = nodes
      state.refWeightEntries[refIndex] = subEntries
      state.refWeightBytes[refIndex] = subBytes
      state.refSubtreeDepth[refIndex] = maxSubtreeDepth
      return { value: items, nodes, entries: subEntries, bytes: subBytes, subtreeDepth: maxSubtreeDepth }
    }
    case MARKER_DATE: {
      requireBytes(state, 10)
      chargeBytes(state, 8)
      const ms = state.buffer.readDoubleBE(state.offset)
      state.offset += 10
      return { value: ms, nodes: 1, entries: 0, bytes: 8, subtreeDepth: 0 }
    }
    case MARKER_LONG_STRING:
    case MARKER_XML_DOCUMENT: {
      const { text, byteLength } = readLongString(state)
      return { value: text, nodes: 1, entries: 0, bytes: byteLength, subtreeDepth: 0 }
    }
    case MARKER_TYPED_OBJECT: {
      const className = readShortString(state)
      const target: Record<string, Amf0Value> = Object.create(null) as Record<string, Amf0Value>
      const refIndex = registerRef(state, target)
      const sub = readObjectEntries(state, target, depth)
      const nodes = 1 + sub.nodes
      const entries = sub.entries
      const bytes = className.byteLength + sub.bytes
      state.refFinished[refIndex] = true
      state.refWeightNodes[refIndex] = nodes
      state.refWeightEntries[refIndex] = entries
      state.refWeightBytes[refIndex] = bytes
      state.refSubtreeDepth[refIndex] = sub.subtreeDepth
      return { value: target, nodes, entries, bytes, subtreeDepth: sub.subtreeDepth }
    }
    default:
      throw new Error(`Unsupported AMF0 marker: 0x${marker.toString(16)}`)
  }
}
