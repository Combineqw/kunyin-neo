/* eslint-disable */
/**
 * listBridge.ts 的 TS 参考回退实现（MR-04 前的合并与增量动作逻辑）。
 * 仅在原生列表计划导出不可用或 KUNYIN_LEGACY_SYNC_JS=1 时调用。
 */
import { getMusicItemStorageId } from '../../store/song-storage'
import * as store from '../../store/library'
import { songFromJson, songToJson } from './codec'
import { md5OfListData } from './crypto'

function playlists() { return store.getPlaylists() }
function isLxSyncable(p) { return !p.isSystem && (p.remoteSource == null || p.remoteSource === 'lx') }
function getZeroIdKugouHash(item) { if (!item || item.type !== 'kg' || item.id !== 0 || typeof item.hash !== 'string') return undefined; return item.hash.trim().toLowerCase() || undefined }
function getMusicItemKey(item) { if (item.type === 'qs' && item.trackId) return 'qs_' + item.trackId; if (item.type === 'kg' && item.hash) return 'kg_' + item.hash; if (item.type === 'kg' && item.lyricDownloadId) return 'kg_lyric_' + item.lyricDownloadId; return item.type + '_' + item.id }
function getSyncSongKey(item) { const hash = getZeroIdKugouHash(item); return hash ? 'kg_' + hash : getMusicItemKey(item) }
function safeParse(json) { try { return JSON.parse(json) } catch { return null } }

