

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from 'react-i18next';
import { Toaster } from "@/components/ui/sonner";
import { toast } from "sonner";
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels";

import VideoPlayback, { VideoPlaybackRef } from "./VideoPlayback";
import PlaybackControls from "./PlaybackControls";
import TimelineEditor from "./timeline/TimelineEditor";
import { SettingsPanel } from "./SettingsPanel";
import { ExportDialog } from "./ExportDialog";
import { DEFAULT_EDITOR_APP_SETTINGS, ShortcutsPanel, type EditorAppSettings } from "./KeyboardShortcutsHelp";
import { FaGithub } from "react-icons/fa";

import type { Span } from "dnd-timeline";
import {
  DEFAULT_ZOOM_DEPTH,
  clampFocusToDepth,
  DEFAULT_CROP_REGION,
  DEFAULT_ANNOTATION_POSITION,
  DEFAULT_ANNOTATION_SIZE,
  DEFAULT_ANNOTATION_STYLE,
  DEFAULT_FIGURE_DATA,
  type ZoomDepth,
  type ZoomFocus,
  type ZoomRegion,
  type TrimRegion,
  type AnnotationRegion,
  type CropRegion,
  type FigureData,
  type ZoomMode,
} from "./types";
import {
  VideoExporter,
  recommendExportStrategy,
  type ExportProgress,
  type ExportQuality,
  type ExportStrategy,
  type HardwareProfile,
} from "@/lib/exporter";
import { type AspectRatio, getAspectRatioValue } from "@/utils/aspectRatioUtils";
import { getAssetPath } from "@/lib/assetPath";
import { loadMouseData, getMousePositionAtTime, type MouseData } from "@/lib/mouseTracker";
import { clampFocusToStage } from "./videoPlayback/focusUtils";

const WALLPAPER_COUNT = 18;
const WALLPAPER_PATHS = Array.from({ length: WALLPAPER_COUNT }, (_, i) => `/wallpapers/wallpaper${i + 1}.jpg`);

