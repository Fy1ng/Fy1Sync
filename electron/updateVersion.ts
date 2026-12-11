export type ParsedVersion = { numbers: number[]; prerelease: string[] }

export function parseAppVersion(value: unknown): ParsedVersion | null {
  if (typeof value !== 'string' || value.length > 128) return null
  const match = /^v?(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(value)
  if (!match) return null
  const prerelease = match[4]?.split('.') ?? []
  if (prerelease.some(item => /^0[0-9]+$/.test(item))) return null
  return { numbers: [Number(match[1]), Number(match[2]), Number(match[3])], prerelease }
}

/** SemVer precedence, including numeric prerelease identifiers and ignored build metadata. */
export function compareAppVersions(left: string, right: string): -1 | 0 | 1 {
  const a = parseAppVersion(left), b = parseAppVersion(right)
  if (!a || !b) throw new Error('应用版本号无效')
  for (let index = 0; index < 3; index++) if (a.numbers[index] !== b.numbers[index]) return a.numbers[index]! < b.numbers[index]! ? -1 : 1
  if (!a.prerelease.length || !b.prerelease.length) return a.prerelease.length === b.prerelease.length ? 0 : a.prerelease.length ? -1 : 1
  for (let index = 0; index < Math.max(a.prerelease.length, b.prerelease.length); index++) {
    const x = a.prerelease[index], y = b.prerelease[index]
    if (x === y) continue
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1
    const numericX = /^[0-9]+$/.test(x), numericY = /^[0-9]+$/.test(y)
    if (numericX !== numericY) return numericX ? -1 : 1
    if (numericX && x.length !== y.length) return x.length < y.length ? -1 : 1
    return x < y ? -1 : 1
  }
  return 0
}

export function isUpdateVersion(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 128 || !/^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(value)) return false
  try { compareAppVersions(value, value); return true } catch { return false }
}