class LegacyOps {
applyListData(payload, removeMissing) {
    const def = Array.isArray(payload.defaultList) ? payload.defaultList : [];
    const love = Array.isArray(payload.loveList) ? payload.loveList : [];
    const user = Array.isArray(payload.userList) ? payload.userList : [];
    const trialPid = store.getTrialPlaylistId();
    if (trialPid > 0) this.replacePlaylist(trialPid, def, removeMissing);
    const favPid = store.getFavoritesPlaylistId();
    if (favPid > 0) this.replacePlaylist(favPid, love, removeMissing);
    const now = Date.now();
    const byRemoteId = /* @__PURE__ */ new Map();
    const byName = /* @__PURE__ */ new Map();
    for (const p of playlists()) {
      if (p.remoteSource === "lx" && !p.isSystem && p.remoteId) byRemoteId.set(p.remoteId, p.id);
      if (isLxSyncable(p)) byName.set(p.name, p.id);
    }
    for (const el of user) {
      if (!el || typeof el !== "object") continue;
      const remoteId = typeof el.id === "string" ? el.id : void 0;
      const name = typeof el.name === "string" ? el.name : void 0;
      if (!name) continue;
      const songsEl = Array.isArray(el.list) ? el.list : [];
      let pid = (remoteId ? byRemoteId.get(remoteId) : void 0) ?? byName.get(name);
      if (pid == null) {
        pid = store.createPlaylistDirect(name, now);
        if (remoteId) {
          store.setRemoteIdDirect(pid, "lx", remoteId);
          byRemoteId.set(remoteId, pid);
        }
        byName.set(name, pid);
      }
      if (pid <= 0) continue;
      if (remoteId && byRemoteId.get(remoteId) !== pid) {
        store.setRemoteIdDirect(pid, "lx", remoteId);
        byRemoteId.set(remoteId, pid);
      }
      this.replacePlaylist(pid, songsEl, removeMissing);
    }
    store.refreshAfterRestore();
  }
  shouldRemoveMissingOnListData() {
    return this.resolveMode() === "overwrite_remote_local";
  }
  /** Remote full-list updates carry ordering as well as membership. */
  replacePlaylist(pid, lxSongs, removeMissing) {
    const existing = /* @__PURE__ */ new Map();
    for (const { songJson } of store.queryPlaylistSongsRaw(pid)) {
      const item = safeParse(songJson);
      if (!item) continue;
      existing.set(getSyncSongKey(item), item);
    }
    const now = Date.now();
    let pos = 0;
    const seen = /* @__PURE__ */ new Set();
    const order = [];
    for (const el of lxSongs) {
      if (!el || typeof el !== "object") continue;
      const item = songFromJson(el);
      if (!item) continue;
      const key = getSyncSongKey(item);
      if (seen.has(key)) continue;
      seen.add(key);
      if (!existing.delete(key)) {
        store.addToPlaylistDirect(pid, JSON.stringify(item), now + pos, pos);
      }
      order.push({ id: getMusicItemStorageId(item), source: item.type });
      pos++;
    }
    if (removeMissing && existing.size > 0) {
      for (const item of existing.values()) {
        const song = songToJson(item);
        if (song.id == null || song.source == null) continue;
        store.removeFromPlaylistDirect(pid, getMusicItemStorageId(item), item.type);
      }
    }
    store.reorderPlaylistDirect(pid, order);
  }
  // ─── Action 处理 ───
  pickListId(data, ...keys) {
    for (const k of keys) {
      const v = data[k];
      if (v != null && (typeof v === "string" || typeof v === "number")) {
        const s = String(v);
        if (s.trim()) return s;
      }
    }
    return null;
  }
  resolveFromData(data) {
    const raw = this.pickListId(data, "id", "listId");
    return raw ? this.resolvePlaylistId(raw) : 0;
  }
  resolvePlaylistId(listId) {
    if (listId === "default") return store.getTrialPlaylistId();
    if (listId === "love") return store.getFavoritesPlaylistId();
    return playlists().find((p) => p.remoteSource === "lx" && p.remoteId === listId && !p.isSystem)?.id ?? 0;
  }
  handleSyncAction(action) {
    const kind = typeof action.action === "string" ? action.action : null;
    if (!kind) return;
    const data = action.data && typeof action.data === "object" ? action.data : {};
    try {
      this.dispatchAction(kind, data);
    } catch (e) {
      console.warn(
        `[sync] \u8FDC\u7AEF\u52A8\u4F5C ${kind} \u5E94\u7528\u5931\u8D25\uFF0C\u672A\u63A8\u8FDB\u540C\u6B65\u57FA\u7EBF\uFF1A${e?.message ?? String(e)}`
      );
      store.refreshAfterRestore();
      return;
    }
    store.refreshAfterRestore();
    this.lastSyncedMd5 = md5OfListData(this.buildListData());
  }
  dispatchAction(kind, data) {
    switch (kind) {
      case "list_data_overwire":
      case "list_data_overwrite":
        this.applyListData(
          data,
          this.initialSyncActive ? this.shouldRemoveMissingOnListData() : true
        );
        break;
      case "list_music_add":
        this.onMusicAdd(data);
        break;
      case "list_music_remove":
        this.onMusicRemove(data);
        break;
      case "list_music_move":
        this.onMusicMove(data);
        break;
      case "list_music_update":
        this.onMusicUpdate(data);
        break;
      case "list_music_overwrite":
        this.onMusicOverwrite(data);
        break;
      case "list_music_clear":
        this.onMusicClear(data);
        break;
      case "list_music_update_position":
        this.onMusicUpdatePosition(data);
        break;
      case "list_add":
        this.onListAdd(data);
        break;
      case "list_remove":
        this.onListRemove(data);
        break;
      case "list_update":
        this.onListUpdate(data);
        break;
    }
  }
  onMusicAdd(data) {
    const pid = this.resolveFromData(data);
    if (pid <= 0) return;
    const musics = Array.isArray(data.musicInfos) ? data.musicInfos : [];
    const loc = typeof data.addMusicLocationType === "string" ? data.addMusicLocationType : "bottom";
    const now = Date.now();
    const items = musics.map((m) => songFromJson(m)).filter((x) => !!x);
    if (loc === "top") {
      store.shiftPositionsDirect(pid, items.length);
      items.forEach(
        (item, idx) => store.addToPlaylistDirect(pid, JSON.stringify(item), now + idx, idx)
      );
    } else {
      items.forEach((item, idx) => store.appendSongDirect(pid, JSON.stringify(item), now + idx));
    }
  }
  onMusicRemove(data) {
    const pid = this.resolveFromData(data);
    if (pid <= 0) return;
    const ids = Array.isArray(data.ids) ? data.ids : Array.isArray(data.musicInfos) ? data.musicInfos : [];
    const idToLocal = this.lxIdMap(pid);
    for (const el of ids) {
      const lxId = typeof el === "string" ? el : void 0;
      if (!lxId) continue;
      const item = idToLocal.get(lxId);
      if (item) store.removeFromPlaylistDirect(pid, getMusicItemStorageId(item), item.type);
    }
  }
  onMusicOverwrite(data) {
    const pid = this.resolveFromData(data);
    if (pid <= 0) return;
    const musics = Array.isArray(data.musicInfos) ? data.musicInfos : [];
    store.clearPlaylistDirect(pid);
    const now = Date.now();
    musics.forEach((el, idx) => {
      const item = songFromJson(el);
      if (item) store.addToPlaylistDirect(pid, JSON.stringify(item), now + idx, idx);
    });
  }
  onMusicClear(data) {
    const pid = this.resolveFromData(data);
    if (pid > 0) store.clearPlaylistDirect(pid);
  }
  onMusicUpdate(data) {
    const pid = this.resolveFromData(data);
    if (pid <= 0) return;
    const musics = Array.isArray(data.musicInfos) ? data.musicInfos : [];
    const idToLocal = this.lxIdMap(pid);
    for (const el of musics) {
      if (!el || typeof el !== "object") continue;
      const lxId = typeof el.id === "string" ? el.id : void 0;
      if (!lxId) continue;
      const old = idToLocal.get(lxId);
      if (!old) continue;
      const updated = songFromJson(el);
      if (!updated) continue;
      const id = getMusicItemStorageId(old);
      const pos = this.currentPosition(pid, id, old.type);
      store.removeFromPlaylistDirect(pid, id, old.type);
      if (pos >= 0) store.addToPlaylistDirect(pid, JSON.stringify(updated), Date.now(), pos);
      else store.appendSongDirect(pid, JSON.stringify(updated), Date.now());
    }
  }
  currentPosition(pid, songId, source) {
    for (const { songJson, position } of store.queryPlaylistSongsRaw(pid)) {
      const item = safeParse(songJson);
      if (item && getMusicItemStorageId(item) === songId && item.type === source) return position;
    }
    return -1;
  }
  onMusicMove(data) {
    const fromRaw = this.pickListId(data, "fromId", "fromListId");
    const toRaw = this.pickListId(data, "toId", "toListId");
    if (!fromRaw || !toRaw) return;
    const fromPid = this.resolvePlaylistId(fromRaw);
    const toPid = this.resolvePlaylistId(toRaw);
    if (fromPid <= 0 || toPid <= 0) return;
    const musics = Array.isArray(data.musicInfos) ? data.musicInfos : [];
    const byLxId = this.lxIdMap(fromPid);
    const now = Date.now();
    for (const el of musics) {
      if (!el || typeof el !== "object") continue;
      const lxId = typeof el.id === "string" ? el.id : void 0;
      if (!lxId) continue;
      const item = byLxId.get(lxId);
      if (!item) continue;
      store.removeFromPlaylistDirect(fromPid, getMusicItemStorageId(item), item.type);
      store.appendSongDirect(toPid, JSON.stringify(item), now);
    }
  }
  onMusicUpdatePosition(data) {
    const pid = this.resolveFromData(data);
    if (pid <= 0) return;
    const position = typeof data.position === "number" ? data.position : null;
    if (position == null) return;
    const ids = Array.isArray(data.ids) ? data.ids : [];
    const byLxId = this.lxIdMap(pid);
    ids.forEach((el, offset) => {
      const lxId = typeof el === "string" ? el : void 0;
      if (!lxId) return;
      const item = byLxId.get(lxId);
      if (item) {
        store.moveSongInPlaylistDirect(
          pid,
          getMusicItemStorageId(item),
          item.type,
          Math.max(0, position + offset)
        );
      }
    });
  }
  onListAdd(data) {
    const lists = Array.isArray(data.list) ? data.list : [];
    for (const o of lists) {
      if (!o || typeof o !== "object") continue;
      const name = typeof o.name === "string" ? o.name : void 0;
      if (!name) continue;
      const remoteId = typeof o.id === "string" ? o.id : void 0;
      if (remoteId && playlists().some((p) => p.remoteSource === "lx" && p.remoteId === remoteId && !p.isSystem)) {
        continue;
      }
      const newPid = store.createPlaylistDirect(name, Date.now());
      if (newPid <= 0) continue;
      if (remoteId) store.setRemoteIdDirect(newPid, "lx", remoteId);
      const songsArr = Array.isArray(o.list) ? o.list : [];
      songsArr.forEach((se, idx) => {
        const item = songFromJson(se);
        if (item) store.addToPlaylistDirect(newPid, JSON.stringify(item), Date.now() + idx, idx);
      });
    }
  }
  onListRemove(data) {
    const ids = Array.isArray(data.ids) ? data.ids : [];
    for (const el of ids) {
      const remoteId = typeof el === "string" ? el : void 0;
      if (!remoteId) continue;
      const pl = playlists().find(
        (p) => p.remoteSource === "lx" && p.remoteId === remoteId && !p.isSystem
      );
      if (pl) store.deletePlaylistDirect(pl.id);
    }
  }
  onListUpdate(data) {
    const lists = Array.isArray(data.list) ? data.list : [];
    for (const o of lists) {
      if (!o || typeof o !== "object") continue;
      const remoteId = typeof o.id === "string" ? o.id : void 0;
      const name = typeof o.name === "string" ? o.name : void 0;
      if (!remoteId || !name) continue;
      const pl = playlists().find(
        (p) => p.remoteSource === "lx" && p.remoteId === remoteId && !p.isSystem
      );
      if (pl && pl.name !== name) store.renamePlaylistDirect(pl.id, name);
    }
  }
  /** 当前歌单每首歌的 LX id → MusicItem。 */
  lxIdMap(pid) {
    const map = /* @__PURE__ */ new Map();
    for (const item of store.queryPlaylistSongs(pid)) {
      const lxId = songToJson(item).id;
      if (typeof lxId === "string") map.set(lxId, item);
    }
    return map;
  }
}

function makeContext(bridge) {
  const ctx = Object.create(null)
  Object.getOwnPropertyNames(LegacyOps.prototype).forEach((name) => {
    if (name !== 'constructor') {
      Object.defineProperty(ctx, name, {
        value: LegacyOps.prototype[name],
        writable: true,
        configurable: true
      })
    }
  })
  for (const key of ['lastSyncedMd5', 'initialSyncActive']) {
    Object.defineProperty(ctx, key, {
      get: () => bridge[key],
      set: (value) => { bridge[key] = value },
      configurable: true
    })
  }
  ctx.resolveMode = () => bridge.resolveModeForLegacy()
  ctx.buildListData = () => bridge.buildListDataForLegacy()
  return ctx
}

export function runLegacyApply(bridge, payload, removeMissing) {
  LegacyOps.prototype.applyListData.call(makeContext(bridge), payload, removeMissing)
}

export function runLegacyAction(bridge, action) {
  LegacyOps.prototype.handleSyncAction.call(makeContext(bridge), action)
}
