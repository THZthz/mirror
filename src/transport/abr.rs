use std::collections::VecDeque;
use std::time::{Duration, Instant};

use crate::config::ConnectionProfile;

const DECREASE_FACTOR_NUM: u64 = 75;
const DECREASE_FACTOR_DEN: u64 = 100;
const INCREASE_STEP_PERCENT: u64 = 15;
const MIN_FLOOR_KBPS: u32 = 1_000;
const MIN_STEP_KBPS: u32 = 600;

const DECREASE_COOLDOWN: Duration = Duration::from_millis(2_000);
const BASELINE_RTT_WINDOW: Duration = Duration::from_secs(30);
const MAX_TRACKED_INFLIGHT: usize = 64;
const BLOAT_CONFIRM_SAMPLES: u8 = 2;
const STARTUP_WINDOW_MS: u32 = 350;
const DRAINED_INFLIGHT_THRESHOLD: u32 = 2;

struct DeliveryPolicy {
    bloat: Duration,
    min_inflight: u32,
    max_inflight: u32,
    headroom: u32,
    idr_cooldown: Duration,
    stable_window: Duration,
    recovery_interval: Duration,
}

impl ConnectionProfile {
    fn delivery_policy(self) -> DeliveryPolicy {
        let (bloat, min_inflight, max_inflight, headroom, idr, stable, interval) = match self {
            Self::Tunnel => (180, 12, 28, 8, 600, 3_000, 2_000),
            Self::WifiLan => (80, 6, 20, 5, 250, 1_500, 1_000),
            Self::WiredLan => (45, 4, 16, 3, 150, 1_000, 750),
            Self::Direct => (30, 3, 14, 2, 120, 750, 500),
        };
        DeliveryPolicy {
            bloat: Duration::from_millis(bloat),
            min_inflight,
            max_inflight,
            headroom,
            idr_cooldown: Duration::from_millis(idr),
            stable_window: Duration::from_millis(stable),
            recovery_interval: Duration::from_millis(interval),
        }
    }
}

/// AIMD dynamic bitrate controller that steps down on congestion and smoothly
/// recovers toward the user's selected preset target once delivery stabilizes.
#[derive(Debug, Clone)]
pub struct AdaptiveBitrateController {
    profile: ConnectionProfile,
    target_avg_kbps: u32,
    target_max_kbps: u32,
    current_avg_kbps: u32,
    current_max_kbps: u32,
    min_avg_kbps: u32,
    last_congestion_at: Option<Instant>,
    last_decrease_at: Option<Instant>,
    last_increase_at: Option<Instant>,
}

impl AdaptiveBitrateController {
    pub fn new(target_avg_kbps: u32, target_max_kbps: u32) -> Self {
        let target_avg = target_avg_kbps.max(1_500);
        let target_max = target_max_kbps.max(target_avg);
        Self {
            profile: ConnectionProfile::default(),
            target_avg_kbps: target_avg,
            target_max_kbps: target_max,
            current_avg_kbps: target_avg,
            current_max_kbps: target_max,
            min_avg_kbps: Self::compute_floor(target_avg),
            last_congestion_at: None,
            last_decrease_at: None,
            last_increase_at: None,
        }
    }

    pub fn set_profile(&mut self, profile: ConnectionProfile) {
        self.profile = profile;
    }

    fn compute_floor(target_avg: u32) -> u32 {
        MIN_FLOOR_KBPS.min(target_avg)
    }

    pub fn current_bitrates(&self) -> (u32, u32) {
        (self.current_avg_kbps, self.current_max_kbps)
    }

    pub fn target_bitrates(&self) -> (u32, u32) {
        (self.target_avg_kbps, self.target_max_kbps)
    }

