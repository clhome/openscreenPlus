#![cfg(target_os = "windows")]

use std::ffi::c_void;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, VK_LBUTTON, VK_MBUTTON, VK_RBUTTON,
};
use windows_capture::capture::{CaptureControl, Context, GraphicsCaptureApiHandler};
use windows_capture::frame::Frame;
use windows_capture::graphics_capture_api::InternalCaptureControl;
use windows_capture::monitor::Monitor;
use windows_capture::settings::{
    ColorFormat, CursorCaptureSettings, DirtyRegionSettings, DrawBorderSettings,
    MinimumUpdateIntervalSettings, SecondaryWindowSettings, Settings,
};
use windows_capture::window::Window;

use crate::audio_win::{
    AUDIO_BITS_PER_SAMPLE, AUDIO_BLOCK_ALIGN, AUDIO_CHANNELS, AUDIO_SAMPLE_RATE, AudioMixerCapture,
};
use crate::encoder_win::{EncoderConfig, TimedVideoEncoder, VideoCodec};
use crate::protocol::{
    MonitorInfo, RecorderEvent, StartConfig, align_even_dimension, compute_high_clarity_bitrate,
};

/// 画面完全静止时每隔 200ms（2_000_000 * 100ns）补发一次心跳帧，确保时间轴连续
const STATIC_FRAME_HEARTBEAT_TICKS: i64 = 2_000_000;

/// 统一的单调有效录制时钟：
/// - 在首帧到达时锁定起点，确保视频与音频 t=0 完全对齐
/// - 暂停期间冻结，恢复后无缝续接，自动扣除全部暂停时长
struct RecordingClock {
    started_at: Option<Instant>,
    paused_total: Duration,
    pause_started_at: Option<Instant>,
    stopped_duration: Option<Duration>,
}

impl RecordingClock {
    fn new() -> Self {
        Self {
            started_at: None,
            paused_total: Duration::ZERO,
            pause_started_at: None,
            stopped_duration: None,
        }
    }

    fn is_started(&self) -> bool {
        self.started_at.is_some()
    }

    fn start_if_needed(&mut self) -> Duration {
        if self.started_at.is_none() {
            self.started_at = Some(Instant::now());
            return Duration::ZERO;
        }
        self.effective_duration()
    }

    fn effective_duration(&self) -> Duration {
        if let Some(d) = self.stopped_duration {
            return d;
        }
        let Some(start) = self.started_at else {
            return Duration::ZERO;
        };
        let now = self.pause_started_at.unwrap_or_else(Instant::now);
        now.saturating_duration_since(start)
            .saturating_sub(self.paused_total)
    }

    fn pause(&mut self) {
        if self.pause_started_at.is_none() {
            self.pause_started_at = Some(Instant::now());
        }
    }

    fn resume(&mut self) {
        if let Some(pause_start) = self.pause_started_at.take()
            && self.started_at.is_some()
        {
            self.paused_total += pause_start.elapsed();
        }
    }

    fn freeze_at_stop(&mut self) -> Duration {
        if let Some(pause_start) = self.pause_started_at.take()
            && self.started_at.is_some()
        {
            self.paused_total += pause_start.elapsed();
        }
        let final_dur = self.effective_duration();
        self.stopped_duration = Some(final_dur);
        final_dur
    }
}

#[inline]
fn duration_to_ticks(dur: Duration) -> i64 {
    (dur.as_nanos() / 100) as i64
}

#[inline]
fn duration_to_audio_samples(dur: Duration) -> u64 {
    ((dur.as_nanos() * u128::from(AUDIO_SAMPLE_RATE)) / 1_000_000_000) as u64
}

#[inline]
fn audio_samples_to_ticks(samples: u64) -> i64 {
    ((i128::from(samples) * 10_000_000i128) / i128::from(AUDIO_SAMPLE_RATE)) as i64
}

struct SharedState {
    paused: Arc<AtomicBool>,
    stop_requested: Arc<AtomicBool>,
    frames: AtomicU64,
    audio_samples_sent: AtomicU64,
    audio_enabled: bool,
    clock: Mutex<RecordingClock>,
    encoder: Arc<Mutex<Option<TimedVideoEncoder>>>,
}

struct HandlerFlags {
    shared: Arc<SharedState>,
}

struct WgcCaptureHandler {
    shared: Arc<SharedState>,
}

