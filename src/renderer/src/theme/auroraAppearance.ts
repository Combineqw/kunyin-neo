// 按 Fluent 的材质层次组织极夜。窗框保留低彩度光场，阅读面、操作区与弹出层用稳定色阶。
const polarNight = {
  '--aurora-field': `
    radial-gradient(ellipse 70% 85% at 98% -22%, transparent 24%, #365464 45%, transparent 76%),
    radial-gradient(ellipse 46% 70% at -12% 108%, #35334c, transparent 75%)`,
  '--aurora-field-opacity': '0.55',
  '--color-app-background': '#202020',
  '--color-content-background': '#262626',
  '--color-main-background': '#262626',
  '--color-navigation-background': '#202020',
  '--color-player-background': '#2c2c2c',
  '--glass-thick-background': '#343434',
  '--glass-border': '#484848',
  '--color-border': '#484848',
  '--color-control-outline': '#757575',
  '--color-1000': '#dedede',
  '--color-850': '#cccccc',
  '--color-750': '#c4c4c4',
  '--color-650': '#b5b5b5',
  '--color-550': '#acacac',
  '--color-font-label': 'var(--color-550)',
  '--color-nav-font': 'var(--color-font-label)',
  '--color-button-font': 'var(--color-font-label)',
  '--color-fill-primary': '#91bad9',
  '--color-fill-on-primary': '#202a32',
  '--color-primary-font': 'var(--color-fill-primary)',
  '--color-primary-font-hover': '#a5c8e1',
  '--color-primary-font-active': 'var(--color-fill-primary)',
  '--color-focus-ring': 'var(--color-fill-primary)',
  '--color-primary-background': '#333333',
  '--color-primary-background-hover': '#3d3d3d',
  '--color-primary-background-active': '#454545',
  '--color-button-background': 'var(--color-primary-background)',
  '--color-button-background-hover': 'var(--color-primary-background-hover)',
  '--color-button-background-active': 'var(--color-primary-background-active)',
  '--color-button-background-selected': '#343b43',
  '--color-button-font-selected': '#ccdce8',
  '--color-badge-primary': 'var(--color-fill-primary)',
  '--color-badge-secondary': '#b4aac8'
}

export function polarNightAppearance(id: string): Record<string, string> | undefined {
  return id === 'aurora_polar_night' ? polarNight : undefined
}
