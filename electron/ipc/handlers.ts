import { createRequire } from 'node:module'
import type { BrowserWindow as BrowserWindowType } from 'electron'
const require = createRequire(import.meta.url)
const { ipcMain, desktopCapturer, shell, app, dialog, screen } = require('electron')
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { getRecordingsDir, getDefaultExportDir } from '../main'
import type { UiohookMouseEvent } from 'uiohook-napi'
import { remuxToMp4 } from '../ffmpegExport'
import { nativeRecorder } from '../nativeRecorder'

type UiohookModule = typeof import('uiohook-napi')
let cachedUiohook: UiohookModule['uIOhook'] | null = null

function getUiohook(): UiohookModule['uIOhook'] | null {
  if (cachedUiohook) return cachedUiohook
  try {
    const mod = require('uiohook-napi') as UiohookModule
    cachedUiohook = mod.uIOhook
    return cachedUiohook
  } catch (err) {
    console.error('Failed to load uiohook-napi:', err)
    return null
  }
}

const execFileAsync = promisify(execFile)

interface HardwareProfileResult {
  platform: string
  cpuModel: string
  cpuCores: number
  totalMemoryGB: number
  gpus: string[]
  gpuTier: 'high' | 'medium' | 'low'
}

let cachedHardwareProfile: HardwareProfileResult | null = null

function classifyGpuTier(gpus: string[], platform: string): 'high' | 'medium' | 'low' {
  if (platform === 'darwin') return 'high'
  const joined = gpus.join(' ').toLowerCase()
  if (
    /rtx\s*\d|gtx\s*(16|20|30|40|50)|rx\s*(6|7|8|9)\d{2}|arc\s*a\d|quadro\s*rtx|radeon\s*pro\s*w/.test(joined)
  ) {
    return 'high'
  }
  if (
    /gtx\s*(9|10)|rx\s*(5|4)\d{2}|iris\s*(xe|plus)|uhd\s*graphics\s*(6|7)|radeon\s*graphics/.test(joined)
  ) {
    return 'medium'
  }
  return 'low'
}

async function detectPhysicalGpus(): Promise<string[]> {
  if (process.platform === 'win32') {
    try {
      const { stdout } = await execFileAsync(
        'powershell',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          'Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name',
        ],
        { timeout: 3000 }
      )
      const virtualPattern = /oray|mumu|virtual|parsec|spacedesk|usb\s*mini|basic\s*display|idd|citrix|vmware/i
      return stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0 && !virtualPattern.test(s))
    } catch {
      return []
    }
  }
  if (process.platform === 'darwin') {
    return ['Apple VideoToolbox GPU']
  }
  return []
}

// 鼠标轨迹仅用于编辑器放大框体标注（支持线性插值），8Hz（125ms）即可满足精度且大幅降低 GetCursorPos 频率
const MOUSE_SAMPLE_INTERVAL_MS = 125
const MOUSE_SAMPLE_FPS = Math.round(1000 / MOUSE_SAMPLE_INTERVAL_MS)

let selectedSource: any = null
let mouseTrackingInterval: NodeJS.Timeout | null = null
let mousePositions: Array<{ time: number; x: number; y: number }> = []
let mouseClicks: Array<{ time: number; x: number; y: number; button: 'left' | 'right' | 'middle' }> = []
let mouseTrackingStartTime: number = 0
let mousePausedTotalMs: number = 0
let mousePauseStartedAt: number | null = null
let isMouseTrackingPaused: boolean = false
let recordingSourceBounds: { x: number; y: number; width: number; height: number } | null = null
let isRecordingMouse: boolean = false
let usingUiohookForRecording: boolean = false

function stopMousePositionSampler(): void {
  if (mouseTrackingInterval) {
    clearInterval(mouseTrackingInterval)
    mouseTrackingInterval = null
  }
}

