import type { AlbumDisc } from '@common'

/** 相邻的相同标签构成一碟；顺序与已经成功解析的曲目保持一致。 */
function consecutiveDiscs<T>(
  labels: readonly T[],
  describe: (label: T, ordinal: number) => Omit<AlbumDisc, 'count'>
): AlbumDisc[] | undefined {
  const discs: AlbumDisc[] = []
  labels.forEach((label, index) => {
    if (index > 0 && labels[index - 1] === label) discs[discs.length - 1].count++
    else discs.push({ ...describe(label, discs.length + 1), count: 1 })
  })
  return discs.length > 1 ? discs : undefined
}

export function buildWyAlbumDiscs(tags: readonly string[]): AlbumDisc[] | undefined {
  return consecutiveDiscs(tags, (tag, ordinal) => {
    const text = tag.trim()
    const match = /^(\d+)\s*(.*)$/.exec(text)
    const parsed = Number(match?.[1])
    const no = Number.isSafeInteger(parsed) && parsed > 0 ? parsed : ordinal
    const name = match ? match[2].trim() : text.toLowerCase() === 'null' ? '' : text
    return { no, name: name || 'CD' + no }
  })
}

export function buildQqAlbumDiscs(
  indices: readonly unknown[],
  nameMap: unknown,
  newStyle: unknown
): AlbumDisc[] | undefined {
  const numbers = indices.map((value) => {
    const index = typeof value === 'number' || typeof value === 'string' ? Number(value) : 0
    return Number.isSafeInteger(index + 1) && index >= 0 ? index + 1 : 1
  })
  const names =
    (newStyle === 1 || newStyle === '1') && nameMap && typeof nameMap === 'object'
      ? (nameMap as Record<string, unknown>)
      : null
  return consecutiveDiscs(numbers, (no) => {
    const name = names?.[String(no)]
    return { no, name: (typeof name === 'string' && name.trim()) || 'CD' + no }
  })
}

/** 后端显式返回的碟计数必须能完整覆盖专辑，不能给曲目猜测碟号。 */
export function readAlbumDiscs(value: unknown, trackCount: number): AlbumDisc[] | undefined {
  if (!Array.isArray(value) || value.length < 2) return undefined
  const discs: AlbumDisc[] = []
  let sum = 0
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') return undefined
    const { no, name, count } = entry as Partial<AlbumDisc>
    if (typeof no !== 'number' || !Number.isSafeInteger(no) || no < 1) return undefined
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1) return undefined
    sum += count
    if (sum > trackCount) return undefined
    discs.push({ no, count, name: typeof name === 'string' ? name.trim() : undefined })
  }
  return sum === trackCount ? discs : undefined
}
