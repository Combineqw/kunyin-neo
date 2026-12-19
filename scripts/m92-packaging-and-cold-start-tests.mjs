/**
 * 打包瘦身与冷启动性能契约测试（M92）。
 *
 * 断言的都是「配置里写错一个字，安装包就白胖几十兆 / 启动白等一百毫秒」这类单测与类型检查都看不到的契约：
 *  - 构建产物目录：三处 build 必须 emptyOutDir: true，否则每轮构建都在 out/renderer/assets 里
 *    叠一份新 hash 的旧 chunk（历史实测 139 个孤儿文件 / 约 10.5 MB 全进 app.asar）；
 *  - 打包白名单：extraResources 保留许可证、汽水音源资源和主进程使用的图标；.map 不进任何平台的文件表；
 *  - 依赖分区：只在渲染层用、构建期就被 vite 内联进 bundle 的包必须留在 devDependencies；
 *  - 加载时机：electron-updater（冷启动 require 约 135 ms）与整包 opencc（1.18 MB）都不许进冷启动路径。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = process.env.M92_FIXTURE_ROOT ? path.resolve(process.env.M92_FIXTURE_ROOT) : process.cwd()
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8')

const vite = read('electron.vite.config.ts')
const builder = read('electron-builder.yml')
const pkg = JSON.parse(read('package.json'))
const kgLyric = read('src/main/providers/kg/lyric.ts')
const updater = read('src/main/modules/updater/index.ts')

let pass = 0
let fail = 0
function check(name, fn) {
  try {
    fn()
    pass += 1
    console.log('  ok   ' + name)
  } catch (error) {
    fail += 1
    console.log('  FAIL ' + name)
    console.log('       ' + (error instanceof Error ? error.message.split('\n')[0] : String(error)))
  }
}

// 按顶层字段切出 yaml 的一个块：从 `key:` 行到下一个顶格键为止。
function yamlBlock(source, key) {
  const start = source.indexOf('\n' + key + ':');
  if (start < 0) return ''
  const rest = source.slice(start + 1 + key.length + 1)
  const next = /\n[A-Za-z][A-Za-z0-9_]*:/.exec(rest)
  return next ? rest.slice(0, next.index) : rest
}

// 收集 out/renderer 里没有被任何其他文件提及的资源（构建目录的真孤儿）。
function orphanRendererAssets(outRenderer) {
  if (!fs.existsSync(path.join(outRenderer, 'index.html'))) return null
  const files = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else files.push(full)
    }
  }
  walk(outRenderer)
  const texts = files.map((file) => {
    try {
      return { file, text: fs.readFileSync(file, 'utf8') };
    } catch {
      return { file, text: '' };
    }
  })
  const orphans = [];
  for (const { file } of texts) {
    const name = path.basename(file);
    if (name.endsWith('.html')) continue;
    const mentioned = texts.some((other) => other.file !== file && other.text.includes(name));
    if (!mentioned) orphans.push({ file, bytes: fs.statSync(file).size });
  }
  return orphans;
}

// —— 1. 构建产物目录 —— //
check('three builds wipe their own output directory before writing', () => {
  const enables = (vite.match(/emptyOutDir: true/g) || []).length;
  const disables = (vite.match(/emptyOutDir: false/g) || []).length;
  assert.equal(disables, 0, 'emptyOutDir: false 会让每轮构建叠加旧 hash chunk');
  assert.equal(enables, 3, 'main / preload / renderer 三处 build 都必须显式 emptyOutDir: true');
});

check('the renderer output holds no orphan assets', () => {
  const outRenderer = path.join(root, 'out/renderer');
  const orphans = orphanRendererAssets(outRenderer);
  if (orphans === null) {
    console.log('       (skipped: out/renderer/index.html 不存在，尚未构建)');
    return;
  }
  const bytes = orphans.reduce((sum, item) => sum + item.bytes, 0);
  assert.deepEqual(
    orphans.map((item) => path.relative(outRenderer, item.file)),
    [],
    '构建目录里存在没有任何文件引用的陈旧产物，共 ' + orphans.length + ' 个 / ' + bytes + ' 字节'
  );
});

// —— 2. 打包白名单 —— //
check('extraResources ships only the icons the main process reads', () => {
  const block = yamlBlock(builder, 'extraResources');
  assert.ok(block.length > 0, 'extraResources 必须存在（主窗口与托盘图标靠它复制到 resources/assets/icons）');
  assert.ok(!block.includes('resources/autoeq'), 'autoeq 已由 src/common/domain/autoeq.ts 内联，运行期无人读取');
  const qishuiResource = /^[ \t]*- from: resources\/qishui-sign\.wasm\r?\n[ \t]+to: qishui-sign\.wasm[ \t]*$/m;
  assert.match(block, qishuiResource, '汽水音源运行时需要打包的 qishui-sign.wasm');
  const iconRules = block
    .replace(qishuiResource, '')
    .replace(/^\s*- from: resources\/licenses\r?\n[ \t]+to: licenses\s*$/m, '');
  const froms = [...iconRules.matchAll(/from: (\S+)/g)].map((match) => match[1]);
  assert.ok(froms.length > 0, 'extraResources 必须至少复制一个图标');
  for (const from of froms) {
    assert.match(from, /\.(png|ico)$/, 'extraResources 只允许逐个文件复制，目录规则会带进 20 个无人引用的图标：' + from);
  }
  const required = ['icon.png', 'icon.ico', '32x32.png', 'thumb-prev.png', 'thumb-play.png', 'thumb-pause.png', 'thumb-next.png'];
  for (const name of required) {
    assert.ok(froms.some((from) => from.endsWith('/' + name)), '主进程会读取 ' + name + '，必须随包复制');
  }
});

check('sourcemaps stay out of every platform file list', () => {
  const exclusions = builder.match(/- '!\*\*\/\*\.map'/g) || [];
  // 平台级 files 会替换顶层白名单，所以顶层 + win + mac + linux 四处都要写
  assert.equal(exclusions.length, 4, '顶层与 win/mac/linux 三个平台的文件表都必须排除 **/*.map，当前只有 ' + exclusions.length + ' 处');
});

