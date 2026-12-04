//! One-shot browser key broker. It never accesses browser files or cookie databases.
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Serialize;
#[cfg(any(test, not(windows)))]
use std::io::Read;
use std::io::Write;
use std::ops::Deref;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Condvar, Mutex,
};
use std::time::{Duration, Instant};
use zeroize::{Zeroize, Zeroizing};

const MAX_MESSAGE: usize = 32 * 1024;
type Result<T> = std::result::Result<T, &'static str>;
const INVALID: &str = "browser-import-invalid-request";
const DECRYPT: &str = "browser-import-decryption-failed";
const TIMEOUT: &str = "browser-import-timeout";

const HANDOFF_TIMEOUT: Duration = Duration::from_millis(250);
const TERMINATE_TIMEOUT: Duration = Duration::from_millis(1000);
const OUTPUT_WATCHDOG_WAIT: Duration = Duration::from_millis(250);

static TIMED_OUT: AtomicBool = AtomicBool::new(false);

#[cfg(windows)]
fn is_timed_out() -> bool {
    TIMED_OUT.load(Ordering::SeqCst)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum OutputState {
    Idle,
    InProgress,
    Finished,
}

struct OutputChannel {
    state: Mutex<OutputState>,
    cvar: Condvar,
}

impl OutputChannel {
    const fn new() -> Self {
        Self {
            state: Mutex::new(OutputState::Idle),
            cvar: Condvar::new(),
        }
    }

    fn wait_for_finish(
        &self,
        mut guard: std::sync::MutexGuard<'_, OutputState>,
        wait_timeout: Option<Duration>,
    ) {
        match wait_timeout {
            None => {
                while *guard == OutputState::InProgress {
                    guard = self.cvar.wait(guard).unwrap_or_else(|e| e.into_inner());
                }
            }
            Some(limit) => {
                let deadline = Instant::now() + limit;
                while *guard == OutputState::InProgress {
                    let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                        break;
                    };
                    let (next, _) = self
                        .cvar
                        .wait_timeout(guard, remaining)
                        .unwrap_or_else(|e| e.into_inner());
                    guard = next;
                }
            }
        }
    }
}

fn emit_on_channel<F, S>(
    channel: &Arc<OutputChannel>,
    payload: Zeroizing<Vec<u8>>,
    wait_timeout: Option<Duration>,
    spawn_writer: S,
    writer: F,
) -> std::io::Result<bool>
where
    F: FnOnce(&[u8]) -> std::io::Result<()> + Send + 'static,
    S: FnOnce(Box<dyn FnOnce() + Send + 'static>) -> std::io::Result<()>,
{
    let mut guard = channel.state.lock().unwrap_or_else(|e| e.into_inner());
    match *guard {
        OutputState::Finished => return Ok(false),
        OutputState::InProgress => {
            drop(payload);
            channel.wait_for_finish(guard, wait_timeout);
            return Ok(false);
        }
        OutputState::Idle => {
            *guard = OutputState::InProgress;
        }
    }
    drop(guard);

    let result_slot: Arc<Mutex<Option<std::io::Result<()>>>> = Arc::new(Mutex::new(None));
    let worker_slot = Arc::clone(&result_slot);
    let worker_channel = Arc::clone(channel);
    let task: Box<dyn FnOnce() + Send + 'static> = Box::new(move || {
        let outcome = writer(&payload);
        // Zeroize secret payload BEFORE signalling Finished to any waiting thread.
        drop(payload);
        *worker_slot.lock().unwrap_or_else(|e| e.into_inner()) = Some(outcome);
        let mut state = worker_channel.state.lock().unwrap_or_else(|e| e.into_inner());
        *state = OutputState::Finished;
        worker_channel.cvar.notify_all();
    });

    if let Err(spawn_err) = spawn_writer(task) {
        let mut state = channel.state.lock().unwrap_or_else(|e| e.into_inner());
        *state = OutputState::Finished;
        channel.cvar.notify_all();
        return Err(spawn_err);
    }

    let guard = channel.state.lock().unwrap_or_else(|e| e.into_inner());
    channel.wait_for_finish(guard, wait_timeout);
    let outcome = result_slot.lock().unwrap_or_else(|e| e.into_inner()).take();
    match outcome {
        Some(Ok(())) => Ok(true),
        Some(Err(err)) => Err(err),
        // Timed out while writer is still blocked on stdout; never allow a second write.
        None => Ok(false),
    }
}

static OUTPUT_CHANNEL_INIT: std::sync::OnceLock<Arc<OutputChannel>> = std::sync::OnceLock::new();

fn global_output_channel() -> &'static Arc<OutputChannel> {
    OUTPUT_CHANNEL_INIT.get_or_init(|| Arc::new(OutputChannel::new()))
}

fn default_spawn_writer(task: Box<dyn FnOnce() + Send + 'static>) -> std::io::Result<()> {
    std::thread::Builder::new()
        .name("stdout-writer".into())
        .spawn(task)
        .map(|_| ())
}

#[cfg(windows)]
fn write_stdout_unbuffered(bytes: &[u8]) -> std::io::Result<()> {
    use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
    use windows_sys::Win32::Storage::FileSystem::WriteFile;
    use windows_sys::Win32::System::Console::{GetStdHandle, STD_OUTPUT_HANDLE};

    let handle = unsafe { GetStdHandle(STD_OUTPUT_HANDLE) };
    if handle.is_null() || handle == INVALID_HANDLE_VALUE {
        return Err(std::io::Error::last_os_error());
    }
    let mut offset = 0usize;
    while offset < bytes.len() {
        let remaining = &bytes[offset..];
        let chunk = remaining.len().min(u32::MAX as usize) as u32;
        let mut written = 0u32;
        let ok = unsafe {
            WriteFile(
                handle,
                remaining.as_ptr(),
                chunk,
                &mut written,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 {
            return Err(std::io::Error::last_os_error());
        }
        if written == 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::WriteZero,
                "failed to write stdout bytes",
            ));
        }
        offset += written as usize;
    }
    Ok(())
}

#[cfg(not(windows))]
fn write_stdout_unbuffered(bytes: &[u8]) -> std::io::Result<()> {
    let mut stdout = std::io::stdout().lock();
    stdout.write_all(bytes)?;
    stdout.flush()
}

fn emit_stdout_zeroizing(
    payload: Zeroizing<Vec<u8>>,
    wait_timeout: Option<Duration>,
) -> std::io::Result<bool> {
    emit_on_channel(
        global_output_channel(),
        payload,
        wait_timeout,
        default_spawn_writer,
        write_stdout_unbuffered,
    )
}

fn emit_stdout_static(bytes: &[u8], wait_timeout: Option<Duration>) -> std::io::Result<bool> {
    let mut payload = Zeroizing::new(Vec::with_capacity(bytes.len()));
    payload.extend_from_slice(bytes);
    emit_stdout_zeroizing(payload, wait_timeout)
}

fn require_stdout_emitted(result: std::io::Result<bool>, err_code: &'static str) -> Result<()> {
    match result {
        Ok(true) => Ok(()),
        Ok(false) | Err(_) => Err(err_code),
    }
}