function startMousePositionSampler(): void {
  stopMousePositionSampler()
  mouseTrackingInterval = setInterval(() => {
    if (!isRecordingMouse || isMouseTrackingPaused) return
    const cursorPos = screen.getCursorScreenPoint()
    const time = getEffectiveMouseTimeMs()

    let relativeX = cursorPos.x
    let relativeY = cursorPos.y

    if (recordingSourceBounds) {
      relativeX = cursorPos.x - recordingSourceBounds.x
      relativeY = cursorPos.y - recordingSourceBounds.y
    }

    mousePositions.push({
      time,
      x: relativeX,
      y: relativeY
    })
  }, MOUSE_SAMPLE_INTERVAL_MS)
}

function getEffectiveMouseTimeMs(): number {
  const now = mousePauseStartedAt ?? Date.now()
  return Math.max(0, now - mouseTrackingStartTime - mousePausedTotalMs)
}

function pauseMouseTracking(): void {
  if (isRecordingMouse && !isMouseTrackingPaused) {
    isMouseTrackingPaused = true
    mousePauseStartedAt = Date.now()
    // 暂停期间彻底停止定时器，避免主进程空转唤醒
    stopMousePositionSampler()
  }
}

function resumeMouseTracking(): void {
  if (isRecordingMouse && isMouseTrackingPaused) {
    if (mousePauseStartedAt !== null) {
      mousePausedTotalMs += Date.now() - mousePauseStartedAt
      mousePauseStartedAt = null
    }
    isMouseTrackingPaused = false
    startMousePositionSampler()
  }
}

function recordMouseClick(button: 'left' | 'right' | 'middle'): void {
  if (!isRecordingMouse || isMouseTrackingPaused) return

  const time = getEffectiveMouseTimeMs()
  const cursorPos = screen.getCursorScreenPoint()

  let relativeX = cursorPos.x
  let relativeY = cursorPos.y

  if (recordingSourceBounds) {
    relativeX = cursorPos.x - recordingSourceBounds.x
    relativeY = cursorPos.y - recordingSourceBounds.y
  }

  mouseClicks.push({
    time,
    x: relativeX,
    y: relativeY,
    button
  })
}

function handleMouseDown(e: UiohookMouseEvent): void {
  let button: 'left' | 'right' | 'middle' = 'left'
  if (e.button === 1) button = 'left'
  else if (e.button === 2) button = 'right'
  else if (e.button === 3) button = 'middle'

  recordMouseClick(button)
}

