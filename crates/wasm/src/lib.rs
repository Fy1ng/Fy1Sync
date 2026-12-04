#![forbid(unsafe_code)]
//! Thin JSON/byte-array bridge; all algorithms live in stream-syncer-core.
#[cfg(target_arch = "wasm32")]
use stream_syncer_core::{dispatch_json_limit, truncate_error};
use stream_syncer_core::{
    check_json_depth, dispatch_json, MAX_CLOCK_JUMP_SOURCE_BYTES, MAX_IMAGE_PIXELS, MAX_JSON_DEPTH,
};
use wasm_bindgen::prelude::*;

const MAX_OP_NAME_BYTES: usize = 64;
const MAX_CONTROL_JSON_BYTES: usize = 64 * 1024;
#[cfg(target_arch = "wasm32")]
const MAX_BASIC_TEMPLATES_JSON_BYTES: usize = 1_000_000;
#[cfg(target_arch = "wasm32")]
const MAX_BASIC_ROI_JSON_BYTES: usize = 1024;
const MAX_CAMERA_DIM: usize = 960;

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen(inline_js = "
const fnCall = Function.prototype.call;
const fnBind = Function.prototype.bind;
const uncurry = (fn) => fnBind.call(fnCall, fn);
const getOwnDesc = Object.getOwnPropertyDescriptor;
const taProto = Object.getPrototypeOf(Uint8Array.prototype);
const taByteLength = uncurry(getOwnDesc(taProto, 'byteLength').get);
const taBuffer = uncurry(getOwnDesc(taProto, 'buffer').get);
const taByteOffset = uncurry(getOwnDesc(taProto, 'byteOffset').get);
const taToStringTag = uncurry(getOwnDesc(taProto, Symbol.toStringTag).get);
const memBuffer = uncurry(getOwnDesc(WebAssembly.Memory.prototype, 'buffer').get);
const OrigUint8Array = Uint8Array;
const u8Set = uncurry(OrigUint8Array.prototype.set);
const strCharCodeAt = uncurry(String.prototype.charCodeAt);
const isInteger = Number.isInteger;
const encoder = new TextEncoder();
const encodeInto = fnBind.call(TextEncoder.prototype.encodeInto, encoder);
const decoder = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true });
const decodeUtf8 = fnBind.call(TextDecoder.prototype.decode, decoder);

export function js_check_dim(value, maxDim) {
  if (typeof value !== 'number' || !isInteger(value) || value < 0 || value > maxDim) {
    return -1;
  }
  return value;
}

