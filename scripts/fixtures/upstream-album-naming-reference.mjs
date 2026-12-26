// Verbatim pure functions extracted from upstream desktop-v1.1.4 out/main/index.js
// (work/upstream-sync-20261225/ref-114), used as the MR-05 parity oracle.
const MP3_QUALITY_IDS = new Set(["128", "320", "128k", "320k", "mp3"]);
const MP4_QUALITY_IDS = new Set(["dolby", "vivid"]);
function getSettings() { return { download: globalThis.__upDownloadSettings } }
function sanitize(s) { return s.replace(/[\\/:*?"<>|]/g, "_"); }
function isLocalMasterQuality(source, qualityId, qqMasterSuperResolution) {
  if (source === "kg" && qualityId === "viper_master") return true;
  return source === "qq" && qualityId === "master" && qqMasterSuperResolution;
}
const DEFAULT_ALBUM_FOLDER_TEMPLATE = "{year} {artist} - {album} WEB {platform} [{sampleRate}] {format}";
const PARTIAL_NON_LOSSLESS_LABEL = "部分非无损";
const MAX_NAMED_ARTISTS = 3;
const VARIOUS_ARTISTS_LABEL = "群星";
const MAX_PATH_SEGMENT_BYTES = 180;
const VALID_STYLES = /* @__PURE__ */ new Set(["artist_album", "year_artist_album", "custom"]);
const ILLEGAL_CHARS_RE = /[\\/:*?"<>|\u0000-\u001F]/g;
const ARTIST_SEPARATORS_RE = /[、,，/＆&;；]+/;
const TEMPLATE_TOKEN_RE = /\{(year|artist|album|platform|source|sampleRate|format)\}/g;
const MULTI_SPACE_RE = /[ \t]{2,}/g;
const LOSSY_QUALITY_IDS = /* @__PURE__ */ new Set(["128", "128k", "320", "320k", "mp3", "aac"]);
const EMPTY_BRACKETED_BLOCKS = [
  ["(", ")"],
  ["（", "）"],
  ["[", "]"],
  ["【", "】"]
];
function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function sanitizeSegmentPart(raw) {
  return raw.replace(ILLEGAL_CHARS_RE, "_").trim();
}
function splitArtists(raw) {
  if (!raw || !raw.trim()) return [];
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  for (const part of raw.split(ARTIST_SEPARATORS_RE)) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}
function normalizeAlbumFolderNamingStyle(key, fallback = "year_artist_album") {
  if (key && VALID_STYLES.has(key)) {
    return key;
  }
  return fallback;
}
function normalizeArtist(raw) {
  const parts = splitArtists(raw);
  if (!parts.length) return "";
  if (parts.length > MAX_NAMED_ARTISTS) return VARIOUS_ARTISTS_LABEL;
  return parts.join("&");
}
function collapseTrackArtistForFileName(raw) {
  if (!raw || !raw.trim()) return "";
  const parts = splitArtists(raw);
  return parts.length > MAX_NAMED_ARTISTS ? VARIOUS_ARTISTS_LABEL : raw;
}
function utf8ByteLength(codePoint) {
  if (codePoint <= 127) return 1;
  if (codePoint <= 2047) return 2;
  if (codePoint <= 65535) return 3;
  return 4;
}
function truncateUtf8Bytes(raw, maxBytes = MAX_PATH_SEGMENT_BYTES) {
  if (maxBytes <= 0 || !raw) return "";
  let total = 0;
  let cutIndex = 0;
  for (const ch of raw) {
    const cp = ch.codePointAt(0) ?? 0;
    const len = utf8ByteLength(cp);
    if (total + len > maxBytes) break;
    total += len;
    cutIndex += ch.length;
  }
  const sliced = cutIndex >= raw.length ? raw : raw.slice(0, cutIndex);
  return sliced.trim().replace(/\.+$/, "");
}
function platformShortLabel(source) {
  switch (source.toLowerCase()) {
    case "wy":
    case "netease":
      return "网易";
    case "qq":
    case "qqc":
      return "QQ";
    case "kg":
    case "kugou":
      return "酷狗";
    case "kw":
    case "kuwo":
      return "酷我";
    case "am":
    case "apple":
      return "Apple";
    case "qs":
    case "qishui":
      return "汽水";
    default:
      return source;
  }
}
function formatKhz(sampleRate) {
  const khz = sampleRate / 1e3;
  if (Number.isInteger(khz)) return String(khz);
  const oneDecimal = Math.round(khz * 10) / 10;
  return Number.isInteger(oneDecimal) ? String(oneDecimal) : String(oneDecimal);
}
function formatStreamInfo(sampleRate, bitsPerSample) {
  return `${bitsPerSample}Bit-${formatKhz(sampleRate)}kHz`;
}
function buildAlbumSubDir(opts) {
  const cleanYear = sanitizeSegmentPart(opts.year);
  const cleanArtist = sanitizeSegmentPart(normalizeArtist(opts.artist));
  const cleanAlbum = sanitizeSegmentPart(opts.albumName);
  const rawFallback = `${cleanArtist ? `${cleanArtist}${cleanAlbum ? " - " : ""}` : ""}${cleanAlbum}`.trim().replace(/\.+$/, "");
  const fallback = rawFallback || "Album";
  const safeFallback = truncateUtf8Bytes(fallback, MAX_PATH_SEGMENT_BYTES).replace(/\.+$/, "") || "Album";
  const checkedFallback = safeFallback === "." || safeFallback === ".." ? "Album" : safeFallback;
  let raw = "";
  if (opts.style === "artist_album") {
    raw = `${cleanArtist ? `${cleanArtist}${cleanAlbum ? " - " : ""}` : ""}${cleanAlbum}`;
  } else if (opts.style === "year_artist_album") {
    const head = cleanYear ? `${cleanYear} ` : "";
    const body = `${cleanArtist ? `${cleanArtist}${cleanAlbum ? " - " : ""}` : ""}${cleanAlbum}`;
    raw = `${head}${body}`;
  } else {
    const tpl = (opts.customTemplate ?? "").trim() || DEFAULT_ALBUM_FOLDER_TEMPLATE;
    const values = {
      year: cleanYear,
      artist: cleanArtist,
      album: cleanAlbum,
      platform: sanitizeSegmentPart(platformShortLabel(opts.source)),
      source: sanitizeSegmentPart(opts.source),
      sampleRate: sanitizeSegmentPart(opts.sampleRateLabel ?? ""),
      format: sanitizeSegmentPart(opts.formatLabel ?? "")
    };
    let working = tpl;
    for (const [key, value] of Object.entries(values)) {
      if (!value) {
        for (const [open, close] of EMPTY_BRACKETED_BLOCKS) {
          const pattern = new RegExp(
            `[ \\t]*${escapeRegExp(open)}[ \\t]*\\{${key}\\}[ \\t]*${escapeRegExp(close)}`,
            "g"
          );
          working = working.replace(pattern, "");
        }
      }
    }
    if (!cleanArtist && working.includes("{artist}")) {
      working = working.replace(/\{artist\}[ \t]*-[ \t]*/g, "").replace(/[ \t]*-[ \t]*\{artist\}/g, "");
    }
    const substituted = working.replace(TEMPLATE_TOKEN_RE, (_m, key) => values[key] ?? "");
    raw = sanitizeSegmentPart(substituted).replace(MULTI_SPACE_RE, " ").trim();
  }
  const normalized = raw.replace(MULTI_SPACE_RE, " ").trim().replace(/\.+$/, "");
  const truncated = truncateUtf8Bytes(normalized, MAX_PATH_SEGMENT_BYTES);
  if (!truncated || truncated === "." || truncated === "..") {
    return checkedFallback;
  }
  return truncated;
}
function requiresAudioInspection(style, customTemplate) {
  if (style !== "custom") return false;
  const tpl = (customTemplate ?? "").trim() || DEFAULT_ALBUM_FOLDER_TEMPLATE;
  return tpl.includes("{sampleRate}") || tpl.includes("{format}");
}
function isTaskLossless(task) {
  const ext = (task.actualExtension ?? "").trim().toLowerCase().replace(/^\./, "");
  if (ext) {
    if (ext === "flac") return true;
    if (ext === "m4a") return (task.actualBitsPerSample ?? 0) > 0;
    return false;
  }
  return !LOSSY_QUALITY_IDS.has(task.qualityId.toLowerCase());
}
function resolveTaskFormat(task, lossless) {
  const ext = (task.actualExtension ?? "").trim().toLowerCase().replace(/^\./, "");
  if (ext) {
    switch (ext) {
      case "flac":
        return [50, "FLAC"];
      case "m4a":
        return lossless && task.source.toLowerCase() !== "qs" ? [40, "ALAC"] : [20, "AAC"];
      case "ogg":
        return [30, "OGG"];
      case "mp3":
        return [10, "MP3"];
      default:
        return [5, ext.toUpperCase()];
    }
  }
  const src = task.source.toLowerCase();
  if (src === "am" && lossless) return [40, "ALAC"];
  if (src === "am") return [20, "AAC"];
  if (src === "qs" && task.qualityId.toLowerCase() !== "flac") return [20, "AAC"];
  return lossless ? [50, "FLAC"] : [10, "MP3"];
}
function resolveAlbumAudioSummary(tasks2) {
  const completed = tasks2.filter((t) => t.status === "completed");
  if (!completed.length) return { sampleRateLabel: "", formatLabel: "" };
  let losslessCount = 0;
  let nonLosslessCount = 0;
  let maxBits = 0;
  let maxSampleRate = 0;
  let bestFormatRank = -1;
  let bestFormatLabel = "";
  for (const task of completed) {
    const lossless = isTaskLossless(task);
    if (lossless) {
      losslessCount++;
      const bits = task.actualBitsPerSample ?? 0;
      const sr = task.actualSampleRate ?? 0;
      if (bits > 0 && sr > 0) {
        if (bits > maxBits || bits === maxBits && sr > maxSampleRate) {
          maxBits = bits;
          maxSampleRate = sr;
        }
      }
    } else {
      nonLosslessCount++;
    }
    const [rank, label] = resolveTaskFormat(task, lossless);
    if (rank > bestFormatRank) {
      bestFormatRank = rank;
      bestFormatLabel = label;
    }
  }
  let sampleRateLabel = "";
  if (losslessCount > 0 && nonLosslessCount > 0) {
    sampleRateLabel = PARTIAL_NON_LOSSLESS_LABEL;
  } else if (losslessCount > 0 && maxBits > 0 && maxSampleRate > 0) {
    sampleRateLabel = formatStreamInfo(maxSampleRate, maxBits);
  }
  return { sampleRateLabel, formatLabel: bestFormatLabel };
}
function sanitizeDiscFolderName(disc) {
  const label = disc.name ? `CD${disc.no} - ${disc.name}` : `CD${disc.no}`;
  const cleaned = sanitizeSegmentPart(label).replace(/\.+$/, "");
  const safe2 = truncateUtf8Bytes(cleaned, MAX_PATH_SEGMENT_BYTES).replace(/\.+$/, "");
  if (!safe2 || safe2 === "." || safe2 === "..") return `CD${disc.no}`;
  return safe2;
}
function buildFileName$1(task) {
  const s = getSettings().download;
  const artist = sanitize(collapseTrackArtistForFileName(task.artist));
  const title = sanitize(task.title);
  let base;
  switch (s.namingStyle) {
    case "title-artist":
      base = artist ? `${title} - ${artist}` : title;
      break;
    case "title-only":
      base = title;
      break;
    default:
      base = artist ? `${artist} - ${title}` : title;
  }
  const cleanBase = base.trim().replace(/\.+$/, "") || title || String(task.songId || "track");
  const trackNo = s.discSubDir && task.disc ? task.disc.trackNumber : task.trackNumber;
  const combined = s.trackNumberPrefix && trackNo > 0 ? `${String(trackNo).padStart(2, "0")}.${cleanBase}` : cleanBase;
  const truncated = truncateUtf8Bytes(combined, MAX_PATH_SEGMENT_BYTES);
  return truncated && truncated !== "." && truncated !== ".." ? truncated : String(task.songId || "track");
}
function extForQuality(qualityId, source, options) {
  if (options.hsrMode === "qq" || options.hsrMode === "kg") {
    return ".flac";
  }
  if (isLocalMasterQuality(source, qualityId, options.qqMasterSuperResolution)) {
    return ".flac";
  }
  if (source === "am") {
    if (qualityId === "dolby" || qualityId === "atmos") return ".mp4";
    const alac = options.codec ? options.codec === "alac" : qualityId === "flac" || qualityId === "hires";
    return alac && options.appleAlacToFlac ? ".flac" : ".m4a";
  }
  if (source === "qs") return qualityId === "flac" ? ".flac" : ".m4a";
  if (MP3_QUALITY_IDS.has(qualityId)) return ".mp3";
  return MP4_QUALITY_IDS.has(qualityId) ? ".mp4" : ".flac";
}

export {
  buildAlbumSubDir,
  resolveAlbumAudioSummary,
  sanitizeDiscFolderName,
  requiresAudioInspection,
  truncateUtf8Bytes,
  buildFileName$1 as buildTrackFileName,
  extForQuality
};
