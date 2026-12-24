import type { ExportConfig, ExportProgress, ExportResult, ExportStrategy } from './types';
import { VideoFileDecoder } from './videoDecoder';
import { FrameRenderer } from './frameRenderer';
import { VideoMuxer } from './muxer';
import { AudioExtractor } from './audioExtractor';
import { MP4Demuxer } from './mp4Demuxer';
import { recordExportSpeedSample } from './strategyEstimator';
import {
  ZOOM_DEPTH_SCALES,
  type ZoomRegion,
  type CropRegion,
  type TrimRegion,
  type AnnotationRegion,
} from '@/components/video-editor/types';

export interface VideoExporterConfig extends ExportConfig {
  videoUrl: string;
  wallpaper: string;
  zoomRegions: ZoomRegion[];
  trimRegions?: TrimRegion[];
  showShadow: boolean;
  shadowIntensity: number;
  showBlur: boolean;
  motionBlurEnabled?: boolean;
  borderRadius?: number;
  padding?: number;
  videoPadding?: number;
  cropRegion: CropRegion;
  annotationRegions?: AnnotationRegion[];
  previewWidth?: number;
  previewHeight?: number;
  exportStrategy?: ExportStrategy;
  zoomFadeInMs?: number;
  zoomFadeOutMs?: number;
  onProgress?: (progress: ExportProgress) => void;
}

const BT709_COLOR_SPACE: VideoColorSpaceInit = {
  primaries: 'bt709',
  transfer: 'bt709',
  matrix: 'bt709',
  fullRange: false,
};

export class VideoExporter {
  private config: VideoExporterConfig;
  private decoder: VideoFileDecoder | null = null;
  private renderer: FrameRenderer | null = null;
  private encoder: VideoEncoder | null = null;
  private muxer: VideoMuxer | null = null;
  private audioExtractor: AudioExtractor | null = null;
  private cancelled = false;
  private encodeQueue = 0;
  private readonly MAX_ENCODE_QUEUE = 32;
  private wakeEncodeSlot: (() => void) | null = null;
  private videoDescription: Uint8Array | undefined;
  private videoColorSpace: VideoColorSpaceInit | undefined;
  private muxingPromises: Promise<void>[] = [];
  private chunkCount = 0;
  private hasAudio = false;
  private videoElement: HTMLVideoElement | null = null;
  private audioChunks: { chunk: EncodedAudioChunk; meta?: EncodedAudioChunkMetadata }[] = [];
  private activeCodec = 'avc1.640033';

  constructor(config: VideoExporterConfig) {
    this.config = config;
  }

  private getEffectiveDuration(totalDuration: number): number {
    const trimRegions = this.config.trimRegions || [];
    const totalTrimDuration = trimRegions.reduce((sum, region) => {
      const start = Math.max(0, region.startMs);
      const end = Math.min(totalDuration * 1000, region.endMs);
      return end > start ? sum + (end - start) / 1000 : sum;
    }, 0);
    return Math.max(0, totalDuration - totalTrimDuration);
  }

  private computeKeptSegments(totalDuration: number): Array<{ start: number; end: number }> {
    const trimRegions = this.config.trimRegions || [];
    const sortedTrims = [...trimRegions].sort((a, b) => a.startMs - b.startMs);
    const segments: Array<{ start: number; end: number }> = [];

    let currentPosMs = 0;
    for (const trim of sortedTrims) {
      if (trim.startMs > currentPosMs) {
        segments.push({ start: currentPosMs / 1000, end: trim.startMs / 1000 });
      }
      currentPosMs = Math.max(currentPosMs, trim.endMs);
    }
    if (currentPosMs < totalDuration * 1000) {
      segments.push({ start: currentPosMs / 1000, end: totalDuration });
    }
    if (segments.length === 0 && sortedTrims.length === 0) {
      segments.push({ start: 0, end: totalDuration });
    }
    return segments;
  }

  /**
   * 仅当没有任何需要 GPU 特效合成的元素时（无 Zoom/标注/剪辑/裁剪/圆角/阴影/壁纸图/模糊），
   * 才允许走纯 FFmpeg 直通快速路径，确保视觉效果 100% 与编辑器一致。
   */
  private canUsePureFfmpegFastPath(): boolean {
    if (!window.electronAPI?.ffmpegExport) return false;
    const hasZoom = Boolean(this.config.zoomRegions && this.config.zoomRegions.length > 0);
    const hasAnnotations = Boolean(this.config.annotationRegions && this.config.annotationRegions.length > 0);
    const hasTrims = Boolean(this.config.trimRegions && this.config.trimRegions.length > 0);
    const hasBorderRadius = (this.config.borderRadius ?? 0) > 0;
    const hasShadow = this.config.showShadow && this.config.shadowIntensity > 0;
    const hasBlur = Boolean(this.config.showBlur);
    const hasCrop =
      this.config.cropRegion.x > 0.001 ||
      this.config.cropRegion.y > 0.001 ||
      this.config.cropRegion.width < 0.999 ||
      this.config.cropRegion.height < 0.999;
    const isSolidColorWallpaper = this.config.wallpaper.startsWith('#');

    return (
      !hasZoom &&
      !hasAnnotations &&
      !hasTrims &&
      !hasBorderRadius &&
      !hasShadow &&
      !hasBlur &&
      !hasCrop &&
      isSolidColorWallpaper
    );
  }

