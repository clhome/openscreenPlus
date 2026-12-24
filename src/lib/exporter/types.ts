export interface ExportConfig {
  width: number;
  height: number;
  frameRate: number;
  bitrate: number;
  codec?: string;
}

export interface ExportProgress {
  currentFrame: number;
  totalFrames: number;
  percentage: number;
  estimatedTimeRemaining: number; // in seconds
}

export interface ExportResult {
  success: boolean;
  blob?: Blob;
  error?: string;
  filePath?: string;
}

export interface VideoFrameData {
  frame: VideoFrame;
  timestamp: number; // in microseconds
  duration: number; // in microseconds
}

export type ExportQuality = 'medium' | 'good' | 'source';

export type ExportStrategy = 'ffmpeg_cpu' | 'hybrid' | 'gpu' | 'cpu';

export interface HardwareProfile {
  platform: string;
  cpuModel: string;
  cpuCores: number;
  totalMemoryGB: number;
  gpus: string[];
  gpuTier: 'high' | 'medium' | 'low';
}

export interface ExportStrategyOption {
  id: ExportStrategy;
  name: string;
  subtitle: string;
  estimatedSeconds: number;
  calibrated?: boolean;
  recommended: boolean;
  disabled?: boolean;
  disabledReason?: string;
}
