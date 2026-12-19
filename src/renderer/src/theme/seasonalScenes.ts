// Percentage coordinates keep the scene readable both in the window and in the theme card.
const scenes: Record<string, Record<string, string>> = {
  aurora_spring: {
    '--seasonal-light': `
      radial-gradient(ellipse 65% 54% at 11% 20%, #fac9d9d9, transparent 79%),
      radial-gradient(ellipse 72% 64% at 92% 15%, #e0edcbc2, transparent 83%)`,
    '--seasonal-landscape': `
      radial-gradient(ellipse 80% 76% at 80% 100%, #fbe9ddd9, transparent 85%)`,
    '--seasonal-flow-a': `
      radial-gradient(ellipse 58% 48% at 50% 49%, #f8b8d0e6, #f7cadcbb 37%, transparent 83%)`,
    '--seasonal-flow-b': `
      radial-gradient(ellipse 58% 47% at 50% 51%, #d0e9bce6, #e4efcda8 38%, transparent 85%)`,
    '--seasonal-flow-c': `
      radial-gradient(ellipse 56% 47% at 50% 50%, #f6d3b7d6, #fbe3ccc2 37%, transparent 84%)`
  },
  aurora_summer: {
    // Reflected lake light follows a shallow S across the water.
    '--seasonal-light': `
      radial-gradient(ellipse 96% 54% at 17% 13%, #f8fff8c4 0%, #c1eee5a6 37%, transparent 69%),
      radial-gradient(ellipse 100% 38% at 105% 46%, transparent 44%, #effff3de 49%, #b7f4dba6 54%, transparent 69%),
      radial-gradient(ellipse 86% 30% at 14% 93%, transparent 52%, #8cd8d0b5 58%, #baf0d9c2 65%, transparent 76%)`,
    '--seasonal-flow-a': `
      radial-gradient(ellipse 59% 46% at 50% 50%, #c0efe4e8, #75c7c5be 38%, transparent 83%)`,
    '--seasonal-flow-b': `
      radial-gradient(ellipse 57% 48% at 50% 50%, #d3edbfe0, #a5d7a7b8 39%, transparent 85%)`,
    '--seasonal-flow-c': `
      radial-gradient(ellipse 57% 47% at 50% 50%, #edfff3ed, #b7dfdec7 32%, transparent 84%)`,
    '--seasonal-landscape': `
      radial-gradient(ellipse 35% 3% at 48% 62%, #f1ffef9c, transparent),
      radial-gradient(ellipse 23% 2% at 70% 71%, #e1f8dfaa, transparent),
      radial-gradient(ellipse 33% 4% at 33% 86%, #67aaa595, transparent),
      radial-gradient(ellipse 68% 65% at 88% 124%, #73b694ba, transparent 88%)`
  },
  aurora_autumn: {
    // Warm paper under the moving maple red, peach and amber light.
    '--seasonal-light': `
      radial-gradient(ellipse 81% 35% at 17% 18%, #fff5d7eb, #ffd39ca6 38%, transparent 85%),
      radial-gradient(ellipse 108% 55% at 45% -19%, transparent 41%, #ffe4b6bf 47%, #f9bb8a84 53%, transparent 70%),
      radial-gradient(ellipse 81% 36% at 35% 52%, #d56b4e9c 4%, #df885c75 36%, transparent 87%)`,
    '--seasonal-flow-a': `
      radial-gradient(ellipse 57% 48% at 50% 50%, #f3b390e0, #d47656ad 41%, transparent 84%)`,
    '--seasonal-flow-b': `
      radial-gradient(ellipse 58% 47% at 50% 50%, #fbe1ade4, #edb77fac 42%, transparent 85%)`,
    '--seasonal-flow-c': `
      radial-gradient(ellipse 57% 48% at 50% 50%, #ea976fae, #d8786b90 39%, transparent 85%)`,
    '--seasonal-landscape': `
      radial-gradient(ellipse 78% 67% at 6% 31%, #b3483d9e, #cd69504d 44%, transparent 80%),
      radial-gradient(ellipse 97% 76% at 84% 112%, #f6d6c6e0, #f3c8b69c 48%, transparent 88%)`
  },
  aurora_winter: {
    // Blue-green curtains carry a narrow, muted amethyst current.
    '--seasonal-light': `
      radial-gradient(ellipse 40% 112% at 56% -24%, transparent 35%, #e4dff29c 45%, #b8acd968 53%, transparent 73%),
      radial-gradient(ellipse 55% 135% at 105% -10%, transparent 33%, #defff5cb 44%, #8ce4d68f 51%, transparent 68%),
      radial-gradient(ellipse 51% 113% at 83% -45%, transparent 32%, #a8eee292 47%, #92c5e374 60%, transparent 82%),
      radial-gradient(ellipse 78% 82% at 11% 13%, #d3ecf8ce, #b0d7ef52 58%, transparent 72%)`,
    '--seasonal-flow-a': `
      radial-gradient(ellipse 58% 49% at 50% 50%, #dcd7f0ec, #a79cd3b9 39%, transparent 84%)`,
    '--seasonal-flow-b': `
      radial-gradient(ellipse 57% 48% at 50% 50%, #d5fff1ef, #82d8cbbb 40%, transparent 84%)`,
    '--seasonal-flow-c': `
      radial-gradient(ellipse 57% 47% at 50% 50%, #c9e5f7ec, #8eb9e1b8 39%, transparent 84%)`,
    '--seasonal-landscape': `
      radial-gradient(ellipse 79% 65% at 52% 119%, #fbfefff5 12%, #eef7fae0 40%, transparent 93%),
      radial-gradient(ellipse 67% 54% at 89% 72%, #b6d5eb81 9%, transparent 84%),
      radial-gradient(ellipse 58% 83% at 2% 20%, #aac1e5b0 5%, #c0bee775 40%, transparent 83%)`
  }
}

export function seasonalSceneStyles(themeId: string): Record<string, string> | undefined {
  return Object.hasOwn(scenes, themeId) ? scenes[themeId] : undefined
}