  async export(): Promise<ExportResult> {
    try {
      this.cleanup();
      this.cancelled = false;

      if (this.canUsePureFfmpegFastPath()) {
        return await this.exportFastPath();
      }

      // 1. 加载视频元信息与单 Pass GPU 帧渲染器
      this.decoder = new VideoFileDecoder();
      const videoInfo = await this.decoder.loadVideo(this.config.videoUrl);
      this.videoElement = this.decoder.getVideoElement();
      if (!this.videoElement) throw new Error('Video element not available');

      const segments = this.computeKeptSegments(videoInfo.duration);

      // 1.5 若用户选择 FFmpeg CPU 多线程极速方案且无文字/图形标注，走预烘焙镂空边框 + 原生 libx264 (+ 动态 zoompan) 极速路径
      const hasAnnotations = Boolean(this.config.annotationRegions && this.config.annotationRegions.length > 0);
      if (
        this.config.exportStrategy === 'ffmpeg_cpu' &&
        !hasAnnotations &&
        Boolean(window.electronAPI?.ffmpegExport)
      ) {
        return await this.exportWithFfmpegCpuOverlay(videoInfo, segments);
      }

      this.renderer = new FrameRenderer({
        width: this.config.width,
        height: this.config.height,
        wallpaper: this.config.wallpaper,
        zoomRegions: this.config.zoomRegions,
        showShadow: this.config.showShadow,
        shadowIntensity: this.config.shadowIntensity,
        showBlur: this.config.showBlur,
        motionBlurEnabled: this.config.motionBlurEnabled,
        borderRadius: this.config.borderRadius,
        padding: this.config.padding,
        cropRegion: this.config.cropRegion,
        videoWidth: videoInfo.width,
        videoHeight: videoInfo.height,
        annotationRegions: this.config.annotationRegions,
        previewWidth: this.config.previewWidth,
        previewHeight: this.config.previewHeight,
        sharpenEnabled: true,
        zoomFadeInMs: this.config.zoomFadeInMs,
        zoomFadeOutMs: this.config.zoomFadeOutMs,
      });
      await this.renderer.initialize();

      // 2. 优先走全硬件零拷贝 WebCodecs 管线（MP4Demuxer -> VideoDecoder -> GPU FrameRenderer -> VideoEncoder -> StreamMuxer）
      const isMp4Source = this.config.videoUrl.toLowerCase().includes('.mp4');
      if ('VideoDecoder' in window && 'VideoEncoder' in window && isMp4Source) {
        return await this.exportWithWebCodecsDemux(segments);
      }

      // 3. 非 MP4 源（例如历史 WebM 文件）：仍走 GPU FrameRenderer + WebCodecs VideoEncoder + StreamMuxer
      return await this.exportWithPlaybackWebCodecs(videoInfo.duration, segments);
    } catch (error) {
      console.error('[VideoExporter] Export error:', error);
      await this.muxer?.abort();
      return { success: false, error: String(error) };
    } finally {
      this.cleanup();
    }
  }

