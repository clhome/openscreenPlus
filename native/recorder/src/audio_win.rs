#![cfg(target_os = "windows")]

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};

use wasapi::{DeviceEnumerator, Direction, SampleType, StreamMode, WaveFormat, initialize_mta};

pub const AUDIO_SAMPLE_RATE: u32 = 48_000;
pub const AUDIO_CHANNELS: u32 = 2;
pub const AUDIO_BITS_PER_SAMPLE: u32 = 16;
const MAX_QUEUE_BYTES: usize = (AUDIO_SAMPLE_RATE as usize) * (AUDIO_CHANNELS as usize) * 2 * 2; // 最多缓存 2 秒

struct TrackCapture {
    queue: Arc<Mutex<VecDeque<u8>>>,
    stop_flag: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
}

impl TrackCapture {
    fn start(loopback: bool, paused_flag: Arc<AtomicBool>) -> Result<Self, String> {
        let queue = Arc::new(Mutex::new(VecDeque::<u8>::with_capacity(65_536)));
        let stop_flag = Arc::new(AtomicBool::new(false));

        let q_clone = Arc::clone(&queue);
        let stop_clone = Arc::clone(&stop_flag);
        let name = if loopback {
            "wasapi-loopback"
        } else {
            "wasapi-mic"
        };

        let (init_tx, init_rx) = std::sync::mpsc::channel::<Result<(), String>>();

        let handle = thread::Builder::new()
            .name(name.to_string())
            .spawn(move || {
                let res = capture_thread(loopback, q_clone, stop_clone, paused_flag, init_tx);
                if let Err(e) = res {
                    eprintln!("[AudioWin:{name}] capture stopped with error: {e}");
                }
            })
            .map_err(|e| format!("Failed to spawn audio thread {name}: {e}"))?;

        match init_rx.recv() {
            Ok(Ok(())) => Ok(Self {
                queue,
                stop_flag,
                handle: Some(handle),
            }),
            Ok(Err(e)) => {
                stop_flag.store(true, Ordering::Relaxed);
                let _ = handle.join();
                Err(e)
            }
            Err(_) => {
                stop_flag.store(true, Ordering::Relaxed);
                let _ = handle.join();
                Err(format!(
                    "Audio thread {name} exited unexpectedly during init"
                ))
            }
        }
    }