impl GraphicsCaptureApiHandler for WgcCaptureHandler {
    type Flags = HandlerFlags;
    type Error = Box<dyn std::error::Error + Send + Sync>;

    fn new(ctx: Context<Self::Flags>) -> Result<Self, Self::Error> {
        Ok(Self {
            shared: ctx.flags.shared,
        })
    }

    fn on_frame_arrived(
        &mut self,
        frame: &mut Frame,
        capture_control: InternalCaptureControl,
    ) -> Result<(), Self::Error> {
        if self.shared.stop_requested.load(Ordering::Relaxed) {
            capture_control.stop();
            return Ok(());
        }

        if self.shared.paused.load(Ordering::Relaxed) {
            return Ok(());
        }

        // 先获取并释放时钟锁，再获取编码器锁，避免锁顺序反转
        let pts_ticks = {
            let Ok(mut clock) = self.shared.clock.lock() else {
                return Ok(());
            };
            duration_to_ticks(clock.start_if_needed())
        };

        if let Ok(mut guard) = self.shared.encoder.lock()
            && let Some(enc) = guard.as_mut()
            && enc
                .send_video_frame(frame, pts_ticks)
                .map_err(std::io::Error::other)?
        {
            self.shared.frames.fetch_add(1, Ordering::Relaxed);
        }

        Ok(())
    }

    fn on_closed(&mut self) -> Result<(), Self::Error> {
        Ok(())
    }
}

struct ActiveSession {
    control: CaptureControl<WgcCaptureHandler, Box<dyn std::error::Error + Send + Sync>>,
    shared: Arc<SharedState>,
    clock_pump_handle: Option<JoinHandle<()>>,
    output_path: String,
    width: u32,
    height: u32,
}

pub struct NativeRecorder {
    session: Option<ActiveSession>,
}

impl NativeRecorder {
    pub fn new() -> Self {
        Self { session: None }
    }

