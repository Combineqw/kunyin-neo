//! Bounded stream cache and virtual seekable reader for remote audio pipeline.
//!
//! Provides a two-tier cache (in-memory chunk window with optional temp-file spill)
//! that implements `std::io::Read` and `std::io::Seek`, allowing Symphonia or any
//! native decoder to consume non-contiguous HTTP Range chunks as a standard media stream.

use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::remote::BufferedRanges;

/// Serializable snapshot of the stream cache status and resource usage.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheStats {
    pub cache_id: String,
    pub total_cached_bytes: u64,
    pub memory_bytes: usize,
    pub file_bytes: u64,
    pub read_cursor: u64,
    pub contiguous_forward_bytes: u64,
    pub buffered_range_count: usize,
    pub is_spilled_to_file: bool,
}

/// A chunk stored in memory.
#[derive(Debug, Clone)]
struct MemChunk {
    offset: u64,
    data: Vec<u8>,
}

/// Deletes a spill file that never reached the commit point.
///
/// The spill file is created before any chunk is copied into it, so every `?`
/// between `OpenOptions::open` and the final publish would otherwise leak a
/// half-written `.tmp` file: at that moment `spill_file_path` is still `None`
/// and `Drop for StreamCache` has nothing to remove.
///
/// Same pattern as `crates/aurora-core/src/settings_io.rs` — deliberately
/// duplicated here so this crate keeps no dependency on `aurora-core`.
struct TempFileGuard {
    path: PathBuf,
    armed: bool,
}

impl TempFileGuard {
    fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }

    /// Keep the file: the caller has published the path and owns cleanup.
    fn disarm(mut self) -> PathBuf {
        self.armed = false;
        self.path.clone()
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = fs::remove_file(&self.path);
        }
    }
}

/// Two-tier seekable stream cache for streaming media.
///
/// Holds incoming non-contiguous HTTP Range chunks in a bounded in-memory structure.
/// If the data exceeds the memory threshold or an explicit spill is requested, it
/// automatically spills to an underlying temporary file without disrupting read/seek cursors.
pub struct StreamCache {
    pub id: String,
    max_memory_bytes: usize,
    memory_chunks: BTreeMap<u64, MemChunk>,
    current_memory_bytes: usize,
    spill_file: Option<File>,
    spill_file_path: Option<PathBuf>,
    temp_dir: Option<PathBuf>,
    buffered_ranges: BufferedRanges,
    read_cursor: u64,
    total_length: Option<u64>,
}

impl StreamCache {
    /// Create a new stream cache.
    ///
    /// `max_memory_bytes` controls how many bytes can be kept in RAM before spilling to disk.
    /// If `temp_dir` is provided, spilled files are stored there; otherwise the OS temp dir is used.
    pub fn new(id: impl Into<String>, max_memory_bytes: usize, temp_dir: Option<PathBuf>) -> Self {
        let max_mem = max_memory_bytes.max(256 * 1024); // minimum 256 KiB
        Self {
            id: id.into(),
            max_memory_bytes: max_mem,
            memory_chunks: BTreeMap::new(),
            current_memory_bytes: 0,
            spill_file: None,
            spill_file_path: None,
            temp_dir,
            buffered_ranges: BufferedRanges::new(),
            read_cursor: 0,
            total_length: None,
        }
    }

    /// Set known total stream length (from Content-Length or Content-Range).
    pub fn set_total_length(&mut self, total: u64) {
        if total > 0 {
            self.total_length = Some(total);
        }
    }

    /// Write an incoming stream chunk at `offset`.
    pub fn write_chunk(&mut self, offset: u64, data: &[u8]) -> io::Result<usize> {
        if data.is_empty() {
            return Ok(0);
        }

        // If already spilled to disk, write directly to file
        if let Some(file) = &mut self.spill_file {
            file.seek(SeekFrom::Start(offset))?;
            file.write_all(data)?;
            file.flush()?;
            self.buffered_ranges.insert(offset, data.len() as u64);
            return Ok(data.len());
        }

        // Check if adding this chunk exceeds memory limit
        if self.current_memory_bytes.saturating_add(data.len()) > self.max_memory_bytes {
            self.spill_to_disk()?;
            return self.write_chunk(offset, data);
        }

        // Keep in memory. The same offset can be written twice (retry, reconnect,
        // range re-request), so the replaced chunk's bytes must be subtracted
        // before the new length is added; otherwise the counter only ever grows,
        // spills to disk early, and never returns to the real figure.
        let replaced = self
            .memory_chunks
            .insert(
                offset,
                MemChunk {
                    offset,
                    data: data.to_vec(),
                },
            )
            .map(|previous| previous.data.len())
            .unwrap_or(0);
        self.current_memory_bytes = self
            .current_memory_bytes
            .saturating_sub(replaced)
            .saturating_add(data.len());
        self.buffered_ranges.insert(offset, data.len() as u64);

        debug_assert_eq!(
            self.current_memory_bytes,
            self.memory_chunks
                .values()
                .map(|chunk| chunk.data.len())
                .sum::<usize>(),
            "memory accounting must equal the bytes actually held in memory_chunks"
        );

        Ok(data.len())
    }