    fn stop(&mut self) {
        self.stop_flag.store(true, Ordering::Relaxed);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

impl Drop for TrackCapture {
    fn drop(&mut self) {
        self.stop();
    }
}

fn capture_thread(
    loopback: bool,
    queue: Arc<Mutex<VecDeque<u8>>>,
    stop_flag: Arc<AtomicBool>,
    paused_flag: Arc<AtomicBool>,
    init_tx: std::sync::mpsc::Sender<Result<(), String>>,
) -> Result<(), String> {
    let _ = initialize_mta();

    let enumerator = DeviceEnumerator::new().map_err(|e| format!("DeviceEnumerator: {e}"))?;
    let device_dir = if loopback {
        Direction::Render
    } else {
        Direction::Capture
    };
    let device = enumerator
        .get_default_device(device_dir)
        .map_err(|e| format!("get_default_device({loopback}): {e}"))?;

    let mut audio_client = device
        .get_iaudioclient()
        .map_err(|e| format!("get_iaudioclient: {e}"))?;

    let desired_format = WaveFormat::new(
        AUDIO_BITS_PER_SAMPLE as usize,
        AUDIO_BITS_PER_SAMPLE as usize,
        SampleType::Int,
        AUDIO_SAMPLE_RATE as usize,
        AUDIO_CHANNELS as usize,
        None,
    );

    let (_def_time, min_time) = audio_client
        .get_device_period()
        .map_err(|e| format!("get_device_period: {e}"))?;

    let mode = StreamMode::EventsShared {
        autoconvert: true,
        buffer_duration_hns: min_time.max(100_000), // >= 10ms
    };

    // WASAPI Loopback 需要从 Render 设备上以 Capture 方向初始化
    if let Err(e) = audio_client.initialize_client(&desired_format, Direction::Capture, mode, None)
    {
        let msg = format!("initialize_client(loopback={loopback}): {e}");
        let _ = init_tx.send(Err(msg.clone()));
        return Err(msg);
    }

    let h_event = audio_client
        .set_get_eventhandle()
        .map_err(|e| format!("set_get_eventhandle: {e}"))?;
    let capture_client = audio_client
        .get_audiocaptureclient()
        .map_err(|e| format!("get_audiocaptureclient: {e}"))?;

    audio_client
        .start_stream()
        .map_err(|e| format!("start_stream: {e}"))?;

    let _ = init_tx.send(Ok(()));

    let mut local_buf: VecDeque<u8> = VecDeque::with_capacity(16_384);
    while !stop_flag.load(Ordering::Relaxed) {
        // 等待音频事件（最多 50ms，避免阻塞退出）
        let _ = h_event.wait_for_event(50);
        if stop_flag.load(Ordering::Relaxed) {
            break;
        }

        local_buf.clear();
        if capture_client
            .read_from_device_to_deque(&mut local_buf)
            .is_ok()
            && !local_buf.is_empty()
            && !paused_flag.load(Ordering::Relaxed)
            && let Ok(mut q) = queue.lock()
        {
            if q.len() + local_buf.len() > MAX_QUEUE_BYTES {
                let drop_bytes = (q.len() + local_buf.len()).saturating_sub(MAX_QUEUE_BYTES);
                // 按 4 字节（stereo i16 帧）对齐丢弃旧数据，防止声道错位
                let aligned_drop = drop_bytes & !3;
                let actual = aligned_drop.min(q.len());
                q.drain(..actual);
            }
            q.extend(local_buf.iter().copied());
        }
    }

    let _ = audio_client.stop_stream();
    Ok(())
}

/// Windows WASAPI 多路音频采集与实时混音器（系统声 + 麦克风 -> 48kHz Stereo i16 PCM）
pub struct AudioMixerCapture {
    system_track: Option<TrackCapture>,
    mic_track: Option<TrackCapture>,
}

impl AudioMixerCapture {
    pub fn start(audio_mode: &str, paused_flag: Arc<AtomicBool>) -> Result<Option<Self>, String> {
        let want_system = matches!(audio_mode, "system" | "both");
        let want_mic = matches!(audio_mode, "mic" | "both");

        if !want_system && !want_mic {
            return Ok(None);
        }

        let system_track = if want_system {
            match TrackCapture::start(true, Arc::clone(&paused_flag)) {
                Ok(t) => Some(t),
                Err(e) => {
                    eprintln!("[AudioMixer] 系统音频 Loopback 初始化失败，将继续录制: {e}");
                    None
                }
            }
        } else {
            None
        };

        let mic_track = if want_mic {
            match TrackCapture::start(false, Arc::clone(&paused_flag)) {
                Ok(t) => Some(t),
                Err(e) => {
                    eprintln!("[AudioMixer] 麦克风采集初始化失败，将继续录制: {e}");
                    None
                }
            }
        } else {
            None
        };

        if system_track.is_none() && mic_track.is_none() {
            return Ok(None);
        }

        Ok(Some(Self {
            system_track,
            mic_track,
        }))
    }

    /// 拉取当前可用的混音 PCM（按 4 字节立体声帧对齐）
    pub fn drain_pcm(&self) -> Vec<u8> {
        let sys_bytes = self
            .system_track
            .as_ref()
            .map(drain_aligned)
            .unwrap_or_default();
        let mic_bytes = self
            .mic_track
            .as_ref()
            .map(drain_aligned)
            .unwrap_or_default();

        match (sys_bytes.is_empty(), mic_bytes.is_empty()) {
            (true, true) => Vec::new(),
            (false, true) => sys_bytes,
            (true, false) => mic_bytes,
            (false, false) => mix_i16_stereo(&sys_bytes, &mic_bytes),
        }
    }

    pub fn stop(&mut self) {
        if let Some(ref mut t) = self.system_track {
            t.stop();
        }
        if let Some(ref mut t) = self.mic_track {
            t.stop();
        }
    }
}

fn drain_aligned(track: &TrackCapture) -> Vec<u8> {
    if let Ok(mut q) = track.queue.lock() {
        let aligned_len = q.len() & !3;
        if aligned_len == 0 {
            return Vec::new();
        }
        q.drain(..aligned_len).collect()
    } else {
        Vec::new()
    }
}

fn mix_i16_stereo(a: &[u8], b: &[u8]) -> Vec<u8> {
    let len = a.len().max(b.len()) & !3;
    let mut out = vec![0u8; len];
    for i in (0..len).step_by(2) {
        let sa = if i + 1 < a.len() {
            i16::from_le_bytes([a[i], a[i + 1]]) as i32
        } else {
            0
        };
        let sb = if i + 1 < b.len() {
            i16::from_le_bytes([b[i], b[i + 1]]) as i32
        } else {
            0
        };
        let mixed = (sa + sb).clamp(i16::MIN as i32, i16::MAX as i32) as i16;
        let bytes = mixed.to_le_bytes();
        out[i] = bytes[0];
        out[i + 1] = bytes[1];
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_mix_i16_stereo_clamping() {
        let a = [0xFF, 0x7F, 0x00, 0x80]; // +32767, -32768
        let b = [0x10, 0x00, 0xF0, 0xFF]; // +16, -16
        let out = mix_i16_stereo(&a, &b);
        assert_eq!(i16::from_le_bytes([out[0], out[1]]), i16::MAX);
        assert_eq!(i16::from_le_bytes([out[2], out[3]]), i16::MIN);
    }
}
