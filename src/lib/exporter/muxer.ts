import type { ExportConfig } from './types';
import {
  Output,
  Mp4OutputFormat,
  BufferTarget,
  StreamTarget,
  EncodedVideoPacketSource,
  EncodedAudioPacketSource,
  EncodedPacket,
  type StreamTargetChunk,
} from 'mediabunny';

export interface MuxerFinalizeResult {
  blob?: Blob;
  filePath?: string;
}

/**
 * MP4 混流器：
 * - 在 Electron 环境下优先使用 StreamTarget 分块流式写盘（每块 4MB），
 *   彻底消除 4K 长视频导出时的内存峰值与二次 IPC 拷贝。
 * - 在纯浏览器环境下自动回退到 BufferTarget。
 */
export class VideoMuxer {
  private output: Output | null = null;
  private videoSource: EncodedVideoPacketSource | null = null;
  private audioSource: EncodedAudioPacketSource | null = null;
  private hasAudio: boolean;
  private bufferTarget: BufferTarget | null = null;
  private streamId: string | null = null;
  private streamFilePath: string | null = null;
  private config: ExportConfig;

  constructor(config: ExportConfig, hasAudio = false) {
    this.config = config;
    this.hasAudio = hasAudio;
  }

  async initialize(): Promise<void> {
    const useStreaming = Boolean(window.electronAPI?.exportStream);

    if (useStreaming && window.electronAPI?.exportStream) {
      const openRes = await window.electronAPI.exportStream.open(`export_${Date.now()}.mp4`);
      if (!openRes.ok || !openRes.streamId || !openRes.filePath) {
        throw new Error(openRes.error || '无法创建流式导出文件');
      }

      this.streamId = openRes.streamId;
      this.streamFilePath = openRes.filePath;
      const activeStreamId = openRes.streamId;

      const writable = new WritableStream<StreamTargetChunk>({
        write: async (chunk) => {
          const payload =
            chunk.data.byteOffset === 0 && chunk.data.byteLength === chunk.data.buffer.byteLength
              ? chunk.data
              : chunk.data.slice();
          const res = await window.electronAPI.exportStream.write(activeStreamId, chunk.position, payload);
          if (!res.ok) {
            throw new Error(res.error || '流式写入导出文件失败');
          }
        },
        close: async () => {
          // 关闭句柄交由 finalize 统一处理，确保顺序可靠
        },
        abort: async () => {
          await window.electronAPI.exportStream.abort(activeStreamId);
        },
      });

      const streamTarget = new StreamTarget(writable, {
        chunked: true,
        chunkSize: 4 * 1024 * 1024, // 4 MiB 分块，兼顾 IPC 吞吐与低内存
      });

      this.output = new Output({
        format: new Mp4OutputFormat({
          fastStart: false,
        }),
        target: streamTarget,
      });
    } else {
      this.bufferTarget = new BufferTarget();
      this.output = new Output({
        format: new Mp4OutputFormat({
          fastStart: 'in-memory',
        }),
        target: this.bufferTarget,
      });
    }

    const codecName = this.config.codec?.startsWith('hev1') || this.config.codec?.startsWith('hvc1')
      ? 'hevc'
      : 'avc';

    this.videoSource = new EncodedVideoPacketSource(codecName);
    this.output.addVideoTrack(this.videoSource, {
      frameRate: this.config.frameRate,
    });

    if (this.hasAudio) {
      this.audioSource = new EncodedAudioPacketSource('aac');
      this.output.addAudioTrack(this.audioSource);
    }

    await this.output.start();
  }

  async addVideoChunk(chunk: EncodedVideoChunk, meta?: EncodedVideoChunkMetadata): Promise<void> {
    if (!this.videoSource) {
      throw new Error('Muxer not initialized');
    }

    const packet = EncodedPacket.fromEncodedChunk(chunk);
    await this.videoSource.add(packet, meta);
  }

  async addAudioChunk(chunk: EncodedAudioChunk, meta?: EncodedAudioChunkMetadata): Promise<void> {
    if (!this.audioSource) {
      throw new Error('Audio not configured for this muxer');
    }

    const packet = EncodedPacket.fromEncodedChunk(chunk);
    await this.audioSource.add(packet, meta);
  }

  async addAudioChunkWithAdjustedTimestamp(
    chunk: EncodedAudioChunk,
    meta: EncodedAudioChunkMetadata | undefined,
    playbackSpeed: number
  ): Promise<void> {
    if (!this.audioSource) {
      throw new Error('Audio not configured for this muxer');
    }

    const adjustedTimestamp = chunk.timestamp / playbackSpeed / 1_000_000;
    const adjustedDuration = chunk.duration ? chunk.duration / playbackSpeed / 1_000_000 : 0;

    const buffer = new Uint8Array(chunk.byteLength);
    chunk.copyTo(buffer);

    const packet = new EncodedPacket(
      buffer,
      chunk.type === 'key' ? 'key' : 'delta',
      adjustedTimestamp,
      adjustedDuration
    );

    await this.audioSource.add(packet, meta);
  }

  async finalize(): Promise<MuxerFinalizeResult> {
    if (!this.output) {
      throw new Error('Muxer not initialized');
    }

    await this.output.finalize();

    if (this.streamId && window.electronAPI?.exportStream) {
      const closeRes = await window.electronAPI.exportStream.close(this.streamId);
      const filePath = closeRes.filePath || this.streamFilePath || undefined;
      this.streamId = null;
      this.streamFilePath = null;
      if (!closeRes.ok || !filePath) {
        throw new Error(closeRes.error || '关闭流式导出文件失败');
      }
      return { filePath };
    }

    if (!this.bufferTarget?.buffer) {
      throw new Error('Failed to finalize output');
    }

    return {
      blob: new Blob([this.bufferTarget.buffer], { type: 'video/mp4' }),
    };
  }

  async abort(): Promise<void> {
    if (this.streamId && window.electronAPI?.exportStream) {
      const id = this.streamId;
      this.streamId = null;
      this.streamFilePath = null;
      await window.electronAPI.exportStream.abort(id).catch(() => undefined);
    }
  }
}