fn emit_error_code(code: &str, is_child: bool, wait_timeout: Option<Duration>) {
    if !is_child {
        let mut payload = Zeroizing::new(Vec::with_capacity(code.len() + 18));
        payload.extend_from_slice(br#"{"errorCode":""#);
        payload.extend_from_slice(code.as_bytes());
        payload.extend_from_slice(br#""}"#);
        let _ = emit_stdout_zeroizing(payload, wait_timeout);
    }
}

/// Zeroizing string wrapper for secrets borrowed directly from zeroized raw JSON buffers.
struct SecretString(Zeroizing<String>);
impl SecretString {
    fn from_borrowed(value: &str) -> Self {
        let mut s = String::with_capacity(value.len());
        s.push_str(value);
        Self(Zeroizing::new(s))
    }
    fn from_zeroizing(value: Zeroizing<String>) -> Self {
        Self(value)
    }
}
impl Deref for SecretString {
    type Target = str;
    fn deref(&self) -> &Self::Target {
        self.0.as_str()
    }
}
impl Zeroize for SecretString {
    fn zeroize(&mut self) {
        self.0.zeroize();
    }
}
impl Serialize for SecretString {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        serializer.serialize_str(self.0.as_str())
    }
}

struct Request {
    #[allow(dead_code)]
    browser: String,
    app_bound_key: Option<SecretString>,
    legacy_key: Option<SecretString>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Response {
    #[serde(skip_serializing_if = "Option::is_none")]
    content: Option<SecretString>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cng_unwrapped_key: Option<SecretString>,
    #[serde(skip_serializing_if = "Option::is_none")]
    legacy_key: Option<SecretString>,
}

impl Drop for Request {
    fn drop(&mut self) {
        if let Some(value) = &mut self.app_bound_key {
            value.zeroize();
        }
        if let Some(value) = &mut self.legacy_key {
            value.zeroize();
        }
    }
}

impl Drop for Response {
    fn drop(&mut self) {
        if let Some(value) = &mut self.content {
            value.zeroize();
        }
        if let Some(value) = &mut self.cng_unwrapped_key {
            value.zeroize();
        }
        if let Some(value) = &mut self.legacy_key {
            value.zeroize();
        }
    }
}

#[derive(Serialize)]
#[serde(tag = "operation")]
enum PipeRequest {
    System { blob: SecretString },
    Cng { version: u8, blob: SecretString },
    Finish,
}
impl Zeroize for PipeRequest {
    fn zeroize(&mut self) {
        match self {
            Self::System { blob } => blob.zeroize(),
            Self::Cng { version, blob } => {
                version.zeroize();
                blob.zeroize();
            }
            Self::Finish => {}
        }
    }
}
impl Drop for PipeRequest {
    fn drop(&mut self) {
        self.zeroize();
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PipeResponse {
    value: Option<SecretString>,
    error_code: Option<String>,
}
impl Drop for PipeResponse {
    fn drop(&mut self) {
        if let Some(value) = &mut self.value {
            value.zeroize();
        }
    }
}

#[derive(Clone, Copy)]
enum RawJsonValue<'a> {
    Null,
    Str(&'a str),
    Uint(u8),
}

#[inline]
fn skip_json_ws(bytes: &[u8], pos: &mut usize) {
    while *pos < bytes.len() && matches!(bytes[*pos], b' ' | b'\t' | b'\r' | b'\n') {
        *pos += 1;
    }
}

/// Parse an unescaped JSON string directly from raw bytes (rejects `\` escapes and control chars
/// without ever allocating a Serde scratch buffer or copying secrets into error messages).
fn scan_unescaped_str<'a>(bytes: &'a [u8], pos: &mut usize) -> Result<&'a str> {
    if bytes.get(*pos) != Some(&b'"') {
        return Err(INVALID);
    }
    *pos += 1;
    let start = *pos;
    while *pos < bytes.len() {
        let b = bytes[*pos];
        if b == b'"' {
            let slice = &bytes[start..*pos];
            *pos += 1;
            return std::str::from_utf8(slice).map_err(|_| INVALID);
        }
        if b == b'\\' || b < 0x20 {
            return Err(INVALID);
        }
        *pos += 1;
    }
    Err(INVALID)
}

/// Strict zero-scratch flat JSON object parser over a zeroized input buffer.
/// Tracks field presence in an independent `seen_mask` so duplicate keys (including `null`) are
/// always rejected, and unknown keys fail with fixed `INVALID` without copying key text.
fn parse_flat_json_object<'a, const N: usize>(
    bytes: &'a [u8],
    allowed_keys: [&str; N],
) -> Result<(u32, [Option<RawJsonValue<'a>>; N])> {
    if bytes.is_empty() || bytes.len() > MAX_MESSAGE {
        return Err(INVALID);
    }
    let mut pos = 0usize;
    skip_json_ws(bytes, &mut pos);
    if bytes.get(pos) != Some(&b'{') {
        return Err(INVALID);
    }
    pos += 1;
    skip_json_ws(bytes, &mut pos);
    let mut seen_mask = 0u32;
    let mut values: [Option<RawJsonValue<'a>>; N] = [None; N];
    if bytes.get(pos) == Some(&b'}') {
        pos += 1;
        skip_json_ws(bytes, &mut pos);
        if pos != bytes.len() {
            return Err(INVALID);
        }
        return Ok((seen_mask, values));
    }
    loop {
        skip_json_ws(bytes, &mut pos);
        let key = scan_unescaped_str(bytes, &mut pos)?;
        let Some(field_idx) = allowed_keys.iter().position(|&allowed| allowed == key) else {
            return Err(INVALID);
        };
        let bit = 1u32 << field_idx;
        if seen_mask & bit != 0 {
            return Err(INVALID);
        }
        seen_mask |= bit;

        skip_json_ws(bytes, &mut pos);
        if bytes.get(pos) != Some(&b':') {
            return Err(INVALID);
        }
        pos += 1;
        skip_json_ws(bytes, &mut pos);

        let val = match bytes.get(pos) {
            Some(b'"') => RawJsonValue::Str(scan_unescaped_str(bytes, &mut pos)?),
            Some(b'n') => {
                if bytes.get(pos..pos + 4) != Some(b"null") {
                    return Err(INVALID);
                }
                pos += 4;
                RawJsonValue::Null
            }
            Some(b'0'..=b'9') => {
                let mut num = 0u16;
                let mut digits = 0usize;
                while pos < bytes.len() && bytes[pos].is_ascii_digit() {
                    let b = bytes[pos];
                    if digits == 0 && b == b'0' && bytes.get(pos + 1).is_some_and(|n| n.is_ascii_digit()) {
                        return Err(INVALID);
                    }
                    digits += 1;
                    if digits > 3 {
                        return Err(INVALID);
                    }
                    num = num * 10 + (b - b'0') as u16;
                    pos += 1;
                }
                if num > 255
                    || bytes
                        .get(pos)
                        .is_some_and(|&b| matches!(b, b'.' | b'e' | b'E'))
                {
                    return Err(INVALID);
                }
                RawJsonValue::Uint(num as u8)
            }
            _ => return Err(INVALID),
        };
        values[field_idx] = Some(val);

        skip_json_ws(bytes, &mut pos);
        match bytes.get(pos) {
            Some(b',') => pos += 1,
            Some(b'}') => {
                pos += 1;
                skip_json_ws(bytes, &mut pos);
                if pos != bytes.len() {
                    return Err(INVALID);
                }
                return Ok((seen_mask, values));
            }
            _ => return Err(INVALID),
        }
    }
}

fn parse_pipe_request(bytes: &[u8]) -> Result<PipeRequest> {
    let (seen_mask, values) = parse_flat_json_object(bytes, ["operation", "blob", "version"])?;
    let Some(RawJsonValue::Str(op)) = values[0] else {
        return Err(INVALID);
    };
    let has_blob = (seen_mask & (1 << 1)) != 0;
    let has_version = (seen_mask & (1 << 2)) != 0;
    match op {
        "System" => {
            if !has_blob || has_version {
                return Err(INVALID);
            }
            let Some(RawJsonValue::Str(blob)) = values[1] else {
                return Err(INVALID);
            };
            Ok(PipeRequest::System {
                blob: SecretString::from_borrowed(blob),
            })
        }
        "Cng" => {
            if !has_blob || !has_version {
                return Err(INVALID);
            }
            let Some(RawJsonValue::Str(blob)) = values[1] else {
                return Err(INVALID);
            };
            let Some(RawJsonValue::Uint(version)) = values[2] else {
                return Err(INVALID);
            };
            Ok(PipeRequest::Cng {
                version,
                blob: SecretString::from_borrowed(blob),
            })
        }
        "Finish" => {
            if has_blob || has_version {
                return Err(INVALID);
            }
            Ok(PipeRequest::Finish)
        }
        _ => Err(INVALID),
    }
}

fn parse_pipe_response(bytes: &[u8]) -> Result<PipeResponse> {
    let (_, values) = parse_flat_json_object(bytes, ["value", "errorCode"])?;
    let value = match values[0] {
        None | Some(RawJsonValue::Null) => None,
        Some(RawJsonValue::Str(s)) => Some(SecretString::from_borrowed(s)),
        Some(RawJsonValue::Uint(_)) => return Err(INVALID),
    };
    let error_code = match values[1] {
        None | Some(RawJsonValue::Null) => None,
        Some(RawJsonValue::Str(s)) => Some(s.to_owned()),
        Some(RawJsonValue::Uint(_)) => return Err(INVALID),
    };
    Ok(PipeResponse { value, error_code })
}

/// Encode directly into an exact-capacity Zeroizing buffer via `encode_slice` so base64 never
/// stages plaintext secrets in `encode_string`'s unzeroized 1024-byte stack buffer or reallocates.
fn encode_zeroizing(bytes: &[u8]) -> Zeroizing<String> {
    let mut buf = Zeroizing::new(vec![0u8; bytes.len().div_ceil(3) * 4]);
    let written = STANDARD
        .encode_slice(bytes, &mut buf)
        .expect("exact base64 capacity");
    buf.truncate(written);
    let raw = std::mem::take(&mut *buf);
    match String::from_utf8(raw) {
        Ok(s) => Zeroizing::new(s),
        Err(err) => {
            let mut leaked = err.into_bytes();
            leaked.zeroize();
            unreachable!("base64 output is always valid ASCII UTF-8")
        }
    }
}

fn encode_exact(bytes: &[u8]) -> SecretString {
    SecretString::from_zeroizing(encode_zeroizing(bytes))
}

struct BoundedWriter<'a> {
    buffer: &'a mut Vec<u8>,
    limit: usize,
}
impl Write for BoundedWriter<'_> {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        if self.buffer.len().saturating_add(data.len()) > self.limit {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "message exceeds limit",
            ));
        }
        self.buffer.extend_from_slice(data);
        Ok(data.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// Serialize into a pre-allocated MAX_MESSAGE buffer so secret prefixes are never copied
/// across heap reallocations, and zeroize the single buffer on drop.
fn serialize_zeroizing<T: Serialize>(value: &T, error_code: &'static str) -> Result<Zeroizing<Vec<u8>>> {
    let mut buffer = Zeroizing::new(Vec::with_capacity(MAX_MESSAGE));
    {
        let mut writer = BoundedWriter {
            buffer: &mut buffer,
            limit: MAX_MESSAGE,
        };
        serde_json::to_writer(&mut writer, value).map_err(|_| error_code)?;
    }
    Ok(buffer)
}

fn decode(value: &str, limit: usize) -> Result<Zeroizing<Vec<u8>>> {
    if value.is_empty() || value.len() > limit.div_ceil(3).saturating_mul(4) {
        return Err(INVALID);
    }
    let mut bytes = Zeroizing::new(vec![0u8; (value.len() / 4 + 1) * 3]);
    let written = STANDARD
        .decode_slice(value.as_bytes(), &mut bytes)
        .map_err(|_| INVALID)?;
    bytes.truncate(written);
    let reencoded = encode_zeroizing(&bytes);
    if bytes.is_empty() || bytes.len() > limit || reencoded.as_str() != value {
        return Err(INVALID);
    }
    Ok(bytes)
}

fn request(text: &[u8]) -> Result<Request> {
    let (_, values) = parse_flat_json_object(text, ["browser", "appBoundKey", "legacyKey"])?;
    let Some(RawJsonValue::Str(browser)) = values[0] else {
        return Err(INVALID);
    };
    if !matches!(
        browser,
        "chrome" | "edge" | "brave" | "chromium" | "vivaldi" | "opera"
    ) {
        return Err(INVALID);
    }
    let app_bound_key = match values[1] {
        None | Some(RawJsonValue::Null) => None,
        Some(RawJsonValue::Str(s)) => Some(SecretString::from_borrowed(s)),
        Some(RawJsonValue::Uint(_)) => return Err(INVALID),
    };
    let legacy_key = match values[2] {
        None | Some(RawJsonValue::Null) => None,
        Some(RawJsonValue::Str(s)) => Some(SecretString::from_borrowed(s)),
        Some(RawJsonValue::Uint(_)) => return Err(INVALID),
    };
    if app_bound_key.is_none() && legacy_key.is_none() {
        return Err(INVALID);
    }
    Ok(Request {
        browser: browser.to_owned(),
        app_bound_key,
        legacy_key,
    })
}

fn framing(blob: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
    fn size(blob: &[u8], offset: usize) -> Result<usize> {
        let end = offset.checked_add(4).ok_or(DECRYPT)?;
        let bytes = blob.get(offset..end).ok_or(DECRYPT)?;
        Ok(u32::from_le_bytes(bytes.try_into().map_err(|_| DECRYPT)?) as usize)
    }
    let header = size(blob, 0)?;
    if header > 4096 {
        return Err(DECRYPT);
    }
    let length = size(blob, header + 4)?;
    let start = header + 8;
    if start.checked_add(length) != Some(blob.len()) {
        return Err(DECRYPT);
    }
    let content = blob.get(start..).ok_or(DECRYPT)?;
    match (length, content.first()) {
        (32, _) | (61, Some(1 | 2)) | (93, Some(3 | 4)) => Ok(Zeroizing::new(content.to_vec())),
        _ => Err(DECRYPT),
    }
}

#[cfg(windows)]
mod native {
    use super::*;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::{
        mem::{size_of, zeroed},
        ptr::{null, null_mut},
        thread,
    };
    use windows_sys::Win32::{
        Foundation::*,
        Security::{Authorization::*, Cryptography::*, *},
        Storage::FileSystem::*,
        System::{Com::*, Console::*, Diagnostics::ToolHelp::*, Pipes::*, Threading::*},
        UI::{Shell::*, WindowsAndMessaging::SW_HIDE},
    };

    enum ChildSlot {
        Empty,
        Launching,
        Active(Arc<OwnedHandle>),
        Cleaning,
        /// Termination or wait failed to confirm `WAIT_OBJECT_0`; retain handle for retry/arbitration.
        CleanupFailed(Arc<OwnedHandle>),
        Closed,
    }

    struct ChildRegistry {
        timed_out: bool,
        slot: ChildSlot,
    }

    pub struct ChildSupervisor {
        state: Mutex<ChildRegistry>,
        cvar: Condvar,
    }

    impl ChildSupervisor {
        pub const fn new() -> Self {
            Self {
                state: Mutex::new(ChildRegistry {
                    timed_out: false,
                    slot: ChildSlot::Empty,
                }),
                cvar: Condvar::new(),
            }
        }

        pub fn begin_launch(&self) -> Result<()> {
            let mut reg = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if reg.timed_out {
                return Err(TIMEOUT);
            }
            reg.slot = ChildSlot::Launching;
            Ok(())
        }

        pub fn abort_launch(&self) {
            let mut reg = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if matches!(reg.slot, ChildSlot::Launching) {
                reg.slot = if reg.timed_out {
                    ChildSlot::Closed
                } else {
                    ChildSlot::Empty
                };
                self.cvar.notify_all();
            }
        }

        /// Complete an in-flight `Cleaning` transition OUTSIDE the lock, retaining the handle in
        /// `CleanupFailed` if process exit was not confirmed (`WAIT_OBJECT_0`).
        fn finish_cleaning_with(
            &self,
            handle: Arc<OwnedHandle>,
            timeout: Duration,
            terminate_fn: impl FnOnce(HANDLE, Duration) -> bool,
        ) -> bool {
            let confirmed = terminate_fn(handle.as_raw_handle() as HANDLE, timeout);
            let mut reg = self.state.lock().unwrap_or_else(|e| e.into_inner());
            reg.slot = if confirmed {
                ChildSlot::Closed
            } else {
                ChildSlot::CleanupFailed(handle)
            };
            self.cvar.notify_all();
            confirmed
        }

        pub fn register_child(&self, handle: OwnedHandle) -> Result<Arc<OwnedHandle>> {
            self.register_child_with(handle, terminate_and_wait)
        }

        pub fn register_child_with(
            &self,
            handle: OwnedHandle,
            terminate_fn: impl FnOnce(HANDLE, Duration) -> bool,
        ) -> Result<Arc<OwnedHandle>> {
            let arc = Arc::new(handle);
            let mut reg = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if reg.timed_out {
                // Sole owner transitions Launching -> Cleaning and terminates OUTSIDE the lock.
                reg.slot = ChildSlot::Cleaning;
                self.cvar.notify_all();
                drop(reg);
                let _ = self.finish_cleaning_with(arc, TERMINATE_TIMEOUT, terminate_fn);
                return Err(TIMEOUT);
            }
            reg.slot = ChildSlot::Active(Arc::clone(&arc));
            self.cvar.notify_all();
            Ok(arc)
        }

        /// Take sole termination ownership if Active or CleanupFailed, terminate OUTSIDE lock, and
        /// return whether process exit was confirmed (`WAIT_OBJECT_0`).
        pub fn cleanup_active(&self) -> bool {
            self.cleanup_active_with(TERMINATE_TIMEOUT, terminate_and_wait)
        }

        pub fn cleanup_active_with(
            &self,
            timeout: Duration,
            terminate_fn: impl FnOnce(HANDLE, Duration) -> bool,
        ) -> bool {
            let handle = {
                let mut reg = self.state.lock().unwrap_or_else(|e| e.into_inner());
                match std::mem::replace(&mut reg.slot, ChildSlot::Empty) {
                    ChildSlot::Active(h) | ChildSlot::CleanupFailed(h) => {
                        reg.slot = ChildSlot::Cleaning;
                        self.cvar.notify_all();
                        Some(h)
                    }
                    other => {
                        reg.slot = other;
                        None
                    }
                }
            };
            if let Some(h) = handle {
                return self.finish_cleaning_with(h, timeout, terminate_fn);
            }
            self.await_cleaning_finished_with(timeout, terminate_fn)
        }

        /// Watchdog entry: marks `timed_out = true`, waits up to `HANDOFF_TIMEOUT` if a launch is
        /// in-flight, and terminates any handed-off or previously failed handle outside the lock.
        /// If `ShellExecuteExW` remains blocked past `HANDOFF_TIMEOUT` (e.g. UAC open), does not
        /// hang; any elevated child that starts afterwards is bounded by its own 120s watchdog.
        pub fn on_watchdog_timeout(&self, handoff_timeout: Duration, terminate_timeout: Duration) -> bool {
            self.on_watchdog_timeout_with(handoff_timeout, terminate_timeout, terminate_and_wait)
        }

        pub fn on_watchdog_timeout_with(
            &self,
            handoff_timeout: Duration,
            terminate_timeout: Duration,
            terminate_fn: impl FnOnce(HANDLE, Duration) -> bool,
        ) -> bool {
            let mut reg = self.state.lock().unwrap_or_else(|e| e.into_inner());
            reg.timed_out = true;
            if matches!(reg.slot, ChildSlot::Launching) {
                let deadline = Instant::now() + handoff_timeout;
                while matches!(reg.slot, ChildSlot::Launching) {
                    let Some(rem) = deadline.checked_duration_since(Instant::now()) else {
                        break;
                    };
                    let (next, _) = self
                        .cvar
                        .wait_timeout(reg, rem)
                        .unwrap_or_else(|e| e.into_inner());
                    reg = next;
                }
            }
            let handle = match std::mem::replace(&mut reg.slot, ChildSlot::Empty) {
                ChildSlot::Active(h) | ChildSlot::CleanupFailed(h) => {
                    reg.slot = ChildSlot::Cleaning;
                    self.cvar.notify_all();
                    Some(h)
                }
                other => {
                    reg.slot = other;
                    None
                }
            };
            drop(reg);

            if let Some(h) = handle {
                return self.finish_cleaning_with(h, terminate_timeout, terminate_fn);
            }
            self.await_cleaning_finished_with(terminate_timeout, terminate_fn)
        }

        pub fn await_cleaning_finished(&self, timeout: Duration) -> bool {
            self.await_cleaning_finished_with(timeout, terminate_and_wait)
        }

        pub fn await_cleaning_finished_with(
            &self,
            timeout: Duration,
            terminate_fn: impl FnOnce(HANDLE, Duration) -> bool,
        ) -> bool {
            let mut reg = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let deadline = Instant::now() + timeout;
            while matches!(reg.slot, ChildSlot::Cleaning) {
                let Some(rem) = deadline.checked_duration_since(Instant::now()) else {
                    return false;
                };
                let (next, _) = self
                    .cvar
                    .wait_timeout(reg, rem)
                    .unwrap_or_else(|e| e.into_inner());
                reg = next;
            }
            let retry_handle = match std::mem::replace(&mut reg.slot, ChildSlot::Empty) {
                ChildSlot::Active(h) | ChildSlot::CleanupFailed(h) => {
                    reg.slot = ChildSlot::Cleaning;
                    self.cvar.notify_all();
                    Some(h)
                }
                other => {
                    reg.slot = other;
                    None
                }
            };
            let settled_ok = matches!(reg.slot, ChildSlot::Closed | ChildSlot::Empty);
            drop(reg);

            if let Some(h) = retry_handle {
                let rem = deadline
                    .checked_duration_since(Instant::now())
                    .unwrap_or(Duration::from_millis(1));
                return self.finish_cleaning_with(h, rem, terminate_fn);
            }
            settled_ok
        }

        #[cfg(test)]
        pub fn has_retained_failed_handle(&self) -> bool {
            let reg = self.state.lock().unwrap_or_else(|e| e.into_inner());
            matches!(reg.slot, ChildSlot::CleanupFailed(_))
        }

        #[cfg(test)]
        pub fn is_empty(&self) -> bool {
            let reg = self.state.lock().unwrap_or_else(|e| e.into_inner());
            matches!(reg.slot, ChildSlot::Empty)
        }
    }

    static CHILD_SUPERVISOR: ChildSupervisor = ChildSupervisor::new();

    pub fn watchdog_terminate_child() -> bool {
        CHILD_SUPERVISOR.on_watchdog_timeout(HANDOFF_TIMEOUT, TERMINATE_TIMEOUT)
    }

    pub fn await_child_cleanup() -> bool {
        CHILD_SUPERVISOR.await_cleaning_finished(TERMINATE_TIMEOUT)
    }

    /// Returns `true` ONLY when `WaitForSingleObject` confirms `WAIT_OBJECT_0`.
    pub fn terminate_and_wait(handle: HANDLE, wait: Duration) -> bool {
        let wait_ms = wait.as_millis().min(u32::MAX as u128) as u32;
        unsafe {
            if WaitForSingleObject(handle, 0) == WAIT_OBJECT_0 {
                return true;
            }
            if TerminateProcess(handle, 1) == 0 {
                return WaitForSingleObject(handle, wait_ms) == WAIT_OBJECT_0;
            }
            WaitForSingleObject(handle, wait_ms) == WAIT_OBJECT_0
        }
    }

    const MAX_ZERO_BYTE_PIPE_READS: usize = 64;

    /// Read directly from a Windows OS handle (e.g. `STD_INPUT_HANDLE` pipe) into a pre-allocated
    /// `Zeroizing` buffer, bypassing `std::io::stdin()`'s user-space `BufReader`.
    /// Distinguishes zero-byte pipe reads from true pipe EOF (`ERROR_BROKEN_PIPE`) per Win32
    /// `ReadFile` pipe semantics while bounding empty-read loops and respecting watchdog timeout.
    pub fn read_handle_bounded(handle: HANDLE) -> Result<(Zeroizing<Vec<u8>>, usize)> {
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            return Err(INVALID);
        }
        let is_pipe = unsafe { GetFileType(handle) } == FILE_TYPE_PIPE;
        let mut input = Zeroizing::new(vec![0u8; MAX_MESSAGE + 1]);
        let mut total = 0usize;
        let mut zero_reads = 0usize;
        while total < input.len() {
            let mut read = 0u32;
            let remaining = (input.len() - total) as u32;
            let ok = unsafe {
                ReadFile(
                    handle,
                    input[total..].as_mut_ptr(),
                    remaining,
                    &mut read,
                    null_mut(),
                )
            };
            if ok != 0 {
                if read == 0 {
                    if !is_pipe {
                        break;
                    }
                    if is_timed_out() {
                        return Err(TIMEOUT);
                    }
                    zero_reads += 1;
                    if zero_reads > MAX_ZERO_BYTE_PIPE_READS {
                        return Err(INVALID);
                    }
                    continue;
                }
                zero_reads = 0;
                total += read as usize;
            } else if unsafe { GetLastError() } == ERROR_BROKEN_PIPE {
                break;
            } else {
                return Err(INVALID);
            }
        }
        Ok((input, total))
    }

    pub fn read_stdin_os() -> Result<(Zeroizing<Vec<u8>>, usize)> {
        let handle = unsafe { GetStdHandle(STD_INPUT_HANDLE) };
        read_handle_bounded(handle)
    }

    struct ComGuard(bool);
    impl ComGuard {
        fn init() -> Self {
            let hr = unsafe {
                CoInitializeEx(
                    null(),
                    (COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) as u32,
                )
            };
            Self(hr == S_OK || hr == S_FALSE)
        }
    }
    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe {
                    CoUninitialize();
                }
            }
        }
    }

    pub struct LaunchGuard<'a>(&'a ChildSupervisor, bool);
    impl<'a> LaunchGuard<'a> {
        pub fn start(supervisor: &'a ChildSupervisor) -> Result<Self> {
            supervisor.begin_launch()?;
            Ok(Self(supervisor, true))
        }
        pub fn disarm(&mut self) {
            self.1 = false;
        }
    }
    impl Drop for LaunchGuard<'_> {
        fn drop(&mut self) {
            if self.1 {
                self.0.abort_launch();
            }
        }
    }

    pub struct TrackedChild<'a> {
        supervisor: &'a ChildSupervisor,
        handle: Arc<OwnedHandle>,
    }
    impl<'a> TrackedChild<'a> {
        pub fn register(supervisor: &'a ChildSupervisor, raw: HANDLE) -> Result<Self> {
            if raw.is_null() || raw == INVALID_HANDLE_VALUE {
                return Err(DECRYPT);
            }
            let owned = unsafe { OwnedHandle::from_raw_handle(raw) };
            let handle = supervisor.register_child(owned)?;
            Ok(Self { supervisor, handle })
        }
        pub fn raw(&self) -> HANDLE {
            self.handle.as_raw_handle() as HANDLE
        }
    }
    impl Drop for TrackedChild<'_> {
        fn drop(&mut self) {
            let _ = self.supervisor.cleanup_active();
        }
    }

    fn wide(value: &str) -> Vec<u16> {
        value.encode_utf16().chain(Some(0)).collect()
    }
    fn checked(ok: i32) -> Result<()> {
        if ok == 0 {
            Err(DECRYPT)
        } else {
            Ok(())
        }
    }
    struct Handle(HANDLE);
    impl Drop for Handle {
        fn drop(&mut self) {
            unsafe {
                if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
                    CloseHandle(self.0);
                }
            }
        }
    }

    fn token(process: HANDLE, access: u32) -> Result<Handle> {
        let mut value = null_mut();
        unsafe {
            checked(OpenProcessToken(process, access, &mut value))?;
        }
        Ok(Handle(value))
    }
    fn token_info(handle: HANDLE, class: TOKEN_INFORMATION_CLASS) -> Result<Vec<usize>> {
        let mut bytes = 0;
        unsafe {
            GetTokenInformation(handle, class, null_mut(), 0, &mut bytes);
        }
        if bytes == 0 || bytes > 16384 {
            return Err(DECRYPT);
        }
        let mut buffer = vec![0usize; (bytes as usize).div_ceil(size_of::<usize>())];
        unsafe {
            checked(GetTokenInformation(
                handle,
                class,
                buffer.as_mut_ptr().cast(),
                bytes,
                &mut bytes,
            ))?;
        }
        Ok(buffer)
    }
    pub fn elevated() -> Result<bool> {
        let own = token(unsafe { GetCurrentProcess() }, TOKEN_QUERY)?;
        let buffer = token_info(own.0, TokenElevation)?;
        Ok(unsafe { (*(buffer.as_ptr() as *const TOKEN_ELEVATION)).TokenIsElevated != 0 })
    }
    fn enable_debug() -> Result<()> {
        let own = token(
            unsafe { GetCurrentProcess() },
            TOKEN_QUERY | TOKEN_ADJUST_PRIVILEGES,
        )?;
        let name = wide("SeDebugPrivilege");
        let mut privileges: TOKEN_PRIVILEGES = unsafe { zeroed() };
        privileges.PrivilegeCount = 1;
        unsafe {
            checked(LookupPrivilegeValueW(
                null(),
                name.as_ptr(),
                &mut privileges.Privileges[0].Luid,
            ))?;
            privileges.Privileges[0].Attributes = SE_PRIVILEGE_ENABLED;
            SetLastError(0);
            checked(AdjustTokenPrivileges(
                own.0,
                0,
                &privileges,
                0,
                null_mut(),
                null_mut(),
            ))?;
            if GetLastError() != 0 {
                return Err(DECRYPT);
            }
        }
        Ok(())
    }
    struct Impersonation {
        _token: Handle,
    }
    impl Drop for Impersonation {
        fn drop(&mut self) {
            unsafe {
                if RevertToSelf() == 0 {
                    std::process::exit(1);
                }
            }
        }
    }
    fn system() -> Result<Impersonation> {
        enable_debug()?;
        let snapshot = Handle(unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) });
        if snapshot.0 == INVALID_HANDLE_VALUE {
            return Err(DECRYPT);
        }
        let mut entry: PROCESSENTRY32W = unsafe { zeroed() };
        entry.dwSize = size_of::<PROCESSENTRY32W>() as u32;
        let mut present = unsafe { Process32FirstW(snapshot.0, &mut entry) };
        while present != 0 {
            let end = entry
                .szExeFile
                .iter()
                .position(|c| *c == 0)
                .unwrap_or(entry.szExeFile.len());
            let name = String::from_utf16_lossy(&entry.szExeFile[..end]).to_lowercase();
            if name == "services.exe" || name == "winlogon.exe" {
                let process = Handle(unsafe {
                    OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, entry.th32ProcessID)
                });
                if !process.0.is_null() {
                    if let Ok(source) = token(process.0, TOKEN_QUERY | TOKEN_DUPLICATE) {
                        if let Ok(buffer) = token_info(source.0, TokenUser) {
                            let user = unsafe { &*(buffer.as_ptr() as *const TOKEN_USER) };
                            if unsafe { IsWellKnownSid(user.User.Sid, WinLocalSystemSid) } != 0 {
                                let mut duplicate = null_mut();
                                if unsafe {
                                    DuplicateToken(
                                        source.0,
                                        SecurityImpersonation,
                                        &mut duplicate,
                                    )
                                } != 0
                                {
                                    let handle = Handle(duplicate);
                                    unsafe {
                                        checked(ImpersonateLoggedOnUser(handle.0))?;
                                    }
                                    return Ok(Impersonation { _token: handle });
                                }
                            }
                        }
                    }
                }
            }
            present = unsafe { Process32NextW(snapshot.0, &mut entry) };
        }
        Err(DECRYPT)
    }
    pub fn unprotect(bytes: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
        let input = CRYPT_INTEGER_BLOB {
            cbData: bytes.len() as u32,
            pbData: bytes.as_ptr() as *mut u8,
        };
        let mut output: CRYPT_INTEGER_BLOB = unsafe { zeroed() };
        unsafe {
            checked(CryptUnprotectData(
                &input,
                null_mut(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            ))?;
            let result = if output.cbData > 16384 || output.pbData.is_null() {
                Err(DECRYPT)
            } else {
                Ok(Zeroizing::new(
                    std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec(),
                ))
            };
            if !output.pbData.is_null() {
                std::slice::from_raw_parts_mut(output.pbData, output.cbData as usize).zeroize();
                LocalFree(output.pbData.cast());
            }
            result
        }
    }
    fn system_dpapi(blob: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
        if blob.len() < 20 || blob.len() > 8192 || !blob.starts_with(b"APPB") {
            return Err(INVALID);
        }
        let _identity = system()?;
        unprotect(&blob[4..])
    }
    fn cng(blob: &[u8], version: u8) -> Result<Zeroizing<Vec<u8>>> {
        if blob.len() != 32 || !matches!(version, 3 | 4) {
            return Err(INVALID);
        }
        let _identity = system()?;
        let provider_name = wide("Microsoft Software Key Storage Provider");
        let key_name = wide(if version == 4 {
            "Google Chromekey2"
        } else {
            "Google Chromekey1"
        });
        let mut provider = 0;
        let mut key = 0;
        let operation = (|| unsafe {
            if NCryptOpenStorageProvider(&mut provider, provider_name.as_ptr(), 0) != 0 {
                return Err(DECRYPT);
            }
            if NCryptOpenKey(provider, &mut key, key_name.as_ptr(), 0, NCRYPT_SILENT_FLAG) != 0 {
                return Err(DECRYPT);
            }
            let mut output = Zeroizing::new(vec![0u8; 256]);
            let mut written = 0;
            if NCryptDecrypt(
                key,
                blob.as_ptr(),
                blob.len() as u32,
                null(),
                output.as_mut_ptr(),
                output.len() as u32,
                &mut written,
                NCRYPT_SILENT_FLAG,
            ) != 0
                || written != 32
            {
                return Err(DECRYPT);
            }
            output.truncate(32);
            Ok(output)
        })();
        unsafe {
            if key != 0 {
                NCryptFreeObject(key);
            }
            if provider != 0 {
                NCryptFreeObject(provider);
            }
        }
        operation
    }

    fn write_message<T: Serialize>(handle: HANDLE, message: &T) -> Result<()> {
        let bytes = serialize_zeroizing(message, INVALID)?;
        let mut written = 0;
        unsafe {
            checked(WriteFile(
                handle,
                bytes.as_ptr(),
                bytes.len() as u32,
                &mut written,
                null_mut(),
            ))?;
        }
        if written as usize != bytes.len() {
            return Err(DECRYPT);
        }
        Ok(())
    }
    fn read_message_raw(handle: HANDLE) -> Result<(Zeroizing<Vec<u8>>, usize)> {
        let deadline = Instant::now() + Duration::from_secs(30);
        let mut buffer = Zeroizing::new(vec![0u8; MAX_MESSAGE]);
        loop {
            if is_timed_out() {
                return Err(TIMEOUT);
            }
            let mut read = 0;
            let ok = unsafe {
                ReadFile(
                    handle,
                    buffer.as_mut_ptr(),
                    buffer.len() as u32,
                    &mut read,
                    null_mut(),
                )
            };
            if ok != 0 {
                if read == 0 {
                    return Err(DECRYPT);
                }
                return Ok((buffer, read as usize));
            }
            if unsafe { GetLastError() } != ERROR_NO_DATA {
                return Err(DECRYPT);
            }
            if Instant::now() >= deadline {
                return Err(TIMEOUT);
            }
            thread::sleep(Duration::from_millis(20));
        }
    }
    fn read_pipe_request(handle: HANDLE) -> Result<PipeRequest> {
        let (buffer, read) = read_message_raw(handle)?;
        parse_pipe_request(&buffer[..read])
    }
    fn read_pipe_response(handle: HANDLE) -> Result<PipeResponse> {
        let (buffer, read) = read_message_raw(handle)?;
        parse_pipe_response(&buffer[..read])
    }
    fn user_sid() -> Result<String> {
        let own = token(unsafe { GetCurrentProcess() }, TOKEN_QUERY)?;
        let buffer = token_info(own.0, TokenUser)?;
        let user = unsafe { &*(buffer.as_ptr() as *const TOKEN_USER) };
        let mut text = null_mut();
        unsafe {
            checked(ConvertSidToStringSidW(user.User.Sid, &mut text))?;
        }
        let mut length = 0;
        unsafe {
            while *text.add(length) != 0 {
                length += 1;
            }
        }
        let result = unsafe { String::from_utf16_lossy(std::slice::from_raw_parts(text, length)) };
        unsafe {
            LocalFree(text.cast());
        }
        Ok(result)
    }
    pub fn same_executable(process: HANDLE) -> Result<bool> {
        let mut length = 32768u32;
        let mut buffer = vec![0u16; length as usize];
        unsafe {
            checked(QueryFullProcessImageNameW(
                process,
                0,
                buffer.as_mut_ptr(),
                &mut length,
            ))?;
        }
        let image = std::path::PathBuf::from(String::from_utf16_lossy(&buffer[..length as usize]));
        let own = std::env::current_exe().map_err(|_| DECRYPT)?;
        let image = std::fs::canonicalize(image).map_err(|_| DECRYPT)?;
        let own = std::fs::canonicalize(own).map_err(|_| DECRYPT)?;
        Ok(image.to_string_lossy().to_lowercase() == own.to_string_lossy().to_lowercase())
    }
    struct Elevated<'a> {
        pipe: Handle,
        process: TrackedChild<'a>,
    }
    impl Drop for Elevated<'_> {
        fn drop(&mut self) {
            let _ = write_message(self.pipe.0, &PipeRequest::Finish);
            unsafe {
                WaitForSingleObject(self.process.raw(), 1000);
            }
            // TrackedChild::drop runs next and terminates+waits via ChildSupervisor if still alive.
        }
    }
    impl Elevated<'static> {
        fn start() -> Result<Self> {
            let mut random = [0u8; 16];
            if unsafe {
                BCryptGenRandom(
                    null_mut(),
                    random.as_mut_ptr(),
                    random.len() as u32,
                    BCRYPT_USE_SYSTEM_PREFERRED_RNG,
                )
            } != 0
            {
                return Err(DECRYPT);
            }
            let suffix: String = random.iter().map(|b| format!("{b:02x}")).collect();
            let name = format!(r"\\.\pipe\Fy1Sync-BrowserKeys-{}-{suffix}", std::process::id());
            let sid = user_sid()?;
            let sddl = wide(&format!("D:P(A;;GA;;;{sid})(A;;GA;;;SY)(A;;GA;;;BA)"));
            let mut descriptor = null_mut();
            unsafe {
                checked(ConvertStringSecurityDescriptorToSecurityDescriptorW(
                    sddl.as_ptr(),
                    1,
                    &mut descriptor,
                    null_mut(),
                ))?;
            }
            let security = SECURITY_ATTRIBUTES {
                nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: descriptor,
                bInheritHandle: 0,
            };
            let pipe = Handle(unsafe {
                CreateNamedPipeW(
                    wide(&name).as_ptr(),
                    PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
                    PIPE_TYPE_MESSAGE
                        | PIPE_READMODE_MESSAGE
                        | PIPE_NOWAIT
                        | PIPE_REJECT_REMOTE_CLIENTS,
                    1,
                    MAX_MESSAGE as u32,
                    MAX_MESSAGE as u32,
                    30000,
                    &security,
                )
            });
            unsafe {
                LocalFree(descriptor);
            }
            if pipe.0 == INVALID_HANDLE_VALUE {
                return Err(DECRYPT);
            }
            let executable = std::env::current_exe().map_err(|_| DECRYPT)?;
            let executable = wide(executable.to_str().ok_or(DECRYPT)?);
            let arguments = wide(&format!("--system-pipe {name} --parent {}", std::process::id()));
            let verb = wide("runas");
            let _com = ComGuard::init();
            // Mark in-flight launch before ShellExecuteExW so watchdog can wait up to HANDOFF_TIMEOUT
            // for handle transfer; before ShellExecuteExW returns hProcess, parent holds no handle.
            let mut launch_guard = LaunchGuard::start(&CHILD_SUPERVISOR)?;
            let mut launch: SHELLEXECUTEINFOW = unsafe { zeroed() };
            launch.cbSize = size_of::<SHELLEXECUTEINFOW>() as u32;
            launch.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI;
            launch.lpVerb = verb.as_ptr();
            launch.lpFile = executable.as_ptr();
            launch.lpParameters = arguments.as_ptr();
            launch.nShow = SW_HIDE;
            if unsafe { ShellExecuteExW(&mut launch) } == 0 {
                return Err(if unsafe { GetLastError() } == ERROR_CANCELLED {
                    "browser-import-uac-cancelled"
                } else {
                    DECRYPT
                });
            }
            // Register immediately as Arc<OwnedHandle>; disarm LaunchGuard ONLY AFTER registration
            // succeeds so a null/invalid hProcess never leaves the supervisor stuck in Launching.
            // If watchdog already fired, register_child moves Launching -> Cleaning and returns TIMEOUT.
            let process = TrackedChild::register(&CHILD_SUPERVISOR, launch.hProcess)?;
            launch_guard.disarm();
            let expected = unsafe { GetProcessId(process.raw()) };
            let deadline = Instant::now() + Duration::from_secs(30);
            loop {
                if is_timed_out() {
                    return Err(TIMEOUT);
                }
                let connected = unsafe { ConnectNamedPipe(pipe.0, null_mut()) } != 0
                    || unsafe { GetLastError() } == ERROR_PIPE_CONNECTED;
                if connected {
                    let mut actual = 0;
                    if unsafe { GetNamedPipeClientProcessId(pipe.0, &mut actual) } != 0
                        && actual == expected
                    {
                        if same_executable(process.raw())? {
                            return Ok(Self { pipe, process });
                        }
                        unsafe {
                            DisconnectNamedPipe(pipe.0);
                        }
                        return Err(DECRYPT);
                    }
                    unsafe {
                        DisconnectNamedPipe(pipe.0);
                    }
                }
                if Instant::now() >= deadline
                    || unsafe { WaitForSingleObject(process.raw(), 0) } == WAIT_OBJECT_0
                {
                    return Err(TIMEOUT);
                }
                thread::sleep(Duration::from_millis(20));
            }
        }
        fn rpc(&self, message: PipeRequest) -> Result<Zeroizing<Vec<u8>>> {
            write_message(self.pipe.0, &message)?;
            drop(message);
            let response = read_pipe_response(self.pipe.0)?;
            if response.error_code.is_some() {
                return Err(DECRYPT);
            }
            decode(response.value.as_deref().ok_or(DECRYPT)?, 16384)
        }
    }

    pub fn broker(value: Request) -> Result<Response> {
        let mut result = Response::default();
        if let Some(key) = value.legacy_key.as_deref() {
            let encrypted = decode(key, 8192)?;
            if !encrypted.starts_with(b"DPAPI") || encrypted.len() < 21 {
                return Err(INVALID);
            }
            let clear = unprotect(&encrypted[5..])?;
            if clear.len() != 32 {
                return Err(DECRYPT);
            }
            result.legacy_key = Some(encode_exact(&clear));
        }
        if let Some(key) = value.app_bound_key.as_deref() {
            let encrypted = decode(key, 8192)?;
            if !encrypted.starts_with(b"APPB") || encrypted.len() < 20 {
                return Err(INVALID);
            }
            let child = if elevated()? {
                None
            } else {
                Some(Elevated::start()?)
            };
            let inner = if let Some(child) = &child {
                child.rpc(PipeRequest::System {
                    blob: encode_exact(&encrypted),
                })?
            } else {
                system_dpapi(&encrypted)?
            };
            // This layer always runs as the original broker user, after reverting SYSTEM.
            let clear = unprotect(&inner)?;
            let content = framing(&clear)?;
            if content.len() == 93 {
                let version = content[0];
                let intermediate = if let Some(child) = &child {
                    child.rpc(PipeRequest::Cng {
                        version,
                        blob: encode_exact(&content[1..33]),
                    })?
                } else {
                    cng(&content[1..33], version)?
                };
                if intermediate.len() != 32 {
                    return Err(DECRYPT);
                }
                result.cng_unwrapped_key = Some(encode_exact(&intermediate));
            }
            result.content = Some(encode_exact(&content));
        }
        Ok(result)
    }

    pub fn child(name: &str, parent: u32) -> Result<()> {
        let expected_prefix = format!(r"\\.\pipe\Fy1Sync-BrowserKeys-{parent}-");
        let suffix = name.strip_prefix(&expected_prefix).ok_or(INVALID)?;
        if suffix.len() != 32
            || !suffix.bytes().all(|b| b.is_ascii_hexdigit())
            || parent == 0
            || !elevated()?
        {
            return Err(INVALID);
        }
        let deadline = Instant::now() + Duration::from_secs(30);
        let pipe = loop {
            if is_timed_out() {
                return Err(TIMEOUT);
            }
            let handle = unsafe {
                CreateFileW(
                    wide(name).as_ptr(),
                    GENERIC_READ | GENERIC_WRITE,
                    0,
                    null(),
                    OPEN_EXISTING,
                    SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
                    null_mut(),
                )
            };
            if handle != INVALID_HANDLE_VALUE {
                break Handle(handle);
            }
            if Instant::now() >= deadline {
                return Err(TIMEOUT);
            }
            thread::sleep(Duration::from_millis(20));
        };
        let mut actual = 0;
        unsafe {
            checked(GetNamedPipeServerProcessId(pipe.0, &mut actual))?;
        }
        if actual != parent {
            return Err(INVALID);
        }
        let parent_handle = Handle(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, parent) });
        if parent_handle.0.is_null() || !same_executable(parent_handle.0)? {
            return Err(INVALID);
        }
        let mode = PIPE_READMODE_MESSAGE | PIPE_NOWAIT;
        unsafe {
            checked(SetNamedPipeHandleState(pipe.0, &mode, null(), null()))?;
        }
        let first = read_pipe_request(pipe.0)?;
        let outer = match &first {
            PipeRequest::System { blob } => {
                let decoded = decode(blob, 8192)?;
                system_dpapi(&decoded)
            }
            _ => Err(INVALID),
        };
        drop(first);
        let response = PipeResponse {
            value: outer.as_ref().ok().map(|bytes| encode_exact(bytes)),
            error_code: outer.as_ref().err().map(|code| code.to_string()),
        };
        write_message(pipe.0, &response)?;
        drop(response);
        outer?;
        let second = read_pipe_request(pipe.0)?;
        match &second {
            PipeRequest::Finish => Ok(()),
            PipeRequest::Cng { version, blob } => {
                let decoded = decode(blob, 32)?;
                let version = *version;
                drop(second);
                let result = cng(&decoded, version);
                let response = PipeResponse {
                    value: result.as_ref().ok().map(|bytes| encode_exact(bytes)),
                    error_code: result.err().map(|code| code.to_string()),
                };
                write_message(pipe.0, &response)?;
                drop(response);
                if matches!(read_pipe_request(pipe.0)?, PipeRequest::Finish) {
                    Ok(())
                } else {
                    Err(INVALID)
                }
            }
            _ => Err(INVALID),
        }
    }

    pub fn self_test() -> Result<()> {
        if !elevated()? {
            return Err(DECRYPT);
        }
        fn protect(bytes: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
            let input = CRYPT_INTEGER_BLOB {
                cbData: bytes.len() as u32,
                pbData: bytes.as_ptr() as *mut u8,
            };
            let mut output: CRYPT_INTEGER_BLOB = unsafe { zeroed() };
            unsafe {
                checked(CryptProtectData(
                    &input,
                    null(),
                    null(),
                    null(),
                    null(),
                    CRYPTPROTECT_UI_FORBIDDEN,
                    &mut output,
                ))?;
            }
            let result = Zeroizing::new(unsafe {
                std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec()
            });
            unsafe {
                std::slice::from_raw_parts_mut(output.pbData, output.cbData as usize).zeroize();
                LocalFree(output.pbData.cast());
            }
            Ok(result)
        }
        let mut fixture = Zeroizing::new(vec![0u8; 32]);
        if unsafe {
            BCryptGenRandom(
                null_mut(),
                fixture.as_mut_ptr(),
                32,
                BCRYPT_USE_SYSTEM_PREFERRED_RNG,
            )
        } != 0
        {
            return Err(DECRYPT);
        }
        let mut frame = Zeroizing::new(Vec::with_capacity(8 + 32));
        frame.extend_from_slice(&0u32.to_le_bytes());
        frame.extend_from_slice(&32u32.to_le_bytes());
        frame.extend_from_slice(&fixture);
        let inner = protect(&frame)?;
        let encrypted = {
            let _identity = system()?;
            protect(&inner)?
        };
        let mut app_bound = Zeroizing::new(Vec::with_capacity(4 + encrypted.len()));
        app_bound.extend_from_slice(b"APPB");
        app_bound.extend_from_slice(&encrypted);
        // Exercise the actual runas peer and named-pipe transport with synthetic data only.
        let elevated = Elevated::start()?;
        let returned = elevated.rpc(PipeRequest::System {
            blob: encode_exact(&app_bound),
        })?;
        let clear = unprotect(&returned)?;
        let decoded = framing(&clear)?;
        if *decoded != *fixture {
            return Err(DECRYPT);
        }
        drop(elevated);
        if !await_child_cleanup() {
            return Err(TIMEOUT);
        }
        require_stdout_emitted(
            emit_stdout_static(
                b"{\"status\":\"passed\",\"namedPipeRoundTrip\":true,\"peerProcessAndImageVerified\":true,\"originalUserDpapiRoundTrip\":true,\"browserDataAccessed\":false,\"keyValuesLogged\":false}\n",
                None,
            ),
            DECRYPT,
        )
    }
}

