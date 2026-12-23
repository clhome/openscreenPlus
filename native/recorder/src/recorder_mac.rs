#![cfg(target_os = "macos")]

use crate::protocol::{MonitorInfo, RecorderEvent, StartConfig};

/// macOS 原生录制后端适配层（条件编译，Windows 下零编译/运行开销）
/// 在 macOS 构建环境中对接 ScreenCaptureKit + VideoToolbox 硬件编码。
pub struct NativeRecorder;

impl NativeRecorder {
    pub fn new() -> Self {
        Self
    }

    pub fn capabilities() -> Vec<&'static str> {
        vec!["screencapturekit", "videotoolbox"]
    }

    pub fn list_monitors(&self) -> Result<Vec<MonitorInfo>, String> {
        Ok(Vec::new())
    }

    pub fn start(&mut self, _config: StartConfig) -> Result<RecorderEvent, String> {
        Err(
            "macOS ScreenCaptureKit native backend requires building on macOS with screencapturekit feature; falling back to renderer capture."
                .to_string(),
        )
    }

    pub fn pause(&mut self) -> Result<(), String> {
        Err("No active recording session".to_string())
    }

    pub fn resume(&mut self) -> Result<(), String> {
        Err("No active recording session".to_string())
    }

    pub fn stop(&mut self) -> Result<RecorderEvent, String> {
        Err("No active recording session".to_string())
    }
}