    pub fn capabilities() -> Vec<&'static str> {
        vec!["wgc", "hw_h264", "hw_hevc", "wasapi_loopback", "wasapi_mic"]
    }

    pub fn list_monitors(&self) -> Result<Vec<MonitorInfo>, String> {
        let monitors =
            Monitor::enumerate().map_err(|e| format!("Monitor::enumerate failed: {e}"))?;
        let mut out = Vec::with_capacity(monitors.len());
        for (i, m) in monitors.into_iter().enumerate() {
            let index = m.index().unwrap_or(i + 1);
            let name = m.name().unwrap_or_else(|_| format!("Display {index}"));
            let width = m.width().unwrap_or(1920);
            let height = m.height().unwrap_or(1080);
            let refresh_rate = m.refresh_rate().unwrap_or(60);
            out.push(MonitorInfo {
                index,
                name,
                width,
                height,
                refresh_rate,
            });
        }
        Ok(out)
    }

    pub fn start(&mut self, config: StartConfig) -> Result<RecorderEvent, String> {
        if self.session.is_some() {
            return Err("A recording session is already active".to_string());
        }

        let output_path = PathBuf::from(&config.output_path);
        if let Some(parent) = output_path.parent()
            && !parent.as_os_str().is_empty()
        {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create output directory: {e}"))?;
        }

        let fps = config.fps.clamp(15, 120);
        let codec = match config.codec.to_lowercase().as_str() {
            "hevc" | "h265" => VideoCodec::Hevc,
            _ => VideoCodec::H264,
        };
        let cursor_setting = if config.capture_cursor {
            CursorCaptureSettings::WithCursor
        } else {
            CursorCaptureSettings::WithoutCursor
        };

        let paused_flag = Arc::new(AtomicBool::new(false));
        let stop_flag = Arc::new(AtomicBool::new(false));
        let audio_mixer = AudioMixerCapture::start(&config.audio_mode, Arc::clone(&paused_flag))?;
        let audio_enabled = audio_mixer.is_some();

        let encoder_arc = Arc::new(Mutex::new(None));
        let shared = Arc::new(SharedState {
            paused: Arc::clone(&paused_flag),
            stop_requested: Arc::clone(&stop_flag),
            frames: AtomicU64::new(0),
            audio_samples_sent: AtomicU64::new(0),
            audio_enabled,
            clock: Mutex::new(RecordingClock::new()),
            encoder: Arc::clone(&encoder_arc),
        });

        // 60fps 及以上使用 WGC Default 刷新率，避免 Custom(16.67ms) 与 60Hz 显示器 VSync 拍频导致帧率腰斩至 30fps
        let min_interval = if fps >= 60 {
            MinimumUpdateIntervalSettings::Default
        } else {
            MinimumUpdateIntervalSettings::Custom(Duration::from_secs_f64(1.0 / f64::from(fps)))
        };

        let (width, height, bitrate, control) = if let Some(win) = resolve_window(&config) {
            let raw_w = win.width().unwrap_or(1920).max(64) as u32;
            let raw_h = win.height().unwrap_or(1080).max(64) as u32;
            let width = align_even_dimension(raw_w);
            let height = align_even_dimension(raw_h);
            let bitrate = config
                .bitrate
                .unwrap_or_else(|| compute_high_clarity_bitrate(width, height, fps));

            // 在独立线程中初始化编码器，避免在 WGC 回调线程内同步 .join() WinRT 异步操作引发 COM 死锁
            let enc_cfg = EncoderConfig {
                width,
                height,
                fps,
                bitrate,
                codec,
                audio_enabled,
                audio_sample_rate: AUDIO_SAMPLE_RATE,
                audio_channels: AUDIO_CHANNELS,
                audio_bits_per_sample: AUDIO_BITS_PER_SAMPLE,
                audio_bitrate: 192_000,
            };
            let enc_path = output_path.clone();
            let encoder = thread::Builder::new()
                .name("encoder-init".to_string())
                .spawn(move || TimedVideoEncoder::new(enc_cfg, &enc_path))
                .map_err(|e| format!("Failed to spawn encoder init thread: {e}"))?
                .join()
                .map_err(|_| "Encoder init thread panicked".to_string())??;
            if let Ok(mut guard) = shared.encoder.lock() {
                *guard = Some(encoder);
            }

            let flags = HandlerFlags {
                shared: Arc::clone(&shared),
            };
            let settings = Settings::new(
                win,
                cursor_setting,
                DrawBorderSettings::WithoutBorder,
                SecondaryWindowSettings::Default,
                min_interval,
                DirtyRegionSettings::Default,
                ColorFormat::Bgra8,
                flags,
            );
            let ctrl = WgcCaptureHandler::start_free_threaded(settings).map_err(|e| {
                if let Ok(mut guard) = shared.encoder.lock() {
                    let _ = guard.take();
                }
                format!("Failed to start window capture: {e}")
            })?;
            (width, height, bitrate, ctrl)
        } else {
            let monitor = resolve_monitor(&config)?;
            let raw_w = monitor.width().unwrap_or(1920);
            let raw_h = monitor.height().unwrap_or(1080);
            let width = align_even_dimension(raw_w);
            let height = align_even_dimension(raw_h);
            let bitrate = config
                .bitrate
                .unwrap_or_else(|| compute_high_clarity_bitrate(width, height, fps));

            let enc_cfg = EncoderConfig {
                width,
                height,
                fps,
                bitrate,
                codec,
                audio_enabled,
                audio_sample_rate: AUDIO_SAMPLE_RATE,
                audio_channels: AUDIO_CHANNELS,
                audio_bits_per_sample: AUDIO_BITS_PER_SAMPLE,
                audio_bitrate: 192_000,
            };
            let enc_path = output_path.clone();
            let encoder = thread::Builder::new()
                .name("encoder-init".to_string())
                .spawn(move || TimedVideoEncoder::new(enc_cfg, &enc_path))
                .map_err(|e| format!("Failed to spawn encoder init thread: {e}"))?
                .join()
                .map_err(|_| "Encoder init thread panicked".to_string())??;
            if let Ok(mut guard) = shared.encoder.lock() {
                *guard = Some(encoder);
            }

            let flags = HandlerFlags {
                shared: Arc::clone(&shared),
            };
            let settings = Settings::new(
                monitor,
                cursor_setting,
                DrawBorderSettings::WithoutBorder,
                SecondaryWindowSettings::Default,
                min_interval,
                DirtyRegionSettings::Default,
                ColorFormat::Bgra8,
                flags,
            );
            let ctrl = WgcCaptureHandler::start_free_threaded(settings).map_err(|e| {
                if let Ok(mut guard) = shared.encoder.lock() {
                    let _ = guard.take();
                }
                format!("Failed to start monitor capture: {e}")
            })?;
            (width, height, bitrate, ctrl)
        };

        // 统一媒体时钟泵线程：
        // 1) 开启音频时，按有效录制时钟每 20ms 精确拉取/补静音 PCM，彻底解决静音期音频漂移
        // 2) 画面长时间静止时，每 200ms 复用末帧 Surface 补发心跳帧，防止视频轨截断
        // 3) 轻量无钩子轮询鼠标按键上升沿，替代 WH_MOUSE_LL 全局钩子，杜绝阻塞 CAD 等软件的消息队列
        let shared_pump = Arc::clone(&shared);
        let clock_pump_handle = Some(
            thread::Builder::new()
                .name("media-clock-pump".to_string())
                .spawn(move || {
                    let mut mixer_opt = audio_mixer;
                    let mut prev_left = false;
                    let mut prev_right = false;
                    let mut prev_middle = false;
                    while !shared_pump.stop_requested.load(Ordering::Relaxed) {
                        thread::sleep(Duration::from_millis(20));
                        if shared_pump.stop_requested.load(Ordering::Relaxed) {
                            break;
                        }

                        // 无钩子检测鼠标点击（仅在未暂停时上报）
                        let (left_down, right_down, middle_down) = unsafe {
                            (
                                GetAsyncKeyState(i32::from(VK_LBUTTON.0)) < 0,
                                GetAsyncKeyState(i32::from(VK_RBUTTON.0)) < 0,
                                GetAsyncKeyState(i32::from(VK_MBUTTON.0)) < 0,
                            )
                        };
                        if !shared_pump.paused.load(Ordering::Relaxed) {
                            if left_down && !prev_left {
                                crate::emit(&RecorderEvent::MouseClick { button: "left" });
                            }
                            if right_down && !prev_right {
                                crate::emit(&RecorderEvent::MouseClick { button: "right" });
                            }
                            if middle_down && !prev_middle {
                                crate::emit(&RecorderEvent::MouseClick { button: "middle" });
                            }
                        }
                        prev_left = left_down;
                        prev_right = right_down;
                        prev_middle = middle_down;

                        let (started, effective) = {
                            let Ok(clock) = shared_pump.clock.lock() else {
                                continue;
                            };
                            (clock.is_started(), clock.effective_duration())
                        };

                        if !started || shared_pump.paused.load(Ordering::Relaxed) {
                            if let Some(ref mixer) = mixer_opt {
                                mixer.discard_all();
                            }
                            continue;
                        }

                        // 1. 音频同步推送（静音自动补 0，严格对齐 effective 时钟）
                        if let Some(ref mixer) = mixer_opt {
                            let target_samples = duration_to_audio_samples(effective);
                            let sent = shared_pump.audio_samples_sent.load(Ordering::Relaxed);
                            if target_samples > sent {
                                let needed = (target_samples - sent) as usize;
                                let pcm = mixer.drain_exact_frames(needed);
                                let audio_pts = audio_samples_to_ticks(sent);
                                if let Ok(mut guard) = shared_pump.encoder.lock()
                                    && let Some(enc) = guard.as_mut()
                                    && enc.send_audio_pcm(pcm, audio_pts).is_ok()
                                {
                                    shared_pump
                                        .audio_samples_sent
                                        .store(sent + needed as u64, Ordering::Relaxed);
                                }
                            }
                        }

                        // 2. 视频静止画面心跳补帧
                        let effective_ticks = duration_to_ticks(effective);
                        if let Ok(mut guard) = shared_pump.encoder.lock()
                            && let Some(enc) = guard.as_mut()
                            && let Some(last_pts) = enc.last_video_pts_ticks()
                            && effective_ticks.saturating_sub(last_pts)
                                >= STATIC_FRAME_HEARTBEAT_TICKS
                            && let Ok(true) = enc.send_last_frame(effective_ticks)
                        {
                            shared_pump.frames.fetch_add(1, Ordering::Relaxed);
                        }
                    }

                    if let Some(ref mut mixer) = mixer_opt {
                        mixer.stop();
                    }
                })
                .map_err(|e| format!("Failed to spawn media clock pump thread: {e}"))?,
        );

        self.session = Some(ActiveSession {
            control,
            shared,
            clock_pump_handle,
            output_path: config.output_path.clone(),
            width,
            height,
        });

        Ok(RecorderEvent::Started {
            output_path: config.output_path,
            width,
            height,
            fps,
            bitrate,
        })
    }

    pub fn pause(&mut self) -> Result<(), String> {
        let session = self
            .session
            .as_mut()
            .ok_or_else(|| "No active recording session".to_string())?;
        if !session.shared.paused.swap(true, Ordering::Relaxed)
            && let Ok(mut clock) = session.shared.clock.lock()
        {
            clock.pause();
        }
        Ok(())
    }

    pub fn resume(&mut self) -> Result<(), String> {
        let session = self
            .session
            .as_mut()
            .ok_or_else(|| "No active recording session".to_string())?;
        if session.shared.paused.swap(false, Ordering::Relaxed)
            && let Ok(mut clock) = session.shared.clock.lock()
        {
            clock.resume();
        }
        Ok(())
    }

    pub fn stop(&mut self) -> Result<RecorderEvent, String> {
        let mut session = match self.session.take() {
            Some(s) => s,
            None => return Err("No active recording session".to_string()),
        };

        // 1. 冻结有效录制时钟并通知所有生产者线程退出
        let final_duration = session
            .shared
            .clock
            .lock()
            .map(|mut c| c.freeze_at_stop())
            .unwrap_or(Duration::ZERO);
        session.shared.stop_requested.store(true, Ordering::Relaxed);

        if let Some(handle) = session.clock_pump_handle.take() {
            let _ = handle.join();
        }

        if let Err(e) = session.control.stop() {
            eprintln!("[RecorderWin] CaptureControl::stop warning: {e}");
        }

        // 2. 所有生产者线程已安全退出，补齐尾音与尾帧后完成 MP4 flush 与写尾
        let final_ticks = duration_to_ticks(final_duration);
        if let Ok(mut guard) = session.shared.encoder.lock()
            && let Some(mut enc) = guard.take()
        {
            if session.shared.audio_enabled {
                let target_samples = duration_to_audio_samples(final_duration);
                let sent = session.shared.audio_samples_sent.load(Ordering::Relaxed);
                if target_samples > sent {
                    let needed = (target_samples - sent) as usize;
                    let silence = vec![0u8; needed.saturating_mul(AUDIO_BLOCK_ALIGN)];
                    let _ = enc.send_audio_pcm(silence, audio_samples_to_ticks(sent));
                }
            }

            if let Some(last_pts) = enc.last_video_pts_ticks()
                && final_ticks > last_pts + 10_000
                && let Ok(true) = enc.send_last_frame(final_ticks)
            {
                session.shared.frames.fetch_add(1, Ordering::Relaxed);
            }

            if let Err(e) = enc.finish() {
                return Err(format!("Failed to finalize MP4 encoder: {e}"));
            }
        }

        let frames = session.shared.frames.load(Ordering::Relaxed);

        Ok(RecorderEvent::Stopped {
            output_path: session.output_path,
            width: session.width,
            height: session.height,
            duration_ms: final_duration.as_millis() as u64,
            frames,
        })
    }
}