  /**
   * 极速 GPU 管线：MP4Demuxer -> 硬件 VideoDecoder -> 单 Pass WebGL FrameRenderer -> 硬件 VideoEncoder -> 流式写盘
   */
  private async exportWithWebCodecsDemux(
    segments: Array<{ start: number; end: number }>
  ): Promise<ExportResult> {
    const configFrameRate = this.config.frameRate;
    const totalDuration = segments.reduce((acc, seg) => acc + (seg.end - seg.start), 0);
    const totalFrames = Math.max(1, Math.ceil(totalDuration * configFrameRate));
    let processedFrames = 0;
    const startTimeMs = performance.now();

    await this.initializeEncoder();

    const hasTrims = Boolean(this.config.trimRegions && this.config.trimRegions.length > 0);
    // 无 Trim 时直接通过 MP4Demuxer 流式透传原生 AAC 音轨，避免全文件读入内存（消除 1GB+ 内存尖峰）
    const usePassthroughAudio = !hasTrims;
    let passthroughAudioConfig: {
      codec: string;
      sampleRate: number;
      numberOfChannels: number;
      description?: Uint8Array;
    } | null = null;
    const passthroughAudioChunks: EncodedAudioChunk[] = [];
    let muxerInitialized = false;

    const ensureMuxerReady = async (withAudio: boolean) => {
      if (muxerInitialized) return;
      muxerInitialized = true;
      this.hasAudio = withAudio;
      this.muxer = new VideoMuxer({ ...this.config, codec: this.activeCodec }, withAudio);
      await this.muxer.initialize();
    };

    if (!usePassthroughAudio) {
      this.audioExtractor = new AudioExtractor({
        videoUrl: this.config.videoUrl,
        trimRegions: this.config.trimRegions?.map((t) => ({ startMs: t.startMs, endMs: t.endMs })),
      });
      this.hasAudio = await this.audioExtractor.decode();
      await ensureMuxerReady(this.hasAudio);
      if (this.hasAudio) {
        this.audioChunks = await this.audioExtractor.getAllEncodedChunks();
      }
    }

    return await new Promise<ExportResult>((resolve, reject) => {
      let decoder: VideoDecoder | null = null;
      let isDecoderFlushed = false;
      const pendingFrames: VideoFrame[] = [];
      let wakePump: (() => void) | null = null;
      let wakeDecodeSlot: (() => void) | null = null;
      let firstFrameTimeUs: number | null = null;

      const notifyPump = () => {
        if (wakePump) {
          const fn = wakePump;
          wakePump = null;
          fn();
        }
      };

      const notifyDecodeSlot = () => {
        if (wakeDecodeSlot && ((decoder ? decoder.decodeQueueSize : 0) + pendingFrames.length) < 24) {
          const fn = wakeDecodeSlot;
          wakeDecodeSlot = null;
          fn();
        }
      };

      const finishExport = async () => {
        try {
          if (processedFrames === 0) {
            await this.muxer?.abort();
            reject(new Error('未能从源视频提取到有效视频帧，请重试或检查源文件'));
            return;
          }

          if (!muxerInitialized) {
            await ensureMuxerReady(passthroughAudioChunks.length > 0);
          }

          if (this.encoder && this.encoder.state === 'configured') {
            await this.encoder.flush();
            this.encoder.close();
          }

          if (usePassthroughAudio && passthroughAudioChunks.length > 0 && this.muxer) {
            const firstAudioMeta: EncodedAudioChunkMetadata | undefined = passthroughAudioConfig
              ? {
                  decoderConfig: {
                    codec: passthroughAudioConfig.codec,
                    sampleRate: passthroughAudioConfig.sampleRate,
                    numberOfChannels: passthroughAudioConfig.numberOfChannels,
                    description: passthroughAudioConfig.description,
                  },
                }
              : undefined;
            for (let i = 0; i < passthroughAudioChunks.length; i++) {
              await this.muxer.addAudioChunk(passthroughAudioChunks[i], i === 0 ? firstAudioMeta : undefined);
            }
            passthroughAudioChunks.length = 0;
          } else if (this.audioChunks.length > 0 && this.muxer) {
            for (const { chunk, meta } of this.audioChunks) {
              await this.muxer.addAudioChunk(chunk, meta);
            }
            this.audioChunks = [];
          }

          await Promise.all(this.muxingPromises);
          const muxResult = await this.muxer!.finalize();

          // 记录本机本次导出真实吞吐，持续校准预计耗时模型
          recordExportSpeedSample({
            strategy: this.config.exportStrategy ?? 'hybrid',
            processedFrames,
            elapsedSec: Math.max(0.1, (performance.now() - startTimeMs) / 1000),
            width: this.config.width,
            height: this.config.height,
          });

          this.config.onProgress?.({
            currentFrame: totalFrames,
            totalFrames,
            percentage: 100,
            estimatedTimeRemaining: 0,
          });

          resolve({
            success: true,
            blob: muxResult.blob,
            filePath: muxResult.filePath,
          });
        } catch (e) {
          await this.muxer?.abort();
          reject(e);
        }
      };

      const framePump = async () => {
        try {
          while (!this.cancelled) {
            if (pendingFrames.length === 0) {
              if (isDecoderFlushed) break;
              await new Promise<void>((r) => {
                wakePump = r;
              });
              continue;
            }

            const frame = pendingFrames.shift()!;
            // VFR 首帧时间戳归零对齐，防止首帧非 0 导致开头多补重复静止帧
            if (firstFrameTimeUs === null) {
              firstFrameTimeUs = frame.timestamp;
            }
            const frameTime = Math.max(0, (frame.timestamp - firstFrameTimeUs) / 1_000_000);

            if (!muxerInitialized) {
              await ensureMuxerReady(passthroughAudioConfig !== null);
            }

            let inSegment = false;
            let mappedTime = 0;
            let cumTime = 0;
            for (const seg of segments) {
              if (frameTime >= seg.start - 0.02 && frameTime <= seg.end + 0.02) {
                inSegment = true;
                mappedTime = cumTime + Math.max(0, frameTime - seg.start);
                break;
              }
              cumTime += seg.end - seg.start;
            }

            if (inSegment && this.renderer && this.encoder) {
              const expectedFrames = Math.floor(mappedTime * configFrameRate) + 1;
              const framesToPush = expectedFrames - processedFrames;

              if (framesToPush > 0) {
                try {
                  await this.renderer.renderFrame(frame, mappedTime * 1_000_000);
                  const canvas = this.renderer.getCanvas();
                  const keyFrameInterval = Math.max(30, configFrameRate * 2);

                  for (let i = 0; i < framesToPush; i++) {
                    while (this.encodeQueue >= this.MAX_ENCODE_QUEUE && !this.cancelled) {
                      await new Promise<void>((r) => {
                        this.wakeEncodeSlot = r;
                      });
                    }
                    if (this.cancelled) break;

                    const targetTs = Math.round((processedFrames * 1_000_000) / configFrameRate);
                    const frameDur = Math.round(1_000_000 / configFrameRate);
                    const exportFrame = new VideoFrame(canvas, {
                      timestamp: targetTs,
                      duration: frameDur,
                    });

                    this.encodeQueue++;
                    this.encoder.encode(exportFrame, {
                      keyFrame: processedFrames % keyFrameInterval === 0,
                    });
                    exportFrame.close();

                    processedFrames++;
                    this.chunkCount++;

                    if (this.config.onProgress && processedFrames % 10 === 0) {
                      const elapsedSec = Math.max(0.001, (performance.now() - startTimeMs) / 1000);
                      const fps = processedFrames / elapsedSec;
                      const remaining = Math.max(0, (totalFrames - processedFrames) / Math.max(1, fps));
                      this.config.onProgress({
                        currentFrame: processedFrames,
                        totalFrames,
                        percentage: Math.min(99, Math.round((processedFrames / totalFrames) * 100)),
                        estimatedTimeRemaining: Math.ceil(remaining),
                      });
                    }
                  }
                } catch (e) {
                  console.error('[VideoExporter] Frame render/encode error:', e);
                }
              }
            }
            frame.close();
            notifyDecodeSlot();
          }

          if (this.cancelled) {
            for (const f of pendingFrames) f.close();
            pendingFrames.length = 0;
            if (wakeDecodeSlot) {
              const fn = wakeDecodeSlot;
              wakeDecodeSlot = null;
              fn();
            }
            await this.muxer?.abort();
            resolve({ success: false, error: 'Export cancelled' });
            return;
          }

          await finishExport();
        } catch (err) {
          for (const f of pendingFrames) f.close();
          pendingFrames.length = 0;
          reject(err);
        }
      };

      void framePump();

      decoder = new VideoDecoder({
        output: (frame) => {
          if (this.cancelled) {
            frame.close();
            notifyPump();
            return;
          }
          pendingFrames.push(frame);
          notifyPump();
        },
        error: (e) => {
          console.error('[VideoExporter] VideoDecoder error:', e);
          reject(e);
        },
      });

      new MP4Demuxer(this.config.videoUrl, {
        onConfig: (config) => {
          if (decoder && decoder.state === 'unconfigured') {
            const strategy = this.config.exportStrategy ?? 'hybrid';
            const decoderAccel: HardwareAcceleration =
              strategy === 'gpu' ? 'prefer-hardware' : 'prefer-software';
            decoder.configure({ ...config, hardwareAcceleration: decoderAccel });
          }
        },
        onChunk: (chunk) => {
          if (decoder && decoder.state === 'configured' && !this.cancelled) {
            decoder.decode(chunk);
          }
        },
        onAudioConfig: usePassthroughAudio
          ? (audioCfg) => {
              passthroughAudioConfig = audioCfg;
            }
          : undefined,
        onAudioChunk: usePassthroughAudio
          ? (audioChunk) => {
              if (!this.cancelled) {
                passthroughAudioChunks.push(audioChunk);
              }
            }
          : undefined,
        onDone: () => {
          if (decoder && decoder.state === 'configured') {
            decoder
              .flush()
              .then(() => {
                isDecoderFlushed = true;
                notifyPump();
              })
              .catch((e) => reject(e));
          } else {
            isDecoderFlushed = true;
            notifyPump();
          }
        },
        getDecodeQueueSize: () => (decoder ? decoder.decodeQueueSize : 0) + pendingFrames.length,
        waitForDecodeSlot: () =>
          new Promise<void>((r) => {
            if (this.cancelled || ((decoder ? decoder.decodeQueueSize : 0) + pendingFrames.length) < 24) {
              r();
            } else {
              wakeDecodeSlot = r;
            }
          }),
      });
    });
  }

