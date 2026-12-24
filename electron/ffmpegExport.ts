// electron/ffmpegExport.ts

import { spawn, ChildProcessWithoutNullStreams } from 'child_process';
import * as path from 'path';
import * as fs from 'fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

// 获取 ffmpeg 可执行文件路径（开发环境 vs 打包环境）
function getFfmpegPath(): string {
  try {
    let ffmpegPath: string = require('ffmpeg-static');
    if (ffmpegPath && ffmpegPath.includes('app.asar')) {
      ffmpegPath = ffmpegPath.replace('app.asar', 'app.asar.unpacked');
    }
    if (ffmpegPath && fs.existsSync(ffmpegPath) && fs.statSync(ffmpegPath).size > 1024 * 1024) {
      return ffmpegPath;
    }
  } catch {
    // ignore and fall back to system ffmpeg
  }
  return 'ffmpeg';
}

// 获取当前系统主流显卡类型，用于优化编码（带内存缓存，避免重复同步阻塞主进程）
let cachedGpuType: 'nvidia' | 'amd' | 'intel' | 'cpu' | null = null;

function getGpuType(): 'nvidia' | 'amd' | 'intel' | 'cpu' {
  if (cachedGpuType !== null) return cachedGpuType;
  if (process.platform !== 'win32') {
    cachedGpuType = 'cpu';
    return cachedGpuType;
  }
  try {
    const { execSync } = require('child_process');
    const output = execSync(
      'powershell -NoProfile -NonInteractive -Command "Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name"',
      { timeout: 3000 }
    ).toString();
    const lowerOut = output.toLowerCase();

    if (lowerOut.includes('nvidia')) cachedGpuType = 'nvidia';
    else if (lowerOut.includes('amd') || lowerOut.includes('radeon')) cachedGpuType = 'amd';
    else if (lowerOut.includes('intel')) cachedGpuType = 'intel';
    else cachedGpuType = 'cpu';

    return cachedGpuType;
  } catch (e) {
    console.error('[FFmpegExport] GPU 探测失败，回退至 CPU:', e);
    cachedGpuType = 'cpu';
    return cachedGpuType;
  }
}

// ─── 导出会话状态 ───────────────────────────────────────────────
interface ExportSession {
  process: ChildProcessWithoutNullStreams;
  outputPath: string;
  width: number;
  height: number;
  fps: number;
  frameCount: number;
  resolve: (outputPath: string) => void;
  reject: (err: Error) => void;
  onDone?: (result: { success: boolean; outputPath?: string; error?: string }) => void;
}

let currentSession: ExportSession | null = null;
let activeFastExportProcess: ChildProcessWithoutNullStreams | null = null;
let activeFastExportTempFiles: string[] = [];

// ─── 启动导出会话 ─────────────────────────────────────────────
export interface StartExportOptions {
  outputPath: string;   // 输出 MP4 文件路径
  width: number;        // 视频宽度（像素）
  height: number;       // 视频高度（像素）
  fps: number;          // 目标帧率（如 30）
  audioPath?: string;   // 可选：原始音频文件路径，用于混入音轨
  crf?: number;         // 画质参数，0=无损，18=高质，23=默认，51=最差
  preset?: string;      // 编码速度预设：ultrafast/fast/medium/slow
  useHwAccel?: boolean; // 是否尝试硬件加速编码
  onDone?: (result: { success: boolean; outputPath?: string; error?: string }) => void;
}

