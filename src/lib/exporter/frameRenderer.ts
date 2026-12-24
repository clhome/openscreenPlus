import type { ZoomRegion, CropRegion, AnnotationRegion, ZoomDepth } from '@/components/video-editor/types';
import { ZOOM_DEPTH_SCALES } from '@/components/video-editor/types';
import { findDominantRegion } from '@/components/video-editor/videoPlayback/zoomRegionUtils';
import { DEFAULT_FOCUS } from '@/components/video-editor/videoPlayback/constants';
import { clampFocusToStage as clampFocusToStageUtil } from '@/components/video-editor/videoPlayback/focusUtils';
import { renderAnnotations } from './annotationRenderer';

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
  sharpenEnabled?: boolean;
  zoomFadeInMs?: number;
  zoomFadeOutMs?: number;
}

interface AnimationState {
  scale: number;
  focusX: number;
  focusY: number;
}

interface LayoutCache {
  stageSize: { width: number; height: number };
  maskRect: { x: number; y: number; width: number; height: number };
  scaledBorderRadius: number;
  cropRect: { x: number; y: number; width: number; height: number };
}

const VERTEX_SHADER_SRC = `#version 300 es
precision highp float;
const vec2 POS[4] = vec2[4](
  vec2(-1.0,  1.0),
  vec2(-1.0, -1.0),
  vec2( 1.0,  1.0),
  vec2( 1.0, -1.0)
);
const vec2 UV[4] = vec2[4](
  vec2(0.0, 0.0),
  vec2(0.0, 1.0),
  vec2(1.0, 0.0),
  vec2(1.0, 1.0)
);
out vec2 vUv;
void main() {
  vUv = UV[gl_VertexID];
  gl_Position = vec4(POS[gl_VertexID], 0.0, 1.0);
}
`;

const FRAGMENT_SHADER_SRC = `#version 300 es
precision highp float;

in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uBgTex;
uniform sampler2D uShadowTex;
uniform sampler2D uVideoTex;
uniform sampler2D uAnnotTex;

uniform vec2 uResolution;
uniform vec2 uCameraOffset;
uniform float uZoomScale;
uniform vec4 uVideoRect;   // (x, y, w, h) in stage pixels
uniform float uRadius;     // rounded corner radius in stage pixels
uniform vec4 uCropRect;    // normalized (x, y, w, h)
uniform vec4 uShadowRect;  // (x, y, w, h) in stage pixels
uniform float uHasShadow;
uniform float uHasAnnot;

float sdRoundedBox(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + vec2(r);
  return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
}

void main() {
  // 1. 静态预烘焙背景
  vec4 color = texture(uBgTex, vUv);

  // 2. 逆向相机缩放变换（屏幕像素 -> 舞台像素）
  vec2 screenP = vUv * uResolution;
  vec2 stageP = (screenP - uCameraOffset) / uZoomScale;

  // 3. 预烘焙多层圆角阴影（Premultiplied Alpha 混合）
  if (uHasShadow > 0.5) {
    vec2 shadowUv = (stageP - uShadowRect.xy) / uShadowRect.zw;
    if (shadowUv.x >= 0.0 && shadowUv.x <= 1.0 && shadowUv.y >= 0.0 && shadowUv.y <= 1.0) {
      vec4 sh = texture(uShadowTex, shadowUv);
      color.rgb = sh.rgb + color.rgb * (1.0 - sh.a);
    }
  }

  // 4. SDF 抗锯齿圆角裁剪 + 零拷贝 VideoFrame 纹理采样
  vec2 halfSize = uVideoRect.zw * 0.5;
  vec2 center = uVideoRect.xy + halfSize;
  float r = min(uRadius, min(halfSize.x, halfSize.y));
  float dist = sdRoundedBox(stageP - center, halfSize, r);
  float aa = max(0.75 / uZoomScale, 0.5);
  float videoMask = 1.0 - smoothstep(-aa, aa, dist);

  if (videoMask > 0.001) {
    vec2 localUv = clamp((stageP - uVideoRect.xy) / uVideoRect.zw, 0.0, 1.0);
    vec2 vidUv = uCropRect.xy + localUv * uCropRect.zw;
    vec4 vid = texture(uVideoTex, vidUv);
    color.rgb = mix(color.rgb, vid.rgb, videoMask);
  }

  // 5. 可选标注叠加层（Premultiplied Alpha 混合）
  if (uHasAnnot > 0.5) {
    vec4 ann = texture(uAnnotTex, vUv);
    color.rgb = ann.rgb + color.rgb * (1.0 - ann.a);
  }

  fragColor = vec4(color.rgb, 1.0);
}
`;