    /// Resets target bitrates immediately when the user explicitly selects a new quality preset.
    pub fn set_target(&mut self, target_avg_kbps: u32, target_max_kbps: u32) -> (u32, u32) {
        let target_avg = target_avg_kbps.max(1_500);
        let target_max = target_max_kbps.max(target_avg);
        self.target_avg_kbps = target_avg;
        self.target_max_kbps = target_max;
        self.min_avg_kbps = Self::compute_floor(target_avg);
        self.reset_to_target()
    }

    /// Restores current bitrates back to the active preset target (e.g. after a codec or scale change).
    pub fn reset_to_target(&mut self) -> (u32, u32) {
        self.current_avg_kbps = self.target_avg_kbps;
        self.current_max_kbps = self.target_max_kbps;
        self.last_congestion_at = None;
        self.last_decrease_at = None;
        self.last_increase_at = None;
        self.current_bitrates()
    }

    /// Records the end of a drain pause so time spent draining is not mistaken for healthy
    /// streaming by `on_healthy_tick()`.
    pub fn note_drain_exit(&mut self, now: Instant) {
        self.last_congestion_at = Some(now);
    }

    /// Signals a congestion event (queue backpressure, bufferbloat, or frame drop).
    /// Returns `Some((avg_kbps, max_kbps))` when the encoder bitrate should be reduced.
    pub fn on_congestion(&mut self, now: Instant) -> Option<(u32, u32)> {
        self.last_congestion_at = Some(now);
        if let Some(prev) = self.last_decrease_at
            && now.saturating_duration_since(prev) < DECREASE_COOLDOWN
        {
            return None;
        }
        let next_avg =
            ((u64::from(self.current_avg_kbps) * DECREASE_FACTOR_NUM) / DECREASE_FACTOR_DEN) as u32;
        let clamped_avg = next_avg.max(self.min_avg_kbps);
        if clamped_avg == self.current_avg_kbps {
            return None;
        }
        self.current_avg_kbps = clamped_avg;
        self.current_max_kbps = self.scaled_max_for(clamped_avg);
        self.last_decrease_at = Some(now);
        self.last_increase_at = Some(now);
        Some(self.current_bitrates())
    }

    /// Periodic tick called while delivery is healthy (no drops, bounded queuing delay).
    /// Returns `Some((avg_kbps, max_kbps))` when bitrate ramps back up toward the target.
    pub fn on_healthy_tick(&mut self, now: Instant) -> Option<(u32, u32)> {
        if self.current_avg_kbps >= self.target_avg_kbps {
            return None;
        }
        if let Some(last_cong) = self.last_congestion_at
            && now.saturating_duration_since(last_cong)
                < self.profile.delivery_policy().stable_window
        {
            return None;
        }
        if let Some(last_inc) = self.last_increase_at
            && now.saturating_duration_since(last_inc)
                < self.profile.delivery_policy().recovery_interval
        {
            return None;
        }

        let step = ((u64::from(self.target_avg_kbps) * INCREASE_STEP_PERCENT) / 100) as u32;
        let next_avg = (self.current_avg_kbps + step.max(MIN_STEP_KBPS)).min(self.target_avg_kbps);
        if next_avg == self.current_avg_kbps {
            return None;
        }
        self.current_avg_kbps = next_avg;
        self.current_max_kbps = self.scaled_max_for(next_avg);
        self.last_increase_at = Some(now);
        Some(self.current_bitrates())
    }

    fn scaled_max_for(&self, avg_kbps: u32) -> u32 {
        let scaled = (u64::from(avg_kbps) * u64::from(self.target_max_kbps))
            / u64::from(self.target_avg_kbps.max(1));
        (scaled as u32).max(avg_kbps).min(self.target_max_kbps)
    }
}

/// Ordinary ACK delay includes writing, network delivery, decoding and draw submission.
/// Pressure ACKs retire outstanding work without contributing a delay sample.
#[derive(Debug, Default)]
pub struct RttAckTracker {
    profile: ConnectionProfile,
    sent_frames: VecDeque<(u32, Instant, usize)>,
    rtt_samples: VecDeque<(Instant, Duration)>,
    latest_rtt: Option<Duration>,
    consecutive_bloat_acks: u8,
    first_sent_seq: Option<u32>,
    min_valid_seq: u32,
    last_acked_seq: u32,
    has_ack: bool,
    pressure_reported_at: Option<Instant>,
}

