import {
  Application,
  Container,
  Sprite,
  Graphics,
  BlurFilter,
  Texture,
  ImageSource,
  type Filter,
} from 'pixi.js';
import type { ZoomRegion, CropRegion, AnnotationRegion, ZoomDepth } from '@/components/video-editor/types';
import { ZOOM_DEPTH_SCALES } from '@/components/video-editor/types';
import { findDominantRegion } from '@/components/video-editor/videoPlayback/zoomRegionUtils';
import { applyZoomTransform } from '@/components/video-editor/videoPlayback/zoomTransform';
import { DEFAULT_FOCUS, SMOOTHING_FACTOR, MIN_DELTA } from '@/components/video-editor/videoPlayback/constants';
import { clampFocusToStage as clampFocusToStageUtil } from '@/components/video-editor/videoPlayback/focusUtils';
import { renderAnnotations } from './annotationRenderer';
import { CasSharpenFilter } from './casFilter';

export interface FrameRenderConfig {
  width: number;
  height: number;
  wallpaper: string;
  zoomRegions: ZoomRegion[];
  showShadow: boolean;
  shadowIntensity: number;
  showBlur: boolean;
  motionBlurEnabled?: boolean;
  borderRadius?: number;
  padding?: number;
  cropRegion: CropRegion;
  videoWidth: number;
  videoHeight: number;
  annotationRegions?: AnnotationRegion[];
  previewWidth?: number;
  previewHeight?: number;
  /** 是否启用文字清晰度自适应锐化（默认开启） */
  sharpenEnabled?: boolean;
}

interface AnimationState {
  scale: number;
  focusX: number;
  focusY: number;
}

interface LayoutCache {
  stageSize: { width: number; height: number };
  videoSize: { width: number; height: number };
  baseScale: number;
  baseOffset: { x: number; y: number };
  maskRect: { x: number; y: number; width: number; height: number };
  scaledBorderRadius: number;
}

/**
 * 单 Pass 纯 GPU 帧渲染器（PixiJS v8 WebGL）：
 * 1. 背景（含可选模糊）预烘焙为单张静态 GPU 纹理，导出期间零重绘
 * 2. 3 层柔和圆角阴影预烘焙为静态 GPU 纹理，彻底消除每帧 2D Canvas drop-shadow 瓶颈
 * 3. 视频纹理复用 ImageSource 原地更新，消除每帧 Texture 分配与 GC
 * 4. 缩放时自动启用 CAS 对比度自适应锐化滤镜，大幅提升文字与 UI 边缘清晰度
 * 5. 标注层按需增量重绘，无变化时零开销
 */
export class FrameRenderer {
  private app: Application | null = null;
  private backgroundSprite: Sprite | null = null;
  private backgroundTexture: Texture | null = null;
  private cameraContainer: Container | null = null;
  private shadowSprite: Sprite | null = null;
  private shadowTexture: Texture | null = null;
  private videoContainer: Container | null = null;
  private videoSprite: Sprite | null = null;
  private videoImageSource: ImageSource | null = null;
  private videoTexture: Texture | null = null;
  private maskGraphics: Graphics | null = null;
  private blurFilter: BlurFilter | null = null;
  private casFilter: CasSharpenFilter | null = null;
  private annotationCanvas: HTMLCanvasElement | null = null;
  private annotationCtx: CanvasRenderingContext2D | null = null;
  private annotationSource: ImageSource | null = null;
  private annotationTexture: Texture | null = null;
  private annotationSprite: Sprite | null = null;
  private lastAnnotationSignature = '';

  private config: FrameRenderConfig;
  private animationState: AnimationState;
  private layoutCache: LayoutCache | null = null;
  private currentVideoTime = 0;

  constructor(config: FrameRenderConfig) {
    this.config = config;
    this.animationState = {
      scale: 1,
      focusX: DEFAULT_FOCUS.cx,
      focusY: DEFAULT_FOCUS.cy,
    };
  }

