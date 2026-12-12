use crate::*;
use serde::de::{self, DeserializeOwned, DeserializeSeed, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fmt;
use std::io::Write;

pub const MAX_JSON_DEPTH: usize = 32;
pub const MAX_DISPATCH_CONTROL_JSON_BYTES: usize = 1024 * 1024;
pub const MAX_DISPATCH_SMALL_OUTPUT_BYTES: usize = 64 * 1024;
pub const MAX_DISPATCH_IMAGE_JSON_BYTES: usize = 32 * 1024 * 1024;
pub const MAX_DISPATCH_IMAGE_OUTPUT_BYTES: usize = 17 * 1024 * 1024;
pub const MAX_DISPATCH_SEGMENT_OUTPUT_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_DISPATCH_PROFILE_JSON_BYTES: usize = 1024 * 1024;
pub const MAX_DISPATCH_TEMPLATES_JSON_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_DISPATCH_MATCH_JSON_BYTES: usize = 9 * 1024 * 1024;
pub const MAX_DISPATCH_RECOGNIZE_JSON_BYTES: usize = 42 * 1024 * 1024;
pub const MAX_DISPATCH_BITMAP_ARRAY_JSON_BYTES: usize = 17 * 1024 * 1024;
pub const MAX_DISPATCH_SCORE_JSON_BYTES: usize = 34 * 1024 * 1024;
pub const MAX_DISPATCH_RGBA_PIXELS: usize = 2_073_600;
pub const MAX_DISPATCH_RGBA_BYTES: usize = MAX_DISPATCH_RGBA_PIXELS * 4;
pub const MAX_DISPATCH_IMAGE_PIXELS: usize = 4_194_304;
pub const MAX_SEGMENT_RUNS: usize = 4096;
pub const MAX_CLOCK_JUMP_OPS: usize = 4096;
pub const MAX_DISPATCH_ERROR_BYTES: usize = 256;

/// Bound every error string crossing the JSON/WASM boundary on a valid UTF-8 boundary.
pub fn truncate_error(mut err: String) -> String {
    if err.len() <= MAX_DISPATCH_ERROR_BYTES {
        return err;
    }
    let mut end = MAX_DISPATCH_ERROR_BYTES;
    while end > 0 && !err.is_char_boundary(end) {
        end -= 1;
    }
    err.truncate(end);
    err
}

const MAX_TOP_LEVEL_ARGS: usize = 8;
const MAX_TOP_LEVEL_FIELDS: usize = 16;
const MAX_SAFE_INT: i64 = 9_007_199_254_740_991;

/// Closed per-operation input JSON byte budget. Returns `None` for unknown ops so callers can
/// reject unsupported operations before copying or parsing untrusted JSON.
pub fn dispatch_json_limit(op: &str) -> Option<usize> {
    Some(match op {
        "toGrayscale"
        | "binarize"
        | "inkRatio"
        | "boundingBox"
        | "cropBinary"
        | "normalizeGlyphCoverage"
        | "normalizeGlyph"
        | "columnProjection"
        | "segmentGlyphs" => MAX_DISPATCH_IMAGE_JSON_BYTES,
        "recognizeFrame" => MAX_DISPATCH_RECOGNIZE_JSON_BYTES,
        "scoreMasks" | "scoreCoverage" => MAX_DISPATCH_SCORE_JSON_BYTES,
        "packBitmap" | "thresholdCoverage" => MAX_DISPATCH_BITMAP_ARRAY_JSON_BYTES,
        "matchGlyph" => MAX_DISPATCH_MATCH_JSON_BYTES,
        "compileTemplates" => MAX_DISPATCH_PROFILE_JSON_BYTES,
        "contentRect"
        | "pointToFraction"
        | "roiToPixels"
        | "normalizeRoi"
        | "mergeGlyphBoxes"
        | "splitGlyphBox"
        | "excludeGlyphBox"
        | "adjustGlyphBox"
        | "unpackBitmap"
        | "countInk"
        | "parseCountdown"
        | "clockJump"
        | "clockJumpSequence"
        | "clockAnchorMs"
        | "median"
        | "estimateOffset"
        | "clampOffset"
        | "rewindForOffset"
        | "offsetFromRewind"
        | "seekableRange"
        | "availableRewind"
        | "planOffsetChange"
        | "planIsComplete"
        | "isAligned"
        | "describeOffset"
        | "snapOffset"
        | "createEmptyProfile"
        | "profileReadiness" => MAX_DISPATCH_CONTROL_JSON_BYTES,
        _ => return None,
    })
}

/// Closed per-operation output JSON byte budget.
pub fn dispatch_output_limit(op: &str) -> Option<usize> {
    Some(match op {
        "toGrayscale" | "binarize" | "cropBinary" | "recognizeFrame" | "unpackBitmap"
        | "thresholdCoverage" => MAX_DISPATCH_IMAGE_OUTPUT_BYTES,
        "compileTemplates" => MAX_DISPATCH_TEMPLATES_JSON_BYTES,
        "columnProjection" | "segmentGlyphs" => MAX_DISPATCH_SEGMENT_OUTPUT_BYTES,
        "inkRatio"
        | "boundingBox"
        | "normalizeGlyphCoverage"
        | "normalizeGlyph"
        | "scoreMasks"
        | "scoreCoverage"
        | "matchGlyph"
        | "countInk" => MAX_DISPATCH_SMALL_OUTPUT_BYTES,
        "packBitmap"
        | "contentRect"
        | "pointToFraction"
        | "roiToPixels"
        | "normalizeRoi"
        | "mergeGlyphBoxes"
        | "splitGlyphBox"
        | "excludeGlyphBox"
        | "adjustGlyphBox"
        | "parseCountdown"
        | "clockJump"
        | "clockJumpSequence"
        | "clockAnchorMs"
        | "median"
        | "estimateOffset"
        | "clampOffset"
        | "rewindForOffset"
        | "offsetFromRewind"
        | "seekableRange"
        | "availableRewind"
        | "planOffsetChange"
        | "planIsComplete"
        | "isAligned"
        | "describeOffset"
        | "snapOffset"
        | "createEmptyProfile"
        | "profileReadiness" => MAX_DISPATCH_CONTROL_JSON_BYTES,
        _ => return None,
    })
}

/// Zero-allocation O(n) JSON nesting depth pre-check executed before `serde_json` / `RawValue`.
pub fn check_json_depth(input: &str, max_depth: usize) -> Result<(), String> {
    let mut depth = 0usize;
    let mut in_string = false;
    let mut escaped = false;
    for &b in input.as_bytes() {
        if in_string {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_string = false;
            }
            continue;
        }
        match b {
            b'"' => in_string = true,
            b'{' | b'[' => {
                depth += 1;
                if depth > max_depth {
                    return Err(format!("JSON nesting depth exceeds limit ({max_depth})"));
                }
            }
            b'}' | b']' => {
                depth = depth.saturating_sub(1);
            }
            _ => {}
        }
    }
    Ok(())
}

struct BoundedStringWriter {
    buf: Vec<u8>,
    limit: usize,
}
impl BoundedStringWriter {
    fn new(limit: usize) -> Self {
        Self {
            buf: Vec::new(),
            limit,
        }
    }
    fn into_string(self) -> Result<String, String> {
        String::from_utf8(self.buf).map_err(|e| e.to_string())
    }
}
impl Write for BoundedStringWriter {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        if self.buf.len().saturating_add(data.len()) > self.limit {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "output JSON exceeds limit",
            ));
        }
        self.buf.extend_from_slice(data);
        Ok(data.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn to_bounded_json_string<T: Serialize>(value: &T, limit: usize) -> Result<String, String> {
    let mut writer = BoundedStringWriter::new(limit);
    serde_json::to_writer(&mut writer, value).map_err(|e| e.to_string())?;
    writer.into_string()
}

fn trim_json(raw: &str) -> &str {
    raw.trim_matches(|c| matches!(c, ' ' | '\t' | '\r' | '\n'))
}

fn skip_json_ws(bytes: &[u8], i: &mut usize) {
    while *i < bytes.len() && matches!(bytes[*i], b' ' | b'\t' | b'\r' | b'\n') {
        *i += 1;
    }
}

fn scan_json_string_end(bytes: &[u8], start: usize) -> Result<usize, String> {
    if bytes.get(start) != Some(&b'"') {
        return Err("expected JSON string".into());
    }
    let mut i = start + 1;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'"' {
            return Ok(i + 1);
        }
        if b < 0x20 {
            return Err("invalid control character in JSON string".into());
        }
        if b == b'\\' {
            i += 1;
            let esc = *bytes
                .get(i)
                .ok_or_else(|| "unterminated JSON escape".to_string())?;
            match esc {
                b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => i += 1,
                b'u' => {
                    if i + 4 >= bytes.len()
                        || !bytes[i + 1..i + 5].iter().all(u8::is_ascii_hexdigit)
                    {
                        return Err("invalid unicode escape in JSON string".into());
                    }
                    i += 5;
                }
                _ => return Err("invalid JSON escape".into()),
            }
            continue;
        }
        i += 1;
    }
    Err("unterminated JSON string".into())
}

fn scan_json_number_end(bytes: &[u8], start: usize) -> Result<usize, String> {
    let mut i = start;
    if bytes.get(i) == Some(&b'-') {
        i += 1;
    }
    match bytes.get(i) {
        Some(b'0') => i += 1,
        Some(b'1'..=b'9') => {
            i += 1;
            while bytes.get(i).is_some_and(u8::is_ascii_digit) {
                i += 1;
            }
        }
        _ => return Err("invalid JSON number".into()),
    }
    if bytes.get(i) == Some(&b'.') {
        i += 1;
        if !bytes.get(i).is_some_and(u8::is_ascii_digit) {
            return Err("invalid JSON fraction".into());
        }
        while bytes.get(i).is_some_and(u8::is_ascii_digit) {
            i += 1;
        }
    }
    if matches!(bytes.get(i), Some(b'e' | b'E')) {
        i += 1;
        if matches!(bytes.get(i), Some(b'+' | b'-')) {
            i += 1;
        }
        if !bytes.get(i).is_some_and(u8::is_ascii_digit) {
            return Err("invalid JSON exponent".into());
        }
        while bytes.get(i).is_some_and(u8::is_ascii_digit) {
            i += 1;
        }
    }
    Ok(i)
}

/// Zero-allocation iterative JSON value scanner validating RFC 8259 structure up to MAX_JSON_DEPTH.
fn scan_raw_json_value_end(bytes: &[u8], start: usize) -> Result<usize, String> {
    // 0 = Array, 1 = Object
    let mut kinds = [0u8; MAX_JSON_DEPTH];
    let mut depth = 0usize;
    let mut i = start;

    'parse_value: loop {
        skip_json_ws(bytes, &mut i);
        let b = *bytes
            .get(i)
            .ok_or_else(|| "unexpected end of JSON".to_string())?;
        match b {
            b'"' => i = scan_json_string_end(bytes, i)?,
            b'-' | b'0'..=b'9' => i = scan_json_number_end(bytes, i)?,
            b't' => {
                if bytes.get(i..i + 4) != Some(b"true") {
                    return Err("invalid JSON literal".into());
                }
                i += 4;
            }
            b'f' => {
                if bytes.get(i..i + 5) != Some(b"false") {
                    return Err("invalid JSON literal".into());
                }
                i += 5;
            }
            b'n' => {
                if bytes.get(i..i + 4) != Some(b"null") {
                    return Err("invalid JSON literal".into());
                }
                i += 4;
            }
            b'[' => {
                i += 1;
                skip_json_ws(bytes, &mut i);
                if bytes.get(i) == Some(&b']') {
                    i += 1;
                } else {
                    if depth >= MAX_JSON_DEPTH {
                        return Err(format!(
                            "JSON nesting depth exceeds limit ({MAX_JSON_DEPTH})"
                        ));
                    }
                    kinds[depth] = 0;
                    depth += 1;
                    continue 'parse_value;
                }
            }
            b'{' => {
                i += 1;
                skip_json_ws(bytes, &mut i);
                if bytes.get(i) == Some(&b'}') {
                    i += 1;
                } else {
                    if depth >= MAX_JSON_DEPTH {
                        return Err(format!(
                            "JSON nesting depth exceeds limit ({MAX_JSON_DEPTH})"
                        ));
                    }
                    kinds[depth] = 1;
                    depth += 1;
                    i = scan_json_string_end(bytes, i)?;
                    skip_json_ws(bytes, &mut i);
                    if bytes.get(i) != Some(&b':') {
                        return Err("expected ':' in JSON object".into());
                    }
                    i += 1;
                    continue 'parse_value;
                }
            }
            _ => return Err("unexpected JSON token".into()),
        }

        loop {
            if depth == 0 {
                return Ok(i);
            }
            skip_json_ws(bytes, &mut i);
            let is_obj = kinds[depth - 1] == 1;
            match bytes.get(i) {
                Some(b',') => {
                    i += 1;
                    skip_json_ws(bytes, &mut i);
                    if is_obj {
                        i = scan_json_string_end(bytes, i)?;
                        skip_json_ws(bytes, &mut i);
                        if bytes.get(i) != Some(&b':') {
                            return Err("expected ':' in JSON object".into());
                        }
                        i += 1;
                    }
                    continue 'parse_value;
                }
                Some(b']') if !is_obj => {
                    i += 1;
                    depth -= 1;
                }
                Some(b'}') if is_obj => {
                    i += 1;
                    depth -= 1;
                }
                _ => return Err("malformed JSON container".into()),
            }
        }
    }
}