/**
 * 单 Pass 纯 GPU WebGL2 帧渲染器（零 CPU 回读、零 PixiJS、零 Canvas2D clip）：
 * 1. 每帧仅调用 gl.texImage2D(..., videoFrame) + 1 次全屏四边形绘制，单帧耗时 < 0.5ms
 * 2. new VideoFrame(webglCanvas) 在 Chromium 中通过 SharedImage 零拷贝直通硬件编码器
 * 3. 背景、多层圆角阴影离线预烘焙一次，圆角由片元着色器 SDF 精确抗锯齿裁出
 */
export class FrameRenderer {
  private canvas: HTMLCanvasElement | null = null;
  private gl: WebGL2RenderingContext | null = null;
  private program: WebGLProgram | null = null;
  private vao: WebGLVertexArrayObject | null = null;

  private bgTex: WebGLTexture | null = null;
  private shadowTex: WebGLTexture | null = null;
  private videoTex: WebGLTexture | null = null;
  private videoTexWidth = 0;
  private videoTexHeight = 0;
  private annotTex: WebGLTexture | null = null;

  private uCameraOffsetLoc: WebGLUniformLocation | null = null;
  private uZoomScaleLoc: WebGLUniformLocation | null = null;
  private uHasAnnotLoc: WebGLUniformLocation | null = null;

  private shadowRect = { x: 0, y: 0, width: 1, height: 1 };
  private hasShadow = false;

  private annotationCanvas: HTMLCanvasElement | null = null;
  private annotationCtx: CanvasRenderingContext2D | null = null;
  private hasActiveAnnotations = false;
  private lastAnnotationSignature = '';

  private config: FrameRenderConfig;
  private animationState: AnimationState;
  private layoutCache: LayoutCache | null = null;

  constructor(config: FrameRenderConfig) {
    this.config = config;
    this.animationState = {
      scale: 1,
      focusX: DEFAULT_FOCUS.cx,
      focusY: DEFAULT_FOCUS.cy,
    };
  }

