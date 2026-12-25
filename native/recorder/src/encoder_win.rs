#![cfg(target_os = "windows")]

use std::fs::{self, File};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use windows::Foundation::{TimeSpan, TypedEventHandler};
use windows::Graphics::DirectX::Direct3D11::IDirect3DSurface;
use windows::Media::Core::{
    AudioStreamDescriptor, MediaStreamSample, MediaStreamSource,
    MediaStreamSourceSampleRequestedEventArgs, MediaStreamSourceStartingEventArgs,
    VideoStreamDescriptor,
};
use windows::Media::MediaProperties::{
    AudioEncodingProperties, ContainerEncodingProperties, MediaEncodingProfile,
    MediaEncodingSubtypes, VideoEncodingProperties,
};
use windows::Media::Transcoding::MediaTranscoder;
use windows::Security::Cryptography::CryptographicBuffer;
use windows::Storage::{FileAccessMode, StorageFile};
use windows::System::Threading::{ThreadPool, WorkItemHandler, WorkItemOptions, WorkItemPriority};
use windows::Win32::Graphics::Direct3D11::{
    D3D11_BIND_RENDER_TARGET, D3D11_BIND_SHADER_RESOURCE, D3D11_BOX, D3D11_TEXTURE2D_DESC,
    D3D11_USAGE_DEFAULT, ID3D11Device, ID3D11Texture2D,
};
use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT, DXGI_SAMPLE_DESC};
use windows::Win32::Graphics::Dxgi::IDXGISurface;
use windows::Win32::System::WinRT::Direct3D11::CreateDirect3D11SurfaceFromDXGISurface;
use windows::core::{HSTRING, Interface};
use windows_capture::frame::Frame;

/// 将 WinRT/D3D11 接口标记为跨线程可发送（由外部同步保证线程安全）
#[derive(Clone)]
struct SendSurface(IDirect3DSurface);
unsafe impl Send for SendSurface {}
unsafe impl Sync for SendSurface {}

/// 预分配 GPU 纹理池槽位（避免每帧 CreateTexture2D 冲击驱动与 CAD 渲染队列）
struct PooledSurface {
    texture: ID3D11Texture2D,
    surface: SendSurface,
}
unsafe impl Send for PooledSurface {}

/// 预分配 GPU 纹理环形池大小（远大于待编码队列上限，防止覆写编码器在途帧）
const TEXTURE_POOL_SIZE: usize = 16;

/// 视频待编码队列最大缓冲帧数（6 帧 ≈ 100ms @ 60fps），控制显存峰值防止压垮 CAD 硬件加速上下文
const MAX_PENDING_VIDEO_FRAMES: usize = 6;

#[derive(Clone, Copy)]
pub enum VideoCodec {
    H264,
    Hevc,
}

pub struct EncoderConfig {
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub bitrate: u32,
    pub codec: VideoCodec,
    pub audio_enabled: bool,
    pub audio_sample_rate: u32,
    pub audio_channels: u32,
    pub audio_bits_per_sample: u32,
    pub audio_bitrate: u32,
}

type VideoPacket = Option<(SendSurface, i64)>;
type AudioPacket = Option<(Vec<u8>, i64)>;

/// Windows 硬件加速 MP4 编码器：
/// - 由调用方显式提供每帧 PTS（100ns ticks），彻底支持暂停扣除与音画统一时钟
/// - 使用预分配 GPU 纹理环形池（零每帧显存分配），缓存末帧支持静止心跳与尾帧补齐
/// - 有界帧队列背压保护：编码器瞬时繁忙时跳过中间帧，避免显存泄漏或画面积压错位
/// - 无音频模式仅注册视频流，不生成 0 帧空 AAC 轨道
pub struct TimedVideoEncoder {
    frame_sender: mpsc::SyncSender<VideoPacket>,
    audio_sender: Option<mpsc::Sender<AudioPacket>>,
    sample_requested_token: i64,
    starting_token: i64,
    media_stream_source: MediaStreamSource,
    transcode_thread: Option<JoinHandle<Result<(), String>>>,
    error_notify: Arc<AtomicBool>,
    stop_notify: Arc<AtomicBool>,
    target_width: u32,
    target_height: u32,
    texture_pool: Vec<PooledSurface>,
    texture_pool_format: Option<i32>,
    texture_pool_cursor: usize,
    last_surface_slot: Option<usize>,
    last_surface: Option<SendSurface>,
    last_video_pts_ticks: Option<i64>,
    dropped_frames: u64,
    pulled_frames: Arc<AtomicU64>,
    audio_enabled: bool,
}

