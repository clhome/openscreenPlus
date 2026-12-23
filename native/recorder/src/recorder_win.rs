#![cfg(target_os = "windows")]

use std::ffi::c_void;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use windows_capture::capture::{CaptureControl, Context, GraphicsCaptureApiHandler};
use windows_capture::encoder::{
    AudioSettingsBuilder, ContainerSettingsBuilder, VideoEncoder, VideoSettingsBuilder,
    VideoSettingsSubType,
};
use windows_capture::frame::Frame;
use windows_capture::graphics_capture_api::InternalCaptureControl;
use windows_capture::monitor::Monitor;
use windows_capture::settings::{
    ColorFormat, CursorCaptureSettings, DirtyRegionSettings, DrawBorderSettings,
    MinimumUpdateIntervalSettings, SecondaryWindowSettings, Settings,
};
use windows_capture::window::Window;

use crate::audio_win::{
    AUDIO_BITS_PER_SAMPLE, AUDIO_CHANNELS, AUDIO_SAMPLE_RATE, AudioMixerCapture,
};
use crate::protocol::{
    MonitorInfo, RecorderEvent, StartConfig, align_even_dimension, compute_high_clarity_bitrate,
};

struct SharedState {
    paused: Arc<AtomicBool>,
    stop_requested: Arc<AtomicBool>,
    frames: AtomicU64,
    audio_enabled: bool,
    encoder: Arc<Mutex<Option<VideoEncoder>>>,
}

struct HandlerFlags {
    output_path: PathBuf,
    width: u32,
    height: u32,
    fps: u32,
    bitrate: u32,
    codec: VideoSettingsSubType,
    shared: Arc<SharedState>,
}

struct WgcCaptureHandler {
    shared: Arc<SharedState>,
}

impl GraphicsCaptureApiHandler for WgcCaptureHandler {
    type Flags = HandlerFlags;
    type Error = Box<dyn std::error::Error + Send + Sync>;

    fn new(ctx: Context<Self::Flags>) -> Result<Self, Self::Error> {
        let f = ctx.flags;
        let video_settings = VideoSettingsBuilder::new(f.width, f.height)
            .sub_type(f.codec)
            .bitrate(f.bitrate)
            .frame_rate(f.fps);

        let audio_settings = if f.shared.audio_enabled {
            AudioSettingsBuilder::new()
                .sample_rate(AUDIO_SAMPLE_RATE)
                .channel_count(AUDIO_CHANNELS)
                .bit_per_sample(AUDIO_BITS_PER_SAMPLE)
                .bitrate(192_000)
                .disabled(false)
        } else {
            AudioSettingsBuilder::default().disabled(true)
        };

        let encoder = VideoEncoder::new(
            video_settings,
            audio_settings,
            ContainerSettingsBuilder::default(),
            &f.output_path,
        )?;

        if let Ok(mut guard) = f.shared.encoder.lock() {
            *guard = Some(encoder);
        }

        Ok(Self { shared: f.shared })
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

        if let Ok(mut guard) = self.shared.encoder.lock()
            && let Some(enc) = guard.as_mut()
        {
            enc.send_frame(frame)?;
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
    audio_pump_handle: Option<JoinHandle<()>>,
    output_path: String,
    width: u32,
    height: u32,
    started_at: Instant,
    paused_total: Duration,
    pause_started_at: Option<Instant>,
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
            "hevc" | "h265" => VideoSettingsSubType::HEVC,
            _ => VideoSettingsSubType::H264,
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
            audio_enabled,
            encoder: Arc::clone(&encoder_arc),
        });

        let min_interval =
            MinimumUpdateIntervalSettings::Custom(Duration::from_secs_f64(1.0 / f64::from(fps)));

