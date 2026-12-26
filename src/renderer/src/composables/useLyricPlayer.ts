import { onUnmounted, shallowRef, type ShallowRef } from 'vue'
import { Lyric, ParserPipeline } from 'music-lyric-kit'
import { BaseLyricPlayer, DomLyricPlayer, DomLyricPlayerConfig } from 'music-lyric-player'
import { realignByIndex } from './lyricAlign'
import { parseItunesTtml } from './parseItunesTtml'
import { cleanLyricTracks } from './lyricRules'
import {
  attachWordRomans,
  hasSyllableTags,
  reconstructWordDurations,
  stripSyllableTags
} from './attachWordRomans'

/**
 * 封装 music-lyric-player 的逐字歌词引擎（对齐上游 playground core/parser.ts + usePlayer.ts）。
 * - 主歌词/翻译/音译一并喂 ParserPipeline 的 content.{original,translate,roman}，由 kit 按时间对齐。
 * - roman 若带逐字时间标签：行级先 strip 再喂 kit；解析后再用原轨挂 word.annotation.romans。
 * - parse() 后链式执行 kit 的 transform 插件，得到富模型再 base.updateLyric 渲染。
 * - dom 前景改白色系（Apple Music 招牌），driver=animation 自走逐字擦除。
 * - 翻译/音译用更小字号 + 更低不透明度，与主词分层，避免糊成一团。
 */