  /**
   * 兼容路径（非 MP4 源，如旧 WebM）：使用 GPU FrameRenderer + WebCodecs VideoEncoder + 流式写盘
   */
  private async exportWithPlaybackWebCodecs(
    videoDuration: number,
    segments: Array<{ start: number; end: number }>
  ): Promise<ExportResult> {
    if (!this.videoElement || !this.renderer) {
      throw new Error('Video element or renderer not initialized');
    }

    await this.initializeEncoder();

    this.audioExtractor = new AudioExtractor({
      videoUrl: this.config.videoUrl,
      trimRegions: this.config.trimRegions?.map((t) => ({ startMs: t.startMs, endMs: t.endMs })),
    });
    this.hasAudio = await this.audioExtractor.decode();

    this.muxer = new VideoMuxer({ ...this.config, codec: this.activeCodec }, this.hasAudio);
    await this.muxer.initialize();

    if (this.hasAudio) {
      this.audioChunks = await this.audioExtractor.getAllEncodedChunks();
    }

    const effectiveDuration = this.getEffectiveDuration(videoDuration);
    const totalFrames = Math.max(1, Math.ceil(effectiveDuration * this.config.frameRate));
    const frameDuration = Math.round(1_000_000 / this.config.frameRate);
    const startTimeMs = performance.now();

    this.videoElement.muted = true;
    this.videoElement.loop = false;

    for (const segment of segments) {
      if (this.cancelled) break;
      await this.recordSegmentWithPlayback(
        this.videoElement,
        segment.start,
        segment.end,
        frameDuration,
        totalFrames,
        startTimeMs
      );
    }

    if (this.cancelled) {
      await this.muxer.abort();
      return { success: false, error: 'Export cancelled' };
    }

    if (this.encoder && this.encoder.state === 'configured') {
      await this.encoder.flush();
    }

    if (this.audioChunks.length > 0 && this.muxer) {
      for (const { chunk, meta } of this.audioChunks) {
        await this.muxer.addAudioChunk(chunk, meta);
      }
      this.audioChunks = [];
    }

    await Promise.all(this.muxingPromises);
    const muxResult = await this.muxer.finalize();

    this.config.onProgress?.({
      currentFrame: totalFrames,
      totalFrames,
      percentage: 100,
      estimatedTimeRemaining: 0,
    });

    return {
      success: true,
      blob: muxResult.blob,
      filePath: muxResult.filePath,
    };
  }

