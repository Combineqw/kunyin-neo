<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import type { AppSettings } from '@common'
import { seasonalSceneStyles } from '../theme/seasonalScenes'
import { getSeasonalAuroraThemeId, SEASONAL_AURORA_AUTO_ID } from '../theme/seasons'

const props = defineProps<{
  floating?: boolean
  staticScene?: boolean
  paused?: boolean
  fps?: number | null
  appearance?: Pick<AppSettings['appearance'], 'themeId' | 'lightThemeId' | 'darkThemeId'>
}>()

const darkQuery = props.floating ? window.matchMedia('(prefers-color-scheme: dark)') : undefined
const dark = ref(darkQuery?.matches ?? false)
function syncScheme(): void {
  dark.value = darkQuery?.matches ?? false
}
onMounted(() => darkQuery?.addEventListener('change', syncScheme))
onUnmounted(() => darkQuery?.removeEventListener('change', syncScheme))

const surfaceStyle = computed(() => {
  const appearance = props.appearance
  let id = appearance?.themeId
  if (id === 'auto') id = dark.value ? appearance?.darkThemeId : appearance?.lightThemeId
  if (id === SEASONAL_AURORA_AUTO_ID) id = getSeasonalAuroraThemeId()
  return {
    ...(id ? seasonalSceneStyles(id) : undefined),
    ...(props.fps && props.fps > 0 ? { '--aurora-fps': String(props.fps) } : undefined)
  }
})
</script>

<template>
  <div
    class="seasonal-aurora"
    :class="{ 'floating-aurora': floating, 'aurora-static': staticScene, 'aurora-paused': paused }"
    :style="surfaceStyle"
    aria-hidden="true"
  >
    <div class="seasonal-aurora-rest" />
    <div class="seasonal-aurora-track current-a">
      <div class="seasonal-aurora-current" />
    </div>
    <div class="seasonal-aurora-track current-b">
      <div class="seasonal-aurora-current" />
    </div>
    <div class="seasonal-aurora-track current-c">
      <div class="seasonal-aurora-current" />
    </div>
  </div>
</template>

<style scoped>
.seasonal-aurora {
  position: absolute;
  inset: 0;
  overflow: hidden;
  pointer-events: none;
  --aurora-cycle: var(--anim-dur-aurora-flow, 4s);
}