check('vendored packages ship only the files the main process requires', () => {
  // 歌词和搜索使用 OpenCC 的 t2cn / cn2t UMD 子路径。
  // node-addon-api 是 better-sqlite3 的编译期头文件包，运行期直接加载 prebuilds/*.node。
  const required = [
    '!node_modules/opencc-js/dist/esm/**',
    '!node_modules/opencc-js/dist/esm-lib/**',
    '!node_modules/opencc-js/dist/umd/full.js',
    '!node_modules/node-addon-api/**'
  ];
  for (const rule of required) {
    const count = builder.split(rule).length - 1;
    assert.equal(count, 4, '顶层与 win/mac/linux 三个平台都要排除 ' + rule + '，当前只有 ' + count + ' 处');
  }
  for (const dictionary of ['t2cn', 'cn2t']) {
    assert.ok(!builder.includes(`!node_modules/opencc-js/dist/umd/${dictionary}.js`), `本地化运行时需要 ${dictionary}.js`);
  }
});

// —— 3. 依赖分区 —— //
check('renderer-only packages stay in devDependencies', () => {
  const rendererOnly = ['gl-matrix', '@material/material-color-utilities', 'music-lyric-model', 'lodash-es', 'qrcode'];
  for (const name of rendererOnly) {
    assert.ok(pkg.devDependencies && pkg.devDependencies[name], name + ' 必须在 devDependencies');
    assert.ok(!pkg.dependencies[name], name + ' 不能在 dependencies，否则会连同间接依赖整包进 app.asar');
  }
});

// —— 4. 冷启动路径 —— //
check('the kugou lyric chain loads only the t2cn dictionary', () => {
  assert.ok(kgLyric.includes("from 'opencc-js/t2cn'"), '酷狗歌词只需要繁→简，必须用 opencc-js/t2cn 子路径');
  assert.ok(!/from 'opencc-js'/.test(kgLyric), '整包 entry 会连带 1.18 MB 的 full.js 与 cn2t 词典');
});