  async initialize(): Promise<void> {
    const canvas = document.createElement('canvas');
    canvas.width = this.config.width;
    canvas.height = this.config.height;

    this.app = new Application();
    await this.app.init({
      canvas,
      width: this.config.width,
      height: this.config.height,
      backgroundAlpha: 1,
      backgroundColor: 0x000000,
      antialias: false,
      resolution: 1,
      autoDensity: false,
      preference: 'webgl',
    });

    // 1. 预烘焙静态背景纹理（含可选模糊）
    await this.setupBackground();
    if (this.backgroundSprite) {
      this.app.stage.addChild(this.backgroundSprite);
    }

    // 2. 构建相机与视频容器层级
    this.cameraContainer = new Container();
    this.videoContainer = new Container();
    this.app.stage.addChild(this.cameraContainer);

    // 预先计算固定布局参数
    this.computeLayout();

    // 3. 预烘焙静态多层圆角阴影纹理（放在 videoContainer 下方，随 cameraContainer 同步缩放）
    if (this.config.showShadow && this.config.shadowIntensity > 0 && this.layoutCache) {
      this.setupBakedShadow(this.layoutCache);
      if (this.shadowSprite) {
        this.cameraContainer.addChild(this.shadowSprite);
      }
    }

    this.cameraContainer.addChild(this.videoContainer);

    // 4. 运动模糊与 CAS 锐化滤镜
    this.blurFilter = new BlurFilter();
    this.blurFilter.quality = 3;
    this.blurFilter.resolution = 1;
    this.blurFilter.blur = 0;

    const filters: Filter[] = [this.blurFilter];
    if (this.config.sharpenEnabled !== false) {
      this.casFilter = new CasSharpenFilter(0.42);
      filters.push(this.casFilter);
    }
    this.videoContainer.filters = filters;

    // 5. 圆角裁剪遮罩（布局固定，只需构建一次）
    this.maskGraphics = new Graphics();
    this.videoContainer.addChild(this.maskGraphics);
    this.videoContainer.mask = this.maskGraphics;
    if (this.layoutCache) {
      const { width: w, height: h } = this.layoutCache.maskRect;
      this.maskGraphics.roundRect(0, 0, w, h, this.layoutCache.scaledBorderRadius);
      this.maskGraphics.fill({ color: 0xffffff });
      this.videoContainer.x = this.layoutCache.baseOffset.x;
      this.videoContainer.y = this.layoutCache.baseOffset.y;
    }

    // 6. 标注叠加层（仅在存在标注时初始化）
    if (this.config.annotationRegions && this.config.annotationRegions.length > 0) {
      this.annotationCanvas = document.createElement('canvas');
      this.annotationCanvas.width = this.config.width;
      this.annotationCanvas.height = this.config.height;
      this.annotationCtx = this.annotationCanvas.getContext('2d');
      this.annotationSource = new ImageSource({
        resource: this.annotationCanvas,
        scaleMode: 'linear',
      });
      this.annotationTexture = new Texture({ source: this.annotationSource });
      this.annotationSprite = new Sprite(this.annotationTexture);
      this.annotationSprite.visible = false;
      this.app.stage.addChild(this.annotationSprite);
    }
  }

  private computeLayout(): void {
    const { width, height, cropRegion, borderRadius = 0, padding = 0, videoWidth, videoHeight } = this.config;

    const croppedVideoWidth = Math.max(1, videoWidth * cropRegion.width);
    const croppedVideoHeight = Math.max(1, videoHeight * cropRegion.height);

    // Padding 为百分比 (0-100)，50% 约对应 0.8 缩放
    const paddingScale = 1.0 - (padding / 100) * 0.4;
    const viewportWidth = width * paddingScale;
    const viewportHeight = height * paddingScale;
    const scale = Math.min(viewportWidth / croppedVideoWidth, viewportHeight / croppedVideoHeight);

    const croppedDisplayWidth = croppedVideoWidth * scale;
    const croppedDisplayHeight = croppedVideoHeight * scale;
    const centerOffsetX = (width - croppedDisplayWidth) / 2;
    const centerOffsetY = (height - croppedDisplayHeight) / 2;

    const previewWidth = this.config.previewWidth || 1920;
    const previewHeight = this.config.previewHeight || 1080;
    const canvasScaleFactor = Math.min(width / previewWidth, height / previewHeight);
    const scaledBorderRadius = borderRadius * canvasScaleFactor;

    this.layoutCache = {
      stageSize: { width, height },
      videoSize: { width: croppedVideoWidth, height: croppedVideoHeight },
      baseScale: scale,
      baseOffset: { x: centerOffsetX, y: centerOffsetY },
      maskRect: {
        x: centerOffsetX,
        y: centerOffsetY,
        width: croppedDisplayWidth,
        height: croppedDisplayHeight,
      },
      scaledBorderRadius,
    };
  }