export function js_utf8_len_bounded(value, maxBytes) {
  if (typeof value !== 'string') return -1;
  const len = value.length;
  if (len > maxBytes) return -2;
  let bytes = 0;
  for (let i = 0; i < len; i++) {
    const c = strCharCodeAt(value, i);
    if (c < 0x80) {
      bytes += 1;
    } else if (c < 0x800) {
      bytes += 2;
    } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < len) {
      const next = strCharCodeAt(value, i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
    if (bytes > maxBytes) return -2;
  }
  return bytes;
}

export function js_copy_utf8(value, wasmMem, ptr, len) {
  const ulen = len >>> 0;
  const dst = new OrigUint8Array(memBuffer(wasmMem), ptr >>> 0, ulen);
  const res = encodeInto(value, dst);
  if (!res || res.read !== value.length || res.written !== ulen) {
    return -1;
  }
  return res.written;
}

export function js_read_utf8(wasmMem, ptr, len) {
  const ulen = len >>> 0;
  if (ulen === 0) return '';
  const view = new OrigUint8Array(memBuffer(wasmMem), ptr >>> 0, ulen);
  return decodeUtf8(view);
}

export function js_u8_info(value, wasmMem) {
  try {
    if (taToStringTag(value) !== 'Uint8Array') return -1;
    const buf = taBuffer(value);
    if (buf === memBuffer(wasmMem)) return -2;
    return taByteLength(value);
  } catch {
    return -1;
  }
}

export function js_u8_copy(value, wasmMem, ptr, len) {
  try {
    const ulen = len >>> 0;
    if (taToStringTag(value) !== 'Uint8Array') return false;
    const srcBuf = taBuffer(value);
    const dstBuf = memBuffer(wasmMem);
    if (srcBuf === dstBuf) return false;
    if (taByteLength(value) < ulen) return false;
    const src = new OrigUint8Array(srcBuf, taByteOffset(value), ulen);
    const dst = new OrigUint8Array(dstBuf, ptr >>> 0, ulen);
    u8Set(dst, src);
    return true;
  } catch {
    return false;
  }
}
")]
extern "C" {
    fn js_check_dim(value: &JsValue, max_dim: f64) -> f64;
    fn js_utf8_len_bounded(value: &JsValue, max_bytes: f64) -> f64;
    fn js_copy_utf8(value: &JsValue, wasm_mem: &JsValue, ptr: u32, len: u32) -> f64;
    fn js_read_utf8(wasm_mem: &JsValue, ptr: u32, len: u32) -> JsStrOutput;
    fn js_u8_info(value: &JsValue, wasm_mem: &JsValue) -> f64;
    fn js_u8_copy(value: &JsValue, wasm_mem: &JsValue, ptr: u32, len: u32) -> bool;
}

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "string")]
    pub type JsStrInput;
    #[wasm_bindgen(typescript_type = "string")]
    pub type JsStrOutput;
    #[wasm_bindgen(typescript_type = "Uint8Array")]
    pub type JsBytesInput;
    #[wasm_bindgen(typescript_type = "number")]
    pub type JsDimInput;
}

#[cfg(target_arch = "wasm32")]
fn to_js_str(value: &str) -> JsStrOutput {
    let mem = wasm_bindgen::memory();
    js_read_utf8(&mem, value.as_ptr() as usize as u32, value.len() as u32)
}

#[cfg(target_arch = "wasm32")]
fn to_js_err(err: impl Into<String>) -> JsValue {
    let bounded = truncate_error(err.into());
    to_js_str(&bounded).into()
}

#[cfg(target_arch = "wasm32")]
fn read_js_dim(value: &JsValue, max_dim: usize, label: &str) -> Result<usize, String> {
    let checked = js_check_dim(value, max_dim as f64);
    if checked < 0.0 {
        return Err(format!("无效维度 {label}"));
    }
    Ok(checked as usize)
}

#[cfg(target_arch = "wasm32")]
fn check_js_str_len(value: &JsValue, max_bytes: usize, label: &str) -> Result<usize, String> {
    let len = js_utf8_len_bounded(value, max_bytes as f64);
    if len == -1.0 {
        return Err(format!("{label} 必须为字符串"));
    }
    if len < 0.0 {
        return Err(format!("{label} 长度超过上限 ({max_bytes} 字节)"));
    }
    Ok(len as usize)
}

#[cfg(target_arch = "wasm32")]
fn copy_js_str_exact(value: &JsValue, byte_len: usize, label: &str) -> Result<String, String> {
    if byte_len == 0 {
        return Ok(String::new());
    }
    let mut buf = vec![0u8; byte_len];
    let ptr = buf.as_mut_ptr() as usize as u32;
    let mem = wasm_bindgen::memory();
    let written = js_copy_utf8(value, &mem, ptr, byte_len as u32);
    if written < 0.0 || written as usize != byte_len {
        return Err(format!("{label} UTF-8 复制失败"));
    }
    String::from_utf8(buf).map_err(|_| format!("{label} UTF-8 编码无效"))
}

#[cfg(target_arch = "wasm32")]
fn read_js_str_bounded(value: &JsValue, max_bytes: usize, label: &str) -> Result<String, String> {
    let byte_len = check_js_str_len(value, max_bytes, label)?;
    copy_js_str_exact(value, byte_len, label)
}

#[cfg(target_arch = "wasm32")]
fn inspect_js_u8(value: &JsValue) -> Result<usize, String> {
    let mem = wasm_bindgen::memory();
    let info = js_u8_info(value, &mem);
    if info == -2.0 {
        return Err("输入缓冲不能直接引用 WASM 线性内存".into());
    }
    if info < 0.0 {
        return Err("输入数据必须为 Uint8Array".into());
    }
    Ok(info as usize)
}

