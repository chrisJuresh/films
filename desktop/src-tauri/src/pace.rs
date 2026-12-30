//! How long to wait before the rest of a film plays through without stopping.

use serde::Deserialize;

use crate::ranges::Ranges;

/// The next missing part must arrive this many seconds before it is needed.
const MARGIN: f64 = 4.0;

/// Measure this many seconds before trusting the speed.
const MEASURE: f64 = 1.5;

/// How the file's size is spread over the film: at `times[i]` seconds the film is
/// `bytes[i]` into the file. Runs from (0, 0) to the film's length and the file's size.
#[derive(Deserialize, Clone, Debug, PartialEq)]
pub struct Profile {
    times: Vec<f64>,
    bytes: Vec<u64>,
}

impl Profile {
    /// Is this a usable description of a file of `total` bytes?
    pub fn fits(&self, total: u64) -> bool {
        self.times.len() == self.bytes.len()
            && self.times.len() >= 2
            && self.times.iter().all(|t| t.is_finite() && *t >= 0.0)
            && self.times.windows(2).all(|t| t[0] <= t[1])
            && self.bytes.windows(2).all(|b| b[0] <= b[1])
            && self.bytes.last() == Some(&total)
    }

    /// For when all we know is how long the film is.
    pub fn even(length: f64, total: u64) -> Profile {
        Profile {
            times: vec![0.0, length],
            bytes: vec![0, total],
        }
    }

    /// The moment in the film that a place in the file belongs to.
    fn time_at(&self, byte: u64) -> f64 {
        let last = self.bytes.len() - 1;
        let next = self.bytes.partition_point(|&b| b < byte).clamp(1, last);
        let (b0, b1) = (self.bytes[next - 1], self.bytes[next]);
        let (t0, t1) = (self.times[next - 1], self.times[next]);
        if b1 <= b0 {
            return t1;
        }
        t0 + (t1 - t0) * (byte.saturating_sub(b0) as f64 / (b1 - b0) as f64).min(1.0)
    }
}

/// What a wait is worked out from.
pub struct View<'a> {
    pub profile: &'a Profile,
    pub have: &'a Ranges,
    /// Where the viewer is, in seconds, and the next byte the player will ask for.
    pub now: f64,
    pub from: u64,
    /// How far into the file we fetch while the film is still waiting to start.
    pub until: u64,
    /// Bytes a second we can count on.
    pub speed: f64,
}

/// Seconds to wait before playing, so that every part arrives before the viewer gets
/// to it. 0 if it can play now.
pub fn wait(view: &View) -> f64 {
    let View { profile, have, .. } = view;
    let total = profile.bytes.last().copied().unwrap_or(0);
    let mut wait: f64 = 0.0;
    let mut missing = 0;
    for (start, end) in have.gaps(view.from, total) {
        let first = profile.bytes.partition_point(|&b| b <= start);
        let within = profile.bytes[first..].iter().copied();
        let moments = within.take_while(|&b| b < end);
        for byte in [start].into_iter().chain(moments).chain([end]) {
            let arrives = (missing + byte - start) as f64 / view.speed;
            let needed = profile.time_at(byte) - view.now;
            wait = wait.max(arrives - needed + MARGIN);
        }
        missing += end - start;
    }
    // Once everything we would fetch beforehand is here, waiting longer gains nothing.
    let rest = have.missing(view.from, view.until.min(total));
    wait.min(rest as f64 / view.speed)
}

/// How fast a film arrives, in bytes a second.
#[derive(Default, Debug)]
pub struct Speed {
    seconds: f64,
    quick: f64,
    steady: f64,
}

impl Speed {
    /// Add a stretch of time during which something was being fetched.
    pub fn add(&mut self, seconds: f64, bytes: u64) {
        if seconds <= 0.0 {
            return;
        }
        let rate = bytes as f64 / seconds;
        let blend = |average: &mut f64, half_life: f64| {
            let keep = 0.5f64.powf(seconds / half_life);
            *average = *average * keep + rate * (1.0 - keep);
        };
        blend(&mut self.quick, 3.0);
        blend(&mut self.steady, 20.0);
        self.seconds += seconds;
    }