export function startExportSession(options: StartExportOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    if (currentSession) {
      reject(new Error('已有导出任务正在进行，请等待完成后再试'));
      return;
    }

    const {
      outputPath,
      width,
      height,
      fps,
      audioPath,
      crf = 18,
      useHwAccel = false,
    } = options;

    // FFmpeg 不解析 file:/// 协议，需要转换回本地路径
    let finalAudioPath = audioPath;
    if (audioPath && audioPath.startsWith('file:///')) {
      try {
        const { fileURLToPath } = require('node:url');
        finalAudioPath = fileURLToPath(audioPath);
      } catch (e) {
        console.error('[FFmpegExport] URL 转换失败:', audioPath, e);
      }
    }

    // 确保输出目录存在
    const dir = path.dirname(outputPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const ffmpegPath = getFfmpegPath();

    // ── 构建 FFmpeg 参数 ──────────────────────────────────────
    // 输入：从 stdin 读取 raw RGBA 视频帧
    const inputArgs = [
      '-f', 'rawvideo',          // 输入格式：原始视频
      '-pix_fmt', 'rgba',        // 像素格式：RGBA（Canvas getImageData 输出）
      '-s', `${width}x${height}`, // 分辨率
      '-r', String(fps),         // 输入帧率
      '-i', 'pipe:0',            // 从 stdin 读取
    ];

    // 如果有音频，同时加载音频文件
    const audioInputArgs: string[] = finalAudioPath
      ? ['-i', finalAudioPath]
      : [];

    // 选择编码器（统一 BT.709 色彩空间与高清晰度预设）
    const colorArgs = [
      '-colorspace', 'bt709',
      '-color_primaries', 'bt709',
      '-color_trc', 'bt709',
      '-color_range', 'tv',
    ];
    let videoCodecArgs: string[];
    if (useHwAccel) {
      const platform = process.platform;
      if (platform === 'darwin') {
        videoCodecArgs = [
          '-c:v', 'h264_videotoolbox',
          '-q:v', '75',
          '-profile:v', 'high',
          '-pix_fmt', 'yuv420p',
          ...colorArgs,
        ];
      } else if (platform === 'win32') {
        const gpu = getGpuType();
        console.log('[FFmpegExport] 检测到 Windows GPU 类型:', gpu);

        if (gpu === 'nvidia') {
          videoCodecArgs = [
            '-c:v', 'h264_nvenc',
            '-preset', 'p4',
            '-tune', 'hq',
            '-rc', 'vbr',
            '-cq', String(crf),
            '-b:v', '0',
            '-profile:v', 'high',
            '-pix_fmt', 'yuv420p',
            ...colorArgs,
          ];
        } else if (gpu === 'amd') {
          videoCodecArgs = [
            '-c:v', 'h264_amf',
            '-rc', 'cqp',
            '-qp_i', String(crf),
            '-qp_p', String(crf),
            '-quality', 'balanced',
            '-profile:v', 'high',
            '-pix_fmt', 'yuv420p',
            ...colorArgs,
          ];
        } else if (gpu === 'intel') {
          videoCodecArgs = [
            '-c:v', 'h264_qsv',
            '-preset', 'medium',
            '-global_quality', String(crf),
            '-profile:v', 'high',
            '-pix_fmt', 'nv12',
            ...colorArgs,
          ];
        } else {
          videoCodecArgs = [
            '-c:v', 'libx264',
            '-crf', String(crf),
            '-preset', 'medium',
            '-profile:v', 'high',
            '-pix_fmt', 'yuv420p',
            ...colorArgs,
          ];
        }
      } else {
        videoCodecArgs = [
          '-c:v', 'h264_vaapi',
          '-vf', 'format=nv12,hwupload',
          '-qp', String(crf),
          ...colorArgs,
        ];
      }
    } else {
      videoCodecArgs = [
        '-c:v', 'libx264',
        '-crf', String(crf),
        '-preset', 'medium',
        '-profile:v', 'high',
        '-pix_fmt', 'yuv420p',
        ...colorArgs,
      ];
    }

    // 音频编码参数
    // 如果有原始视频，提取并混入音频
    const audioCodecArgs: string[] = finalAudioPath
      ? [
          '-c:a', 'aac', 
          '-b:a', '192k', 
          '-af', 'aresample=async=1', // 解决帧率不稳导致的音画同步
          '-map', '0:v:0',           // 视频选 stdin
          '-map', '1:a:0',           // 音频选 audioPath
          '-shortest'                // 以短的为准
        ]
      : ['-an']; 

    // 输出参数
    const outputArgs = [
      '-movflags', '+faststart',
      '-threads', '0',           // 自动多线程
      '-y',
      outputPath,
    ];

    // 合并所有参数
    const ffmpegArgs = [
      ...inputArgs,
      ...audioInputArgs,
      ...videoCodecArgs,
      ...audioCodecArgs,
      ...outputArgs,
    ];

    console.log('[FFmpegExport] 启动 FFmpeg:', ffmpegPath, ffmpegArgs.join(' '));

    // ── 启动 FFmpeg 子进程 ────────────────────────────────────
    const ffmpegProcess = spawn(ffmpegPath, ffmpegArgs, {
      stdio: ['pipe', 'pipe', 'pipe'], // stdin/stdout/stderr 全部捕获
    });

    // 监听 FFmpeg 日志（stderr）
    ffmpegProcess.stderr.on('data', (data: Buffer) => {
      // FFmpeg 的进度信息输出到 stderr，这是正常行为
      const msg = data.toString();
      // 只输出关键信息，过滤掉过于频繁的 frame= 进度行
      if (!msg.includes('frame=') || process.env.NODE_ENV === 'development') {
        console.log('[FFmpeg]', msg.trim());
      }
    });

    ffmpegProcess.stdout.on('data', (data: Buffer) => {
      console.log('[FFmpeg stdout]', data.toString());
    });

    // 监听进程退出
    ffmpegProcess.on('close', (code: number | null) => {
      const session = currentSession;
      currentSession = null;

      if (code === 0) {
        console.log(`[FFmpegExport] 导出成功: ${outputPath}`);
        session?.onDone?.({ success: true, outputPath });
      } else {
        const err = new Error(`FFmpeg 退出码: ${code}，导出失败`);
        console.error('[FFmpegExport]', err.message);
        session?.onDone?.({ success: false, error: err.message });
        // 清理损坏的输出文件
        if (fs.existsSync(outputPath)) {
          fs.unlinkSync(outputPath);
        }
      }
    });

    ffmpegProcess.on('error', (err: Error) => {
      console.error('[FFmpegExport] 进程错误:', err);
      currentSession = null;
      reject(err);
    });

    // 保存会话状态
    currentSession = {
      process: ffmpegProcess,
      outputPath,
      width,
      height,
      fps,
      frameCount: 0,
      resolve,
      reject,
      onDone: options.onDone,
    };

    console.log(`[FFmpegExport] 会话已启动: ${width}x${height} @ ${fps}fps -> ${outputPath}`);
    
    // 立即成功返回启动状态
    resolve(outputPath);
  });
}

