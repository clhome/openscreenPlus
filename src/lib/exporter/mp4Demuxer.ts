import * as MP4Box from 'mp4box';

interface MP4TrackInfo {
  id: number;
  codec: string;
  video?: {
    width: number;
    height: number;
  };
  audio?: {
    sample_rate: number;
    channel_count: number;
  };
}

interface MP4Info {
  videoTracks: MP4TrackInfo[];
  audioTracks?: MP4TrackInfo[];
}

interface MP4Sample {
  is_sync: boolean;
  cts: number;
  timescale: number;
  duration: number;
  data: Uint8Array;
}

interface MP4BoxFile {
  onReady: (info: MP4Info) => void;
  onSamples: (id: number, user: unknown, samples: MP4Sample[]) => void;
  setExtractionOptions: (trackId: number, user?: unknown, options?: { nbSamples?: number }) => void;
  start: () => void;
  flush: () => void;
  appendBuffer: (buffer: ArrayBuffer & { fileStart?: number }) => void;
  getTrackById: (id: number) => {
    mdia: {
      minf: {
        stbl: {
          stsd: {
            entries: Array<{
              avcC?: { write: (stream: unknown) => void };
              hvcC?: { write: (stream: unknown) => void };
              vpcC?: { write: (stream: unknown) => void };
              av1C?: { write: (stream: unknown) => void };
              esds?: {
                esd?: {
                  descs?: Array<{
                    descs?: Array<{
                      data?: Uint8Array;
                    }>;
                  }>;
                };
              };
            }>;
          };
        };
      };
    };
  };
}

interface MP4BoxModule {
  createFile: () => MP4BoxFile;
  DataStream: new (buffer: undefined, offset: number, endianness: number) => { buffer: ArrayBuffer };
}

function getMP4Box(): MP4BoxModule & { DataStream: { BIG_ENDIAN: number } } {
  const mod = MP4Box as unknown as {
    createFile?: () => MP4BoxFile;
    default?: MP4BoxModule & { DataStream: { BIG_ENDIAN: number } };
    DataStream?: { BIG_ENDIAN: number };
  };
  return (mod.createFile ? mod : mod.default || mod) as MP4BoxModule & { DataStream: { BIG_ENDIAN: number } };
}

export interface MP4AudioTrackConfig {
  codec: string;
  sampleRate: number;
  numberOfChannels: number;
  description?: Uint8Array;
}

export class MP4Demuxer {
  private file: MP4BoxFile;
  private onConfig: (config: VideoDecoderConfig) => void;
  private onChunk: (chunk: EncodedVideoChunk) => void;
  private onAudioConfig?: (config: MP4AudioTrackConfig) => void;
  private onAudioChunk?: (chunk: EncodedAudioChunk) => void;
  private onDone: () => void;
  private videoTrackId = 0;
  private audioTrackId = 0;
  private configSent = false;
  private audioConfigSent = false;
  private extractedVideoSamples = 0;
  private getDecodeQueueSize?: () => number;
  private waitForDecodeSlot?: () => Promise<void>;

  constructor(
    uri: string,
    {
      onConfig,
      onChunk,
      onAudioConfig,
      onAudioChunk,
      onDone,
      getDecodeQueueSize,
      waitForDecodeSlot,
    }: {
      onConfig: (config: VideoDecoderConfig) => void;
      onChunk: (chunk: EncodedVideoChunk) => void;
      onAudioConfig?: (config: MP4AudioTrackConfig) => void;
      onAudioChunk?: (chunk: EncodedAudioChunk) => void;
      onDone: () => void;
      getDecodeQueueSize?: () => number;
      waitForDecodeSlot?: () => Promise<void>;
    }
  ) {
    this.onConfig = onConfig;
    this.onChunk = onChunk;
    this.onAudioConfig = onAudioConfig;
    this.onAudioChunk = onAudioChunk;
    this.onDone = onDone;
    this.getDecodeQueueSize = getDecodeQueueSize;
    this.waitForDecodeSlot = waitForDecodeSlot;

    const MP4B = getMP4Box();
    this.file = MP4B.createFile();

    this.bindFileCallbacks(this.file);
    void this.startDemux(uri);
  }

