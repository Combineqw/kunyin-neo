import ToSimplified from 'opencc-js/t2cn'
import ToTraditional from 'opencc-js/cn2t'

type Convert = (value: string) => string

const converters: Partial<Record<'hkToCn' | 'twToCn' | 'cnToHk' | 'cnToTw' | 'cnToTwp', Convert>> =
  {}

export function simplifyChinese(value: string): string {
  if (!/\p{Script=Han}/u.test(value)) return value
  const convert = (converters.hkToCn ??= ToSimplified.Converter({ from: 'hk', to: 'cn' }))
  return convert(value)
}

/** Preserve the original query and offer distinct catalog spellings only. */
export function regionalSearchVariants(keyword: string): string[] {
  const original = keyword.trim()
  if (!original) return []
  if (!/\p{Script=Han}/u.test(original)) return [original]
  const simplified = simplifyChinese(original)
  // The result matcher normalizes script without substituting regional vocabulary.
  // Query generation can also try Taiwan's phrase dictionary.
  const twToCn = (converters.twToCn ??= ToSimplified.Converter({ from: 'twp', to: 'cn' }))
  const cnToHk = (converters.cnToHk ??= ToTraditional.Converter({ from: 'cn', to: 'hk' }))
  const cnToTw = (converters.cnToTw ??= ToTraditional.Converter({ from: 'cn', to: 'tw' }))
  const cnToTwp = (converters.cnToTwp ??= ToTraditional.Converter({ from: 'cn', to: 'twp' }))
  return [
    ...new Set([
      original,
      simplified,
      cnToHk(simplified),
      cnToTw(simplified),
      twToCn(original),
      cnToTwp(simplified)
    ])
  ]
}

export async function searchWithRegionalFallback<
  Result extends { result: unknown[]; hasNext: boolean }
>(
  keyword: string,
  page: number,
  search: (query: string) => Promise<Result>
): Promise<Result & { matchedKeyword?: string }> {
  const initial = await search(keyword)
  if (page !== 0 || initial.result.length || initial.hasNext) return initial

  for (const variant of regionalSearchVariants(keyword).slice(1)) {
    const alternative = await search(variant)
    if (alternative.result.length) return { ...alternative, matchedKeyword: variant }
  }
  return initial
}