  private async recordSegmentWithPlayback(
    video: HTMLVideoElement,
    startTime: number,
    endTime: number,
    frameDuration: number,
    totalFrames: number,
    globalStartTime: number
  ): Promise<void> {
    const targetFrameInterval = 1 / this.config.frameRate;
    video.playbackRate = 2.0;

    video.currentTime = startTime;
    await new Promise<void>((resolve) => {
      const onSeeked = () => {
        video.removeEventListener('seeked', onSeeked);
        resolve();
      };
      video.addEventListener('seeked', onSeeked, { once: true });
    });

    await video.play().catch((e) => console.error('Play failed:', e));

    let nextFrameTime = startTime;
    let isPausedForCapture = false;

    return new Promise<void>((resolve, reject) => {
      let animationFrameId: number | null = null;

      const cleanup = () => {
        if (animationFrameId !== null) {
          cancelAnimationFrame(animationFrameId);
          animationFrameId = null;
        }
        video.removeEventListener('error', onError);
        video.pause();
      };

      const onError = () => {
        cleanup();
        reject(new Error('Video playback error'));
      };

      const captureLoop = async () => {
        if (this.cancelled) {
          cleanup();
          resolve();
          return;
        }

        const currentTime = video.currentTime;
        if (!video.paused && currentTime > nextFrameTime + 0.1) {
          video.pause();
          isPausedForCapture = true;
        }
        if (isPausedForCapture && currentTime <= nextFrameTime + 0.05 && !video.ended) {
          await video.play().catch(() => undefined);
          isPausedForCapture = false;
        }

        if (currentTime >= nextFrameTime) {
          while (this.encodeQueue > this.MAX_ENCODE_QUEUE && !this.cancelled) {
            await new Promise((r) => setTimeout(r, 2));
          }
          if (this.cancelled) {
            cleanup();
            resolve();
            return;
          }

          try {
            const timestamp = this.chunkCount * frameDuration;
            const videoFrame = new VideoFrame(video, { timestamp: 0 });
            await this.renderer!.renderFrame(videoFrame, currentTime * 1_000_000);
            videoFrame.close();

            const canvas = this.renderer!.getCanvas();
            const exportFrame = new VideoFrame(canvas, {
              timestamp,
              duration: frameDuration,
            });

            this.encodeQueue++;
            this.encoder!.encode(exportFrame, {
              keyFrame: this.chunkCount % Math.max(30, this.config.frameRate * 2) === 0,
            });
            exportFrame.close();
            this.chunkCount++;

            if (this.config.onProgress && this.chunkCount % 5 === 0) {
              const elapsed = Math.max(0.001, (performance.now() - globalStartTime) / 1000);
              const fps = this.chunkCount / elapsed;
              const remaining = Math.max(0, (totalFrames - this.chunkCount) / Math.max(1, fps));
              this.config.onProgress({
                currentFrame: this.chunkCount,
                totalFrames,
                percentage: Math.min(99, Math.round((this.chunkCount / totalFrames) * 100)),
                estimatedTimeRemaining: Math.ceil(remaining),
              });
            }

            nextFrameTime += targetFrameInterval;
          } catch (e) {
            console.error('[VideoExporter] Playback frame capture error:', e);
          }
        }

        if ((video.ended || currentTime >= endTime) && currentTime < nextFrameTime) {
          cleanup();
          resolve();
          return;
        }
        if (video.ended) {
          cleanup();
          resolve();
          return;
        }

        animationFrameId = requestAnimationFrame(captureLoop);
      };

      video.addEventListener('error', onError, { once: true });
      animationFrameId = requestAnimationFrame(captureLoop);
    });
  }