  private bindFileCallbacks(file: MP4BoxFile): void {
    file.onReady = (info: MP4Info) => {
      const videoTrack = info.videoTracks[0];
      if (!videoTrack || !videoTrack.video) {
        return;
      }
      this.videoTrackId = videoTrack.id;

      if (!this.configSent) {
        this.configSent = true;
        const config: VideoDecoderConfig = {
          codec: videoTrack.codec.startsWith('vp08') ? 'vp8' : videoTrack.codec,
          codedHeight: videoTrack.video.height,
          codedWidth: videoTrack.video.width,
          description: this.videoDescription(file, videoTrack),
        };
        this.onConfig(config);
      }
      file.setExtractionOptions(this.videoTrackId, undefined, { nbSamples: 120 });

      // 流式提取原生音频轨（支持无 Trim 场景零解码、零内存尖峰直通）
      const audioTrack = info.audioTracks?.[0];
      if (audioTrack && audioTrack.audio && this.onAudioConfig && this.onAudioChunk) {
        this.audioTrackId = audioTrack.id;
        if (!this.audioConfigSent) {
          this.audioConfigSent = true;
          this.onAudioConfig({
            codec: audioTrack.codec || 'mp4a.40.2',
            sampleRate: audioTrack.audio.sample_rate || 48_000,
            numberOfChannels: audioTrack.audio.channel_count || 2,
            description: this.audioDescription(file, audioTrack),
          });
        }
        file.setExtractionOptions(this.audioTrackId, undefined, { nbSamples: 120 });
      }

      file.start();
    };

    file.onSamples = (id: number, _user: unknown, samples: MP4Sample[]) => {
      if (id === this.videoTrackId) {
        this.extractedVideoSamples += samples.length;
        for (const sample of samples) {
          this.onChunk(
            new EncodedVideoChunk({
              type: sample.is_sync ? 'key' : 'delta',
              timestamp: Math.round((1_000_000 * sample.cts) / sample.timescale),
              duration: Math.round((1_000_000 * sample.duration) / sample.timescale),
              data: sample.data,
            })
          );
        }
      } else if (id === this.audioTrackId && this.onAudioChunk) {
        for (const sample of samples) {
          this.onAudioChunk(
            new EncodedAudioChunk({
              type: sample.is_sync ? 'key' : 'delta',
              timestamp: Math.round((1_000_000 * sample.cts) / sample.timescale),
              duration: Math.round((1_000_000 * sample.duration) / sample.timescale),
              data: sample.data,
            })
          );
        }
      }
    };
  }

  private async startDemux(uri: string): Promise<void> {
    try {
      const res = await fetch(uri);
      const reader = res.body?.getReader();
      if (!reader) {
        this.onDone();
        return;
      }
      let offset = 0;
      let streamDone = false;
      const bufferedChunks: Uint8Array[] = [];
      let keepRawChunks = true;

      while (!streamDone) {
        const { done, value } = await reader.read();
        if (done) {
          streamDone = true;
          this.file.flush();
          break;
        }

        const chunkCopy = new Uint8Array(value.byteLength);
        chunkCopy.set(value);
        const buf = chunkCopy.buffer as ArrayBuffer & { fileStart?: number };
        buf.fileStart = offset;
        offset += buf.byteLength;

        if (keepRawChunks) {
          bufferedChunks.push(chunkCopy);
        }

        this.file.appendBuffer(buf);

        // 若已开始正常流式出帧（faststart MP4），立即释放原始分块缓存保持零内存峰值
        if (keepRawChunks && this.extractedVideoSamples > 0) {
          keepRawChunks = false;
          bufferedChunks.length = 0;
        }

        while (this.getDecodeQueueSize && this.getDecodeQueueSize() > 36) {
          if (this.waitForDecodeSlot) {
            await this.waitForDecodeSlot();
          } else {
            await new Promise((r) => setTimeout(r, 4));
          }
        }
      }

      // 兼容非 faststart MP4（moov 位于文件末尾，如 Windows MediaTranscoder 录制的 MP4）：
      // 直接复用单遍读取的内存分块拼装解析，避免二次 fetch 磁盘 I/O
      if (this.extractedVideoSamples === 0 && bufferedChunks.length > 0) {
        const merged = new Uint8Array(offset);
        let pos = 0;
        for (const c of bufferedChunks) {
          merged.set(c, pos);
          pos += c.byteLength;
        }
        bufferedChunks.length = 0;
        await this.extractNonFastStartBuffer(merged.buffer);
      }

      setTimeout(() => this.onDone(), 20);
    } catch (e) {
      console.error('[MP4Demuxer] Fetch failed:', e);
      this.onDone();
    }
  }