// ─── 推送单帧 raw RGBA 数据 ───────────────────────────────────
export function pushFrame(frameBuffer: ArrayBuffer): void {
  if (!currentSession) {
    console.warn('[FFmpegExport] pushFrame: 没有活跃的导出会话');
    return;
  }

  const buffer = Buffer.from(frameBuffer);
  const expectedSize = currentSession.width * currentSession.height * 4; // RGBA = 4 bytes/pixel

  if (buffer.byteLength !== expectedSize) {
    console.error(
      `[FFmpegExport] 帧大小不匹配: 期望 ${expectedSize} 字节，收到 ${buffer.byteLength} 字节`
    );
    return;
  }

  // 写入 FFmpeg 的 stdin 管道
  const canWrite = currentSession.process.stdin.write(buffer);
  currentSession.frameCount++;

  // 背压处理：如果管道缓冲区满，等待 drain 事件（避免内存溢出）
  if (!canWrite) {
    // 这里返回一个 Promise，让渲染进程可以 await 背压
    // 实际上 IPC 调用本身已经是异步的，主进程会在 drain 前暂停处理
  }

  if (currentSession.frameCount % 100 === 0) {
    console.log(`[FFmpegExport] 已推送 ${currentSession.frameCount} 帧`);
  }
}

// ─── 推送帧（带背压等待）────────────────────────────────────
export function pushFrameWithBackpressure(frameBuffer: ArrayBuffer): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!currentSession) {
      reject(new Error('没有活跃的导出会话'));
      return;
    }

    const buffer = Buffer.from(frameBuffer);
    const stdin = currentSession.process.stdin;
    currentSession.frameCount++;

    const canWrite = stdin.write(buffer, (err) => {
      if (err) reject(err);
      else resolve();
    });

    // 如果管道满了，等待 drain 事件再继续
    if (!canWrite) {
      stdin.once('drain', resolve);
    }
  });
}

// ─── 结束导出会话 ─────────────────────────────────────────────
export function finishExport(): void {
  if (!currentSession) {
    console.warn('[FFmpegExport] finishExport: 没有活跃的导出会话');
    return;
  }

  console.log(`[FFmpegExport] 关闭 stdin，等待 FFmpeg 完成编码... 总帧数: ${currentSession.frameCount}`);

  // 关闭 stdin，通知 FFmpeg 输入结束，触发最终编码和文件写入
  currentSession.process.stdin.end();
}