  /**
   * 优选高画质硬件编码器：
   * - 4K@60fps 优先 H.264 High Profile Level 5.2 (avc1.640034)
   * - 其他优先 H.264 High Profile Level 5.1 (avc1.640033)
   * - 明确写入 BT.709 色彩元数据，消除画面发灰偏色
   */
  private async initializeEncoder(): Promise<void> {
    this.encodeQueue = 0;
    this.muxingPromises = [];
    this.chunkCount = 0;
    let videoDescription: Uint8Array | undefined;

    const is4K60 = this.config.width * this.config.height >= 3840 * 2160 && this.config.frameRate >= 50;
    const candidateCodecs = is4K60
      ? ['avc1.640034', 'avc1.640033', 'avc1.4d0034']
      : [this.config.codec || 'avc1.640033', 'avc1.640032', 'avc1.4d0033'];

    const strategy = this.config.exportStrategy ?? 'hybrid';
    const encoderAccel: HardwareAcceleration =
      strategy === 'cpu' ? 'prefer-software' : 'prefer-hardware';

    let chosenConfig: VideoEncoderConfig | null = null;
    for (const codec of candidateCodecs) {
      const candidateConfig: VideoEncoderConfig = {
        codec,
        width: this.config.width,
        height: this.config.height,
        bitrate: this.config.bitrate,
        framerate: this.config.frameRate,
        // quality 模式禁止编码器主动丢帧（realtime 模式会在码率波动时直接丢帧导致画面卡顿）
        latencyMode: 'quality',
        bitrateMode: 'variable',
        hardwareAcceleration: encoderAccel,
      };
      const support = await VideoEncoder.isConfigSupported(candidateConfig).catch(() => ({ supported: false }));
      if (support.supported) {
        chosenConfig = candidateConfig;
        this.activeCodec = codec;
        break;
      }
    }

    if (!chosenConfig) {
      this.activeCodec = this.config.codec || 'avc1.640033';
      chosenConfig = {
        codec: this.activeCodec,
        width: this.config.width,
        height: this.config.height,
        bitrate: this.config.bitrate,
        framerate: this.config.frameRate,
        latencyMode: 'quality',
        bitrateMode: 'variable',
        hardwareAcceleration: 'no-preference',
      };
    }

    this.encoder = new VideoEncoder({
      output: (chunk, meta) => {
        if (meta?.decoderConfig?.description && !videoDescription) {
          const desc = meta.decoderConfig.description;
          videoDescription =
            desc instanceof ArrayBuffer
              ? new Uint8Array(desc)
              : new Uint8Array((desc as ArrayBufferView).buffer, (desc as ArrayBufferView).byteOffset, (desc as ArrayBufferView).byteLength);
          this.videoDescription = videoDescription;
        }
        if (meta?.decoderConfig?.colorSpace && !this.videoColorSpace) {
          this.videoColorSpace = meta.decoderConfig.colorSpace;
        }

        const isFirstChunk = this.muxingPromises.length === 0;

        const muxingPromise = (async () => {
          try {
            if (isFirstChunk && this.videoDescription) {
              const metadata: EncodedVideoChunkMetadata = {
                decoderConfig: {
                  codec: this.activeCodec,
                  codedWidth: this.config.width,
                  codedHeight: this.config.height,
                  description: this.videoDescription,
                  colorSpace: this.videoColorSpace || BT709_COLOR_SPACE,
                },
              };
              await this.muxer!.addVideoChunk(chunk, metadata);
            } else {
              await this.muxer!.addVideoChunk(chunk, meta);
            }
          } catch (error) {
            console.error('[VideoExporter] Muxing error:', error);
          }
        })();

        this.muxingPromises.push(muxingPromise);
        this.encodeQueue--;
        if (this.wakeEncodeSlot && this.encodeQueue < this.MAX_ENCODE_QUEUE) {
          const wake = this.wakeEncodeSlot;
          this.wakeEncodeSlot = null;
          wake();
        }
      },
      error: (error) => {
        console.error('[VideoExporter] Encoder error:', error);
        this.cancelled = true;
        if (this.wakeEncodeSlot) {
          const wake = this.wakeEncodeSlot;
          this.wakeEncodeSlot = null;
          wake();
        }
      },
    });

    this.encoder.configure(chosenConfig);
  }

