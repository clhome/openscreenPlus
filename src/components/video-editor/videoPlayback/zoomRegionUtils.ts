import type { ZoomRegion } from "../types";
import { smoothStep } from "./mathUtils";
import { TRANSITION_WINDOW_MS } from "./constants";

export function computeRegionStrength(region: ZoomRegion, timeMs: number) {
  const duration = region.endMs - region.startMs;
  if (duration <= 0 || timeMs <= region.startMs || timeMs >= region.endMs) {
    return 0;
  }

  // 淡入与淡出过渡完全限制在框体 [startMs, endMs] 内部：
  // 框体开始时才开始放大，框体结束时已完全恢复至 1.0x
  const transitionMs = Math.min(TRANSITION_WINDOW_MS, duration / 2);
  if (transitionMs <= 0) {
    return 1;
  }

  const fadeIn = smoothStep((timeMs - region.startMs) / transitionMs);
  const fadeOut = smoothStep((region.endMs - timeMs) / transitionMs);
  return Math.min(fadeIn, fadeOut);
}

// 计算缩放进入阶段的进度（0-1），用于鼠标扩散效果
export function computeZoomInProgress(region: ZoomRegion, timeMs: number): number {
  const duration = region.endMs - region.startMs;
  if (duration <= 0 || timeMs <= region.startMs) return 0;

  const transitionMs = Math.min(TRANSITION_WINDOW_MS, duration / 2);
  if (transitionMs <= 0 || timeMs >= region.startMs + transitionMs) return 1;

  return smoothStep((timeMs - region.startMs) / transitionMs);
}

export function findDominantRegion(regions: ZoomRegion[], timeMs: number) {
  let bestRegion: ZoomRegion | null = null;
  let bestStrength = 0;

  for (const region of regions) {
    const strength = computeRegionStrength(region, timeMs);
    if (strength > bestStrength) {
      bestStrength = strength;
      bestRegion = region;
    }
  }

  // 计算缩放进入进度
  const zoomInProgress = bestRegion ? computeZoomInProgress(bestRegion, timeMs) : 0;

  return { region: bestRegion, strength: bestStrength, zoomInProgress };
}
