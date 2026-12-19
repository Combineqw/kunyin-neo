use std::collections::VecDeque;
use std::ops::Range;
use std::sync::Arc;

const BLOCK_BYTES: u32 = 1024 * 1024;
const MAX_BLOCKS: u32 = 16;

/// Complete, validated blocks of one upstream representation. No disk spill.
pub struct PlaybackPrefetchCache {
    total: u32,
    blocks: Vec<Option<Arc<[u8]>>>,
}

impl PlaybackPrefetchCache {
    pub fn new(total: u32) -> Option<Self> {
        if !(1..=BLOCK_BYTES * MAX_BLOCKS).contains(&total) {
            return None;
        }
        Some(Self {
            total,
            blocks: vec![None; total.div_ceil(BLOCK_BYTES) as usize],
        })
    }

    pub fn has(&self, index: u32) -> bool {
        self.blocks.get(index as usize).is_some_and(Option::is_some)
    }

    pub fn put(&mut self, index: u32, bytes: &[u8]) {
        let Some(block) = self.blocks.get_mut(index as usize) else {
            return;
        };
        let expected = (self.total - index * BLOCK_BYTES).min(BLOCK_BYTES) as usize;
        if bytes.len() == expected && block.is_none() {
            *block = Some(Arc::from(bytes));
        }
    }

    pub fn complete(&self) -> bool {
        self.blocks.iter().all(Option::is_some)
    }

    pub fn clear(&mut self) {
        self.blocks.fill(None);
    }

    /// Fetch after the foreground cursor first and its current block last.
    pub fn next_missing(&self, offset: u32, in_flight: &[u32]) -> Option<u32> {
        let count = self.blocks.len() as u32;
        let current = (offset / BLOCK_BYTES).min(count - 1);
        (1..=count)
            .map(|step| (current + step) % count)
            .find(|index| !self.has(*index) && !in_flight.contains(index))
    }

    /// A 206 can drain even if a different track or validator clears the cache.
    pub fn read(&self, start: u32, end: u32) -> Option<PrefetchedRange> {
        if start > end || end >= self.total {
            return None;
        }
        let mut parts = VecDeque::new();
        for index in start / BLOCK_BYTES..=end / BLOCK_BYTES {
            let block = self.blocks[index as usize].as_ref()?;
            let offset = index * BLOCK_BYTES;
            let first = start.saturating_sub(offset) as usize;
            let last = ((end - offset + 1) as usize).min(block.len());
            parts.push_back((Arc::clone(block), first..last));
        }
        Some(PrefetchedRange { parts })
    }
}

pub struct PrefetchedRange {
    parts: VecDeque<(Arc<[u8]>, Range<usize>)>,
}

impl PrefetchedRange {
    pub fn clear(&mut self) {
        self.parts.clear();
    }
}

impl Iterator for PrefetchedRange {
    type Item = Vec<u8>;

    fn next(&mut self) -> Option<Self::Item> {
        let (block, range) = self.parts.pop_front()?;
        Some(block[range].to_vec())
    }
}

#[cfg(test)]
mod tests {
    use super::{PlaybackPrefetchCache, BLOCK_BYTES};

    #[test]
    fn admits_complete_blocks_and_prioritizes_after_the_reader() {
        let mut cache = PlaybackPrefetchCache::new(2 * BLOCK_BYTES + 3).expect("bounded");
        assert!(PlaybackPrefetchCache::new(0).is_none());
        assert!(PlaybackPrefetchCache::new(17 * BLOCK_BYTES).is_none());
        assert_eq!(cache.next_missing(0, &[]), Some(1));
        assert_eq!(cache.next_missing(0, &[1]), Some(2));
        cache.put(2, &[1, 2]);
        assert!(!cache.has(2));
        cache.put(2, &[1, 2, 3]);
        cache.put(2, &[9, 9, 9]);
        cache.put(1, &vec![4; BLOCK_BYTES as usize]);
        assert_eq!(cache.next_missing(0, &[]), Some(0));
        assert!(cache.read(0, 2 * BLOCK_BYTES).is_none());
        assert!(cache.read(0, 2 * BLOCK_BYTES + 3).is_none());

        let mut range = cache
            .read(2 * BLOCK_BYTES - 2, 2 * BLOCK_BYTES + 1)
            .expect("both blocks are complete");
        cache.clear();
        assert!(!cache.has(2));
        assert_eq!(range.next(), Some(vec![4, 4]));
        assert_eq!(range.next(), Some(vec![1, 2]));
        assert_eq!(range.next(), None);
    }
}
