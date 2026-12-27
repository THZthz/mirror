//! Bounds bytes admitted to the video WebSocket writer, including protocol headers.
use std::collections::VecDeque;
use std::time::{Duration, Instant};

use crate::config::ConnectionProfile;

const WINDOW: Duration = Duration::from_secs(1);

pub(super) struct VideoBudget {
    admitted: VecDeque<(Instant, usize)>,
    bytes: usize,
    max_bytes_per_sec: usize,
}

impl VideoBudget {
    pub(super) fn for_profile(profile: ConnectionProfile) -> Self {
        Self {
            admitted: VecDeque::new(),
            bytes: 0,
            max_bytes_per_sec: profile.writer_budget_kbps() as usize * 125,
        }
    }

    /// Retain admissions across changes so switching profiles cannot reset the rolling window.
    pub(super) fn set_profile(&mut self, profile: ConnectionProfile) {
        self.max_bytes_per_sec = profile.writer_budget_kbps() as usize * 125;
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
        if size > self.max_bytes_per_sec {
            return None;
        }
        self.prune(now);
        if self.bytes + size <= self.max_bytes_per_sec {
            return Some(now);
        }
        let mut remaining = self.bytes;
        for &(at, bytes) in &self.admitted {
            remaining -= bytes;
            if remaining + size <= self.max_bytes_per_sec {
                return Some(at + WINDOW);
            }
        }
        unreachable!("a message no larger than the budget fits after all entries expire")
    }

    pub(super) fn record(&mut self, size: usize, now: Instant) {
        self.prune(now);
        debug_assert!(self.bytes + size <= self.max_bytes_per_sec);
        self.bytes += size;
        self.admitted.push_back((now, size));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MAX_BYTES: usize = 23_000_000 / 8;

    #[test]
    fn profile_changes_reprice_pending_frames_without_forgetting_admissions() {
        let now = Instant::now();
        let mut budget = VideoBudget::for_profile(ConnectionProfile::Tunnel);
        budget.record(MAX_BYTES, now);
        assert_eq!(budget.ready_at(1, now), Some(now + WINDOW));
        for profile in [
            ConnectionProfile::WifiLan,
            ConnectionProfile::WiredLan,
            ConnectionProfile::Direct,
        ] {
            budget.set_profile(profile);
            let limit = profile.writer_budget_kbps() as usize * 125;
            assert_eq!(budget.ready_at(limit - MAX_BYTES, now), Some(now));
            assert_eq!(budget.ready_at(limit, now), Some(now + WINDOW));
            assert_eq!(budget.ready_at(limit + 1, now), None);
        }
        budget.set_profile(ConnectionProfile::Tunnel);
        assert_eq!(budget.ready_at(1, now), Some(now + WINDOW));
    }

    #[test]
    fn bursts_and_idr_are_bounded_by_the_rolling_window() {
        let mut budget = VideoBudget::for_profile(ConnectionProfile::Tunnel);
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
        let mut budget = VideoBudget::for_profile(ConnectionProfile::Tunnel);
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
        let mut budget = VideoBudget::for_profile(ConnectionProfile::Tunnel);
        let t = Instant::now();
        for n in 0..180 {
            let now = t + Duration::from_nanos(n * 1_000_000_000 / 60);
            let size = 20_000_000 / 8 / 60;
            assert_eq!(budget.ready_at(size, now), Some(now));
            budget.record(size, now);
        }
    }
}