  /**
   * 预烘焙多层柔和圆角阴影为静态 GPU 纹理（仅初始化执行一次）
   */
  private setupBakedShadow(layout: LayoutCache): void {
    const intensity = this.config.shadowIntensity;
    const { x, y, width: rectW, height: rectH } = layout.maskRect;
    const radius = layout.scaledBorderRadius;

    const baseBlur1 = 48 * intensity;
    const baseBlur2 = 16 * intensity;
    const baseBlur3 = 8 * intensity;
    const baseAlpha1 = 0.7 * intensity;
    const baseAlpha2 = 0.5 * intensity;
    const baseAlpha3 = 0.3 * intensity;
    const baseOffset = 12 * intensity;

    // 预留足够的外扩边距，避免阴影被裁切
    const margin = Math.ceil(baseBlur1 * 2.5 + baseOffset + 16);
    const shadowCanvas = document.createElement('canvas');
    shadowCanvas.width = Math.ceil(rectW + margin * 2);
    shadowCanvas.height = Math.ceil(rectH + margin * 2);

    const ctx = shadowCanvas.getContext('2d');
    if (!ctx) return;

    const drawRoundedRectPath = (c: CanvasRenderingContext2D, rx: number, ry: number, rw: number, rh: number, r: number) => {
      const clampedR = Math.min(r, rw / 2, rh / 2);
      c.beginPath();
      c.moveTo(rx + clampedR, ry);
      c.arcTo(rx + rw, ry, rx + rw, ry + rh, clampedR);
      c.arcTo(rx + rw, ry + rh, rx, ry + rh, clampedR);
      c.arcTo(rx, ry + rh, rx, ry, clampedR);
      c.arcTo(rx, ry, rx + rw, ry, clampedR);
      c.closePath();
    };

    ctx.save();
    ctx.filter =
      `drop-shadow(0 ${baseOffset}px ${baseBlur1}px rgba(0,0,0,${baseAlpha1})) ` +
      `drop-shadow(0 ${baseOffset / 3}px ${baseBlur2}px rgba(0,0,0,${baseAlpha2})) ` +
      `drop-shadow(0 ${baseOffset / 6}px ${baseBlur3}px rgba(0,0,0,${baseAlpha3}))`;
    ctx.fillStyle = '#000000';
    drawRoundedRectPath(ctx, margin, margin, rectW, rectH, radius);
    ctx.fill();
    ctx.restore();

    // 掏空中心区域，仅保留外部阴影光晕，避免边缘半透明混叠
    ctx.save();
    ctx.globalCompositeOperation = 'destination-out';
    drawRoundedRectPath(ctx, margin, margin, rectW, rectH, radius);
    ctx.fill();
    ctx.restore();

    const shadowSource = new ImageSource({
      resource: shadowCanvas,
      scaleMode: 'linear',
    });
    this.shadowTexture = new Texture({ source: shadowSource });
    this.shadowSprite = new Sprite(this.shadowTexture);
    this.shadowSprite.x = x - margin;
    this.shadowSprite.y = y - margin;
  }