#[cfg(any(test, not(windows)))]
fn read_stdin_bounded(mut reader: impl Read) -> Result<(Zeroizing<Vec<u8>>, usize)> {
    // Pre-allocate full buffer so reading secrets never reallocates and leaves old heap chunks behind.
    let mut input = Zeroizing::new(vec![0u8; MAX_MESSAGE + 1]);
    let mut total = 0;
    while total < input.len() {
        match reader.read(&mut input[total..]) {
            Ok(0) => break,
            Ok(count) => total += count,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => return Err(INVALID),
        }
    }
    Ok((input, total))
}

fn run() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args == ["--version"] {
        return require_stdout_emitted(
            emit_stdout_static(b"{\"protocolVersion\":1,\"version\":\"0.1.0\"}\n", None),
            DECRYPT,
        );
    }
    #[cfg(windows)]
    if args == ["--self-test"] {
        return native::self_test();
    }
    #[cfg(windows)]
    if args.len() == 4 && args[0] == "--system-pipe" && args[2] == "--parent" {
        return native::child(&args[1], args[3].parse().map_err(|_| INVALID)?);
    }
    if args != ["--stdin"] {
        return Err(INVALID);
    }
    #[cfg(windows)]
    let (input, total) = native::read_stdin_os()?;
    #[cfg(not(windows))]
    let (input, total) = read_stdin_bounded(std::io::stdin())?;
    let value = request(&input[..total])?;
    drop(input);
    #[cfg(windows)]
    let output = native::broker(value)?;
    #[cfg(not(windows))]
    {
        let _ = value;
        return Err("browser-import-unsupported");
    }
    #[cfg(windows)]
    {
        // Confirm elevated child exit BEFORE emitting decrypted credentials to stdout.
        if !native::await_child_cleanup() {
            drop(output);
            return Err(TIMEOUT);
        }
        let bytes = serialize_zeroizing(&output, DECRYPT)?;
        // Zeroize Response BEFORE waiting on the unbuffered stdout writer thread.
        drop(output);
        require_stdout_emitted(emit_stdout_zeroizing(bytes, None), DECRYPT)?;
    }
    Ok(())
}

