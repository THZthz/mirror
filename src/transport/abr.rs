use std::time::{Duration, Instant};

const DECREASE_FACTOR_NUM: u64 = 70;
const DECREASE_FACTOR_DEN: u64 = 100;
const INCREASE_STEP_PERCENT: u64 = 10;
const MIN_FLOOR_KBPS: u32 = 1_500;
const MIN_STEP_KBPS: u32 = 500;

const DECREASE_COOLDOWN: Duration = Duration::from_millis(1_500);
const RECOVERY_STABLE_WINDOW: Duration = Duration::from_secs(4);
const RECOVERY_STEP_INTERVAL: Duration = Duration::from_secs(3);
const DEFAULT_IDR_COOLDOWN: Duration = Duration::from_millis(350);

/// AIMD dynamic bitrate controller that steps down on tunnel congestion and smoothly
/// recovers toward the user's selected preset target once delivery stabilizes.
#[derive(Debug, Clone)]
pub struct AdaptiveBitrateController {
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
        let target_avg = target_avg_kbps.max(MIN_FLOOR_KBPS);
        let target_max = target_max_kbps.max(target_avg);
        Self {
            target_avg_kbps: target_avg,
            target_max_kbps: target_max,
            current_avg_kbps: target_avg,
            current_max_kbps: target_max,
            min_avg_kbps: (target_avg / 4).max(MIN_FLOOR_KBPS).min(target_avg),
            last_congestion_at: None,
            last_decrease_at: None,
            last_increase_at: None,
        }
    }

    pub fn current_bitrates(&self) -> (u32, u32) {
        (self.current_avg_kbps, self.current_max_kbps)
    }

    pub fn target_bitrates(&self) -> (u32, u32) {
        (self.target_avg_kbps, self.target_max_kbps)
    }

    /// Resets target bitrates immediately when the user explicitly selects a new quality preset.
    pub fn set_target(&mut self, target_avg_kbps: u32, target_max_kbps: u32) -> (u32, u32) {
        let target_avg = target_avg_kbps.max(MIN_FLOOR_KBPS);
        let target_max = target_max_kbps.max(target_avg);
        self.target_avg_kbps = target_avg;
        self.target_max_kbps = target_max;
        self.current_avg_kbps = target_avg;
        self.current_max_kbps = target_max;
        self.min_avg_kbps = (target_avg / 4).max(MIN_FLOOR_KBPS).min(target_avg);
        self.last_congestion_at = None;
        self.last_decrease_at = None;
        self.last_increase_at = None;
        self.current_bitrates()
    }

    /// Signals a congestion event (queue backpressure, high unacked lag, or frame drop).
    /// Returns `Some((avg_kbps, max_kbps))` when the encoder bitrate should be reduced.
    pub fn on_congestion(&mut self, now: Instant) -> Option<(u32, u32)> {
        self.last_congestion_at = Some(now);
        if let Some(prev) = self.last_decrease_at
            && now.saturating_duration_since(prev) < DECREASE_COOLDOWN
        {
            return None;
        }
        let next_avg = ((u64::from(self.current_avg_kbps) * DECREASE_FACTOR_NUM)
            / DECREASE_FACTOR_DEN) as u32;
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

    /// Periodic tick called while delivery is healthy (no drops, bounded in-flight lag).
    /// Returns `Some((avg_kbps, max_kbps))` when bitrate ramps back up toward the target.
    pub fn on_healthy_tick(&mut self, now: Instant) -> Option<(u32, u32)> {
        if self.current_avg_kbps >= self.target_avg_kbps {
            return None;
        }
        if let Some(last_cong) = self.last_congestion_at
            && now.saturating_duration_since(last_cong) < RECOVERY_STABLE_WINDOW
        {
            return None;
        }
        if let Some(last_inc) = self.last_increase_at
            && now.saturating_duration_since(last_inc) < RECOVERY_STEP_INTERVAL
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

/// Rate-limits automatic IDR recovery requests so transient tunnel bursts do not trigger
/// back-to-back keyframe storms.
#[derive(Debug, Clone)]
pub struct IdrRecoveryLimiter {
    cooldown: Duration,
    last_idr_at: Option<Instant>,
}

impl Default for IdrRecoveryLimiter {
    fn default() -> Self {
        Self::new(DEFAULT_IDR_COOLDOWN)
    }
}

impl IdrRecoveryLimiter {
    pub fn new(cooldown: Duration) -> Self {
        Self {
            cooldown,
            last_idr_at: None,
        }
    }

    /// Returns `true` if enough time has elapsed since the previous IDR request.
    pub fn allow_auto_idr(&mut self, now: Instant) -> bool {
        if let Some(prev) = self.last_idr_at
            && now.saturating_duration_since(prev) < self.cooldown
        {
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
    fn backs_off_on_congestion_and_recovers_after_stable_window() {
        let start = Instant::now();
        let mut abr = AdaptiveBitrateController::new(9_000, 17_000);
        assert_eq!(abr.current_bitrates(), (9_000, 17_000));

        // First congestion steps down to 70% = 6300 kbps.
        let (avg1, max1) = abr.on_congestion(start).expect("first step down");
        assert_eq!(avg1, 6_300);
        assert!(max1 >= avg1 && max1 < 17_000);

        // Cooldown prevents immediate double-drop.
        assert!(abr.on_congestion(start + Duration::from_millis(500)).is_none());

        // After cooldown, another drop is permitted.
        let (avg2, _) = abr
            .on_congestion(start + Duration::from_secs(2))
            .expect("second step down");
        assert!(avg2 < avg1);

        // Too soon for recovery.
        assert!(abr.on_healthy_tick(start + Duration::from_secs(4)).is_none());

        // After stable window, bitrate steps back up toward 9000 kbps.
        let mut t = start + Duration::from_secs(7);
        let (rec1, _) = abr.on_healthy_tick(t).expect("first recovery step");
        assert!(rec1 > avg2);

        // Repeated stable ticks converge back to target.
        for _ in 0..10 {
            t += Duration::from_secs(4);
            let _ = abr.on_healthy_tick(t);
        }
        assert_eq!(abr.current_bitrates(), (9_000, 17_000));
    }

    #[test]
    fn idr_recovery_limiter_enforces_cooldown() {
        let t0 = Instant::now();
        let mut limiter = IdrRecoveryLimiter::new(Duration::from_millis(350));
        assert!(limiter.allow_auto_idr(t0));
        assert!(!limiter.allow_auto_idr(t0 + Duration::from_millis(100)));
        assert!(limiter.allow_auto_idr(t0 + Duration::from_millis(400)));
    }
}