    /// Explicitly transition all cached chunks to disk storage.
    fn spill_to_disk(&mut self) -> io::Result<()> {
        self.spill_to_disk_impl(usize::MAX)
    }

    /// Spill implementation with a bounded chunk budget.
    ///
    /// `max_chunks` exists purely as a test seam: production always passes
    /// `usize::MAX`, while tests pass a small budget to force a failure
    /// *after* the temporary file has already been created, which is the only
    /// way to prove the failure path leaves no `.tmp` behind.
    fn spill_to_disk_impl(&mut self, max_chunks: usize) -> io::Result<()> {
        if self.spill_file.is_some() {
            return Ok(());
        }

        let dir = self.temp_dir.clone().unwrap_or_else(std::env::temp_dir);
        let filename = format!(
            "kunyin-cache-{}-{}-{}.tmp",
            self.id,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        );
        let path = dir.join(filename);

        // Arm the guard *before* the file exists: from here on every early
        // return removes the partial file, and only a fully written file is
        // published into `spill_file_path`.
        let guard = TempFileGuard::new(path.clone());

        let mut file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(true)
            .open(&path)?;

        // Write all chunks in memory into the file at their respective offsets
        for (written_chunks, chunk) in self.memory_chunks.values().enumerate() {
            if written_chunks >= max_chunks {
                return Err(io::Error::other(format!(
                    "spill aborted after {written_chunks} of {} chunks",
                    self.memory_chunks.len()
                )));
            }
            file.seek(SeekFrom::Start(chunk.offset))?;
            file.write_all(&chunk.data)?;
        }
        file.flush()?;

        // Commit point: the file is complete, so the guard must not delete it.
        let path = guard.disarm();

        // Free RAM
        self.memory_chunks.clear();
        self.current_memory_bytes = 0;

        self.spill_file_path = Some(path);
        self.spill_file = Some(file);

        Ok(())
    }

    /// Read data at a specific offset without modifying `read_cursor`.
    pub fn read_at(&mut self, offset: u64, max_len: usize) -> io::Result<Option<Vec<u8>>> {
        let contiguous = self.buffered_ranges.contiguous_bytes_from(offset);
        if contiguous == 0 {
            return Ok(None);
        }

        let to_read = (contiguous as usize).min(max_len);
        let mut buf = vec![0u8; to_read];

        if let Some(file) = &mut self.spill_file {
            let saved = file.stream_position()?;
            file.seek(SeekFrom::Start(offset))?;
            file.read_exact(&mut buf)?;
            file.seek(SeekFrom::Start(saved))?;
            return Ok(Some(buf));
        }

        // Read from memory chunks
        let mut bytes_copied = 0;
        let mut current_pos = offset;

        for chunk in self.memory_chunks.values() {
            let chunk_end = chunk.offset.saturating_add(chunk.data.len() as u64);
            if current_pos >= chunk.offset && current_pos < chunk_end {
                let start_in_chunk = (current_pos - chunk.offset) as usize;
                let available_in_chunk = chunk.data.len() - start_in_chunk;
                let needed = to_read - bytes_copied;
                let copy_len = needed.min(available_in_chunk);

                buf[bytes_copied..bytes_copied + copy_len]
                    .copy_from_slice(&chunk.data[start_in_chunk..start_in_chunk + copy_len]);

                bytes_copied += copy_len;
                current_pos += copy_len as u64;

                if bytes_copied >= to_read {
                    break;
                }
            }
        }

        if bytes_copied > 0 {
            buf.truncate(bytes_copied);
            Ok(Some(buf))
        } else {
            Ok(None)
        }
    }

    /// Check if a specific byte offset is available in the cache.
    pub fn is_cached(&self, offset: u64) -> bool {
        self.buffered_ranges.contains_offset(offset)
    }