#[cfg(target_arch = "wasm32")]
fn copy_js_u8_exact(value: &JsValue, len: usize) -> Result<Vec<u8>, String> {
    if len == 0 {
        return Ok(Vec::new());
    }
    let mut buf = vec![0u8; len];
    let ptr = buf.as_mut_ptr() as usize as u32;
    let mem = wasm_bindgen::memory();
    if !js_u8_copy(value, &mem, ptr, len as u32) {
        return Err("输入缓冲无效或已分离".into());
    }
    Ok(buf)
}

fn check_bounded_json(raw: &str, max_bytes: usize, label: &str) -> Result<(), String> {
    if raw.len() > max_bytes {
        return Err(format!("{label} 长度超过上限 ({max_bytes} 字节)"));
    }
    check_json_depth(raw, MAX_JSON_DEPTH)
}

fn dispatch_str(op: &str, input_json: &str) -> Result<String, String> {
    if op.len() > MAX_OP_NAME_BYTES {
        let mut end = MAX_OP_NAME_BYTES;
        while end > 0 && !op.is_char_boundary(end) {
            end -= 1;
        }
        return Err(format!("unknown operation: {}", &op[..end]));
    }
    dispatch_json(op, input_json)
}

fn clock_jump_new_str(
    source: &str,
    options_json: &str,
) -> Result<stream_syncer_core::ClockJumpDetector, String> {
    if source.len() > MAX_CLOCK_JUMP_SOURCE_BYTES {
        return Err(format!(
            "source 长度超过上限 ({MAX_CLOCK_JUMP_SOURCE_BYTES} 字节)"
        ));
    }
    check_bounded_json(options_json, MAX_CONTROL_JSON_BYTES, "options_json")?;
    let options = serde_json::from_str(options_json).map_err(|e| e.to_string())?;
    Ok(stream_syncer_core::ClockJumpDetector::new(source, options))
}

fn clock_jump_push_str(
    detector: &mut stream_syncer_core::ClockJumpDetector,
    outcome_json: &str,
) -> Result<String, String> {
    check_bounded_json(outcome_json, MAX_CONTROL_JSON_BYTES, "outcome_json")?;
    let outcome = serde_json::from_str(outcome_json).map_err(|e| e.to_string())?;
    Ok(detector.push(outcome).to_string())
}

#[cfg(not(target_arch = "wasm32"))]
fn gray_image_str(
    pixels: &[u8],
    width: usize,
    height: usize,
) -> Result<stream_syncer_core::Image, String> {
    let count = width
        .checked_mul(height)
        .filter(|&n| n > 0 && n <= MAX_IMAGE_PIXELS)
        .ok_or_else(|| "帧尺寸无效".to_string())?;
    if pixels.len() != count {
        return Err("灰度帧数据长度不匹配".into());
    }
    Ok(stream_syncer_core::Image {
        data: pixels.to_vec(),
        width,
        height,
    })
}

fn parse_camera_rough(rough_json: &str) -> Result<stream_syncer_core::RoiRect, String> {
    check_bounded_json(rough_json, MAX_CONTROL_JSON_BYTES, "rough_json")?;
    serde_json::from_str(rough_json).map_err(|e| e.to_string())
}

fn tighten_camera_with_rough(
    frames: &[u8],
    width: usize,
    height: usize,
    size: usize,
    rough: &stream_syncer_core::RoiRect,
) -> Result<String, String> {
    let images: Vec<_> = frames
        .chunks_exact(size)
        .map(|chunk| stream_syncer_core::CameraFrame {
            data: chunk.to_vec(),
            width,
            height,
        })
        .collect();
    serde_json::to_string(&stream_syncer_core::tighten_camera_box(&images, rough))
        .map_err(|e| e.to_string())
}

