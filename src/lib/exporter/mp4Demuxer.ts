import * as MP4Box from 'mp4box';

interface MP4TrackInfo {
  id: number;
  codec: string;
  video: {
    width: number;
    height: number;
  };
}

interface MP4Info {
  videoTracks: MP4TrackInfo[];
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
  DataStream_BIG_ENDIAN?: number;
}

function getMP4Box(): MP4BoxModule & { DataStream: { BIG_ENDIAN: number } } {
  const mod = MP4Box as unknown as {
    createFile?: () => MP4BoxFile;
    default?: MP4BoxModule & { DataStream: { BIG_ENDIAN: number } };
    DataStream?: { BIG_ENDIAN: number };
  };
  return (mod.createFile ? mod : mod.default || mod) as MP4BoxModule & { DataStream: { BIG_ENDIAN: number } };
}

export class MP4Demuxer {
  private file: MP4BoxFile;
  private onConfig: (config: VideoDecoderConfig) => void;
  private onChunk: (chunk: EncodedVideoChunk) => void;
  private onDone: () => void;
  private trackId = 0;
  private getDecodeQueueSize?: () => number;

  constructor(
    uri: string,
    {
      onConfig,
      onChunk,
      onDone,
      getDecodeQueueSize,
    }: {
      onConfig: (config: VideoDecoderConfig) => void;
      onChunk: (chunk: EncodedVideoChunk) => void;
      onDone: () => void;
      getDecodeQueueSize?: () => number;
    }
  ) {
    this.onConfig = onConfig;
    this.onChunk = onChunk;
    this.onDone = onDone;
    this.getDecodeQueueSize = getDecodeQueueSize;

    const MP4B = getMP4Box();
    this.file = MP4B.createFile();

    this.file.onReady = (info: MP4Info) => {
      const track = info.videoTracks[0];
      if (!track) {
        this.onDone();
        return;
      }
      this.trackId = track.id;

      const config: VideoDecoderConfig = {
        codec: track.codec.startsWith('vp08') ? 'vp8' : track.codec,
        codedHeight: track.video.height,
        codedWidth: track.video.width,
        description: this.description(track),
      };

      this.onConfig(config);
      this.file.setExtractionOptions(this.trackId);
      this.file.start();
    };

    this.file.onSamples = (_id: number, _user: unknown, samples: MP4Sample[]) => {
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
    };

    fetch(uri)
      .then(async (res) => {
        const reader = res.body?.getReader();
        if (!reader) {
          this.onDone();
          return;
        }
        let offset = 0;

        const read = async () => {
          const { done, value } = await reader.read();
          if (done) {
            this.file.flush();
            setTimeout(() => this.onDone(), 50);
            return;
          }

          const rawBuf =
            value.byteOffset === 0 && value.byteLength === value.buffer.byteLength
              ? value.buffer
              : value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
          const buf = rawBuf as ArrayBuffer & { fileStart?: number };
          buf.fileStart = offset;
          offset += buf.byteLength;

          this.file.appendBuffer(buf);

          const waitDecoded = () => {
            if (this.getDecodeQueueSize && this.getDecodeQueueSize() > 30) {
              setTimeout(waitDecoded, 8);
            } else {
              void read();
            }
          };
          waitDecoded();
        };

        void read();
      })
      .catch((e) => {
        console.error('[MP4Demuxer] Fetch failed:', e);
        this.onDone();
      });
  }

  private description(track: MP4TrackInfo): Uint8Array | undefined {
    const trak = this.file.getTrackById(track.id);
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
}