check('electron-updater never loads on the cold start path', () => {
  const staticImports = updater.split('\n').filter((line) => /^\s*import\b/.test(line) && line.includes("'electron-updater'"));
  for (const line of staticImports) {
    assert.match(line, /^\s*import\s+type\b/, 'electron-updater 只能保留类型 import（运行期不加载），实际：' + line.trim());
  }
  assert.ok(/async function loadUpdater\(/.test(updater), '必须有按需加载入口 loadUpdater()');
  assert.ok(/import\('electron-updater'\)/.test(updater), 'loadUpdater() 内部必须用动态 import 拉包');
  assert.ok(/STARTUP_UPDATE_CHECK_DELAY_MS/.test(updater), '启动静默检查必须延后到首帧之后');
  assert.ok(!/const \{ autoUpdater \} = electronUpdater/.test(updater), '模块顶层不得解构 autoUpdater，否则 import 时机等同静态引入');
});

if (process.env.M92_NEGATIVE_CONTROL_CHILD === '1') {
  console.log('M92 packaging & cold start: ' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail === 0 ? 0 : 1);
}

const sources = {
  'electron.vite.config.ts': vite,
  'electron-builder.yml': builder,
  'package.json': fs.readFileSync(path.join(root, 'package.json'), 'utf8'),
  'src/main/providers/kg/lyric.ts': kgLyric,
  'src/main/modules/updater/index.ts': updater
};

function runNegativeControl(label, mutations, expectedFailure, fixtureFiles) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm92-pack-nc-'));
  try {
    for (const [rel, text] of Object.entries(fixtureFiles ?? {})) {
      const target = path.join(tempRoot, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, text);
    }
    for (const [rel, text] of Object.entries(sources)) {
      const target = path.join(tempRoot, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const mutate = mutations[rel];
      const next = mutate ? mutate(text) : text;
      if (mutate) assert.notEqual(next, text, 'negative control must change ' + rel + ': ' + label);
      fs.writeFileSync(target, next);
    }
    const child = spawnSync(process.execPath, [path.join(root, 'scripts/m92-packaging-and-cold-start-tests.mjs')], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, M92_FIXTURE_ROOT: tempRoot, M92_NEGATIVE_CONTROL_CHILD: '1' }
    });
    assert.equal(child.status, 1, 'negative control must fail the guard: ' + label + '\n' + (child.stdout || ''));
    assert.match(child.stdout, expectedFailure);
    console.log('  ok   negative control rejects ' + label);
    pass += 1;
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

runNegativeControl(
  'a renderer build that stops wiping its output directory',
  { 'electron.vite.config.ts': (source) => source.replace('emptyOutDir: true', 'emptyOutDir: false') },
  /FAIL three builds wipe their own output directory before writing/
);

runNegativeControl(
  'an extraResources rule that copies the whole icon directory',
  {
    'electron-builder.yml': (source) =>
      source.replace(
        '  - from: resources/icons/32x32.png\n    to: assets/icons/32x32.png',
        '  - from: resources/icons\n    to: assets/icons'
      )
  },
  /FAIL extraResources ships only the icons the main process reads/
);

runNegativeControl(
  'a win file list that forgets to drop sourcemaps',
  {
    'electron-builder.yml': (source) =>
      source.replace(
        "    - '!node_modules/better-sqlite3/prebuilds/{darwin,linux}-*.node'\n    - '!**/*.map'",
        "    - '!node_modules/better-sqlite3/prebuilds/{darwin,linux}-*.node'"
      )
  },
  /FAIL sourcemaps stay out of every platform file list/
);

runNegativeControl(
  'a renderer-only package moved back into dependencies',
  {
    'package.json': (source) => {
      const parsed = JSON.parse(source);
      parsed.dependencies['gl-matrix'] = parsed.devDependencies['gl-matrix'];
      delete parsed.devDependencies['gl-matrix'];
      return JSON.stringify(parsed, null, 2) + '\n';
    }
  },
  /FAIL renderer-only packages stay in devDependencies/
);

runNegativeControl(
  'a win file list that ships the whole opencc bundle',
  {
    'electron-builder.yml': (source) =>
      source.replace(
        "    - '!node_modules/opencc-js/dist/umd/full.js'\n    - '!node_modules/opencc-js/README*.md'",
        "    - '!node_modules/opencc-js/README*.md'"
      )
  },
  /FAIL vendored packages ship only the files the main process requires/
);

runNegativeControl(
  'a win file list that ships node-addon-api headers',
  {
    'electron-builder.yml': (source) =>
      source.replace(
        "    # node-addon-api 只有编译期用的 C++ 头文件，运行期不会被 require（better-sqlite3 直接加载 prebuilds/*.node）。\n    - '!node_modules/node-addon-api/**'\n",
        ''
      )
  },
  /FAIL vendored packages ship only the files the main process requires/
);

runNegativeControl(
  'a kugou lyric chain that pulls the full opencc bundle',
  { 'src/main/providers/kg/lyric.ts': (source) => source.replace("from 'opencc-js/t2cn'", "from 'opencc-js'") },
  /FAIL the kugou lyric chain loads only the t2cn dictionary/
);

runNegativeControl(
  'an updater that imports electron-updater at module scope again',
  {
    'src/main/modules/updater/index.ts': (source) =>
      source.replace(
        "import type { AppUpdater } from 'electron-updater'",
        "import electronUpdater from 'electron-updater'\nimport type { AppUpdater } from 'electron-updater'"
      )
  },
  /FAIL electron-updater never loads on the cold start path/
);

runNegativeControl(
  'a renderer output that still carries a stale chunk',
  {},
  /FAIL the renderer output holds no orphan assets/,
  {
    'out/renderer/index.html': '<script type="module" src="./assets/live.js"></script>',
    'out/renderer/assets/live.js': 'export const live = 1',
    'out/renderer/assets/stale-OLDHASH.js': 'export const stale = 1'
  }
);

console.log('M92 packaging & cold start: ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail === 0 ? 0 : 1);
