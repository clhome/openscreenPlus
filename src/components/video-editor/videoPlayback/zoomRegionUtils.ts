import type { ZoomRegion } from "../types";
import { smoothStep } from "./mathUtils";
import { TRANSITION_WINDOW_MS } from "./constants";

export function computeRegionStrength(
  region: ZoomRegion,
  timeMs: number,
  fadeInMs: number = TRANSITION_WINDOW_MS,
  fadeOutMs: number = TRANSITION_WINDOW_MS
) {
  const duration = region.endMs - region.startMs;
  if (duration <= 0 || timeMs <= region.startMs || timeMs >= region.endMs) {
    return 0;
  }

  // 淡入与淡出过渡完全限制在框体 [startMs, endMs] 内部；
  // 若淡入+淡出大于总时长，按比例缩放以保证平滑无跳变
  let inMs = Math.max(0, fadeInMs);
  let outMs = Math.max(0, fadeOutMs);
  const sum = inMs + outMs;
  if (sum > duration && sum > 0) {
    const ratio = duration / sum;
    inMs *= ratio;
    outMs *= ratio;
  }

  const fadeIn = inMs <= 0 ? 1 : smoothStep((timeMs - region.startMs) / inMs);
  const fadeOut = outMs <= 0 ? 1 : smoothStep((region.endMs - timeMs) / outMs);
  return Math.min(fadeIn, fadeOut);
}

// 计算缩放进入阶段的进度（0-1），用于鼠标扩散效果
export function computeZoomInProgress(
  region: ZoomRegion,
  timeMs: number,
  fadeInMs: number = TRANSITION_WINDOW_MS
): number {
  const duration = region.endMs - region.startMs;
  if (duration <= 0 || timeMs <= region.startMs) return 0;

  const inMs = Math.min(Math.max(0, fadeInMs), duration);
  if (inMs <= 0 || timeMs >= region.startMs + inMs) return 1;

  return smoothStep((timeMs - region.startMs) / inMs);
}

export function findDominantRegion(
  regions: ZoomRegion[],
  timeMs: number,
  fadeInMs: number = TRANSITION_WINDOW_MS,
  fadeOutMs: number = TRANSITION_WINDOW_MS
) {
  let bestRegion: ZoomRegion | null = null;
  let bestStrength = 0;

  for (const region of regions) {
    const strength = computeRegionStrength(region, timeMs, fadeInMs, fadeOutMs);
    if (strength > bestStrength) {
      bestStrength = strength;
      bestRegion = region;
    }
  }

  // 计算缩放进入进度
  const zoomInProgress = bestRegion ? computeZoomInProgress(bestRegion, timeMs, fadeInMs) : 0;

  return { region: bestRegion, strength: bestStrength, zoomInProgress };
}