  async initialize(): Promise<void> {
    this.canvas = document.createElement('canvas');
    this.canvas.width = this.config.width;
    this.canvas.height = this.config.height;

    const gl = this.canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance',
    });
    if (!gl) {
      throw new Error('WebGL2 context is required for high-speed export');
    }
    this.gl = gl;

    this.computeLayout();
    this.initWebGLProgram(gl);

    // 1. 预烘焙并上传静态背景纹理
    const bgCanvas = await this.createBackgroundCanvas();
    this.bgTex = this.createTexture(gl, bgCanvas, false);

    // 2. 预烘焙并上传多层圆角阴影纹理（Premultiplied Alpha）
    if (this.config.showShadow && this.config.shadowIntensity > 0 && this.layoutCache) {
      const shadowCanvas = this.createBakedShadowCanvas(this.layoutCache);
      if (shadowCanvas) {
        this.shadowTex = this.createTexture(gl, shadowCanvas, true);
        this.hasShadow = true;
      }
    }
    if (!this.shadowTex) {
      this.shadowTex = this.createEmptyTexture(gl);
    }

    // 3. 创建可复用的 VideoFrame 纹理与可选标注纹理
    this.videoTex = this.createEmptyTexture(gl);
    this.annotTex = this.createEmptyTexture(gl);

    if (this.config.annotationRegions && this.config.annotationRegions.length > 0) {
      this.annotationCanvas = document.createElement('canvas');
      this.annotationCanvas.width = this.config.width;
      this.annotationCanvas.height = this.config.height;
      this.annotationCtx = this.annotationCanvas.getContext('2d');
    }

    // 绑定固定纹理单元与常量 Uniform（整个导出过程只需设置一次）
    gl.viewport(0, 0, this.config.width, this.config.height);
    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.bgTex);
    gl.uniform1i(gl.getUniformLocation(this.program!, 'uBgTex'), 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.shadowTex);
    gl.uniform1i(gl.getUniformLocation(this.program!, 'uShadowTex'), 1);

    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.videoTex);
    gl.uniform1i(gl.getUniformLocation(this.program!, 'uVideoTex'), 2);

    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, this.annotTex);
    gl.uniform1i(gl.getUniformLocation(this.program!, 'uAnnotTex'), 3);

    const layout = this.layoutCache!;
    gl.uniform2f(gl.getUniformLocation(this.program!, 'uResolution'), this.config.width, this.config.height);
    gl.uniform4f(
      gl.getUniformLocation(this.program!, 'uVideoRect'),
      layout.maskRect.x,
      layout.maskRect.y,
      layout.maskRect.width,
      layout.maskRect.height
    );
    gl.uniform1f(gl.getUniformLocation(this.program!, 'uRadius'), layout.scaledBorderRadius);
    gl.uniform4f(
      gl.getUniformLocation(this.program!, 'uCropRect'),
      layout.cropRect.x,
      layout.cropRect.y,
      layout.cropRect.width,
      layout.cropRect.height
    );
    gl.uniform4f(
      gl.getUniformLocation(this.program!, 'uShadowRect'),
      this.shadowRect.x,
      this.shadowRect.y,
      this.shadowRect.width,
      this.shadowRect.height
    );
    gl.uniform1f(gl.getUniformLocation(this.program!, 'uHasShadow'), this.hasShadow ? 1.0 : 0.0);

    this.uCameraOffsetLoc = gl.getUniformLocation(this.program!, 'uCameraOffset');
    this.uZoomScaleLoc = gl.getUniformLocation(this.program!, 'uZoomScale');
    this.uHasAnnotLoc = gl.getUniformLocation(this.program!, 'uHasAnnot');
  }

  private initWebGLProgram(gl: WebGL2RenderingContext): void {
    const compile = (type: number, src: string) => {
      const sh = gl.createShader(type)!;
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        const log = gl.getShaderInfoLog(sh);
        gl.deleteShader(sh);
        throw new Error(`WebGL2 shader compile failed: ${log}`);
      }
      return sh;
    };

    const vs = compile(gl.VERTEX_SHADER, VERTEX_SHADER_SRC);
    const fs = compile(gl.FRAGMENT_SHADER, FRAGMENT_SHADER_SRC);
    const prog = gl.createProgram()!;
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);

    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(prog);
      gl.deleteProgram(prog);
      throw new Error(`WebGL2 program link failed: ${log}`);
    }

    this.program = prog;
    this.vao = gl.createVertexArray();
  }

  private createTexture(gl: WebGL2RenderingContext, source: HTMLCanvasElement, premultiply: boolean): WebGLTexture {
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, premultiply ? 1 : 0);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0);
    return tex;
  }

  private createEmptyTexture(gl: WebGL2RenderingContext): WebGLTexture {
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 0]));
    return tex;
  }

  private computeLayout(): void {
    const { width, height, cropRegion, borderRadius = 0, padding = 0, videoWidth, videoHeight } = this.config;

    const croppedVideoWidth = Math.max(1, videoWidth * cropRegion.width);
    const croppedVideoHeight = Math.max(1, videoHeight * cropRegion.height);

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
      maskRect: {
        x: centerOffsetX,
        y: centerOffsetY,
        width: croppedDisplayWidth,
        height: croppedDisplayHeight,
      },
      scaledBorderRadius,
      cropRect: {
        x: cropRegion.x,
        y: cropRegion.y,
        width: cropRegion.width,
        height: cropRegion.height,
      },
    };
  }

  private createBakedShadowCanvas(layout: LayoutCache): HTMLCanvasElement | null {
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

    const margin = Math.ceil(baseBlur1 * 2.5 + baseOffset + 16);
    const shadowCanvas = document.createElement('canvas');
    shadowCanvas.width = Math.ceil(rectW + margin * 2);
    shadowCanvas.height = Math.ceil(rectH + margin * 2);

    const ctx = shadowCanvas.getContext('2d');
    if (!ctx) return null;

    const drawRoundedRect = (c: CanvasRenderingContext2D, rx: number, ry: number, rw: number, rh: number, r: number) => {
      const cr = Math.max(0, Math.min(r, rw / 2, rh / 2));
      c.beginPath();
      c.moveTo(rx + cr, ry);
      c.arcTo(rx + rw, ry, rx + rw, ry + rh, cr);
      c.arcTo(rx + rw, ry + rh, rx, ry + rh, cr);
      c.arcTo(rx, ry + rh, rx, ry, cr);
      c.arcTo(rx, ry, rx + rw, ry, cr);
      c.closePath();
    };

    ctx.save();
    ctx.filter =
      `drop-shadow(0 ${baseOffset}px ${baseBlur1}px rgba(0,0,0,${baseAlpha1})) ` +
      `drop-shadow(0 ${baseOffset / 3}px ${baseBlur2}px rgba(0,0,0,${baseAlpha2})) ` +
      `drop-shadow(0 ${baseOffset / 6}px ${baseBlur3}px rgba(0,0,0,${baseAlpha3}))`;
    ctx.fillStyle = '#000000';
    drawRoundedRect(ctx, margin, margin, rectW, rectH, radius);
    ctx.fill();
    ctx.restore();

    ctx.save();
    ctx.globalCompositeOperation = 'destination-out';
    drawRoundedRect(ctx, margin, margin, rectW, rectH, radius);
    ctx.fill();
    ctx.restore();

    this.shadowRect = {
      x: x - margin,
      y: y - margin,
      width: shadowCanvas.width,
      height: shadowCanvas.height,
    };
    return shadowCanvas;
  }

  private async createBackgroundCanvas(): Promise<HTMLCanvasElement> {
    const wallpaper = this.config.wallpaper;
    const bgCanvas = document.createElement('canvas');
    bgCanvas.width = this.config.width;
    bgCanvas.height = this.config.height;
    const bgCtx = bgCanvas.getContext('2d')!;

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

    return bgCanvas;
  }

  async renderFrame(videoFrame: VideoFrame, timestamp: number): Promise<void> {
    if (!this.gl || !this.layoutCache || !this.videoTex) {
      throw new Error('Renderer not initialized');
    }

    const gl = this.gl;
    const { width, height } = this.layoutCache.stageSize;
    const timeMs = timestamp / 1000;

    // 1. 零拷贝 GPU 上传 VideoFrame 到 TEXTURE2（首帧分配显存，后续帧 texSubImage2D 原地覆写，避免每帧显存重分配）
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.videoTex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0);
    const frameW = videoFrame.displayWidth || videoFrame.codedWidth;
    const frameH = videoFrame.displayHeight || videoFrame.codedHeight;
    if (frameW !== this.videoTexWidth || frameH !== this.videoTexHeight) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, videoFrame);
      this.videoTexWidth = frameW;
      this.videoTexHeight = frameH;
    } else {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, videoFrame);
    }

    // 2. 更新缩放相机变换
    this.updateAnimationState(timeMs);
    const zoomScale = this.animationState.scale;
    let cameraX = 0;
    let cameraY = 0;
    if (zoomScale > 1.0001) {
      cameraX = width * 0.5 - this.animationState.focusX * width * zoomScale;
      cameraY = height * 0.5 - this.animationState.focusY * height * zoomScale;
    }

    // 3. 增量更新标注层（无变化时跳过）
    await this.updateAnnotationsIfNeeded(gl, timeMs);

    // 4. 单 Pass GPU 绘制
    gl.uniform2f(this.uCameraOffsetLoc, cameraX, cameraY);
    gl.uniform1f(this.uZoomScaleLoc, zoomScale);
    gl.uniform1f(this.uHasAnnotLoc, this.hasActiveAnnotations ? 1.0 : 0.0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  private async updateAnnotationsIfNeeded(gl: WebGL2RenderingContext, timeMs: number): Promise<void> {
    if (
      !this.config.annotationRegions ||
      this.config.annotationRegions.length === 0 ||
      !this.annotationCanvas ||
      !this.annotationCtx ||
      !this.annotTex
    ) {
      return;
    }

    const activeAnnotations = this.config.annotationRegions.filter(
      (a) => timeMs >= a.startMs && timeMs <= a.endMs
    );

    if (activeAnnotations.length === 0) {
      this.hasActiveAnnotations = false;
      this.lastAnnotationSignature = '';
      return;
    }

    const signature = activeAnnotations.map((a) => a.id).join('|');
    this.hasActiveAnnotations = true;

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

    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, this.annotTex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.annotationCanvas);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0);
  }

  private clampFocusToStage(focus: { cx: number; cy: number }, depth: ZoomDepth): { cx: number; cy: number } {
    if (!this.layoutCache) return focus;
    return clampFocusToStageUtil(focus, depth, this.layoutCache.stageSize);
  }

  private updateAnimationState(timeMs: number): void {
    if (!this.layoutCache) return;

    const { region, strength } = findDominantRegion(
      this.config.zoomRegions,
      timeMs,
      this.config.zoomFadeInMs ?? 600,
      this.config.zoomFadeOutMs ?? 600
    );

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
    state.scale = targetScaleFactor;
    state.focusX = targetFocus.cx;
    state.focusY = targetFocus.cy;
  }

  /**
   * 预烘焙一张带抗锯齿圆角透明洞的静态边框 PNG（壁纸 + 模糊 + 3 层圆角阴影），
   * 供 FFmpeg 多线程极速导出直接 overlay 叠加，无需初始化 WebGL2 上下文
   */
  async renderStaticOverlayPng(): Promise<{
    overlayPngBase64: string;
    videoRect: { x: number; y: number; width: number; height: number };
    cropRect?: { sx: number; sy: number; sw: number; sh: number };
  }> {
    this.computeLayout();
    const layout = this.layoutCache!;

    const composite = document.createElement('canvas');
    composite.width = this.config.width;
    composite.height = this.config.height;
    const ctx = composite.getContext('2d');
    if (!ctx) {
      throw new Error('Failed to create 2D canvas for static overlay');
    }

    // 1. 绘制背景壁纸（含可选模糊）
    const bgCanvas = await this.createBackgroundCanvas();
    ctx.drawImage(bgCanvas, 0, 0);

    // 2. 绘制多层柔和圆角阴影
    if (this.config.showShadow && this.config.shadowIntensity > 0) {
      const shadowCanvas = this.createBakedShadowCanvas(layout);
      if (shadowCanvas) {
        ctx.drawImage(shadowCanvas, this.shadowRect.x, this.shadowRect.y);
      }
    }

    // 3. 将视频显示的圆角矩形区域精准镂空为透明，FFmpeg 叠在视频之上即可呈现完美圆角与阴影
    const { x, y, width: rw, height: rh } = layout.maskRect;
    const r = Math.max(0, Math.min(layout.scaledBorderRadius, rw / 2, rh / 2));
    ctx.save();
    ctx.globalCompositeOperation = 'destination-out';
    ctx.beginPath();
    if (r <= 0.01) {
      ctx.rect(x, y, rw, rh);
    } else {
      ctx.moveTo(x + r, y);
      ctx.arcTo(x + rw, y, x + rw, y + rh, r);
      ctx.arcTo(x + rw, y + rh, x, y + rh, r);
      ctx.arcTo(x, y + rh, x, y, r);
      ctx.arcTo(x, y, x + rw, y, r);
      ctx.closePath();
    }
    ctx.fill();
    ctx.restore();

    const dataUrl = composite.toDataURL('image/png');
    const overlayPngBase64 = dataUrl.replace(/^data:image\/png;base64,/, '');

    const { cropRegion, videoWidth, videoHeight } = this.config;
    const hasCrop =
      cropRegion.x > 0.001 ||
      cropRegion.y > 0.001 ||
      cropRegion.width < 0.999 ||
      cropRegion.height < 0.999;

    return {
      overlayPngBase64,
      videoRect: {
        x: Math.round(x),
        y: Math.round(y),
        width: Math.max(2, Math.round(rw / 2) * 2),
        height: Math.max(2, Math.round(rh / 2) * 2),
      },
      cropRect: hasCrop
        ? {
            sx: Math.round(cropRegion.x * videoWidth),
            sy: Math.round(cropRegion.y * videoHeight),
            sw: Math.max(2, Math.round((cropRegion.width * videoWidth) / 2) * 2),
            sh: Math.max(2, Math.round((cropRegion.height * videoHeight) / 2) * 2),
          }
        : undefined,
    };
  }

  getCanvas(): HTMLCanvasElement {
    if (!this.canvas) {
      throw new Error('Renderer not initialized');
    }
    return this.canvas;
  }

  destroy(): void {
    if (this.gl) {
      if (this.bgTex) this.gl.deleteTexture(this.bgTex);
      if (this.shadowTex) this.gl.deleteTexture(this.shadowTex);
      if (this.videoTex) this.gl.deleteTexture(this.videoTex);
      if (this.annotTex) this.gl.deleteTexture(this.annotTex);
      if (this.vao) this.gl.deleteVertexArray(this.vao);
      if (this.program) this.gl.deleteProgram(this.program);
      this.gl = null;
    }
    this.bgTex = null;
    this.shadowTex = null;
    this.videoTex = null;
    this.videoTexWidth = 0;
    this.videoTexHeight = 0;
    this.annotTex = null;
    this.vao = null;
    this.program = null;
    this.canvas = null;
    this.annotationCanvas = null;
    this.annotationCtx = null;
    this.hasActiveAnnotations = false;
    this.layoutCache = null;
  }
}
