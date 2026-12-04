import { Lyric, ParserPipeline } from 'music-lyric-kit'

export function parseItunesTtml(
  ttml: string,
  musicInfo?: { name?: string; singer?: string[] }
): Lyric.Parsed.Info | null {
  try {
    const pipeline = new ParserPipeline({
      content: { original: ttml, translate: '', roman: '' },
      musicInfo,
      format: 'ttml-itunes'
    }).parse()

    pipeline.pure.clean()
    pipeline.background.clean()
    pipeline.interlude.insert()
    pipeline.space.insert()
    pipeline.stress.mark()
    pipeline.language.infer()
    pipeline.language.calculatePercent()

    const { result } = pipeline.final()
    return result.lines.some((line) => Lyric.Parsed.isParsedLineNormal(line)) ? result : null
  } catch {
    return null
  }
}