  /**
   * FFmpeg CPU 多线程极速导出路径：
   * 1. 前端一次性预烘焙带抗锯齿圆角透明洞的壁纸+模糊+3层阴影边框 PNG
   * 2. 原生 FFmpeg 使用多线程 libx264 superfast 直接 overlay 合成并直通音频，速度提升 3~4 倍
   */
  private async exportWithFfmpegCpuOverlay(
    videoInfo: { width: number; height: number; duration: number },
    segments: Array<{ start: number; end: number }>
  ): Promise<ExportResult> {
    const startTimeMs = performance.now();
    const effectiveDuration = segments.reduce((acc, seg) => acc + Math.max(0, seg.end - seg.start), 0);
    const totalFrames = Math.max(1, Math.ceil(effectiveDuration * this.config.frameRate));

    const overlayRenderer = new FrameRenderer({
      width: this.config.width,
      height: this.config.height,
      wallpaper: this.config.wallpaper,
      zoomRegions: [],
      showShadow: this.config.showShadow,
      shadowIntensity: this.config.shadowIntensity,
      showBlur: this.config.showBlur,
      borderRadius: this.config.borderRadius,
      padding: this.config.padding,
      cropRegion: this.config.cropRegion,
      videoWidth: videoInfo.width,
      videoHeight: videoInfo.height,
      previewWidth: this.config.previewWidth,
      previewHeight: this.config.previewHeight,
    });

    const { overlayPngBase64, videoRect, cropRect } = await overlayRenderer.renderStaticOverlayPng();
    overlayRenderer.destroy();

    if (this.cancelled) {
      return { success: false, error: 'Export cancelled' };
    }

    const tempPath = `export_${Date.now()}.mp4`;
    const hasTrims = Boolean(this.config.trimRegions && this.config.trimRegions.length > 0);

    // 将源时间轴上的 ZoomRegion 映射到剪辑后的输出时间轴（秒）
    const mappedZoomRegions: Array<{
      startSec: number;
      endSec: number;
      scale: number;
      focusX: number;
      focusY: number;
      fadeInSec: number;
      fadeOutSec: number;
    }> = [];
    const fadeInSec = (this.config.zoomFadeInMs ?? 600) / 1000;
    const fadeOutSec = (this.config.zoomFadeOutMs ?? 600) / 1000;
    if (this.config.zoomRegions && this.config.zoomRegions.length > 0) {
      for (const zr of this.config.zoomRegions) {
        const zStart = zr.startMs / 1000;
        const zEnd = zr.endMs / 1000;
        const scale = ZOOM_DEPTH_SCALES[zr.depth] ?? 2.2;
        let cumOut = 0;
        for (const seg of segments) {
          const ovStart = Math.max(zStart, seg.start);
          const ovEnd = Math.min(zEnd, seg.end);
          if (ovEnd - ovStart > 0.02) {
            mappedZoomRegions.push({
              startSec: cumOut + (ovStart - seg.start),
              endSec: cumOut + (ovEnd - seg.start),
              scale,
              focusX: zr.focus.cx,
              focusY: zr.focus.cy,
              fadeInSec,
              fadeOutSec,
            });
          }
          cumOut += Math.max(0, seg.end - seg.start);
        }
      }
    }

    let unsubProgress: (() => void) | null = null;
    if (this.config.onProgress && window.electronAPI.ffmpegExport.onProgress) {
      unsubProgress = window.electronAPI.ffmpegExport.onProgress(
        (progress: { percentage: number; speed: string }) => {
          const pct = Math.max(0, Math.min(99, progress.percentage));
          const elapsedSec = Math.max(0.1, (performance.now() - startTimeMs) / 1000);
          const remaining = pct > 2 ? Math.ceil((elapsedSec * (100 - pct)) / pct) : 0;
          this.config.onProgress?.({
            currentFrame: Math.round((pct / 100) * totalFrames),
            totalFrames,
            percentage: pct,
            estimatedTimeRemaining: remaining,
          });
        }
      );
    }

    try {
      const result = await window.electronAPI.ffmpegExport.fastExport!({
        inputPath: this.config.videoUrl,
        outputPath: tempPath,
        width: this.config.width,
        height: this.config.height,
        fps: this.config.frameRate,
        crf: 18,
        overlayPngBase64,
        videoRect,
        cropRect,
        segments: hasTrims ? segments : undefined,
        zoomRegions: mappedZoomRegions.length > 0 ? mappedZoomRegions : undefined,
        hasAudio: true,
        encoderMode: 'cpu',
      });

      unsubProgress?.();

      if (this.cancelled) {
        return { success: false, error: 'Export cancelled' };
      }

      if (!result.success || !result.outputPath) {
        throw new Error(result.error || 'FFmpeg CPU 极速导出失败');
      }

      recordExportSpeedSample({
        strategy: 'ffmpeg_cpu',
        processedFrames: totalFrames,
        elapsedSec: Math.max(0.1, (performance.now() - startTimeMs) / 1000),
        width: this.config.width,
        height: this.config.height,
      });

      this.config.onProgress?.({
        currentFrame: totalFrames,
        totalFrames,
        percentage: 100,
        estimatedTimeRemaining: 0,
      });

      return {
        success: true,
        filePath: result.outputPath,
      };
    } catch (error) {
      console.error('[VideoExporter] FFmpeg CPU overlay export error:', error);
      return { success: false, error: String(error) };
    } finally {
      unsubProgress?.();
    }
  }