impl RttAckTracker {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set_profile(&mut self, profile: ConnectionProfile) {
        if self.profile != profile {
            self.profile = profile;
            self.pressure_reported_at = None;
            self.rtt_samples.clear();
            self.clear_queueing_sample();
        }
    }

    pub fn reset(&mut self, min_valid_seq: u32) {
        self.sent_frames.clear();
        self.rtt_samples.clear();
        self.latest_rtt = None;
        self.consecutive_bloat_acks = 0;
        self.first_sent_seq = None;
        self.min_valid_seq = min_valid_seq;
        self.has_ack = false;
        self.pressure_reported_at = None;
    }

    pub fn record_sent(&mut self, seq: u32, now: Instant, bytes: usize) {
        if self.first_sent_seq.is_none() {
            self.first_sent_seq = Some(seq);
        }
        if self.sent_frames.len() >= MAX_TRACKED_INFLIGHT {
            self.sent_frames.pop_front();
        }
        self.sent_frames.push_back((seq, now, bytes));
    }

    pub fn record_ack(&mut self, seq: u32, now: Instant) {
        self.record_feedback(seq, now, false);
    }

    /// A client stall can explain a recent delay, but cannot mask a sustained loss of ACKs.
    pub fn client_pressure(&self, now: Instant) -> bool {
        self.pressure_reported_at
            .is_some_and(|at| now.saturating_duration_since(at) < Duration::from_millis(250))
    }

    pub fn record_feedback(&mut self, seq: u32, now: Instant, client_pressure: bool) {
        if seq < self.min_valid_seq || (self.has_ack && seq < self.last_acked_seq) {
            return;
        }
        self.last_acked_seq = seq;
        self.has_ack = true;

        let mut matched_sent_at = None;
        while let Some(&(front_seq, sent_at, _)) = self.sent_frames.front() {
            if front_seq <= seq {
                self.sent_frames.pop_front();
                if front_seq == seq {
                    matched_sent_at = Some(sent_at);
                }
            } else {
                break;
            }
        }

        if let Some(sent_at) = matched_sent_at {
            // Release acknowledged bytes while excluding local stalls from network delay.
            self.pressure_reported_at = client_pressure.then_some(now);
            if client_pressure {
                self.clear_queueing_sample();
                return;
            }
            let rtt = now.saturating_duration_since(sent_at);
            self.latest_rtt = Some(rtt);
            self.rtt_samples.push_back((now, rtt));
            self.prune_samples(now);
            if self.queueing_delay() > self.profile.delivery_policy().bloat {
                self.consecutive_bloat_acks = self.consecutive_bloat_acks.saturating_add(1);
            } else {
                self.consecutive_bloat_acks = 0;
            }
        }
    }

    fn prune_samples(&mut self, now: Instant) {
        while let Some(&(ts, _)) = self.rtt_samples.front() {
            if now.saturating_duration_since(ts) > BASELINE_RTT_WINDOW {
                self.rtt_samples.pop_front();
            } else {
                break;
            }
        }
    }

    pub fn baseline_rtt(&self) -> Option<Duration> {
        self.rtt_samples.iter().map(|&(_, rtt)| rtt).min()
    }

    pub fn latest_rtt(&self) -> Option<Duration> {
        self.latest_rtt
    }

    pub fn queueing_delay(&self) -> Duration {
        match (self.latest_rtt, self.baseline_rtt()) {
            (Some(latest), Some(base)) => latest.saturating_sub(base),
            _ => Duration::ZERO,
        }
    }

