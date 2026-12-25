use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "cmd", rename_all = "snake_case")]
pub enum RecorderCommand {
    Ping,
    ListMonitors,
    Start(StartConfig),
    Pause,
    Resume,
    Stop,
    Quit,
}

#[derive(Debug, Clone, Deserialize)]
pub struct StartConfig {
    pub output_path: String,
    /// Electron desktopCapturer source id, e.g. "screen:0:0" or "window:123456:0"
    pub source_id: String,
    #[serde(default)]
    pub source_name: String,
    /// 1-based monitor index fallback when recording a display
    #[serde(default = "default_monitor_index")]
    pub monitor_index: usize,
    #[serde(default = "default_fps")]
    pub fps: u32,
    /// "none" | "system" | "mic" | "both"
    #[serde(default = "default_audio_mode")]
    pub audio_mode: String,
    /// "h264" | "hevc"
    #[serde(default = "default_codec")]
    pub codec: String,
    #[serde(default = "default_true")]
    pub capture_cursor: bool,
    #[serde(default)]
    pub bitrate: Option<u32>,
}

const fn default_monitor_index() -> usize {
    1
}

const fn default_fps() -> u32 {
    60
}

fn default_audio_mode() -> String {
    "none".to_string()
}

fn default_codec() -> String {
    "h264".to_string()
}

const fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize)]
pub struct MonitorInfo {
    pub index: usize,
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub refresh_rate: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "event", rename_all = "snake_case")]
pub enum RecorderEvent {
    Ready {
        platform: &'static str,
    },
    Pong {
        platform: &'static str,
        capabilities: Vec<&'static str>,
    },
    Monitors {
        monitors: Vec<MonitorInfo>,
    },
    Started {
        output_path: String,
        width: u32,
        height: u32,
        fps: u32,
        bitrate: u32,
    },
    Paused,
    Resumed,
    Stopped {
        output_path: String,
        width: u32,
        height: u32,
        duration_ms: u64,
        frames: u64,
    },
    MouseClick {
        button: &'static str,
    },
    Error {
        message: String,
    },
}

/// 根据物理分辨率与帧率计算高清晰度（面向代码与 UI 文字）推荐码率
pub fn compute_high_clarity_bitrate(width: u32, height: u32, fps: u32) -> u32 {
    let pixels = u64::from(width) * u64::from(height);
    let high_fps = fps >= 50;

    if pixels >= 3840 * 2160 {
        if high_fps { 65_000_000 } else { 42_000_000 }
    } else if pixels >= 2560 * 1440 {
        if high_fps { 42_000_000 } else { 28_000_000 }
    } else {
        if high_fps { 26_000_000 } else { 18_000_000 }
    }
}

/// 确保编码宽高为偶数且不小于 64
pub fn align_even_dimension(dim: u32) -> u32 {
    let even = dim & !1;
    even.max(64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_bitrate_scaling() {
        assert_eq!(compute_high_clarity_bitrate(3840, 2160, 60), 65_000_000);
        assert_eq!(compute_high_clarity_bitrate(2560, 1440, 60), 42_000_000);
        assert_eq!(compute_high_clarity_bitrate(1920, 1080, 60), 26_000_000);
        assert_eq!(compute_high_clarity_bitrate(1920, 1080, 30), 18_000_000);
    }

    #[test]
    fn test_even_alignment() {
        assert_eq!(align_even_dimension(1921), 1920);
        assert_eq!(align_even_dimension(1080), 1080);
        assert_eq!(align_even_dimension(31), 64);
    }
}
