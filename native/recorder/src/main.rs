mod protocol;

#[cfg(target_os = "windows")]
mod audio_win;
#[cfg(target_os = "windows")]
mod encoder_win;
#[cfg(target_os = "windows")]
mod mouse_win;
#[cfg(target_os = "windows")]
mod recorder_win;

#[cfg(target_os = "macos")]
mod recorder_mac;

use std::io::{self, BufRead, Write};

use protocol::{RecorderCommand, RecorderEvent};

#[cfg(target_os = "windows")]
use recorder_win::NativeRecorder;

#[cfg(target_os = "macos")]
use recorder_mac::NativeRecorder;

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
struct NativeRecorder;

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
impl NativeRecorder {
    fn new() -> Self {
        Self
    }
    fn capabilities() -> Vec<&'static str> {
        vec![]
    }
    fn list_monitors(&self) -> Result<Vec<protocol::MonitorInfo>, String> {
        Ok(vec![])
    }
    fn start(&mut self, _config: protocol::StartConfig) -> Result<RecorderEvent, String> {
        Err("Native recorder is not implemented on this platform".to_string())
    }
    fn pause(&mut self) -> Result<(), String> {
        Err("No active session".to_string())
    }
    fn resume(&mut self) -> Result<(), String> {
        Err("No active session".to_string())
    }
    fn stop(&mut self) -> Result<RecorderEvent, String> {
        Err("No active session".to_string())
    }
}

pub(crate) fn emit(event: &RecorderEvent) {
    if let Ok(line) = serde_json::to_string(event) {
        let mut stdout = io::stdout().lock();
        let _ = writeln!(stdout, "{line}");
        let _ = stdout.flush();
    }
}

fn current_platform() -> &'static str {
    #[cfg(target_os = "windows")]
    {
        "windows"
    }
    #[cfg(target_os = "macos")]
    {
        "macos"
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        "linux"
    }
}

fn main() {
    // Windows 下第一时间开启 Per-Monitor V2 DPI 感知，确保采集与分辨率 100% 为物理像素
    #[cfg(target_os = "windows")]
    unsafe {
        use windows::Win32::UI::HiDpi::{
            DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetProcessDpiAwarenessContext,
        };
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }

    let mut recorder = NativeRecorder::new();
    emit(&RecorderEvent::Ready {
        platform: current_platform(),
    });

    let stdin = io::stdin();
    for line_result in stdin.lock().lines() {
        let line = match line_result {
            Ok(l) => l.trim().to_string(),
            Err(_) => break,
        };
        if line.is_empty() {
            continue;
        }

        let cmd: RecorderCommand = match serde_json::from_str(&line) {
            Ok(c) => c,
            Err(err) => {
                emit(&RecorderEvent::Error {
                    message: format!("Invalid command JSON: {err}"),
                });
                continue;
            }
        };

        match cmd {
            RecorderCommand::Ping => {
                emit(&RecorderEvent::Pong {
                    platform: current_platform(),
                    capabilities: NativeRecorder::capabilities(),
                });
            }
            RecorderCommand::ListMonitors => match recorder.list_monitors() {
                Ok(monitors) => emit(&RecorderEvent::Monitors { monitors }),
                Err(message) => emit(&RecorderEvent::Error { message }),
            },
            RecorderCommand::Start(config) => match recorder.start(config) {
                Ok(ev) => emit(&ev),
                Err(message) => emit(&RecorderEvent::Error { message }),
            },
            RecorderCommand::Pause => match recorder.pause() {
                Ok(()) => emit(&RecorderEvent::Paused),
                Err(message) => emit(&RecorderEvent::Error { message }),
            },
            RecorderCommand::Resume => match recorder.resume() {
                Ok(()) => emit(&RecorderEvent::Resumed),
                Err(message) => emit(&RecorderEvent::Error { message }),
            },
            RecorderCommand::Stop => match recorder.stop() {
                Ok(ev) => emit(&ev),
                Err(message) => emit(&RecorderEvent::Error { message }),
            },
            RecorderCommand::Quit => {
                let _ = recorder.stop();
                break;
            }
        }
    }
}