    /// Computes an RTT-aware in-flight frame budget (`ceil(baseline_rtt * fps) + headroom`)
    /// so higher-RTT tunnels (e.g. SakuraFrp at 70-140 ms) do not false-trigger congestion.
    pub fn max_inflight_frames(&self, fps: u32) -> u32 {
        let base_ms = self
            .baseline_rtt()
            .map(|d| d.as_secs_f64() * 1000.0)
            .unwrap_or(20.0);
        let bdp_frames = ((base_ms * f64::from(fps.max(1))) / 1000.0).ceil() as u32;
        let policy = self.profile.delivery_policy();
        bdp_frames
            .saturating_add(policy.headroom)
            .clamp(policy.min_inflight, policy.max_inflight)
    }

    /// Resets in-flight tracking when resuming from a drain while preserving `baseline_rtt`
    /// so stale unacked frames from before the drain cannot immediately re-trigger another drain.
    pub fn reset_inflight_keep_baseline(&mut self, min_valid_seq: u32) {
        self.sent_frames.clear();
        self.latest_rtt = None;
        self.consecutive_bloat_acks = 0;
        self.first_sent_seq = None;
        self.min_valid_seq = min_valid_seq;
        self.has_ack = false;
        self.pressure_reported_at = None;
    }

    pub fn has_ack(&self) -> bool {
        self.has_ack
    }

    /// Clears the latest RTT sample after draining a congested pipe so the stale peak RTT
    /// from the drained burst does not immediately re-trigger congestion on the recovery IDR.
    pub fn clear_queueing_sample(&mut self) {
        self.latest_rtt = None;
        self.consecutive_bloat_acks = 0;
    }

    /// Returns the number of unacknowledged frames currently in flight.
    pub fn inflight_frames(&self, next_seq: u32) -> u32 {
        if self.has_ack {
            next_seq
                .saturating_sub(1)
                .saturating_sub(self.last_acked_seq)
        } else if let Some(first) = self.first_sent_seq {
            next_seq.saturating_sub(first)
        } else {
            0
        }
    }

    /// Returns true once in-flight unacknowledged frames have drained low enough to safely
    /// transmit a recovery IDR keyframe without compounding TCP bufferbloat.
    pub fn is_drained(&self, next_seq: u32, peak_kbps: u32) -> bool {
        if !self.has_ack {
            return self.first_sent_seq.is_none();
        }
        self.inflight_frames(next_seq) <= DRAINED_INFLIGHT_THRESHOLD
            && !self.exceeds_baseline_bytes(peak_kbps)
    }

    fn delivery_window(&self, fps: u32) -> u32 {
        // Draining resets sequence accounting independently of the learned path delay.
        if !self.rtt_samples.is_empty() {
            return self.max_inflight_frames(fps);
        }
        let policy = self.profile.delivery_policy();
        fps.saturating_mul(STARTUP_WINDOW_MS)
            .div_ceil(1_000)
            .clamp(policy.min_inflight, policy.max_inflight)
    }

    /// Returns `(inflight, max_inflight, baseline_rtt_ms, queueing_delay_ms)` for diagnostics.
    pub fn diagnostic(&self, next_seq: u32, fps: u32) -> (u32, u32, u64, u64) {
        let inflight = self.inflight_frames(next_seq);
        let max_inflight = self.delivery_window(fps);
        let baseline_ms = self
            .baseline_rtt()
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let queueing_ms = self.queueing_delay().as_millis() as u64;
        (inflight, max_inflight, baseline_ms, queueing_ms)
    }

    fn exceeds_baseline_bytes(&self, peak_kbps: u32) -> bool {
        let baseline = self
            .baseline_rtt()
            .unwrap_or_default()
            .max(Duration::from_millis(20));
        self.pending_bytes() as u128 > u128::from(peak_kbps) * baseline.as_millis() / 8
    }

    pub fn pending_bytes(&self) -> usize {
        self.sent_frames.iter().map(|(_, _, bytes)| bytes).sum()
    }