.floating-aurora {
  z-index: -1;
  opacity: var(--floating-aurora-opacity, 0.5);
  --aurora-pigment: var(--floating-aurora-pigment, var(--floating-aurora-primary, #477c8d));
  --aurora-highlight: var(--floating-aurora-highlight, var(--floating-aurora-glow, #83ceb4));
  --seasonal-light: radial-gradient(
    ellipse 76% 104% at 15% 95%,
    color-mix(in srgb, var(--aurora-highlight) 34%, transparent),
    transparent 78%
  );
  --seasonal-landscape: none;
  --seasonal-flow-a: radial-gradient(
    ellipse 62% 64% at 50% 50%,
    var(--aurora-highlight),
    transparent 84%
  );
  --seasonal-flow-b: radial-gradient(
    ellipse 70% 60% at 50% 50%,
    var(--aurora-pigment),
    transparent 86%
  );
  --seasonal-flow-c: radial-gradient(
    ellipse 46% 66% at 50% 50%,
    color-mix(in srgb, var(--aurora-highlight) 65%, #c3c7ff),
    transparent 82%
  );
}

.seasonal-aurora-rest,
.seasonal-aurora-track,
.seasonal-aurora-current {
  position: absolute;
}
.seasonal-aurora-rest {
  inset: 0;
  background-image: var(--seasonal-light), var(--seasonal-landscape);
  opacity: 0.42;
}
.seasonal-aurora-track {
  --drift-ease: cubic-bezier(0.46, 0, 0.54, 1);
  --drift-x-timing: steps(
    max(1, round(down, calc(var(--drift-x-duration) / 1s * var(--aurora-fps)), 1))
  );
  inset: -4%;
  animation: seasonal-drift-x var(--drift-x-duration) var(--drift-x-timing, var(--drift-ease))
    var(--drift-x-delay) infinite alternate;
}
.seasonal-aurora-current {
  --drift-y-timing: steps(
    max(1, round(down, calc(var(--drift-y-duration) / 1s * var(--aurora-fps)), 1))
  );
  inset: 0;
  opacity: 0;
  background-image: var(--drift-color);
  animation: seasonal-drift-y var(--drift-y-duration) var(--drift-y-timing, var(--drift-ease))
    var(--drift-y-delay) infinite alternate;
}
/* Independent periods and phases keep turns on the two axes from lining up. */
.current-a {
  --drift-color: var(--seasonal-flow-a);
  --drift-x-duration: calc(var(--aurora-cycle) * 1.25);
  --drift-y-duration: calc(var(--aurora-cycle) * 1.625);
  --drift-x-delay: calc(var(--aurora-cycle) * -0.45);
  --drift-y-delay: calc(var(--aurora-cycle) * -0.5);
  --drift-left: -36%;
  --drift-right: 39%;
  --drift-y-start: translateY(-39%) rotate(-16deg) scale(1.18, 0.78);
  --drift-y-end: translateY(36%) rotate(-4deg) scale(0.96, 1.06);
  --drift-opacity-start: 0.64;
  --drift-opacity-end: 0.88;
}
.current-b {
  --drift-color: var(--seasonal-flow-b);
  --drift-x-duration: calc(var(--aurora-cycle) * 1.625);
  --drift-y-duration: calc(var(--aurora-cycle) * 2.125);
  --drift-x-delay: calc(var(--aurora-cycle) * -0.75);
  --drift-y-delay: calc(var(--aurora-cycle) * -0.6);
  --drift-left: -39%;
  --drift-right: 33%;
  --drift-y-start: translateY(37%) rotate(13deg) scale(0.92, 1.04);
  --drift-y-end: translateY(-35%) rotate(3deg) scale(1.22, 0.76);
  --drift-opacity-start: 0.86;
  --drift-opacity-end: 0.56;
}
.current-c {
  --drift-color: var(--seasonal-flow-c);
  --drift-x-duration: calc(var(--aurora-cycle) * 2.125);
  --drift-y-duration: calc(var(--aurora-cycle) * 1.375);
  --drift-x-delay: calc(var(--aurora-cycle) * -1.55);
  --drift-y-delay: calc(var(--aurora-cycle) * -1.25);
  --drift-left: -31%;
  --drift-right: 41%;
  --drift-y-start: translateY(-33%) rotate(-6deg) scale(1.2, 0.76);
  --drift-y-end: translateY(41%) rotate(12deg) scale(1, 1.02);
  --drift-opacity-start: 0.57;
  --drift-opacity-end: 0.83;
}
@keyframes seasonal-drift-x {
  from {
    transform: translateX(var(--drift-left));
  }
  to {
    transform: translateX(var(--drift-right));
  }
}
@keyframes seasonal-drift-y {
  from {
    transform: var(--drift-y-start);
    opacity: var(--drift-opacity-start);
  }
  to {
    transform: var(--drift-y-end);
    opacity: var(--drift-opacity-end);
  }
}

html.window-hidden .seasonal-aurora-track,
html.window-hidden .seasonal-aurora-current,
.aurora-paused .seasonal-aurora-track,
.aurora-paused .seasonal-aurora-current {
  animation-play-state: paused;
}

html.static-aurora .seasonal-aurora-track,
html.static-aurora .seasonal-aurora-current,
html.disable-animation .seasonal-aurora-track,
html.disable-animation .seasonal-aurora-current,
.aurora-static .seasonal-aurora-track,
.aurora-static .seasonal-aurora-current {
  animation: none;
}

html:is(.static-aurora, .disable-animation) .seasonal-aurora-rest,
.aurora-static .seasonal-aurora-rest {
  opacity: 0.86;
}

@media (prefers-reduced-motion: reduce) {
  .seasonal-aurora-track,
  .seasonal-aurora-current {
    animation: none;
  }
  .seasonal-aurora-rest {
    opacity: 0.86;
  }
}

@media (prefers-reduced-transparency: reduce) {
  .floating-aurora {
    display: none;
  }
}
</style>