/// Zero-allocation raw JSON object field iterator. Only unescapes keys whose raw length is
/// `<= max_key_unescape_bytes`; overlong unknown keys are skipped with zero heap allocation.
fn for_each_raw_object_field<'a, F>(
    raw: &'a str,
    max_key_unescape_bytes: usize,
    mut on_field: F,
) -> Result<(), String>
where
    F: FnMut(Option<&str>, &'a str) -> Result<(), String>,
{
    let s = trim_json(raw);
    let bytes = s.as_bytes();
    if bytes.first() != Some(&b'{') {
        return Err("expected JSON object".into());
    }
    let mut i = 1usize;
    skip_json_ws(bytes, &mut i);
    if bytes.get(i) == Some(&b'}') {
        if i + 1 != bytes.len() {
            return Err("trailing JSON tokens".into());
        }
        return Ok(());
    }
    loop {
        let key_start = i;
        let key_end = scan_json_string_end(bytes, key_start)?;
        i = key_end;
        skip_json_ws(bytes, &mut i);
        if bytes.get(i) != Some(&b':') {
            return Err("expected ':' in JSON object".into());
        }
        i += 1;
        skip_json_ws(bytes, &mut i);
        let val_start = i;
        let val_end = scan_raw_json_value_end(bytes, val_start)?;
        i = val_end;

        let raw_inner = &s[key_start + 1..key_end - 1];
        let val_slice = &s[val_start..val_end];
        if raw_inner.len() > max_key_unescape_bytes {
            on_field(None, val_slice)?;
        } else if !raw_inner.as_bytes().contains(&b'\\') {
            on_field(Some(raw_inner), val_slice)?;
        } else {
            let decoded: String = serde_json::from_str(&s[key_start..key_end])
                .map_err(|_| "invalid JSON key escape".to_string())?;
            on_field(Some(&decoded), val_slice)?;
        }

        skip_json_ws(bytes, &mut i);
        match bytes.get(i) {
            Some(b',') => {
                i += 1;
                skip_json_ws(bytes, &mut i);
            }
            Some(b'}') => {
                if i + 1 != bytes.len() {
                    return Err("trailing JSON tokens".into());
                }
                return Ok(());
            }
            _ => return Err("malformed JSON object".into()),
        }
    }
}

enum ArgSlots<'a> {
    Positional(Vec<&'a str>),
    Named(Vec<(String, &'a str)>),
}
impl<'a> ArgSlots<'a> {
    fn get(&self, index: usize, key: &str) -> Option<&'a str> {
        match self {
            Self::Positional(items) => items.get(index).copied(),
            Self::Named(entries) => entries.iter().find(|(k, _)| k == key).map(|(_, v)| *v),
        }
    }
}

fn parse_arg_slots(input_json: &str) -> Result<ArgSlots<'_>, String> {
    let s = trim_json(input_json);
    let bytes = s.as_bytes();
    match bytes.first() {
        Some(b'[') => {
            let mut items = Vec::new();
            let mut i = 1usize;
            skip_json_ws(bytes, &mut i);
            if bytes.get(i) == Some(&b']') {
                if i + 1 != bytes.len() {
                    return Err("trailing JSON tokens".into());
                }
                return Ok(ArgSlots::Positional(items));
            }
            loop {
                if items.len() >= MAX_TOP_LEVEL_ARGS {
                    return Err("too many positional arguments".into());
                }
                let val_start = i;
                let val_end = scan_raw_json_value_end(bytes, val_start)?;
                items.push(&s[val_start..val_end]);
                i = val_end;
                skip_json_ws(bytes, &mut i);
                match bytes.get(i) {
                    Some(b',') => {
                        i += 1;
                        skip_json_ws(bytes, &mut i);
                    }
                    Some(b']') => {
                        if i + 1 != bytes.len() {
                            return Err("trailing JSON tokens".into());
                        }
                        return Ok(ArgSlots::Positional(items));
                    }
                    _ => return Err("malformed JSON argument array".into()),
                }
            }
        }
        Some(b'{') => {
            let mut entries: Vec<(String, &str)> = Vec::new();
            let mut total_fields = 0usize;
            for_each_raw_object_field(s, 160, |key_opt, val| {
                total_fields += 1;
                if total_fields > MAX_TOP_LEVEL_FIELDS {
                    return Err("too many named arguments".into());
                }
                if let Some(key) = key_opt {
                    if let Some(existing) = entries.iter_mut().find(|(k, _)| k == key) {
                        existing.1 = val;
                    } else {
                        entries.push((key.to_owned(), val));
                    }
                }
                Ok(())
            })?;
            Ok(ArgSlots::Named(entries))
        }
        _ => Err("expected JSON array or object".into()),
    }
}

fn is_null_raw(raw: Option<&str>) -> bool {
    raw.is_none_or(|r| trim_json(r) == "null")
}

/// Strict canonical unsigned JSON integer parser (rejects floats, exponents, signs, leading zeros).
fn parse_strict_dim_raw(raw: Option<&str>, label: &str, max: usize) -> Result<usize, String> {
    let Some(raw) = raw else {
        return Err(format!("invalid {label}: missing"));
    };
    let s = trim_json(raw);
    let bytes = s.as_bytes();
    let valid_token = if bytes == b"0" {
        true
    } else {
        !bytes.is_empty()
            && matches!(bytes[0], b'1'..=b'9')
            && bytes.len() <= 10
            && bytes.iter().all(|b| b.is_ascii_digit())
    };
    if !valid_token {
        return Err(format!("invalid {label}"));
    }
    let parsed = s
        .parse::<u64>()
        .map_err(|_| format!("invalid {label}"))?;
    if parsed > max as u64 {
        return Err(format!("invalid {label}: {parsed}"));
    }
    Ok(parsed as usize)
}

fn parse_strict_dim_value(v: &Value, label: &str, max: usize) -> Result<usize, String> {
    if let Some(n) = v.as_u64() {
        if n <= max as u64 {
            return Ok(n as usize);
        }
        return Err(format!("invalid {label}: {n}"));
    }
    Err(format!("invalid {label}"))
}

fn extract_number_tag(raw: &str) -> Option<&'static str> {
    let s = trim_json(raw);
    if !s.starts_with('{') || s.len() > 64 {
        return None;
    }
    let v: Value = serde_json::from_str(s).ok()?;
    let obj = v.as_object()?;
    if obj.len() != 1 {
        return None;
    }
    match obj.get("$number").and_then(Value::as_str) {
        Some("NaN") => Some("NaN"),
        Some("Infinity") => Some("Infinity"),
        Some("-Infinity") => Some("-Infinity"),
        Some("-0") => Some("-0"),
        _ => None,
    }
}

fn format_js_number_error(raw: &str) -> String {
    let s = trim_json(raw);
    if s == "null" {
        return "NaN".into();
    }
    if let Some(tag) = extract_number_tag(s) {
        return tag.into();
    }
    if let Ok(f) = serde_json::from_str::<f64>(s) {
        if !f.is_finite() {
            return if f.is_nan() {
                "NaN".into()
            } else if f < 0.0 {
                "-Infinity".into()
            } else {
                "Infinity".into()
            };
        }
        if f == 0.0 {
            return "0".into();
        }
        let abs = f.abs();
        if abs >= 1e21 {
            let formatted = format!("{f:e}");
            return if formatted.contains("e-") {
                formatted
            } else {
                formatted.replacen('e', "e+", 1)
            };
        }
        if abs < 1e-6 {
            return format!("{f:e}");
        }
        return f.to_string();
    }
    "invalid".into()
}

/// Strict bitmap pixelCount validation preserving TS `-0` acceptance and JS error formatting.
fn parse_pixel_count_raw(raw: Option<&str>) -> Result<usize, String> {
    let Some(raw) = raw else {
        return Err("invalid pixel count: NaN".into());
    };
    let s = trim_json(raw);
    if s == "0" || s == "-0" || extract_number_tag(s) == Some("-0") {
        return Ok(0);
    }
    let bytes = s.as_bytes();
    let valid_token = !bytes.is_empty()
        && matches!(bytes[0], b'1'..=b'9')
        && bytes.len() <= 10
        && bytes.iter().all(|b| b.is_ascii_digit());
    if valid_token {
        if let Ok(n) = s.parse::<u64>() {
            if n <= MAX_BITMAP_PIXELS as u64 {
                return Ok(n as usize);
            }
        }
    }
    Err(format!("invalid pixel count: {}", format_js_number_error(s)))
}

fn parse_safe_int_raw(raw: Option<&str>) -> Option<i64> {
    let raw = raw?;
    let s = trim_json(raw);
    if s == "0" || s == "-0" || extract_number_tag(s) == Some("-0") {
        return Some(0);
    }
    let bytes = s.as_bytes();
    let digits = bytes.strip_prefix(b"-").unwrap_or(bytes);
    if digits.is_empty()
        || !matches!(digits[0], b'1'..=b'9')
        || digits.len() > 16
        || !digits.iter().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let n = s.parse::<i64>().ok()?;
    (-MAX_SAFE_INT..=MAX_SAFE_INT).contains(&n).then_some(n)
}

fn parse_safe_int_value(v: &Value) -> Option<i64> {
    if let Some(n) = v.as_i64() {
        return (-MAX_SAFE_INT..=MAX_SAFE_INT).contains(&n).then_some(n);
    }
    if let Some(f) = v.as_f64() {
        if f == 0.0 && f.is_sign_negative() {
            return Some(0);
        }
    }
    None
}

/// Zero-allocation JS number / `$number` tag parser: separates arbitrary-length finite JSON
/// number literals from bounded `{"$number": ...}` tag objects and rejects non-numeric tokens
/// in O(1) without constructing large Serde error diagnostics.
fn parse_js_number_str(raw: &str) -> Result<f64, String> {
    let s = trim_json(raw);
    let bytes = s.as_bytes();
    if bytes.first() == Some(&b'{') {
        if let Some(tag) = extract_number_tag(s) {
            return Ok(match tag {
                "NaN" => f64::NAN,
                "Infinity" => f64::INFINITY,
                "-Infinity" => f64::NEG_INFINITY,
                "-0" => -0.0,
                _ => unreachable!(),
            });
        }
        return Err("expected number".into());
    }
    if bytes.first().is_some_and(|b| matches!(b, b'-' | b'0'..=b'9')) {
        let end = scan_json_number_end(bytes, 0)?;
        if end != bytes.len() {
            return Err("expected number".into());
        }
        return s.parse::<f64>().map_err(|_| "expected number".to_string());
    }
    Err("expected number".into())
}

fn parse_js_rect_raw(raw: Option<&str>) -> Result<Rect, String> {
    let Some(raw) = raw else {
        return Err("missing rect".into());
    };
    let s = trim_json(raw);
    if !s.starts_with('{') {
        return Err("expected rect object".into());
    }
    let (mut x, mut y, mut width, mut height) = (None, None, None, None);
    let mut field_count = 0usize;
    for_each_raw_object_field(s, 48, |key_opt, val| {
        field_count += 1;
        if field_count > MAX_TOP_LEVEL_FIELDS {
            return Err("too many rect fields".into());
        }
        match key_opt {
            Some("x") => x = Some(parse_js_number_str(val)?),
            Some("y") => y = Some(parse_js_number_str(val)?),
            Some("width") => width = Some(parse_js_number_str(val)?),
            Some("height") => height = Some(parse_js_number_str(val)?),
            _ => {}
        }
        Ok(())
    })?;
    Ok(Rect {
        x: x.ok_or_else(|| "missing rect field: x".to_string())?,
        y: y.ok_or_else(|| "missing rect field: y".to_string())?,
        width: width.ok_or_else(|| "missing rect field: width".to_string())?,
        height: height.ok_or_else(|| "missing rect field: height".to_string())?,
    })
}

fn parse_preprocess_settings_raw(raw: Option<&str>) -> Result<PreprocessSettings, String> {
    let Some(raw) = raw else {
        return Err("missing settings".into());
    };
    let s = trim_json(raw);
    if !s.starts_with('{') {
        return Err("expected settings object".into());
    }
    let (mut scale, mut threshold, mut invert) = (None, None, None);
    for_each_raw_object_field(s, 64, |key_opt, val| {
        match key_opt {
            Some("scale") => scale = Some(parse_js_number_str(val)?),
            Some("threshold") => threshold = Some(parse_js_number_str(val)?),
            Some("invert") => {
                invert = Some(match trim_json(val) {
                    "true" => true,
                    "false" => false,
                    _ => return Err("invalid settings field: invert".into()),
                });
            }
            _ => {}
        }
        Ok(())
    })?;
    Ok(PreprocessSettings {
        scale: scale.ok_or_else(|| "missing settings field: scale".to_string())?,
        threshold: threshold.ok_or_else(|| "missing settings field: threshold".to_string())?,
        invert: invert.ok_or_else(|| "missing settings field: invert".to_string())?,
    })
}

fn parse_js_rect_value(v: &Value) -> Result<Rect, String> {
    let obj = v.as_object().ok_or_else(|| "expected rect object".to_string())?;
    let field = |name: &str| -> Result<f64, String> {
        let val = obj
            .get(name)
            .ok_or_else(|| format!("missing rect field: {name}"))?;
        if let Some(f) = val.as_f64() {
            return Ok(f);
        }
        if val.get("$number").and_then(Value::as_str).is_some() {
            return Ok(number(val));
        }
        Err(format!("invalid rect field: {name}"))
    };
    Ok(Rect {
        x: field("x")?,
        y: field("y")?,
        width: field("width")?,
        height: field("height")?,
    })
}

