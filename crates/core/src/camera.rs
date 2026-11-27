//! Streamer camera crop: tighten a rough user box to the camera's own rectangle.
//!
//! RGB contrast at two spatial scales preserves chromatic and softly compressed borders.
//! Persistent finite lines, rounded-corner support and joint rectangle closure distinguish
//! a camera from moving game edges and shorter interior objects. Comparable separate
//! rectangles are reported as ambiguous rather than silently selecting or joining them.

use serde::{Deserialize, Serialize};

use crate::RoiRect;

#[derive(Clone, Debug)]
pub struct CameraFrame {
    /// Packed RGBA pixels; alpha is ignored for opaque decoded video frames.
    pub data: Vec<u8>,
    pub width: usize,
    pub height: usize,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CameraTighten {
    pub roi: RoiRect,
    /// Which sides moved to a detected edge: left, top, right, bottom.
    pub found: [bool; 4],
    /// Multiple separate, similarly supported targets require a narrower user selection.
    pub ambiguous: bool,
}

/// RGBA frames of one local analysis region and a rough box in that region's 0..1 space.
pub fn tighten_camera_box(frames: &[CameraFrame], rough: &RoiRect) -> CameraTighten {
    let unchanged = CameraTighten {
        roi: rough.clone(),
        found: [false; 4],
        ambiguous: false,
    };
    let Some(first) = frames.first() else {
        return unchanged;
    };
    let (w, h) = (first.width, first.height);
    let Some(bytes) = w.checked_mul(h).and_then(|n| n.checked_mul(4)) else {
        return unchanged;
    };
    if w < 8
        || h < 8
        || w > 960
        || h > 960
        || !(3..=8).contains(&frames.len())
        || ![rough.x, rough.y, rough.w, rough.h]
            .iter()
            .all(|v| v.is_finite())
        || rough.x < 0.0
        || rough.y < 0.0
        || rough.w <= 0.0
        || rough.h <= 0.0
        || rough.x + rough.w > 1.0 + 1e-9
        || rough.y + rough.h > 1.0 + 1e-9
        || frames
            .iter()
            .any(|f| f.width != w || f.height != h || f.data.len() != bytes)
    {
        return unchanged;
    }
    let [l, t, r, b] = [
        clamp_px(rough.x * w as f64, w),
        clamp_px(rough.y * h as f64, h),
        clamp_px((rough.x + rough.w) * w as f64, w),
        clamp_px((rough.y + rough.h) * h as f64, h),
    ];
    if r <= l + 8 || b <= t + 8 {
        return unchanged;
    }
    let sharp = locate_camera(frames, rough, [l, t, r, b], 1);
    if sharp.ambiguous {
        return sharp;
    }
    let broad = locate_camera(frames, rough, [l, t, r, b], 4);
    if !sharp.found.iter().any(|&side| side) {
        return broad;
    }
    // Fine contrast on a monitor or furniture inside a softly compressed camera must
    // not prevent the enclosing, independently supported camera from being considered.
    // Near-identical detections retain sharp localization rather than the wider filter.
    let encloses = (sharp.roi.x - broad.roi.x) * w as f64 >= 3.0
        && (sharp.roi.y - broad.roi.y) * h as f64 >= 3.0
        && (broad.roi.x + broad.roi.w - sharp.roi.x - sharp.roi.w) * w as f64 >= 3.0
        && (broad.roi.y + broad.roi.h - sharp.roi.y - sharp.roi.h) * h as f64 >= 3.0;
    let edge_limit = FRAME_EDGE_SLACK as f64 + 0.5;
    let complete = (0..4)
        .filter(|&i| {
            broad.found[i]
                || [
                    broad.roi.x * w as f64 <= edge_limit,
                    broad.roi.y * h as f64 <= edge_limit,
                    (1.0 - broad.roi.x - broad.roi.w) * w as f64 <= edge_limit,
                    (1.0 - broad.roi.y - broad.roi.h) * h as f64 <= edge_limit,
                ][i]
        })
        .count()
        == 4;
    if !broad.ambiguous
        && complete
        && encloses
        && broad.roi.w * broad.roi.h > sharp.roi.w * sharp.roi.h * 1.2
    {
        broad
    } else {
        sharp
    }
}

fn locate_camera(
    frames: &[CameraFrame],
    rough: &RoiRect,
    [l, t, r, b]: [usize; 4],
    radius: usize,
) -> CameraTighten {
    let (w, h) = (frames[0].width, frames[0].height);
    let unchanged = CameraTighten {
        roi: rough.clone(),
        found: [false; 4],
        ambiguous: false,
    };
    let vertical = Lines::new(frames, [l, t, r, b], true, radius);
    let horizontal = Lines::new(frames, [l, t, r, b], false, radius);
    let mut lefts = vertical.candidates(-1);
    lefts.push(l);
    let mut rights = vertical.candidates(1);
    rights.push(r);
    let mut tops = horizontal.candidates(-1);
    tops.push(t);
    let mut bottoms = horizontal.candidates(1);
    bottoms.push(b);
    let mut ranked: Vec<Hypothesis> = Vec::new();
    for &nl in &lefts {
        for &nr in &rights {
            if nr <= nl + 12 {
                continue;
            }
            for &nt in &tops {
                for &nb in &bottoms {
                    if nb <= nt + 12 {
                        continue;
                    }
                    let aspect = (nr - nl) as f64 / (nb - nt) as f64;
                    if !(0.45..=3.2).contains(&aspect) {
                        continue;
                    }
                    let mut sides = [
                        vertical.evidence(nl, nt, nb),
                        horizontal.evidence(nt, nl, nr),
                        vertical.evidence(nr, nt, nb),
                        horizontal.evidence(nb, nl, nr),
                    ];
                    // Whether the two sides a side joins both end on it. That places a side
                    // whose own ends blend into the scene, and tells a side of the rectangle
                    // from a line inside it, which the neighbouring sides run straight past.
                    let ends = [
                        Lines::end_on(&horizontal, [nt, nb], nl, false),
                        Lines::end_on(&vertical, [nl, nr], nt, false),
                        Lines::end_on(&horizontal, [nt, nb], nr, true),
                        Lines::end_on(&vertical, [nl, nr], nb, true),
                    ];
                    if sides[0].is_none() && ends[0] {
                        sides[0] = vertical.blended(nl, nt, nb);
                    }
                    if sides[1].is_none() && ends[1] {
                        sides[1] = horizontal.blended(nt, nl, nr);
                    }
                    if sides[2].is_none() && ends[2] {
                        sides[2] = vertical.blended(nr, nt, nb);
                    }
                    if sides[3].is_none() && ends[3] {
                        sides[3] = horizontal.blended(nb, nl, nr);
                    }
                    let moved = [nl != l, nt != t, nr != r, nb != b];
                    let count = moved.iter().filter(|&&m| m).count();
                    if count == 0 || sides.iter().zip(moved).any(|(e, m)| m && e.is_none()) {
                        continue;
                    }
                    // Include rough sides drawn 1..=6 px from the picture boundary, where sample
                    // padding clipped against the real frame edge with no outer gradient available.
                    let frame_sides = [
                        nl == 0 || (nl == l && nl <= FRAME_EDGE_SLACK),
                        nt == 0 || (nt == t && nt <= FRAME_EDGE_SLACK),
                        nr == w || (nr == r && w - nr <= FRAME_EDGE_SLACK),
                        nb == h || (nb == b && h - nb <= FRAME_EDGE_SLACK),
                    ];
                    let passed = [
                        Lines::run_past(&horizontal, [nt, nb], nl, false),
                        Lines::run_past(&vertical, [nl, nr], nt, false),
                        Lines::run_past(&horizontal, [nt, nb], nr, true),
                        Lines::run_past(&vertical, [nl, nr], nb, true),
                    ];
                    // A broken line counts as a side only where its neighbours end on it, and
                    // an incomplete one does not when they run past it: that is a partition
                    // inside the camera. Leaving such a side where the viewer drew it is the
                    // safer reading, and the larger rectangle then wins on area.
                    let supported = (0..4)
                        .filter(|&side| {
                            sides[side].is_some_and(|e| {
                                ends[side] || e.continuous && !(passed[side] && e.coverage < 0.9)
                            })
                        })
                        .count()
                        + frame_sides.iter().filter(|&&f| f).count();
                    if supported < 3 {
                        continue;
                    }
                    // One obscured side is recoverable from three continuous peers. Two
                    // long broken sides often span separate HUD/camera rectangles.
                    let continuous = sides.iter().flatten().filter(|e| e.continuous).count()
                        + frame_sides.iter().filter(|&&f| f).count();
                    if continuous < 3 {
                        continue;
                    }
                    let quality = sides.iter().flatten().map(|e| e.score);
                    let weakest = quality.clone().fold(f64::INFINITY, f64::min);
                    let mean = quality.sum::<f64>() / sides.iter().flatten().count() as f64;
                    // A modest border-closure tie-break, without imposing a webcam aspect ratio.
                    let corners = [(nl, nt), (nr - 1, nt), (nl, nb - 1), (nr - 1, nb - 1)];
                    let spread = (0..3)
                        .map(|channel| {
                            let levels = corners.iter().map(|&(x, y)| {
                                frames
                                    .iter()
                                    .map(|f| f.data[(y * w + x) * 4 + channel] as f64)
                                    .sum::<f64>()
                                    / frames.len() as f64
                            });
                            levels.clone().fold(0.0, f64::max) - levels.fold(255.0, f64::min)
                        })
                        .fold(0.0, f64::max);
                    // Prefer the outer supported rectangle to a closed piece of furniture inside
                    // it. This only ranks rectangles whose individual sides already passed.
                    let retained_area = ((nr - nl) * (nb - nt)) as f64 / ((r - l) * (b - t)) as f64;
                    // A supported fourth side is worth giving up rough-box area for, down to
                    // about half of it. It is not worth everything: a small closed object
                    // inside the camera must not outrank the camera with one unverified side.
                    let score = weakest
                        + mean * 0.15
                        + 0.6 * (-spread / 20.0).exp()
                        + retained_area.ln() * 1.8
                        + supported as f64 * SIDE_WORTH;
                    keep_hypothesis(&mut ranked, (score, [nl, nt, nr, nb]));
                }
            }
        }
    }
    ranked.sort_by(|a, b| b.0.total_cmp(&a.0));
    let Some(&(score, [nl, nt, nr, nb])) = ranked.first() else {
        return unchanged;
    };
    for &(other_score, [ol, ot, or, ob]) in ranked.iter().skip(1) {
        if score - other_score > 0.3 {
            break;
        }
        if overlap([nl, nt, nr, nb], [ol, ot, or, ob]) < 0.45 {
            return CameraTighten {
                ambiguous: true,
                ..unchanged
            };
        }
    }
    // Keep undetected sides in the user's original normalized coordinates. Rounding to
    // analysis pixels must not move a fractional rough side or appear to expand it.
    let nx = if nl == l {
        rough.x
    } else {
        nl as f64 / w as f64
    };
    let ny = if nt == t {
        rough.y
    } else {
        nt as f64 / h as f64
    };
    let right = if nr == r {
        rough.x + rough.w
    } else {
        nr as f64 / w as f64
    };
    let bottom = if nb == b {
        rough.y + rough.h
    } else {
        nb as f64 / h as f64
    };
    CameraTighten {
        roi: RoiRect {
            x: nx,
            y: ny,
            w: right - nx,
            h: bottom - ny,
        },
        found: [nl != l, nt != t, nr != r, nb != b],
        ambiguous: false,
    }
}

type Hypothesis = (f64, [usize; 4]);
/// What one more supported side adds to a rectangle's score, next to `ln(area) * 1.8`.
const SIDE_WORTH: f64 = 1.5;
/// How far past the rough box a line is followed, in sample pixels.
const REACH: usize = 8;
/// Maximum distance in sample pixels for an unmoved rough side to count as touching the soft frame edge.
const FRAME_EDGE_SLACK: usize = 6;
fn overlap([l, t, r, b]: [usize; 4], [ol, ot, or, ob]: [usize; 4]) -> f64 {
    let intersection = r.min(or).saturating_sub(l.max(ol)) * b.min(ob).saturating_sub(t.max(ot));
    let union = (r - l) * (b - t) + (or - ol) * (ob - ot) - intersection;
    intersection as f64 / union as f64
}

fn keep_hypothesis(hypotheses: &mut Vec<Hypothesis>, next: Hypothesis) {
    // A thick/compressed border creates many nearly identical rectangles. Coalesce them
    // so they cannot evict a genuinely separate runner-up from the bounded ambiguity set.
    if let Some(previous) = hypotheses.iter_mut().find(|p| overlap(p.1, next.1) >= 0.85) {
        if next.0 > previous.0 {
            *previous = next;
        }
    } else if hypotheses.len() < 32 {
        hypotheses.push(next);
    } else {
        let weakest = hypotheses
            .iter()
            .enumerate()
            .min_by(|a, b| a.1 .0.total_cmp(&b.1 .0))
            .map(|(i, _)| i)
            .unwrap();
        if next.0 > hypotheses[weakest].0 {
            hypotheses[weakest] = next;
        }
    }
}

/// Prefix sums along finite lines. A lower temporal quartile rejects moving game edges.
/// Each side is tested over the candidate rectangle, never over the whole rough box.
struct Lines {
    origin: usize,
    start: usize,
    length: usize,
    sums: Vec<Vec<f64>>,
    hits: Vec<Vec<usize>>,
    threshold: f64,
}
impl Lines {
    /// Whether line `k` runs beside at least half of line `i`: a blurred edge is one
    /// step spread over neighbouring lines, pixel for pixel.
    fn beside(&self, i: usize, k: usize) -> bool {
        let (a, b) = (&self.hits[i], &self.hits[k]);
        let shared = (0..self.length)
            .filter(|&j| a[j + 1] > a[j] && b[j + 1] > b[j])
            .count();
        shared * 2 >= a[self.length].max(1)
    }
}
#[derive(Clone, Copy)]
struct Evidence {
    score: f64,
    coverage: f64,
    continuous: bool,
}
impl Lines {
    fn new(frames: &[CameraFrame], [l, t, r, b]: [usize; 4], vertical: bool, scale: usize) -> Self {
        // Include the rough sides themselves: an already aligned side can provide real
        // support even though it does not move. Frame-edge sides are known separately.
        // Lines run a little past the rough box, into the margin the sample carries, so a
        // side drawn tight against the camera can still be seen to end at its corners.
        let (origin, end, start, stop) = if vertical {
            (
                l.saturating_sub(1),
                (r + 1).min(frames[0].width),
                t.saturating_sub(REACH),
                (b + REACH).min(frames[0].height),
            )
        } else {
            (
                t.saturating_sub(1),
                (b + 1).min(frames[0].height),
                l.saturating_sub(REACH),
                (r + REACH).min(frames[0].width),
            )
        };
        let length = stop - start;
        let mut gradients = vec![vec![0.0; length]; end - origin - 1];
        let mut typical = Vec::with_capacity(gradients.len() * length);
        for (i, line) in gradients.iter_mut().enumerate() {
            let edge = origin + i + 1;
            for (j, value) in line.iter_mut().enumerate() {
                let point = start + j;
                let mut samples = [0.0; 8];
                for (index, f) in frames.iter().enumerate() {
                    let axis = if vertical { f.width } else { f.height };
                    let radius = scale.min(edge).min(axis - edge);
                    let mut broad: f64 = 0.0;
                    for channel in 0..3 {
                        let at = |position| {
                            f.data[(if vertical {
                                point * f.width + position
                            } else {
                                position * f.width + point
                            }) * 4
                                + channel] as f64
                        };
                        let mut left = 0.0;
                        let mut right = 0.0;
                        for offset in 0..radius {
                            left += at(edge - 1 - offset);
                            right += at(edge + offset);
                        }
                        broad = broad.max((left - right).abs() / radius as f64);
                    }
                    samples[index] = broad;
                }
                samples[..frames.len()].sort_by(f64::total_cmp);
                *value = samples[(frames.len() - 1) / 4];
                typical.push(*value);
            }
        }
        typical.sort_by(f64::total_cmp);
        let threshold = (typical[typical.len() / 2] * 2.5).max(8.0);
        let mut sums = Vec::new();
        let mut hits = Vec::new();
        for line in gradients {
            let mut sum = vec![0.0; length + 1];
            let mut hit = vec![0; length + 1];
            for (i, g) in line.into_iter().enumerate() {
                // Bound the influence of bright HUD pixels on a weak camera edge.
                sum[i + 1] = sum[i]
                    + if g >= threshold {
                        g.min(threshold * 4.0)
                    } else {
                        0.0
                    };
                hit[i + 1] = hit[i] + usize::from(g >= threshold);
            }
            sums.push(sum);
            hits.push(hit);
        }
        Self {
            origin,
            start,
            length,
            sums,
            hits,
            threshold,
        }
    }
    fn evidence(&self, edge: usize, from: usize, to: usize) -> Option<Evidence> {
        if edge <= self.origin
            || edge > self.origin + self.sums.len()
            || from < self.start
            || to > self.start + self.length
            || to <= from
        {
            return None;
        }
        let i = edge - self.origin - 1;
        let a = from - self.start;
        let b = to - self.start;
        let span = (b - a) as f64;
        let coverage = (self.hits[i][b] - self.hits[i][a]) as f64 / span;
        let mean = (self.sums[i][b] - self.sums[i][a]) / span;
        let corner = ((b - a) / 8).max(3).min((b - a) / 3);
        let mut leading = (self.hits[i][a + corner] - self.hits[i][a]) as f64 / corner as f64;
        let mut trailing = (self.hits[i][b] - self.hits[i][b - corner]) as f64 / corner as f64;
        if coverage >= 0.7 {
            // Rounded corners lose short endpoint segments, not the straight central side.
            leading = leading.max(
                (self.hits[i][a + corner * 3] - self.hits[i][a + corner * 2]) as f64
                    / corner as f64,
            );
            trailing = trailing.max(
                (self.hits[i][b - corner * 2] - self.hits[i][b - corner * 3]) as f64
                    / corner as f64,
            );
        }
        // Borderless black camera content can blend into a black game scene in the middle
        // of a side. Both endpoints must still meet the other sides, rather than treating
        // one short furniture line as a complete edge.
        if coverage < 0.35 || leading < 0.6 || trailing < 0.6 || mean < self.threshold {
            None
        } else {
            let bins = 12;
            let mut missing = 0;
            let mut longest_gap = 0;
            for bin in 1..bins - 1 {
                let x = a + (b - a) * bin / bins;
                let y = a + (b - a) * (bin + 1) / bins;
                if (self.hits[i][y] - self.hits[i][x]) * 2 < y - x {
                    missing += 1;
                } else {
                    missing = 0;
                }
                longest_gap = longest_gap.max(missing);
            }
            Some(Evidence {
                score: (mean / self.threshold).ln_1p() * coverage,
                coverage,
                continuous: longest_gap <= 2,
            })
        }
    }
    /// A side whose ends are lost in the scene. Only its neighbours ending on it make it a side.
    fn blended(&self, edge: usize, from: usize, to: usize) -> Option<Evidence> {
        if edge <= self.origin
            || edge > self.origin + self.sums.len()
            || from < self.start
            || to > self.start + self.length
            || to <= from
        {
            return None;
        }
        let i = edge - self.origin - 1;
        let (a, b) = (from - self.start, to - self.start);
        let span = (b - a) as f64;
        let coverage = (self.hits[i][b] - self.hits[i][a]) as f64 / span;
        let mean = (self.sums[i][b] - self.sums[i][a]) / span;
        (coverage >= 0.35 && mean >= self.threshold).then(|| Evidence {
            score: (mean / self.threshold).ln_1p() * coverage,
            coverage,
            continuous: false,
        })
    }
    /// How much of line `edge` is present just before `at` and just past it. `None` when the
    /// line is the frame's edge or the rough box ends too soon to tell.
    fn around(&self, edge: usize, at: usize, forward: bool) -> Option<(f64, f64)> {
        if edge <= self.origin || edge > self.origin + self.sums.len() || at < self.start {
            return None;
        }
        let hits = &self.hits[edge - self.origin - 1];
        let p = at - self.start;
        let window = 8;
        // Two pixels of slack for a rounded or softened corner, then a short look beyond:
        // something else a few pixels away (a caption bar under the camera) is not this line.
        let beyond = 4;
        let (inside, outside) = if forward {
            if p < window || p > self.length {
                return None;
            }
            (
                (p - window, p),
                ((p + 2).min(self.length), (p + 2 + beyond).min(self.length)),
            )
        } else {
            if p + window > self.length {
                return None;
            }
            (
                (p, p + window),
                (p.saturating_sub(2 + beyond), p.saturating_sub(2)),
            )
        };
        if outside.1 < outside.0 + 3 {
            return None;
        }
        let rate = |(a, b): (usize, usize)| (hits[b] - hits[a]) as f64 / (b - a) as f64;
        Some((rate(inside), rate(outside)))
    }
    /// Both lines stop at `at`; one alone is enough when the other cannot be read.
    fn end_on(lines: &Lines, edges: [usize; 2], at: usize, forward: bool) -> bool {
        let stops = edges.map(|edge| {
            lines
                .around(edge, at, forward)
                .map(|(inside, outside)| inside >= 0.6 && outside <= 0.25)
        });
        stops.iter().all(|s| *s != Some(false)) && stops.iter().any(|s| *s == Some(true))
    }
    /// Both lines carry straight on through `at`.
    fn run_past(lines: &Lines, edges: [usize; 2], at: usize, forward: bool) -> bool {
        edges.iter().all(|&edge| {
            lines
                .around(edge, at, forward)
                .is_some_and(|(inside, outside)| inside >= 0.6 && outside >= 0.6)
        })
    }
    fn candidates(&self, outward: i32) -> Vec<usize> {
        // Candidate discovery must see a short visible segment even when the rest of a
        // borderless side blends into the background. Full-side and endpoint tests above
        // still decide whether this line can belong to a rectangle.
        let window = 12.min(self.length);
        let mut strengths = vec![0.0; self.sums.len()];
        let mut scores: Vec<(usize, f64)> = self
            .sums
            .iter()
            .enumerate()
            .filter_map(|(i, sums)| {
                let mut score: f64 = 0.0;
                for a in 0..=self.length - window {
                    let b = a + window;
                    if (self.hits[i][b] - self.hits[i][a]) as f64 >= window as f64 * 0.7 {
                        score = score.max((sums[b] - sums[a]) / window as f64);
                    }
                }
                // A tiny bright HUD fragment must not evict an extended weaker camera side.
                strengths[i] = score;
                let support = self.hits[i][self.length] as f64;
                (score >= self.threshold)
                    .then_some((i, score.min(self.threshold * 2.0) * support.sqrt()))
            })
            .collect();
        scores.sort_by(|a, b| b.1.total_cmp(&a.1));
        let mut kept: Vec<(usize, usize, f64, bool)> = Vec::new();
        // The line that carried a blurred step before its band was centred. The centre of
        // a band can itself be a broken line; the rectangle test then needs the whole one.
        let mut carriers: Vec<usize> = Vec::new();
        for (mut i, score) in scores {
            let carrier = i;
            let level = strengths[i] * 0.8;
            let mut lo = i;
            let mut hi = i;
            // A neighbour belongs to the same blurred step only where it runs beside this
            // line. A short strong fragment elsewhere on the next line is something else and
            // must not pull the boundary off the line that carries it.
            while lo > 0 && i - lo < 6 && strengths[lo - 1] >= level && self.beside(i, lo - 1) {
                lo -= 1;
            }
            while hi + 1 < strengths.len()
                && hi - i < 6
                && strengths[hi + 1] >= level
                && self.beside(i, hi + 1)
            {
                hi += 1;
            }
            let soft = (3..=9).contains(&(hi - lo + 1));
            if soft {
                // A soft step has a band of equal gradients, not a hard outer edge. Its
                // center is the crop boundary; choosing the band's outside includes a halo.
                i = ((lo..=hi).map(|x| x as f64 * strengths[x]).sum::<f64>()
                    / strengths[lo..=hi].iter().sum::<f64>())
                .round() as usize;
                // In an evenly blurred step every line of the band is as long as the next,
                // and the centre stands for all of them.
                let whole = |x: usize| self.hits[x][self.length];
                if i != carrier
                    && whole(i) * 20 < whole(carrier) * 17
                    && carriers.len() < 8
                    && !carriers.contains(&carrier)
                {
                    carriers.push(carrier);
                }
            }
            if let Some((_, chosen, strongest, centered)) =
                kept.iter_mut().find(|(a, _, _, _)| a.abs_diff(i) <= 3)
            {
                if !soft
                    && !*centered
                    && score >= *strongest * 0.5
                    && ((outward < 0 && i < *chosen) || (outward > 0 && i > *chosen))
                {
                    *chosen = i;
                }
            } else if kept.len() < 16 {
                kept.push((i, i, score, soft));
            }
        }
        // Keep the strongest boundary as well as the outward one. Compression may put a
        // short bright fragment one pixel farther out; rectangle support decides which
        // actually spans the full side instead of discarding the correct boundary here.
        kept.into_iter()
            .flat_map(|(anchor, chosen, _, _)| {
                if anchor == chosen {
                    vec![self.origin + chosen + 1]
                } else {
                    vec![self.origin + chosen + 1, self.origin + anchor + 1]
                }
            })
            .chain(carriers.into_iter().map(|i| self.origin + i + 1))
            .collect()
    }
}

fn clamp_px(value: f64, limit: usize) -> usize {
    if !value.is_finite() {
        return 0;
    }
    (value.round().max(0.0) as usize).min(limit)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Image;

    // Preserve the pre-existing monochrome scene fixtures while exercising RGBA input.
    fn tighten_camera_box(frames: &[Image], rough: &RoiRect) -> CameraTighten {
        let frames: Vec<_> = frames
            .iter()
            .map(|frame| CameraFrame {
                width: frame.width,
                height: frame.height,
                data: frame.data.iter().flat_map(|&v| [v, v, v, 255]).collect(),
            })
            .collect();
        super::tighten_camera_box(&frames, rough)
    }

    /// A 320x180 frame: textured "game" everywhere, a camera rectangle at
    /// (100..220, 60..150) with a 2 px light border and moving content inside.
    fn frame(seed: u32, camera: bool) -> Image {
        let (w, h) = (320usize, 180usize);
        let mut data = vec![0u8; w * h];
        let mut state = seed.wrapping_mul(2654435761).wrapping_add(1);
        for (i, px) in data.iter_mut().enumerate() {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            let (x, y) = (i % w, i / w);
            // Game: shifting diagonal stripes plus noise, so no edge is persistent.
            let stripe = (((x + y + seed as usize * 7) / 9) % 2) as u32 * 60;
            *px = (60 + stripe + (state % 40)) as u8;
        }
        if camera {
            for y in 60..150 {
                for x in 100..220 {
                    let border = x < 102 || x >= 218 || y < 62 || y >= 148;
                    data[y * w + x] = if border {
                        235
                    } else {
                        (20 + ((x * 3 + y + seed as usize * 11) % 50)) as u8
                    };
                }
            }
        }
        Image {
            data,
            width: w,
            height: h,
        }
    }

    fn same(a: &RoiRect, b: &RoiRect) -> bool {
        a.x == b.x && a.y == b.y && a.w == b.w && a.h == b.h
    }

    fn px(roi: &RoiRect) -> (i64, i64, i64, i64) {
        let r = |v: f64| v.round() as i64;
        (
            r(roi.x * 320.0),
            r(roi.y * 180.0),
            r((roi.x + roi.w) * 320.0),
            r((roi.y + roi.h) * 180.0),
        )
    }

    #[test]
    fn tightens_a_loose_box_to_the_camera_rectangle() {
        let frames: Vec<_> = (0..6).map(|s| frame(s, true)).collect();
        let rough = RoiRect {
            x: 80.0 / 320.0,
            y: 45.0 / 180.0,
            w: 165.0 / 320.0,
            h: 120.0 / 180.0,
        };
        let result = tighten_camera_box(&frames, &rough);
        assert_eq!(result.found, [true; 4]);
        let (x0, y0, x1, y1) = px(&result.roi);
        assert!(
            (x0 - 100).abs() <= 1 && (y0 - 60).abs() <= 1,
            "{:?}",
            px(&result.roi)
        );
        assert!(
            (x1 - 220).abs() <= 1 && (y1 - 150).abs() <= 1,
            "{:?}",
            px(&result.roi)
        );
    }

    #[test]
    fn keeps_the_rough_box_when_there_is_no_persistent_edge() {
        let frames: Vec<_> = (0..6).map(|s| frame(s, false)).collect();
        let rough = RoiRect {
            x: 0.25,
            y: 0.25,
            w: 0.5,
            h: 0.5,
        };
        let result = tighten_camera_box(&frames, &rough);
        assert_eq!(result.found, [false; 4]);
        assert!(same(&result.roi, &rough));
    }

    #[test]
    fn a_side_drawn_inside_the_camera_is_not_pushed_outward() {
        let frames: Vec<_> = (0..6).map(|s| frame(s, true)).collect();
        // Right side drawn at 200, inside the camera (which ends at 220). There is no edge in
        // that band, so the right side stays exactly where the user put it.
        let rough = RoiRect {
            x: 80.0 / 320.0,
            y: 45.0 / 180.0,
            w: 120.0 / 320.0,
            h: 120.0 / 180.0,
        };
        let result = tighten_camera_box(&frames, &rough);
        assert!(!result.found[2]);
        assert_eq!(px(&result.roi).2, 200);
        let (_, y0, _, y1) = px(&result.roi);
        assert!((y0 - 60).abs() <= 1 && (y1 - 150).abs() <= 1);
    }

    #[test]
    fn an_undetected_fractional_side_keeps_its_original_coordinate() {
        let frames: Vec<_> = (0..6).map(|s| frame(s, true)).collect();
        let rough = RoiRect {
            x: 80.25 / 320.0,
            y: 45.45 / 180.0,
            w: 120.06 / 320.0,
            h: 120.18 / 180.0,
        };
        let result = tighten_camera_box(&frames, &rough);
        assert!(!result.found[2]);
        assert_eq!(result.roi.x + result.roi.w, rough.x + rough.w);
        assert!(result.roi.x >= rough.x && result.roi.y >= rough.y);
        assert!(result.roi.y + result.roi.h <= rough.y + rough.h);
    }

    #[test]
    fn three_already_aligned_sides_support_tightening_the_fourth() {
        let frames: Vec<_> = (0..6).map(|s| frame(s, true)).collect();
        let rough = RoiRect {
            x: 100.0 / 320.0,
            y: 60.0 / 180.0,
            w: 120.0 / 320.0,
            h: 105.0 / 180.0,
        };
        let result = tighten_camera_box(&frames, &rough);
        assert_eq!(result.found, [false, false, false, true]);
        assert_eq!(px(&result.roi), (100, 60, 220, 150));
    }

    #[test]
    fn prefers_the_webcam_shape_over_a_static_hud_edge() {
        // A static bright bar right under the camera (a HUD strip) is as persistent as the
        // camera border; the 4:3 box must win over the taller box that includes the bar.
        let frames: Vec<_> = (0..6)
            .map(|s| {
                let mut f = frame(s, true);
                for y in 150..165 {
                    for x in 100..220 {
                        f.data[y * 320 + x] = 200;
                    }
                }
                f
            })
            .collect();
        let rough = RoiRect {
            x: 85.0 / 320.0,
            y: 48.0 / 180.0,
            w: 150.0 / 320.0,
            h: 125.0 / 180.0,
        };
        let (x0, y0, x1, y1) = px(&tighten_camera_box(&frames, &rough).roi);
        // The bar is flush with the border, so the inner border edge may win by 2 px; what
        // matters is that the bar (to 165) is not taken in.
        assert!(
            (x0 - 100).abs() <= 1
                && (y0 - 60).abs() <= 1
                && (x1 - 220).abs() <= 1
                && (y1 - 150).abs() <= 3,
            "{:?}",
            (x0, y0, x1, y1)
        );
    }

    #[test]
    fn rejects_degenerate_input() {
        let rough = RoiRect {
            x: 0.1,
            y: 0.1,
            w: 0.2,
            h: 0.2,
        };
        assert!(same(&tighten_camera_box(&[], &rough).roi, &rough));
        let tiny = RoiRect {
            x: 0.5,
            y: 0.5,
            w: 0.001,
            h: 0.001,
        };
        assert!(same(
            &tighten_camera_box(&[frame(0, true)], &tiny).roi,
            &tiny
        ));
        let mismatched = vec![
            frame(0, true),
            Image {
                data: vec![0; 16],
                width: 4,
                height: 4,
            },
        ];
        assert_eq!(tighten_camera_box(&mismatched, &rough).found, [false; 4]);
    }

    // Weak, short sides vanish when averaged over the full height/width of a wide rough
    // box. These coordinates are fixture truth, independent of the detector's profiles.
    fn weak_frame(seed: usize, camera: [usize; 4], hud: bool) -> Image {
        let (w, h) = (480, 270);
        let [l, t, r, b] = camera;
        let mut data = vec![0; w * h];
        for y in 0..h {
            for x in 0..w {
                data[y * w + x] = (98 + ((x + y * 3 + seed * 19) % 23)) as u8;
                if x >= l && x < r && y >= t && y < b {
                    let border = x == l || x + 1 == r || y == t || y + 1 == b;
                    data[y * w + x] = if border {
                        140
                    } else {
                        (110 + ((x * 2 + y + seed * 7) % 21)) as u8
                    };
                    // A static vertical object inside the webcam is stronger than its edge.
                    if x == l + 25 && y > t + 5 && y + 5 < b {
                        data[y * w + x] = 220;
                    }
                }
                if hud && x >= l && x < r && y >= b + 6 && y < b + 22 {
                    data[y * w + x] = 210;
                }
            }
        }
        Image {
            width: w,
            height: h,
            data,
        }
    }

    #[test]
    fn short_weak_edges_survive_a_wide_rough_box_and_static_furniture() {
        let truth = [172, 110, 300, 182];
        let frames: Vec<_> = (0..6).map(|s| weak_frame(s, truth, false)).collect();
        let rough = RoiRect {
            x: 40.0 / 480.0,
            y: 30.0 / 270.0,
            w: 370.0 / 480.0,
            h: 210.0 / 270.0,
        };
        assert_camera_truth(&tighten_camera_box(&frames, &rough), truth, 2);
    }

    #[test]
    fn weak_camera_is_not_extended_to_a_brighter_detached_hud() {
        let truth = [100, 95, 260, 185];
        let frames: Vec<_> = (0..6).map(|s| weak_frame(s, truth, true)).collect();
        let rough = RoiRect {
            x: 60.0 / 480.0,
            y: 50.0 / 270.0,
            w: 250.0 / 480.0,
            h: 185.0 / 270.0,
        };
        assert_camera_truth(&tighten_camera_box(&frames, &rough), truth, 2);
    }

    #[test]
    fn a_borderless_side_can_blend_in_the_middle_but_must_close_at_both_ends() {
        let truth = [172, 110, 300, 182];
        let frames: Vec<_> = (0..6)
            .map(|s| {
                let mut f = weak_frame(s, truth, false);
                // Most of the right boundary shares the background level. Its endpoint
                // segments remain visible; unrelated interior lines are still stronger.
                for y in 116..158 {
                    f.data[y * 480 + 299] = f.data[y * 480 + 300];
                }
                // A short bright fragment next to the bottom must not suppress the true
                // full-length boundary before the rectangle support test runs.
                for x in 200..216 {
                    f.data[182 * 480 + x] = 240;
                }
                f
            })
            .collect();
        let rough = RoiRect {
            x: 100.0 / 480.0,
            y: 65.0 / 270.0,
            w: 270.0 / 480.0,
            h: 165.0 / 270.0,
        };
        assert_camera_truth(&tighten_camera_box(&frames, &rough), truth, 2);
    }

    #[test]
    fn outer_weak_side_beats_a_complete_stronger_furniture_partition() {
        let truth = [172, 110, 300, 182];
        let frames: Vec<_> = (0..6)
            .map(|s| {
                let mut f = weak_frame(s, truth, false);
                for y in 110..182 {
                    f.data[y * 480 + 234] = 220;
                }
                for y in 116..158 {
                    f.data[y * 480 + 299] = f.data[y * 480 + 300];
                }
                f
            })
            .collect();
        let rough = RoiRect {
            x: 100.0 / 480.0,
            y: 65.0 / 270.0,
            w: 270.0 / 480.0,
            h: 165.0 / 270.0,
        };
        assert_camera_truth(&tighten_camera_box(&frames, &rough), truth, 2);
    }

    #[test]
    fn a_supported_top_side_beats_extra_unverified_rough_box_area() {
        let truth = [0, 95, 160, 185];
        let frames: Vec<_> = (0..6).map(|s| weak_frame(s, truth, false)).collect();
        let rough = RoiRect {
            x: 0.0,
            y: 50.0 / 270.0,
            w: 220.0 / 480.0,
            h: 180.0 / 270.0,
        };
        let result = tighten_camera_box(&frames, &rough);
        let actual = [
            result.roi.x * 480.0,
            result.roi.y * 270.0,
            (result.roi.x + result.roi.w) * 480.0,
            (result.roi.y + result.roi.h) * 270.0,
        ]
        .map(|p| p.round() as usize);
        assert_eq!(actual, truth);
        assert_eq!(result.found, [false, true, true, true]);
    }

    #[test]
    fn rectangular_camera_does_not_require_a_fixed_webcam_aspect() {
        let truth = [110, 75, 260, 175]; // 3:2, a common cropped camera picture.
        let frames: Vec<_> = (0..6).map(|s| weak_frame(s, truth, false)).collect();
        let rough = RoiRect {
            x: 70.0 / 480.0,
            y: 45.0 / 270.0,
            w: 230.0 / 480.0,
            h: 165.0 / 270.0,
        };
        assert_camera_truth(&tighten_camera_box(&frames, &rough), truth, 2);
    }

    fn edges(result: &CameraTighten) -> [i64; 4] {
        [
            result.roi.x * 480.0,
            result.roi.y * 270.0,
            (result.roi.x + result.roi.w) * 480.0,
            (result.roi.y + result.roi.h) * 270.0,
        ]
        .map(|p| p.round() as i64)
    }

    // Found on a real broadcast: the camera's top and bottom ran straight past a wall edge
    // inside it, and the box stopped at the wall whenever the right side was drawn tight.
    #[test]
    fn a_partition_the_other_sides_run_past_does_not_cut_a_tightly_drawn_camera() {
        let truth = [172, 110, 300, 182];
        let frames: Vec<_> = (0..6)
            .map(|s| {
                let mut f = weak_frame(s, truth, false);
                // A wall edge over most of the height, stronger than the camera's own sides.
                for y in 110..168 {
                    f.data[y * 480 + 234] = 220;
                }
                // The lower end of the right side is lost against the scene.
                for y in 150..182 {
                    f.data[y * 480 + 299] = f.data[y * 480 + 300];
                }
                f
            })
            .collect();
        for right in [300.0, 303.0, 320.0] {
            let rough = RoiRect {
                x: 150.0 / 480.0,
                y: 90.0 / 270.0,
                w: (right - 150.0) / 480.0,
                h: 110.0 / 270.0,
            };
            let [l, t, r, b] = edges(&tighten_camera_box(&frames, &rough));
            assert!(
                (l - 172).abs() <= 2 && (t - 110).abs() <= 2,
                "{right}: {l} {t}"
            );
            assert!((b - 182).abs() <= 2, "{right}: bottom {b}");
            assert!(r >= 298, "{right}: cut at {r}");
        }
    }

    #[test]
    fn a_closed_object_inside_does_not_outrank_the_camera_with_one_side_left_alone() {
        let truth = [172, 110, 300, 182];
        let frames: Vec<_> = (0..6)
            .map(|s| {
                let mut f = weak_frame(s, truth, false);
                // A bright framed picture on the wall behind the streamer.
                for y in 126..160 {
                    for x in 240..280 {
                        if x == 240 || x == 279 || y == 126 || y == 159 {
                            f.data[y * 480 + x] = 230;
                        }
                    }
                }
                f
            })
            .collect();
        // The left side is drawn inside the camera: nothing supports it, and it stays.
        let rough = RoiRect {
            x: 185.0 / 480.0,
            y: 90.0 / 270.0,
            w: 145.0 / 480.0,
            h: 110.0 / 270.0,
        };
        let result = tighten_camera_box(&frames, &rough);
        assert_eq!(edges(&result), [185, 110, 300, 182], "{:?}", result.found);
        assert_eq!(result.found, [false, true, true, true]);
    }

    // A few strong pixels on the line next to a side must not drag the side onto a line
    // between them; the real edge at 140 was reported at 138 and then failed as a side.
    #[test]
    fn a_fragment_on_a_neighbouring_line_does_not_move_the_side() {
        let truth = [172, 110, 300, 182];
        let frames: Vec<_> = (0..6)
            .map(|s| {
                let mut f = weak_frame(s, truth, false);
                for x in 296..299 {
                    for y in 92..106 {
                        f.data[y * 480 + x] = if x % 2 == 0 { 235 } else { 20 };
                    }
                }
                f
            })
            .collect();
        let rough = RoiRect {
            x: 150.0 / 480.0,
            y: 88.0 / 270.0,
            w: 170.0 / 480.0,
            h: 112.0 / 270.0,
        };
        assert_camera_truth(&tighten_camera_box(&frames, &rough), truth, 1);
    }

    #[test]
    fn corner_camera_drawn_within_soft_edge_slack_tightens_and_counts_as_complete() {
        let truth = [0, 0, 160, 110];
        let frames: Vec<_> = (0..6)
            .map(|s| {
                let mut f = weak_frame(s, truth, false);
                // Soften the outer camera border so scale=4 broad localization must enclose
                // a sharp interior monitor rectangle via `complete == true`.
                for x in 0..160 {
                    for (dy, v) in [(108, 132u8), (109, 124), (110, 114), (111, 106)] {
                        f.data[dy * 480 + x] = v;
                    }
                }
                for y in 0..110 {
                    for (dx, v) in [(158, 132u8), (159, 124), (160, 114), (161, 106)] {
                        f.data[y * 480 + dx] = v;
                    }
                }
                for y in 20..65 {
                    for x in 24..90 {
                        if x == 24 || x == 89 || y == 20 || y == 64 {
                            f.data[y * 480 + x] = 235;
                        }
                    }
                }
                f
            })
            .collect();
        // Rough box starts 3 px inside both corner picture edges (after sample padding clipped at 0).
        let rough = RoiRect {
            x: 3.0 / 480.0,
            y: 3.0 / 270.0,
            w: 195.0 / 480.0,
            h: 140.0 / 270.0,
        };
        let result = tighten_camera_box(&frames, &rough);
        assert_eq!(result.found, [false, false, true, true]);
        let [l, t, r, b] = edges(&result);
        assert_eq!((l, t), (3, 3));
        assert!((r - 160).abs() <= 3 && (b - 110).abs() <= 3, "got {r}x{b}");
    }

    #[test]
    fn inset_camera_near_corner_still_snaps_to_its_real_outer_borders() {
        let truth = [12, 12, 160, 110];
        let frames: Vec<_> = (0..6).map(|s| weak_frame(s, truth, false)).collect();
        let rough = RoiRect {
            x: 3.0 / 480.0,
            y: 3.0 / 270.0,
            w: 190.0 / 480.0,
            h: 135.0 / 270.0,
        };
        assert_camera_truth(&tighten_camera_box(&frames, &rough), truth, 2);
    }

    fn assert_camera_truth(result: &CameraTighten, truth: [usize; 4], tolerance: i64) {
        let actual = [
            result.roi.x * 480.0,
            result.roi.y * 270.0,
            (result.roi.x + result.roi.w) * 480.0,
            (result.roi.y + result.roi.h) * 270.0,
        ]
        .map(|p| p.round() as i64);
        let errors: Vec<_> = actual
            .iter()
            .zip(truth)
            .map(|(a, b)| (a - b as i64).abs())
            .collect();
        assert!(
            errors.iter().all(|&error| error <= tolerance),
            "actual={actual:?}, truth={truth:?}, errors={errors:?}, found={:?}",
            result.found
        );
        assert_eq!(result.found, [true; 4]);
    }
}