fn spawn_watchdog(
    done: Arc<(Mutex<bool>, Condvar)>,
    lifetime: Duration,
    is_child: bool,
    exit_code: i32,
) {
    // Hard lifetime watchdog: signals polling loops to unwind cleanly, cleans up any tracked
    // elevated child outside the lock, emits a single bounded timeout JSON payload, and exits.
    std::thread::spawn(move || {
        let (lock, cvar) = &*done;
        let guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        let (guard, _) = cvar
            .wait_timeout_while(guard, lifetime, |finished| !*finished)
            .unwrap_or_else(|e| e.into_inner());
        if *guard {
            return;
        }
        TIMED_OUT.store(true, Ordering::SeqCst);
        let (guard, _) = cvar
            .wait_timeout_while(guard, HANDOFF_TIMEOUT, |finished| !*finished)
            .unwrap_or_else(|e| e.into_inner());
        if *guard {
            return;
        }
        drop(guard);
        #[cfg(windows)]
        let cleanup_confirmed = native::watchdog_terminate_child();
        #[cfg(not(windows))]
        let cleanup_confirmed = true;
        emit_error_code(TIMEOUT, is_child, Some(OUTPUT_WATCHDOG_WAIT));
        let final_code = if cleanup_confirmed {
            exit_code
        } else if exit_code == 1 {
            2
        } else {
            exit_code
        };
        std::process::exit(final_code);
    });
}