/// Zero-allocation raw JSON array element iterator.
fn for_each_raw_array_element<'a, F>(raw: &'a str, mut on_elem: F) -> Result<(), String>
where
    F: FnMut(&'a str) -> Result<(), String>,
{
    let s = trim_json(raw);
    let bytes = s.as_bytes();
    if bytes.first() != Some(&b'[') {
        return Err("expected JSON array".into());
    }
    let mut i = 1usize;
    skip_json_ws(bytes, &mut i);
    if bytes.get(i) == Some(&b']') {
        if i + 1 != bytes.len() {
            return Err("trailing JSON tokens".into());
        }
        return Ok(());
    }
    loop {
        let val_start = i;
        let val_end = scan_raw_json_value_end(bytes, val_start)?;
        i = val_end;
        on_elem(&s[val_start..val_end])?;
        skip_json_ws(bytes, &mut i);
        match bytes.get(i) {
            Some(b',') => {
                i += 1;
                skip_json_ws(bytes, &mut i);
            }
            Some(b']') => {
                if i + 1 != bytes.len() {
                    return Err("trailing JSON tokens".into());
                }
                return Ok(());
            }
            _ => return Err("malformed JSON array".into()),
        }
    }
}

/// Pure zero-scratch raw ASCII byte-array parser (`[0..=255, ...]`).
/// Rejects non-integer/out-of-range/wrong-type elements in O(1) without constructing large Serde
/// error diagnostics or allocating scratch decode buffers, and grows `Vec<u8>` progressively.
fn parse_raw_u8_array(
    raw: &str,
    store_limit: Option<usize>,
    min_len: usize,
    max_len: usize,
    label: &str,
) -> Result<Vec<u8>, String> {
    let s = trim_json(raw);
    let bytes = s.as_bytes();
    if bytes.first() != Some(&b'[') {
        return Err(format!("expected {label} array"));
    }
    let mut out = Vec::new();
    let mut total = 0usize;
    let mut i = 1usize;
    skip_json_ws(bytes, &mut i);
    if bytes.get(i) == Some(&b']') {
        if i + 1 != bytes.len() {
            return Err("trailing JSON tokens".into());
        }
        if total < min_len {
            return Err(format!("{label} length 0 does not match required {min_len}"));
        }
        return Ok(out);
    }
    loop {
        let val: u8 = match bytes.get(i) {
            Some(b'0') => {
                i += 1;
                if matches!(bytes.get(i), Some(b'0'..=b'9' | b'.' | b'e' | b'E')) {
                    return Err("expected integer byte in 0..=255".into());
                }
                0
            }
            Some(b'1'..=b'9') => {
                let mut acc = (bytes[i] - b'0') as u16;
                i += 1;
                let mut digits = 1u8;
                while let Some(&d @ b'0'..=b'9') = bytes.get(i) {
                    digits += 1;
                    if digits > 3 {
                        return Err("expected integer byte in 0..=255".into());
                    }
                    acc = acc * 10 + (d - b'0') as u16;
                    i += 1;
                }
                if acc > 255 || matches!(bytes.get(i), Some(b'.' | b'e' | b'E')) {
                    return Err("expected integer byte in 0..=255".into());
                }
                acc as u8
            }
            _ => return Err("expected integer byte in 0..=255".into()),
        };
        total += 1;
        if total > max_len {
            return Err(format!("{label} exceeds limit {max_len}"));
        }
        if store_limit.is_none_or(|cap| out.len() < cap) {
            out.push(val);
        }
        skip_json_ws(bytes, &mut i);
        match bytes.get(i) {
            Some(b',') => {
                i += 1;
                skip_json_ws(bytes, &mut i);
            }
            Some(b']') => {
                if i + 1 != bytes.len() {
                    return Err("trailing JSON tokens".into());
                }
                if total < min_len {
                    return Err(format!(
                        "{label} length {total} is shorter than required {min_len}"
                    ));
                }
                return Ok(out);
            }
            _ => return Err("malformed byte array".into()),
        }
    }
}

/// Progressive-growth exact-length u8 array parser (never pre-allocates from declared dimensions).
fn parse_u8_array_exact(raw: &str, expected: usize) -> Result<Vec<u8>, String> {
    parse_raw_u8_array(raw, Some(expected), expected, expected, "byte array")
}

/// Progressive-growth bounded u8 array parser (never pre-allocates from raw length).
fn parse_u8_array_bounded(raw: &str, max_len: usize) -> Result<Vec<u8>, String> {
    parse_raw_u8_array(raw, None, 0, max_len, "byte array")
}

/// Progressive-growth RGBA array parser: stores only `required` bytes while validating all tail bytes.
fn parse_rgba_array_raw(raw: &str, required: usize, max_len: usize) -> Result<Vec<u8>, String> {
    parse_raw_u8_array(raw, Some(required), required, max_len, "RGBA data")
}

#[inline]
fn skip_ws(bytes: &[u8], pos: &mut usize) {
    while *pos < bytes.len() && matches!(bytes[*pos], b' ' | b'\t' | b'\r' | b'\n') {
        *pos += 1;
    }
}

/// Zero-allocation raw ASCII key/value JSON object scanner for dense byte objects `{"0":v,"1":v,...}`.
/// Rejects escaped keys, non-ASCII-digit keys, leading zeros, overlong keys, and non-u8 values
/// without ever allocating a Serde string scratch buffer.
fn scan_dense_byte_object_pass(
    bytes: &[u8],
    max_len: usize,
    mut on_entry: impl FnMut(usize, u8) -> Result<(), String>,
) -> Result<(usize, usize), String> {
    let max_digits = if max_len == 0 {
        1
    } else {
        max_len.saturating_sub(1).to_string().len()
    };
    let mut pos = 0usize;
    skip_ws(bytes, &mut pos);
    if bytes.get(pos) != Some(&b'{') {
        return Err("expected byte object".into());
    }
    pos += 1;
    skip_ws(bytes, &mut pos);
    let mut count = 0usize;
    let mut max_key = 0usize;
    if bytes.get(pos) == Some(&b'}') {
        pos += 1;
        skip_ws(bytes, &mut pos);
        if pos != bytes.len() {
            return Err("trailing characters after byte object".into());
        }
        return Ok((0, 0));
    }
    loop {
        skip_ws(bytes, &mut pos);
        if bytes.get(pos) != Some(&b'"') {
            return Err("expected quoted index key".into());
        }
        pos += 1;
        let key_start = pos;
        let mut idx = 0usize;
        let mut key_len = 0usize;
        while pos < bytes.len() && bytes[pos] != b'"' {
            let b = bytes[pos];
            if !b.is_ascii_digit() {
                return Err("invalid byte object key".into());
            }
            if key_len == 0 && b == b'0' && bytes.get(pos + 1).is_some_and(|&n| n != b'"') {
                return Err("invalid leading zero in byte object key".into());
            }
            key_len += 1;
            if key_len > max_digits {
                return Err("byte object key exceeds limit".into());
            }
            idx = idx * 10 + (b - b'0') as usize;
            pos += 1;
        }
        if key_len == 0 || bytes.get(pos) != Some(&b'"') {
            return Err("unterminated or empty byte object key".into());
        }
        let _ = key_start;
        if idx >= max_len {
            return Err("byte object index exceeds limit".into());
        }
        pos += 1; // consume closing '"'
        skip_ws(bytes, &mut pos);
        if bytes.get(pos) != Some(&b':') {
            return Err("expected ':' in byte object".into());
        }
        pos += 1;
        skip_ws(bytes, &mut pos);
        // Parse canonical ASCII u8 (0 or [1-9][0-9]{0,2}, <= 255).
        let val_start = pos;
        let mut val = 0u16;
        let mut val_len = 0usize;
        while pos < bytes.len() && bytes[pos].is_ascii_digit() {
            let b = bytes[pos];
            if val_len == 0 && b == b'0' && bytes.get(pos + 1).is_some_and(|n| n.is_ascii_digit()) {
                return Err("invalid leading zero in byte value".into());
            }
            val_len += 1;
            if val_len > 3 {
                return Err("byte value out of range".into());
            }
            val = val * 10 + (b - b'0') as u16;
            pos += 1;
        }
        if val_len == 0 || val > 255 {
            return Err("expected integer byte in 0..=255".into());
        }
        let _ = val_start;
        // Reject fractional/exponential suffix like `1.5` or `1e2`.
        if bytes
            .get(pos)
            .is_some_and(|&b| matches!(b, b'.' | b'e' | b'E'))
        {
            return Err("expected integer byte in 0..=255".into());
        }
        count += 1;
        if count > max_len {
            return Err(format!("byte object length exceeds limit {max_len}"));
        }
        if idx > max_key {
            max_key = idx;
        }
        on_entry(idx, val as u8)?;
        skip_ws(bytes, &mut pos);
        match bytes.get(pos) {
            Some(b',') => pos += 1,
            Some(b'}') => {
                pos += 1;
                skip_ws(bytes, &mut pos);
                if pos != bytes.len() {
                    return Err("trailing characters after byte object".into());
                }
                return Ok((count, max_key));
            }
            _ => return Err("expected ',' or '}' in byte object".into()),
        }
    }
}

/// Two-pass zero-scratch dense byte object parser using a compact bitset and exact output buffer.
fn parse_dense_byte_object_raw(
    raw: &str,
    min_len: usize,
    keep_len: Option<usize>,
    max_len: usize,
) -> Result<Vec<u8>, String> {
    let raw_bytes = raw.as_bytes();
    let (count, max_key) = scan_dense_byte_object_pass(raw_bytes, max_len, |_, _| Ok(()))?;
    if count < min_len {
        return Err(format!(
            "byte data length {count} is shorter than required {min_len}"
        ));
    }
    if count > 0 && max_key != count - 1 {
        return Err("byte object keys must be dense 0..len".into());
    }
    let out_len = keep_len.unwrap_or(count).min(count);
    let mut seen = vec![0u8; count.div_ceil(8)];
    let mut out = vec![0u8; out_len];
    scan_dense_byte_object_pass(raw_bytes, max_len, |idx, val| {
        let byte = &mut seen[idx >> 3];
        let bit = 1u8 << (idx & 7);
        if *byte & bit != 0 {
            return Err("duplicate key in byte object".into());
        }
        *byte |= bit;
        if idx < out.len() {
            out[idx] = val;
        }
        Ok(())
    })?;
    Ok(out)
}

fn parse_rgba_bytes_raw(raw: Option<&str>, required: usize) -> Result<Vec<u8>, String> {
    let Some(raw) = raw else {
        return Err("missing RGBA data".into());
    };
    let s = trim_json(raw);
    if s.starts_with('[') {
        parse_rgba_array_raw(s, required, MAX_DISPATCH_RGBA_BYTES)
    } else if s.starts_with('{') {
        parse_dense_byte_object_raw(s, required, Some(required), MAX_DISPATCH_RGBA_BYTES)
    } else {
        Err("expected byte array".into())
    }
}

fn parse_bytes_raw(raw: Option<&str>, max_len: usize) -> Result<Vec<u8>, String> {
    let Some(raw) = raw else {
        return Err("missing byte array".into());
    };
    let s = trim_json(raw);
    if s.starts_with('[') {
        parse_u8_array_bounded(s, max_len)
    } else if s.starts_with('{') {
        parse_dense_byte_object_raw(s, 0, None, max_len)
    } else {
        Err("expected byte array".into())
    }
}

struct RawImageFields<'a> {
    width: &'a str,
    height: &'a str,
    data: &'a str,
}

fn parse_raw_image_fields(raw: &str) -> Result<RawImageFields<'_>, String> {
    let s = trim_json(raw);
    if !s.starts_with('{') {
        return Err("expected image object".into());
    }
    let mut width = None;
    let mut height = None;
    let mut data = None;
    let mut field_count = 0usize;
    for_each_raw_object_field(s, 48, |key_opt, val| {
        field_count += 1;
        if field_count > MAX_TOP_LEVEL_FIELDS {
            return Err("too many image fields".into());
        }
        match key_opt {
            Some("width") => {
                if width.replace(val).is_some() {
                    return Err("duplicate field: width".into());
                }
            }
            Some("height") => {
                if height.replace(val).is_some() {
                    return Err("duplicate field: height".into());
                }
            }
            Some("data") => {
                if data.replace(val).is_some() {
                    return Err("duplicate field: data".into());
                }
            }
            _ => {}
        }
        Ok(())
    })?;
    Ok(RawImageFields {
        width: width.ok_or_else(|| "missing field: width".to_string())?,
        height: height.ok_or_else(|| "missing field: height".to_string())?,
        data: data.ok_or_else(|| "missing field: data".to_string())?,
    })
}

fn parse_image_raw(
    raw: Option<&str>,
    max_pixels: usize,
    max_width: Option<usize>,
) -> Result<Image, String> {
    let Some(raw) = raw else {
        return Err("missing image".into());
    };
    let fields = parse_raw_image_fields(raw)?;
    let w = parse_strict_dim_raw(Some(fields.width), "width", max_pixels)?;
    let h = parse_strict_dim_raw(Some(fields.height), "height", max_pixels)?;
    if let Some(limit_w) = max_width {
        if w > limit_w {
            return Err(format!("image width {w} exceeds projection limit {limit_w}"));
        }
    }
    let pixels = validate_dimensions(w, h)?;
    if pixels > max_pixels {
        return Err(format!("image pixel count {pixels} exceeds JSON limit {max_pixels}"));
    }
    let data = parse_u8_array_exact(trim_json(fields.data), pixels)?;
    Ok(Image {
        data,
        width: w,
        height: h,
    })
}

