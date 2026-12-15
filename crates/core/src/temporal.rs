use crate::{field_number as n, js_max, js_min, js_round, number, numeric, round_millis as round};
use serde_json::{json, Value};
pub const MAX_CLOCK_JUMP_SOURCE_BYTES: usize = 64;

pub fn parse_countdown(text: &str, format: &str) -> Option<f64> {
    let s = text.trim_matches(crate::js_whitespace);
    if let Some((a, b)) = s.split_once(':') {
        if format == "ss"
            || !(1..=2).contains(&a.len())
            || b.len() != 2
            || !a.bytes().all(|c| c.is_ascii_digit())
            || !b.bytes().all(|c| c.is_ascii_digit())
            || b.as_bytes()[0] > b'5'
            || (format == "m:ss" && a.len() != 1)
            || (format == "mm:ss" && a.len() != 2)
        {
            return None;
        }
        Some(a.parse::<f64>().ok()? * 60.0 + b.parse::<f64>().ok()?)
    } else if (format == "ss" || format == "auto")
        && (1..=2).contains(&s.len())
        && s.bytes().all(|c| c.is_ascii_digit())
    {
        s.parse::<f64>().ok().filter(|&n| n <= 59.0)
    } else {
        None
    }
}
#[derive(Clone)]
struct Candidate {
    text: String,
    seconds: f64,
    count: usize,
    first: Value,
    best: f64,
}
pub struct ClockJumpDetector {
    source: String,
    min_confidence: f64,
    stable_frames: f64,
    range: [f64; 2],
    format: String,
    candidate: Option<Candidate>,
    confirmed: Option<(String, f64)>,
    last: Option<f64>,
}
impl ClockJumpDetector {
    pub fn new(source: &str, options: Value) -> Self {
        let bounded_source = if source.len() > MAX_CLOCK_JUMP_SOURCE_BYTES {
            let mut end = MAX_CLOCK_JUMP_SOURCE_BYTES;
            while end > 0 && !source.is_char_boundary(end) {
                end -= 1;
            }
            &source[..end]
        } else {
            source
        };
        Self {
            source: bounded_source.into(),
            min_confidence: n(&options, "minConfidence", 0.82),
            stable_frames: js_max(1.0, n(&options, "stableFrames", 2.0)),
            range: [
                options["jumpIntervalRange"]
                    .get(0)
                    .map(number)
                    .unwrap_or(0.4),
                options["jumpIntervalRange"]
                    .get(1)
                    .map(number)
                    .unwrap_or(2.5),
            ],
            format: options["format"].as_str().unwrap_or("auto").into(),
            candidate: None,
            confirmed: None,
            last: None,
        }
    }
    pub fn reset(&mut self) {
        self.candidate = None;
        self.confirmed = None;
        self.last = None;
    }
    pub fn push(&mut self, outcome: Value) -> Value {
        if outcome["status"] != "success" {
            return json!({"event":null});
        }
        let reading = &outcome["reading"];
        let confidence = n(reading, "confidence", f64::NAN);
        if !confidence.is_finite() || confidence < self.min_confidence {
            return json!({"event":null,"dropped":"low-confidence"});
        }
        let text = reading["text"].as_str().unwrap_or("");
        let Some(seconds) =
            parse_countdown(text, &self.format).filter(|&s| s == number(&reading["seconds"]))
        else {
            return json!({"event":null,"dropped":"unparsable"});
        };
        let reading_mt = number(&reading["mediaTime"]);
        let reading_wt = number(&reading["wallTime"]);
        if !reading_mt.is_finite() || !reading_wt.is_finite() {
            return json!({"event":null,"dropped":"abnormal-interval"});
        }
        if let Some(c) = self.candidate.as_mut().filter(|c| c.text == text) {
            c.count += 1;
            c.best = js_max(c.best, confidence);
        } else {
            self.candidate = Some(Candidate {
                text: text.into(),
                seconds,
                count: 1,
                first: reading.clone(),
                best: confidence,
            });
        }
        let c = self.candidate.as_ref().unwrap();
        if (c.count as f64) < self.stable_frames
            || self.confirmed.as_ref().is_some_and(|p| p.0 == c.text)
        {
            return json!({"event":null});
        }
        let prev = self.confirmed.replace((c.text.clone(), c.seconds));
        let Some(prev) = prev else {
            return json!({"event":null});
        };
        if prev.1 - c.seconds != 1.0 {
            self.last = None;
            return json!({"event":null,"dropped":"not-decrement"});
        }
        let mt = number(&c.first["mediaTime"]);
        let wt = number(&c.first["wallTime"]);
        if !mt.is_finite() || !wt.is_finite() {
            return json!({"event":null,"dropped":"abnormal-interval"});
        }
        if let Some(last) = self.last {
            let interval = mt - last;
            if !interval.is_finite() || interval < self.range[0] || interval > self.range[1] {
                self.last = Some(mt);
                return json!({"event":null,"dropped":"abnormal-interval"});
            }
        }
        self.last = Some(mt);
        json!({"event":{"source":self.source,"from":prev.0,"to":c.text,"toSeconds":c.seconds,"mediaTime":mt,"wallTime":wt,"confidence":c.best,"frameIndex":c.first["frameIndex"]}})
    }
}
pub fn clock_anchor_ms(e: &Value) -> f64 {
    number(&e["wallTime"]) + number(&e["toSeconds"]) * 1000.0
}
pub fn median(v: &[f64]) -> f64 {
    if v.is_empty() || v.iter().any(|x| x.is_nan()) {
        return f64::NAN;
    }
    let mut a = v.to_vec();
    a.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let m = a.len() >> 1;
    if a.len() % 2 == 1 {
        a[m]
    } else {
        (a[m - 1] + a[m]) / 2.0
    }
}
fn spread(v: &[f64]) -> f64 {
    if v.iter().any(|x| !x.is_finite()) {
        return f64::NAN;
    }
    if v.len() < 2 {
        return 0.0;
    }
    let (mut min, mut max) = (v[0], v[0]);
    for &n in v {
        if n < min {
            min = n;
        }
        if n > max {
            max = n;
        }
    }
    max - min
}
pub fn estimate_offset(official: &[Value], commentary: &[Value], options: &Value) -> Value {
    let reject = |r: &str| json!({"status":"rejected","reason":r});
    if official.is_empty() {
        return reject("no-official-jump");
    }
    if commentary.is_empty() {
        return reject("no-commentary-jump");
    }
    let oa: Vec<_> = official.iter().map(clock_anchor_ms).collect();
    let ca: Vec<_> = commentary.iter().map(clock_anchor_ms).collect();
    if oa.iter().any(|x| !x.is_finite()) {
        return reject("unstable-official");
    }
    if ca.iter().any(|x| !x.is_finite()) {
        return reject("unstable-commentary");
    }
    let os = spread(&oa) / 1000.0;
    let cs = spread(&ca) / 1000.0;
    let max = n(options, "maxAnchorSpreadSeconds", 0.35);
    if !os.is_finite() || max.is_nan() || os > max {
        return reject("unstable-official");
    }
    if !cs.is_finite() || max.is_nan() || cs > max {
        return reject("unstable-commentary");
    }
    let mut conf = f64::INFINITY;
    for e in official.iter().chain(commentary) {
        let c = number(&e["confidence"]);
        if !c.is_finite() {
            return reject("low-confidence");
        }
        conf = js_min(conf, c);
    }
    let min_conf = n(options, "minConfidence", 0.82);
    if !conf.is_finite() || min_conf.is_nan() || conf < min_conf {
        return reject("low-confidence");
    }
    let residual = (median(&ca) - median(&oa)) / 1000.0;
    let total = n(options, "appliedOffsetSeconds", 0.0) + residual;
    let (official_max, commentary_max) =
        resolve_offset_limits(options.get("maxOffsetSeconds").unwrap_or(&Value::Null));
    let directional_max = if total >= 0.0 {
        official_max
    } else {
        commentary_max
    };
    if !residual.is_finite() || !total.is_finite() || total.abs() > directional_max {
        return reject("out-of-range");
    }
    let deadband = n(options, "deadbandSeconds", 0.1);
    let aligned = deadband.is_finite() && total.abs() <= deadband;
    json!({"status":"ok","residualSeconds":round(residual),"totalOffsetSeconds":round(total),"direction":if aligned{"none"}else if total>0.0{"official"}else{"commentary"},"rewindSeconds":if aligned{0.0}else{round(total.abs())},"confidence":round(conf),"officialAnchorSpread":round(os),"commentaryAnchorSpread":round(cs),"officialEvents":official.len(),"commentaryEvents":commentary.len()})
}
pub fn resolve_offset_limits(limit: &Value) -> (f64, f64) {
    if limit.is_null() {
        return (60.0, 60.0);
    }
    if limit.is_object() && limit.get("$number").is_none() {
        let official = number(&limit["official"]);
        let commentary = number(&limit["commentary"]);
        return (
            if official.is_finite() && official > 0.0 {
                official
            } else {
                60.0
            },
            if commentary.is_finite() && commentary > 0.0 {
                commentary
            } else {
                60.0
            },
        );
    }
    let scalar = number(limit);
    let safe = if scalar.is_finite() && scalar > 0.0 {
        scalar
    } else {
        60.0
    };
    (safe, safe)
}
pub fn clamp_offset_with_limit(offset: f64, limit: &Value) -> f64 {
    if !offset.is_finite() {
        0.0
    } else {
        let (official, commentary) = resolve_offset_limits(limit);
        js_min(official, js_max(-commentary, offset))
    }
}
pub fn clamp_offset(offset: f64, max: f64) -> f64 {
    if !offset.is_finite() {
        0.0
    } else {
        let safe = if max.is_finite() && max > 0.0 {
            max
        } else {
            60.0
        };
        js_min(safe, js_max(-safe, offset))
    }
}
pub fn rewind_for_offset(offset: f64) -> Value {
    json!({"official":numeric(js_max(offset,0.0)),"commentary":numeric(js_max(-offset,0.0))})
}
pub fn offset_from_rewind(rewind: &Value) -> f64 {
    round(number(&rewind["official"]) - number(&rewind["commentary"]))
}
pub fn seekable_range(timebase: &Value) -> Value {
    if timebase["kind"] == "vod" {
        let d = number(&timebase["duration"]);
        json!({"start":0,"end":if d.is_finite(){d.max(0.0)}else{0.0}})
    } else {
        let start = js_max(number(&timebase["seekableStart"]), 0.0);
        let end = js_max(number(&timebase["seekableEnd"]), start);
        json!({"start":numeric(start),"end":numeric(end)})
    }
}
pub fn available_rewind(snapshot: &Value) -> f64 {
    let range = seekable_range(&snapshot["timebase"]);
    js_max(
        number(&snapshot["currentTime"]) - number(&range["start"]),
        0.0,
    )
}
fn safe_live_end(input: &Value, role: &str, start: f64, end: f64) -> f64 {
    let explicit = input
        .get("liveCeilings")
        .and_then(|ceilings| ceilings.get(role))
        .filter(|v| !v.is_null())
        .map(number)
        .filter(|v| v.is_finite());
    let margin = n(input, "liveMarginSeconds", 3.0);
    match explicit {
        Some(ceiling) => js_min(end, js_max(start, ceiling)),
        None => js_max(start, end - js_max(0.0, margin)),
    }
}