    /// Return statistics snapshot of the cache.
    pub fn stats(&self) -> CacheStats {
        let file_bytes = self
            .spill_file_path
            .as_ref()
            .and_then(|p| fs::metadata(p).ok())
            .map(|m| m.len())
            .unwrap_or(0);

        CacheStats {
            cache_id: self.id.clone(),
            total_cached_bytes: self.buffered_ranges.total_bytes(),
            memory_bytes: self.current_memory_bytes,
            file_bytes,
            read_cursor: self.read_cursor,
            contiguous_forward_bytes: self.buffered_ranges.contiguous_bytes_from(self.read_cursor),
            buffered_range_count: self.buffered_ranges.count(),
            is_spilled_to_file: self.spill_file.is_some(),
        }
    }

    /// Return reference to buffered ranges tracker.
    pub fn buffered_ranges(&self) -> &BufferedRanges {
        &self.buffered_ranges
    }

    /// Return current read cursor position.
    pub fn current_cursor(&self) -> u64 {
        self.read_cursor
    }

    /// Admit at most one sequential network block while the decoder has space ahead.
    pub fn next_online_read_size(&self, offset: u64, requested: u32) -> u32 {
        const MAX_READ_AHEAD: u64 = 2 * 1024 * 1024;
        let ahead = offset.saturating_sub(self.read_cursor);
        let remaining = self.total_length.unwrap_or(u64::MAX).saturating_sub(offset);
        let length = remaining.min(u64::from(requested));
        if ahead.saturating_add(length) <= MAX_READ_AHEAD {
            length as u32
        } else {
            0
        }
    }

    /// Return known total stream length.
    pub fn total_length(&self) -> Option<u64> {
        self.total_length
    }
}

impl Read for StreamCache {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }

        // `Ok(0)` *is* EOF in the `Read` contract, so it may only be returned
        // once the stream is provably finished: a total length is known and the
        // cursor has reached it. Without a known total length there is no such
        // proof, and every other case below is a transient HTTP Range hole.
        //
        // `Interrupted` must not be used here: symphonia's
        // `MediaSourceStream::read_buf_exact` retries that kind forever, which
        // would spin the decode worker instead of letting it wait for data.
        let remaining_to_end = match self.total_length {
            Some(total) => {
                if self.read_cursor >= total {
                    return Ok(0);
                }
                Some(total - self.read_cursor)
            }
            None => None,
        };

        let contiguous = self.buffered_ranges.contiguous_bytes_from(self.read_cursor);
        if contiguous == 0 {
            return Err(io::Error::new(
                io::ErrorKind::WouldBlock,
                format!(
                    "stream cache underrun at offset {}: no contiguous bytes buffered yet",
                    self.read_cursor
                ),
            ));
        }

        let mut to_read = (contiguous as usize).min(buf.len());
        if let Some(remaining) = remaining_to_end {
            to_read = to_read.min(remaining as usize);
        }

        if let Some(file) = &mut self.spill_file {
            file.seek(SeekFrom::Start(self.read_cursor))?;
            let n = file.read(&mut buf[..to_read])?;
            if n == 0 {
                // The range map says these bytes exist but the spill file has
                // none: still not EOF, so keep the retryable contract.
                return Err(io::Error::new(
                    io::ErrorKind::WouldBlock,
                    format!("spill file holds no data at offset {}", self.read_cursor),
                ));
            }
            self.read_cursor = self.read_cursor.saturating_add(n as u64);
            return Ok(n);
        }

        // Read from memory chunks
        let mut bytes_copied = 0;
        let mut current_pos = self.read_cursor;

        for chunk in self.memory_chunks.values() {
            let chunk_end = chunk.offset.saturating_add(chunk.data.len() as u64);
            if current_pos >= chunk.offset && current_pos < chunk_end {
                let start_in_chunk = (current_pos - chunk.offset) as usize;
                let available_in_chunk = chunk.data.len() - start_in_chunk;
                let needed = to_read - bytes_copied;
                let copy_len = needed.min(available_in_chunk);

                buf[bytes_copied..bytes_copied + copy_len]
                    .copy_from_slice(&chunk.data[start_in_chunk..start_in_chunk + copy_len]);

                bytes_copied += copy_len;
                current_pos += copy_len as u64;

                if bytes_copied >= to_read {
                    break;
                }
            }
        }

        if bytes_copied == 0 {
            // Same reasoning as above: an empty copy is a hole, not EOF.
            return Err(io::Error::new(
                io::ErrorKind::WouldBlock,
                format!(
                    "stream cache holds no readable bytes at offset {}",
                    self.read_cursor
                ),
            ));
        }

        self.read_cursor = self.read_cursor.saturating_add(bytes_copied as u64);
        Ok(bytes_copied)
    }
}