// ─── 取消导出（用于用户主动中止）────────────────────────────
export function cancelExport(): void {
  if (activeFastExportProcess) {
    console.log('[FastExport] 用户取消快速导出');
    try {
      activeFastExportProcess.kill('SIGTERM');
    } catch {
      // ignore
    }
    activeFastExportProcess = null;
    const filesToClean = activeFastExportTempFiles;
    activeFastExportTempFiles = [];
    setTimeout(() => {
      for (const f of filesToClean) {
        if (fs.existsSync(f)) {
          try {
            fs.unlinkSync(f);
          } catch {
            // ignore
          }
        }
      }
    }, 400);
  }

  if (!currentSession) return;

  console.log('[FFmpegExport] 用户取消导出');
  currentSession.process.kill('SIGTERM');

  // 清理输出文件
  const outputPath = currentSession.outputPath;
  setTimeout(() => {
    if (fs.existsSync(outputPath)) {
      fs.unlinkSync(outputPath);
    }
  }, 500);

  currentSession = null;
}

// ─── 查询导出状态 ─────────────────────────────────────────────
export function getExportStatus(): { active: boolean; frameCount: number } {
  return {
    active: currentSession !== null,
    frameCount: currentSession?.frameCount ?? 0,
  };
}

// ─── 纯 FFmpeg 快速导出（10-20x 速度）──────────────────────────
// 完全绕过浏览器渲染管线，由 FFmpeg 进行解码→滤镜→编码一条龙
export interface FastExportOptions {
  inputPath: string;       // 源视频路径
  outputPath: string;      // 输出 MP4 路径
  width: number;           // 输出画布宽度
  height: number;          // 输出画布高度
  fps: number;
  padding?: number;        // 内边距 (px)
  borderRadius?: number;   // 圆角半径
  background?: string;     // 背景色，如 '#1a1a2e'
  crf?: number;
  /** 预烘焙的镂空边框 PNG (base64, 不含 data: 前缀)，含壁纸+模糊+阴影+圆角透明洞 */
  overlayPngBase64?: string;
  /** 视频在目标画布中的显示区域（像素） */
  videoRect?: { x: number; y: number; width: number; height: number };
  /** 源视频裁剪区域（像素） */
  cropRect?: { sx: number; sy: number; sw: number; sh: number };
  /** 剪辑保留片段（秒）；未传或仅完整一段时走音频直通 */
  segments?: Array<{ start: number; end: number }>;
  /** 动态缩放区域（已映射到剪辑后时间轴，单位：秒） */
  zoomRegions?: Array<{
    startSec: number;
    endSec: number;
    scale: number;
    focusX: number;
    focusY: number;
    fadeInSec?: number;
    fadeOutSec?: number;
  }>;
  /** 是否包含音频轨（配合 segments 裁剪时使用） */
  hasAudio?: boolean;
  /** 编码模式：'cpu' 强制多线程 libx264 superfast，'auto' 自动按 GPU 选择 */
  encoderMode?: 'cpu' | 'auto';
  onProgress?: (progress: { percentage: number; speed: string }) => void;
  onDone?: (result: { success: boolean; outputPath?: string; error?: string }) => void;
}