fn differential_unplanned_live_lag(input: &Value) -> [f64; 2] {
    let mut unplanned: [Option<f64>; 2] = [None, None];
    for (idx, role) in ["official", "commentary"].iter().enumerate() {
        let snapshot = &input["snapshots"][*role];
        if snapshot.is_null()
            || snapshot["ready"] != true
            || snapshot["timebase"]["kind"] != "live"
        {
            continue;
        }
        let range = seekable_range(&snapshot["timebase"]);
        let start = number(&range["start"]);
        let end = number(&range["end"]);
        let time = number(&snapshot["currentTime"]);
        let safe_end = safe_live_end(input, role, start, end);
        let headroom = js_max(0.0, safe_end - time);
        let floor = input
            .get("liveLagFloors")
            .and_then(|floors| floors.get(*role))
            .filter(|v| !v.is_null())
            .map(number)
            .filter(|v| v.is_finite() && *v > 0.0)
            .unwrap_or(0.0);
        let applied = js_max(0.0, number(&input["applied"][*role]));
        unplanned[idx] = Some(js_max(0.0, headroom - applied - floor));
    }
    match (unplanned[0], unplanned[1]) {
        (Some(o), Some(c)) => {
            let shared = js_min(o, c);
            [js_max(0.0, o - shared), js_max(0.0, c - shared)]
        }
        (o, c) => [o.unwrap_or(0.0), c.unwrap_or(0.0)],
    }
}