    pub fn oldest_pending_age(&self, now: Instant) -> Duration {
        self.sent_frames
            .front()
            .map_or(Duration::ZERO, |(_, at, _)| {
                now.saturating_duration_since(*at)
            })
    }

    /// Enforce the frame window even without timely feedback. Below the window, require
    /// repeated recent late ACKs AND live work that is itself overdue. A late paint can
    /// arrive after a burst has already drained; cutting rate then cannot empty the pipe.
    pub fn is_congested(&self, next_seq: u32, fps: u32, now: Instant, peak_kbps: u32) -> bool {
        if !self.has_ack || self.rtt_samples.is_empty() {
            return self.inflight_frames(next_seq) >= self.delivery_window(fps);
        }
        let inflight = self.inflight_frames(next_seq);
        let exceeds_window = inflight > self.max_inflight_frames(fps);
        if exceeds_window {
            return true;
        }
        if self.consecutive_bloat_acks < BLOAT_CONFIRM_SAMPLES {
            return false;
        }
        let Some(&(last_ack, _)) = self.rtt_samples.back() else {
            return false;
        };
        let baseline = self.baseline_rtt().unwrap_or_default();
        let fresh_for = baseline.clamp(Duration::from_millis(250), Duration::from_secs(1));
        if now.saturating_duration_since(last_ack) > fresh_for
            || self.oldest_pending_age(now) <= baseline + self.profile.delivery_policy().bloat / 2
        {
            return false;
        }
        // A few ordinary frames are normal, but even one unusually large, overdue IDR
        // can carry more bytes than a full baseline delivery window.

        inflight > DRAINED_INFLIGHT_THRESHOLD || self.exceeds_baseline_bytes(peak_kbps)
    }
}

/// Rate-limits automatic IDR recovery requests so transient tunnel bursts do not trigger
/// back-to-back keyframe storms.
#[derive(Debug, Clone)]
pub struct IdrRecoveryLimiter {
    cooldown: Duration,
    last_idr_at: Option<Instant>,
}

impl Default for IdrRecoveryLimiter {
    fn default() -> Self {
        Self::new(ConnectionProfile::default().delivery_policy().idr_cooldown)
    }
}

impl IdrRecoveryLimiter {
    pub fn new(cooldown: Duration) -> Self {
        Self {
            cooldown,
            last_idr_at: None,
        }
    }

    pub fn set_profile(&mut self, profile: ConnectionProfile) {
        self.cooldown = profile.delivery_policy().idr_cooldown;
    }

    pub fn remaining(&self, now: Instant) -> Duration {
        self.last_idr_at.map_or(Duration::ZERO, |prev| {
            self.cooldown
                .saturating_sub(now.saturating_duration_since(prev))
        })
    }

    /// Returns `true` if enough time has elapsed since the previous IDR request.
    pub fn allow_auto_idr(&mut self, now: Instant) -> bool {
        if !self.remaining(now).is_zero() {
            return false;
        }
        self.last_idr_at = Some(now);
        true
    }