        let (width, height, bitrate, control) = if let Some(win) = resolve_window(&config) {
            let raw_w = win.width().unwrap_or(1920).max(64) as u32;
            let raw_h = win.height().unwrap_or(1080).max(64) as u32;
            let width = align_even_dimension(raw_w);
            let height = align_even_dimension(raw_h);
            let bitrate = config
                .bitrate
                .unwrap_or_else(|| compute_high_clarity_bitrate(width, height, fps));

            let flags = HandlerFlags {
                output_path: output_path.clone(),
                width,
                height,
                fps,
                bitrate,
                codec,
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
            let ctrl = WgcCaptureHandler::start_free_threaded(settings)
                .map_err(|e| format!("Failed to start window capture: {e}"))?;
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

            let flags = HandlerFlags {
                output_path: output_path.clone(),
                width,
                height,
                fps,
                bitrate,
                codec,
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
            let ctrl = WgcCaptureHandler::start_free_threaded(settings)
                .map_err(|e| format!("Failed to start monitor capture: {e}"))?;
            (width, height, bitrate, ctrl)
        };

        // 独立音频推送线程：与 WGC 画面刷新彻底解耦，确保画面完全静止时音频依然 100% 连续无断音
        let audio_pump_handle = if let Some(mut mixer) = audio_mixer {
            let enc_clone = Arc::clone(&encoder_arc);
            let stop_clone = Arc::clone(&stop_flag);
            let pause_clone = Arc::clone(&paused_flag);
            Some(
                thread::Builder::new()
                    .name("audio-encoder-pump".to_string())
                    .spawn(move || {
                        while !stop_clone.load(Ordering::Relaxed) {
                            thread::sleep(Duration::from_millis(20));
                            if stop_clone.load(Ordering::Relaxed) {
                                break;
                            }
                            if pause_clone.load(Ordering::Relaxed) {
                                let _ = mixer.drain_pcm();
                                continue;
                            }
                            let pcm = mixer.drain_pcm();
                            if !pcm.is_empty()
                                && let Ok(mut guard) = enc_clone.lock()
                                && let Some(enc) = guard.as_mut()
                            {
                                let _ = enc.send_audio_buffer(&pcm, 0);
                            }
                        }
                        mixer.stop();
                    })
                    .map_err(|e| format!("Failed to spawn audio pump thread: {e}"))?,
            )
        } else {
            None
        };

        self.session = Some(ActiveSession {
            control,
            shared,
            audio_pump_handle,
            output_path: config.output_path.clone(),
            width,
            height,
            started_at: Instant::now(),
            paused_total: Duration::ZERO,
            pause_started_at: None,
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
        if !session.shared.paused.swap(true, Ordering::Relaxed) {
            session.pause_started_at = Some(Instant::now());
        }
        Ok(())
    }

    pub fn resume(&mut self) -> Result<(), String> {
        let session = self
            .session
            .as_mut()
            .ok_or_else(|| "No active recording session".to_string())?;
        if session.shared.paused.swap(false, Ordering::Relaxed)
            && let Some(start) = session.pause_started_at.take()
        {
            session.paused_total += start.elapsed();
        }
        Ok(())
    }

    pub fn stop(&mut self) -> Result<RecorderEvent, String> {
        let mut session = match self.session.take() {
            Some(s) => s,
            None => return Err("No active recording session".to_string()),
        };

        if let Some(pause_start) = session.pause_started_at.take() {
            session.paused_total += pause_start.elapsed();
        }

        // 1. 发出停止信号，先优雅汇合独立音频推送线程与 WGC 采集线程
        session.shared.stop_requested.store(true, Ordering::Relaxed);
        let duration_ms = session
            .started_at
            .elapsed()
            .saturating_sub(session.paused_total)
            .as_millis() as u64;

        if let Some(handle) = session.audio_pump_handle.take() {
            let _ = handle.join();
        }

        if let Err(e) = session.control.stop() {
            eprintln!("[RecorderWin] CaptureControl::stop warning: {e}");
        }

        // 2. 所有生产者线程均已退出，安全取出编码器完成 MP4 flush 与写尾
        if let Ok(mut guard) = session.shared.encoder.lock()
            && let Some(enc) = guard.take()
            && let Err(e) = enc.finish()
        {
            return Err(format!("Failed to finalize MP4 encoder: {e}"));
        }

        let frames = session.shared.frames.load(Ordering::Relaxed);

        Ok(RecorderEvent::Stopped {
            output_path: session.output_path,
            width: session.width,
            height: session.height,
            duration_ms,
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
