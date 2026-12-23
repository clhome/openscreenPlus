#![cfg(target_os = "windows")]

use std::ffi::c_void;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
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
    stop_requested: AtomicBool,
    frames: AtomicU64,
    audio_enabled: bool,
    audio_mixer: Mutex<Option<AudioMixerCapture>>,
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
    encoder: Option<VideoEncoder>,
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

        Ok(Self {
            encoder: Some(encoder),
            shared: f.shared,
        })
    }

    fn on_frame_arrived(
        &mut self,
        frame: &mut Frame,
        capture_control: InternalCaptureControl,
    ) -> Result<(), Self::Error> {
        if self.shared.stop_requested.load(Ordering::Relaxed) {
            if let Some(enc) = self.encoder.take() {
                enc.finish()?;
            }
            capture_control.stop();
            return Ok(());
        }

        if self.shared.paused.load(Ordering::Relaxed) {
            return Ok(());
        }

        if let Some(enc) = self.encoder.as_mut() {
            enc.send_frame(frame)?;
            self.shared.frames.fetch_add(1, Ordering::Relaxed);

            if self.shared.audio_enabled
                && let Ok(guard) = self.shared.audio_mixer.lock()
                && let Some(mixer) = guard.as_ref()
            {
                let pcm = mixer.drain_pcm();
                if !pcm.is_empty() {
                    let _ = enc.send_audio_buffer(&pcm, 0);
                }
            }
        }

        Ok(())
    }

    fn on_closed(&mut self) -> Result<(), Self::Error> {
        if let Some(enc) = self.encoder.take() {
            enc.finish()?;
        }
        Ok(())
    }
}

struct ActiveSession {
    control: CaptureControl<WgcCaptureHandler, Box<dyn std::error::Error + Send + Sync>>,
    shared: Arc<SharedState>,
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
        let audio_mixer = AudioMixerCapture::start(&config.audio_mode, Arc::clone(&paused_flag))?;
        let audio_enabled = audio_mixer.is_some();

        let shared = Arc::new(SharedState {
            paused: paused_flag,
            stop_requested: AtomicBool::new(false),
            frames: AtomicU64::new(0),
            audio_enabled,
            audio_mixer: Mutex::new(audio_mixer),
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

        self.session = Some(ActiveSession {
            control,
            shared,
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

        // 先停止音频线程，再优雅通知 WGC 结束并 flush MP4 编码器
        if let Ok(mut guard) = session.shared.audio_mixer.lock()
            && let Some(ref mut mixer) = *guard
        {
            mixer.stop();
        }

        session.shared.stop_requested.store(true, Ordering::Relaxed);
        let duration_ms = session
            .started_at
            .elapsed()
            .saturating_sub(session.paused_total)
            .as_millis() as u64;

        // 显式调用 CaptureControl::stop，确保即使屏幕完全静止也能立刻触发 on_closed 完成 finish()
        if let Err(e) = session.control.stop() {
            eprintln!("[RecorderWin] CaptureControl::stop warning: {e}");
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

    // 尝试解析 Electron screen:X:0 里的 0-based 索引
    if let Some(idx_str) = config.source_id.strip_prefix("screen:")
        && let Some(first) = idx_str.split(':').next()
        && let Ok(zero_based) = first.parse::<usize>()
        && let Ok(m) = Monitor::from_index(zero_based + 1)
    {
        return Ok(m);
    }

    Monitor::primary().map_err(|e| format!("Failed to locate primary monitor: {e}"))
}