#[cfg(not(target_arch = "wasm32"))]
fn tighten_camera_str(
    frames: &[u8],
    width: usize,
    height: usize,
    rough_json: &str,
) -> Result<String, String> {
    let size = width
        .checked_mul(height)
        .filter(|&n| n > 0 && width <= MAX_CAMERA_DIM && height <= MAX_CAMERA_DIM)
        .and_then(|n| n.checked_mul(4))
        .ok_or_else(|| "帧尺寸无效".to_string())?;
    if frames.len() % size != 0 || !(3..=8).contains(&(frames.len() / size)) {
        return Err("摄像头取景帧数据无效".into());
    }
    let rough = parse_camera_rough(rough_json)?;
    tighten_camera_with_rough(frames, width, height, size, &rough)
}

#[wasm_bindgen]
pub struct BasicClockRecognizer {
    inner: stream_syncer_core::BasicClockRecognizer,
}

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen]
impl BasicClockRecognizer {
    #[wasm_bindgen(constructor)]
    pub fn new(templates_json: &JsStrInput) -> Result<BasicClockRecognizer, JsValue> {
        let raw = read_js_str_bounded(
            templates_json.as_ref(),
            MAX_BASIC_TEMPLATES_JSON_BYTES,
            "templates_json",
        )
        .map_err(to_js_err)?;
        Ok(Self {
            inner: stream_syncer_core::BasicClockRecognizer::new(&raw).map_err(to_js_err)?,
        })
    }
    pub fn reset(&mut self) {
        self.inner.reset();
    }
    pub fn reset_timing(&mut self) {
        self.inner.reset_timing();
    }
    pub fn set_roi_preserving_layout(&mut self, roi_json: &JsStrInput) -> Result<(), JsValue> {
        let raw = read_js_str_bounded(roi_json.as_ref(), MAX_BASIC_ROI_JSON_BYTES, "roi_json")
            .map_err(to_js_err)?;
        self.inner
            .set_roi_preserving_layout(&raw)
            .map_err(to_js_err)
    }
    pub fn set_roi(&mut self, roi_json: &JsStrInput) -> Result<(), JsValue> {
        let raw = read_js_str_bounded(roi_json.as_ref(), MAX_BASIC_ROI_JSON_BYTES, "roi_json")
            .map_err(to_js_err)?;
        self.inner.set_roi(&raw).map_err(to_js_err)
    }
    pub fn set_search_roi(&mut self, roi_json: &JsStrInput) -> Result<(), JsValue> {
        let raw = read_js_str_bounded(roi_json.as_ref(), MAX_BASIC_ROI_JSON_BYTES, "roi_json")
            .map_err(to_js_err)?;
        self.inner.set_search_roi(&raw).map_err(to_js_err)
    }
    #[allow(clippy::too_many_arguments)]
    pub fn push(
        &mut self,
        rgba: &JsBytesInput,
        width: &JsDimInput,
        height: &JsDimInput,
        media_time: f64,
        wall_time: f64,
        frame_index: f64,
        want_debug: bool,
    ) -> Result<JsStrOutput, JsValue> {
        let w = read_js_dim(width.as_ref(), MAX_IMAGE_PIXELS, "width").map_err(to_js_err)?;
        let h = read_js_dim(height.as_ref(), MAX_IMAGE_PIXELS, "height").map_err(to_js_err)?;
        let required = w
            .checked_mul(h)
            .filter(|&n| n > 0 && n <= MAX_IMAGE_PIXELS)
            .and_then(|n| n.checked_mul(4))
            .ok_or_else(|| to_js_err("帧尺寸无效"))?;
        if !media_time.is_finite() || !wall_time.is_finite() || !frame_index.is_finite() {
            return Err(to_js_err("时间戳无效"));
        }
        let byte_len = inspect_js_u8(rgba.as_ref()).map_err(to_js_err)?;
        if byte_len < required {
            return Err(to_js_err("帧数据长度不足"));
        }
        let buf = copy_js_u8_exact(rgba.as_ref(), required).map_err(to_js_err)?;
        let out = self
            .inner
            .push(&buf, w, h, media_time, wall_time, frame_index, want_debug)
            .to_string();
        Ok(to_js_str(&out))
    }
}