fn parse_bounded_profile_raw(raw: Option<&str>) -> Result<RecognitionProfile, String> {
    let Some(raw) = raw else {
        return Err("missing profile".into());
    };
    let s = trim_json(raw);
    if !s.starts_with('{') {
        return Err("expected profile object".into());
    }
    if s.len() > MAX_DISPATCH_PROFILE_JSON_BYTES {
        return Err("profile JSON exceeds limit".into());
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct BoundedProfile {
        id: String,
        name: String,
        roi: RoiRect,
        clock_format: String,
        detect_window_seconds: f64,
        sample_fps: f64,
        match_threshold: f64,
        preprocess: PreprocessSettings,
        #[serde(deserialize_with = "deserialize_bounded_profile_templates")]
        templates: BTreeMap<String, Vec<TemplateSample>>,
        updated_at: f64,
        #[serde(default)]
        notes: Option<String>,
    }
    let p: BoundedProfile = serde_json::from_str(s).map_err(|e| e.to_string())?;
    Ok(RecognitionProfile {
        id: p.id,
        name: p.name,
        roi: p.roi,
        clock_format: p.clock_format,
        detect_window_seconds: p.detect_window_seconds,
        sample_fps: p.sample_fps,
        match_threshold: p.match_threshold,
        preprocess: p.preprocess,
        templates: p.templates,
        updated_at: p.updated_at,
        notes: p.notes,
    })
}

fn deserialize_bounded_profile_templates<'de, D: de::Deserializer<'de>>(
    deserializer: D,
) -> Result<BTreeMap<String, Vec<TemplateSample>>, D::Error> {
    struct SamplesSeed<'a> {
        total: &'a mut usize,
    }
    impl<'de> DeserializeSeed<'de> for SamplesSeed<'_> {
        type Value = Vec<TemplateSample>;
        fn deserialize<D: de::Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
            struct V<'a> {
                total: &'a mut usize,
            }
            impl<'de> Visitor<'de> for V<'_> {
                type Value = Vec<TemplateSample>;
                fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                    f.write_str("a bounded list of template samples")
                }
                fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                    let mut out = Vec::new();
                    while let Some(sample) = seq.next_element::<TemplateSample>()? {
                        if out.len() >= MAX_TEMPLATE_SAMPLES_PER_CHAR {
                            return Err(de::Error::custom("too many template samples for character"));
                        }
                        if *self.total >= MAX_TOTAL_TEMPLATE_SAMPLES {
                            return Err(de::Error::custom("too many total template samples"));
                        }
                        if sample.data.len() > MAX_TEMPLATE_ENCODED_LEN {
                            return Err(de::Error::custom("template sample encoding exceeds limit"));
                        }
                        *self.total += 1;
                        out.push(sample);
                    }
                    Ok(out)
                }
            }
            deserializer.deserialize_seq(V { total: self.total })
        }
    }
    struct MapV;
    impl<'de> Visitor<'de> for MapV {
        type Value = BTreeMap<String, Vec<TemplateSample>>;
        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("a bounded template map keyed by CLOCK_CHARS")
        }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            let mut out = BTreeMap::new();
            let mut total = 0usize;
            while let Some(key) = map.next_key::<String>()? {
                if !CLOCK_CHARS.contains(&key.as_str()) {
                    return Err(de::Error::custom("unsupported template character"));
                }
                if out.contains_key(&key) {
                    return Err(de::Error::custom("duplicate template character"));
                }
                let samples = map.next_value_seed(SamplesSeed { total: &mut total })?;
                out.insert(key, samples);
            }
            Ok(out)
        }
    }
    deserializer.deserialize_map(MapV)
}

fn parse_clock_char_raw(raw: &str) -> Result<(&'static str, usize), String> {
    let s = trim_json(raw);
    let bytes = s.as_bytes();
    if bytes.first() != Some(&b'"') || bytes.last() != Some(&b'"') || bytes.len() < 3 || bytes.len() > 12 {
        return Err("unsupported template character".into());
    }
    let inner = &s[1..s.len() - 1];
    let ch: String = if !inner.as_bytes().contains(&b'\\') {
        inner.to_owned()
    } else {
        serde_json::from_str(s).map_err(|_| "unsupported template character".to_string())?
    };
    let Some(idx) = CLOCK_CHARS.iter().position(|&k| k == ch) else {
        return Err("unsupported template character".into());
    };
    Ok((CLOCK_CHARS[idx], idx))
}