  /**
   * 纯 FFmpeg 极速直通路径（仅纯色背景、无任何特效时触发）
   */
  private async exportFastPath(): Promise<ExportResult> {
    const tempPath = `export_${Date.now()}.mp4`;
    const bgColor = this.config.wallpaper.startsWith('#') ? this.config.wallpaper : '#1a1a2e';

    let unsubProgress: (() => void) | null = null;
    if (this.config.onProgress && window.electronAPI.ffmpegExport.onProgress) {
      unsubProgress = window.electronAPI.ffmpegExport.onProgress((progress: { percentage: number }) => {
        this.config.onProgress?.({
          currentFrame: 0,
          totalFrames: 100,
          percentage: progress.percentage,
          estimatedTimeRemaining: 0,
        });
      });
    }

    try {
      // 将百分比 padding (0-100) 转换为与 FrameRenderer 一致的像素边距
      const paddingScale = 1.0 - ((this.config.padding ?? 0) / 100) * 0.4;
      const paddingPx = Math.round(((1.0 - paddingScale) * Math.min(this.config.width, this.config.height)) / 2);

      const result = await window.electronAPI.ffmpegExport.fastExport!({
        inputPath: this.config.videoUrl,
        outputPath: tempPath,
        width: this.config.width,
        height: this.config.height,
        fps: this.config.frameRate,
        padding: paddingPx,
        background: bgColor,
        crf: 16,
      });

      unsubProgress?.();

      if (!result.success) {
        throw new Error(result.error || '快速导出失败');
      }

      return {
        success: true,
        filePath: result.outputPath,
      };
    } catch (error) {
      console.error('[VideoExporter] FFmpeg fast export error:', error);
      return { success: false, error: String(error) };
    } finally {
      unsubProgress?.();
      this.cleanup();
    }
  }

  cancel(): void {
    this.cancelled = true;
    if (this.wakeEncodeSlot) {
      const wake = this.wakeEncodeSlot;
      this.wakeEncodeSlot = null;
      wake();
    }
    void window.electronAPI?.ffmpegExport?.cancel?.();
    void this.muxer?.abort();
    this.cleanup();
  }

  private cleanup(): void {
    if (this.encoder) {
      try {
        if (this.encoder.state === 'configured') this.encoder.close();
      } catch {
        // ignore close error
      }
      this.encoder = null;
    }
    if (this.decoder) {
      try {
        this.decoder.destroy();
      } catch {
        // ignore destroy error
      }
      this.decoder = null;
    }
    if (this.renderer) {
      try {
        this.renderer.destroy();
      } catch {
        // ignore destroy error
      }
      this.renderer = null;
    }
    if (this.audioExtractor) {
      try {
        this.audioExtractor.destroy();
      } catch {
        // ignore destroy error
      }
      this.audioExtractor = null;
    }

    this.muxer = null;
    this.encodeQueue = 0;
    this.muxingPromises = [];
    this.chunkCount = 0;
    this.videoDescription = undefined;
    this.videoColorSpace = undefined;
    this.hasAudio = false;
    this.audioChunks = [];
    this.videoElement = null;
  }
}