export function fastExport(options: FastExportOptions): Promise<{ success: boolean; outputPath?: string; error?: string }> {
  return new Promise((resolve) => {
    const {
      inputPath,
      outputPath,
      width,
      height,
      fps,
      padding = 32,
      background = '#1a1a2e',
      crf = 18,
      overlayPngBase64,
      videoRect,
      cropRect,
      segments,
      zoomRegions,
      hasAudio = true,
      encoderMode = 'auto',
    } = options;

    // 转换 file:// URL
    let finalInputPath = inputPath;
    if (inputPath.startsWith('file:///')) {
      try {
        const { fileURLToPath } = require('node:url');
        finalInputPath = fileURLToPath(inputPath);
      } catch (e) {
        console.error('[FastExport] URL 转换失败:', e);
      }
    }

    // 确保输出目录存在
    const dir = path.dirname(outputPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    // 若传入了预烘焙镂空边框 PNG，写入临时文件供 FFmpeg 叠加
    let overlayTempPath: string | null = null;
    if (overlayPngBase64) {
      try {
        overlayTempPath = path.join(dir, `overlay_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.png`);
        fs.writeFileSync(overlayTempPath, Buffer.from(overlayPngBase64, 'base64'));
      } catch (e) {
        console.error('[FastExport] 写入边框叠加 PNG 失败:', e);
        resolve({ success: false, error: `写入边框叠加图失败: ${(e as Error).message}` });
        return;
      }
    }

    const cleanupOverlay = () => {
      if (overlayTempPath && fs.existsSync(overlayTempPath)) {
        try {
          fs.unlinkSync(overlayTempPath);
        } catch {
          // ignore
        }
      }
    };

    const ffmpegPath = getFfmpegPath();
    const gpu = encoderMode === 'cpu' ? 'cpu' : getGpuType();
    console.log('[FastExport] 模式:', encoderMode, 'GPU:', gpu, '输入:', finalInputPath);

    const inputArgs: string[] = ['-i', finalInputPath];
    if (overlayTempPath) {
      inputArgs.push('-loop', '1', '-i', overlayTempPath);
    }

    const hasTrims = Boolean(segments && segments.length > 0);
    // 剪辑模式下探测源视频是否真的包含音频轨，避免静音模式录制的纯视频 MP4 触发 [0:a] 找不到流报错
    let effectiveHasAudio = hasAudio;
    if (hasTrims && effectiveHasAudio) {
      try {
        const { spawnSync } = require('node:child_process');
        const probe = spawnSync(ffmpegPath, ['-i', finalInputPath], { encoding: 'utf8', timeout: 3000 });
        if (probe.stderr && !/Stream #\d+:\d+.*Audio:/i.test(probe.stderr)) {
          effectiveHasAudio = false;
        }
      } catch {
        // ignore probe error
      }
    }

    const filters: string[] = [];
    let videoInputLabel = '0:v';
    let audioMapArgs: string[];

    if (hasTrims && segments) {
      const vLabels: string[] = [];
      const aLabels: string[] = [];
      segments.forEach((seg, idx) => {
        const start = Math.max(0, seg.start).toFixed(4);
        const end = Math.max(seg.start + 0.01, seg.end).toFixed(4);
        filters.push(`[0:v]trim=start=${start}:end=${end},setpts=PTS-STARTPTS[vt${idx}]`);
        vLabels.push(`[vt${idx}]`);
        if (effectiveHasAudio) {
          filters.push(`[0:a]atrim=start=${start}:end=${end},asetpts=PTS-STARTPTS[at${idx}]`);
          aLabels.push(`[at${idx}]`);
        }
      });

      if (segments.length > 1) {
        filters.push(`${vLabels.join('')}concat=n=${segments.length}:v=1:a=0[vtrimmed]`);
        videoInputLabel = 'vtrimmed';
        if (effectiveHasAudio) {
          filters.push(`${aLabels.join('')}concat=n=${segments.length}:v=0:a=1[atrimmed]`);
          audioMapArgs = ['-map', '[atrimmed]', '-c:a', 'aac', '-b:a', '192k'];
        } else {
          audioMapArgs = ['-an'];
        }
      } else {
        videoInputLabel = 'vt0';
        audioMapArgs = effectiveHasAudio ? ['-map', '[at0]', '-c:a', 'aac', '-b:a', '192k'] : ['-an'];
      }
    } else {
      // 无剪辑时音频零重编码直接 copy
      audioMapArgs = ['-map', '0:a?', '-c:a', 'copy'];
    }

    if (overlayTempPath && videoRect) {
      const targetW = Math.max(2, Math.round(videoRect.width / 2) * 2);
      const targetH = Math.max(2, Math.round(videoRect.height / 2) * 2);
      const posX = Math.max(0, Math.round(videoRect.x));
      const posY = Math.max(0, Math.round(videoRect.y));

      const cropPrefix =
        cropRect && cropRect.sw > 0 && cropRect.sh > 0
          ? `crop=${Math.round(cropRect.sw)}:${Math.round(cropRect.sh)}:${Math.round(cropRect.sx)}:${Math.round(cropRect.sy)},`
          : '';

      filters.push(
        `[${videoInputLabel}]${cropPrefix}scale=${targetW}:${targetH}:flags=bicubic,` +
          `pad=${width}:${height}:${posX}:${posY}:color=black,fps=${fps}[vpad]`
      );

      if (zoomRegions && zoomRegions.length > 0) {
        // 使用 FFmpeg 原生 zoompan 实现逐帧 smoothStep 动态放大（严格限制在 [startSec, endSec] 内）
        const zTerms: string[] = [];
        let fxExpr = '0.5';
        let fyExpr = '0.5';

        // 从后往前嵌套 if(between(...))，生成焦点坐标表达式
        for (let i = zoomRegions.length - 1; i >= 0; i--) {
          const r = zoomRegions[i];
          const dur = Math.max(0.02, r.endSec - r.startSec);
          let inSec = Math.max(0, r.fadeInSec ?? 0.6);
          let outSec = Math.max(0, r.fadeOutSec ?? 0.6);
          if (inSec + outSec > dur && inSec + outSec > 0) {
            const ratio = dur / (inSec + outSec);
            inSec *= ratio;
            outSec *= ratio;
          }
          const s = r.startSec.toFixed(4);
          const e = r.endSec.toFixed(4);
          const delta = Math.max(0, r.scale - 1).toFixed(4);
          const inExpr = inSec <= 0.001
            ? `gte(it\\,${s})`
            : `clip((it-${s})/${inSec.toFixed(4)}\\,0\\,1)`;
          const outExpr = outSec <= 0.001
            ? `lte(it\\,${e})`
            : `clip((${e}-it)/${outSec.toFixed(4)}\\,0\\,1)`;
          const u = `min(${inExpr}\\,${outExpr})`;
          zTerms.push(`${delta}*(${u}*${u}*(3-2*${u}))`);
          fxExpr = `if(between(it\\,${s}\\,${e})\\,${r.focusX.toFixed(4)}\\,${fxExpr})`;
          fyExpr = `if(between(it\\,${s}\\,${e})\\,${r.focusY.toFixed(4)}\\,${fyExpr})`;
        }

        const zExpr = `1+${zTerms.join('+')}`;
        const xExpr = `clip((${fxExpr})*iw-iw/zoom/2\\,0\\,iw-iw/zoom)`;
        const yExpr = `clip((${fyExpr})*ih-ih/zoom/2\\,0\\,ih-ih/zoom)`;
        filters.push(
          `[vpad][1:v]overlay=0:0:shortest=1:format=auto,` +
            `zoompan=z='${zExpr}':x='${xExpr}':y='${yExpr}':d=1:s=${width}x${height}:fps=${fps}[out]`
        );
      } else {
        filters.push(`[vpad][1:v]overlay=0:0:shortest=1:format=auto[out]`);
      }
    } else {
      const videoW = Math.max(2, width - padding * 2);
      const videoH = Math.max(2, height - padding * 2);
      filters.push(
        `[${videoInputLabel}]scale=${videoW}:${videoH}:force_original_aspect_ratio=decrease:flags=lanczos+accurate_rnd+full_chroma_int,` +
          `pad=${videoW}:${videoH}:(ow-iw)/2:(oh-ih)/2:color=${background},fps=${fps}[scaled]`
      );
      filters.push(`color=c=${background}:s=${width}x${height}:r=${fps}[bg]`);
      filters.push(`[bg][scaled]overlay=${padding}:${padding}:shortest=1[out]`);
    }

    const filterComplex = filters.join(';');

    const fastColorArgs = [
      '-colorspace', 'bt709',
      '-color_primaries', 'bt709',
      '-color_trc', 'bt709',
      '-color_range', 'tv',
    ];

    let encoderArgs: string[];
    if (encoderMode === 'cpu') {
      encoderArgs = [
        '-c:v', 'libx264',
        '-preset', 'superfast',
        '-crf', String(crf),
        '-profile:v', 'high',
        '-pix_fmt', 'yuv420p',
        ...fastColorArgs,
      ];
    } else if (process.platform === 'darwin') {
      encoderArgs = ['-c:v', 'h264_videotoolbox', '-q:v', '75', '-profile:v', 'high', '-pix_fmt', 'yuv420p', ...fastColorArgs];
    } else if (gpu === 'nvidia') {
      encoderArgs = ['-c:v', 'h264_nvenc', '-preset', 'p4', '-tune', 'hq', '-rc', 'vbr', '-cq', String(crf), '-b:v', '0', '-profile:v', 'high', '-pix_fmt', 'yuv420p', ...fastColorArgs];
    } else if (gpu === 'intel') {
      encoderArgs = ['-c:v', 'h264_qsv', '-preset', 'veryfast', '-global_quality', String(crf), '-profile:v', 'high', '-pix_fmt', 'nv12', ...fastColorArgs];
    } else {
      encoderArgs = ['-c:v', 'libx264', '-preset', 'superfast', '-crf', String(crf), '-profile:v', 'high', '-pix_fmt', 'yuv420p', ...fastColorArgs];
    }

    const ffmpegArgs = [
      ...inputArgs,
      '-filter_complex', filterComplex,
      '-map', '[out]',
      ...audioMapArgs,
      ...encoderArgs,
      '-movflags', '+faststart',
      '-threads', '0',
      '-y',
      outputPath,
    ];

    console.log('[FastExport] 启动 FFmpeg 极速管线:', ffmpegPath);

    const ffmpegProcess = spawn(ffmpegPath, ffmpegArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    activeFastExportProcess = ffmpegProcess;
    activeFastExportTempFiles = overlayTempPath ? [outputPath, overlayTempPath] : [outputPath];

    let duration = hasTrims && segments
      ? segments.reduce((acc, s) => acc + Math.max(0, s.end - s.start), 0)
      : 0;

    ffmpegProcess.stderr.on('data', (data: Buffer) => {
      const msg = data.toString();

      if (duration <= 0) {
        const durationMatch = msg.match(/Duration:\s*(\d+):(\d+):(\d+\.\d+)/);
        if (durationMatch) {
          duration =
            parseInt(durationMatch[1]) * 3600 +
            parseInt(durationMatch[2]) * 60 +
            parseFloat(durationMatch[3]);
        }
      }

      const timeMatch = msg.match(/time=(\d+):(\d+):(\d+\.\d+)/);
      const speedMatch = msg.match(/speed=\s*([\d.]+)x/);
      if (timeMatch && duration > 0 && options.onProgress) {
        const currentTime =
          parseInt(timeMatch[1]) * 3600 +
          parseInt(timeMatch[2]) * 60 +
          parseFloat(timeMatch[3]);
        const percentage = Math.min(Math.round((currentTime / duration) * 100), 99);
        const speed = speedMatch ? speedMatch[1] + 'x' : '';
        options.onProgress({ percentage, speed });
      }
    });

    ffmpegProcess.on('close', (code: number | null) => {
      activeFastExportProcess = null;
      activeFastExportTempFiles = [];
      cleanupOverlay();

      const result = code === 0
        ? { success: true, outputPath }
        : { success: false, error: `FFmpeg 退出码: ${code}` };

      console.log('[FastExport]', code === 0 ? '导出成功!' : `导出失败 (code=${code})`);
      options.onDone?.(result);
      resolve(result);
    });

    ffmpegProcess.on('error', (err: Error) => {
      activeFastExportProcess = null;
      activeFastExportTempFiles = [];
      cleanupOverlay();
      console.error('[FastExport] 进程错误:', err);
      resolve({ success: false, error: err.message });
    });
  });
}

// ─── 录制后闪电混流（Remux to MP4） ──────────────────────────
export function remuxToMp4(inputPath: string, outputPath: string): Promise<{ success: boolean; error?: string }> {
  return new Promise((resolve) => {
    const ffmpegPath = getFfmpegPath();
    const args = [
      '-i', inputPath,
      '-c:v', 'copy',
      '-c:a', 'aac',
      '-b:a', '192k',
      '-movflags', '+faststart',
      '-y',
      outputPath
    ];
    
    console.log('[Remux] 开始闪电混流:', ffmpegPath, args.join(' '));
    const process = spawn(ffmpegPath, args);
    
    process.on('close', (code) => {
      if (code === 0) {
        console.log('[Remux] 混流成功:', outputPath);
        resolve({ success: true });
      } else {
        console.error('[Remux] 混流失败, code:', code);
        resolve({ success: false, error: `FFmpeg 退出码: ${code}` });
      }
    });

    process.on('error', (err) => {
      console.error('[Remux] 混流进程启动失败:', err);
      resolve({ success: false, error: err.message });
    });
  });
}