fn parse_window_hwnd(source_id: &str) -> Option<isize> {
    let mut parts = source_id.split(':');
    if parts.next()? != "window" {
        return None;
    }
    parts.next()?.parse::<isize>().ok()
}

fn resolve_window(config: &StartConfig) -> Option<Window> {
    if let Some(hwnd) = parse_window_hwnd(&config.source_id) {
        let win = Window::from_raw_hwnd(hwnd as *mut c_void);
        if win.is_valid() {
            return Some(win);
        }
    }
    if config.source_id.starts_with("window:") && !config.source_name.is_empty() {
        if let Ok(win) = Window::from_name(&config.source_name) {
            return Some(win);
        }
        if let Ok(win) = Window::from_contains_name(&config.source_name) {
            return Some(win);
        }
    }
    None
}

fn resolve_monitor(config: &StartConfig) -> Result<Monitor, String> {
    if config.monitor_index >= 1
        && let Ok(m) = Monitor::from_index(config.monitor_index)
    {
        return Ok(m);
    }

    if let Some(idx_str) = config.source_id.strip_prefix("screen:")
        && let Some(first) = idx_str.split(':').next()
        && let Ok(zero_based) = first.parse::<usize>()
        && let Ok(m) = Monitor::from_index(zero_based + 1)
    {
        return Ok(m);
    }

    Monitor::primary().map_err(|e| format!("Failed to locate primary monitor: {e}"))
}