fn parse_bounded_templates_raw(raw: Option<&str>) -> Result<CompiledTemplates, String> {
    let Some(raw) = raw else {
        return Err("missing templates".into());
    };
    let s = trim_json(raw);
    if !s.starts_with('{') {
        return Err("expected templates object".into());
    }
    if s.len() > MAX_DISPATCH_TEMPLATES_JSON_BYTES {
        return Err("templates JSON exceeds limit".into());
    }
    let mut chars_raw: Option<&str> = None;
    let mut masks_raw: Option<&str> = None;
    let mut fields = 0usize;
    for_each_raw_object_field(s, 48, |key_opt, val| {
        fields += 1;
        if fields > MAX_TOP_LEVEL_FIELDS {
            return Err("too many templates fields".into());
        }
        match key_opt {
            Some("chars") => {
                if chars_raw.replace(val).is_some() {
                    return Err("duplicate field: chars".into());
                }
            }
            Some("masks") => {
                if masks_raw.replace(val).is_some() {
                    return Err("duplicate field: masks".into());
                }
            }
            _ => {}
        }
        Ok(())
    })?;
    let chars_slice = chars_raw.ok_or_else(|| "missing field: chars".to_string())?;
    let masks_slice = masks_raw.ok_or_else(|| "missing field: masks".to_string())?;

    let mut chars = Vec::new();
    let mut seen_chars = [false; CLOCK_CHARS.len()];
    for_each_raw_array_element(chars_slice, |elem| {
        let (ch, idx) = parse_clock_char_raw(elem)?;
        if seen_chars[idx] {
            return Err("duplicate template character".into());
        }
        seen_chars[idx] = true;
        chars.push(ch.to_owned());
        Ok(())
    })?;

    let mut masks = Vec::new();
    let mut seen_masks = [false; CLOCK_CHARS.len()];
    let mut total_masks = 0usize;
    for_each_raw_array_element(masks_slice, |entry_raw| {
        let mut tuple_idx = 0usize;
        let mut entry_char: Option<(&'static str, usize)> = None;
        let mut entry_list_raw: Option<&str> = None;
        for_each_raw_array_element(entry_raw, |part| {
            match tuple_idx {
                0 => entry_char = Some(parse_clock_char_raw(part)?),
                1 => entry_list_raw = Some(part),
                _ => return Err("unexpected trailing tuple element".into()),
            }
            tuple_idx += 1;
            Ok(())
        })?;
        let Some((ch, idx)) = entry_char else {
            return Err("missing template mask character".into());
        };
        let Some(list_raw) = entry_list_raw else {
            return Err("missing template mask list".into());
        };
        if seen_masks[idx] {
            return Err("duplicate template mask character".into());
        }
        seen_masks[idx] = true;
        let mut samples = Vec::new();
        for_each_raw_array_element(list_raw, |mask_raw| {
            if samples.len() >= MAX_TEMPLATE_SAMPLES_PER_CHAR {
                return Err("too many template masks for character".into());
            }
            if total_masks >= MAX_TOTAL_TEMPLATE_SAMPLES {
                return Err("too many total template masks".into());
            }
            let mask = parse_raw_u8_array(
                mask_raw,
                Some(TEMPLATE_PIXELS),
                TEMPLATE_PIXELS,
                TEMPLATE_PIXELS,
                "template mask",
            )?;
            total_masks += 1;
            samples.push(mask);
            Ok(())
        })?;
        masks.push((ch.to_owned(), samples));
        Ok(())
    })?;

    if seen_chars != seen_masks {
        return Err("compiled templates chars and masks keys must match".into());
    }
    Ok(CompiledTemplates { chars, masks })
}

fn validate_compiled_templates_value(templates: &CompiledTemplates) -> Result<(), String> {
    let mut seen_chars = [false; CLOCK_CHARS.len()];
    for ch in &templates.chars {
        let Some(idx) = CLOCK_CHARS.iter().position(|&k| k == ch) else {
            return Err("unsupported template character".into());
        };
        if seen_chars[idx] {
            return Err("duplicate template character".into());
        }
        seen_chars[idx] = true;
    }
    let mut seen_masks = [false; CLOCK_CHARS.len()];
    let mut total = 0usize;
    for (ch, samples) in &templates.masks {
        let Some(idx) = CLOCK_CHARS.iter().position(|&k| k == ch) else {
            return Err("unsupported template mask character".into());
        };
        if seen_masks[idx] {
            return Err("duplicate template mask character".into());
        }
        seen_masks[idx] = true;
        if samples.len() > MAX_TEMPLATE_SAMPLES_PER_CHAR {
            return Err("too many template masks for character".into());
        }
        total += samples.len();
        if total > MAX_TOTAL_TEMPLATE_SAMPLES {
            return Err("too many total template masks".into());
        }
        if samples.iter().any(|m| m.len() != TEMPLATE_PIXELS) {
            return Err("template mask must be exactly 1536 bytes".into());
        }
    }
    if seen_chars != seen_masks {
        return Err("compiled templates chars and masks keys must match".into());
    }
    Ok(())
}

fn validate_profile_value(profile: &RecognitionProfile) -> Result<(), String> {
    let mut total = 0usize;
    for (key, samples) in &profile.templates {
        if !CLOCK_CHARS.contains(&key.as_str()) {
            return Err("unsupported template character".into());
        }
        if samples.len() > MAX_TEMPLATE_SAMPLES_PER_CHAR {
            return Err("too many template samples for character".into());
        }
        total += samples.len();
        if total > MAX_TOTAL_TEMPLATE_SAMPLES {
            return Err("too many total template samples".into());
        }
        if samples.iter().any(|s| s.data.len() > MAX_TEMPLATE_ENCODED_LEN) {
            return Err("template sample encoding exceeds limit".into());
        }
    }
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WireSegmentResult<'a> {
    boxes: &'a [GlyphBox],
    projection: &'a [usize],
    column_threshold: Value,
}

fn parse_segment_options_raw(raw: Option<&str>) -> Result<Value, String> {
    let Some(raw) = raw else {
        return Ok(Value::Null);
    };
    let s = trim_json(raw);
    if s == "null" {
        return Ok(Value::Null);
    }
    if !s.starts_with('{') {
        return Err("segment options must be an object or null".into());
    }
    let mut out = serde_json::Map::new();
    for_each_raw_object_field(s, 80, |key_opt, val| {
        let Some(name) = key_opt.filter(|k| {
            matches!(
                *k,
                "minColumnInk" | "minGlyphWidth" | "minGapWidth" | "minInkRatio"
            )
        }) else {
            return Ok(());
        };
        if trim_json(val) == "null" {
            out.remove(name);
        } else {
            let parsed = parse_js_number_str(val).unwrap_or(f64::NAN);
            out.insert(name.into(), numeric(parsed));
        }
        Ok(())
    })?;
    Ok(Value::Object(out))
}

fn parse_adjust_bounds_raw(raw: Option<&str>) -> (f64, f64) {
    let Some(raw) = raw else {
        return (f64::NAN, f64::NAN);
    };
    let s = trim_json(raw);
    if !s.starts_with('{') {
        return (f64::NAN, f64::NAN);
    }
    let (mut w, mut h) = (f64::NAN, f64::NAN);
    if for_each_raw_object_field(s, 48, |key_opt, val| {
        match key_opt {
            Some("width") => w = parse_js_number_str(val).unwrap_or(f64::NAN),
            Some("height") => h = parse_js_number_str(val).unwrap_or(f64::NAN),
            _ => {}
        }
        Ok(())
    })
    .is_err()
    {
        return (f64::NAN, f64::NAN);
    }
    (w, h)
}

fn dispatch_clock_jump_json(input_json: &str, out_limit: usize) -> Result<String, String> {
    let slots = parse_arg_slots(input_json)?;
    // Borrow directly from input_json for named payloads too without cloning.
    let target_str = match &slots {
        ArgSlots::Positional(items) => *items.first().ok_or("missing clockJump payload")?,
        ArgSlots::Named(_) => input_json,
    };
    let obj_slots = parse_arg_slots(target_str)?;
    let ArgSlots::Named(_) = obj_slots else {
        return Err("expected clockJump object".into());
    };
    let source: String = match obj_slots.get(usize::MAX, "source") {
        Some(raw) if !is_null_raw(Some(raw)) => {
            if raw.len() > MAX_CLOCK_JUMP_SOURCE_BYTES * 6 + 2 {
                return Err(format!(
                    "clockJump source exceeds limit ({MAX_CLOCK_JUMP_SOURCE_BYTES} bytes)"
                ));
            }
            serde_json::from_str(raw).map_err(|_| "invalid clockJump source".to_string())?
        }
        _ => "official".into(),
    };
    if source.len() > MAX_CLOCK_JUMP_SOURCE_BYTES {
        return Err(format!(
            "clockJump source exceeds limit ({MAX_CLOCK_JUMP_SOURCE_BYTES} bytes)"
        ));
    }
    let options: Value = match obj_slots.get(usize::MAX, "options") {
        Some(raw) if !is_null_raw(Some(raw)) => {
            if raw.len() > MAX_DISPATCH_SMALL_OUTPUT_BYTES {
                return Err("clockJump options JSON exceeds limit".into());
            }
            let mut v: Value = serde_json::from_str(raw).map_err(|e| e.to_string())?;
            normal_zero(&mut v);
            v
        }
        _ => Value::Null,
    };
    let mut detector = ClockJumpDetector::new(&source, options);
    let mut writer = BoundedStringWriter::new(out_limit);
    writer.write_all(b"[").map_err(|e| e.to_string())?;
    let mut first = true;

    let mut run_batch = |raw_list: &str, is_operations: bool| -> Result<(), String> {
        let mut count = 0usize;
        for_each_raw_array_element(raw_list, |item_raw| {
            count += 1;
            if count > MAX_CLOCK_JUMP_OPS {
                return Err(format!(
                    "clockJump batch exceeds limit ({MAX_CLOCK_JUMP_OPS})"
                ));
            }
            let trimmed = trim_json(item_raw);
            if is_operations && !trimmed.starts_with('{') {
                return Err("clockJump operation must be an object".into());
            }
            let mut item: Value =
                serde_json::from_str(trimmed).map_err(|_| "invalid clockJump item".to_string())?;
            normal_zero(&mut item);
            let step_out = if is_operations {
                let Some(map) = item.as_object_mut() else {
                    return Err("clockJump operation must be an object".into());
                };
                if map.get("type").and_then(Value::as_str) == Some("reset") {
                    detector.reset();
                    return Ok(());
                }
                let outcome = map.remove("outcome").unwrap_or(Value::Null);
                detector.push(outcome)
            } else {
                detector.push(item)
            };
            if !first {
                writer.write_all(b",").map_err(|e| e.to_string())?;
            }
            first = false;
            serde_json::to_writer(&mut writer, &step_out).map_err(|e| e.to_string())?;
            Ok(())
        })
    };

    if let Some(ops_raw) = obj_slots.get(usize::MAX, "operations").filter(|r| !is_null_raw(Some(r))) {
        run_batch(ops_raw, true)?;
    } else if let Some(out_raw) = obj_slots.get(usize::MAX, "outcomes").filter(|r| !is_null_raw(Some(r))) {
        run_batch(out_raw, false)?;
    }
    writer.write_all(b"]").map_err(|e| e.to_string())?;
    writer.into_string()
}

/// Hardened JSON-string bridge used by WASM. Enforces unknown-op rejection, per-op input/output
/// byte caps, zero-alloc depth pre-checks, strict raw integer validation, and zero-DOM streaming
/// byte/image/template deserialization before allocating pixel or output buffers.
pub fn dispatch_json(op: &str, input_json: &str) -> Result<String, String> {
    dispatch_json_inner(op, input_json).map_err(truncate_error)
}

fn dispatch_json_inner(op: &str, input_json: &str) -> Result<String, String> {
    let Some(in_limit) = dispatch_json_limit(op) else {
        return Err(format!("unknown operation: {op}"));
    };
    let out_limit = dispatch_output_limit(op).unwrap();
    if input_json.len() > in_limit {
        return Err(format!(
            "input JSON length {} exceeds limit {in_limit} for {op}",
            input_json.len()
        ));
    }
    check_json_depth(input_json, MAX_JSON_DEPTH)?;

    match op {
        "roiToPixels" => {
            let slots = parse_arg_slots(input_json)?;
            let w = parse_strict_dim_raw(slots.get(1, "frameWidth"), "frameWidth", MAX_IMAGE_PIXELS)?;
            let h = parse_strict_dim_raw(slots.get(2, "frameHeight"), "frameHeight", MAX_IMAGE_PIXELS)?;
            validate_dimensions(w, h)?;
            let roi_raw = slots.get(0, "roi").ok_or("missing roi")?;
            let roi: RoiRect = serde_json::from_str(roi_raw).map_err(|e| e.to_string())?;
            to_bounded_json_string(&roi_to_pixels(&roi, w, h), out_limit)
        }
        "toGrayscale" => {
            let slots = parse_arg_slots(input_json)?;
            let w = parse_strict_dim_raw(slots.get(1, "width"), "width", MAX_DISPATCH_RGBA_PIXELS)?;
            let h = parse_strict_dim_raw(slots.get(2, "height"), "height", MAX_DISPATCH_RGBA_PIXELS)?;
            let pixels = validate_dimensions(w, h)?;
            if pixels > MAX_DISPATCH_RGBA_PIXELS {
                return Err(format!(
                    "RGBA pixel count {pixels} exceeds JSON limit {MAX_DISPATCH_RGBA_PIXELS}"
                ));
            }
            let required = pixels
                .checked_mul(4)
                .ok_or_else(|| format!("RGBA byte size overflow for {w}x{h}"))?;
            let rgba = parse_rgba_bytes_raw(slots.get(0, "rgba"), required)?;
            validate_rgba(&rgba, w, h)?;
            to_bounded_json_string(&to_grayscale(&rgba, w, h), out_limit)
        }
        "binarize" => {
            let slots = parse_arg_slots(input_json)?;
            let image = parse_image_raw(slots.get(0, "image"), MAX_DISPATCH_IMAGE_PIXELS, None)?;
            let settings = parse_preprocess_settings_raw(slots.get(1, "settings"))?;
            to_bounded_json_string(&binarize(&image, &settings), out_limit)
        }
        "inkRatio" => {
            let slots = parse_arg_slots(input_json)?;
            let image = parse_image_raw(slots.get(0, "image"), MAX_DISPATCH_IMAGE_PIXELS, None)?;
            to_bounded_json_string(&numeric(ink_ratio(&image)), out_limit)
        }
        "boundingBox" => {
            let slots = parse_arg_slots(input_json)?;
            let image = parse_image_raw(slots.get(0, "image"), MAX_DISPATCH_IMAGE_PIXELS, None)?;
            to_bounded_json_string(&bounding_box(&image), out_limit)
        }
        "cropBinary" => {
            let slots = parse_arg_slots(input_json)?;
            let image = parse_image_raw(slots.get(0, "image"), MAX_DISPATCH_IMAGE_PIXELS, None)?;
            let rect = parse_js_rect_raw(slots.get(1, "rect"))?;
            to_bounded_json_string(&crop_binary(&image, &rect), out_limit)
        }
        "normalizeGlyphCoverage" => {
            let slots = parse_arg_slots(input_json)?;
            let glyph = parse_image_raw(slots.get(0, "glyph"), MAX_DISPATCH_IMAGE_PIXELS, None)?;
            to_bounded_json_string(&normalize_glyph_coverage(&glyph), out_limit)
        }
        "normalizeGlyph" => {
            let slots = parse_arg_slots(input_json)?;
            let glyph = parse_image_raw(slots.get(0, "glyph"), MAX_DISPATCH_IMAGE_PIXELS, None)?;
            to_bounded_json_string(&normalize_glyph(&glyph), out_limit)
        }
        "columnProjection" => {
            let slots = parse_arg_slots(input_json)?;
            let image = parse_image_raw(
                slots.get(0, "image"),
                MAX_DISPATCH_IMAGE_PIXELS,
                Some(MAX_PROJECTION_WIDTH),
            )?;
            to_bounded_json_string(&column_projection(&image), out_limit)
        }
        "segmentGlyphs" => {
            let slots = parse_arg_slots(input_json)?;
            let image = parse_image_raw(
                slots.get(0, "image"),
                MAX_DISPATCH_IMAGE_PIXELS,
                Some(MAX_PROJECTION_WIDTH),
            )?;
            let options = parse_segment_options_raw(slots.get(1, "options"))?;
            let result = segment_glyphs_bounded(&image, &options, MAX_SEGMENT_RUNS)
                .map_err(|_| format!("segmented runs exceed limit ({MAX_SEGMENT_RUNS})"))?;
            let wire = WireSegmentResult {
                boxes: &result.boxes,
                projection: &result.projection,
                column_threshold: numeric(result.column_threshold),
            };
            to_bounded_json_string(&wire, out_limit)
        }
        "thresholdCoverage" => {
            let slots = parse_arg_slots(input_json)?;
            let coverage = parse_bytes_raw(slots.get(0, "coverage"), MAX_BITMAP_PIXELS)?;
            to_bounded_json_string(&threshold_coverage(&coverage), out_limit)
        }
        "scoreMasks" => {
            let slots = parse_arg_slots(input_json)?;
            let a_raw = slots.get(0, "a").ok_or("missing mask a")?;
            let b_raw = slots.get(1, "b").ok_or("missing mask b")?;
            if a_raw.len() > MAX_DISPATCH_BITMAP_ARRAY_JSON_BYTES
                || b_raw.len() > MAX_DISPATCH_BITMAP_ARRAY_JSON_BYTES
            {
                return Err("mask array JSON exceeds limit".into());
            }
            let a = parse_bytes_raw(Some(a_raw), MAX_BITMAP_PIXELS)?;
            let b = parse_bytes_raw(Some(b_raw), MAX_BITMAP_PIXELS)?;
            to_bounded_json_string(&numeric(score_masks(&a, &b)), out_limit)
        }
        "scoreCoverage" => {
            let slots = parse_arg_slots(input_json)?;
            let a_raw = slots.get(0, "coverage").ok_or("missing coverage")?;
            let b_raw = slots.get(1, "template").ok_or("missing template")?;
            if a_raw.len() > MAX_DISPATCH_BITMAP_ARRAY_JSON_BYTES
                || b_raw.len() > MAX_DISPATCH_BITMAP_ARRAY_JSON_BYTES
            {
                return Err("coverage array JSON exceeds limit".into());
            }
            let a = parse_bytes_raw(Some(a_raw), MAX_BITMAP_PIXELS)?;
            let b = parse_bytes_raw(Some(b_raw), MAX_BITMAP_PIXELS)?;
            to_bounded_json_string(&numeric(score_coverage(&a, &b)), out_limit)
        }
        "packBitmap" => {
            let slots = parse_arg_slots(input_json)?;
            let mask = parse_bytes_raw(slots.get(0, "mask"), MAX_BITMAP_PIXELS)?;
            to_bounded_json_string(&pack_bitmap(&mask), out_limit)
        }
        "unpackBitmap" | "countInk" => {
            let slots = parse_arg_slots(input_json)?;
            let count = parse_pixel_count_raw(slots.get(1, "pixelCount"))?;
            let encoded: String = match slots.get(0, "encoded") {
                Some(raw) if !is_null_raw(Some(raw)) => {
                    serde_json::from_str(raw).map_err(|e| e.to_string())?
                }
                _ => String::new(),
            };
            if op == "countInk" {
                to_bounded_json_string(&count_ink(&encoded, count)?, out_limit)
            } else {
                to_bounded_json_string(&unpack_bitmap(&encoded, count)?, out_limit)
            }
        }
        "compileTemplates" => {
            let slots = parse_arg_slots(input_json)?;
            let profile = parse_bounded_profile_raw(slots.get(0, "profile"))?;
            to_bounded_json_string(&compile_templates(&profile), out_limit)
        }
        "matchGlyph" => {
            let slots = parse_arg_slots(input_json)?;
            let mask_raw = slots.get(0, "mask").ok_or("missing mask")?;
            if mask_raw.len() > MAX_DISPATCH_SMALL_OUTPUT_BYTES {
                return Err("mask JSON exceeds limit".into());
            }
            let mask = parse_bytes_raw(Some(mask_raw), TEMPLATE_PIXELS)?;
            if mask.len() != TEMPLATE_PIXELS {
                return Err(format!("mask length {} must equal {TEMPLATE_PIXELS}", mask.len()));
            }
            let templates = parse_bounded_templates_raw(slots.get(1, "templates"))?;
            to_bounded_json_string(&match_glyph(&mask, &templates), out_limit)
        }
        "recognizeFrame" => {
            let slots = parse_arg_slots(input_json)?;
            let frame_raw = slots.get(0, "frame").ok_or("missing frame")?;
            if frame_raw.len() > MAX_DISPATCH_IMAGE_JSON_BYTES {
                return Err("frame JSON exceeds limit".into());
            }
            let frame_fields = parse_raw_image_fields(frame_raw)?;
            let w = parse_strict_dim_raw(Some(frame_fields.width), "width", MAX_DISPATCH_RGBA_PIXELS)?;
            let h = parse_strict_dim_raw(Some(frame_fields.height), "height", MAX_DISPATCH_RGBA_PIXELS)?;
            let pixels = validate_dimensions(w, h)?;
            if pixels > MAX_DISPATCH_RGBA_PIXELS {
                return Err(format!(
                    "RGBA pixel count {pixels} exceeds JSON limit {MAX_DISPATCH_RGBA_PIXELS}"
                ));
            }
            let required = pixels
                .checked_mul(4)
                .ok_or_else(|| format!("RGBA byte size overflow for {w}x{h}"))?;
            let rgba = parse_rgba_bytes_raw(Some(frame_fields.data), required)?;
            validate_rgba(&rgba, w, h)?;
            let profile = parse_bounded_profile_raw(slots.get(1, "profile"))?;
            let templates = match slots.get(2, "templates") {
                Some(raw) if !is_null_raw(Some(raw)) => parse_bounded_templates_raw(Some(raw))?,
                _ => compile_templates(&profile),
            };
            let meta: Value = match slots.get(3, "meta") {
                Some(raw) if !is_null_raw(Some(raw)) => {
                    if raw.len() > MAX_DISPATCH_SMALL_OUTPUT_BYTES {
                        return Err("meta JSON exceeds limit".into());
                    }
                    let mut v: Value = serde_json::from_str(raw).map_err(|e| e.to_string())?;
                    normal_zero(&mut v);
                    v
                }
                _ => Value::Null,
            };
            let options: Value = match slots.get(4, "options") {
                Some(raw) if !is_null_raw(Some(raw)) => {
                    if raw.len() > MAX_DISPATCH_SMALL_OUTPUT_BYTES {
                        return Err("options JSON exceeds limit".into());
                    }
                    let mut v: Value = serde_json::from_str(raw).map_err(|e| e.to_string())?;
                    normal_zero(&mut v);
                    v
                }
                _ => Value::Null,
            };
            let result = recognize_frame_typed(&rgba, w, h, &profile, &templates, &meta, &options);
            to_bounded_json_string(&result, out_limit)
        }
        "mergeGlyphBoxes" => {
            let slots = parse_arg_slots(input_json)?;
            let boxes_raw = slots.get(0, "boxes").ok_or("missing boxes")?;
            let boxes: Vec<GlyphBox> =
                serde_json::from_str(boxes_raw).map_err(|e| e.to_string())?;
            let out = match (
                parse_safe_int_raw(slots.get(1, "from")),
                parse_safe_int_raw(slots.get(2, "to")),
            ) {
                (Some(from), Some(to)) if !boxes.is_empty() => {
                    let low = from.min(to).max(0);
                    let high = from.max(to).min(boxes.len() as i64 - 1);
                    if high <= low {
                        boxes
                    } else {
                        merge_glyph_boxes(&boxes, low as isize, high as isize)
                    }
                }
                _ => boxes,
            };
            to_bounded_json_string(&out, out_limit)
        }
        "splitGlyphBox" => {
            let slots = parse_arg_slots(input_json)?;
            let boxes_raw = slots.get(0, "boxes").ok_or("missing boxes")?;
            let boxes: Vec<GlyphBox> =
                serde_json::from_str(boxes_raw).map_err(|e| e.to_string())?;
            let out = match parse_safe_int_raw(slots.get(1, "index")) {
                Some(index) if index >= 0 && (index as u64) < (boxes.len() as u64) => {
                    let at_x = match slots.get(2, "atX") {
                        Some(raw) if !is_null_raw(Some(raw)) => {
                            parse_js_number_str(raw).unwrap_or(f64::NAN)
                        }
                        _ => 0.0,
                    };
                    split_glyph_box(&boxes, index as usize, at_x)
                }
                _ => boxes,
            };
            to_bounded_json_string(&out, out_limit)
        }
        "excludeGlyphBox" => {
            let slots = parse_arg_slots(input_json)?;
            let boxes_raw = slots.get(0, "boxes").ok_or("missing boxes")?;
            let boxes: Vec<GlyphBox> =
                serde_json::from_str(boxes_raw).map_err(|e| e.to_string())?;
            let out = match parse_safe_int_raw(slots.get(1, "index")) {
                Some(index) if index >= 0 && (index as u64) < (boxes.len() as u64) => {
                    exclude_glyph_box(&boxes, index as usize)
                }
                _ => boxes,
            };
            to_bounded_json_string(&out, out_limit)
        }
        "adjustGlyphBox" => {
            let slots = parse_arg_slots(input_json)?;
            let boxes_raw = slots.get(0, "boxes").ok_or("missing boxes")?;
            let boxes: Vec<GlyphBox> =
                serde_json::from_str(boxes_raw).map_err(|e| e.to_string())?;
            let out = match parse_safe_int_raw(slots.get(1, "index")) {
                Some(index) if index >= 0 && (index as u64) < (boxes.len() as u64) => {
                    let edge: String = match slots.get(2, "edge") {
                        Some(raw) if !is_null_raw(Some(raw)) && raw.len() <= 64 => {
                            serde_json::from_str(raw).unwrap_or_else(|_| "bottom".into())
                        }
                        _ => "bottom".into(),
                    };
                    let delta = match slots.get(3, "delta") {
                        Some(raw) if !is_null_raw(Some(raw)) => {
                            parse_js_number_str(raw).unwrap_or(f64::NAN)
                        }
                        _ => 0.0,
                    };
                    let (bw, bh) = parse_adjust_bounds_raw(slots.get(4, "bounds"));
                    adjust_glyph_box(&boxes, index as usize, &edge, delta, bw, bh)
                }
                _ => boxes,
            };
            to_bounded_json_string(&out, out_limit)
        }
        "clockJump" | "clockJumpSequence" => dispatch_clock_jump_json(input_json, out_limit),
        _ => {
            let input: Value = serde_json::from_str(input_json).map_err(|e| e.to_string())?;
            let result = dispatch(op, input)?;
            to_bounded_json_string(&result, out_limit)
        }
    }
}

fn arg<'a>(input: &'a Value, index: usize, key: &str) -> &'a Value {
    if let Some(a) = input.as_array() {
        a.get(index).unwrap_or(&Value::Null)
    } else {
        input.get(key).unwrap_or(&Value::Null)
    }
}
fn n(input: &Value, index: usize, key: &str, default: f64) -> f64 {
    let v = arg(input, index, key);
    if v.is_null() {
        default
    } else {
        number(v)
    }
}
fn s<'a>(input: &'a Value, index: usize, key: &str, default: &'a str) -> &'a str {
    arg(input, index, key).as_str().unwrap_or(default)
}
fn de<T: DeserializeOwned>(v: &Value) -> Result<T, String> {
    serde_json::from_value(v.clone()).map_err(|e| e.to_string())
}
fn strict_u8_value(v: &Value) -> Result<u8, String> {
    v.as_u64()
        .and_then(|n| u8::try_from(n).ok())
        .ok_or_else(|| "expected integer byte in 0..=255".to_string())
}
fn de_image_value(v: &Value, max_pixels: usize, max_width: Option<usize>) -> Result<Image, String> {
    let obj = v.as_object().ok_or_else(|| "expected image object".to_string())?;
    let w = parse_strict_dim_value(obj.get("width").unwrap_or(&Value::Null), "width", max_pixels)?;
    let h = parse_strict_dim_value(obj.get("height").unwrap_or(&Value::Null), "height", max_pixels)?;
    if let Some(limit_w) = max_width {
        if w > limit_w {
            return Err(format!("image width {w} exceeds projection limit {limit_w}"));
        }
    }
    let pixels = validate_dimensions(w, h)?;
    if pixels > max_pixels {
        return Err(format!("image pixel count {pixels} exceeds JSON limit {max_pixels}"));
    }
    let data_arr = obj
        .get("data")
        .and_then(Value::as_array)
        .ok_or_else(|| "expected image data array".to_string())?;
    if data_arr.len() != pixels {
        return Err(format!(
            "image data length {} does not match {w}x{h}",
            data_arr.len()
        ));
    }
    let mut data = Vec::with_capacity(pixels);
    for elem in data_arr {
        data.push(strict_u8_value(elem)?);
    }
    Ok(Image {
        data,
        width: w,
        height: h,
    })
}
fn bytes_value(v: &Value, min_len: usize, keep_len: Option<usize>, max_len: usize) -> Result<Vec<u8>, String> {
    if let Some(array) = v.as_array() {
        if array.len() < min_len {
            return Err(format!(
                "byte data length {} is shorter than required {min_len}",
                array.len()
            ));
        }
        if array.len() > max_len {
            return Err(format!("byte array exceeds limit {max_len}"));
        }
        let out_len = keep_len.unwrap_or(array.len()).min(array.len());
        let mut out = Vec::with_capacity(out_len);
        for (idx, elem) in array.iter().enumerate() {
            let b = strict_u8_value(elem)?;
            if idx < out_len {
                out.push(b);
            }
        }
        Ok(out)
    } else if let Some(map) = v.as_object() {
        if map.len() < min_len {
            return Err(format!(
                "byte data length {} is shorter than required {min_len}",
                map.len()
            ));
        }
        if map.len() > max_len {
            return Err(format!("byte object exceeds limit {max_len}"));
        }
        let out_len = keep_len.unwrap_or(map.len()).min(map.len());
        let mut out = Vec::with_capacity(out_len);
        for i in 0..map.len() {
            let elem = map
                .get(&i.to_string())
                .ok_or_else(|| "byte object keys must be dense 0..len".to_string())?;
            let b = strict_u8_value(elem)?;
            if i < out_len {
                out.push(b);
            }
        }
        Ok(out)
    } else {
        Err("expected byte array".into())
    }
}
fn arr(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or(&[])
}
fn normal_zero(v: &mut Value) {
    if v.get("$number").and_then(Value::as_str) == Some("-0") {
        *v = json!(-0.0);
    } else if let Some(a) = v.as_array_mut() {
        for n in a {
            normal_zero(n);
        }
    } else if let Some(o) = v.as_object_mut() {
        for n in o.values_mut() {
            normal_zero(n);
        }
    }
}

