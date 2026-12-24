//! Bounds bytes admitted to the video WebSocket writer, including protocol headers.
use std::collections::VecDeque;
use std::time::{Duration, Instant};

const WINDOW: Duration = Duration::from_secs(1);
// Leave nominal headroom for audio, control traffic, and transport framing on a 24 Mbps link.
const MAX_BYTES: usize = 23_000_000 / 8;

pub(super) struct VideoBudget {
    admitted: VecDeque<(Instant, usize)>,
    bytes: usize,
}

impl VideoBudget {
    pub(super) fn new() -> Self {
        Self {
            admitted: VecDeque::new(),
            bytes: 0,
        }
    }

    fn prune(&mut self, now: Instant) {
        while let Some(&(at, bytes)) = self.admitted.front() {
            if now.saturating_duration_since(at) < WINDOW {
                break;
            }
            self.admitted.pop_front();
            self.bytes -= bytes;
        }
    }

    /// Returns when a complete message can be admitted, or None if it cannot fit at all.
    /// Allowing only one pending message bounds the budget-induced wait by one window.
    pub(super) fn ready_at(&mut self, size: usize, now: Instant) -> Option<Instant> {
        if size > MAX_BYTES {
            return None;
        }
        self.prune(now);
        if self.bytes + size <= MAX_BYTES {
            return Some(now);
        }
        let mut remaining = self.bytes;
        for &(at, bytes) in &self.admitted {
            remaining -= bytes;
            if remaining + size <= MAX_BYTES {
                return Some(at + WINDOW);
            }
        }
        unreachable!("a message no larger than the budget fits after all entries expire")
    }

    pub(super) fn record(&mut self, size: usize, now: Instant) {
        self.prune(now);
        debug_assert!(self.bytes + size <= MAX_BYTES);
        self.bytes += size;
        self.admitted.push_back((now, size));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bursts_and_idr_are_bounded_by_the_rolling_window() {
        let mut budget = VideoBudget::new();
        let start = Instant::now();
        let mut now = start;
        let mut sent: Vec<(Instant, usize)> = Vec::new();
        let mut longest = Duration::ZERO;
        for n in 0..360 {
            let due = start + Duration::from_millis(n * 16);
            now = now.max(due);
            let size = if n % 120 == 0 { 450_000 } else { 48_000 };
            let ready = budget.ready_at(size, now).unwrap();
            longest = longest.max(ready - now);
            now = ready;
            budget.record(size, now);
            sent.push((now, size));
            assert!(
                sent.iter()
                    .filter(|(at, _)| now.saturating_duration_since(*at) < WINDOW)
                    .map(|(_, bytes)| bytes)
                    .sum::<usize>()
                    <= MAX_BYTES
            );
        }
        assert!(longest <= WINDOW);
        assert!(longest > Duration::ZERO);
    }

    #[test]
    fn complete_idr_waits_until_enough_capacity_expires_and_impossible_frame_rejected() {
        let mut budget = VideoBudget::new();
        let t = Instant::now();
        budget.record(MAX_BYTES / 2, t);
        budget.record(MAX_BYTES / 2, t + Duration::from_millis(200));
        let now = t + Duration::from_millis(300);
        assert_eq!(
            budget.ready_at(MAX_BYTES, now),
            Some(t + Duration::from_millis(1200))
        );
        assert_eq!(budget.ready_at(MAX_BYTES + 1, now), None);
        assert_eq!(budget.ready_at(MAX_BYTES / 2, now), Some(t + WINDOW));
    }

    #[test]
    fn high_preset_uniform_20_mbps_has_no_budget_delay() {
        let mut budget = VideoBudget::new();
        let t = Instant::now();
        for n in 0..180 {
            let now = t + Duration::from_nanos(n * 1_000_000_000 / 60);
            let size = 20_000_000 / 8 / 60;
            assert_eq!(budget.ready_at(size, now), Some(now));
            budget.record(size, now);
        }
    }
}