impl TimedVideoEncoder {
    pub fn new<P: AsRef<Path>>(config: EncoderConfig, path: P) -> Result<Self, String> {
        let profile =
            MediaEncodingProfile::new().map_err(|e| format!("MediaEncodingProfile: {e}"))?;

        // 视频输出编码配置
        let video_out = VideoEncodingProperties::new()
            .map_err(|e| format!("VideoEncodingProperties::new: {e}"))?;
        let subtype = match config.codec {
            VideoCodec::H264 => MediaEncodingSubtypes::H264(),
            VideoCodec::Hevc => MediaEncodingSubtypes::Hevc(),
        }
        .map_err(|e| format!("Video subtype: {e}"))?;
        video_out
            .SetSubtype(&subtype)
            .map_err(|e| format!("SetSubtype: {e}"))?;
        video_out
            .SetWidth(config.width)
            .map_err(|e| format!("SetWidth: {e}"))?;
        video_out
            .SetHeight(config.height)
            .map_err(|e| format!("SetHeight: {e}"))?;
        video_out
            .SetBitrate(config.bitrate)
            .map_err(|e| format!("SetBitrate: {e}"))?;
        let fr = video_out
            .FrameRate()
            .map_err(|e| format!("FrameRate: {e}"))?;
        fr.SetNumerator(config.fps)
            .map_err(|e| format!("SetNumerator: {e}"))?;
        fr.SetDenominator(1)
            .map_err(|e| format!("SetDenominator: {e}"))?;
        let par = video_out
            .PixelAspectRatio()
            .map_err(|e| format!("PixelAspectRatio: {e}"))?;
        par.SetNumerator(1).map_err(|e| format!("PAR num: {e}"))?;
        par.SetDenominator(1).map_err(|e| format!("PAR den: {e}"))?;
        profile
            .SetVideo(&video_out)
            .map_err(|e| format!("SetVideo: {e}"))?;

        // 容器配置 (MP4)
        let container = ContainerEncodingProperties::new()
            .map_err(|e| format!("ContainerEncodingProperties: {e}"))?;
        container
            .SetSubtype(&MediaEncodingSubtypes::Mpeg4().map_err(|e| format!("Mpeg4: {e}"))?)
            .map_err(|e| format!("Container SetSubtype: {e}"))?;
        profile
            .SetContainer(&container)
            .map_err(|e| format!("SetContainer: {e}"))?;

        // 输入视频流描述符（BGRA8）
        let video_in = VideoEncodingProperties::CreateUncompressed(
            &MediaEncodingSubtypes::Bgra8().map_err(|e| format!("Bgra8: {e}"))?,
            config.width,
            config.height,
        )
        .map_err(|e| format!("CreateUncompressed: {e}"))?;
        let video_desc = VideoStreamDescriptor::Create(&video_in)
            .map_err(|e| format!("VideoStreamDescriptor: {e}"))?;

        let (frame_sender, frame_receiver_raw) =
            mpsc::sync_channel::<VideoPacket>(MAX_PENDING_VIDEO_FRAMES);
        let frame_receiver = Arc::new(Mutex::new(frame_receiver_raw));

        let (media_stream_source, audio_sender, audio_receiver_opt, audio_block_align) =
            if config.audio_enabled {
                let audio_out = AudioEncodingProperties::CreateAac(
                    config.audio_sample_rate,
                    config.audio_channels,
                    config.audio_bitrate,
                )
                .map_err(|e| format!("CreateAac: {e}"))?;
                audio_out
                    .SetBitsPerSample(config.audio_bits_per_sample)
                    .map_err(|e| format!("Audio SetBitsPerSample: {e}"))?;
                profile
                    .SetAudio(&audio_out)
                    .map_err(|e| format!("SetAudio: {e}"))?;

                let audio_in = AudioEncodingProperties::CreatePcm(
                    config.audio_sample_rate,
                    config.audio_channels,
                    config.audio_bits_per_sample,
                )
                .map_err(|e| format!("CreatePcm: {e}"))?;
                let audio_desc = AudioStreamDescriptor::Create(&audio_in)
                    .map_err(|e| format!("AudioStreamDescriptor: {e}"))?;

                let mss = MediaStreamSource::CreateFromDescriptors(&video_desc, &audio_desc)
                    .map_err(|e| format!("CreateFromDescriptors: {e}"))?;
                let (a_tx, a_rx) = mpsc::channel::<AudioPacket>();
                let block_align = (config.audio_bits_per_sample / 8) * config.audio_channels;
                (
                    mss,
                    Some(a_tx),
                    Some(Arc::new(Mutex::new(a_rx))),
                    block_align,
                )
            } else {
                let mss = MediaStreamSource::CreateFromDescriptor(&video_desc)
                    .map_err(|e| format!("CreateFromDescriptor: {e}"))?;
                (mss, None, None, 4)
            };

        media_stream_source
            .SetBufferTime(Duration::from_millis(250).into())
            .map_err(|e| format!("SetBufferTime: {e}"))?;

        let starting_token = media_stream_source
            .Starting(&TypedEventHandler::<
                MediaStreamSource,
                MediaStreamSourceStartingEventArgs,
            >::new(move |_, args| {
                if let Some(args) = args.as_ref() {
                    args.Request()?
                        .SetActualStartPosition(TimeSpan { Duration: 0 })?;
                }
                Ok(())
            }))
            .map_err(|e| format!("Starting handler: {e}"))?;

        let audio_sr = config.audio_sample_rate;
        let pulled_frames = Arc::new(AtomicU64::new(0));
        let pulled_frames_cb = Arc::clone(&pulled_frames);
        let stop_notify = Arc::new(AtomicBool::new(false));
        let stop_notify_cb = Arc::clone(&stop_notify);
        let sample_requested_token = media_stream_source
            .SampleRequested(&TypedEventHandler::<
                MediaStreamSource,
                MediaStreamSourceSampleRequestedEventArgs,
            >::new(move |_, args| {
                let Some(args) = args.as_ref() else {
                    return Ok(());
                };
                let request = args.Request()?;
                let is_audio = request
                    .StreamDescriptor()?
                    .cast::<AudioStreamDescriptor>()
                    .is_ok();
                let deferral = request.GetDeferral()?;

                if is_audio {
                    if let Some(ref a_rx) = audio_receiver_opt {
                        let req_clone = request;
                        let rx_clone = Arc::clone(a_rx);
                        let stop_clone = Arc::clone(&stop_notify_cb);
                        ThreadPool::RunWithPriorityAndOptionsAsync(
                            &WorkItemHandler::new(move |_| {
                                let pkt = loop {
                                    let recv_res = match rx_clone.lock() {
                                        Ok(g) => g.recv_timeout(Duration::from_millis(100)),
                                        Err(_) => break None,
                                    };
                                    match recv_res {
                                        Ok(p) => break p,
                                        Err(mpsc::RecvTimeoutError::Timeout) => {
                                            if stop_clone.load(Ordering::Relaxed) {
                                                break None;
                                            }
                                        }
                                        Err(mpsc::RecvTimeoutError::Disconnected) => break None,
                                    }
                                };
                                match pkt {
                                    Some((bytes, ts_ticks)) => {
                                        let buf = CryptographicBuffer::CreateFromByteArray(&bytes)?;
                                        let sample = MediaStreamSample::CreateFromBuffer(
                                            &buf,
                                            TimeSpan { Duration: ts_ticks },
                                        )?;
                                        let frames = (bytes.len() as u32) / audio_block_align;
                                        let dur_ticks =
                                            (frames as i64) * 10_000_000i64 / (audio_sr as i64);
                                        sample.SetDuration(TimeSpan {
                                            Duration: dur_ticks,
                                        })?;
                                        req_clone.SetSample(&sample)?;
                                    }
                                    None => {
                                        req_clone.SetSample(None)?;
                                    }
                                }
                                deferral.Complete()?;
                                Ok(())
                            }),
                            WorkItemPriority::Normal,
                            WorkItemOptions::None,
                        )?;
                    } else {
                        request.SetSample(None)?;
                        deferral.Complete()?;
                    }
                } else {
                    let req_clone = request;
                    let rx_clone = Arc::clone(&frame_receiver);
                    let pulled_clone = Arc::clone(&pulled_frames_cb);
                    let stop_clone = Arc::clone(&stop_notify_cb);
                    ThreadPool::RunWithPriorityAndOptionsAsync(
                        &WorkItemHandler::new(move |_| {
                            let pkt = loop {
                                let recv_res = match rx_clone.lock() {
                                    Ok(g) => g.recv_timeout(Duration::from_millis(100)),
                                    Err(_) => break None,
                                };
                                match recv_res {
                                    Ok(p) => break p,
                                    Err(mpsc::RecvTimeoutError::Timeout) => {
                                        if stop_clone.load(Ordering::Relaxed) {
                                            break None;
                                        }
                                    }
                                    Err(mpsc::RecvTimeoutError::Disconnected) => break None,
                                }
                            };
                            match pkt {
                                Some((surface, ts_ticks)) => {
                                    let sample = MediaStreamSample::CreateFromDirect3D11Surface(
                                        &surface.0,
                                        TimeSpan { Duration: ts_ticks },
                                    )?;
                                    pulled_clone.fetch_add(1, Ordering::Relaxed);
                                    req_clone.SetSample(&sample)?;
                                }
                                None => {
                                    req_clone.SetSample(None)?;
                                }
                            }
                            deferral.Complete()?;
                            Ok(())
                        }),
                        WorkItemPriority::Normal,
                        WorkItemOptions::None,
                    )?;
                }

                Ok(())
            }))
            .map_err(|e| format!("SampleRequested handler: {e}"))?;

        let transcoder = MediaTranscoder::new().map_err(|e| format!("MediaTranscoder: {e}"))?;
        transcoder
            .SetHardwareAccelerationEnabled(true)
            .map_err(|e| format!("SetHardwareAccelerationEnabled: {e}"))?;

        let path = path.as_ref();
        File::create(path).map_err(|e| format!("File::create: {e}"))?;
        let canonical = fs::canonicalize(path).map_err(|e| format!("canonicalize: {e}"))?;
        let raw_str = canonical.to_string_lossy();
        let clean_path = raw_str.strip_prefix(r"\\?\").unwrap_or(&raw_str);
        let hpath = HSTRING::from(clean_path);

        let file = StorageFile::GetFileFromPathAsync(&hpath)
            .map_err(|e| format!("GetFileFromPathAsync: {e}"))?
            .join()
            .map_err(|e| format!("GetFileFromPathAsync join: {e}"))?;
        let output_stream = file
            .OpenAsync(FileAccessMode::ReadWrite)
            .map_err(|e| format!("OpenAsync: {e}"))?
            .join()
            .map_err(|e| format!("OpenAsync join: {e}"))?;

        let transcode_op = transcoder
            .PrepareMediaStreamSourceTranscodeAsync(&media_stream_source, &output_stream, &profile)
            .map_err(|e| format!("PrepareMediaStreamSourceTranscodeAsync: {e}"))?
            .join()
            .map_err(|e| format!("Prepare transcode join: {e}"))?;

        let error_notify = Arc::new(AtomicBool::new(false));
        let err_clone = Arc::clone(&error_notify);
        let transcode_thread = thread::Builder::new()
            .name("mp4-transcoder".to_string())
            .spawn(move || -> Result<(), String> {
                let res = transcode_op
                    .TranscodeAsync()
                    .map_err(|e| format!("TranscodeAsync: {e}"))
                    .and_then(|op| op.join().map_err(|e| format!("TranscodeAsync join: {e}")));
                if res.is_err() {
                    err_clone.store(true, Ordering::Relaxed);
                }
                drop(transcoder);
                res
            })
            .map_err(|e| format!("Failed to spawn transcoder thread: {e}"))?;

        Ok(Self {
            frame_sender,
            audio_sender,
            sample_requested_token,
            starting_token,
            media_stream_source,
            transcode_thread: Some(transcode_thread),
            error_notify,
            stop_notify,
            target_width: config.width,
            target_height: config.height,
            texture_pool: Vec::with_capacity(TEXTURE_POOL_SIZE),
            texture_pool_format: None,
            texture_pool_cursor: 0,
            last_surface_slot: None,
            last_surface: None,
            last_video_pts_ticks: None,
            dropped_frames: 0,
            pulled_frames,
            audio_enabled: config.audio_enabled,
        })
    }

    fn ensure_texture_pool(&mut self, device: &ID3D11Device, format: i32) -> Result<(), String> {
        if !self.texture_pool.is_empty() && self.texture_pool_format == Some(format) {
            return Ok(());
        }

        self.texture_pool.clear();
        self.texture_pool_cursor = 0;
        self.last_surface_slot = None;

        let desc = D3D11_TEXTURE2D_DESC {
            Width: self.target_width,
            Height: self.target_height,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT(format),
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: (D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0) as u32,
            CPUAccessFlags: 0,
            MiscFlags: 0,
        };

        for _ in 0..TEXTURE_POOL_SIZE {
            let mut texture = None;
            unsafe {
                device
                    .CreateTexture2D(&desc, None, Some(&mut texture))
                    .map_err(|e| format!("CreateTexture2D: {e}"))?;
            }
            let texture = texture.ok_or_else(|| "CreateTexture2D returned None".to_string())?;
            let dxgi_surface: IDXGISurface = texture
                .cast()
                .map_err(|e| format!("Cast IDXGISurface: {e}"))?;
            let inspectable = unsafe {
                CreateDirect3D11SurfaceFromDXGISurface(&dxgi_surface)
                    .map_err(|e| format!("CreateDirect3D11SurfaceFromDXGISurface: {e}"))?
            };
            let surface: IDirect3DSurface = inspectable
                .cast()
                .map_err(|e| format!("Cast IDirect3DSurface: {e}"))?;
            self.texture_pool.push(PooledSurface {
                texture,
                surface: SendSurface(surface),
            });
        }

        self.texture_pool_format = Some(format);
        Ok(())
    }

    fn copy_frame_to_owned_surface(
        &mut self,
        frame: &Frame,
    ) -> Result<(SendSurface, usize), String> {
        let device: &ID3D11Device = frame.device();
        let format = frame.color_format() as i32;
        self.ensure_texture_pool(device, format)?;

        let mut slot = self.texture_pool_cursor;
        if self.last_surface_slot == Some(slot) {
            slot = (slot + 1) % self.texture_pool.len();
        }
        self.texture_pool_cursor = (slot + 1) % self.texture_pool.len();

        let pooled = &self.texture_pool[slot];
        let context = frame.device_context();

        if frame.width() < self.target_width || frame.height() < self.target_height {
            let mut rtv = None;
            unsafe {
                if device
                    .CreateRenderTargetView(&pooled.texture, None, Some(&mut rtv))
                    .is_ok()
                    && let Some(rtv) = rtv
                {
                    let black = [0.0f32, 0.0, 0.0, 1.0];
                    context.ClearRenderTargetView(&rtv, &black);
                }
            }
        }

        let copy_w = self.target_width.min(frame.width());
        let copy_h = self.target_height.min(frame.height());
        if copy_w > 0 && copy_h > 0 {
            let src_box = D3D11_BOX {
                left: 0,
                top: 0,
                front: 0,
                right: copy_w,
                bottom: copy_h,
                back: 1,
            };
            unsafe {
                context.CopySubresourceRegion(
                    &pooled.texture,
                    0,
                    0,
                    0,
                    0,
                    frame.as_raw_texture(),
                    0,
                    Some(&src_box),
                );
                // 单次 Flush 确保跨设备可见，避免重复 Flush 冲击 CAD 渲染队列
                context.Flush();
            }
        }

        Ok((pooled.surface.clone(), slot))
    }

    pub fn last_video_pts_ticks(&self) -> Option<i64> {
        self.last_video_pts_ticks
    }

    /// 发送一帧视频（显式指定 100ns 单位的 PTS）
    pub fn send_video_frame(&mut self, frame: &Frame, pts_ticks: i64) -> Result<bool, String> {
        let pts = match self.last_video_pts_ticks {
            Some(prev) if pts_ticks <= prev => prev + 1,
            _ => pts_ticks.max(0),
        };
        let (owned_surface, slot) = self.copy_frame_to_owned_surface(frame)?;
        self.last_surface = Some(owned_surface.clone());
        self.last_surface_slot = Some(slot);

        let enqueued = match self.frame_sender.try_send(Some((owned_surface, pts))) {
            Ok(()) => {
                self.last_video_pts_ticks = Some(pts);
                true
            }
            Err(mpsc::TrySendError::Full(_)) => {
                // 编码器瞬时繁忙：跳过该中间帧以保持实时时间轴与低显存占用
                self.dropped_frames += 1;
                false
            }
            Err(mpsc::TrySendError::Disconnected(_)) => {
                return Err("frame_sender disconnected".to_string());
            }
        };

        self.check_transcode_error()?;
        Ok(enqueued)
    }

    /// 复用最后一帧的 GPU Surface 补发心跳帧或尾帧（零拷贝）
    pub fn send_last_frame(&mut self, pts_ticks: i64) -> Result<bool, String> {
        let Some(ref surface) = self.last_surface else {
            return Ok(false);
        };
        if let Some(prev) = self.last_video_pts_ticks
            && pts_ticks <= prev
        {
            return Ok(false);
        }
        let pts = pts_ticks.max(0);
        match self.frame_sender.try_send(Some((surface.clone(), pts))) {
            Ok(()) => {
                self.last_video_pts_ticks = Some(pts);
                self.check_transcode_error()?;
                Ok(true)
            }
            Err(mpsc::TrySendError::Full(_)) => Ok(false),
            Err(mpsc::TrySendError::Disconnected(_)) => {
                Err("frame_sender heartbeat disconnected".to_string())
            }
        }
    }

    /// 发送一段音频 PCM（显式指定 100ns 单位的 PTS）
    pub fn send_audio_pcm(&mut self, pcm: Vec<u8>, pts_ticks: i64) -> Result<(), String> {
        if !self.audio_enabled || pcm.is_empty() {
            return Ok(());
        }
        if let Some(ref tx) = self.audio_sender {
            tx.send(Some((pcm, pts_ticks.max(0))))
                .map_err(|e| format!("audio_sender send failed: {e}"))?;
        }
        self.check_transcode_error()
    }

    fn check_transcode_error(&mut self) -> Result<(), String> {
        if self.error_notify.load(Ordering::Relaxed)
            && let Some(t) = self.transcode_thread.take()
        {
            return t
                .join()
                .map_err(|_| "Transcode thread panicked".to_string())?;
        }
        Ok(())
    }

    pub fn finish(mut self) -> Result<(), String> {
        // 切勿对有界 SyncSender 调用阻塞 send(None)：若视频队列已满且混流器正等待音频 EOS，会形成死锁。
        // 直接通知停止并关闭音视频两个发送端：接收端会自动消费完队列中剩余全部帧后立即返回 EOS。
        self.stop_notify.store(true, Ordering::Relaxed);
        let _ = self.frame_sender.try_send(None);
        if let Some(ref tx) = self.audio_sender {
            let _ = tx.send(None);
        }

        let (dummy_v, _) = mpsc::sync_channel(1);
        let old_v = std::mem::replace(&mut self.frame_sender, dummy_v);
        drop(old_v);
        drop(self.audio_sender.take());

        if let Some(t) = self.transcode_thread.take() {
            t.join()
                .map_err(|_| "Transcode thread panicked".to_string())??;
        }

        let _ = self.media_stream_source.RemoveStarting(self.starting_token);
        let _ = self
            .media_stream_source
            .RemoveSampleRequested(self.sample_requested_token);
        if self.dropped_frames > 0 {
            eprintln!(
                "[TimedVideoEncoder] finish: pulled={} dropped={}",
                self.pulled_frames.load(Ordering::Relaxed),
                self.dropped_frames
            );
        }
        Ok(())
    }
}

impl Drop for TimedVideoEncoder {
    fn drop(&mut self) {
        self.stop_notify.store(true, Ordering::Relaxed);
        let _ = self.frame_sender.try_send(None);
        if let Some(ref tx) = self.audio_sender {
            let _ = tx.send(None);
        }
        let (dummy_v, _) = mpsc::sync_channel(1);
        let old_v = std::mem::replace(&mut self.frame_sender, dummy_v);
        drop(old_v);
        drop(self.audio_sender.take());

        if let Some(t) = self.transcode_thread.take() {
            let _ = t.join();
        }
        let _ = self.media_stream_source.RemoveStarting(self.starting_token);
        let _ = self
            .media_stream_source
            .RemoveSampleRequested(self.sample_requested_token);
    }
}

#[allow(clippy::non_send_fields_in_send_ty)]
unsafe impl Send for TimedVideoEncoder {}