export default function VideoEditor() {
  const { t } = useTranslation();
  const [videoPath, setVideoPath] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [wallpaper, setWallpaper] = useState<string>(WALLPAPER_PATHS[0]);
  const [showBackground, setShowBackground] = useState(true);
  const [shadowIntensity, setShadowIntensity] = useState(0.58);
  const [showBlur, setShowBlur] = useState(true);
  const [motionBlurEnabled, setMotionBlurEnabled] = useState(false);
  const [borderRadius, setBorderRadius] = useState(8.5);
  const [padding, setPadding] = useState(10);
  const [cropRegion, setCropRegion] = useState<CropRegion>(DEFAULT_CROP_REGION);
  const [zoomRegions, setZoomRegions] = useState<ZoomRegion[]>([]);
  const [selectedZoomId, setSelectedZoomId] = useState<string | null>(null);
  const [trimRegions, setTrimRegions] = useState<TrimRegion[]>([]);
  const [selectedTrimId, setSelectedTrimId] = useState<string | null>(null);
  const [annotationRegions, setAnnotationRegions] = useState<AnnotationRegion[]>([]);
  const [selectedAnnotationId, setSelectedAnnotationId] = useState<string | null>(null);
  const [isExporting, setIsExporting] = useState(false);
  const [exportProgress, setExportProgress] = useState<ExportProgress | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [showExportDialog, setShowExportDialog] = useState(false);
  const [aspectRatio, setAspectRatio] = useState<AspectRatio>('16:9');
  const [exportQuality, setExportQuality] = useState<ExportQuality>('source');
  const [exportStrategy, setExportStrategy] = useState<ExportStrategy>('hybrid');
  const [hardwareProfile, setHardwareProfile] = useState<HardwareProfile | null>(null);
  const [appSettings, setAppSettings] = useState<EditorAppSettings>(DEFAULT_EDITOR_APP_SETTINGS);
  const [zoomMode, setZoomMode] = useState<ZoomMode>('fixed');
  const [mouseData, setMouseData] = useState<MouseData | null>(null);

  const videoPlaybackRef = useRef<VideoPlaybackRef>(null);
  const nextZoomIdRef = useRef(1);
  const nextTrimIdRef = useRef(1);
  const nextAnnotationIdRef = useRef(1);
  const nextAnnotationZIndexRef = useRef(1); // Track z-index for stacking order
  const exporterRef = useRef<VideoExporter | null>(null);

  // Helper to convert file path to proper file:// URL
  const toFileUrl = (filePath: string): string => {
    // Normalize path separators to forward slashes
    const normalized = filePath.replace(/\\/g, '/');

    // Check if it's a Windows absolute path (e.g., C:/Users/...)
    if (normalized.match(/^[a-zA-Z]:/)) {
      const fileUrl = `file:///${normalized}`;
      return fileUrl;
    }

    // Unix-style absolute path
    const fileUrl = `file://${normalized}`;
    return fileUrl;
  };

  useEffect(() => {
    async function loadVideo() {
      try {
        const result = await window.electronAPI.getCurrentVideoPath();

        if (result.success && result.path) {
          const videoUrl = toFileUrl(result.path);
          setVideoPath(videoUrl);

          // 尝试加载鼠标位置数据
          const mouseDataResult = await loadMouseData(result.path);
          if (mouseDataResult) {
            setMouseData(mouseDataResult);
          }
        } else {
          setError('No video to load. Please record or select a video.');
        }
      } catch (err) {
        setError('Error loading video: ' + String(err));
      } finally {
        setLoading(false);
      }
    }
    loadVideo();
  }, []);

  // Initialize default wallpaper with resolved asset path
  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        const resolvedPath = await getAssetPath('wallpapers/wallpaper1.jpg');
        if (mounted) {
          setWallpaper(resolvedPath);
        }
      } catch (err) {
        // If resolution fails, keep the fallback
      }
    })();
    return () => { mounted = false };
  }, []);

  // 启动时探测一次本机硬件画像与应用配置
  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        const [profile, savedAppSettings] = await Promise.all([
          window.electronAPI?.getHardwareProfile?.(),
          window.electronAPI?.getAppSettings?.(),
        ]);
        if (mounted && profile) {
          setHardwareProfile(profile);
          setExportStrategy(recommendExportStrategy(profile));
        }
        if (mounted && savedAppSettings) {
          setAppSettings(savedAppSettings);
        }
      } catch {
        // ignore startup probe failure
      }
    })();
    return () => { mounted = false; };
  }, []);

  // 【已禁用】当视频加载完成且有点击数据时，自动生成基于点击的缩放区域
  // 用户希望所有放大效果都是手动添加的
  // useEffect(() => {
  //   if (!mouseData?.clicks?.length || !duration || duration <= 0) return;

  //   // 只在第一次加载时生成，避免重复
  //   if (zoomRegions.length > 0) return;

  //   const video = videoPlaybackRef.current?.video;
  //   if (!video || video.videoWidth === 0) return;

  //   const videoWidth = video.videoWidth;
  //   const videoHeight = video.videoHeight;

  //   // 从点击事件生成缩放建议
  //   // - defaultDurationMs: 最后一次点击后延续的时间
  //   // - mergeThresholdMs: 多久间隔内的点击合并为一组
  //   const clickZoomDurationMs = 2000;   // 点击后持续 2 秒
  //   const mergeThresholdMs = 1500;      // 1.5秒内的点击合并

  //   const suggestions = generateZoomSuggestionsFromClicks(
  //     mouseData,
  //     videoWidth,
  //     videoHeight,
  //     clickZoomDurationMs,
  //     mergeThresholdMs
  //   );

  //   if (suggestions.length === 0) {
  //     return;
  //   }

  //   // 转换为 ZoomRegion
  //   const newZoomRegions: ZoomRegion[] = suggestions.map((suggestion) => ({
  //     id: `click-zoom-${nextZoomIdRef.current++}`,
  //     startMs: suggestion.suggestedStartMs,
  //     endMs: suggestion.suggestedEndMs,
  //     depth: DEFAULT_ZOOM_DEPTH,
  //     focus: { cx: suggestion.clickX, cy: suggestion.clickY },
  //   }));

  //   setZoomRegions(newZoomRegions);

  //   // 统计信息

  // }, [mouseData, duration]);

  function togglePlayPause() {
    const playback = videoPlaybackRef.current;
    const video = playback?.video;
    if (!playback || !video) return;

    if (isPlaying) {
      playback.pause();
    } else {
      playback.play().catch(err => console.error('Video play failed:', err));
    }
  }

  function handleSeek(time: number) {
    const video = videoPlaybackRef.current?.video;
    if (!video) return;
    video.currentTime = time;
  }

  const handleSelectZoom = useCallback((id: string | null) => {
    setSelectedZoomId(id);
    if (id) setSelectedTrimId(null);
  }, []);

  const handleSelectTrim = useCallback((id: string | null) => {
    setSelectedTrimId(id);
    if (id) {
      setSelectedZoomId(null);
      setSelectedAnnotationId(null);
    }
  }, []);

  const handleSelectAnnotation = useCallback((id: string | null) => {
    setSelectedAnnotationId(id);
    if (id) {
      setSelectedZoomId(null);
      setSelectedTrimId(null);
    }
  }, []);

  const handleZoomAdded = useCallback((span: Span) => {
    const id = `zoom-${nextZoomIdRef.current++}`;
    let initialFocus: ZoomFocus = { cx: 0.5, cy: 0.5 };

    const video = videoPlaybackRef.current?.video;
    const videoWidth = video?.videoWidth || 1920;
    const videoHeight = video?.videoHeight || 1080;

    // 1. 优先跟随当前悬停在视频预览画面上的鼠标指针位置
    let rawFocus: ZoomFocus | null = videoPlaybackRef.current?.getHoverFocus() ?? null;

    // 2. 若鼠标不在预览画面内（如点击时间轴按钮插入），回退到该时间点录制到的鼠标位置
    if (!rawFocus && mouseData && mouseData.positions.length > 0) {
      const mousePos = getMousePositionAtTime(mouseData, span.start, videoWidth, videoHeight);
      if (mousePos) {
        // 若画面被裁剪，将原始录制坐标映射到裁剪后的可见区域内
        const cropW = cropRegion.width > 0 ? cropRegion.width : 1;
        const cropH = cropRegion.height > 0 ? cropRegion.height : 1;
        rawFocus = {
          cx: Math.max(0, Math.min(1, (mousePos.cx - cropRegion.x) / cropW)),
          cy: Math.max(0, Math.min(1, (mousePos.cy - cropRegion.y) / cropH)),
        };
      }
    }

    // 若鼠标靠近画面边缘，按边缘作为底线防越界
    if (rawFocus) {
      initialFocus = clampFocusToStage(rawFocus, DEFAULT_ZOOM_DEPTH, {
        width: videoWidth,
        height: videoHeight,
      });
    }

    const newRegion: ZoomRegion = {
      id,
      startMs: Math.round(span.start),
      endMs: Math.round(span.end),
      depth: DEFAULT_ZOOM_DEPTH,
      focus: initialFocus,
    };
    setZoomRegions((prev) => [...prev, newRegion]);
    setSelectedZoomId(id);
    setSelectedTrimId(null);
    setSelectedAnnotationId(null);
  }, [mouseData, cropRegion]);

  const handleTrimAdded = useCallback((span: Span) => {
    const id = `trim-${nextTrimIdRef.current++}`;
    const newRegion: TrimRegion = {
      id,
      startMs: Math.round(span.start),
      endMs: Math.round(span.end),
    };
    setTrimRegions((prev) => [...prev, newRegion]);
    setSelectedTrimId(id);
    setSelectedZoomId(null);
    setSelectedAnnotationId(null);
  }, []);

  const handleZoomSpanChange = useCallback((id: string, span: Span) => {
    setZoomRegions((prev) =>
      prev.map((region) =>
        region.id === id
          ? {
            ...region,
            startMs: Math.round(span.start),
            endMs: Math.round(span.end),
          }
          : region,
      ),
    );
  }, []);

  const handleTrimSpanChange = useCallback((id: string, span: Span) => {
    setTrimRegions((prev) =>
      prev.map((region) =>
        region.id === id
          ? {
            ...region,
            startMs: Math.round(span.start),
            endMs: Math.round(span.end),
          }
          : region,
      ),
    );
  }, []);

  const handleZoomFocusChange = useCallback((id: string, focus: ZoomFocus) => {
    setZoomRegions((prev) =>
      prev.map((region) =>
        region.id === id
          ? {
            ...region,
            focus: clampFocusToDepth(focus, region.depth),
          }
          : region,
      ),
    );
  }, []);

  const handleZoomDepthChange = useCallback((depth: ZoomDepth) => {
    if (!selectedZoomId) return;
    setZoomRegions((prev) =>
      prev.map((region) =>
        region.id === selectedZoomId
          ? {
            ...region,
            depth,
            focus: clampFocusToDepth(region.focus, depth),
          }
          : region,
      ),
    );
  }, [selectedZoomId]);

  const handleZoomDelete = useCallback((id: string) => {
    setZoomRegions((prev) => prev.filter((region) => region.id !== id));
    if (selectedZoomId === id) {
      setSelectedZoomId(null);
    }
  }, [selectedZoomId]);

  const handleTrimDelete = useCallback((id: string) => {
    setTrimRegions((prev) => prev.filter((region) => region.id !== id));
    if (selectedTrimId === id) {
      setSelectedTrimId(null);
    }
  }, [selectedTrimId]);

  const handleAnnotationAdded = useCallback((span: Span) => {
    const id = `annotation-${nextAnnotationIdRef.current++}`;
    const zIndex = nextAnnotationZIndexRef.current++; // Assign z-index based on creation order
    const newRegion: AnnotationRegion = {
      id,
      startMs: Math.round(span.start),
      endMs: Math.round(span.end),
      type: 'text',
      content: 'Enter text...',
      position: { ...DEFAULT_ANNOTATION_POSITION },
      size: { ...DEFAULT_ANNOTATION_SIZE },
      style: { ...DEFAULT_ANNOTATION_STYLE },
      zIndex,
    };
    setAnnotationRegions((prev) => [...prev, newRegion]);
    setSelectedAnnotationId(id);
    setSelectedZoomId(null);
    setSelectedTrimId(null);
  }, []);

  const handleAnnotationSpanChange = useCallback((id: string, span: Span) => {
    setAnnotationRegions((prev) =>
      prev.map((region) =>
        region.id === id
          ? {
            ...region,
            startMs: Math.round(span.start),
            endMs: Math.round(span.end),
          }
          : region,
      ),
    );
  }, []);

  const handleAnnotationDelete = useCallback((id: string) => {
    setAnnotationRegions((prev) => prev.filter((region) => region.id !== id));
    if (selectedAnnotationId === id) {
      setSelectedAnnotationId(null);
    }
  }, [selectedAnnotationId]);

  const handleAnnotationContentChange = useCallback((id: string, content: string) => {
    setAnnotationRegions((prev) => {
      const updated = prev.map((region) => {
        if (region.id !== id) return region;

        // Store content in type-specific fields
        if (region.type === 'text') {
          return { ...region, content, textContent: content };
        } else if (region.type === 'image') {
          return { ...region, content, imageContent: content };
        } else {
          return { ...region, content };
        }
      });
      return updated;
    });
  }, []);

  const handleAnnotationTypeChange = useCallback((id: string, type: AnnotationRegion['type']) => {
    setAnnotationRegions((prev) => {
      const updated = prev.map((region) => {
        if (region.id !== id) return region;

        const updatedRegion = { ...region, type };

        // Restore content from type-specific storage
        if (type === 'text') {
          updatedRegion.content = region.textContent || 'Enter text...';
        } else if (type === 'image') {
          updatedRegion.content = region.imageContent || '';
        } else if (type === 'figure') {
          updatedRegion.content = '';
          if (!region.figureData) {
            updatedRegion.figureData = { ...DEFAULT_FIGURE_DATA };
          }
        }

        return updatedRegion;
      });
      return updated;
    });
  }, []);

  const handleAnnotationStyleChange = useCallback((id: string, style: Partial<AnnotationRegion['style']>) => {
    setAnnotationRegions((prev) =>
      prev.map((region) =>
        region.id === id
          ? { ...region, style: { ...region.style, ...style } }
          : region,
      ),
    );
  }, []);

  const handleAnnotationFigureDataChange = useCallback((id: string, figureData: FigureData) => {
    setAnnotationRegions((prev) =>
      prev.map((region) =>
        region.id === id
          ? { ...region, figureData }
          : region,
      ),
    );
  }, []);

  const handleAnnotationPositionChange = useCallback((id: string, position: { x: number; y: number }) => {
    setAnnotationRegions((prev) =>
      prev.map((region) =>
        region.id === id
          ? { ...region, position }
          : region,
      ),
    );
  }, []);

  const handleAnnotationSizeChange = useCallback((id: string, size: { width: number; height: number }) => {
    setAnnotationRegions((prev) =>
      prev.map((region) =>
        region.id === id
          ? { ...region, size }
          : region,
      ),
    );
  }, []);

  // Global keyboard shortcuts
  useEffect(() => {
    // 使用 keyup 处理空格键播放/暂停，避免中文输入法干扰
    const handleKeyUp = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) {
        return;
      }
      if (e.isComposing) {
        return;
      }

      if (e.code === 'Space') {
        const playback = videoPlaybackRef.current;
        if (playback?.video) {
          if (playback.video.paused) {
            playback.play().catch(console.error);
          } else {
            playback.pause();
          }
        }
      }
    };

    // keydown 用于阻止默认行为
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) {
        return;
      }
      if (e.isComposing || e.keyCode === 229) {
        return;
      }

      if (e.code === 'Tab') {
        e.preventDefault();
      }
      if (e.code === 'Space') {
        e.preventDefault();
      }
    };

    window.addEventListener('keyup', handleKeyUp);
    window.addEventListener('keydown', handleKeyDown, { capture: true });
    return () => {
      window.removeEventListener('keyup', handleKeyUp);
      window.removeEventListener('keydown', handleKeyDown, { capture: true });
    };
  }, []);

  useEffect(() => {
    if (selectedZoomId && !zoomRegions.some((region) => region.id === selectedZoomId)) {
      setSelectedZoomId(null);
    }
  }, [selectedZoomId, zoomRegions]);

  useEffect(() => {
    if (selectedTrimId && !trimRegions.some((region) => region.id === selectedTrimId)) {
      setSelectedTrimId(null);
    }
  }, [selectedTrimId, trimRegions]);

  useEffect(() => {
    if (selectedAnnotationId && !annotationRegions.some((region) => region.id === selectedAnnotationId)) {
      setSelectedAnnotationId(null);
    }
  }, [selectedAnnotationId, annotationRegions]);

  const handleOpenExportDialog = useCallback(() => {
    if (!videoPath) {
      toast.error(t('editor.noVideoLoaded'));
      return;
    }
    const video = videoPlaybackRef.current?.video;
    if (!video) {
      toast.error(t('editor.videoNotReady'));
      return;
    }
    const hasAnnotations = annotationRegions.length > 0;
    const effectiveDur = Math.max(
      0.5,
      duration - trimRegions.reduce((acc, r) => acc + Math.max(0, (r.endMs - r.startMs) / 1000), 0)
    );
    if (hardwareProfile) {
      setExportStrategy(
        recommendExportStrategy(
          hardwareProfile,
          hasAnnotations,
          exportQuality,
          effectiveDur,
          video.videoWidth || 1920,
          video.videoHeight || 1080
        )
      );
    } else if (hasAnnotations && exportStrategy === 'ffmpeg_cpu') {
      setExportStrategy('hybrid');
    }
    setExportError(null);
    setExportProgress(null);
    setShowExportDialog(true);
  }, [videoPath, annotationRegions.length, duration, trimRegions, hardwareProfile, exportQuality, exportStrategy, t]);

  const handleExport = useCallback(async () => {
    if (!videoPath) {
      toast.error(t('editor.noVideoLoaded'));
      return;
    }

    const video = videoPlaybackRef.current?.video;
    if (!video) {
      toast.error(t('editor.videoNotReady'));
      return;
    }

    // 使用浏览器渲染导出
    setShowExportDialog(true);
    setIsExporting(true);
    setExportProgress(null);
    setExportError(null);

    // 导出期间暂停编辑器预览的 PixiJS 60fps 渲染循环，避免与导出管线争抢同一张 GPU
    const previewApp = videoPlaybackRef.current?.app;
    previewApp?.stop();

    try {
      const wasPlaying = isPlaying;
      if (wasPlaying) {
        videoPlaybackRef.current?.pause();
      }

      // Get actual video dimensions to match recording resolution
      const video = videoPlaybackRef.current?.video;
      if (!video) {
        toast.error(t('editor.videoNotReady'));
        return;
      }

      const aspectRatioValue = getAspectRatioValue(aspectRatio);
      const sourceWidth = video.videoWidth || 1920;
      const sourceHeight = video.videoHeight || 1080;

      let exportWidth: number;
      let exportHeight: number;
      let bitrate: number;

      if (exportQuality === 'source') {
        // Use source resolution
        exportWidth = sourceWidth;
        exportHeight = sourceHeight;

        if (aspectRatioValue === 1) {
          // Square (1:1): use smaller dimension to avoid codec limits
          const baseDimension = Math.floor(Math.min(sourceWidth, sourceHeight) / 2) * 2;
          exportWidth = baseDimension;
          exportHeight = baseDimension;
        } else if (aspectRatioValue > 1) {
          // Landscape: find largest even dimensions that exactly match aspect ratio
          const baseWidth = Math.floor(sourceWidth / 2) * 2;
          // Iterate down from baseWidth to find exact match
          let found = false;
          for (let w = baseWidth; w >= 100 && !found; w -= 2) {
            const h = Math.round(w / aspectRatioValue);
            if (h % 2 === 0 && Math.abs((w / h) - aspectRatioValue) < 0.0001) {
              exportWidth = w;
              exportHeight = h;
              found = true;
            }
          }
          if (!found) {
            exportWidth = baseWidth;
            exportHeight = Math.floor((baseWidth / aspectRatioValue) / 2) * 2;
          }
        } else {
          // Portrait: find largest even dimensions that exactly match aspect ratio
          const baseHeight = Math.floor(sourceHeight / 2) * 2;
          // Iterate down from baseHeight to find exact match
          let found = false;
          for (let h = baseHeight; h >= 100 && !found; h -= 2) {
            const w = Math.round(h * aspectRatioValue);
            if (w % 2 === 0 && Math.abs((w / h) - aspectRatioValue) < 0.0001) {
              exportWidth = w;
              exportHeight = h;
              found = true;
            }
          }
          if (!found) {
            exportHeight = baseHeight;
            exportWidth = Math.floor((baseHeight * aspectRatioValue) / 2) * 2;
          }
        }

        // Calculate visually lossless bitrate matching screen recording optimization
        const totalPixels = exportWidth * exportHeight;
        bitrate = 30_000_000;
        if (totalPixels > 1920 * 1080 && totalPixels <= 2560 * 1440) {
          bitrate = 50_000_000;
        } else if (totalPixels > 2560 * 1440) {
          bitrate = 80_000_000;
        }
      } else {
        // Use quality-based target resolution
        const targetHeight = exportQuality === 'medium' ? 720 : 1080;

        // Calculate dimensions maintaining aspect ratio
        exportHeight = Math.floor(targetHeight / 2) * 2; // Ensure even
        exportWidth = Math.floor((exportHeight * aspectRatioValue) / 2) * 2; // Ensure even

        // Adjust bitrate for lower resolutions
        const totalPixels = exportWidth * exportHeight;
        if (totalPixels <= 1280 * 720) {
          bitrate = 10_000_000; // 10 Mbps for 720p
        } else if (totalPixels <= 1920 * 1080) {
          bitrate = 20_000_000; // 20 Mbps for 1080p
        } else {
          bitrate = 30_000_000;
        }
      }

      // 根据导出质量调整帧率
      // medium: 30fps (更快导出)
      // good: 30fps (平衡)
      // source: 60fps (最高质量)
      const frameRate = exportQuality === 'source' ? 60 : 30;

      // Get preview CONTAINER dimensions for scaling
      // Annotations render in HTML overlay matching container, not PixiJS canvas
      const playbackRef = videoPlaybackRef.current;
      const containerElement = playbackRef?.containerRef?.current;
      const previewWidth = containerElement?.clientWidth || 1920;
      const previewHeight = containerElement?.clientHeight || 1080;



      const effectiveWallpaper = showBackground ? wallpaper : '#000000';
      const effectiveShadowIntensity = showBackground ? shadowIntensity : 0;
      const effectiveShowBlur = showBackground ? showBlur : false;
      const effectiveBorderRadius = showBackground ? borderRadius : 0;
      const effectivePadding = showBackground ? padding : 0;

      const exporter = new VideoExporter({
        videoUrl: videoPath,
        width: exportWidth,
        height: exportHeight,
        frameRate,
        bitrate,
        codec: 'avc1.640033',
        wallpaper: effectiveWallpaper,
        zoomRegions,
        trimRegions,
        showShadow: effectiveShadowIntensity > 0,
        shadowIntensity: effectiveShadowIntensity,
        showBlur: effectiveShowBlur,
        motionBlurEnabled,
        borderRadius: effectiveBorderRadius,
        padding: effectivePadding,
        cropRegion,
        annotationRegions,
        previewWidth,
        previewHeight,
        exportStrategy,
        zoomFadeInMs: appSettings.zoomFadeInMs,
        zoomFadeOutMs: appSettings.zoomFadeOutMs,
        onProgress: (progress: ExportProgress) => {
          setExportProgress(progress);
        },
      });

      exporterRef.current = exporter;
      const result = await exporter.export();

      if (result.success && (result.blob || result.filePath)) {
        const timestamp = Date.now();
        const fileName = `export-${timestamp}.mp4`;

        let saveResult;
        if (result.filePath) {
          // 如果是 FFmpeg 导出，直接移动临时文件
          saveResult = await window.electronAPI.ffmpegExport.saveVideo(result.filePath, fileName);
        } else if (result.blob) {
          // 浏览器传统导出，传递 ArrayBuffer
          const arrayBuffer = await result.blob.arrayBuffer();
          saveResult = await window.electronAPI.saveExportedVideo(arrayBuffer, fileName);
        }

        if (saveResult && (saveResult as any).cancelled) {
          toast.info(t('editor.exportCancelled'));
        } else if (saveResult && saveResult.success) {
          toast.success(t('editor.exportSuccess'));
        } else {
          const msg = (saveResult as any)?.message || (saveResult as any)?.error || t('editor.failedToSave');
          setExportError(msg);
          toast.error(msg);
        }
      } else {
        setExportError(result.error || t('editor.exportFailed'));
        toast.error(result.error || t('editor.exportFailed'));
      }

      if (wasPlaying) {
        videoPlaybackRef.current?.play();
      }
    } catch (error) {
      console.error('Export error:', error);
      const errorMessage = error instanceof Error ? error.message : t('editor.exportFailed');
      setExportError(errorMessage);
      toast.error(`${t('editor.exportFailed')}: ${errorMessage}`);
    } finally {
      previewApp?.start();
      setIsExporting(false);
      exporterRef.current = null;
    }
  }, [videoPath, wallpaper, showBackground, zoomRegions, trimRegions, shadowIntensity, showBlur, motionBlurEnabled, borderRadius, padding, cropRegion, annotationRegions, isPlaying, aspectRatio, exportQuality, exportStrategy, appSettings.zoomFadeInMs, appSettings.zoomFadeOutMs, t]);

  const handleCancelExport = useCallback(() => {
    if (exporterRef.current) {
      exporterRef.current.cancel();
      toast.info(t('editor.exportCancelled'));
      setShowExportDialog(false);
      setIsExporting(false);
      setExportProgress(null);
      setExportError(null);
    }
  }, [t]);

  if (loading) {
    return (
      <div className="flex items-center justify-center h-screen bg-background">
        <div className="text-foreground">Loading video...</div>
      </div>
    );
  }
  if (error) {
    return (
      <div className="flex items-center justify-center h-screen bg-background">
        <div className="text-destructive">{error}</div>
      </div>
    );
  }


  return (
    <div className="flex flex-col h-screen bg-[#09090b] text-slate-200 overflow-hidden selection:bg-[#34B27B]/30">
      <div
        className="h-10 flex-shrink-0 bg-[#09090b]/80 backdrop-blur-md border-b border-white/5 flex items-center justify-between px-6 z-50"
        style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
      >
        <div className="flex-1" />
        <div
          className="flex items-center gap-2 cursor-pointer hover:opacity-80 transition-opacity"
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
          onClick={() => window.electronAPI.openExternalUrl('https://github.com/clhome/openscreenPlus')}
        >
          <FaGithub className="text-yellow-400 animate-golden-flash" size={18} />
          <span className="text-sm font-medium text-slate-400 hover:text-white transition-colors">clhome/openscreenPlus</span>
        </div>
      </div>

      <div className="flex-1 p-5 gap-4 flex min-h-0 relative overflow-hidden">
        {/* Left Column - Video & Timeline */}
        <div className="flex-[7] flex flex-col gap-3 min-w-0 h-full overflow-hidden">
          <PanelGroup direction="vertical" className="gap-3">
            {/* Top section: shortcuts sidebar + video preview and controls */}
            <Panel defaultSize={70} minSize={40}>
              <div className="w-full h-full flex gap-3 min-h-0">
                <ShortcutsPanel />
                <div className="flex-1 min-w-0 h-full flex flex-col items-center justify-center bg-black/40 rounded-2xl border border-white/5 shadow-2xl overflow-hidden">
                {/* Video preview */}
                <div className="w-full flex justify-center items-center" style={{ flex: '1 1 auto', margin: '6px 0 0' }}>
                  <div className="relative" style={{ width: 'auto', height: '100%', aspectRatio: getAspectRatioValue(aspectRatio), maxWidth: '100%', margin: '0 auto', boxSizing: 'border-box' }}>
                    <VideoPlayback
                      aspectRatio={aspectRatio}
                      ref={videoPlaybackRef}
                      videoPath={videoPath || ''}
                      onDurationChange={setDuration}
                      onTimeUpdate={setCurrentTime}
                      currentTime={currentTime}
                      onPlayStateChange={setIsPlaying}
                      onError={setError}
                      wallpaper={showBackground ? wallpaper : '#000000'}
                      zoomRegions={zoomRegions}
                      selectedZoomId={selectedZoomId}
                      onSelectZoom={handleSelectZoom}
                      onZoomFocusChange={handleZoomFocusChange}
                      isPlaying={isPlaying}
                      showShadow={showBackground && shadowIntensity > 0}
                      shadowIntensity={showBackground ? shadowIntensity : 0}
                      showBlur={showBackground && showBlur}
                      motionBlurEnabled={motionBlurEnabled}
                      borderRadius={showBackground ? borderRadius : 0}
                      padding={showBackground ? padding : 0}
                      cropRegion={cropRegion}
                      trimRegions={trimRegions}
                      annotationRegions={annotationRegions}
                      selectedAnnotationId={selectedAnnotationId}
                      onSelectAnnotation={handleSelectAnnotation}
                      onAnnotationPositionChange={handleAnnotationPositionChange}
                      onAnnotationSizeChange={handleAnnotationSizeChange}
                      zoomMode={zoomMode}
                      mouseData={mouseData}
                      zoomFadeInMs={appSettings.zoomFadeInMs}
                      zoomFadeOutMs={appSettings.zoomFadeOutMs}
                    />
                  </div>
                </div>
                {/* Playback controls */}
                <div className="w-full flex justify-center items-center" style={{ height: '48px', flexShrink: 0, padding: '6px 12px', margin: '6px 0 6px 0' }}>
                  <div style={{ width: '100%', maxWidth: '700px' }}>
                    <PlaybackControls
                      isPlaying={isPlaying}
                      currentTime={currentTime}
                      duration={duration}
                      onTogglePlayPause={togglePlayPause}
                      onSeek={handleSeek}
                    />
                  </div>
                </div>
                </div>
              </div>
            </Panel>

            <PanelResizeHandle className="h-3 bg-[#09090b]/80 hover:bg-[#09090b] transition-colors rounded-full mx-4 flex items-center justify-center">
              <div className="w-8 h-1 bg-white/20 rounded-full"></div>
            </PanelResizeHandle>

            {/* Timeline section */}
            <Panel defaultSize={30} minSize={20}>
              <div className="h-full bg-[#09090b] rounded-2xl border border-white/5 shadow-lg overflow-hidden flex flex-col">
                <TimelineEditor
                  videoDuration={duration}
                  currentTime={currentTime}
                  onSeek={handleSeek}
                  zoomRegions={zoomRegions}
                  onZoomAdded={handleZoomAdded}
                  onZoomSpanChange={handleZoomSpanChange}
                  onZoomDelete={handleZoomDelete}
                  selectedZoomId={selectedZoomId}
                  onSelectZoom={handleSelectZoom}
                  trimRegions={trimRegions}
                  onTrimAdded={handleTrimAdded}
                  onTrimSpanChange={handleTrimSpanChange}
                  onTrimDelete={handleTrimDelete}
                  selectedTrimId={selectedTrimId}
                  onSelectTrim={handleSelectTrim}
                  annotationRegions={annotationRegions}
                  onAnnotationAdded={handleAnnotationAdded}
                  onAnnotationSpanChange={handleAnnotationSpanChange}
                  onAnnotationDelete={handleAnnotationDelete}
                  selectedAnnotationId={selectedAnnotationId}
                  onSelectAnnotation={handleSelectAnnotation}
                  aspectRatio={aspectRatio}
                  onAspectRatioChange={setAspectRatio}
                  defaultZoomDurationMs={appSettings.zoomDefaultDurationMs}
                />
              </div>
            </Panel>
          </PanelGroup>
        </div>

        {/* Right section: settings panel - 允许滚动 */}
        <div className="w-[300px] flex-shrink-0 h-full overflow-y-auto">
          <SettingsPanel
            selected={wallpaper}
            onWallpaperChange={setWallpaper}
            selectedZoomDepth={selectedZoomId ? zoomRegions.find(z => z.id === selectedZoomId)?.depth : null}
            onZoomDepthChange={(depth) => selectedZoomId && handleZoomDepthChange(depth)}
            selectedZoomId={selectedZoomId}
            onZoomDelete={handleZoomDelete}
            selectedTrimId={selectedTrimId}
            onTrimDelete={handleTrimDelete}
            shadowIntensity={shadowIntensity}
            onShadowChange={setShadowIntensity}
            showBlur={showBlur}
            onBlurChange={setShowBlur}
            showBackground={showBackground}
            onShowBackgroundChange={setShowBackground}
            motionBlurEnabled={motionBlurEnabled}
            onMotionBlurChange={setMotionBlurEnabled}
            borderRadius={borderRadius}
            onBorderRadiusChange={setBorderRadius}
            padding={padding}
            onPaddingChange={setPadding}
            cropRegion={cropRegion}
            onCropChange={setCropRegion}
            aspectRatio={aspectRatio}
            videoElement={videoPlaybackRef.current?.video || null}
            videoDuration={duration}
            onExport={handleOpenExportDialog}
            selectedAnnotationId={selectedAnnotationId}
            annotationRegions={annotationRegions}
            onAnnotationContentChange={handleAnnotationContentChange}
            onAnnotationTypeChange={handleAnnotationTypeChange}
            onAnnotationStyleChange={handleAnnotationStyleChange}
            onAnnotationFigureDataChange={handleAnnotationFigureDataChange}
            onAnnotationDelete={handleAnnotationDelete}
            zoomMode={zoomMode}
            onZoomModeChange={setZoomMode}
            onAppSettingsChange={setAppSettings}
          />
        </div>
      </div>

      <Toaster theme="dark" className="pointer-events-auto" />

      <ExportDialog
        isOpen={showExportDialog}
        onClose={() => setShowExportDialog(false)}
        progress={exportProgress}
        isExporting={isExporting}
        error={exportError}
        onCancel={handleCancelExport}
        onStartExport={handleExport}
        exportQuality={exportQuality}
        onExportQualityChange={setExportQuality}
        exportStrategy={exportStrategy}
        onExportStrategyChange={setExportStrategy}
        hardwareProfile={hardwareProfile}
        effectiveDurationSec={Math.max(
          0,
          duration - trimRegions.reduce((acc, r) => acc + Math.max(0, (r.endMs - r.startMs) / 1000), 0)
        )}
        sourceWidth={videoPlaybackRef.current?.video?.videoWidth || 1920}
        sourceHeight={videoPlaybackRef.current?.video?.videoHeight || 1080}
        hasAnnotations={annotationRegions.length > 0}
      />
    </div>
  );
}