export function useLyricPlayer(): {
  element: ShallowRef<HTMLElement>
  loadLyric: (
    original: string,
    translate?: string,
    roman?: string,
    musicInfo?: { name?: string; singer?: string[] },
    ttml?: string
  ) => Promise<boolean>
  clear: () => void
  play: (ms?: number) => void
  pause: () => void
  seekMs: (ms: number) => void
  /**
   * 订阅歌词行点击。回调收到的是「该行在宿主播放器时间轴上的起始毫秒」——
   * 已经过 convertContentTime 把歌词偏移（全局 + meta + 临时）折回音频时钟，
   * 宿主可以直接拿去 seek，不需要自己知道偏移存在。
   * 返回取消订阅函数。
   */
  onLineClick: (handler: (ms: number) => void) => () => void
  setColors: (normal: string, active: string) => void
  setFontFamily: (font: string) => void
  setPresentation: (opts: {
    fontSize: number
    gap: number
    align: 'left' | 'center' | 'right'
    scrollAlign: 'top' | 'center'
    delayScroll: boolean
    zoomActive: boolean
    motion: boolean
  }) => void
  setAnnotationVisible: (opts: { translation?: boolean; romanization?: boolean }) => void
  /** 宿主从 hidden→可见后调用，强制按真实尺寸重排（避免行高测成 0 叠在一起） */
  relayout: () => void
  /** 歌词引擎当前是否在推进播放（与宿主音频播放状态解耦；桌面歌词据此判断是否需重新 play） */
  playing: ShallowRef<boolean>
  hasTtmlTranslation: ShallowRef<boolean>
} {
  const base = new BaseLyricPlayer()
  const dom = new DomLyricPlayer(base)

  base.config.merge({ driver: 'animation' })

  // 主词 → 翻译 → 音译；逐字音译挂在每个字下方（字距靠 CSS 不让拼音撑宽）
  dom.config.merge({
    layout: {
      gap: 36,
      align: 'left'
    },
    effect: {
      // The layout clears the filter on active rows and while scrolling.
      blur: { enabled: true, min: 0.8, max: 2.4 }
    },
    line: {
      normal: {
        // 默认 [roman, main, translate] → 主词→翻译→行级音译（无逐字数据时回退）
        sort: [
          DomLyricPlayerConfig.Line.Normal.LineSlot.Main,
          DomLyricPlayerConfig.Line.Normal.LineSlot.AnnotationTranslate,
          DomLyricPlayerConfig.Line.Normal.LineSlot.AnnotationRoman
        ],
        base: {
          font: { size: 28, weight: 600 }
        },
        annotation: {
          visible: true,
          base: {
            font: { size: '0.52em', weight: 400 },
            style: {
              normal: { opacity: 0.42 },
              active: { opacity: 0.62 },
              played: { opacity: 0.32 }
            }
          },
          translate: { visible: true },
          roman: { visible: true }
        },
        main: {
          syllable: {
            // 汉字在上、逐字音译在下
            sort: [
              DomLyricPlayerConfig.Line.Normal.Syllable.WordSlot.Word,
              DomLyricPlayerConfig.Line.Normal.Syllable.WordSlot.AnnotationRoman,
              DomLyricPlayerConfig.Line.Normal.Syllable.WordSlot.AnnotationRuby
            ],
            annotation: {
              // 字与字之间留一点拼音间隙，避免相邻音节的音译撞成连体（"sisoengong"）
              gap: 4,
              roman: {
                // 逐字音译字号直接决定字距：cell 宽取 max(汉字, 拼音)，拼音一比汉字宽
                // 就把汉字撑开。0.45em 时常见 3~4 字母音节恰好不超过一个汉字宽。
                visible: true,
                font: { size: '0.45em', weight: 400 }
              }
            }
          }
        }
      }
    }
  })

  function setColors(normal: string, active: string): void {
    // 注解与主词同色相，靠 opacity 分层，避免和主词糊成一块
    dom.config.merge({
      line: {
        normal: {
          base: {
            style: {
              normal: { color: normal },
              active: { color: active },
              played: { color: normal }
            }
          },
          annotation: {
            base: {
              style: {
                normal: { color: normal, opacity: 0.42 },
              active: { color: normal, opacity: 0.62 },
                played: { color: normal, opacity: 0.32 }
              }
            }
          }
        },
        interlude: {
          style: {
            normal: { color: normal },
            active: { color: active }
          }
        }
      }
    })
  }
  // 默认 Apple Music 白色系（主窗口全屏播放器用）
  setColors('#ffffff', '#ffffff')

  /** 设歌词字体（空=跟随宿主字体）。写入引擎基础字体配置，让主词、翻译和音译的变量链一起更新。 */
  function setFontFamily(font: string): void {
    const family = font ? `"${font.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"` : 'inherit'
    dom.config.merge({
      line: {
        normal: {
          base: { font: { family } }
        }
      }
    })
  }

  /** 桌面歌词窗口使用自己的排版，继续复用逐字动画驱动。 */
  function setPresentation(opts: {
    fontSize: number
    gap: number
    align: 'left' | 'center' | 'right'
    scrollAlign: 'top' | 'center'
    delayScroll: boolean
    zoomActive: boolean
    motion: boolean
  }): void {
    dom.config.merge({
      container: {
        padding: '0px 20px',
        fade: {
          top: opts.scrollAlign === 'top' ? '9%' : '15%',
          bottom: '17%'
        }
      },
      layout: {
        align: opts.align,
        gap: Math.max(0, opts.gap)
      },
      effect: {
        focusRange: 1.45,
        peripheralOpacity: 0.32,
        blur: { enabled: true, min: 0.3, max: 3.6 },
        scale: {
          enabled: opts.zoomActive,
          min: 0.92,
          max: 1.08
        }
      },
      scroll: {
        anchor: opts.scrollAlign === 'top' ? 24 : 50,
        anchorMainText: opts.scrollAlign === 'center',
        animation: {
          mode: DomLyricPlayerConfig.Scroll.Animation.Mode.Smooth,
          duration: opts.motion ? (opts.delayScroll ? 520 : 360) : 0,
          easing: 'cubic-bezier(0.2, 0.75, 0.26, 1)',
          smooth: { delay: opts.motion && opts.delayScroll ? 40 : 0 }
        }
      },
      line: {
        normal: {
          base: {
            font: { size: Math.max(10, Math.min(80, Math.round(opts.fontSize))) },
            style: {
              normal: { opacity: 0.88 },
              played: { opacity: 0.8 }
            }
          },
          annotation: { base: { style: { active: { opacity: 0.74 } } } }
        }
      }
    })
  }

  function setAnnotationVisible(opts: { translation?: boolean; romanization?: boolean }): void {
    const patch: Record<string, unknown> = {}
    if (opts.translation !== undefined) {
      patch.translate = { visible: opts.translation }
    }
    if (opts.romanization !== undefined) {
      patch.roman = { visible: opts.romanization }
    }
    if (!Object.keys(patch).length) return
    // 行级翻译/音译 + 逐字音译同步（有逐字数据时引擎会隐藏行级音译行）
    dom.config.merge({
      line: {
        normal: {
          annotation: patch,
          main: {
            syllable: {
              annotation: {
                roman: opts.romanization !== undefined ? { visible: opts.romanization } : undefined
              }
            }
          }
        }
      }
    })
  }

  const element = shallowRef<HTMLElement>(dom.element)

  /**
   * 歌词引擎真实播放状态，而非宿主音频状态。
   * 引擎 `updateLyric()` 内部会 `pause()`、`seekMs` = play+pause，最终都回到暂停；
   * 只有 `play()` 会推进。桌面歌词用它判断「歌词是否真的在走」——比依赖宿主推送的
   * playing 可靠：歌词异步拉取期间的中间态（hasLyric=false 但 playing=true）不会误判。
   */
  const playing = shallowRef(false)
  const hasTtmlTranslation = shallowRef(false)
  const onEnginePlay = (): void => {
    playing.value = true
  }
  const onEnginePause = (): void => {
    playing.value = false
  }
  base.event.add('play', onEnginePlay)
  base.event.add('pause', onEnginePause)

  function clear(): void {
    hasTtmlTranslation.value = false
    base.updateLyric(Lyric.Parsed.makeParsedInfo())
  }

  function relayout(): void {
    dom.refreshLayout()
  }

  /**
   * 优先渲染原始 TTML，必要时解析增强 LRC（主 + 翻译 + 音译）。
   * @param roman 行级或逐字音译；若含时间标签会自动拆成行级 + 逐字挂接
   */
  async function loadLyric(
    original: string,
    translate = '',
    roman = '',
    musicInfo?: { name?: string; singer?: string[] },
    ttml = ''
  ): Promise<boolean> {
    hasTtmlTranslation.value = false
    if (ttml.trim()) {
      const result = parseItunesTtml(ttml, musicInfo)
      if (result) {
        hasTtmlTranslation.value = result.lines.some(
          (line) =>
            Lyric.Parsed.isParsedLineNormal(line) && !!Lyric.Parsed.getParsedLineTranslation(line)
        )
        base.updateLyric(result)
        return true
      }
    }
    if (!original.trim()) {
      clear()
      return false
    }
    try {
      // 规则驱动的净化（上游 /app/lyricRules 同口径）：Rust 主算、TS 回退。
      // 主歌词轨只清噪声行（制作信息保留给 kit 的 ExtractCreator 插件）；副轨额外清制作信息与占位行。
      const cleaned = await cleanLyricTracks(original, translate, roman)
      const cleanedOriginal = cleaned.original
      const cleanedTranslate = cleaned.translate
      const cleanedRoman = cleaned.roman

      // 翻译/音译按行索引重对齐到主轨时间戳，规避 kit 0 容差精确匹配导致的整行漏配
      const alignedTranslate = cleanedTranslate
        ? realignByIndex(cleanedOriginal, cleanedTranslate)
        : ''
      const alignedRomanRaw = cleanedRoman ? realignByIndex(cleanedOriginal, cleanedRoman) : ''
      // kit LRC 对 roman 强制行级解析：必须先剥掉逐字时间标签，否则标签会原样进 content
      const syllableRoman = hasSyllableTags(alignedRomanRaw) ? alignedRomanRaw : ''
      const alignedRoman = stripSyllableTags(alignedRomanRaw)

      const pipeline = new ParserPipeline({
        content: {
          original: cleanedOriginal,
          translate: alignedTranslate,
          roman: alignedRoman
        },
        musicInfo,
        format: 'lrc'
      }).parse()
      // transform 链（顺序对齐上游 playground buildPipeline）
      pipeline.pure.clean()
      pipeline.pure.extractCreator()
      pipeline.agent.extract()
      pipeline.background.extract()
      pipeline.background.clean()
      pipeline.interlude.insert()
      pipeline.space.insert()
      pipeline.stress.mark()
      pipeline.language.infer()
      pipeline.language.calculatePercent()

      const result = pipeline.final().result
      // 绝对时间标签的词 end==start，补全时长供卡拉 OK / 重音；
      // 传原文以取行末时间标签（kit 的行 time.end 是末词 start，补不了末字）
      reconstructWordDurations(result, cleanedOriginal)
      // 逐字音译：用原轨音节对齐挂到 word.annotation.romans
      if (syllableRoman) {
        const ok = attachWordRomans(result, syllableRoman)
        if (!ok) {
          console.warn('[lyric] 逐字音译无法被解析，已回退为行级音译')
        }
      }
      // 背景人声留在 backgrounds 里交给引擎渲染行内子行（小字、按自身时间轴逐字擦除），
      // 不要拼回主词——拼接会让和声词排进主词时间轴末尾，时序全错。

      base.updateLyric(result)
      return true
    } catch (e) {
      console.error('[lyric] 解析失败', e)
      clear()
      return false
    }
  }

  function play(ms = 0): void {
    base.play(ms)
  }
  function pause(): void {
    base.pause()
  }
  function seekMs(ms: number): void {
    base.play(ms)
    base.pause()
  }

  /**
   * 歌词行点击 → 该行起始时间（宿主音频时钟，毫秒）。
   *
   * 两处折算不能省：
   * 1. getParsedLineTime 取的是行的 time.start，即「行开始时间戳」。间奏行
   *    （interlude）同样有 time，取到的也是它自己的起点，因此前奏/间奏点了也能跳。
   * 2. convertContentTime 把歌词时间换回播放时钟（减去 offset）。歌词偏移非 0 时
   *    直接拿 time.start 去 seek，会连偏移量一起跳错。
   *
   * time=0 的前奏行不做任何特殊处理：0 是合法起点，正常跳到曲首。
   * 这里用 `?? 0` 而不是「无 time 就忽略」，是因为 time 缺失只会出现在解析异常的
   * 行上，跳到 0 比点了没反应更符合预期。
   */
  function onLineClick(handler: (ms: number) => void): () => void {
    const listener = (line: Lyric.Parsed.ParsedLine): void => {
      const start = Lyric.Parsed.getParsedLineTime(line)?.start ?? 0
      handler(Math.max(0, base.convertContentTime(start)))
    }
    dom.event.add('lineClick', listener)
    return () => dom.event.remove('lineClick', listener)
  }

  onUnmounted(() => {
    base.event.remove('play', onEnginePlay)
    base.event.remove('pause', onEnginePause)
    dom.destroy()
  })

  return {
    element,
    loadLyric,
    clear,
    play,
    pause,
    seekMs,
    onLineClick,
    setColors,
    setFontFamily,
    setPresentation,
    setAnnotationVisible,
    relayout,
    hasTtmlTranslation,
    playing
  }
}
