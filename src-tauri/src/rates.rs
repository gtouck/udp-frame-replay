use parking_lot::Mutex;
use serde::Serialize;
use std::{
    collections::VecDeque,
    sync::Arc,
    time::{Instant, SystemTime, UNIX_EPOCH},
};

#[derive(Clone, Serialize)]
pub struct Sample {
    at: u64,
    mbps: f64,
    fps: f64,
}

#[derive(Default, Clone, Serialize)]
pub struct History {
    started: bool,
    finished: bool,
    points: VecDeque<Sample>,
}

pub type Shared = Arc<Mutex<History>>;

pub struct Sampler {
    history: Shared,
    start: Instant,
    wall_ms: u64,
    last: Instant,
    bytes: u64,
    frames: u64,
}

impl Sampler {
    pub fn new(history: Shared) -> Self {
        history.lock().started = true;
        let start = Instant::now();
        Self {
            history,
            start,
            wall_ms: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64,
            last: start,
            bytes: 0,
            frames: 0,
        }
    }

    pub fn sample(&mut self, bytes: u64, frames: u64, finished: bool) {
        self.sample_at(Instant::now(), bytes, frames, finished);
    }

    fn sample_at(&mut self, now: Instant, bytes: u64, frames: u64, finished: bool) {
        let secs = now.duration_since(self.last).as_secs_f64();
        let at = self.wall_ms + now.duration_since(self.start).as_millis() as u64;
        let mut h = self.history.lock();
        h.finished = finished;
        if secs > 0.0
            && (!finished
                || bytes != self.bytes
                || frames != self.frames
                || h.points.is_empty()
                || secs >= 0.1)
        {
            h.points.push_back(Sample {
                at,
                mbps: (bytes - self.bytes) as f64 * 8e-6 / secs,
                fps: (frames - self.frames) as f64 / secs,
            });
        }
        while h.points.front().is_some_and(|p| at - p.at > 300_000) || h.points.len() > 301 {
            h.points.pop_front();
        }
        self.bytes = bytes;
        self.frames = frames;
        self.last = now;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn short_session_keeps_last_partial_window() {
        let mut sampler = Sampler::new(Shared::default());
        sampler.sample_at(
            sampler.start + Duration::from_millis(250),
            125_000,
            10,
            true,
        );
        let history = sampler.history.lock();
        assert!(history.started && history.finished);
        assert_eq!(history.points.len(), 1);
        assert_eq!(history.points[0].mbps, 4.0);
        assert_eq!(history.points[0].fps, 40.0);
    }

    #[test]
    fn idle_windows_expire_old_traffic() {
        let mut sampler = Sampler::new(Shared::default());
        for second in 1..=305 {
            sampler.sample_at(sampler.start + Duration::from_secs(second), 1024, 1, false);
        }
        let history = sampler.history.lock();
        assert_eq!(history.points.len(), 301);
        assert!(history.points.iter().all(|p| p.fps == 0.0 && p.mbps == 0.0));
    }
}
