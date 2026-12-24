import type { ExportQuality, ExportStrategy, ExportStrategyOption, HardwareProfile } from './types';

const BENCHMARK_STORAGE_KEY = 'openscreen_export_fps_v1';

type StoredFpsMap = Partial<Record<ExportStrategy, number>>;

function loadCalibratedFpsMap(): StoredFpsMap {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return {};
    const raw = window.localStorage.getItem(BENCHMARK_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as StoredFpsMap;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * 记录一次真实导出的 1080p 等效吞吐速度，用于后续在本机实现 ±2 秒级精准耗时预估
 */
export function recordExportSpeedSample(params: {
  strategy: ExportStrategy;
  processedFrames: number;
  elapsedSec: number;
  width: number;
  height: number;
}): void {
  const { strategy, processedFrames, elapsedSec, width, height } = params;
  if (processedFrames < 30 || elapsedSec < 0.5) return;

  const pixelFactor = Math.max(0.55, (width * height) / (1920 * 1080));
  const actualFps = processedFrames / elapsedSec;
  const normalizedFps1080p = Math.min(300, Math.max(8, actualFps * Math.pow(pixelFactor, 0.85)));

  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    const map = loadCalibratedFpsMap();
    const prev = map[strategy];
    map[strategy] =
      typeof prev === 'number' && Number.isFinite(prev)
        ? Number((prev * 0.3 + normalizedFps1080p * 0.7).toFixed(1))
        : Number(normalizedFps1080p.toFixed(1));
    window.localStorage.setItem(BENCHMARK_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage errors
  }
}

/**
 * 根据当前各可用方案的预计耗时，自动推荐耗时最短的最优方案
 */
export function recommendExportStrategy(
  profile: HardwareProfile,
  hasAnnotations = false,
  exportQuality: ExportQuality = 'source',
  effectiveDurationSec = 15,
  sourceWidth = 1920,
  sourceHeight = 1080
): ExportStrategy {
  const options = buildExportStrategyOptions({
    profile,
    effectiveDurationSec,
    exportQuality,
    sourceWidth,
    sourceHeight,
    hasAnnotations,
  });
  const fastest = options.find((o) => !o.disabled);
  return fastest ? fastest.id : 'hybrid';
}

/**
 * 估算指定方案在当前硬件、视频时长与导出质量下的预计耗时（秒）：
 * - 优先使用本机历史实测校准的 1080p 等效吞吐 FPS
 * - 首次运行无历史数据时，使用贴近 WebCodecs 真实编码表现的保守基准模型
 */
export function estimateExportSeconds(params: {
  strategy: ExportStrategy;
  profile: HardwareProfile;
  effectiveDurationSec: number;
  exportQuality: ExportQuality;
  sourceWidth: number;
  sourceHeight: number;
}): { seconds: number; calibrated: boolean } {
  const { strategy, profile, effectiveDurationSec, exportQuality, sourceWidth, sourceHeight } = params;
  const safeDuration = Math.max(0.5, effectiveDurationSec);

  const targetFps = exportQuality === 'source' ? 60 : 30;
  const targetPixels =
    exportQuality === 'medium'
      ? 1280 * 720
      : exportQuality === 'good'
        ? 1920 * 1080
        : Math.max(1280 * 720, sourceWidth * sourceHeight);

  const pixelFactor = Math.max(0.55, targetPixels / (1920 * 1080));
  const totalFrames = safeDuration * targetFps;

  const calibratedMap = loadCalibratedFpsMap();
  const calibratedFps = calibratedMap[strategy];
  let baseFps1080p: number;
  let calibrated = false;

  if (typeof calibratedFps === 'number' && Number.isFinite(calibratedFps) && calibratedFps >= 8) {
    baseFps1080p = calibratedFps;
    calibrated = true;
  } else if (strategy === 'ffmpeg_cpu') {
    // 原生 FFmpeg libx264 superfast 多线程合成基准（实测 12 线程约 70~85 fps）
    baseFps1080p = Math.min(140, Math.max(35, profile.cpuCores * 6.5));
  } else if (strategy === 'gpu') {
    // WebCodecs 全硬件路径基准（含 WebGL2 合成 + SharedImage + 编码 + 封装）
    baseFps1080p = profile.gpuTier === 'high' ? 115 : profile.gpuTier === 'medium' ? 24 : 18;
  } else if (strategy === 'hybrid') {
    const cpuBoost = Math.min(1.25, Math.max(0.85, profile.cpuCores / 12));
    const gpuBase = profile.gpuTier === 'high' ? 105 : profile.gpuTier === 'medium' ? 26 : 20;
    baseFps1080p = gpuBase * cpuBoost;
  } else {
    // WebCodecs 软件编码（OpenH264）保守基准
    baseFps1080p = Math.min(48, Math.max(16, profile.cpuCores * 2.5));
  }

  const effectiveFps = Math.max(8, baseFps1080p / Math.pow(pixelFactor, 0.85));
  const overheadSec = 1.5;
  return {
    seconds: Math.max(1, Math.ceil(totalFrames / effectiveFps + overheadSec)),
    calibrated,
  };
}

export function buildExportStrategyOptions(params: {
  profile: HardwareProfile;
  effectiveDurationSec: number;
  exportQuality: ExportQuality;
  sourceWidth: number;
  sourceHeight: number;
  hasAnnotations?: boolean;
}): ExportStrategyOption[] {
  const {
    profile,
    effectiveDurationSec,
    exportQuality,
    sourceWidth,
    sourceHeight,
    hasAnnotations = false,
  } = params;

  const defs: Array<{ id: ExportStrategy; name: string; subtitle: string }> = [
    {
      id: 'ffmpeg_cpu',
      name: 'FFmpeg CPU 多线程极速',
      subtitle: '原生多线程 libx264 合成编码，支持壁纸/圆角/阴影/剪辑与动态缩放',
    },
    {
      id: 'hybrid',
      name: 'CPU + GPU 异构协同',
      subtitle: '多核 CPU 软解 + GPU WebGL2 合成与硬编，支持全部特效与标注',
    },
    {
      id: 'gpu',
      name: 'GPU 全硬件加速',
      subtitle: '解码、合成与编码全程走 GPU，适合独立高性能显卡 / Apple Silicon',
    },
    {
      id: 'cpu',
      name: 'CPU 兼容稳定模式',
      subtitle: 'WebCodecs 软解软编，支持全部特效，规避老旧显卡驱动异常',
    },
  ];

  const options: ExportStrategyOption[] = defs.map((d) => {
    const est = estimateExportSeconds({
      strategy: d.id,
      profile,
      effectiveDurationSec,
      exportQuality,
      sourceWidth,
      sourceHeight,
    });
    const disabled = d.id === 'ffmpeg_cpu' && hasAnnotations;
    return {
      ...d,
      recommended: false,
      estimatedSeconds: est.seconds,
      calibrated: est.calibrated,
      disabled,
      disabledReason: disabled ? '当前含文字/图形标注，请使用上方支持标注的方案' : undefined,
    };
  });

  // 严格按预计耗时升序排列（不可用方案沉底），耗时最短的可用方案即为本机推荐默认方案
  options.sort((a, b) => {
    if (Boolean(a.disabled) !== Boolean(b.disabled)) return a.disabled ? 1 : -1;
    return a.estimatedSeconds - b.estimatedSeconds;
  });

  const fastestAvailable = options.find((o) => !o.disabled);
  if (fastestAvailable) {
    fastestAvailable.recommended = true;
  }

  return options;
}

export function formatEstimatedDuration(seconds: number): string {
  const s = Math.max(1, Math.round(seconds));
  if (s < 60) {
    return `约 ${s} 秒`;
  }
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  return rem > 0 ? `约 ${mins} 分 ${rem} 秒` : `约 ${mins} 分钟`;
}