#[cfg(not(target_arch = "wasm32"))]
#[wasm_bindgen]
impl BasicClockRecognizer {
    #[wasm_bindgen(constructor)]
    pub fn new(templates_json: &str) -> Result<BasicClockRecognizer, JsValue> {
        Ok(Self {
            inner: stream_syncer_core::BasicClockRecognizer::new(templates_json)
                .map_err(|error| JsValue::from_str(&error))?,
        })
    }
    pub fn reset(&mut self) {
        self.inner.reset();
    }
    pub fn reset_timing(&mut self) {
        self.inner.reset_timing();
    }
    pub fn set_roi_preserving_layout(&mut self, roi_json: &str) -> Result<(), JsValue> {
        self.inner
            .set_roi_preserving_layout(roi_json)
            .map_err(|error| JsValue::from_str(&error))
    }
    pub fn set_roi(&mut self, roi_json: &str) -> Result<(), JsValue> {
        self.inner
            .set_roi(roi_json)
            .map_err(|error| JsValue::from_str(&error))
    }
    pub fn set_search_roi(&mut self, roi_json: &str) -> Result<(), JsValue> {
        self.inner
            .set_search_roi(roi_json)
            .map_err(|error| JsValue::from_str(&error))
    }
    #[allow(clippy::too_many_arguments)]
    pub fn push(
        &mut self,
        rgba: &[u8],
        width: usize,
        height: usize,
        media_time: f64,
        wall_time: f64,
        frame_index: f64,
        want_debug: bool,
    ) -> String {
        self.inner
            .push(rgba, width, height, media_time, wall_time, frame_index, want_debug)
            .to_string()
    }
}

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen]
pub fn dispatch(op: &JsStrInput, input_json: &JsStrInput) -> Result<JsStrOutput, JsValue> {
    let op_str = read_js_str_bounded(op.as_ref(), MAX_OP_NAME_BYTES, "op").map_err(to_js_err)?;
    let Some(limit) = dispatch_json_limit(&op_str) else {
        return Err(to_js_err(format!("unknown operation: {op_str}")));
    };
    let input_str =
        read_js_str_bounded(input_json.as_ref(), limit, "input_json").map_err(to_js_err)?;
    let out = dispatch_str(&op_str, &input_str).map_err(to_js_err)?;
    Ok(to_js_str(&out))
}

#[cfg(not(target_arch = "wasm32"))]
#[wasm_bindgen]
pub fn dispatch(op: &str, input_json: &str) -> Result<String, JsValue> {
    dispatch_str(op, input_json).map_err(|e| JsValue::from_str(&e))
}

#[wasm_bindgen]
pub struct ClockJumpDetector {
    inner: stream_syncer_core::ClockJumpDetector,
}

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen]
impl ClockJumpDetector {
    #[wasm_bindgen(constructor)]
    pub fn new(
        source: &JsStrInput,
        options_json: &JsStrInput,
    ) -> Result<ClockJumpDetector, JsValue> {
        let src_len = check_js_str_len(source.as_ref(), MAX_CLOCK_JUMP_SOURCE_BYTES, "source")
            .map_err(to_js_err)?;
        let opts_len = check_js_str_len(
            options_json.as_ref(),
            MAX_CONTROL_JSON_BYTES,
            "options_json",
        )
        .map_err(to_js_err)?;
        let src = copy_js_str_exact(source.as_ref(), src_len, "source").map_err(to_js_err)?;
        let opts = copy_js_str_exact(options_json.as_ref(), opts_len, "options_json")
            .map_err(to_js_err)?;
        Ok(Self {
            inner: clock_jump_new_str(&src, &opts).map_err(to_js_err)?,
        })
    }
    pub fn reset(&mut self) {
        self.inner.reset();
    }
    pub fn push(&mut self, outcome_json: &JsStrInput) -> Result<JsStrOutput, JsValue> {
        let raw = read_js_str_bounded(
            outcome_json.as_ref(),
            MAX_CONTROL_JSON_BYTES,
            "outcome_json",
        )
        .map_err(to_js_err)?;
        let out = clock_jump_push_str(&mut self.inner, &raw).map_err(to_js_err)?;
        Ok(to_js_str(&out))
    }
}