impl Seek for StreamCache {
    fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
        let new_pos: i64 = match pos {
            SeekFrom::Start(offset) => offset as i64,
            SeekFrom::Current(offset) => (self.read_cursor as i64).saturating_add(offset),
            SeekFrom::End(offset) => {
                let total = self
                    .total_length
                    .or_else(|| self.buffered_ranges.ranges().last().map(|r| r.end))
                    .unwrap_or(0);
                (total as i64).saturating_add(offset)
            }
        };

        if new_pos < 0 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "cannot seek to negative position",
            ));
        }

        self.read_cursor = new_pos as u64;
        if let Some(file) = &mut self.spill_file {
            file.seek(SeekFrom::Start(self.read_cursor))?;
        }

        Ok(self.read_cursor)
    }
}

impl symphonia::core::io::MediaSource for StreamCache {
    fn is_seekable(&self) -> bool {
        true
    }

    fn byte_len(&self) -> Option<u64> {
        self.total_length
    }
}

impl Drop for StreamCache {
    fn drop(&mut self) {
        // Close file handle and clean up temp spill file
        self.spill_file.take();
        if let Some(path) = self.spill_file_path.take() {
            let _ = fs::remove_file(path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn in_memory_cache_read_and_seek_operations() {
        let mut cache = StreamCache::new("test-mem", 1024 * 1024, None);
        assert_eq!(cache.read_cursor, 0);

        // Write 3 contiguous chunks
        cache.write_chunk(0, b"Hello, ").unwrap();
        cache.write_chunk(7, b"world! ").unwrap();
        cache.write_chunk(14, b"Stream cache works.").unwrap();

        assert_eq!(cache.stats().total_cached_bytes, 33);
        assert!(!cache.stats().is_spilled_to_file);

        // Sequential read
        let mut buf = [0u8; 13];
        let n = cache.read(&mut buf).unwrap();
        assert_eq!(n, 13);
        assert_eq!(&buf[..n], b"Hello, world!");
        assert_eq!(cache.current_cursor(), 13);

        // Seek forward
        cache.seek(SeekFrom::Start(14)).unwrap();
        let mut buf2 = [0u8; 19];
        let n2 = cache.read(&mut buf2).unwrap();
        assert_eq!(n2, 19);
        assert_eq!(&buf2[..n2], b"Stream cache works.");

        // Read at a gap (seek to 1000). No total length is known here, so this
        // is a transient underrun and must not be reported as EOF.
        cache.seek(SeekFrom::Start(1000)).unwrap();
        let mut empty = [0u8; 10];
        let error = cache.read(&mut empty).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::WouldBlock);
    }

    #[test]
    fn read_reports_would_block_for_gaps_and_zero_only_at_known_end() {
        let mut cache = StreamCache::new("test-eof", 1024 * 1024, None);
        cache.write_chunk(0, b"0123456789").unwrap();

        // Hole between the buffered range and the requested cursor.
        cache.seek(SeekFrom::Start(100)).unwrap();
        let mut buf = [0u8; 4];
        assert_eq!(
            cache.read(&mut buf).unwrap_err().kind(),
            io::ErrorKind::WouldBlock
        );

        // Still unknown total length: even at the end of the data, not EOF.
        cache.seek(SeekFrom::Start(10)).unwrap();
        assert_eq!(
            cache.read(&mut buf).unwrap_err().kind(),
            io::ErrorKind::WouldBlock
        );

        // Known total length + cursor at the end is the only real EOF.
        cache.set_total_length(10);
        cache.seek(SeekFrom::Start(10)).unwrap();
        assert_eq!(cache.read(&mut buf).unwrap(), 0);

        // Past the end is EOF too, and never a WouldBlock.
        cache.seek(SeekFrom::Start(64)).unwrap();
        assert_eq!(cache.read(&mut buf).unwrap(), 0);

        // Before the end the data still flows, clamped to the remaining length.
        cache.seek(SeekFrom::Start(6)).unwrap();
        assert_eq!(cache.read(&mut buf).unwrap(), 4);
        assert_eq!(&buf, b"6789");
    }

    #[test]
    fn rewriting_same_offset_keeps_memory_counter_exact() {
        let mut cache = StreamCache::new("test-overwrite", 1024 * 1024, None);
        cache.write_chunk(0, &vec![0xAAu8; 1000]).unwrap();
        cache.write_chunk(1000, &vec![0xBBu8; 500]).unwrap();
        assert_eq!(cache.stats().memory_bytes, 1500);

        // Re-request of the same range with the same length must not inflate.
        cache.write_chunk(0, &vec![0xCCu8; 1000]).unwrap();
        assert_eq!(cache.stats().memory_bytes, 1500);
        assert!(!cache.stats().is_spilled_to_file);

        // A shorter rewrite releases the difference.
        cache.write_chunk(0, &vec![0xDDu8; 400]).unwrap();
        let actual: usize = cache.memory_chunks.values().map(|c| c.data.len()).sum();
        assert_eq!(actual, 900);
        assert_eq!(cache.stats().memory_bytes, actual);
        assert!(!cache.stats().is_spilled_to_file);

        // And the surviving bytes are the newest ones.
        let peek = cache.read_at(0, 4).unwrap().unwrap();
        assert_eq!(peek, vec![0xDDu8; 4]);
    }

    #[test]
    fn spill_failure_leaves_no_temp_file_behind() {
        let dir = std::env::temp_dir().join(format!(
            "kunyin-cache-guard-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let mut cache = StreamCache::new("test-spill-failure", 256 * 1024, Some(dir.clone()));
        cache.write_chunk(0, &vec![0xAAu8; 1024]).unwrap();
        cache.write_chunk(1024, &vec![0xBBu8; 1024]).unwrap();

        // The temp file is created and the first chunk is already inside it
        // when this fails, which is exactly the leak this guard closes.
        let error = cache.spill_to_disk_impl(1).unwrap_err();
        assert!(
            error.to_string().contains("spill aborted"),
            "unexpected error: {error}"
        );

        let leftovers: Vec<PathBuf> = fs::read_dir(&dir)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .collect();
        assert!(
            leftovers.is_empty(),
            "failed spill left files behind: {leftovers:?}"
        );
        assert!(cache.spill_file_path.is_none());
        assert!(!cache.stats().is_spilled_to_file);
        // The in-memory chunks are untouched, so nothing was lost either.
        assert_eq!(cache.stats().memory_bytes, 2048);

        // A later retry still succeeds and publishes exactly one file.
        cache.spill_to_disk().unwrap();
        let after: Vec<PathBuf> = fs::read_dir(&dir)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .collect();
        assert_eq!(after.len(), 1);
        assert!(cache.stats().is_spilled_to_file);

        drop(cache);
        assert!(!after[0].exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn cache_spills_to_disk_when_memory_limit_exceeded() {
        // Set low memory limit: 256 KiB
        let mut cache = StreamCache::new("test-spill", 256 * 1024, None);

        // Write 200 KiB chunk (fits in RAM)
        let chunk1 = vec![0xAAu8; 200 * 1024];
        cache.write_chunk(0, &chunk1).unwrap();
        assert!(!cache.stats().is_spilled_to_file);
        assert_eq!(cache.stats().memory_bytes, 200 * 1024);

        // Write another 100 KiB chunk (total 300 KiB > 256 KiB limit -> triggers spill)
        let chunk2 = vec![0xBBu8; 100 * 1024];
        cache.write_chunk(200 * 1024, &chunk2).unwrap();

        assert!(cache.stats().is_spilled_to_file);
        assert_eq!(cache.stats().memory_bytes, 0); // RAM freed
        assert_eq!(cache.stats().file_bytes, 300 * 1024);

        // Read across boundary from file
        cache.seek(SeekFrom::Start((200 * 1024) - 2)).unwrap();
        let mut boundary = [0u8; 4];
        cache.read_exact(&mut boundary).unwrap();
        assert_eq!(boundary, [0xAA, 0xAA, 0xBB, 0xBB]);

        // Temp file is automatically deleted on drop
        let path = cache.spill_file_path.clone().unwrap();
        assert!(path.exists());
        drop(cache);
        assert!(!path.exists());
    }

    #[test]
    fn discontinuous_chunks_and_read_at() {
        let mut cache = StreamCache::new("test-discontinuous", 512 * 1024, None);
        cache.write_chunk(0, b"AAAA").unwrap();
        cache.write_chunk(100, b"BBBB").unwrap();

        assert_eq!(cache.stats().buffered_range_count, 2);
        assert!(cache.is_cached(0));
        assert!(cache.is_cached(100));
        assert!(!cache.is_cached(50));

        let peek = cache.read_at(100, 4).unwrap();
        assert_eq!(peek, Some(b"BBBB".to_vec()));
        assert_eq!(cache.current_cursor(), 0); // read_cursor untouched
    }
}
