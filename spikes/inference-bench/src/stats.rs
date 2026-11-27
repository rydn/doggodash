//! Latency percentiles and process CPU / memory accounting (getrusage via `nix`, no unsafe).

use std::time::Duration;

use serde::Serialize;

#[derive(Debug, Default, Clone, Serialize)]
pub struct Summary {
    pub n: usize,
    pub p50: f64,
    pub p95: f64,
    pub p99: f64,
    pub mean: f64,
    pub max: f64,
}

impl Summary {
    /// Nearest-rank percentiles of `samples` (milliseconds).
    pub fn of(samples: &[f64]) -> Self {
        if samples.is_empty() {
            return Self::default();
        }
        let mut sorted = samples.to_vec();
        sorted.sort_by(f64::total_cmp);
        let rank = |p: f64| {
            // ceil(p * n) as a 1-based rank, computed in integers to stay exact.
            let n = sorted.len();
            let per_mille = (p * 1000.0).round();
            #[allow(
                clippy::cast_possible_truncation,
                clippy::cast_sign_loss,
                reason = "p in 0..=1"
            )]
            let per_mille = per_mille as usize;
            sorted[(per_mille * n).div_ceil(1000).clamp(1, n) - 1]
        };
        Self {
            n: sorted.len(),
            p50: rank(0.50),
            p95: rank(0.95),
            p99: rank(0.99),
            mean: sorted.iter().sum::<f64>() / sorted.len() as f64,
            max: sorted[sorted.len() - 1],
        }
    }
}

/// User + system CPU time of this process, sampled at `start`.
pub struct CpuClock(Duration);

impl CpuClock {
    pub fn start() -> Self {
        Self(process_cpu())
    }

    /// CPU used since `start` as a percentage of one core over `wall` (can exceed 100).
    pub fn percent_since(&self, wall: Duration) -> f64 {
        let used = process_cpu().saturating_sub(self.0);
        100.0 * used.as_secs_f64() / wall.as_secs_f64().max(f64::EPSILON)
    }
}

#[cfg(unix)]
fn process_cpu() -> Duration {
    use nix::sys::resource::{UsageWho, getrusage};
    let Ok(usage) = getrusage(UsageWho::RUSAGE_SELF) else {
        return Duration::ZERO;
    };
    let tv = |t: nix::sys::time::TimeVal| {
        Duration::new(
            u64::try_from(t.tv_sec()).unwrap_or(0),
            u32::try_from(t.tv_usec()).unwrap_or(0) * 1000,
        )
    };
    tv(usage.user_time()) + tv(usage.system_time())
}

#[cfg(not(unix))]
fn process_cpu() -> Duration {
    Duration::ZERO
}

/// Peak resident set size in MB (`ru_maxrss` is bytes on macOS and KiB on Linux).
#[cfg(unix)]
pub fn peak_rss_mb() -> f64 {
    use nix::sys::resource::{UsageWho, getrusage};
    let Ok(usage) = getrusage(UsageWho::RUSAGE_SELF) else {
        return 0.0;
    };
    let raw = usage.max_rss() as f64;
    if cfg!(target_os = "macos") {
        raw / 1e6
    } else {
        raw * 1024.0 / 1e6
    }
}

#[cfg(not(unix))]
pub fn peak_rss_mb() -> f64 {
    0.0
}

#[cfg(test)]
mod tests {
    use super::Summary;

    #[test]
    fn nearest_rank_percentiles() {
        let samples: Vec<f64> = (1..=100).map(f64::from).collect();
        let s = Summary::of(&samples);
        assert_eq!(
            (s.n, s.p50, s.p95, s.p99, s.max),
            (100, 50.0, 95.0, 99.0, 100.0)
        );
        assert!((s.mean - 50.5).abs() < 1e-9);
    }

    #[test]
    fn empty_is_zero() {
        assert_eq!(Summary::of(&[]).n, 0);
    }
}
