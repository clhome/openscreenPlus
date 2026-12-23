/**
 * 离线音频提取与剪辑拼接器
 * - 修复了 trimRegions（被删除区间）与保留区间的逻辑反转问题
 * - 升级 AAC 编码码率至 192kbps，保障清晰音质
 */

export interface AudioSegment {
  startMs: number;
  endMs: number;
}

export interface AudioExtractorConfig {
  videoUrl: string;
  /** 要剪掉（删除）的时间区间列表，单位毫秒 */
  trimRegions?: AudioSegment[];
}

export class AudioExtractor {
  private config: AudioExtractorConfig;
  private audioContext: AudioContext | null = null;
  private rawAudioBuffer: AudioBuffer | null = null;
  private processedBuffer: AudioBuffer | null = null;

  constructor(config: AudioExtractorConfig) {
    this.config = config;
  }

  async decode(): Promise<boolean> {
    try {
      const response = await fetch(this.config.videoUrl);
      const arrayBuffer = await response.arrayBuffer();

      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.audioContext = new AudioCtx();
      if (!this.audioContext) {
        throw new Error('AudioContext not supported');
      }

      this.rawAudioBuffer = await this.audioContext.decodeAudioData(arrayBuffer);
      this.processedBuffer = this.processTrimRegions(this.rawAudioBuffer);

      return true;
    } catch (error) {
      console.warn('[AudioExtractor] Failed to decode audio:', error);
      return false;
    }
  }

  /**
   * 计算排除 trimRegions 后的保留区间，并拼接为连续 AudioBuffer
   */
  private processTrimRegions(source: AudioBuffer): AudioBuffer {
    const trimRegions = this.config.trimRegions;
    if (!trimRegions || trimRegions.length === 0) {
      return source;
    }

    const totalDurationMs = source.duration * 1000;
    const sortedTrims = [...trimRegions]
      .map((r) => ({
        startMs: Math.max(0, Math.min(totalDurationMs, r.startMs)),
        endMs: Math.max(0, Math.min(totalDurationMs, r.endMs)),
      }))
      .filter((r) => r.endMs > r.startMs)
      .sort((a, b) => a.startMs - b.startMs);

    if (sortedTrims.length === 0) {
      return source;
    }

    // 计算保留区间（与 VideoExporter 逻辑严格对齐）
    const keptSegments: AudioSegment[] = [];
    let cursorMs = 0;
    for (const trim of sortedTrims) {
      if (trim.startMs > cursorMs) {
        keptSegments.push({ startMs: cursorMs, endMs: trim.startMs });
      }
      cursorMs = Math.max(cursorMs, trim.endMs);
    }
    if (cursorMs < totalDurationMs) {
      keptSegments.push({ startMs: cursorMs, endMs: totalDurationMs });
    }

    const sampleRate = source.sampleRate;
    const channels = source.numberOfChannels;

    let totalFrames = 0;
    const frameRanges: Array<{ startFrame: number; length: number }> = [];
    for (const seg of keptSegments) {
      const startFrame = Math.min(source.length, Math.floor((seg.startMs / 1000) * sampleRate));
      const endFrame = Math.min(source.length, Math.floor((seg.endMs / 1000) * sampleRate));
      const length = Math.max(0, endFrame - startFrame);
      if (length > 0) {
        frameRanges.push({ startFrame, length });
        totalFrames += length;
      }
    }

    if (totalFrames === 0 || !this.audioContext) {
      return source;
    }

    const dest = this.audioContext.createBuffer(channels, totalFrames, sampleRate);
    let destOffset = 0;
    for (const range of frameRanges) {
      for (let ch = 0; ch < channels; ch++) {
        const sourceData = source.getChannelData(ch);
        const destData = dest.getChannelData(ch);
        destData.set(sourceData.subarray(range.startFrame, range.startFrame + range.length), destOffset);
      }
      destOffset += range.length;
    }

    return dest;
  }

  /**
   * 编码全部保留音频并返回 EncodedAudioChunk 列表
   */
  async getAllEncodedChunks(): Promise<{ chunk: EncodedAudioChunk; meta?: EncodedAudioChunkMetadata }[]> {
    if (!this.processedBuffer) return [];

    const buffer = this.processedBuffer;
    const sampleRate = buffer.sampleRate;
    const numberOfChannels = buffer.numberOfChannels;
    const chunks: { chunk: EncodedAudioChunk; meta?: EncodedAudioChunkMetadata }[] = [];

    return new Promise((resolve, reject) => {
      const encoder = new AudioEncoder({
        output: (chunk, meta) => {
          chunks.push({ chunk, meta });
        },
        error: (e) => {
          console.error('AudioEncoder error:', e);
          reject(e);
        },
      });

      encoder.configure({
        codec: 'mp4a.40.2', // AAC-LC
        sampleRate,
        numberOfChannels,
        bitrate: 192_000,
      });

      const SAMPLES_PER_CHUNK = 1024 * 8;
      let offset = 0;
      const totalSamples = buffer.length;

      const processChunks = async () => {
        try {
          while (offset < totalSamples) {
            const length = Math.min(SAMPLES_PER_CHUNK, totalSamples - offset);
            const timestampUs = Math.round((offset / sampleRate) * 1_000_000);

            const planarBuffer = new Float32Array(length * numberOfChannels);
            for (let ch = 0; ch < numberOfChannels; ch++) {
              const channelData = buffer.getChannelData(ch);
              planarBuffer.set(channelData.subarray(offset, offset + length), ch * length);
            }

            const audioData = new AudioData({
              format: 'f32-planar',
              sampleRate,
              numberOfFrames: length,
              numberOfChannels,
              timestamp: timestampUs,
              data: planarBuffer,
            });

            encoder.encode(audioData);
            audioData.close();

            offset += length;

            if (offset % (sampleRate * 5) < length) {
              await new Promise((r) => setTimeout(r, 0));
            }
          }

          await encoder.flush();
          encoder.close();
          resolve(chunks);
        } catch (e) {
          reject(e);
        }
      };

      void processChunks();
    });
  }

  destroy(): void {
    this.rawAudioBuffer = null;
    this.processedBuffer = null;
    if (this.audioContext && this.audioContext.state !== 'closed') {
      void this.audioContext.close();
    }
    this.audioContext = null;
  }
}
