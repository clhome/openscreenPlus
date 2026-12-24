/// <reference types="vite/client" />
/// <reference types="../electron/electron-env" />

interface ProcessedDesktopSource {
  id: string;
  name: string;
  display_id: string;
  thumbnail: string | null;
  appIcon: string | null;
}

interface Window {
  electronAPI: {
    ipcRenderer: {
      send: (channel: string, ...args: any[]) => void
    }
    getSources: (opts: Electron.SourcesOptions) => Promise<ProcessedDesktopSource[]>
    switchToEditor: () => Promise<void>
    openSourceSelector: () => Promise<void>
    selectSource: (source: any) => Promise<any>
    getSelectedSource: () => Promise<any>
    storeRecordedVideo: (videoData: ArrayBuffer, fileName: string) => Promise<{
      success: boolean
      path?: string
      message: string
      error?: string
    }>
    getRecordedVideoPath: () => Promise<{
      success: boolean
      path?: string
      message?: string
      error?: string
    }>
    getAssetBasePath: () => Promise<string | null>
    setRecordingState: (recording: boolean) => Promise<void>
    onStopRecordingFromTray: (callback: () => void) => () => void
    onPauseRecordingFromTray: (callback: () => void) => () => void
    onGlobalShortcut: (callback: (action: string) => void) => () => void
    getShortcutSettings: () => Promise<{ stopRecording: string; pauseRecording: string }>
    setShortcutSettings: (settings: { stopRecording: string; pauseRecording: string }) => Promise<{ success: boolean }>
    setIgnoreMouseEvents: (ignore: boolean, options?: { forward: boolean }) => void
    openExternalUrl: (url: string) => Promise<{ success: boolean; error?: string }>
    saveExportedVideo: (videoData: ArrayBuffer, fileName: string) => Promise<{
      success: boolean
      path?: string
      message?: string
      cancelled?: boolean
    }>
    openVideoFilePicker: () => Promise<{ success: boolean; path?: string; cancelled?: boolean }>
    setCurrentVideoPath: (path: string) => Promise<{ success: boolean }>
    getCurrentVideoPath: () => Promise<{ success: boolean; path?: string }>
    clearCurrentVideoPath: () => Promise<{ success: boolean }>
    getPlatform: () => Promise<string>
    getMouseData: (videoPath: string) => Promise<{
      success: boolean
      data?: {
        version: number
        frameRate: number
        positions: Array<{ time: number; x: number; y: number }>
      } | null
      message?: string
      error?: string
    }>
    hudOverlayHide: () => void
    hudOverlayClose: () => void
    resizeOverlay: (width: number, height: number) => Promise<{ success: boolean }>
    // 倒计时窗口
    showCountdown: () => Promise<{ success: boolean }>
    closeCountdown: () => Promise<{ success: boolean }>
    onCountdownComplete: (callback: () => void) => () => void
    onCountdownCancelled: (callback: () => void) => () => void
    sendCountdownComplete: () => void
    sendCountdownCancelled: () => void
    // FFmpeg 导出
    ffmpegExport: {
      start: (options: {
        outputPath: string;
        width: number;
        height: number;
        fps: number;
        audioPath?: string;
        crf?: number;
        preset?: string;
        useHwAccel?: boolean;
      }) => Promise<{ ok: boolean; error?: string }>;
      pushFrame: (frameBuffer: ArrayBuffer) => Promise<{ ok: boolean; error?: string }>;
      finish: () => Promise<{ ok: boolean; error?: string }>;
      cancel: () => Promise<{ ok: boolean }>;
      fastExport?: (options: {
        inputPath: string;
        outputPath: string;
        width: number;
        height: number;
        fps: number;
        padding?: number;
        borderRadius?: number;
        background?: string;
        crf?: number;
        overlayPngBase64?: string;
        videoRect?: { x: number; y: number; width: number; height: number };
        cropRect?: { sx: number; sy: number; sw: number; sh: number };
        segments?: Array<{ start: number; end: number }>;
        zoomRegions?: Array<{ startSec: number; endSec: number; scale: number; focusX: number; focusY: number; fadeInSec?: number; fadeOutSec?: number }>;
        hasAudio?: boolean;
        encoderMode?: 'cpu' | 'auto';
      }) => Promise<{ success: boolean; outputPath?: string; error?: string }>;
      onProgress?: (
        callback: (progress: { percentage: number; speed: string }) => void
      ) => () => void;
      onDone: (
        callback: (result: { success: boolean; outputPath?: string; error?: string }) => void
      ) => () => void;
    };
    exportStream?: {
      open: (fileName: string) => Promise<{ ok: boolean; streamId?: string; filePath?: string; error?: string }>;
      write: (streamId: string, position: number, data: Uint8Array | ArrayBuffer) => Promise<{ ok: boolean; error?: string }>;
      close: (streamId: string) => Promise<{ ok: boolean; filePath?: string; error?: string }>;
      abort: (streamId: string) => Promise<{ ok: boolean; error?: string }>;
    };
    getAppSettings?: () => Promise<{
      zoomDefaultDurationMs: number;
      zoomFadeInMs: number;
      zoomFadeOutMs: number;
      defaultExportDir: string;
      tempDir: string;
      resolvedTempDir: string;
    }>;
    setAppSettings?: (settings: {
      zoomDefaultDurationMs?: number;
      zoomFadeInMs?: number;
      zoomFadeOutMs?: number;
      defaultExportDir?: string;
      tempDir?: string;
    }) => Promise<{
      success: boolean;
      settings: {
        zoomDefaultDurationMs: number;
        zoomFadeInMs: number;
        zoomFadeOutMs: number;
        defaultExportDir: string;
        tempDir: string;
        resolvedTempDir: string;
      };
    }>;
    selectDirectory?: (title?: string) => Promise<{ success: boolean; path?: string; cancelled?: boolean; error?: string }>;
    getHardwareProfile?: () => Promise<{
      platform: string;
      cpuModel: string;
      cpuCores: number;
      totalMemoryGB: number;
      gpus: string[];
      gpuTier: 'high' | 'medium' | 'low';
    }>;
    nativeRecorder?: {
      check: () => Promise<{ available: boolean; platform?: string; capabilities?: string[] }>;
      start: (options: {
        audioMode?: 'none' | 'system' | 'mic' | 'both';
        fps?: number;
        codec?: 'h264' | 'hevc';
        captureCursor?: boolean;
      }) => Promise<{
        success: boolean;
        outputPath?: string;
        width?: number;
        height?: number;
        fps?: number;
        bitrate?: number;
        error?: string;
      }>;
      pause: () => Promise<{ success: boolean; error?: string }>;
      resume: () => Promise<{ success: boolean; error?: string }>;
      stop: () => Promise<{
        success: boolean;
        outputPath?: string;
        width?: number;
        height?: number;
        durationMs?: number;
        frames?: number;
        error?: string;
      }>;
    };
  }
}