export function registerIpcHandlers(
  createEditorWindow: () => void,
  createSourceSelectorWindow: () => BrowserWindowType,
  getMainWindow: () => BrowserWindowType | null,
  getSourceSelectorWindow: () => BrowserWindowType | null,
  onRecordingStateChange?: (recording: boolean, sourceName: string) => void
) {
  ipcMain.handle('get-sources', async (_: unknown, opts: Electron.SourcesOptions) => {
    // desktopCapturer.getSources 底层使用 WGC (Windows Graphics Capture) 获取缩略图
    // 在遍历某些特殊窗口（如最小化、受保护或 0x0 大小的窗口）时，可能会在控制台产生
    // "ERROR:wgc_capturer_win.cc ... Failed to start capture" 错误日志。
    // 这是 Electron/Chromium 底层的已知行为，不影响功能，可以忽略。
    const sources = await desktopCapturer.getSources(opts)
    return sources.map((source: any) => ({
      id: source.id,
      name: source.name,
      display_id: source.display_id,
      thumbnail: source.thumbnail ? source.thumbnail.toDataURL() : null,
      appIcon: source.appIcon ? source.appIcon.toDataURL() : null
    }))
  })

  ipcMain.handle('select-source', (_: unknown, source: any) => {
    selectedSource = source
    const sourceSelectorWin = getSourceSelectorWindow()
    if (sourceSelectorWin) {
      sourceSelectorWin.close()
    }
    return selectedSource
  })

  ipcMain.handle('get-selected-source', () => {
    return selectedSource
  })

  ipcMain.handle('open-source-selector', () => {
    const sourceSelectorWin = getSourceSelectorWindow()
    if (sourceSelectorWin) {
      sourceSelectorWin.focus()
      return
    }
    createSourceSelectorWindow()
  })

  ipcMain.handle('switch-to-editor', () => {
    const mainWin = getMainWindow()
    if (mainWin) {
      mainWin.close()
    }
    createEditorWindow()
  })



  ipcMain.handle('store-recorded-video', async (_: unknown, videoData: ArrayBuffer, fileName: string) => {
    try {
      const recordingsDir = getRecordingsDir()
      await fs.mkdir(recordingsDir, { recursive: true })
      let videoPath = path.join(recordingsDir, fileName)
      await fs.writeFile(videoPath, Buffer.from(videoData))

      // 录制后闪电混流：将 webm 重建索引并无损转封装为带有 faststart 的 mp4，以极大提升编辑器寻址性能
      if (fileName.endsWith('.webm')) {
        const mp4FileName = fileName.replace(/\.webm$/, '.mp4')
        const mp4Path = path.join(recordingsDir, mp4FileName)
        
        try {
          const remuxResult = await remuxToMp4(videoPath, mp4Path)
          if (remuxResult.success) {
            // 混流成功，删除原始的不带索引的 webm，更新为 mp4 路径
            await fs.unlink(videoPath).catch(e => console.error('删除原始 webm 失败', e))
            videoPath = mp4Path
            fileName = mp4FileName
          }
        } catch (e) {
          console.error('[Remux] 混流过程发生异常 (这不影响视频本身):', e)
          // 降级：如果失败，就继续用原来的 webm
        }
      }

      currentVideoPath = videoPath;

      // 保存鼠标位置和点击数据
      if (mousePositions.length > 0 || mouseClicks.length > 0) {
        const mouseDataFileName = fileName.replace(/\.[^.]+$/, '.mouse.json')
        const mouseDataPath = path.join(recordingsDir, mouseDataFileName)
        await fs.writeFile(mouseDataPath, JSON.stringify({
          version: 2,  // 升级到 v2，包含点击数据
          frameRate: MOUSE_SAMPLE_FPS,
          sourceWidth: recordingSourceBounds?.width || 0,
          sourceHeight: recordingSourceBounds?.height || 0,
          positions: mousePositions,
          clicks: mouseClicks
        }))
        mousePositions = [] // 清空数据
        mouseClicks = []    // 清空点击数据
      }

      return {
        success: true,
        path: videoPath,
        message: 'Video stored successfully'
      }
    } catch (error) {
      console.error('Failed to store video:', error)
      return {
        success: false,
        message: 'Failed to store video',
        error: String(error)
      }
    }
  })



  ipcMain.handle('get-recorded-video-path', async () => {
    try {
      const recordingsDir = getRecordingsDir()
      await fs.mkdir(recordingsDir, { recursive: true })
      const files = await fs.readdir(recordingsDir)
      const videoFiles = files.filter(file => file.endsWith('.mp4') || file.endsWith('.webm'))

      if (videoFiles.length === 0) {
        return { success: false, message: 'No recorded video found' }
      }

      const latestVideo = videoFiles.sort().reverse()[0]
      const videoPath = path.join(recordingsDir, latestVideo)

      return { success: true, path: videoPath }
    } catch (error) {
      console.error('Failed to get video path:', error)
      return { success: false, message: 'Failed to get video path', error: String(error) }
    }
  })

  // ── 原生 Rust 硬件录屏引擎 IPC ────────────────────────────────────
  ipcMain.handle('native-recorder:check', async () => {
    return await nativeRecorder.checkAvailability()
  })

  ipcMain.handle('native-recorder:start', async (_: unknown, opts: {
    audioMode?: 'none' | 'system' | 'mic' | 'both'
    fps?: number
    codec?: 'h264' | 'hevc'
    captureCursor?: boolean
  }) => {
    if (!selectedSource) {
      return { success: false, error: '请先选择录制源' }
    }
    const recordingsDir = getRecordingsDir()
    await fs.mkdir(recordingsDir, { recursive: true })
    const fileName = `recording-${Date.now()}.mp4`
    const outputPath = path.join(recordingsDir, fileName)
    return await nativeRecorder.start({
      outputPath,
      sourceId: selectedSource.id,
      sourceName: selectedSource.name,
      displayId: selectedSource.display_id,
      audioMode: opts?.audioMode ?? 'none',
      fps: opts?.fps ?? 60,
      codec: opts?.codec ?? 'h264',
      captureCursor: opts?.captureCursor ?? true,
    })
  })

  ipcMain.handle('native-recorder:pause', async () => {
    const res = await nativeRecorder.pause()
    if (res.success) {
      pauseMouseTracking()
    }
    return res
  })

  ipcMain.handle('native-recorder:resume', async () => {
    const res = await nativeRecorder.resume()
    if (res.success) {
      resumeMouseTracking()
    }
    return res
  })

  ipcMain.handle('native-recorder:stop', async () => {
    const result = await nativeRecorder.stop()
    if (result.success && result.outputPath) {
      currentVideoPath = result.outputPath
      // 将采集到的鼠标轨迹和点击数据写入对应的 .mouse.json（供编辑器自动缩放使用）
      if (mousePositions.length > 0 || mouseClicks.length > 0) {
        try {
          const mouseDataPath = result.outputPath.replace(/\.[^.]+$/, '.mouse.json')
          await fs.writeFile(mouseDataPath, JSON.stringify({
            version: 2,
            frameRate: MOUSE_SAMPLE_FPS,
            sourceWidth: recordingSourceBounds?.width || 0,
            sourceHeight: recordingSourceBounds?.height || 0,
            positions: mousePositions,
            clicks: mouseClicks
          }))
          mousePositions = []
          mouseClicks = []
        } catch (err) {
          console.error('[NativeRecorder] 保存鼠标轨迹数据失败:', err)
        }
      }
    }
    return result
  })

  ipcMain.handle('set-recording-state', (_: unknown, recording: boolean) => {
    const source = selectedSource || { name: 'Screen' }
    if (onRecordingStateChange) {
      onRecordingStateChange(recording, source.name)
    }

    // 录屏期间保持控制条窗口可见，用户可以在控制条中直接停止录制；
    // Windows 下录制时排除悬浮窗被 WGC 捕获，减轻透明置顶层与 CAD 硬件加速视口的 DWM/MPO 合成冲突
    const mainWin = getMainWindow()
    if (mainWin && !mainWin.isDestroyed()) {
      if (process.platform === 'win32') {
        try {
          mainWin.setContentProtection(recording)
        } catch (err) {
          console.warn('[HUD] setContentProtection failed:', err)
        }
      }
    }

    // 鼠标位置追踪
    if (recording) {
      // 开始录制时，获取录制源的边界
      // 对于全屏录制，获取显示器边界
      // 对于窗口录制，需要从 source 获取窗口位置
      recordingSourceBounds = null

      if (selectedSource) {
        const displays = screen.getAllDisplays() as Array<{ id: number; bounds: { x: number; y: number; width: number; height: number } }>
        // 检查是否是显示器录制
        if (selectedSource.display_id) {
          const targetDisplay = displays.find((d) => String(d.id) === String(selectedSource.display_id))
          if (targetDisplay) {
            recordingSourceBounds = targetDisplay.bounds
          }
        }

        // 若 display_id 缺失但 source.id 为 screen:<index>:...，按显示器索引匹配
        if (!recordingSourceBounds && typeof selectedSource.id === 'string' && selectedSource.id.startsWith('screen:')) {
          const idx = Number.parseInt(selectedSource.id.split(':')[1] || '0', 10)
          if (Number.isFinite(idx) && idx >= 0 && idx < displays.length) {
            recordingSourceBounds = displays[idx].bounds
          }
        }

        // 如果没有找到显示器边界，使用主显示器
        if (!recordingSourceBounds) {
          const primaryDisplay = screen.getPrimaryDisplay()
          recordingSourceBounds = primaryDisplay.bounds
        }
      }

      mousePositions = []
      mouseClicks = []
      mouseTrackingStartTime = Date.now()
      mousePausedTotalMs = 0
      mousePauseStartedAt = null
      isMouseTrackingPaused = false
      isRecordingMouse = true

      // Windows 原生录制模式下使用 Rust 侧异步 Raw Input 接收鼠标点击，
      // 避免加载 uIOhook 安装 WH_MOUSE_LL/WH_KEYBOARD_LL 全局低级钩子阻塞中望 CAD 等软件消息队列
      const useNativeMousePolling = process.platform === 'win32' && nativeRecorder.isActive()
      if (useNativeMousePolling) {
        usingUiohookForRecording = false
        nativeRecorder.setMouseClickListener(recordMouseClick)
      } else {
        nativeRecorder.setMouseClickListener(null)
        const hook = getUiohook()
        if (hook) {
          hook.off('mousedown', handleMouseDown)
          hook.on('mousedown', handleMouseDown)

          try {
            hook.start()
            usingUiohookForRecording = true
          } catch (err) {
            usingUiohookForRecording = false
            console.error('Failed to start uIOhook:', err)
          }
        }
      }

      // 低频记录鼠标位置（8Hz，暂停时彻底停止定时器）
      startMousePositionSampler()
    } else {
      // 停止录制时，停止鼠标追踪和点击监听
      isRecordingMouse = false
      isMouseTrackingPaused = false
      mousePauseStartedAt = null

      stopMousePositionSampler()

      nativeRecorder.setMouseClickListener(null)

      if (usingUiohookForRecording) {
        usingUiohookForRecording = false
        const hook = getUiohook()
        if (hook) {
          hook.off('mousedown', handleMouseDown)

          // 停止 uiohook
          try {
            hook.stop()
          } catch (err) {
            console.error('Failed to stop uIOhook:', err)
          }
        }
      }

      // 注意：不要在这里清除 recordingSourceBounds，因为 store-recorded-video 需要用到它
      // 它会在下一次开始录制时被重置
      // recordingSourceBounds = null
    }
  })


  ipcMain.handle('open-external-url', async (_: unknown, url: string) => {
    try {
      const parsed = new URL(url)
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        return { success: false, error: `Blocked disallowed URL protocol: ${parsed.protocol}` }
      }
      await shell.openExternal(parsed.toString())
      return { success: true }
    } catch (error) {
      console.error('Failed to open URL:', error)
      return { success: false, error: String(error) }
    }
  })

  // Return base path for assets so renderer can resolve file:// paths in production
  // In production, extraResources copies public/wallpapers to resources/wallpapers
  // So we return resourcesPath directly (wallpapers will be at resourcesPath/wallpapers/...)
  ipcMain.handle('get-asset-base-path', () => {
    try {
      if (app.isPackaged) {
        // In production, resources are in process.resourcesPath
        // e.g., wallpapers are at resources/wallpapers/wallpaper1.jpg
        return process.resourcesPath
      }
      // In development, resources are served from public/ directory
      // e.g., wallpapers are at public/wallpapers/wallpaper1.jpg
      return path.join(app.getAppPath(), 'public')
    } catch (err) {
      console.error('Failed to resolve asset base path:', err)
      return null
    }
  })

  ipcMain.handle('save-exported-video', async (_: unknown, videoData: ArrayBuffer, fileName: string) => {
    try {
      const defaultExportDir = getDefaultExportDir();
      if (defaultExportDir) {
        await fs.mkdir(defaultExportDir, { recursive: true });
        const targetPath = path.join(defaultExportDir, path.basename(fileName || `export-${Date.now()}.mp4`));
        await fs.writeFile(targetPath, Buffer.from(videoData));
        return {
          success: true,
          path: targetPath,
          message: 'Video exported successfully'
        };
      }

      // Get focused window to use as parent for the dialog
      // This allows the system dialog to be properly sized and modal
      const { BrowserWindow } = require('electron');
      const parentWindow = BrowserWindow.getFocusedWindow();
      
      const result = await dialog.showSaveDialog(parentWindow, {
        title: 'Save Exported Video',
        defaultPath: path.join(app.getPath('downloads'), fileName),
        filters: [
          { name: 'MP4 Video', extensions: ['mp4'] }
        ],
        properties: ['createDirectory', 'showOverwriteConfirmation']
      });

      if (result.canceled || !result.filePath) {
        return {
          success: false,
          cancelled: true,
          message: 'Export cancelled'
        };
      }
      await fs.writeFile(result.filePath, Buffer.from(videoData));

      return {
        success: true,
        path: result.filePath,
        message: 'Video exported successfully'
      };
    } catch (error) {
      console.error('Failed to save exported video:', error)
      return {
        success: false,
        message: 'Failed to save exported video',
        error: String(error)
      }
    }
  })

  ipcMain.handle('open-video-file-picker', async () => {
    try {
      const result = await dialog.showOpenDialog({
        title: 'Select Video File',
        defaultPath: getRecordingsDir(),
        filters: [
          { name: 'Video Files', extensions: ['webm', 'mp4', 'mov', 'avi', 'mkv'] },
          { name: 'All Files', extensions: ['*'] }
        ],
        properties: ['openFile']
      });

      if (result.canceled || result.filePaths.length === 0) {
        return { success: false, cancelled: true };
      }

      return {
        success: true,
        path: result.filePaths[0]
      };
    } catch (error) {
      console.error('Failed to open file picker:', error);
      return {
        success: false,
        message: 'Failed to open file picker',
        error: String(error)
      };
    }
  });

  let currentVideoPath: string | null = null;

  ipcMain.handle('set-current-video-path', (_: unknown, path: string) => {
    currentVideoPath = path;
    return { success: true };
  });

  ipcMain.handle('get-current-video-path', () => {
    return currentVideoPath ? { success: true, path: currentVideoPath } : { success: false };
  });

  ipcMain.handle('clear-current-video-path', () => {
    currentVideoPath = null;
    return { success: true };
  });

  ipcMain.handle('get-platform', () => {
    return process.platform;
  });

  ipcMain.handle('get-hardware-profile', async (): Promise<HardwareProfileResult> => {
    if (cachedHardwareProfile) {
      return cachedHardwareProfile;
    }
    const cpus = os.cpus();
    const cpuModel = (cpus[0]?.model || 'Unknown CPU').replace(/\s+/g, ' ').trim();
    const cpuCores = Math.max(1, cpus.length);
    const totalMemoryGB = Math.max(1, Math.round(os.totalmem() / (1024 * 1024 * 1024)));
    const gpus = await detectPhysicalGpus();
    const gpuTier = classifyGpuTier(gpus, process.platform);

    cachedHardwareProfile = {
      platform: process.platform,
      cpuModel,
      cpuCores,
      totalMemoryGB,
      gpus,
      gpuTier,
    };
    return cachedHardwareProfile;
  });

  // 获取视频对应的鼠标位置数据
  ipcMain.handle('get-mouse-data', async (_: unknown, videoPath: string) => {
    try {
      // 从视频路径推断鼠标数据文件路径
      const mouseDataPath = videoPath.replace(/\.[^.]+$/, '.mouse.json')

      try {
        const data = await fs.readFile(mouseDataPath, 'utf-8')
        const mouseData = JSON.parse(data)
        return {
          success: true,
          data: mouseData
        }
      } catch (readError) {
        // 文件不存在，返回空数据
        return {
          success: true,
          data: null,
          message: 'No mouse data found for this video'
        }
      }
    } catch (error) {
      console.error('Failed to get mouse data:', error)
      return {
        success: false,
        message: 'Failed to get mouse data',
        error: String(error)
      }
    }
  });

  ipcMain.handle('resize-overlay', (_: unknown, width: number, height: number) => {
    const mainWin = getMainWindow();
    if (mainWin && !mainWin.isDestroyed()) {
      const bounds = mainWin.getBounds();
      // Calculate new Y to keep the window grounded at the bottom
      const bottom = bounds.y + bounds.height;
      const newY = bottom - height;

      mainWin.setBounds({
        x: bounds.x,
        y: newY,
        width: width,
        height: height
      });
      return { success: true };
    }
    return { success: false };
  });
}
