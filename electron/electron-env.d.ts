/// <reference types="vite-plugin-electron/electron-env" />

declare namespace NodeJS {
  interface ProcessEnv {
    /**
     * The built directory structure
     *
     * ```tree
     * ├─┬─┬ dist
     * │ │ └── index.html
     * │ │
     * │ ├─┬ dist-electron
     * │ │ ├── main.js
     * │ │ └── preload.js
     * │
     * ```
     */
    APP_ROOT: string
    /** /dist/ or /public/ */
    VITE_PUBLIC: string
  }
}

// Used in Renderer process, expose in `preload.ts`
interface Window {
  electronAPI: {
    getSources: (opts: Electron.SourcesOptions) => Promise<ProcessedDesktopSource[]>
    switchToEditor: () => Promise<void>
    openSourceSelector: () => Promise<void>
    selectSource: (source: any) => Promise<any>
    getSelectedSource: () => Promise<any>
    storeRecordedVideo: (videoData: ArrayBuffer, fileName: string) => Promise<{ success: boolean; path?: string; message?: string }>
    getRecordedVideoPath: () => Promise<{ success: boolean; path?: string; message?: string }>
    setRecordingState: (recording: boolean) => Promise<void>
    onStopRecordingFromTray: (callback: () => void) => () => void
    onPauseRecordingFromTray: (callback: () => void) => () => void
    onGlobalShortcut: (callback: (action: string) => void) => () => void
    getShortcutSettings: () => Promise<{ stopRecording: string; pauseRecording: string }>
    setShortcutSettings: (settings: { stopRecording: string; pauseRecording: string }) => Promise<{ success: boolean }>
    setIgnoreMouseEvents: (ignore: boolean, options?: { forward: boolean }) => void
    openExternalUrl: (url: string) => Promise<{ success: boolean; error?: string }>
    saveExportedVideo: (videoData: ArrayBuffer, fileName: string) => Promise<{ success: boolean; path?: string; message?: string; cancelled?: boolean }>
    openVideoFilePicker: () => Promise<{ success: boolean; path?: string; cancelled?: boolean }>
    setCurrentVideoPath: (path: string) => Promise<{ success: boolean }>
    getCurrentVideoPath: () => Promise<{ success: boolean; path?: string }>
    clearCurrentVideoPath: () => Promise<{ success: boolean }>
    getPlatform: () => Promise<string>
    getAssetBasePath: () => Promise<string | null>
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
    hudOverlayHide: () => void;
    hudOverlayClose: () => void;
    resizeOverlay: (width: number, height: number) => Promise<{ success: boolean }>;
    // 倒计时窗口
    showCountdown: () => Promise<{ success: boolean }>;
    closeCountdown: () => Promise<{ success: boolean }>;
    onCountdownComplete: (callback: () => void) => () => void;
    onCountdownCancelled: (callback: () => void) => () => void;
    sendCountdownComplete: () => void;
    sendCountdownCancelled: () => void;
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
      onDone: (
        callback: (result: { success: boolean; outputPath?: string; error?: string }) => void
      ) => () => void;
      saveVideo: (
        tempPath: string,
        fileName: string
      ) => Promise<{ success: boolean; path?: string; cancelled?: boolean; error?: string }>;
      fastExport: (options: {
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
      onProgress: (
        callback: (progress: { percentage: number; speed: string }) => void
      ) => () => void;
    };
    // 流式分块写盘
    exportStream: {
      open: (fileName: string) => Promise<{ ok: boolean; streamId?: string; filePath?: string; error?: string }>;
      write: (streamId: string, position: number, data: Uint8Array | ArrayBuffer) => Promise<{ ok: boolean; error?: string }>;
      close: (streamId: string) => Promise<{ ok: boolean; filePath?: string; error?: string }>;
      abort: (streamId: string) => Promise<{ ok: boolean; error?: string }>;
    };
    getAppSettings: () => Promise<{
      zoomDefaultDurationMs: number;
      zoomFadeInMs: number;
      zoomFadeOutMs: number;
      defaultExportDir: string;
      tempDir: string;
      resolvedTempDir: string;
    }>;
    setAppSettings: (settings: {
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
    selectDirectory: (title?: string) => Promise<{ success: boolean; path?: string; cancelled?: boolean; error?: string }>;
    // 主机硬件画像探测
    getHardwareProfile: () => Promise<{
      platform: string;
      cpuModel: string;
      cpuCores: number;
      totalMemoryGB: number;
      gpus: string[];
      gpuTier: 'high' | 'medium' | 'low';
    }>;
    // 原生 Rust 硬件录屏引擎
    nativeRecorder: {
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

interface ProcessedDesktopSource {
  id: string
  name: string
  display_id: string
  thumbnail: string | null
  appIcon: string | null
}