#[cfg(not(target_arch = "wasm32"))]
#[wasm_bindgen]
impl ClockJumpDetector {
    #[wasm_bindgen(constructor)]
    pub fn new(source: &str, options_json: &str) -> Result<ClockJumpDetector, JsValue> {
        Ok(Self {
            inner: clock_jump_new_str(source, options_json).map_err(|e| JsValue::from_str(&e))?,
        })
    }
    pub fn reset(&mut self) {
        self.inner.reset();
    }
    pub fn push(&mut self, outcome_json: &str) -> Result<String, JsValue> {
        clock_jump_push_str(&mut self.inner, outcome_json).map_err(|e| JsValue::from_str(&e))
    }
}

#[wasm_bindgen]
pub struct TickMomentDetector {
    inner: stream_syncer_core::TickMomentDetector,
    last_time: Option<f64>,
}

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen]
impl TickMomentDetector {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self {
            inner: stream_syncer_core::TickMomentDetector::new(),
            last_time: None,
        }
    }
    pub fn reset(&mut self) {
        self.inner.reset();
        self.last_time = None;
    }
    pub fn push(
        &mut self,
        pixels: &JsBytesInput,
        width: &JsDimInput,
        height: &JsDimInput,
        time: f64,
    ) -> Result<JsStrOutput, JsValue> {
        if !time.is_finite() || self.last_time.is_some_and(|last| time <= last) {
            return Err(to_js_err("时间戳必须有限且严格递增"));
        }
        let w = read_js_dim(width.as_ref(), MAX_IMAGE_PIXELS, "width").map_err(to_js_err)?;
        let h = read_js_dim(height.as_ref(), MAX_IMAGE_PIXELS, "height").map_err(to_js_err)?;
        let count = w
            .checked_mul(h)
            .filter(|&n| n > 0 && n <= MAX_IMAGE_PIXELS)
            .ok_or_else(|| to_js_err("帧尺寸无效"))?;
        let byte_len = inspect_js_u8(pixels.as_ref()).map_err(to_js_err)?;
        if byte_len != count {
            return Err(to_js_err("灰度帧数据长度不匹配"));
        }
        let data = copy_js_u8_exact(pixels.as_ref(), count).map_err(to_js_err)?;
        let image = stream_syncer_core::Image {
            data,
            width: w,
            height: h,
        };
        self.last_time = Some(time);
        let out = serde_json::to_string(&self.inner.push(&image, time))
            .map_err(|e| to_js_err(e.to_string()))?;
        Ok(to_js_str(&out))
    }
}

#[cfg(not(target_arch = "wasm32"))]
#[wasm_bindgen]
impl TickMomentDetector {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self {
            inner: stream_syncer_core::TickMomentDetector::new(),
            last_time: None,
        }
    }
    pub fn reset(&mut self) {
        self.inner.reset();
        self.last_time = None;
    }
    pub fn push(
        &mut self,
        pixels: &[u8],
        width: usize,
        height: usize,
        time: f64,
    ) -> Result<String, JsValue> {
        if !time.is_finite() || self.last_time.is_some_and(|last| time <= last) {
            return Err(JsValue::from_str("时间戳必须有限且严格递增"));
        }
        let image = gray_image_str(pixels, width, height).map_err(|e| JsValue::from_str(&e))?;
        self.last_time = Some(time);
        serde_json::to_string(&self.inner.push(&image, time))
            .map_err(|e| JsValue::from_str(&e.to_string()))
    }
}

impl Default for TickMomentDetector {
    fn default() -> Self {
        Self::new()
    }
}