  private async extractNonFastStartBuffer(rawBuffer: ArrayBuffer): Promise<void> {
    const fullBuf = rawBuffer as ArrayBuffer & { fileStart?: number };
    fullBuf.fileStart = 0;

    const MP4B = getMP4Box();
    const fallbackFile = MP4B.createFile();
    const queuedVideo: EncodedVideoChunk[] = [];
    const queuedAudio: EncodedAudioChunk[] = [];

    fallbackFile.onReady = (info: MP4Info) => {
      const videoTrack = info.videoTracks[0];
      if (!videoTrack || !videoTrack.video) return;
      this.videoTrackId = videoTrack.id;

      if (!this.configSent) {
        this.configSent = true;
        this.onConfig({
          codec: videoTrack.codec.startsWith('vp08') ? 'vp8' : videoTrack.codec,
          codedHeight: videoTrack.video.height,
          codedWidth: videoTrack.video.width,
          description: this.videoDescription(fallbackFile, videoTrack),
        });
      }
      fallbackFile.setExtractionOptions(this.videoTrackId, undefined, { nbSamples: 200 });

      const audioTrack = info.audioTracks?.[0];
      if (audioTrack && audioTrack.audio && this.onAudioConfig && this.onAudioChunk) {
        this.audioTrackId = audioTrack.id;
        if (!this.audioConfigSent) {
          this.audioConfigSent = true;
          this.onAudioConfig({
            codec: audioTrack.codec || 'mp4a.40.2',
            sampleRate: audioTrack.audio.sample_rate || 48_000,
            numberOfChannels: audioTrack.audio.channel_count || 2,
            description: this.audioDescription(fallbackFile, audioTrack),
          });
        }
        fallbackFile.setExtractionOptions(this.audioTrackId, undefined, { nbSamples: 200 });
      }
      fallbackFile.start();
    };

    fallbackFile.onSamples = (id: number, _user: unknown, samples: MP4Sample[]) => {
      if (id === this.videoTrackId) {
        this.extractedVideoSamples += samples.length;
        for (const sample of samples) {
          queuedVideo.push(
            new EncodedVideoChunk({
              type: sample.is_sync ? 'key' : 'delta',
              timestamp: Math.round((1_000_000 * sample.cts) / sample.timescale),
              duration: Math.round((1_000_000 * sample.duration) / sample.timescale),
              data: sample.data,
            })
          );
        }
      } else if (id === this.audioTrackId) {
        for (const sample of samples) {
          queuedAudio.push(
            new EncodedAudioChunk({
              type: sample.is_sync ? 'key' : 'delta',
              timestamp: Math.round((1_000_000 * sample.cts) / sample.timescale),
              duration: Math.round((1_000_000 * sample.duration) / sample.timescale),
              data: sample.data,
            })
          );
        }
      }
    };

    fallbackFile.appendBuffer(fullBuf);
    fallbackFile.flush();

    if (this.onAudioChunk) {
      for (const aChunk of queuedAudio) {
        this.onAudioChunk(aChunk);
      }
    }
    for (let i = 0; i < queuedVideo.length; i++) {
      while (this.getDecodeQueueSize && this.getDecodeQueueSize() > 36) {
        if (this.waitForDecodeSlot) {
          await this.waitForDecodeSlot();
        } else {
          await new Promise((r) => setTimeout(r, 4));
        }
      }
      this.onChunk(queuedVideo[i]);
    }
  }

  private videoDescription(file: MP4BoxFile, track: MP4TrackInfo): Uint8Array | undefined {
    const trak = file.getTrackById(track.id);
    const MP4B = getMP4Box();
    for (const entry of trak.mdia.minf.stbl.stsd.entries) {
      const box = entry.avcC || entry.hvcC || entry.vpcC || entry.av1C;
      if (box) {
        const stream = new MP4B.DataStream(undefined, 0, MP4B.DataStream.BIG_ENDIAN);
        box.write(stream);
        return new Uint8Array(stream.buffer, 8);
      }
    }
    return undefined;
  }

  private audioDescription(file: MP4BoxFile, track: MP4TrackInfo): Uint8Array | undefined {
    try {
      const trak = file.getTrackById(track.id);
      for (const entry of trak.mdia.minf.stbl.stsd.entries) {
        const descs = entry.esds?.esd?.descs;
        if (descs) {
          for (const d of descs) {
            const inner = d.descs?.[0]?.data;
            if (inner && inner.byteLength > 0) {
              return new Uint8Array(inner);
            }
          }
        }
      }
    } catch {
      // ignore optional esds extraction error
    }
    return undefined;
  }
}
