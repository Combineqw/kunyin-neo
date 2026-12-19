import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { register } from 'node:module'

register('./playlist-replacement-test-loader.mjs', import.meta.url)

const userData = await mkdtemp(join(tmpdir(), 'kunyin-playlist-replacement-'))
process.env.KUNYIN_TEST_USER_DATA = userData
await mkdir(join(userData, 'data'))

const library = await import('../src/main/store/library.ts')
const { closeDb } = await import('../src/main/store/db.ts')

const item = (id, title = `Track ${id}`) => ({
  type: 'wy',
  id,
  title,
  artist: 'Test Artist',
  album: 'Test Album',
  cover: '',
  duration: 180_000,
  qualities: { '128k': { id: '128k', name: '128K', filesize: 0 } }
})

try {
  library.initLibrary()
  const playlistId = library.createPlaylist('Replacement test')
  const first = item(11)
  const original = item(12)
  const existing = item(13)
  const replacement = { ...item(22), type: 'qs', trackId: 'qs-22' }
  library.addToPlaylistBatch(playlistId, [first, original, existing])

  assert.deepEqual(library.replacePlaylistTrack(playlistId, original, replacement), {
    status: 'replaced'
  })
  assert.deepEqual(
    library.queryPlaylistSongs(playlistId).map(({ id, type }) => `${type}:${id}`),
    ['wy:11', 'qs:22', 'wy:13']
  )

  assert.deepEqual(library.replacePlaylistTrack(playlistId, first, existing), {
    status: 'duplicate'
  })
  assert.deepEqual(
    library.queryPlaylistSongs(playlistId).map(({ id, type }) => `${type}:${id}`),
    ['wy:11', 'qs:22', 'wy:13']
  )

  assert.deepEqual(library.replacePlaylistTrack(playlistId, item(99), replacement), {
    status: 'missing'
  })
  assert.deepEqual(library.replacePlaylistTrack(999999, item(99), replacement), {
    status: 'missing'
  })

  library.addFavorite(first)
  const favorites = library.getPlaylists().find((playlist) => playlist.systemKind === 'favorites')
  assert.ok(favorites)
  assert.deepEqual(library.replacePlaylistTrack(favorites.id, first, replacement), {
    status: 'replaced'
  })
  assert.equal(library.isFavorite(first), false)
  assert.equal(library.isFavorite(replacement), true)
  console.log('Playlist track replacement tests passed.')
} finally {
  closeDb()
  await rm(userData, { recursive: true, force: true })
}