/// Tighten a rough camera box from consecutive RGBA frames of a bounded local region.
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen]
pub fn tighten_camera(
    frames: &JsBytesInput,
    width: &JsDimInput,
    height: &JsDimInput,
    rough_json: &JsStrInput,
) -> Result<JsStrOutput, JsValue> {
    // 1. Validate dimensions, frame buffer aliasing/length, and rough_json length BEFORE any WASM allocation.
    let w = read_js_dim(width.as_ref(), MAX_CAMERA_DIM, "width").map_err(to_js_err)?;
    let h = read_js_dim(height.as_ref(), MAX_CAMERA_DIM, "height").map_err(to_js_err)?;
    let size = w
        .checked_mul(h)
        .filter(|&n| n > 0 && w <= MAX_CAMERA_DIM && h <= MAX_CAMERA_DIM)
        .and_then(|n| n.checked_mul(4))
        .ok_or_else(|| to_js_err("帧尺寸无效"))?;
    let byte_len = inspect_js_u8(frames.as_ref()).map_err(to_js_err)?;
    if byte_len == 0 || byte_len % size != 0 || !(3..=8).contains(&(byte_len / size)) {
        return Err(to_js_err("摄像头取景帧数据无效"));
    }
    let rough_len = check_js_str_len(rough_json.as_ref(), MAX_CONTROL_JSON_BYTES, "rough_json")
        .map_err(to_js_err)?;
    // 2. Parse the small rough_json BEFORE allocating the large RGBA frames buffer.
    let rough_str =
        copy_js_str_exact(rough_json.as_ref(), rough_len, "rough_json").map_err(to_js_err)?;
    let rough = parse_camera_rough(&rough_str).map_err(to_js_err)?;
    // 3. Copy frame bytes with re-verification of non-aliasing and byte length.
    let buf = copy_js_u8_exact(frames.as_ref(), byte_len).map_err(to_js_err)?;
    let out = tighten_camera_with_rough(&buf, w, h, size, &rough).map_err(to_js_err)?;
    Ok(to_js_str(&out))
}

#[cfg(not(target_arch = "wasm32"))]
#[wasm_bindgen]
pub fn tighten_camera(
    frames: &[u8],
    width: usize,
    height: usize,
    rough_json: &str,
) -> Result<String, JsValue> {
    tighten_camera_str(frames, width, height, rough_json).map_err(|e| JsValue::from_str(&e))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dispatch_json_ok_and_prevalidation_errors() {
        assert_eq!(dispatch_str("parseCountdown", "[\"1:05\"]").unwrap(), "65.0");
        assert_eq!(super::dispatch("parseCountdown", "[\"1:05\"]").unwrap(), "65.0");
        assert!(dispatch_str("unknownOp", "{invalid").is_err());
        assert!(dispatch_str(&"x".repeat(MAX_OP_NAME_BYTES + 1), "[]").is_err());
        assert!(dispatch_str("parseCountdown", &" ".repeat(1024 * 1024 + 1)).is_err());
        assert!(dispatch_str("toGrayscale", r#"[[0,0,0,0], 1.5, 1]"#).is_err());
        let deep = format!(
            "{}{}",
            "[".repeat(MAX_JSON_DEPTH + 1),
            "]".repeat(MAX_JSON_DEPTH + 1)
        );
        assert!(dispatch_str("parseCountdown", &deep).is_err());
    }

    #[test]
    fn clock_jump_and_tighten_camera_reject_oversized_inputs() {
        let long_src = "a".repeat(MAX_CLOCK_JUMP_SOURCE_BYTES + 1);
        assert!(clock_jump_new_str(&long_src, "{}").is_err());
        let big_json = " ".repeat(MAX_CONTROL_JSON_BYTES + 1);
        assert!(clock_jump_new_str("official", &big_json).is_err());
        let mut detector = clock_jump_new_str("official", "{}").unwrap();
        assert!(clock_jump_push_str(&mut detector, &big_json).is_err());
        assert!(tighten_camera_str(&vec![0u8; 4 * 4 * 4 * 3], 4, 4, &big_json).is_err());
        assert!(tighten_camera_str(&[], 961, 10, r#"{"x":0,"y":0,"w":1,"h":1}"#).is_err());
    }
}