// WebCodecs Audio API Types
interface AudioEncoderInit {
  output: (chunk: EncodedAudioChunk, metadata?: EncodedAudioChunkMetadata) => void;
  error: (error: DOMException) => void;
}

interface AudioEncoderConfig {
  codec: string;
  sampleRate?: number;
  numberOfChannels?: number;
  bitrate?: number;
  [key: string]: any;
}

interface EncodedAudioChunk {
  type: 'key' | 'delta';
  timestamp: number;
  duration: number | null;
  byteLength: number;
  copyTo(destination: BufferSource, options?: any): void;
}

declare const EncodedAudioChunk: {
  prototype: EncodedAudioChunk;
  new (init: {
    type: 'key' | 'delta';
    timestamp: number;
    duration?: number;
    data: BufferSource;
  }): EncodedAudioChunk;
};

interface EncodedAudioChunkMetadata {
  decoderConfig?: {
    codec: string;
    sampleRate: number;
    numberOfChannels: number;
    description?: BufferSource;
  };
}

interface AudioData {
  close(): void;
  clone(): AudioData;
  readonly format: 'u8' | 's16' | 's32' | 'f32' | 'u8-planar' | 's16-planar' | 's32-planar' | 'f32-planar' | null;
  readonly sampleRate: number;
  readonly numberOfFrames: number;
  readonly numberOfChannels: number;
  readonly duration: number;
  readonly timestamp: number;
  alloc(options: { numberOfChannels: number; numberOfFrames: number; sampleRate: number; format: string; timestamp: number; data: BufferSource; transfer?: Transferable[] }): void;
  copyTo(destination: BufferSource, options: { planeIndex: number; frameOffset?: number; frameCount?: number; format?: string }): void;
}

declare class AudioEncoder {
  constructor(init: AudioEncoderInit);
  readonly state: "configured" | "unconfigured" | "closed";
  readonly encodeQueueSize: number;
  configure(config: AudioEncoderConfig): void;
  encode(data: AudioData): void;
  flush(): Promise<void>;
  close(): void;
  static isConfigSupported(config: AudioEncoderConfig): Promise<{ supported: boolean; config: AudioEncoderConfig }>;
}