pub fn plan_offset_change(input: &Value) -> Value {
    let epsilon = n(input, "epsilon", 0.001);
    let max_offset = input.get("maxOffsetSeconds").unwrap_or(&Value::Null);
    let raw_requested = clamp_offset_with_limit(number(&input["nextOffset"]), max_offset);
    let mut requested = raw_requested;
    let mut absorb_role: Option<&str> = None;
    let mut absorb_amount = 0.0;
    let mut desired = rewind_for_offset(raw_requested);

    if input["absorbLiveLag"] == true {
        let applied_official = number(&input["applied"]["official"]);
        let applied_commentary = number(&input["applied"]["commentary"]);
        let applied_offset = applied_official - applied_commentary;
        let delta = raw_requested - applied_offset;
        let min_absorb = input
            .get("absorbLiveLagMinSeconds")
            .filter(|v| !v.is_null())
            .map(number)
            .filter(|v| v.is_finite() && *v > 0.0)
            .unwrap_or(0.0);
        if delta.abs() >= epsilon {
            let (candidate_role, candidate_idx) = if delta > 0.0 {
                ("commentary", 1)
            } else {
                ("official", 0)
            };
            let diff_lag = differential_unplanned_live_lag(input);
            let available = diff_lag[candidate_idx];
            if available >= min_absorb && available > epsilon {
                let raw_absorb = js_min(delta.abs(), available);
                let direction = if delta > 0.0 { 1.0 } else { -1.0 };
                let next_requested =
                    clamp_offset_with_limit(raw_requested - direction * raw_absorb, max_offset);
                let actual_shift = (raw_requested - next_requested).abs();
                if actual_shift > epsilon && round(actual_shift) > 0.0 {
                    requested = next_requested;
                    absorb_role = Some(candidate_role);
                    absorb_amount = actual_shift;
                }
            }
        }
        let common_rewind = js_min(js_max(applied_official, 0.0), js_max(applied_commentary, 0.0));
        let base_desired = rewind_for_offset(requested);
        desired = json!({
            "official": numeric(common_rewind + number(&base_desired["official"])),
            "commentary": numeric(common_rewind + number(&base_desired["commentary"])),
        });
    }

    let mut seeks = vec![];
    let mut after = input["applied"].clone();
    let mut missing = vec![];
    let mut clamped_any = false;
    for role in ["official", "commentary"] {
        let current = number(&input["applied"][role]);
        let target = number(&desired[role]);
        let role_absorb = if absorb_role == Some(role) {
            absorb_amount
        } else {
            0.0
        };
        let mov = (target - current) - role_absorb;
        if mov.abs() < epsilon {
            after[role] = numeric(current);
            continue;
        }
        let snapshot = &input["snapshots"][role];
        if snapshot.is_null() || snapshot["ready"] != true {
            missing.push(role);
            after[role] = json!(0);
            continue;
        }
        let range = seekable_range(&snapshot["timebase"]);
        let start = number(&range["start"]);
        let end = number(&range["end"]);
        let time = number(&snapshot["currentTime"]);
        let req = time - mov;
        let mut upper_bound = end;
        if snapshot["timebase"]["kind"] == "live" && mov < 0.0 {
            let safe_end = safe_live_end(input, role, start, end);
            // Preserve safety headroom behind live seekableEnd while never snapping backwards.
            upper_bound = js_min(end, js_max(time, safe_end));
        }
        let to = js_min(upper_bound, js_max(start, req));
        let clamped = (to - req).abs() > epsilon;
        if clamped {
            clamped_any = true;
        }
        let raw_actual_absorbed = if role_absorb > 0.0 {
            js_min(role_absorb, js_max(0.0, to - time))
        } else {
            0.0
        };
        let absorbed = if raw_actual_absorbed > epsilon {
            round(raw_actual_absorbed)
        } else {
            0.0
        };
        let effective_absorbed = if absorbed > 0.0 {
            raw_actual_absorbed
        } else {
            0.0
        };
        let mut entry = json!({
            "role": role,
            "from": numeric(round(time)),
            "to": numeric(round(to)),
            "exactTo": numeric(to),
            "requested": numeric(round(req)),
            "clamped": clamped,
            "shortfall": numeric(round((req - to).abs())),
        });
        if absorbed > 0.0 {
            entry["absorbedLiveLag"] = numeric(absorbed);
        }
        seeks.push(entry);
        after[role] = numeric(round(js_max(
            current + (time - to) + effective_absorbed,
            0.0,
        )));
    }
    let mut plan = json!({"requestedOffset":numeric(round(requested)),"effectiveOffset":numeric(offset_from_rewind(&after)),"seeks":seeks,"rewindAfter":after,"limited":clamped_any||!missing.is_empty(),"missingRoles":missing});
    if !missing.is_empty() {
        plan["limitReason"] = json!("not-ready");
    } else if clamped_any {
        plan["limitReason"] = json!("buffer-limit");
    }
    plan
}
pub fn plan_is_complete(plan: &Value, tolerance: f64) -> bool {
    plan["limited"] != true
        && (number(&plan["effectiveOffset"]) - number(&plan["requestedOffset"])).abs() <= tolerance
}
pub fn is_aligned(offset: f64, deadband: f64) -> bool {
    offset.abs() <= deadband
}
pub fn snap_offset_with_limit(value: f64, step: f64, limit: &Value) -> f64 {
    if !value.is_finite() || step <= 0.0 {
        0.0
    } else {
        round(clamp_offset_with_limit(js_round(value / step) * step, limit))
    }
}
pub fn snap_offset(value: f64, step: f64) -> f64 {
    snap_offset_with_limit(value, step, &Value::Null)
}
pub fn describe_offset(offset: f64, deadband: f64) -> String {
    if is_aligned(offset, deadband) {
        "两路已对齐".into()
    } else {
        format!(
            "让{}后退 {} 秒",
            if offset > 0.0 {
                "官方画面"
            } else {
                "国内解说"
            },
            crate::js_to_fixed(offset.abs(), 2)
        )
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    fn reading(text: &str, frame: u32) -> Value {
        json!({"status":"success","reading":{"text":text,"seconds":parse_countdown(text,"auto"),"scores":[1],"confidence":0.95,"mediaTime":frame as f64/30.0,"wallTime":frame as f64*(1000.0/30.0),"frameIndex":frame}})
    }
    fn feed(d: &mut ClockJumpDetector, text: &str, start: u32, n: u32) -> Vec<Value> {
        (start..start + n)
            .map(|i| d.push(reading(text, i)))
            .collect()
    }
    #[test]
    fn parse_formats() {
        for (t, f, want) in [
            ("0:45", "auto", Some(45.0)),
            ("00:45", "mm:ss", Some(45.0)),
            ("12:00", "auto", Some(720.0)),
            ("45", "ss", Some(45.0)),
            ("0:45", "mm:ss", None),
            ("0:61", "auto", None),
            ("4:5", "auto", None),
            ("60", "ss", None),
            ("", "auto", None),
        ] {
            assert_eq!(parse_countdown(t, f), want);
        }
    }
    #[test]
    fn jump_first_frame() {
        let mut d = ClockJumpDetector::new("official", json!({"stableFrames":3}));
        feed(&mut d, "01:00", 0, 4);
        let r = feed(&mut d, "00:59", 30, 4);
        assert_eq!(r[2]["event"]["frameIndex"], 30);
        assert_eq!(r[2]["event"]["mediaTime"], 1.0);
        assert!(r[3]["event"].is_null());
    }
    #[test]
    fn reset_skip_and_failure() {
        let mut d = ClockJumpDetector::new("official", json!({}));
        feed(&mut d, "00:46", 0, 3);
        assert_eq!(feed(&mut d, "00:44", 30, 3)[1]["dropped"], "not-decrement");
        assert!(d.push(json!({"status":"failed"}))["event"].is_null());
        d.reset();
        assert!(feed(&mut d, "00:43", 60, 3)
            .iter()
            .all(|v| v["event"].is_null()));
    }
    #[test]
    fn abnormal_interval() {
        let mut d = ClockJumpDetector::new("official", json!({}));
        feed(&mut d, "00:47", 0, 3);
        assert!(feed(&mut d, "00:46", 30, 3)[1]["event"].is_object());
        assert_eq!(
            feed(&mut d, "00:45", 150, 3)[1]["dropped"],
            "abnormal-interval"
        );
    }
    #[test]
    fn median_vectors() {
        assert_eq!(median(&[3.0, 1.0, 2.0]), 2.0);
        assert_eq!(median(&[4.0, 1.0, 3.0, 2.0]), 2.5);
        assert!(median(&[]).is_nan());
    }
    #[test]
    fn offset_estimates() {
        let o = vec![json!({"wallTime":10000,"toSeconds":45,"confidence":0.95})];
        let c = vec![json!({"wallTime":15000,"toSeconds":45,"confidence":0.95})];
        assert_eq!(
            estimate_offset(&o, &c, &json!({}))["totalOffsetSeconds"],
            5.0
        );
        assert_eq!(
            estimate_offset(&c, &o, &json!({}))["direction"],
            "commentary"
        );
        assert_eq!(
            estimate_offset(&[], &c, &json!({}))["reason"],
            "no-official-jump"
        );
    }
    #[test]
    fn non_finite_inputs_are_rejected_without_mutating_state() {
        let mut d = ClockJumpDetector::new("official", json!({}));
        feed(&mut d, "00:46", 0, 3);
        let mut nan_conf = reading("00:45", 30);
        nan_conf["reading"]["confidence"] = json!({"$number":"NaN"});
        assert_eq!(d.push(nan_conf)["dropped"], "low-confidence");

        // Bad timestamps on 00:45 must be dropped before updating candidate/confirmed state.
        let mut nan_mt = reading("00:45", 30);
        nan_mt["reading"]["mediaTime"] = json!({"$number":"NaN"});
        for _ in 0..3 {
            assert_eq!(d.push(nan_mt.clone())["dropped"], "abnormal-interval");
        }
        let mut inf_wt = reading("00:45", 31);
        inf_wt["reading"]["wallTime"] = json!({"$number":"Infinity"});
        for _ in 0..3 {
            assert_eq!(d.push(inf_wt.clone())["dropped"], "abnormal-interval");
        }
        // Confirmed remains 00:46, so 00:44 is a 2-second skip (not-decrement), NOT a fake 00:45->00:44 jump.
        let skipped = feed(&mut d, "00:44", 60, 3);
        assert!(skipped.iter().all(|v| v["event"].is_null()));
        assert_eq!(skipped[1]["dropped"], "not-decrement");
        // Subsequent valid 00:43 recovers cleanly from 00:44.
        let recovered = feed(&mut d, "00:43", 90, 3);
        assert_eq!(recovered[1]["event"]["from"], "00:44");
        assert_eq!(recovered[1]["event"]["to"], "00:43");

        let valid = vec![json!({"wallTime":10000,"toSeconds":45,"confidence":0.95})];
        let nan_wall = vec![json!({"wallTime":{"$number":"NaN"},"toSeconds":45,"confidence":0.95})];
        let nan_c = vec![json!({"wallTime":10000,"toSeconds":45,"confidence":{"$number":"NaN"}})];
        let mixed_inf_c = vec![
            json!({"wallTime":10000,"toSeconds":45,"confidence":0.95}),
            json!({"wallTime":11000,"toSeconds":44,"confidence":{"$number":"Infinity"}}),
        ];
        assert_eq!(
            estimate_offset(&nan_wall, &valid, &json!({}))["reason"],
            "unstable-official"
        );
        assert_eq!(
            estimate_offset(&valid, &nan_wall, &json!({}))["reason"],
            "unstable-commentary"
        );
        assert_eq!(
            estimate_offset(&nan_c, &valid, &json!({}))["reason"],
            "low-confidence"
        );
        // +Infinity confidence must not be masked by a finite minimum from another event.
        assert_eq!(
            estimate_offset(&mixed_inf_c, &valid, &json!({}))["reason"],
            "low-confidence"
        );
        assert_eq!(
            estimate_offset(&valid, &mixed_inf_c, &json!({}))["reason"],
            "low-confidence"
        );
        assert_eq!(
            estimate_offset(&valid, &valid, &json!({"appliedOffsetSeconds":{"$number":"NaN"}}))
                ["reason"],
            "out-of-range"
        );
        assert!(median(&[1.0, f64::NAN, 3.0]).is_nan());
        // Multi-colon input is rejected without collecting segments.
        assert_eq!(parse_countdown("1:23:45", "auto"), None);
    }
    #[test]
    fn plan_limits_and_noop() {
        let i = json!({"nextOffset":30,"applied":{"official":0,"commentary":0},"snapshots":{"official":{"ready":true,"currentTime":1000,"timebase":{"kind":"live","seekableStart":990,"seekableEnd":1002}}}});
        let p = plan_offset_change(&i);
        assert_eq!(p["effectiveOffset"], 10.0);
        assert_eq!(p["limitReason"], "buffer-limit");
        assert!(!plan_is_complete(&p, 0.05));
        let mut i = i;
        i["nextOffset"] = json!(0);
        assert_eq!(plan_offset_change(&i)["seeks"], json!([]));

        // Live unwind respects default 3s safety margin and explicit liveCeilings.
        let unwind = json!({
            "nextOffset": 0,
            "applied": {"official": 10, "commentary": 0},
            "snapshots": {"official": {"ready": true, "currentTime": 92, "timebase": {"kind": "live", "seekableStart": 0, "seekableEnd": 100}}}
        });
        let p_default = plan_offset_change(&unwind);
        assert_eq!(p_default["seeks"][0]["to"], 97.0);
        assert_eq!(p_default["effectiveOffset"], 5.0);

        let mut with_ceiling = unwind.clone();
        with_ceiling["snapshots"]["official"]["currentTime"] = json!(90);
        with_ceiling["applied"]["official"] = json!(8);
        with_ceiling["liveCeilings"] = json!({"official": 95});
        let p_ceiling = plan_offset_change(&with_ceiling);
        assert_eq!(p_ceiling["seeks"][0]["to"], 95.0);
        assert_eq!(p_ceiling["seeks"][0]["exactTo"], 95.0);
        assert_eq!(p_ceiling["effectiveOffset"], 3.0);

        let sub_ms = json!({
            "nextOffset": 0.01,
            "applied": {"official": 0, "commentary": 0},
            "snapshots": {"official": {"ready": true, "currentTime": 100.0004, "timebase": {"kind": "vod", "duration": 600}}}
        });
        let p_sub_ms = plan_offset_change(&sub_ms);
        assert_eq!(p_sub_ms["seeks"][0]["to"], 99.99);
        assert_eq!(p_sub_ms["seeks"][0]["exactTo"], 99.9904);
    }
    #[test]
    fn plan_absorbs_differential_live_lag_and_preserves_common_rewind() {
        // Douyu commentary lagged 8s behind safe live target (148), official carries 6s rewind.
        let full_absorb = json!({
            "nextOffset": 14,
            "applied": {"official": 6, "commentary": 0},
            "snapshots": {
                "official": {"ready": true, "currentTime": 194, "timebase": {"kind": "live", "seekableStart": 100, "seekableEnd": 203}},
                "commentary": {"ready": true, "currentTime": 140, "timebase": {"kind": "live", "seekableStart": 50, "seekableEnd": 151}}
            },
            "liveCeilings": {"official": 200, "commentary": 148},
            "absorbLiveLag": true
        });
        let p = plan_offset_change(&full_absorb);
        assert_eq!(p["seeks"].as_array().unwrap().len(), 1);
        assert_eq!(p["seeks"][0]["role"], "commentary");
        assert_eq!(p["seeks"][0]["to"], 148.0);
        assert_eq!(p["seeks"][0]["absorbedLiveLag"], 8.0);
        assert_eq!(p["rewindAfter"], json!({"official": 6.0, "commentary": 0.0}));
        assert_eq!(p["requestedOffset"], 6.0);
        assert_eq!(p["effectiveOffset"], 6.0);

        // Common rewind {6, 6} is preserved when absorbing +4s on commentary.
        let common = json!({
            "nextOffset": 4,
            "applied": {"official": 6, "commentary": 6},
            "snapshots": {
                "official": {"ready": true, "currentTime": 194, "timebase": {"kind": "live", "seekableStart": 100, "seekableEnd": 203}},
                "commentary": {"ready": true, "currentTime": 138, "timebase": {"kind": "live", "seekableStart": 50, "seekableEnd": 151}}
            },
            "liveCeilings": {"official": 200, "commentary": 148},
            "absorbLiveLag": true
        });
        let p_common = plan_offset_change(&common);
        assert_eq!(p_common["seeks"].as_array().unwrap().len(), 1);
        assert_eq!(p_common["seeks"][0]["role"], "commentary");
        assert_eq!(p_common["seeks"][0]["to"], 142.0);
        assert_eq!(p_common["seeks"][0]["absorbedLiveLag"], 4.0);
        assert_eq!(p_common["rewindAfter"], json!({"official": 6.0, "commentary": 6.0}));
        assert_eq!(p_common["effectiveOffset"], 0.0);

        // Live+VOD with liveLagFloors preserves intentional linked rewind.
        let floor_protected = json!({
            "nextOffset": 14,
            "applied": {"official": 6, "commentary": 0},
            "snapshots": {
                "official": {"ready": true, "currentTime": 194, "timebase": {"kind": "vod", "duration": 600}},
                "commentary": {"ready": true, "currentTime": 110, "timebase": {"kind": "live", "seekableStart": 0, "seekableEnd": 151}}
            },
            "liveCeilings": {"commentary": 148},
            "liveLagFloors": {"commentary": 30},
            "absorbLiveLag": true
        });
        let p_floor = plan_offset_change(&floor_protected);
        assert_eq!(p_floor["seeks"].as_array().unwrap().len(), 1);
        assert_eq!(p_floor["seeks"][0]["role"], "commentary");
        assert_eq!(p_floor["seeks"][0]["to"], 118.0);
        assert_eq!(p_floor["seeks"][0]["absorbedLiveLag"], 8.0);
        assert_eq!(p_floor["rewindAfter"], json!({"official": 6.0, "commentary": 0.0}));

        // Exact epsilon boundary (binary-exact 0.25) omits absorbedLiveLag and does not partially credit it.
        let at_eps = json!({
            "nextOffset": 1,
            "applied": {"official": 0, "commentary": 0},
            "snapshots": {
                "official": {"ready": true, "currentTime": 200, "timebase": {"kind": "live", "seekableStart": 100, "seekableEnd": 203}},
                "commentary": {"ready": true, "currentTime": 147.75, "timebase": {"kind": "live", "seekableStart": 50, "seekableEnd": 151}}
            },
            "liveCeilings": {"official": 200, "commentary": 148},
            "epsilon": 0.25,
            "absorbLiveLag": true
        });
        let p_eps = plan_offset_change(&at_eps);
        assert_eq!(p_eps["seeks"].as_array().unwrap().len(), 1);
        assert_eq!(p_eps["seeks"][0]["role"], "official");
        assert!(p_eps["seeks"][0].get("absorbedLiveLag").is_none());

        // Common rewind {6, 6} with equal lag or partial 2 s differential absorption must preserve common rewind 6.
        let common_partial = json!({
            "nextOffset": 4,
            "applied": {"official": 6, "commentary": 6},
            "snapshots": {
                "official": {"ready": true, "currentTime": 188, "timebase": {"kind": "live", "seekableStart": 100, "seekableEnd": 200}},
                "commentary": {"ready": true, "currentTime": 136, "timebase": {"kind": "live", "seekableStart": 80, "seekableEnd": 150}}
            },
            "liveCeilings": {"official": 197, "commentary": 147},
            "absorbLiveLag": true,
            "absorbLiveLagMinSeconds": 1
        });
        let p_partial = plan_offset_change(&common_partial);
        assert_eq!(p_partial["requestedOffset"], 2.0);
        assert_eq!(p_partial["rewindAfter"], json!({"official": 8.0, "commentary": 6.0}));
    }
    #[test]
    fn rounding_and_steps() {
        assert_eq!(js_round(-1.5), -1.0);
        assert!(js_round(-0.5).is_sign_negative());
        assert_eq!(snap_offset(3.26, 0.5), 3.5);
        assert_eq!(snap_offset(3.26, 0.05), 3.25);
        assert_eq!(describe_offset(3.42, 0.1), "让官方画面后退 3.42 秒");
        assert_eq!(crate::js_to_fixed(2.55, 1), "2.5");
    }
}