    /// A speed to rely on: the lower of the latest and the longer average, with some to
    /// spare. None until there is enough to go by.
    pub fn reliable(&self) -> Option<f64> {
        // The averages start from 0, so scale up what they have seen so far.
        let seen = |half_life: f64| 1.0 - 0.5f64.powf(self.seconds / half_life);
        (self.seconds >= MEASURE)
            .then(|| (self.quick / seen(3.0)).min(self.steady / seen(20.0)) * 0.8)
            .map(|speed| speed.max(1.0))
    }
}

/// What the viewer reads while the film waits. `seconds` is None when we can't tell yet.
pub fn message(seconds: Option<f64>) -> String {
    let about = match seconds {
        None => String::new(),
        Some(s) if s < 87.5 => format!(": about {:.0} s", (s / 5.0).ceil().max(1.0) * 5.0),
        Some(s) if s < 3570.0 => format!(": about {:.0} min", s / 60.0),
        Some(s) => {
            let minutes = (s / 300.0).round() as u64 * 5;
            match (minutes / 60, minutes % 60) {
                (hours, 0) => format!(": about {hours} h"),
                (hours, minutes) => format!(": about {hours} h {minutes} min"),
            }
        }
    };
    format!(
        "Getting far enough ahead to play without stopping{about}\n\
         Press play to start now. It may stop to load later."
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    const MB: u64 = 1_000_000;

    /// A film of 100 s and 100 MB, so 1 MB/s, with these parts here.
    fn even_wait(have: &[(u64, u64)], now: f64, from: u64, speed_mb: f64) -> f64 {
        let have: Vec<_> = have.iter().map(|r| (r.0 * MB, r.1 * MB)).collect();
        wait(&View {
            profile: &Profile::even(100.0, 100 * MB),
            have: &have.into(),
            now,
            from: from * MB,
            until: 100 * MB,
            speed: speed_mb * MB as f64,
        })
    }

    fn close(a: f64, b: f64) -> bool {
        (a - b).abs() < 0.01
    }

    #[test]
    fn no_wait_when_the_rest_is_here_or_comes_in_time() {
        assert_eq!(even_wait(&[(0, 100)], 0.0, 0, 0.001), 0.0);
        assert_eq!(even_wait(&[(40, 100)], 40.0, 40, 0.001), 0.0);
        assert_eq!(even_wait(&[(0, 10)], 0.0, 0, 2.0), 0.0);
    }

    #[test]
    fn a_fast_connection_waits_only_for_the_margin() {
        // Nothing is here, so the first part is 4 s late.
        assert!(close(even_wait(&[], 0.0, 0, 10.0), 4.0));
        assert!(close(even_wait(&[(0, 3)], 0.0, 0, 10.0), 1.0));
        assert_eq!(even_wait(&[(0, 4)], 0.0, 0, 10.0), 0.0);
    }

    #[test]
    fn a_slow_connection_waits_for_the_shortfall() {
        // 100 s to fetch the film twice over, less the 100 s it plays for.
        assert!(close(even_wait(&[], 0.0, 0, 0.5), 104.0));
        assert!(close(even_wait(&[(0, 20)], 0.0, 0, 0.5), 64.0));
        assert!(close(even_wait(&[], 50.0, 50, 0.5), 54.0));
        // What is here further on needn't be fetched, even with gaps around it.
        assert!(close(even_wait(&[(10, 20), (60, 90)], 0.0, 0, 0.5), 44.0));
        // Parts before the viewer don't matter.
        assert!(close(even_wait(&[(0, 50)], 50.0, 50, 0.5), 54.0));
    }

    #[test]
    fn a_busy_scene_is_what_counts() {
        // Quiet, then 40 MB in the ten seconds from 50 s, then quiet again.
        let profile = Profile {
            times: vec![0.0, 50.0, 60.0, 100.0],
            bytes: vec![0, 10 * MB, 50 * MB, 60 * MB],
        };
        let view = |have: &Ranges| {
            wait(&View {
                profile: &profile,
                have,
                now: 0.0,
                from: 0,
                until: 60 * MB,
                speed: 0.7 * MB as f64,
            })
        };
        // The whole film would need 60 / 0.7 = 86 s, less than its 100 s, but 50 MB
        // have to be here after 60 s.
        let expected = 50.0 / 0.7 - 60.0 + MARGIN;
        assert!(close(view(&Ranges::default()), expected));
        // Once the busy scene is here there is no hurry.
        assert_eq!(view(&vec![(0, 50 * MB)].into()), 0.0);
    }

    #[test]
    fn never_waits_for_more_than_is_fetched_beforehand() {
        let view = View {
            profile: &Profile::even(100.0, 100 * MB),
            have: &vec![(0, 5 * MB)].into(),
            now: 0.0,
            from: 0,
            until: 10 * MB,
            speed: 0.1 * MB as f64,
        };
        assert!(close(wait(&view), 50.0));
        let have = &vec![(0, 10 * MB)].into();
        assert_eq!(wait(&View { have, ..view }), 0.0);
    }

    /// Waiting as long as it says really is enough, and noticeably less isn't.
    #[test]
    fn plays_through_after_the_wait() {
        let times: Vec<f64> = (0..=60).map(|i| i as f64 * 10.0).collect();
        let mut bytes = vec![0];
        for i in 0..60u64 {
            let megabytes = [3, 8, 15, 40, 6][(i * 7 % 5) as usize];
            bytes.push(bytes[i as usize] + megabytes * MB);
        }
        let total = *bytes.last().unwrap();
        let profile = Profile { times, bytes };
        assert!(profile.fits(total));
        for speed in [0.3, 0.9, 1.2, 1.6, 4.0].map(|s| s * MB as f64) {
            let waited = wait(&View {
                profile: &profile,
                have: &Ranges::default(),
                now: 0.0,
                from: 0,
                until: total,
                speed,
            });
            // The least time to spare between a part arriving and being needed.
            let spare = |waited: f64| {
                (0..=total / MB)
                    .map(|i| {
                        let byte = i * MB;
                        profile.time_at(byte) + waited - byte as f64 / speed
                    })
                    .fold(f64::INFINITY, f64::min)
            };
            assert!(spare(waited) >= -0.01, "{speed}");
            assert!(spare(waited - MARGIN - 1.0) < 0.0, "{speed}");
        }
    }

    #[test]
    fn checks_the_profile() {
        let profile = |json: &str| serde_json::from_str::<Profile>(json).unwrap();
        let good = profile(r#"{"times":[0,10.5,20],"bytes":[0,5,9]}"#);
        assert!(good.fits(9));
        assert!(!good.fits(10), "of another file");
        assert!((good.time_at(7) - 15.25).abs() < 0.001);
        assert_eq!((good.time_at(0), good.time_at(9)), (0.0, 20.0));
        for bad in [
            r#"{"times":[],"bytes":[]}"#,
            r#"{"times":[0,1],"bytes":[9]}"#,
            r#"{"times":[0,9,5],"bytes":[0,5,9]}"#,
            r#"{"times":[0,5,9],"bytes":[0,10,9]}"#,
        ] {
            assert!(!profile(bad).fits(9), "{bad}");
        }
    }

    #[test]
    fn speed_is_measured_and_careful() {
        let mut speed = Speed::default();
        speed.add(1.0, 1000);
        assert_eq!(speed.reliable(), None);
        speed.add(1.0, 1000);
        assert!(close(speed.reliable().unwrap(), 800.0));
        for _ in 0..60 {
            speed.add(1.0, 1000);
        }
        // It believes a drop at once, but a rise only when it lasts.
        for _ in 0..5 {
            speed.add(1.0, 100);
        }
        assert!(speed.reliable().unwrap() < 400.0);
        for _ in 0..5 {
            speed.add(1.0, 10_000);
        }
        assert!(speed.reliable().unwrap() < 2500.0);
    }

    #[test]
    fn says_how_long() {
        let first = |s| message(s).lines().next().unwrap().to_string();
        let about = |s| first(Some(s)).split_once(": about ").unwrap().1.to_string();
        assert_eq!(
            first(None),
            "Getting far enough ahead to play without stopping"
        );
        assert_eq!(about(0.3), "5 s");
        assert_eq!(about(17.0), "20 s");
        assert_eq!(about(86.0), "90 s");
        assert_eq!(about(88.0), "1 min");
        assert_eq!(about(200.0), "3 min");
        assert_eq!(about(3560.0), "59 min");
        assert_eq!(about(3590.0), "1 h");
        assert_eq!(about(4300.0), "1 h 10 min");
        assert!(message(None).contains("Press play to start now"));
    }
}
