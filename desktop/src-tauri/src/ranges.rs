//! Which parts of a file have arrived.

use serde::{Deserialize, Serialize};

/// Byte ranges, each `start..end`: sorted, never empty, with a gap between any two.
#[derive(Serialize, Deserialize, Clone, Default, Debug, PartialEq)]
#[serde(from = "Vec<(u64, u64)>", into = "Vec<(u64, u64)>")]
pub struct Ranges(Vec<(u64, u64)>);

impl From<Vec<(u64, u64)>> for Ranges {
    fn from(list: Vec<(u64, u64)>) -> Ranges {
        let mut ranges = Ranges::default();
        for (start, end) in list {
            ranges.insert(start, end);
        }
        ranges
    }
}

impl From<Ranges> for Vec<(u64, u64)> {
    fn from(ranges: Ranges) -> Self {
        ranges.0
    }
}

impl Ranges {
    pub fn insert(&mut self, mut start: u64, mut end: u64) {
        if start >= end {
            return;
        }
        // Everything this touches becomes one range with it.
        let first = self.0.partition_point(|r| r.1 < start);
        let last = self.0.partition_point(|r| r.0 <= end);
        if first < last {
            start = start.min(self.0[first].0);
            end = end.max(self.0[last - 1].1);
        }
        self.0.splice(first..last, [(start, end)]);
    }

    pub fn remove(&mut self, start: u64, end: u64) {
        if start >= end {
            return;
        }
        let first = self.0.partition_point(|r| r.1 <= start);
        let last = self.0.partition_point(|r| r.0 < end);
        if first < last {
            let left = (self.0[first].0, start);
            let right = (end, self.0[last - 1].1);
            let rest = [left, right].into_iter().filter(|r| r.0 < r.1);
            self.0.splice(first..last, rest);
        }
    }

    pub fn iter(&self) -> impl DoubleEndedIterator<Item = (u64, u64)> + '_ {
        self.0.iter().copied()
    }

    pub fn len(&self) -> u64 {
        self.iter().map(|(start, end)| end - start).sum()
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// How far it goes on without a gap from `at`; `at` itself if that byte isn't here.
    pub fn until(&self, at: u64) -> u64 {
        let next = self.0.partition_point(|r| r.1 <= at);
        self.0
            .get(next)
            .filter(|r| r.0 <= at)
            .map_or(at, |range| range.1)
    }

    /// The missing parts of `from..to`, in order.
    pub fn gaps(&self, from: u64, to: u64) -> impl Iterator<Item = (u64, u64)> + '_ {
        let first = self.0.partition_point(|r| r.1 <= from);
        let after = self.0[first..].iter().copied().chain([(to, to)]);
        let mut at = from;
        after
            .map(move |(start, end)| {
                let gap = (at, start.min(to));
                at = at.max(end);
                gap
            })
            .filter(|gap| gap.0 < gap.1)
    }

    pub fn missing(&self, from: u64, to: u64) -> u64 {
        self.gaps(from, to).map(|(start, end)| end - start).sum()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ranges(list: &[(u64, u64)]) -> Ranges {
        list.to_vec().into()
    }

    #[test]
    fn joins_what_touches() {
        let mut r = Ranges::default();
        r.insert(10, 20);
        r.insert(30, 40);
        r.insert(5, 5);
        assert_eq!(r, ranges(&[(10, 20), (30, 40)]));
        r.insert(20, 25);
        assert_eq!(r, ranges(&[(10, 25), (30, 40)]));
        r.insert(24, 30);
        assert_eq!(r, ranges(&[(10, 40)]));
        r.insert(0, 100);
        assert_eq!((r.len(), r.iter().count()), (100, 1));
    }

    #[test]
    fn removes_parts() {
        let mut r = ranges(&[(0, 10), (20, 30), (40, 50)]);
        r.remove(5, 45);
        assert_eq!(r, ranges(&[(0, 5), (45, 50)]));
        r.remove(1, 2);
        assert_eq!(r, ranges(&[(0, 1), (2, 5), (45, 50)]));
        r.remove(5, 45);
        assert_eq!(r.len(), 9);
    }

    #[test]
    fn finds_gaps() {
        let r = ranges(&[(10, 20), (30, 40)]);
        let gaps = |from, to| r.gaps(from, to).collect::<Vec<_>>();
        assert_eq!(gaps(0, 50), [(0, 10), (20, 30), (40, 50)]);
        assert_eq!(gaps(15, 25), [(20, 25)]);
        assert_eq!(gaps(12, 18), []);
        assert_eq!(gaps(50, 60), [(50, 60)]);
        assert_eq!(gaps(35, 35), []);
        assert_eq!(r.missing(0, 50), 30);
        assert_eq!(Ranges::default().missing(0, 7), 7);
        let until = |at| r.until(at);
        assert_eq!((until(9), until(10), until(19)), (9, 20, 20));
        assert_eq!((until(20), until(45)), (20, 45));
    }

    /// Against a plain list of bytes.
    #[test]
    fn agrees_with_a_simple_model() {
        let (mut r, mut model) = (Ranges::default(), [false; 64]);
        let mut seed = 7u64;
        let mut random = |n: u64| {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(11);
            (seed >> 33) % n
        };
        for _ in 0..5000 {
            let (a, b, here) = (random(64), random(65), random(5) < 3);
            if here {
                r.insert(a, b);
            } else {
                r.remove(a, b);
            }
            for byte in &mut model[a as usize..b.max(a) as usize] {
                *byte = here;
            }
            let count = model.iter().filter(|&&here| here).count() as u64;
            assert_eq!((r.len(), r.missing(0, 64)), (count, 64 - count));
            assert!(r.0.windows(2).all(|w| w[0].1 < w[1].0));
            assert_eq!(r.until(a) > a, model[a as usize]);
        }
    }

    #[test]
    fn saved_as_a_plain_list() {
        let r = ranges(&[(0, 5), (9, 12)]);
        assert_eq!(serde_json::to_string(&r).unwrap(), "[[0,5],[9,12]]");
        assert_eq!(serde_json::from_str::<Ranges>("[[9,12],[0,5]]").unwrap(), r);
    }
}