    /// Records an immediate IDR emitted for a user or reconfiguration event.
    pub fn record_forced_idr(&mut self, now: Instant) {
        self.last_idr_at = Some(now);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tunnel_startup_and_drain_exit_cover_the_delivery_time_at_each_frame_rate() {
        let now = Instant::now();
        let delay = Duration::from_millis(188);
        for (fps, startup, learned) in [(60, 21, 20), (90, 28, 25), (120, 28, 28)] {
            let mut tracker = RttAckTracker::new();
            tracker.set_profile(ConnectionProfile::Tunnel);
            assert_eq!(tracker.diagnostic(1, fps).1, startup);
            tracker.record_sent(1, now, 1200);
            tracker.record_feedback(1, now + delay, true);
            assert_eq!(tracker.diagnostic(2, fps).1, startup);
            tracker.reset(1);
            let count = (188 * fps).div_ceil(1_000);
            for seq in 1..=count {
                tracker.record_sent(seq, now, 1200);
                assert!(!tracker.is_congested(seq + 1, fps, now + delay, 24_000));
            }
            tracker.record_ack(count, now + delay);
            tracker.reset_inflight_keep_baseline(count + 1);
            assert!(!tracker.has_ack());
            assert_eq!(tracker.diagnostic(count + 1, fps), (0, learned, 188, 0));
            for seq in count + 1..=count + learned {
                tracker.record_sent(seq, now + delay, 1200);
                assert_eq!(
                    tracker.is_congested(seq + 1, fps, now + delay, 24_000),
                    seq == count + learned
                );
            }
            tracker.reset(count + learned + 1);
            assert_eq!(tracker.diagnostic(count + learned + 1, fps).1, startup);
        }
    }

    #[test]
    fn client_pressure_retires_bytes_without_training_network_delay() {
        let mut tracker = RttAckTracker::new();
        tracker.set_profile(ConnectionProfile::Direct);
        let start = Instant::now();
        tracker.record_sent(1, start, 100);
        tracker.record_ack(1, start + Duration::from_millis(5));
        for seq in 2..=4 {
            tracker.record_sent(seq, start, 500_000);
        }
        let late = start + Duration::from_millis(200);
        tracker.record_feedback(2, late, true);
        tracker.record_feedback(3, late, true);
        assert!(tracker.client_pressure(late));
        assert!(!tracker.client_pressure(late + Duration::from_secs(1)));
        assert_eq!(tracker.pending_bytes(), 500_000);
        assert_eq!(tracker.baseline_rtt(), Some(Duration::from_millis(5)));
        assert_eq!(tracker.latest_rtt(), None);
        assert!(!tracker.is_congested(5, 60, late, 100_000));
        assert!(tracker.is_congested(10, 60, late, 100_000));
        tracker.record_ack(4, late);
        assert!(!tracker.client_pressure(late));
        assert_eq!(tracker.pending_bytes(), 0);
    }

    #[test]
    fn backs_off_on_congestion_and_recovers_after_stable_window() {
        let start = Instant::now();
        let mut abr = AdaptiveBitrateController::new(9_000, 17_000);
        assert_eq!(abr.current_bitrates(), (9_000, 17_000));

        // First congestion steps down to 75% = 6750 kbps.
        let (avg1, max1) = abr.on_congestion(start).expect("first step down");
        assert_eq!(avg1, 6_750);
        assert!(max1 >= avg1 && max1 < 17_000);

        // Cooldown prevents immediate double-drop.
        assert!(abr.on_congestion(start + Duration::from_secs(1)).is_none());

        // After cooldown, another drop is permitted, never falling below floor (1000 kbps).
        let (avg2, _) = abr
            .on_congestion(start + Duration::from_secs(3))
            .expect("second step down");
        assert!(avg2 < avg1);
        assert!(avg2 >= 1_000);

        // Reset restores target immediately (e.g., on codec switch).
        assert_eq!(abr.reset_to_target(), (9_000, 17_000));

        // Drop once, wait for stable window, then recover back to target.
        let t_drop = start + Duration::from_secs(10);
        let _ = abr.on_congestion(t_drop);
        assert!(
            abr.on_healthy_tick(t_drop + Duration::from_secs(1))
                .is_none()
        );
        let mut t = t_drop + Duration::from_secs(4);
        for _ in 0..8 {
            let _ = abr.on_healthy_tick(t);
            t += Duration::from_secs(3);
        }
        assert_eq!(abr.current_bitrates(), (9_000, 17_000));
    }

    #[test]
    fn rtt_tracker_scales_inflight_budget_for_tunnel_rtt_and_detects_bufferbloat() {
        let t0 = Instant::now();
        let mut tracker = RttAckTracker::new();

        // Simulate steady 100 ms SakuraFrp tunnel RTT at 60 fps.
        tracker.record_sent(1, t0, 1200);
        tracker.record_ack(1, t0 + Duration::from_millis(100));
        assert_eq!(tracker.baseline_rtt(), Some(Duration::from_millis(100)));
        // BDP at 100 ms * 60 fps = 6 frames + 8 headroom = 14 frames allowed.
        assert_eq!(tracker.max_inflight_frames(60), 14);
        // 12 frames in flight is normal over a 100 ms tunnel (not congested).
        assert!(!tracker.is_congested(14, 60, t0 + Duration::from_millis(540), 20_000));
        // 16 frames in flight exceeds the BDP window.
        assert!(tracker.is_congested(18, 60, t0 + Duration::from_millis(540), 20_000));

        // Sustained queueing bloat (two consecutive ACKs > 180 ms above baseline) triggers congestion.
        tracker.record_sent(12, t0 + Duration::from_millis(200), 1200);

        assert!(!tracker.is_congested(13, 60, t0 + Duration::from_millis(540), 20_000));
        tracker.record_sent(13, t0 + Duration::from_millis(216), 1200);

        let now = t0 + Duration::from_millis(540);

        for seq in 14..=16 {
            tracker.record_sent(seq, t0 + Duration::from_millis(300), 1200);
        }
        tracker.record_ack(12, t0 + Duration::from_millis(520));
        tracker.record_ack(13, now);
        assert!(tracker.is_congested(17, 60, now, 20_000)); // Three other frames still overdue.
        assert!(!tracker.is_congested(17, 60, now + Duration::from_secs(1), 20_000)); // Stale ACK.
        tracker.record_ack(16, now);

        // Once in-flight frames drain and stale peak RTT is cleared, stream can resume cleanly.
        assert!(tracker.is_drained(17, 20_000));
        tracker.clear_queueing_sample();
        assert!(!tracker.is_congested(14, 60, t0 + Duration::from_millis(540), 20_000));

        // Reset ignores stale pre-reconfigure ACKs and enforces pre-ACK startup burst cap.
        tracker.reset(20);
        tracker.record_ack(15, t0 + Duration::from_millis(600));
        assert!(!tracker.is_congested(25, 60, t0 + Duration::from_millis(540), 20_000));

        // Bound the startup burst even when no ACK arrives.
        for seq in 20..41 {
            tracker.record_sent(seq, t0 + Duration::from_millis(700), 1200);
        }
        assert!(tracker.is_congested(41, 60, t0 + Duration::from_millis(540), 20_000));
        assert!(!tracker.is_drained(41, 20_000));

        // Drain-exit reset preserves baseline RTT but clears stale pre-drain inflight gaps.
        tracker.record_ack(20, t0 + Duration::from_millis(820));
        assert!(tracker.baseline_rtt().is_some());
        tracker.reset_inflight_keep_baseline(40);
        assert!(tracker.baseline_rtt().is_some());
        assert!(!tracker.is_congested(41, 60, t0 + Duration::from_millis(540), 20_000));
        // Stale ACK from before drain exit is ignored.
        tracker.record_ack(25, t0 + Duration::from_millis(900));
        assert!(!tracker.is_congested(42, 60, t0 + Duration::from_millis(540), 20_000));
    }

    #[test]
    fn late_decode_acks_on_a_drained_stream_do_not_collapse_high_quality() {
        let start = Instant::now();
        let mut t = RttAckTracker::new();
        let mut abr = AdaptiveBitrateController::new(14_000, 20_000);
        // Replay sparse bursts with observed 188ms floor and 244ms excess delivery delay.
        // Only one small frame remains at each decision, well within the WAN window.
        for i in 0..8u32 {
            let a = start + Duration::from_secs(u64::from(i) * 4);
            let seq = 1 + i * 4;
            t.record_sent(seq, a, 1200);
            t.record_ack(seq, a + Duration::from_millis(188));
            t.record_sent(seq + 1, a + Duration::from_millis(200), 1200);
            t.record_sent(seq + 2, a + Duration::from_millis(216), 1200);
            t.record_ack(seq + 1, a + Duration::from_millis(632));
            t.record_sent(seq + 3, a + Duration::from_millis(640), 1200);
            let now = a + Duration::from_millis(648);
            t.record_ack(seq + 2, now);
            assert_eq!(t.diagnostic(seq + 4, 60), (1, 20, 188, 244));
            if t.is_congested(seq + 4, 60, now, 20_000) {
                abr.on_congestion(now);
            }
        }
        assert_eq!(abr.current_bitrates(), (14_000, 20_000));
    }

    #[test]
    fn one_overdue_large_frame_is_real_byte_pressure() {
        let mut t = RttAckTracker::new();
        let a = Instant::now();
        t.record_sent(1, a, 1200);
        t.record_ack(1, a + Duration::from_millis(188));
        t.record_sent(2, a + Duration::from_millis(200), 1200);
        t.record_sent(3, a + Duration::from_millis(216), 1200);
        t.record_sent(4, a + Duration::from_millis(230), 600_000);
        t.record_ack(2, a + Duration::from_millis(632));
        let now = a + Duration::from_millis(648);
        t.record_ack(3, now);
        assert_eq!(t.diagnostic(5, 60), (1, 20, 188, 244));
        assert!(t.is_congested(5, 60, now, 20_000));
        assert!(!t.is_drained(5, 20_000));
    }

    #[test]
    fn delivery_limits_and_recovery_follow_live_profile_changes() {
        let mut tracker = RttAckTracker::new();
        let mut abr = AdaptiveBitrateController::new(9_000, 17_000);
        let mut limiter = IdrRecoveryLimiter::default();
        let start = Instant::now();
        for (profile, min, max, bloat, cooldown, stable, interval) in [
            (ConnectionProfile::Tunnel, 12, 28, 180, 600, 3000, 2000),
            (ConnectionProfile::WifiLan, 6, 20, 80, 250, 1500, 1000),
            (ConnectionProfile::WiredLan, 4, 16, 45, 150, 1000, 750),
            (ConnectionProfile::Direct, 3, 14, 30, 120, 750, 500),
        ] {
            tracker.set_profile(profile);
            tracker.reset(1);
            tracker.record_sent(1, start, 10);
            tracker.record_ack(1, start + Duration::from_millis(1));
            assert_eq!(tracker.max_inflight_frames(60), min);
            assert_eq!(
                profile.delivery_policy().bloat,
                Duration::from_millis(bloat)
            );
            tracker.reset(2);
            tracker.record_sent(2, start, 10);
            tracker.record_ack(2, start + Duration::from_millis(100));
            assert!(tracker.max_inflight_frames(60) < tracker.max_inflight_frames(120));
            assert_eq!(tracker.max_inflight_frames(240), max);

            limiter.set_profile(profile);
            limiter.record_forced_idr(start);
            assert_eq!(limiter.remaining(start), Duration::from_millis(cooldown));
            abr.set_profile(profile);
            abr.reset_to_target();
            assert!(abr.on_congestion(start).is_some());
            let first = start + Duration::from_millis(stable);
            let second = first + Duration::from_millis(interval);
            for at in [first, second] {
                assert!(abr.on_healthy_tick(at - Duration::from_millis(1)).is_none());
                assert!(abr.on_healthy_tick(at).is_some());
            }
            assert_eq!(abr.current_bitrates(), (9_000, 17_000));
        }
    }

    #[test]
    fn idr_recovery_limiter_enforces_cooldown() {
        let t0 = Instant::now();
        let mut limiter = IdrRecoveryLimiter::new(Duration::from_millis(1_000));
        assert!(limiter.allow_auto_idr(t0));
        assert!(!limiter.allow_auto_idr(t0 + Duration::from_millis(400)));
        assert!(limiter.allow_auto_idr(t0 + Duration::from_millis(1_100)));
    }
}