fn main() {
    let is_child = std::env::args().any(|arg| arg == "--system-pipe");
    let done = Arc::new((Mutex::new(false), Condvar::new()));
    spawn_watchdog(Arc::clone(&done), Duration::from_secs(120), is_child, 1);

    let outcome = run();
    #[cfg(windows)]
    let cleanup_confirmed = native::await_child_cleanup();
    #[cfg(not(windows))]
    let cleanup_confirmed = true;
    let final_outcome = match outcome {
        Ok(()) if !cleanup_confirmed => Err(TIMEOUT),
        other => other,
    };
    if let Err(code) = final_outcome {
        emit_error_code(code, is_child, None);
    }

    // Signal `done` ONLY AFTER child cleanup arbitration and final stdout emission complete,
    // so a blocked normal error response remains guarded by the hard 120s watchdog.
    {
        let (lock, cvar) = &*done;
        let mut finished = lock.lock().unwrap_or_else(|e| e.into_inner());
        *finished = true;
        cvar.notify_all();
    }
    if final_outcome.is_err() {
        std::process::exit(if cleanup_confirmed { 1 } else { 2 });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Barrier;

    fn frame(content: &[u8]) -> Vec<u8> {
        [
            4u32.to_le_bytes().as_slice(),
            b"test",
            (content.len() as u32).to_le_bytes().as_slice(),
            content,
        ]
        .concat()
    }

    #[test]
    fn bounds_and_unknown_request_fields_are_rejected() {
        assert!(request(br#"{"browser":"chrome","appBoundKey":"eA==","path":"secret"}"#).is_err());
        assert!(request(br#"{"browser":"firefox","appBoundKey":"eA=="}"#).is_err());
        assert!(request(br#"{"browser":"other","appBoundKey":"eA=="}"#).is_err());
        assert!(request(br#"{"browser":"edge"}"#).is_err());
        assert!(request(&vec![b' '; MAX_MESSAGE + 1]).is_err());
        assert!(decode("not base64", 8).is_err());
        assert!(decode(&STANDARD.encode([1u8; 33]), 32).is_err());
        // Escaped field names/values and duplicate fields (including null) are rejected.
        assert!(request(br#"{"\u0062rowser":"chrome","legacyKey":"eA=="}"#).is_err());
        assert!(request(br#"{"browser":"chrome","legacyKey":"eA\u003d="}"#).is_err());
        assert!(request(br#"{"browser":"chrome","legacyKey":null,"legacyKey":"eA=="}"#).is_err());
        assert!(request(br#"{"browser":"chrome","legacyKey":null,"appBoundKey":null}"#).is_err());
        // Explicit null optional key is accepted when the other key is present.
        let parsed = request(br#"{"browser":"brave","appBoundKey":null,"legacyKey":"eA=="}"#).unwrap();
        assert_eq!(parsed.browser, "brave");
        assert!(parsed.app_bound_key.is_none());
        assert_eq!(parsed.legacy_key.as_deref(), Some("eA=="));
    }

    #[test]
    fn supported_chromium_browsers_are_accepted() {
        for browser in ["chrome", "edge", "brave", "chromium", "vivaldi", "opera"] {
            let payload = format!(r#"{{"browser":"{browser}","legacyKey":"eA=="}}"#);
            let parsed = request(payload.as_bytes()).unwrap();
            assert_eq!(parsed.browser, browser);
            assert_eq!(parsed.legacy_key.as_deref(), Some("eA=="));
        }
    }

    #[test]
    fn exact_versions_and_direct_key_frames_are_supported() {
        assert_eq!(&*framing(&frame(&[0u8; 32])).unwrap(), &[0u8; 32]);
        for (version, length) in [(1, 61), (2, 61), (3, 93), (4, 93)] {
            let mut content = vec![0u8; length];
            content[0] = version;
            assert_eq!(&*framing(&frame(&content)).unwrap(), &content);
            assert!(framing(&frame(&content[..length - 1])).is_err());
        }
    }

    #[test]
    fn unknown_versions_trailing_bytes_and_bad_lengths_are_rejected() {
        assert!(framing(&[]).is_err());
        assert!(framing(&[255u8; 16]).is_err());
        assert!(framing(&frame(&[5u8; 93])).is_err());
        let mut extra = frame(&[0u8; 32]);
        extra.push(0);
        assert!(framing(&extra).is_err());
        // Overflow length in header/body must return Err instead of wrapping.
        let mut overflow = Vec::new();
        overflow.extend_from_slice(&0u32.to_le_bytes());
        overflow.extend_from_slice(&u32::MAX.to_le_bytes());
        assert!(framing(&overflow).is_err());
    }

    #[test]
    fn zeroizing_serializer_bounded_reader_pipe_roundtrip_and_zeroize() {
        let resp = Response {
            content: Some(encode_exact(&[0xABu8; 93])),
            cng_unwrapped_key: Some(encode_exact(&[0xCDu8; 32])),
            legacy_key: Some(encode_exact(&[0xEFu8; 32])),
        };
        let bytes = serialize_zeroizing(&resp, DECRYPT).unwrap();
        assert_eq!(bytes.capacity(), MAX_MESSAGE);
        assert!(bytes.len() > 128 && bytes.len() <= MAX_MESSAGE);

        let oversized = vec![b'a'; MAX_MESSAGE + 10];
        let (buf, total) = read_stdin_bounded(&oversized[..]).unwrap();
        assert_eq!(total, MAX_MESSAGE + 1);
        assert_eq!(buf.capacity(), MAX_MESSAGE + 1);
        assert!(request(&buf[..total]).is_err());

        let decoded = decode(&encode_exact(&[7u8; 32]), 32).unwrap();
        assert_eq!(&*decoded, &[7u8; 32]);

        // PipeRequest Zeroize clears sensitive fields without reading freed memory.
        let mut sys_req = PipeRequest::System {
            blob: encode_exact(&[0x5Au8; 32]),
        };
        let sys_wire = serialize_zeroizing(&sys_req, INVALID).unwrap();
        let parsed_sys = parse_pipe_request(&sys_wire).unwrap();
        assert!(matches!(parsed_sys, PipeRequest::System { .. }));
        sys_req.zeroize();
        if let PipeRequest::System { blob } = &sys_req {
            assert!(blob.is_empty());
        }

        let mut cng_req = PipeRequest::Cng {
            version: 4,
            blob: encode_exact(&[0xA5u8; 32]),
        };
        let cng_wire = serialize_zeroizing(&cng_req, INVALID).unwrap();
        let parsed_cng = parse_pipe_request(&cng_wire).unwrap();
        assert!(matches!(parsed_cng, PipeRequest::Cng { version: 4, .. }));
        cng_req.zeroize();
        if let PipeRequest::Cng { version, blob } = &cng_req {
            assert_eq!(*version, 0);
            assert!(blob.is_empty());
        }

        let finish_wire = serialize_zeroizing(&PipeRequest::Finish, INVALID).unwrap();
        assert!(matches!(parse_pipe_request(&finish_wire).unwrap(), PipeRequest::Finish));
        // Variant-specific extra/missing field rejections.
        assert!(parse_pipe_request(br#"{"operation":"System","blob":"eA==","version":3}"#).is_err());
        assert!(parse_pipe_request(br#"{"operation":"Cng","blob":"eA=="}"#).is_err());
        assert!(parse_pipe_request(br#"{"operation":"Finish","blob":"eA=="}"#).is_err());

        // Real serialized success and error PipeResponse round-trips (including explicit null fields).
        let ok_wire = serialize_zeroizing(
            &PipeResponse {
                value: Some(encode_exact(&[0x11u8; 32])),
                error_code: None,
            },
            DECRYPT,
        )
        .unwrap();
        let ok_parsed = parse_pipe_response(&ok_wire).unwrap();
        assert!(ok_parsed.value.is_some() && ok_parsed.error_code.is_none());

        let err_wire = serialize_zeroizing(
            &PipeResponse {
                value: None,
                error_code: Some(DECRYPT.into()),
            },
            DECRYPT,
        )
        .unwrap();
        let err_parsed = parse_pipe_response(&err_wire).unwrap();
        assert!(err_parsed.value.is_none() && err_parsed.error_code.as_deref() == Some(DECRYPT));
        // Duplicate null / unknown fields in PipeResponse rejected.
        assert!(parse_pipe_response(br#"{"value":null,"value":"eA==","errorCode":null}"#).is_err());
        assert!(parse_pipe_response(br#"{"value":"eA==","extra":null}"#).is_err());
    }

    #[test]
    fn output_channel_prevents_double_write_handles_blocked_idle_partial_and_spawn_failure() {
        // 1. Concurrent slow writer vs competing emitter: single complete JSON, competitor blocks until done.
        let ch1 = Arc::new(OutputChannel::new());
        let output = Arc::new(Mutex::new(Vec::<u8>::new()));
        let started = Arc::new(Barrier::new(2));
        let ch1_a = Arc::clone(&ch1);
        let out_a = Arc::clone(&output);
        let started_a = Arc::clone(&started);
        let t1 = std::thread::spawn(move || {
            emit_on_channel(
                &ch1_a,
                Zeroizing::new(br#"{"ok":true}"#.to_vec()),
                None,
                default_spawn_writer,
                move |data| {
                    started_a.wait();
                    std::thread::sleep(Duration::from_millis(40));
                    out_a.lock().unwrap().extend_from_slice(data);
                    Ok(())
                },
            )
            .unwrap()
        });
        started.wait();
        let second_wrote = emit_on_channel(
            &ch1,
            Zeroizing::new(br#"{"errorCode":"timeout"}"#.to_vec()),
            Some(Duration::from_millis(500)),
            default_spawn_writer,
            |_| unreachable!("second emitter must not run writer"),
        )
        .unwrap();
        assert!(t1.join().unwrap());
        assert!(!second_wrote);
        assert_eq!(&*output.lock().unwrap(), br#"{"ok":true}"#);

        // 2. Idle first-write permanently blocked on stdout: watchdog wait returns within bounded time.
        let ch2 = Arc::new(OutputChannel::new());
        let release = Arc::new((Mutex::new(false), Condvar::new()));
        let rel_w = Arc::clone(&release);
        let t0 = Instant::now();
        let wrote = emit_on_channel(
            &ch2,
            Zeroizing::new(br#"{"errorCode":"browser-import-timeout"}"#.to_vec()),
            Some(Duration::from_millis(60)),
            default_spawn_writer,
            move |_| {
                let (l, c) = &*rel_w;
                let g = l.lock().unwrap();
                drop(c.wait_while(g, |go| !*go).unwrap());
                Ok(())
            },
        )
        .unwrap();
        assert!(!wrote);
        assert!(t0.elapsed() < Duration::from_millis(400));
        // Unblock background thread cleanly before test finishes.
        *release.0.lock().unwrap() = true;
        release.1.notify_all();

        // 3. Partial-write failure transitions to Finished and suppresses any follow-up write.
        let ch3 = Arc::new(OutputChannel::new());
        let partial_buf = Arc::new(Mutex::new(Vec::<u8>::new()));
        let partial_w = Arc::clone(&partial_buf);
        let first_err = emit_on_channel(
            &ch3,
            Zeroizing::new(br#"{"partial":1}"#.to_vec()),
            None,
            default_spawn_writer,
            move |data| {
                partial_w.lock().unwrap().extend_from_slice(&data[..5]);
                Err(std::io::Error::new(std::io::ErrorKind::BrokenPipe, "broken"))
            },
        );
        assert!(first_err.is_err());
        let followup = emit_on_channel(
            &ch3,
            Zeroizing::new(br#"{"errorCode":"second"}"#.to_vec()),
            None,
            default_spawn_writer,
            |_| unreachable!("must not write after partial write failure"),
        )
        .unwrap();
        assert!(!followup);
        assert_eq!(&*partial_buf.lock().unwrap(), br#"{"par"#);

        // 4. Writer thread spawn failure transitions InProgress -> Finished without stranding waiters.
        let ch4 = Arc::new(OutputChannel::new());
        let spawn_err = emit_on_channel(
            &ch4,
            Zeroizing::new(b"{}".to_vec()),
            None,
            |_| Err(std::io::Error::new(std::io::ErrorKind::WouldBlock, "spawn failed")),
            |_| Ok(()),
        );
        assert!(spawn_err.is_err());
        assert!(!emit_on_channel(&ch4, Zeroizing::new(b"{}".to_vec()), None, default_spawn_writer, |_| Ok(())).unwrap());
    }

    #[cfg(windows)]
    fn spawn_sleeping_cmd_handle() -> (windows_sys::Win32::Foundation::HANDLE, std::process::ChildStdin) {
        use std::os::windows::io::IntoRawHandle;
        use std::process::{Command, Stdio};
        let mut child = Command::new("cmd")
            .args(["/C", "more"])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn synthetic cmd child");
        let stdin = child.stdin.take().unwrap();
        let raw = child.into_raw_handle() as windows_sys::Win32::Foundation::HANDLE;
        (raw, stdin)
    }

    #[cfg(windows)]
    #[test]
    fn windows_pipe_read_handles_eof_broken_pipe_and_oversize() {
        use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
        use windows_sys::Win32::Storage::FileSystem::WriteFile;
        use windows_sys::Win32::System::Pipes::CreatePipe;

        // Complete valid request followed by closing write end (triggers ERROR_BROKEN_PIPE EOF).
        let (mut rd, mut wr): (HANDLE, HANDLE) = (std::ptr::null_mut(), std::ptr::null_mut());
        assert_ne!(unsafe { CreatePipe(&mut rd, &mut wr, std::ptr::null(), 64 * 1024) }, 0);
        let msg = br#"{"browser":"vivaldi","legacyKey":"eA=="}"#;
        let mut written = 0u32;
        assert_ne!(
            unsafe { WriteFile(wr, msg.as_ptr(), msg.len() as u32, &mut written, std::ptr::null_mut()) },
            0
        );
        unsafe { CloseHandle(wr) };
        let (buf, total) = native::read_handle_bounded(rd).unwrap();
        unsafe { CloseHandle(rd) };
        assert_eq!(&buf[..total], msg);
        let parsed = request(&buf[..total]).unwrap();
        assert_eq!(parsed.browser, "vivaldi");

        // Oversized payload followed by closing write end.
        let (mut rd2, mut wr2): (HANDLE, HANDLE) = (std::ptr::null_mut(), std::ptr::null_mut());
        assert_ne!(unsafe { CreatePipe(&mut rd2, &mut wr2, std::ptr::null(), 64 * 1024) }, 0);
        let big = vec![b'x'; MAX_MESSAGE + 16];
        let mut w2 = 0u32;
        assert_ne!(
            unsafe { WriteFile(wr2, big.as_ptr(), big.len() as u32, &mut w2, std::ptr::null_mut()) },
            0
        );
        unsafe { CloseHandle(wr2) };
        let (buf2, total2) = native::read_handle_bounded(rd2).unwrap();
        unsafe { CloseHandle(rd2) };
        assert_eq!(total2, MAX_MESSAGE + 1);
        assert!(request(&buf2[..total2]).is_err());

        // Message-mode named pipe zero-byte write is NOT EOF; real payload still arrives before ERROR_BROKEN_PIPE.
        use windows_sys::Win32::Foundation::{GENERIC_WRITE, INVALID_HANDLE_VALUE};
        use windows_sys::Win32::Storage::FileSystem::{
            CreateFileW, FILE_SHARE_NONE, OPEN_EXISTING, PIPE_ACCESS_INBOUND,
        };
        use windows_sys::Win32::System::Pipes::{
            ConnectNamedPipe, CreateNamedPipeW, PIPE_READMODE_MESSAGE, PIPE_TYPE_MESSAGE, PIPE_WAIT,
        };
        let pipe_name = format!(
            r"\\.\pipe\Fy1Sync-Test-ZeroRead-{}-{}",
            std::process::id(),
            Instant::now().elapsed().as_nanos()
        );
        let wide_name: Vec<u16> = pipe_name.encode_utf16().chain(Some(0)).collect();
        let server = unsafe {
            CreateNamedPipeW(
                wide_name.as_ptr(),
                PIPE_ACCESS_INBOUND,
                PIPE_TYPE_MESSAGE | PIPE_READMODE_MESSAGE | PIPE_WAIT,
                1,
                64 * 1024,
                64 * 1024,
                1000,
                std::ptr::null(),
            )
        };
        assert_ne!(server, INVALID_HANDLE_VALUE);
        let client_name = wide_name.clone();
        let writer_thread = std::thread::spawn(move || {
            let client = unsafe {
                CreateFileW(
                    client_name.as_ptr(),
                    GENERIC_WRITE,
                    FILE_SHARE_NONE,
                    std::ptr::null(),
                    OPEN_EXISTING,
                    0,
                    std::ptr::null_mut(),
                )
            };
            assert_ne!(client, INVALID_HANDLE_VALUE);
            let mut n = 0u32;
            // Send a zero-byte message FIRST, then the actual JSON payload, then close (EOF).
            let empty = [0u8; 0];
            assert_ne!(unsafe { WriteFile(client, empty.as_ptr(), 0, &mut n, std::ptr::null_mut()) }, 0);
            let payload = br#"{"browser":"opera","legacyKey":"eA=="}"#;
            assert_ne!(
                unsafe { WriteFile(client, payload.as_ptr(), payload.len() as u32, &mut n, std::ptr::null_mut()) },
                0
            );
            unsafe { CloseHandle(client) };
        });
        let _ = unsafe { ConnectNamedPipe(server, std::ptr::null_mut()) };
        let (buf3, total3) = native::read_handle_bounded(server).unwrap();
        unsafe { CloseHandle(server) };
        writer_thread.join().unwrap();
        assert_eq!(&buf3[..total3], br#"{"browser":"opera","legacyKey":"eA=="}"#);

        // Unbounded zero-byte pipe writes fail cleanly instead of spinning forever.
        let pipe_name2 = format!(
            r"\\.\pipe\Fy1Sync-Test-ZeroSpam-{}-{}",
            std::process::id(),
            Instant::now().elapsed().as_nanos()
        );
        let wide_name2: Vec<u16> = pipe_name2.encode_utf16().chain(Some(0)).collect();
        let server2 = unsafe {
            CreateNamedPipeW(
                wide_name2.as_ptr(),
                PIPE_ACCESS_INBOUND,
                PIPE_TYPE_MESSAGE | PIPE_READMODE_MESSAGE | PIPE_WAIT,
                1,
                64 * 1024,
                64 * 1024,
                1000,
                std::ptr::null(),
            )
        };
        assert_ne!(server2, INVALID_HANDLE_VALUE);
        let client_name2 = wide_name2.clone();
        let spam_thread = std::thread::spawn(move || {
            let client = unsafe {
                CreateFileW(
                    client_name2.as_ptr(),
                    GENERIC_WRITE,
                    FILE_SHARE_NONE,
                    std::ptr::null(),
                    OPEN_EXISTING,
                    0,
                    std::ptr::null_mut(),
                )
            };
            assert_ne!(client, INVALID_HANDLE_VALUE);
            let empty = [0u8; 0];
            let mut n = 0u32;
            for _ in 0..80 {
                if unsafe { WriteFile(client, empty.as_ptr(), 0, &mut n, std::ptr::null_mut()) } == 0 {
                    break;
                }
            }
            unsafe { CloseHandle(client) };
        });
        let _ = unsafe { ConnectNamedPipe(server2, std::ptr::null_mut()) };
        assert_eq!(native::read_handle_bounded(server2).err(), Some(INVALID));
        unsafe { CloseHandle(server2) };
        spam_thread.join().unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn windows_child_supervisor_identity_failure_late_handle_and_concurrent_cleanup() {
        // 1. Identity check fails (cmd.exe != test exe) -> TrackedChild::drop terminates child.
        let sup1 = native::ChildSupervisor::new();
        sup1.begin_launch().unwrap();
        let (raw1, _keep_stdin1) = spawn_sleeping_cmd_handle();
        let tracked = native::TrackedChild::register(&sup1, raw1).unwrap();
        assert!(!native::same_executable(tracked.raw()).unwrap());
        drop(tracked);
        assert!(sup1.await_cleaning_finished(Duration::from_millis(100)));

        // 2. Watchdog scans while Launching; late handle arrives within HANDOFF_TIMEOUT -> terminated.
        let sup2 = Arc::new(native::ChildSupervisor::new());
        sup2.begin_launch().unwrap();
        let (raw2, _keep_stdin2) = spawn_sleeping_cmd_handle();
        let sup2_w = Arc::clone(&sup2);
        let wd = std::thread::spawn(move || {
            sup2_w.on_watchdog_timeout(Duration::from_millis(500), TERMINATE_TIMEOUT)
        });
        std::thread::sleep(Duration::from_millis(30));
        assert_eq!(native::TrackedChild::register(&sup2, raw2).err(), Some(TIMEOUT));
        assert!(wd.join().unwrap());

        // 3. Stuck Launching past HANDOFF_TIMEOUT -> watchdog returns within bounded window without hanging.
        let sup3 = native::ChildSupervisor::new();
        sup3.begin_launch().unwrap();
        let t0 = Instant::now();
        let _ = sup3.on_watchdog_timeout(Duration::from_millis(60), Duration::from_millis(100));
        assert!(t0.elapsed() < Duration::from_millis(350));
        // Late handle arriving AFTER watchdog scan is still terminated immediately on register.
        let (raw3, _keep_stdin3) = spawn_sleeping_cmd_handle();
        assert_eq!(native::TrackedChild::register(&sup3, raw3).err(), Some(TIMEOUT));

        // 4. Concurrent main finalization (drop + await_cleaning_finished) racing watchdog Active cleanup.
        let sup4 = Arc::new(native::ChildSupervisor::new());
        sup4.begin_launch().unwrap();
        let (raw4, _keep_stdin4) = spawn_sleeping_cmd_handle();
        let tracked4 = native::TrackedChild::register(&sup4, raw4).unwrap();
        let race = Arc::new(Barrier::new(2));
        let sup4_w = Arc::clone(&sup4);
        let race_w = Arc::clone(&race);
        let wd4 = std::thread::spawn(move || {
            race_w.wait();
            sup4_w.on_watchdog_timeout(HANDOFF_TIMEOUT, TERMINATE_TIMEOUT)
        });
        race.wait();
        drop(tracked4);
        assert!(sup4.await_cleaning_finished(TERMINATE_TIMEOUT));
        assert!(wd4.join().unwrap());

        // 5. Failed termination retains the handle in CleanupFailed (never marks Closed) and
        //    propagates `false` until a retry actually confirms termination.
        let sup5 = native::ChildSupervisor::new();
        sup5.begin_launch().unwrap();
        let (raw5, _keep_stdin5) = spawn_sleeping_cmd_handle();
        let owned5 = unsafe {
            <std::os::windows::io::OwnedHandle as std::os::windows::io::FromRawHandle>::from_raw_handle(
                raw5 as std::os::windows::io::RawHandle,
            )
        };
        let _handle5 = sup5.register_child(owned5).unwrap();
        assert!(!sup5.cleanup_active_with(Duration::from_millis(50), |_, _| false));
        assert!(sup5.has_retained_failed_handle());
        assert!(!sup5.await_cleaning_finished_with(Duration::from_millis(50), |_, _| false));
        assert!(sup5.has_retained_failed_handle());
        // Retry with real terminate_and_wait confirms exit and transitions CleanupFailed -> Closed.
        assert!(sup5.await_cleaning_finished(TERMINATE_TIMEOUT));
        assert!(!sup5.has_retained_failed_handle());

        // 6. Invalid handle during registration does not disarm LaunchGuard -> slot returns to Empty.
        let sup6 = native::ChildSupervisor::new();
        {
            let _guard = native::LaunchGuard::start(&sup6).unwrap();
            assert_eq!(
                native::TrackedChild::register(
                    &sup6,
                    windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE
                )
                .err(),
                Some(DECRYPT)
            );
        }
        assert!(sup6.is_empty());
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "helper subprocess invoked by blocked_stdout_pipe_watchdog_exits_process"]
    fn blocked_pipe_child_helper() {
        let done = Arc::new((Mutex::new(false), Condvar::new()));
        // Short 150ms watchdog so the real subprocess test completes in <1s.
        spawn_watchdog(Arc::clone(&done), Duration::from_millis(150), false, 42);
        // Simulate a normal error response blocking forever on a full/unread stdout pipe:
        // fill the pipe buffer via unbuffered WriteFile until the kernel blocks.
        let big = Zeroizing::new(vec![b'X'; 512 * 1024]);
        let _ = emit_stdout_zeroizing(big, None);
        // `done` would only be signaled here (after blocked write), so watchdog MUST exit(42).
        let (lock, cvar) = &*done;
        *lock.lock().unwrap() = true;
        cvar.notify_all();
    }

    #[cfg(windows)]
    #[test]
    fn blocked_stdout_pipe_watchdog_exits_process() {
        use std::process::{Command, Stdio};
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "tests::blocked_pipe_child_helper",
                "--ignored",
                "--nocapture",
            ])
            .stdout(Stdio::piped()) // Parent deliberately never reads stdout -> kernel pipe blocks!
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn blocked-pipe helper");
        let deadline = Instant::now() + Duration::from_secs(5);
        let status = loop {
            if let Some(status) = child.try_wait().unwrap() {
                break status;
            }
            if Instant::now() >= deadline {
                let _ = child.kill();
                panic!("watchdog failed to exit subprocess blocked on stdout pipe");
            }
            std::thread::sleep(Duration::from_millis(25));
        };
        assert_eq!(status.code(), Some(42));
    }
}