  private async setupBackground(): Promise<void> {
    const wallpaper = this.config.wallpaper;
    const bgCanvas = document.createElement('canvas');
    bgCanvas.width = this.config.width;
    bgCanvas.height = this.config.height;
    const bgCtx = bgCanvas.getContext('2d');
    if (!bgCtx) return;

    const drawToCtx = async (targetCtx: CanvasRenderingContext2D) => {
      if (
        wallpaper.startsWith('file://') ||
        wallpaper.startsWith('data:') ||
        wallpaper.startsWith('/') ||
        wallpaper.startsWith('http')
      ) {
        const img = new Image();
        let imageUrl: string;
        if (wallpaper.startsWith('http')) {
          imageUrl = wallpaper;
          if (!imageUrl.startsWith(window.location.origin)) {
            img.crossOrigin = 'anonymous';
          }
        } else if (wallpaper.startsWith('file://') || wallpaper.startsWith('data:')) {
          imageUrl = wallpaper;
        } else {
          imageUrl = window.location.origin + wallpaper;
        }

        await new Promise<void>((resolve, reject) => {
          img.onload = () => resolve();
          img.onerror = (err) => {
            console.error('[FrameRenderer] Failed to load background image:', imageUrl, err);
            reject(new Error(`Failed to load background image: ${imageUrl}`));
          };
          img.src = imageUrl;
        });

        const imgAspect = img.width / img.height;
        const canvasAspect = this.config.width / this.config.height;

        let drawWidth: number;
        let drawHeight: number;
        let drawX: number;
        let drawY: number;

        if (imgAspect > canvasAspect) {
          drawHeight = this.config.height;
          drawWidth = drawHeight * imgAspect;
          drawX = (this.config.width - drawWidth) / 2;
          drawY = 0;
        } else {
          drawWidth = this.config.width;
          drawHeight = drawWidth / imgAspect;
          drawX = 0;
          drawY = (this.config.height - drawHeight) / 2;
        }

        targetCtx.drawImage(img, drawX, drawY, drawWidth, drawHeight);
      } else if (wallpaper.startsWith('#')) {
        targetCtx.fillStyle = wallpaper;
        targetCtx.fillRect(0, 0, this.config.width, this.config.height);
      } else if (wallpaper.startsWith('linear-gradient') || wallpaper.startsWith('radial-gradient')) {
        const gradientMatch = wallpaper.match(/(linear|radial)-gradient\((.+)\)/);
        if (gradientMatch) {
          const [, type, params] = gradientMatch;
          const parts = params.split(',').map((s) => s.trim());
          const colorStops = parts
            .filter((part) => !part.startsWith('to ') && !part.includes('deg'))
            .map((part) => part.match(/^(#[0-9a-fA-F]{3,8}|rgba?\([^)]+\)|[a-z]+)/)?.[1])
            .filter((c): c is string => Boolean(c));

          const gradient =
            type === 'linear'
              ? targetCtx.createLinearGradient(0, 0, 0, this.config.height)
              : targetCtx.createRadialGradient(
                  this.config.width / 2,
                  this.config.height / 2,
                  0,
                  this.config.width / 2,
                  this.config.height / 2,
                  Math.max(this.config.width, this.config.height) / 2
                );

          colorStops.forEach((color, idx) => {
            const pos = colorStops.length > 1 ? idx / (colorStops.length - 1) : 0;
            gradient.addColorStop(pos, color);
          });

          targetCtx.fillStyle = gradient;
          targetCtx.fillRect(0, 0, this.config.width, this.config.height);
        } else {
          targetCtx.fillStyle = '#000000';
          targetCtx.fillRect(0, 0, this.config.width, this.config.height);
        }
      } else {
        targetCtx.fillStyle = wallpaper || '#000000';
        targetCtx.fillRect(0, 0, this.config.width, this.config.height);
      }
    };

    try {
      if (this.config.showBlur) {
        // 离线烘焙模糊背景（扩大绘制边界避免边缘露黑）
        const rawBg = document.createElement('canvas');
        rawBg.width = this.config.width;
        rawBg.height = this.config.height;
        const rawCtx = rawBg.getContext('2d')!;
        await drawToCtx(rawCtx);

        bgCtx.save();
        bgCtx.filter = 'blur(8px)';
        const bleed = 16;
        bgCtx.drawImage(
          rawBg,
          -bleed,
          -bleed,
          this.config.width + bleed * 2,
          this.config.height + bleed * 2
        );
        bgCtx.restore();
      } else {
        await drawToCtx(bgCtx);
      }
    } catch (error) {
      console.error('[FrameRenderer] Error setting up background, using fallback:', error);
      bgCtx.fillStyle = '#000000';
      bgCtx.fillRect(0, 0, this.config.width, this.config.height);
    }

    const bgSource = new ImageSource({
      resource: bgCanvas,
      scaleMode: 'linear',
    });
    this.backgroundTexture = new Texture({ source: bgSource });
    this.backgroundSprite = new Sprite(this.backgroundTexture);
    this.backgroundSprite.width = this.config.width;
    this.backgroundSprite.height = this.config.height;
  }

  async renderFrame(videoFrame: VideoFrame, timestamp: number): Promise<void> {
    if (!this.app || !this.videoContainer || !this.cameraContainer || !this.layoutCache) {
      throw new Error('Renderer not initialized');
    }

    this.currentVideoTime = timestamp / 1_000_000;

    // 复用单个 GPU ImageSource 更新视频帧，避免每帧分配/销毁纹理
    if (!this.videoSprite || !this.videoImageSource) {
      this.videoImageSource = new ImageSource({
        resource: videoFrame as unknown as HTMLCanvasElement,
        scaleMode: 'linear',
        autoGenerateMipmaps: false,
      });
      this.videoTexture = new Texture({ source: this.videoImageSource });
      this.videoSprite = new Sprite(this.videoTexture);

      const { baseScale } = this.layoutCache;
      const { videoWidth, videoHeight, cropRegion } = this.config;
      this.videoSprite.width = videoWidth * baseScale;
      this.videoSprite.height = videoHeight * baseScale;
      this.videoSprite.x = -cropRegion.x * videoWidth * baseScale;
      this.videoSprite.y = -cropRegion.y * videoHeight * baseScale;

      this.videoContainer.addChildAt(this.videoSprite, 0);
    } else {
      this.videoImageSource.resource = videoFrame as unknown as HTMLCanvasElement;
      this.videoImageSource.update();
    }

    const timeMs = this.currentVideoTime * 1000;
    const motionIntensity = this.updateAnimationState(timeMs);

    // 根据实际缩放比例动态调节 CAS 锐化强度并动态开关空跑 Filter（省下 1~2 次全屏 GPU Pass 与显存）
    if (this.casFilter) {
      const effectiveScale = this.layoutCache.baseScale * this.animationState.scale;
      const needsSharpen = Math.abs(effectiveScale - 1.0) > 0.02;
      const sharpness = needsSharpen ? (effectiveScale < 1.0 ? 0.45 : 0.32) : 0.0;
      this.casFilter.sharpness = sharpness;
      this.casFilter.enabled = sharpness > 0.001;
    }

    applyZoomTransform({
      cameraContainer: this.cameraContainer,
      blurFilter: this.blurFilter,
      stageSize: this.layoutCache.stageSize,
      baseMask: this.layoutCache.maskRect,
      zoomScale: this.animationState.scale,
      focusX: this.animationState.focusX,
      focusY: this.animationState.focusY,
      motionIntensity,
      isPlaying: true,
      motionBlurEnabled: this.config.motionBlurEnabled ?? true,
    });

    if (this.blurFilter) {
      this.blurFilter.enabled = this.blurFilter.blur > 0.01;
    }

    // 增量更新标注层（仅当当前可见标注集合发生变化时重绘）
    await this.updateAnnotationsIfNeeded(timeMs);

    // 单 Pass GPU 渲染输出到 WebGL Canvas
    this.app.renderer.render(this.app.stage);
  }

  private async updateAnnotationsIfNeeded(timeMs: number): Promise<void> {
    if (
      !this.config.annotationRegions ||
      this.config.annotationRegions.length === 0 ||
      !this.annotationCanvas ||
      !this.annotationCtx ||
      !this.annotationSource ||
      !this.annotationSprite
    ) {
      return;
    }

    const activeAnnotations = this.config.annotationRegions.filter(
      (a) => timeMs >= a.startMs && timeMs <= a.endMs
    );

    if (activeAnnotations.length === 0) {
      this.annotationSprite.visible = false;
      this.lastAnnotationSignature = '';
      return;
    }

    const signature = activeAnnotations.map((a) => a.id).join('|');
    this.annotationSprite.visible = true;

    if (signature === this.lastAnnotationSignature) {
      return;
    }

    this.lastAnnotationSignature = signature;
    this.annotationCtx.clearRect(0, 0, this.config.width, this.config.height);

    const previewWidth = this.config.previewWidth || 1920;
    const previewHeight = this.config.previewHeight || 1080;
    const scaleFactor = (this.config.width / previewWidth + this.config.height / previewHeight) / 2;

    await renderAnnotations(
      this.annotationCtx,
      activeAnnotations,
      this.config.width,
      this.config.height,
      timeMs,
      scaleFactor
    );

    this.annotationSource.update();
  }

  private clampFocusToStage(focus: { cx: number; cy: number }, depth: ZoomDepth): { cx: number; cy: number } {
    if (!this.layoutCache) return focus;
    return clampFocusToStageUtil(focus, depth, this.layoutCache.stageSize);
  }

  private updateAnimationState(timeMs: number): number {
    if (!this.cameraContainer || !this.layoutCache) return 0;

    const { region, strength } = findDominantRegion(this.config.zoomRegions, timeMs);

    const defaultFocus = DEFAULT_FOCUS;
    let targetScaleFactor = 1;
    let targetFocus = { ...defaultFocus };

    if (region && strength > 0) {
      const zoomScale = ZOOM_DEPTH_SCALES[region.depth];
      const regionFocus = this.clampFocusToStage(region.focus, region.depth);

      targetScaleFactor = 1 + (zoomScale - 1) * strength;
      targetFocus = {
        cx: defaultFocus.cx + (regionFocus.cx - defaultFocus.cx) * strength,
        cy: defaultFocus.cy + (regionFocus.cy - defaultFocus.cy) * strength,
      };
    }

    const state = this.animationState;
    const prevScale = state.scale;
    const prevFocusX = state.focusX;
    const prevFocusY = state.focusY;

    const scaleDelta = targetScaleFactor - state.scale;
    const focusXDelta = targetFocus.cx - state.focusX;
    const focusYDelta = targetFocus.cy - state.focusY;

    const nextScale = Math.abs(scaleDelta) > MIN_DELTA ? prevScale + scaleDelta * SMOOTHING_FACTOR : targetScaleFactor;
    const nextFocusX = Math.abs(focusXDelta) > MIN_DELTA ? prevFocusX + focusXDelta * SMOOTHING_FACTOR : targetFocus.cx;
    const nextFocusY = Math.abs(focusYDelta) > MIN_DELTA ? prevFocusY + focusYDelta * SMOOTHING_FACTOR : targetFocus.cy;

    state.scale = nextScale;
    state.focusX = nextFocusX;
    state.focusY = nextFocusY;

    return Math.max(
      Math.abs(nextScale - prevScale),
      Math.abs(nextFocusX - prevFocusX),
      Math.abs(nextFocusY - prevFocusY)
    );
  }

  getCanvas(): HTMLCanvasElement {
    if (!this.app) {
      throw new Error('Renderer not initialized');
    }
    return this.app.canvas as HTMLCanvasElement;
  }

  destroy(): void {
    if (this.videoTexture) {
      this.videoTexture.destroy(true);
      this.videoTexture = null;
    }
    this.videoImageSource = null;
    this.videoSprite = null;

    if (this.backgroundTexture) {
      this.backgroundTexture.destroy(true);
      this.backgroundTexture = null;
    }
    this.backgroundSprite = null;

    if (this.shadowTexture) {
      this.shadowTexture.destroy(true);
      this.shadowTexture = null;
    }
    this.shadowSprite = null;

    if (this.annotationTexture) {
      this.annotationTexture.destroy(true);
      this.annotationTexture = null;
    }
    this.annotationSource = null;
    this.annotationSprite = null;
    this.annotationCanvas = null;
    this.annotationCtx = null;

    if (this.app) {
      this.app.destroy(true, { children: true, texture: true, textureSource: true });
      this.app = null;
    }
    this.cameraContainer = null;
    this.videoContainer = null;
    this.maskGraphics = null;
    this.blurFilter = null;
    this.casFilter = null;
    this.layoutCache = null;
  }
}