/// JSON operation bridge used by the CLI and Rust tests.
/// Input accepts TypeScript positional argument arrays or named parameter objects.
pub fn dispatch(op: &str, mut input: Value) -> Result<Value, String> {
    if dispatch_json_limit(op).is_none() {
        return Err(format!("unknown operation: {op}"));
    }
    normal_zero(&mut input);
    let a = |i, k| arg(&input, i, k);
    let num = |i, k, d| n(&input, i, k, d);
    let text = |i, k, d| s(&input, i, k, d);
    Ok(match op {
        "contentRect" => json!(content_rect(
            num(0, "videoWidth", 0.0),
            num(1, "videoHeight", 0.0),
            num(2, "elementWidth", 0.0),
            num(3, "elementHeight", 0.0)
        )),
        "pointToFraction" => {
            let p = a(0, "point");
            let c: Rect = de(a(1, "content"))?;
            if c.width <= 0.0 || c.height <= 0.0 {
                json!({"x":0,"y":0})
            } else {
                json!({"x":clamp01((number(&p["x"])-c.x)/c.width),"y":clamp01((number(&p["y"])-c.y)/c.height)})
            }
        }
        "roiToPixels" => {
            let w = parse_strict_dim_value(a(1, "frameWidth"), "frameWidth", MAX_IMAGE_PIXELS)?;
            let h = parse_strict_dim_value(a(2, "frameHeight"), "frameHeight", MAX_IMAGE_PIXELS)?;
            validate_dimensions(w, h)?;
            json!(roi_to_pixels(&de(a(0, "roi"))?, w, h))
        }
        "normalizeRoi" => json!(normalize_roi(&de(a(0, "roi"))?)),
        "toGrayscale" => {
            let w = parse_strict_dim_value(a(1, "width"), "width", MAX_DISPATCH_RGBA_PIXELS)?;
            let h = parse_strict_dim_value(a(2, "height"), "height", MAX_DISPATCH_RGBA_PIXELS)?;
            let pixels = validate_dimensions(w, h)?;
            if pixels > MAX_DISPATCH_RGBA_PIXELS {
                return Err(format!(
                    "RGBA pixel count {pixels} exceeds JSON limit {MAX_DISPATCH_RGBA_PIXELS}"
                ));
            }
            let required = pixels
                .checked_mul(4)
                .ok_or_else(|| format!("RGBA byte size overflow for {w}x{h}"))?;
            let rgba = bytes_value(a(0, "rgba"), required, Some(required), MAX_DISPATCH_RGBA_BYTES)?;
            validate_rgba(&rgba, w, h)?;
            json!(to_grayscale(&rgba, w, h))
        }
        "binarize" => json!(binarize(
            &de_image_value(a(0, "image"), MAX_DISPATCH_IMAGE_PIXELS, None)?,
            &de(a(1, "settings"))?
        )),
        "inkRatio" => numeric(ink_ratio(&de_image_value(
            a(0, "image"),
            MAX_DISPATCH_IMAGE_PIXELS,
            None,
        )?)),
        "boundingBox" => json!(bounding_box(&de_image_value(
            a(0, "image"),
            MAX_DISPATCH_IMAGE_PIXELS,
            None
        )?)),
        "cropBinary" => json!(crop_binary(
            &de_image_value(a(0, "image"), MAX_DISPATCH_IMAGE_PIXELS, None)?,
            &parse_js_rect_value(a(1, "rect"))?
        )),
        "normalizeGlyphCoverage" => json!(normalize_glyph_coverage(&de_image_value(
            a(0, "glyph"),
            MAX_DISPATCH_IMAGE_PIXELS,
            None
        )?)),
        "normalizeGlyph" => json!(normalize_glyph(&de_image_value(
            a(0, "glyph"),
            MAX_DISPATCH_IMAGE_PIXELS,
            None
        )?)),
        "thresholdCoverage" => json!(threshold_coverage(&bytes_value(
            a(0, "coverage"),
            0,
            None,
            MAX_BITMAP_PIXELS
        )?)),
        "columnProjection" => json!(column_projection(&de_image_value(
            a(0, "image"),
            MAX_DISPATCH_IMAGE_PIXELS,
            Some(MAX_PROJECTION_WIDTH)
        )?)),
        "segmentGlyphs" => {
            let image = de_image_value(
                a(0, "image"),
                MAX_DISPATCH_IMAGE_PIXELS,
                Some(MAX_PROJECTION_WIDTH),
            )?;
            let result = segment_glyphs_bounded(&image, a(1, "options"), MAX_SEGMENT_RUNS)
                .map_err(|_| format!("segmented runs exceed limit ({MAX_SEGMENT_RUNS})"))?;
            json!(WireSegmentResult {
                boxes: &result.boxes,
                projection: &result.projection,
                column_threshold: numeric(result.column_threshold),
            })
        }
        "mergeGlyphBoxes" => {
            let boxes = de::<Vec<GlyphBox>>(a(0, "boxes"))?;
            match (
                parse_safe_int_value(a(1, "from")),
                parse_safe_int_value(a(2, "to")),
            ) {
                (Some(from), Some(to)) if !boxes.is_empty() => {
                    let low = from.min(to).max(0);
                    let high = from.max(to).min(boxes.len() as i64 - 1);
                    if high <= low {
                        json!(boxes)
                    } else {
                        json!(merge_glyph_boxes(&boxes, low as isize, high as isize))
                    }
                }
                _ => json!(boxes),
            }
        }
        "splitGlyphBox" => {
            let boxes = de::<Vec<GlyphBox>>(a(0, "boxes"))?;
            match parse_safe_int_value(a(1, "index")) {
                Some(index) if index >= 0 && (index as u64) < (boxes.len() as u64) => {
                    json!(split_glyph_box(&boxes, index as usize, num(2, "atX", 0.0)))
                }
                _ => json!(boxes),
            }
        }
        "excludeGlyphBox" => {
            let boxes = de::<Vec<GlyphBox>>(a(0, "boxes"))?;
            match parse_safe_int_value(a(1, "index")) {
                Some(index) if index >= 0 && (index as u64) < (boxes.len() as u64) => {
                    json!(exclude_glyph_box(&boxes, index as usize))
                }
                _ => json!(boxes),
            }
        }
        "adjustGlyphBox" => {
            let boxes = de::<Vec<GlyphBox>>(a(0, "boxes"))?;
            let bounds = a(4, "bounds");
            match parse_safe_int_value(a(1, "index")) {
                Some(index) if index >= 0 && (index as u64) < (boxes.len() as u64) => {
                    json!(adjust_glyph_box(
                        &boxes,
                        index as usize,
                        text(2, "edge", "bottom"),
                        num(3, "delta", 0.0),
                        number(&bounds["width"]),
                        number(&bounds["height"])
                    ))
                }
                _ => json!(boxes),
            }
        }
        "scoreMasks" => numeric(score_masks(
            &bytes_value(a(0, "a"), 0, None, MAX_BITMAP_PIXELS)?,
            &bytes_value(a(1, "b"), 0, None, MAX_BITMAP_PIXELS)?,
        )),
        "scoreCoverage" => numeric(score_coverage(
            &bytes_value(a(0, "coverage"), 0, None, MAX_BITMAP_PIXELS)?,
            &bytes_value(a(1, "template"), 0, None, MAX_BITMAP_PIXELS)?,
        )),
        "compileTemplates" => {
            let p: RecognitionProfile = de(a(0, "profile"))?;
            validate_profile_value(&p)?;
            json!(compile_templates(&p))
        }
        "matchGlyph" => {
            let mask = bytes_value(a(0, "mask"), TEMPLATE_PIXELS, Some(TEMPLATE_PIXELS), TEMPLATE_PIXELS)?;
            let templates: CompiledTemplates = de(a(1, "templates"))?;
            validate_compiled_templates_value(&templates)?;
            json!(match_glyph(&mask, &templates))
        }
        "recognizeFrame" => {
            let f = a(0, "frame");
            let w = parse_strict_dim_value(&f["width"], "width", MAX_DISPATCH_RGBA_PIXELS)?;
            let h = parse_strict_dim_value(&f["height"], "height", MAX_DISPATCH_RGBA_PIXELS)?;
            let pixels = validate_dimensions(w, h)?;
            if pixels > MAX_DISPATCH_RGBA_PIXELS {
                return Err(format!(
                    "RGBA pixel count {pixels} exceeds JSON limit {MAX_DISPATCH_RGBA_PIXELS}"
                ));
            }
            let required = pixels
                .checked_mul(4)
                .ok_or_else(|| format!("RGBA byte size overflow for {w}x{h}"))?;
            let rgba = bytes_value(&f["data"], required, Some(required), MAX_DISPATCH_RGBA_BYTES)?;
            validate_rgba(&rgba, w, h)?;
            let p: RecognitionProfile = de(a(1, "profile"))?;
            validate_profile_value(&p)?;
            let t = if a(2, "templates").is_null() {
                compile_templates(&p)
            } else {
                let parsed: CompiledTemplates = de(a(2, "templates"))?;
                validate_compiled_templates_value(&parsed)?;
                parsed
            };
            recognize_frame(&rgba, w, h, &p, &t, a(3, "meta"), a(4, "options"))
        }
        "packBitmap" => json!(pack_bitmap(&bytes_value(
            a(0, "mask"),
            0,
            None,
            MAX_BITMAP_PIXELS
        )?)),
        "unpackBitmap" | "countInk" => {
            let count_val = a(1, "pixelCount");
            let count = if let Some(n) = count_val.as_u64() {
                if n <= MAX_BITMAP_PIXELS as u64 {
                    n as usize
                } else {
                    return Err(format!("invalid pixel count: {n}"));
                }
            } else if count_val.as_f64().is_some_and(|f| f == 0.0 && f.is_sign_negative()) {
                0
            } else {
                let raw_text = serde_json::to_string(count_val).unwrap_or_else(|_| "NaN".into());
                return Err(format!(
                    "invalid pixel count: {}",
                    format_js_number_error(&raw_text)
                ));
            };
            let encoded = text(0, "encoded", "");
            if op == "countInk" {
                json!(count_ink(encoded, count)?)
            } else {
                json!(unpack_bitmap(encoded, count)?)
            }
        }
        "parseCountdown" => json!(parse_countdown(
            text(0, "text", ""),
            text(1, "format", "auto")
        )),
        "clockJump" | "clockJumpSequence" => {
            let value = if input.is_array() { &input[0] } else { &input };
            let source = value["source"].as_str().unwrap_or("official");
            if source.len() > MAX_CLOCK_JUMP_SOURCE_BYTES {
                return Err(format!(
                    "clockJump source exceeds limit ({MAX_CLOCK_JUMP_SOURCE_BYTES} bytes)"
                ));
            }
            let mut d = ClockJumpDetector::new(source, value["options"].clone());
            let mut results = vec![];
            if let Some(ops) = value["operations"].as_array() {
                if ops.len() > MAX_CLOCK_JUMP_OPS {
                    return Err(format!(
                        "clockJump batch exceeds limit ({MAX_CLOCK_JUMP_OPS})"
                    ));
                }
                for op in ops {
                    let Some(map) = op.as_object() else {
                        return Err("clockJump operation must be an object".into());
                    };
                    if map.get("type").and_then(Value::as_str) == Some("reset") {
                        d.reset();
                    } else {
                        results.push(d.push(map.get("outcome").cloned().unwrap_or(Value::Null)));
                    }
                }
            } else {
                let outcomes = arr(&value["outcomes"]);
                if outcomes.len() > MAX_CLOCK_JUMP_OPS {
                    return Err(format!(
                        "clockJump batch exceeds limit ({MAX_CLOCK_JUMP_OPS})"
                    ));
                }
                for out in outcomes {
                    results.push(d.push(out.clone()));
                }
            }
            json!(results)
        }
        "clockAnchorMs" => numeric(clock_anchor_ms(a(0, "event"))),
        "median" => numeric(median(
            &arr(a(0, "values")).iter().map(number).collect::<Vec<_>>(),
        )),
        "estimateOffset" => estimate_offset(
            arr(a(0, "officialEvents")),
            arr(a(1, "commentaryEvents")),
            a(2, "options"),
        ),
        "clampOffset" => numeric(clamp_offset_with_limit(
            num(0, "offset", f64::NAN),
            a(1, "max"),
        )),
        "rewindForOffset" => rewind_for_offset(num(0, "offset", f64::NAN)),
        "offsetFromRewind" => numeric(offset_from_rewind(a(0, "rewind"))),
        "seekableRange" => seekable_range(a(0, "timebase")),
        "availableRewind" => numeric(available_rewind(a(0, "snapshot"))),
        "planOffsetChange" => plan_offset_change(if input.is_array() {
            a(0, "input")
        } else {
            &input
        }),
        "planIsComplete" => json!(plan_is_complete(a(0, "plan"), num(1, "tolerance", 0.05))),
        "isAligned" => json!(is_aligned(
            num(0, "offset", f64::NAN),
            num(1, "deadband", 0.1)
        )),
        "describeOffset" => json!(describe_offset(
            num(0, "offset", f64::NAN),
            num(1, "deadband", 0.1)
        )),
        "snapOffset" => numeric(snap_offset_with_limit(
            num(0, "value", f64::NAN),
            num(1, "step", f64::NAN),
            a(2, "max"),
        )),
        "createEmptyProfile" => empty_profile(
            text(0, "id", "custom/untitled"),
            text(1, "name", "未命名场景"),
        ),
        "profileReadiness" => profile_readiness(&de(a(0, "profile"))?),
        _ => return Err(format!("unknown operation: {op}")),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dual_shapes() {
        assert_eq!(dispatch("clampOffset", json!([120])).unwrap(), json!(60.0));
        assert_eq!(
            dispatch("clampOffset", json!({"offset":120})).unwrap(),
            json!(60.0)
        );
        assert_eq!(
            dispatch("clampOffset", json!([{"$number":"NaN"}])).unwrap(),
            json!(0.0)
        );
    }

    #[test]
    fn missing_median() {
        assert_eq!(
            dispatch("median", json!([[]])).unwrap(),
            json!({"$number":"NaN"})
        );
    }

    #[test]
    fn dispatch_json_rejects_unknown_oversized_deep_and_fractional_inputs() {
        assert!(dispatch_json("notAnOp", "{invalid json").unwrap_err().contains("unknown operation"));
        let huge_control = " ".repeat(MAX_DISPATCH_CONTROL_JSON_BYTES + 1);
        assert!(dispatch_json("parseCountdown", &huge_control).unwrap_err().contains("exceeds limit"));

        let deep = format!("{}{}", "[".repeat(MAX_JSON_DEPTH + 1), "]".repeat(MAX_JSON_DEPTH + 1));
        assert!(dispatch_json("parseCountdown", &deep).unwrap_err().contains("nesting depth"));

        // Fractional dimensions must be rejected without truncation across all dimension ops.
        assert!(dispatch_json("roiToPixels", r#"[{"x":0,"y":0,"w":1,"h":1}, 10.5, 10]"#).is_err());
        assert!(dispatch_json("roiToPixels", r#"[{"x":0,"y":0,"w":1,"h":1}, 10.0, 10]"#).is_err());
        assert!(dispatch_json("toGrayscale", r#"[[0,0,0,0], 1.5, 1]"#).is_err());
        assert!(dispatch_json("toGrayscale", r#"[[0,0,0,0], 16777216.0000000001, 1]"#).is_err());
        assert!(dispatch_json("binarize", r#"[{"data":[0],"width":1.5,"height":1},{"scale":1,"threshold":128,"invert":false}]"#).is_err());
        assert!(dispatch_json("recognizeFrame", r#"[{"data":[0,0,0,0],"width":1.5,"height":1},{},null,{},{}]"#).is_err());

        // Whitespace-padded empty array with huge declared dimensions fails without pre-allocating.
        let padded_empty = format!("[[{}], 1024, 1024]", " ".repeat(1024));
        assert!(dispatch_json("toGrayscale", &padded_empty).is_err());
        assert!(dispatch_json("toGrayscale", r#"[[], 65536, 65536]"#).is_err());
        assert!(dispatch_json("toGrayscale", r#"[[0,0,0,0], 2, 2]"#).is_err());
        assert!(dispatch_json("boundingBox", r#"[{"data":[0,0,0],"width":2,"height":2}]"#).is_err());
        assert!(dispatch_json("columnProjection", r#"[{"data":[],"width":65536,"height":65536}]"#).is_err());
    }

    #[test]
    fn rgba_tail_and_raw_object_key_validation() {
        // Valid RGBA array with trailing valid bytes retains only required pixels.
        let gray: Image = serde_json::from_str(
            &dispatch_json("toGrayscale", r#"[[255,0,0,255, 0,255,0,255], 1, 1]"#).unwrap(),
        )
        .unwrap();
        assert_eq!(gray, Image { data: vec![76], width: 1, height: 1 });

        // Invalid trailing element in RGBA array is rejected.
        assert!(dispatch_json("toGrayscale", r#"[[255,0,0,255, 256], 1, 1]"#).is_err());
        assert!(dispatch_json("toGrayscale", r#"[[255,0,0,255, 1.5], 1, 1]"#).is_err());

        // Dense RGBA object works (including valid tail); escaped/sparse/duplicate/overlong keys fail.
        let obj_gray: Image = serde_json::from_str(
            &dispatch_json(
                "toGrayscale",
                r#"[{"0":255,"1":0,"2":0,"3":255,"4":10,"5":20}, 1, 1]"#,
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(obj_gray, Image { data: vec![76], width: 1, height: 1 });
        assert!(dispatch_json("toGrayscale", r#"[{"\u0030":255,"1":0,"2":0,"3":255}, 1, 1]"#).is_err());
        assert!(dispatch_json("toGrayscale", r#"[{"0":255,"0":0,"2":0,"3":255}, 1, 1]"#).is_err());
        assert!(dispatch_json("toGrayscale", r#"[{"0":255,"2":0,"3":0,"4":255}, 1, 1]"#).is_err());
        assert!(dispatch_json("toGrayscale", r#"[{"99999999":255,"1":0,"2":0,"3":255}, 1, 1]"#).is_err());
        assert!(dispatch_json("toGrayscale", r#"[{"0":255,"1":256,"2":0,"3":255}, 1, 1]"#).is_err());
    }

    #[test]
    fn glyph_indices_crop_non_finite_and_bitmap_error_formatting() {
        let boxes_str = r#"[{"x":0.0,"y":0.0,"width":10.0,"height":20.0,"ink":40.0},{"x":12.0,"y":0.0,"width":4.0,"height":20.0,"ink":8.0}]"#;
        let boxes: Value = serde_json::from_str(boxes_str).unwrap();

        // Fractional / NaN / unsafe indices return unmodified boxes without throwing.
        for (op, raw) in [
            ("splitGlyphBox", format!("[{boxes_str}, 0.5, 4]")),
            ("excludeGlyphBox", format!("[{boxes_str}, {{\"$number\":\"NaN\"}}]")),
            ("adjustGlyphBox", format!("[{boxes_str}, 0.5, \"left\", 2, {{\"width\":20,\"height\":20}}]")),
            ("splitGlyphBox", format!("[{boxes_str}, 4294967296, 4]")),
            ("mergeGlyphBoxes", format!("[{boxes_str}, 0.5, 1]")),
        ] {
            let out: Value = serde_json::from_str(&dispatch_json(op, &raw).unwrap()).unwrap();
            assert_eq!(out, boxes, "op={op}");
        }

        // Safe integers beyond i32::MAX clamp in i64 before narrowing and merge identically to TS.
        let merged: Vec<GlyphBox> = serde_json::from_str(
            &dispatch_json("mergeGlyphBoxes", &format!("[{boxes_str}, -5000000000, 5000000000]")).unwrap(),
        )
        .unwrap();
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].width, 16.0);

        // -0 / {"$number":"-0"} is accepted as index 0.
        let excluded: Vec<GlyphBox> = serde_json::from_str(
            &dispatch_json("excludeGlyphBox", &format!("[{boxes_str}, {{\"$number\":\"-0\"}}]")).unwrap(),
        )
        .unwrap();
        assert_eq!(excluded.len(), 1);

        // cropBinary accepts $number non-finite rect tags and returns empty 0x0.
        let cropped: Image = serde_json::from_str(
            &dispatch_json(
                "cropBinary",
                r#"[{"data":[0,0,0,255,255,255],"width":3,"height":2},{"x":{"$number":"NaN"},"y":0,"width":2,"height":1}]"#,
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(cropped, Image { data: Vec::new(), width: 0, height: 0 });

        // unpackBitmap accepts -0 and formats JS error messages verbatim (including 1e21 -> 1e+21).
        assert_eq!(dispatch_json("unpackBitmap", r#"["", {"$number":"-0"}]"#).unwrap(), "[]");
        assert_eq!(dispatch_json("unpackBitmap", r#"["", 1e21]"#).unwrap_err(), "invalid pixel count: 1e+21");
        assert_eq!(dispatch_json("unpackBitmap", r#"["", 1.5]"#).unwrap_err(), "invalid pixel count: 1.5");
        assert_eq!(dispatch_json("unpackBitmap", r#"["", -1]"#).unwrap_err(), "invalid pixel count: -1");
        assert_eq!(
            dispatch_json("unpackBitmap", &format!("[\"\", {}]", MAX_BITMAP_PIXELS + 1)).unwrap_err(),
            format!("invalid pixel count: {}", MAX_BITMAP_PIXELS + 1)
        );
        assert_eq!(
            dispatch_json("unpackBitmap", r#"["", {"$number":"NaN"}]"#).unwrap_err(),
            "invalid pixel count: NaN"
        );
    }

    #[test]
    fn closed_chaining_budgets_and_downstream_projection_limits() {
        // 1. Full valid chain: toGrayscale -> binarize -> cropBinary -> columnProjection -> segmentGlyphs.
        let gray_json = dispatch_json(
            "toGrayscale",
            r#"[[255,255,255,255, 0,0,0,255, 255,255,255,255, 255,255,255,255, 0,0,0,255, 255,255,255,255], 3, 2]"#,
        )
        .unwrap();
        let bin_json = dispatch_json(
            "binarize",
            &format!("[{gray_json}, {{\"scale\":1.0,\"threshold\":128.0,\"invert\":false}}]"),
        )
        .unwrap();
        let crop_json = dispatch_json(
            "cropBinary",
            &format!("[{bin_json}, {{\"x\":0,\"y\":0,\"width\":3,\"height\":2}}]"),
        )
        .unwrap();
        let proj_json = dispatch_json("columnProjection", &format!("[{crop_json}]")).unwrap();
        assert_eq!(proj_json, "[2,0,2]");
        let seg: SegmentResult = serde_json::from_str(
            &dispatch_json("segmentGlyphs", &format!("[{crop_json}, {{\"minGlyphWidth\":1}}]")).unwrap(),
        )
        .unwrap();
        assert_eq!(seg.boxes.len(), 2);

        // 2. Downstream columnProjection / segmentGlyphs explicitly reject width > MAX_PROJECTION_WIDTH
        //    even though binarize accepts valid pixels <= MAX_DISPATCH_IMAGE_PIXELS.
        let wide_pixels = MAX_PROJECTION_WIDTH + 1;
        let wide_img = format!(
            "{{\"data\":[{}],\"width\":{wide_pixels},\"height\":1}}",
            vec!["0"; wide_pixels].join(",")
        );
        let wide_bin = dispatch_json(
            "binarize",
            &format!("[{wide_img}, {{\"scale\":1.0,\"threshold\":128.0,\"invert\":false}}]"),
        )
        .unwrap();
        assert!(dispatch_json("columnProjection", &format!("[{wide_bin}]")).is_err());
        assert!(dispatch_json("segmentGlyphs", &format!("[{wide_bin}, {{}}]")).is_err());

        // 3. segmentGlyphs rejects > MAX_SEGMENT_RUNS mid-scan.
        let runs_w = (MAX_SEGMENT_RUNS + 2) * 2;
        let alt_data = (0..runs_w)
            .map(|i| if i % 2 == 0 { "255" } else { "0" })
            .collect::<Vec<_>>()
            .join(",");
        let alt_json = format!(
            "[{{\"data\":[{alt_data}],\"width\":{runs_w},\"height\":1}}, {{\"minGlyphWidth\":1}}]"
        );
        assert!(dispatch_json("segmentGlyphs", &alt_json).is_err());

        // 4. Compile max 11 chars x 96 samples (~6.2 MiB JSON) and feed directly into matchGlyph.
        let mut p: RecognitionProfile =
            serde_json::from_value(empty_profile("custom/max", "Max")).unwrap();
        let sample_data = pack_bitmap(&vec![255; TEMPLATE_PIXELS]);
        for c in CLOCK_CHARS {
            let mut list = Vec::with_capacity(MAX_TEMPLATE_SAMPLES_PER_CHAR);
            for i in 0..MAX_TEMPLATE_SAMPLES_PER_CHAR {
                list.push(TemplateSample {
                    id: format!("{c}-{i}"),
                    data: sample_data.clone(),
                    created_at: 0.0,
                    origin: None,
                });
            }
            p.templates.insert(c.into(), list);
        }
        let compiled_json =
            dispatch_json("compileTemplates", &serde_json::to_string(&json!([p])).unwrap()).unwrap();
        assert!(compiled_json.len() > 5 * 1024 * 1024 && compiled_json.len() <= MAX_DISPATCH_TEMPLATES_JSON_BYTES);
        let query_mask = serde_json::to_string(&vec![255u8; TEMPLATE_PIXELS]).unwrap();
        let match_out: GlyphMatch = serde_json::from_str(
            &dispatch_json("matchGlyph", &format!("[{query_mask},{compiled_json}]")).unwrap(),
        )
        .unwrap();
        assert_eq!(match_out.char.as_deref(), Some("0"));

        // 5. Reject non-CLOCK_CHARS and mismatched chars/masks in matchGlyph.
        let bad_templates = format!(
            "[{query_mask},{{\"chars\":[\"0\",\"X\"],\"masks\":[[\"0\",[{query_mask}]],[\"X\",[{query_mask}]]]}}]"
        );
        assert!(dispatch_json("matchGlyph", &bad_templates).is_err());
        let mismatched = format!(
            "[{query_mask},{{\"chars\":[\"0\"],\"masks\":[[\"1\",[{query_mask}]]]}}]"
        );
        assert!(dispatch_json("matchGlyph", &mismatched).is_err());

        // 6. clockJump rejects overlong source, oversized batch, and non-object operations without panicking.
        let long_source = "a".repeat(MAX_CLOCK_JUMP_SOURCE_BYTES + 1);
        assert!(dispatch_json("clockJump", &format!("[{{\"source\":\"{long_source}\",\"outcomes\":[]}}]")).is_err());
        let too_many_ops = format!(
            "[{{\"source\":\"official\",\"outcomes\":[{}]}}]",
            vec!["{\"status\":\"failed\"}"; MAX_CLOCK_JUMP_OPS + 1].join(",")
        );
        assert!(dispatch_json("clockJump", &too_many_ops).is_err());
        for bad_op in ["123", "\"bad\"", "true", "[]", "null"] {
            let payload = format!("[{{\"source\":\"official\",\"operations\":[{bad_op}]}}]");
            let err = dispatch_json("clockJump", &payload).unwrap_err();
            assert!(err.contains("object"), "unexpected err: {err}");
            let err_seq = dispatch_json("clockJumpSequence", &payload).unwrap_err();
            assert!(err_seq.contains("object"), "unexpected err: {err_seq}");
        }

        // 7. segmentGlyphs streams options without DOM-expanding unknown large shallow arrays or
        //    decoding huge escaped unknown keys, rejects huge wrong-type options directly, handles
        //    long finite numeric literals (>64 bytes), and matches JS Math.max(1, NaN) semantics.
        let junk_array = vec!["0"; 200_000].join(",");
        let escaped_key = r"\u0061".repeat(30_000);
        let long_min_ink = format!("0.08{}", "0".repeat(80));
        let seg_with_junk = format!(
            "[{crop_json}, {{\"{escaped_key}\":[{junk_array}],\"minGlyphWidth\":1,\"minInkRatio\":{long_min_ink}}}]"
        );
        let seg_junk: SegmentResult =
            serde_json::from_str(&dispatch_json("segmentGlyphs", &seg_with_junk).unwrap()).unwrap();
        assert_eq!(seg_junk.boxes.len(), 2);

        let bad_opts_str = format!("[{crop_json}, \"{}\"]", "x".repeat(200_000));
        assert_eq!(
            dispatch_json("segmentGlyphs", &bad_opts_str).unwrap_err(),
            "segment options must be an object or null"
        );

        let nan_seg: Value = serde_json::from_str(
            &dispatch_json(
                "segmentGlyphs",
                &format!("[{crop_json}, {{\"minColumnInk\":{{\"$number\":\"NaN\"}},\"minGlyphWidth\":1}}]"),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(nan_seg["boxes"].as_array().unwrap().len(), 0);
        assert_eq!(nan_seg["columnThreshold"], json!({"$number": "NaN"}));

        let huge_bad_dim = format!("[[0,0,0,0], \"{}\", 1]", "x".repeat(10_000));
        let dim_err = dispatch_json("toGrayscale", &huge_bad_dim).unwrap_err();
        assert!(dim_err.len() <= MAX_DISPATCH_ERROR_BYTES);
        assert!(!dim_err.contains("xxxx"));

        // Huge escaped wrong-type string elements in RGBA, image, and template mask byte arrays
        // are rejected in O(1) without Serde error/unescape allocation.
        let huge_escaped_elem = format!("\"{}\"", r"\u0041".repeat(40_000));
        assert_eq!(
            dispatch_json("toGrayscale", &format!("[[{huge_escaped_elem}], 1, 1]")).unwrap_err(),
            "expected integer byte in 0..=255"
        );
        assert_eq!(
            dispatch_json(
                "binarize",
                &format!(
                    "[{{\"data\":[{huge_escaped_elem}],\"width\":1,\"height\":1}},{{\"scale\":1,\"threshold\":128,\"invert\":false}}]"
                )
            )
            .unwrap_err(),
            "expected integer byte in 0..=255"
        );
        assert_eq!(
            dispatch_json(
                "matchGlyph",
                &format!(
                    "[{query_mask},{{\"chars\":[\"0\"],\"masks\":[[\"0\",[[{huge_escaped_elem}]]]]}}]"
                )
            )
            .unwrap_err(),
            "expected integer byte in 0..=255"
        );

        // 8. unpackBitmap enforces UTF-16 code-unit length consistently with JS (borderline non-ASCII).
        let borderline_ok_utf16 = "é".repeat(MAX_BITMAP_ENCODED_CHARS);
        let borderline_err = unpack_bitmap(&borderline_ok_utf16, 8).unwrap_err();
        assert_eq!(borderline_err, "invalid base64 character at 0");
        let over_utf16 = "é".repeat(MAX_BITMAP_ENCODED_CHARS + 1);
        assert_eq!(
            unpack_bitmap(&over_utf16, 8).unwrap_err(),
            "bitmap encoding exceeds limit"
        );
    }
}
