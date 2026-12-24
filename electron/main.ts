import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { app, BrowserWindow, Tray, Menu, nativeImage, globalShortcut } = require('electron')
import { type BrowserWindow as BrowserWindowType, type Tray as TrayType } from 'electron'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import fs from 'node:fs/promises'
import { createHudOverlayWindow, createEditorWindow, createSourceSelectorWindow, createCountdownWindow } from './windows'
import { registerIpcHandlers } from './ipc/handlers'
import { nativeRecorder } from './nativeRecorder'
import {
  startExportSession,
  pushFrameWithBackpressure,
  finishExport,
  cancelExport,
  getExportStatus,
  fastExport,
  type StartExportOptions,
  type FastExportOptions,
} from './ffmpegExport'
import { initAutoUpdater } from './updater'


const __dirname = path.dirname(fileURLToPath(import.meta.url))

export interface AppSettings {
  zoomDefaultDurationMs: number;
  zoomFadeInMs: number;
  zoomFadeOutMs: number;
  defaultExportDir: string;
  tempDir: string;
}

const DEFAULT_APP_SETTINGS: AppSettings = {
  zoomDefaultDurationMs: 5000,
  zoomFadeInMs: 600,
  zoomFadeOutMs: 600,
  defaultExportDir: '',
  tempDir: '',
};

let currentAppSettings: AppSettings = { ...DEFAULT_APP_SETTINGS };

export const RECORDINGS_DIR = path.join(app.getPath('userData'), 'recordings')

export function getRecordingsDir(): string {
  const custom = currentAppSettings.tempDir.trim();
  return custom ? path.join(custom, 'recordings') : RECORDINGS_DIR;
}

export function getExportTempDir(): string {
  const custom = currentAppSettings.tempDir.trim();
  return custom ? path.join(custom, 'exports') : path.join(app.getPath('temp'), 'openscreenplus-exports');
}

export function getDefaultExportDir(): string {
  return currentAppSettings.defaultExportDir.trim();
}

function sanitizeAppSettings(raw: Partial<AppSettings>): AppSettings {
  const clampNum = (v: unknown, fallback: number, min: number, max: number) => {
    const n = typeof v === 'number' && Number.isFinite(v) ? v : fallback;
    return Math.round(Math.min(max, Math.max(min, n)));
  };
  return {
    zoomDefaultDurationMs: clampNum(raw.zoomDefaultDurationMs, DEFAULT_APP_SETTINGS.zoomDefaultDurationMs, 500, 30000),
    zoomFadeInMs: clampNum(raw.zoomFadeInMs, DEFAULT_APP_SETTINGS.zoomFadeInMs, 0, 5000),
    zoomFadeOutMs: clampNum(raw.zoomFadeOutMs, DEFAULT_APP_SETTINGS.zoomFadeOutMs, 0, 5000),
    defaultExportDir: typeof raw.defaultExportDir === 'string' ? raw.defaultExportDir.trim() : '',
    tempDir: typeof raw.tempDir === 'string' ? raw.tempDir.trim() : '',
  };
}

async function loadAppSettings(): Promise<AppSettings> {
  try {
    const settingsPath = path.join(app.getPath('userData'), 'app-settings.json');
    const data = await fs.readFile(settingsPath, 'utf-8');
    return sanitizeAppSettings(JSON.parse(data) as Partial<AppSettings>);
  } catch {
    return { ...DEFAULT_APP_SETTINGS };
  }
}

async function saveAppSettings(settings: AppSettings): Promise<void> {
  try {
    const settingsPath = path.join(app.getPath('userData'), 'app-settings.json');
    await fs.writeFile(settingsPath, JSON.stringify(settings, null, 2));
  } catch (error) {
    console.error('Failed to save app settings:', error);
  }
}

// 快捷键设置
interface ShortcutSettings {
  stopRecording: string;
  pauseRecording: string;
}

const DEFAULT_SHORTCUTS: ShortcutSettings = {
  stopRecording: 'CommandOrControl+Shift+S',
  pauseRecording: 'CommandOrControl+Shift+P'
};

let currentShortcuts: ShortcutSettings = { ...DEFAULT_SHORTCUTS };
let isRecording = false;


async function ensureRecordingsDir() {
  try {
    await fs.mkdir(getRecordingsDir(), { recursive: true })
  } catch (error) {
    console.error('Failed to create recordings directory:', error)
  }
}

// 加载快捷键设置
async function loadShortcutSettings(): Promise<ShortcutSettings> {
  try {
    const settingsPath = path.join(app.getPath('userData'), 'shortcut-settings.json');
    const data = await fs.readFile(settingsPath, 'utf-8');
    const settings = JSON.parse(data);
    return { ...DEFAULT_SHORTCUTS, ...settings };
  } catch {
    return { ...DEFAULT_SHORTCUTS };
  }
}

// 保存快捷键设置
async function saveShortcutSettings(settings: ShortcutSettings): Promise<void> {
  try {
    const settingsPath = path.join(app.getPath('userData'), 'shortcut-settings.json');
    await fs.writeFile(settingsPath, JSON.stringify(settings, null, 2));
  } catch (error) {
    console.error('Failed to save shortcut settings:', error);
  }
}

// 注册全局快捷键
function registerGlobalShortcuts() {
  // 先注销所有快捷键
  globalShortcut.unregisterAll();

  // 注册停止录制快捷键
  if (currentShortcuts.stopRecording) {
    try {
      globalShortcut.register(currentShortcuts.stopRecording, () => {
        if (isRecording && mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('global-shortcut', 'stop');
          mainWindow.webContents.send('stop-recording-from-tray');
        }
      });
    } catch (error) {
      console.error('Failed to register stop shortcut:', error);
    }
  }

  // 注册暂停录制快捷键
  if (currentShortcuts.pauseRecording) {
    try {
      globalShortcut.register(currentShortcuts.pauseRecording, () => {
        if (isRecording && mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('global-shortcut', 'pause');
          mainWindow.webContents.send('pause-recording-from-tray');
        }
      });
    } catch (error) {
      console.error('Failed to register pause shortcut:', error);
    }
  }
}

// 创建中文菜单栏
function createApplicationMenu() {
  const isMac = process.platform === 'darwin'

  const template: Electron.MenuItemConstructorOptions[] = [
    // macOS 应用菜单
    ...(isMac ? [{
      label: app.name,
      submenu: [
        { role: 'about' as const, label: '关于 OpenScreenPlus' },
        { type: 'separator' as const },
        { role: 'services' as const, label: '服务' },
        { type: 'separator' as const },
        { role: 'hide' as const, label: '隐藏 OpenScreenPlus' },
        { role: 'hideOthers' as const, label: '隐藏其他' },
        { role: 'unhide' as const, label: '显示全部' },
        { type: 'separator' as const },
        { role: 'quit' as const, label: '退出 OpenScreenPlus' }
      ]
    }] : []),
    // 文件菜单
    {
      label: '文件',
      submenu: [
        isMac ? { role: 'close' as const, label: '关闭' } : { role: 'quit' as const, label: '退出' }
      ]
    },
    // 编辑菜单
    {
      label: '编辑',
      submenu: [
        { role: 'undo' as const, label: '撤销' },
        { role: 'redo' as const, label: '重做' },
        { type: 'separator' as const },
        { role: 'cut' as const, label: '剪切' },
        { role: 'copy' as const, label: '复制' },
        { role: 'paste' as const, label: '粘贴' },
        ...(isMac ? [
          { role: 'pasteAndMatchStyle' as const, label: '粘贴并匹配样式' },
          { role: 'delete' as const, label: '删除' },
          { role: 'selectAll' as const, label: '全选' }
        ] : [
          { role: 'delete' as const, label: '删除' },
          { type: 'separator' as const },
          { role: 'selectAll' as const, label: '全选' }
        ])
      ]
    },
    // 视图菜单
    {
      label: '视图',
      submenu: [
        { role: 'reload' as const, label: '重新加载' },
        { role: 'forceReload' as const, label: '强制重新加载' },
        { role: 'toggleDevTools' as const, label: '开发者工具' },
        { type: 'separator' as const },
        { role: 'resetZoom' as const, label: '重置缩放' },
        { role: 'zoomIn' as const, label: '放大' },
        { role: 'zoomOut' as const, label: '缩小' },
        { type: 'separator' as const },
        { role: 'togglefullscreen' as const, label: '全屏' }
      ]
    },
    // 窗口菜单
    {
      label: '窗口',
      submenu: [
        { role: 'minimize' as const, label: '最小化' },
        { role: 'zoom' as const, label: '缩放' },
        ...(isMac ? [
          { type: 'separator' as const },
          { role: 'front' as const, label: '前置全部窗口' }
        ] : [
          { role: 'close' as const, label: '关闭' }
        ])
      ]
    },
    // 帮助菜单
    {
      label: '帮助',
      role: 'help' as const,
      submenu: [
        {
          label: '了解更多',
          click: async () => {
            const { shell } = await import('electron')
            await shell.openExternal('https://github.com/siddharthvaddem/openscreen')
          }
        }
      ]
    }
  ]

  const menu = Menu.buildFromTemplate(template)
  Menu.setApplicationMenu(menu)
}

// The built directory structure
//
// ├─┬─┬ dist
// │ │ └── index.html
// │ │
// │ ├─┬ dist-electron
// │ │ ├── main.js
// │ │ └── preload.mjs
// │
process.env.APP_ROOT = path.join(__dirname, '..')

// Use ['ENV_NAME'] avoid vite:define plugin - Vite@2.x
export const VITE_DEV_SERVER_URL = process.env['VITE_DEV_SERVER_URL']
export const MAIN_DIST = path.join(process.env.APP_ROOT, 'dist-electron')
export const RENDERER_DIST = path.join(process.env.APP_ROOT, 'dist')

process.env.VITE_PUBLIC = VITE_DEV_SERVER_URL ? path.join(process.env.APP_ROOT, 'public') : RENDERER_DIST

// Window references
let mainWindow: BrowserWindowType | null = null
let sourceSelectorWindow: BrowserWindowType | null = null
let tray: TrayType | null = null
let selectedSourceName = ''
let isAppQuitting = false

// Tray Icons
const defaultTrayIcon = getTrayIcon('openscreen.png');
const recordingTrayIcon = getTrayIcon('rec-button.png');

function createWindow() {
  mainWindow = createHudOverlayWindow()
}

function createTray() {
  const trayInstance = new Tray(defaultTrayIcon);
  tray = trayInstance;
  
  // 双击托盘图标时显示主窗口
  trayInstance.on('double-click', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) {
        mainWindow.restore();
      }
      mainWindow.show();
      mainWindow.focus();
    } else {
      createWindow();
    }
  });
}

function getTrayIcon(filename: string) {
  return nativeImage.createFromPath(path.join(process.env.VITE_PUBLIC || RENDERER_DIST, filename)).resize({
    width: 24,
    height: 24,
    quality: 'best'
  });
}


function updateTrayMenu(recording: boolean = false) {
  if (!tray) return;
  const trayIcon = recording ? recordingTrayIcon : defaultTrayIcon;
  const trayToolTip = recording ? `正在录制: ${selectedSourceName}` : "OpenScreenPlus";
  const menuTemplate = recording
    ? [
      {
        label: "停止录制",
        click: () => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send("stop-recording-from-tray");
          }
        },
      },
    ]
    : [
      {
        label: "打开",
        click: () => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.isMinimized() && mainWindow.restore();
          } else {
            createWindow();
          }
        },
      },
      {
        label: "退出",
        click: () => {
          app.quit();
        },
      },
    ];
  tray.setImage(trayIcon);
  tray.setToolTip(trayToolTip);
  tray.setContextMenu(Menu.buildFromTemplate(menuTemplate));
}

function createEditorWindowWrapper() {
  if (mainWindow) {
    mainWindow.close()
    mainWindow = null
  }
  mainWindow = createEditorWindow()

  // 当编辑窗口关闭时，重新显示录制窗口（HUD）
  mainWindow.on('closed', () => {
    mainWindow = null
    if (!isAppQuitting) {
      createWindow()
    }
  })
}

function createSourceSelectorWindowWrapper() {
  sourceSelectorWindow = createSourceSelectorWindow()
  sourceSelectorWindow.on('closed', () => {
    sourceSelectorWindow = null
  })
  return sourceSelectorWindow
}

// On macOS, applications and their menu bar stay active until the user quits
// explicitly with Cmd + Q.
app.on('window-all-closed', () => {
  // Keep app running (macOS behavior)
})

app.on('before-quit', () => {
  isAppQuitting = true
})

app.on('activate', () => {
  // On OS X it's common to re-create a window in the app when the
  // dock icon is clicked and there are no other windows open.
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow()
  }
})



// 抑制 Chromium WGC (Windows Graphics Capture) 相关的底层日志
// These logs (ProcessFrame failed) are benign WGC fallbacks when frame is dropped.
// Set log level to 3 (FATAL) to suppress ERROR level logs from native modules.
app.commandLine.appendSwitch('log-level', '3');

// 单实例模式：使用 Electron 原生的单实例锁机制
const gotTheLock = app.requestSingleInstanceLock()

if (!gotTheLock) {
  // 如果无法获取锁，说明已有实例在运行，直接退出
  app.quit()
} else {
  // 当第二个实例启动时，激活已有窗口
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.show()
      mainWindow.focus()
    }
  })
}

// Register all IPC handlers when app is ready
app.whenReady().then(async () => {
  // 创建中文菜单栏
  createApplicationMenu()

  // 启动时加载应用配置与快捷键设置
  currentAppSettings = await loadAppSettings();
  currentShortcuts = await loadShortcutSettings();

  // Listen for HUD overlay quit event (macOS only)
  const { ipcMain, session } = await import('electron');
  ipcMain.on('hud-overlay-close', () => {
    app.quit();
  });

  // 快捷键设置 IPC
  ipcMain.handle('get-app-settings', () => {
    return {
      ...currentAppSettings,
      resolvedTempDir: getRecordingsDir(),
    };
  });

  ipcMain.handle('set-app-settings', async (_, partial: Partial<AppSettings>) => {
    currentAppSettings = sanitizeAppSettings({ ...currentAppSettings, ...partial });
    await saveAppSettings(currentAppSettings);
    await ensureRecordingsDir();
    await fs.mkdir(getExportTempDir(), { recursive: true }).catch(() => undefined);
    return {
      success: true,
      settings: {
        ...currentAppSettings,
        resolvedTempDir: getRecordingsDir(),
      },
    };
  });

  ipcMain.handle('select-directory', async (_event, title?: string) => {
    try {
      const { dialog } = require('electron');
      const parentWindow = BrowserWindow.getFocusedWindow();
      const result = await dialog.showOpenDialog(parentWindow || undefined, {
        title: title || '选择文件夹',
        properties: ['openDirectory', 'createDirectory'],
      });
      if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
        return { success: false, cancelled: true };
      }
      return { success: true, path: result.filePaths[0] };
    } catch (error) {
      return { success: false, error: String(error) };
    }
  });

  ipcMain.handle('get-shortcut-settings', () => {
    return currentShortcuts;
  });

  ipcMain.handle('set-shortcut-settings', async (_, settings: ShortcutSettings) => {
    currentShortcuts = { ...DEFAULT_SHORTCUTS, ...settings };
    await saveShortcutSettings(currentShortcuts);
    registerGlobalShortcuts();
    return { success: true };
  });

  // 倒计时窗口管理
  let countdownWindow: BrowserWindowType | null = null;

  ipcMain.handle('show-countdown', () => {
    if (countdownWindow && !countdownWindow.isDestroyed()) {
      countdownWindow.focus();
      return { success: true };
    }
    countdownWindow = createCountdownWindow();
    countdownWindow.on('closed', () => {
      countdownWindow = null;
    });
    return { success: true };
  });

  ipcMain.handle('close-countdown', () => {
    if (countdownWindow && !countdownWindow.isDestroyed()) {
      countdownWindow.close();
      countdownWindow = null;
    }
    return { success: true };
  });

  // 倒计时窗口事件转发到主窗口
  ipcMain.on('countdown-complete-from-window', () => {
    if (countdownWindow && !countdownWindow.isDestroyed()) {
      countdownWindow.close();
      countdownWindow = null;
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('countdown-complete');
    }
  });

  ipcMain.on('countdown-cancelled-from-window', () => {
    if (countdownWindow && !countdownWindow.isDestroyed()) {
      countdownWindow.close();
      countdownWindow = null;
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('countdown-cancelled');
    }
  });

  // 设置权限处理器，自动授予音频和视频权限
  session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
    const allowedPermissions = ['media', 'mediaKeySystem', 'audioCapture', 'display-capture'];
    if (allowedPermissions.includes(permission)) {
      callback(true);
    } else {
      callback(false);
    }
  });

  // 设置权限检查处理器
  session.defaultSession.setPermissionCheckHandler((_webContents, permission) => {
    const allowedPermissions = ['media', 'mediaKeySystem', 'audioCapture', 'display-capture'];
    if (allowedPermissions.includes(permission)) {
      return true;
    }
    return false;
  });

  // ── 导出：流式分块写盘（避免 4K 导出内存峰值与二次 IPC 拷贝） ───────
  const MAX_STREAM_CHUNK_BYTES = 32 * 1024 * 1024; // 单块上限 32 MiB，防止恶意超大分配
  const activeExportStreams = new Map<
    string,
    { handle: Awaited<ReturnType<typeof fs.open>>; filePath: string; ownerId: number }
  >();

  // 启动时异步清理超过 24 小时的残留临时导出文件，防止崩溃堆积磁盘
  void (async () => {
    try {
      const exportTempDir = getExportTempDir();
      await fs.mkdir(exportTempDir, { recursive: true });
      const entries = await fs.readdir(exportTempDir);
      const now = Date.now();
      for (const name of entries) {
        const full = path.join(exportTempDir, name);
        const st = await fs.stat(full).catch(() => null);
        if (st && st.isFile() && now - st.mtimeMs > 24 * 60 * 60 * 1000) {
          await fs.unlink(full).catch(() => undefined);
        }
      }
    } catch {
      // ignore startup cleanup errors
    }
  })();

  const cleanupStreamsForOwner = async (ownerId: number) => {
    for (const [id, entry] of activeExportStreams.entries()) {
      if (entry.ownerId === ownerId) {
        activeExportStreams.delete(id);
        await entry.handle.close().catch(() => undefined);
        await fs.unlink(entry.filePath).catch(() => undefined);
      }
    }
  };

  ipcMain.handle('export-stream:open', async (event, fileName: string) => {
    try {
      const safeName = path.basename(fileName || `export_${Date.now()}.mp4`);
      const exportTempDir = getExportTempDir();
      await fs.mkdir(exportTempDir, { recursive: true });
      const filePath = path.join(exportTempDir, safeName);
      const handle = await fs.open(filePath, 'w+');
      const streamId = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
      const ownerId = event.sender.id;
      activeExportStreams.set(streamId, { handle, filePath, ownerId });

      // 渲染窗口异常关闭或刷新时自动释放句柄并清理残余临时文件
      event.sender.once('destroyed', () => {
        void cleanupStreamsForOwner(ownerId);
      });

      return { ok: true, streamId, filePath };
    } catch (err: unknown) {
      console.error('[ExportStream] 创建流式文件失败:', err);
      return { ok: false, error: (err as Error).message };
    }
  });

  ipcMain.handle(
    'export-stream:write',
    async (_event, streamId: string, position: number, data: Uint8Array | ArrayBuffer) => {
      try {
        const entry = activeExportStreams.get(streamId);
        if (!entry) {
          return { ok: false, error: '导出流句柄不存在或已关闭' };
        }
        if (!Number.isSafeInteger(position) || position < 0) {
          return { ok: false, error: '非法的写入偏移量' };
        }
        const buf = data instanceof Uint8Array ? Buffer.from(data.buffer, data.byteOffset, data.byteLength) : Buffer.from(data);
        if (buf.byteLength > MAX_STREAM_CHUNK_BYTES) {
          return { ok: false, error: '单次写入分块超出安全上限 (32 MiB)' };
        }
        await entry.handle.write(buf, 0, buf.byteLength, position);
        return { ok: true };
      } catch (err: unknown) {
        console.error('[ExportStream] 写入分块失败:', err);
        return { ok: false, error: (err as Error).message };
      }
    }
  );

  ipcMain.handle('export-stream:close', async (_event, streamId: string) => {
    try {
      const entry = activeExportStreams.get(streamId);
      if (!entry) {
        return { ok: false, error: '导出流句柄不存在' };
      }
      activeExportStreams.delete(streamId);
      await entry.handle.close();
      return { ok: true, filePath: entry.filePath };
    } catch (err: unknown) {
      console.error('[ExportStream] 关闭文件失败:', err);
      return { ok: false, error: (err as Error).message };
    }
  });

  ipcMain.handle('export-stream:abort', async (_event, streamId: string) => {
    try {
      const entry = activeExportStreams.get(streamId);
      if (entry) {
        activeExportStreams.delete(streamId);
        await entry.handle.close().catch(() => undefined);
        await fs.unlink(entry.filePath).catch(() => undefined);
      }
      return { ok: true };
    } catch (err: unknown) {
      return { ok: false, error: (err as Error).message };
    }
  });

  // ── 导出：启动 FFmpeg 会话 ────────────────────────────────────
  ipcMain.handle('ffmpeg:start-export', async (_event, options: StartExportOptions) => {
    try {
      // 传入 onDone 回调，以便在导出结束时通知渲染进程
      const startResult = await startExportSession({
        ...options,
        onDone: (result) => {
          _event.sender.send('ffmpeg:export-done', result);
        }
      });
      console.log('[Main] FFmpeg 导出启动成功:', startResult);
      return { ok: true };
    } catch (err: unknown) {
      console.error('[Main] FFmpeg 导出启动失败:', err);
      return { ok: false, error: (err as Error).message };
    }
  });

  // ── 导出：推送一帧（带背压） ─────────────────────────────────
  ipcMain.handle('ffmpeg:push-frame', async (_event, frameBuffer: ArrayBuffer) => {
    try {
      await pushFrameWithBackpressure(frameBuffer);
      return { ok: true };
    } catch (err: unknown) {
      return { ok: false, error: (err as Error).message };
    }
  });

  // ── 导出：结束导出 ────────────────────────────────────────────
  ipcMain.handle('ffmpeg:finish-export', async () => {
    try {
      finishExport();
      return { ok: true };
    } catch (err: unknown) {
      return { ok: false, error: (err as Error).message };
    }
  });

  // ── 导出：取消导出 ────────────────────────────────────────────
  ipcMain.handle('ffmpeg:cancel-export', async () => {
    cancelExport();
    return { ok: true };
  });

  // ── 导出：查询状态 ────────────────────────────────────────────
  ipcMain.handle('ffmpeg:get-status', async () => {
    return getExportStatus();
  });

  // ── 导出：纯 FFmpeg 快速导出（支持镂空壁纸/阴影/圆角 PNG 叠加 + 多线程 libx264）──
  ipcMain.handle('ffmpeg:fast-export', async (_event, options: FastExportOptions) => {
    try {
      const exportTempDir = getExportTempDir();
      await fs.mkdir(exportTempDir, { recursive: true });
      const safeOutPath = path.isAbsolute(options.outputPath)
        ? options.outputPath
        : path.join(exportTempDir, path.basename(options.outputPath));
      const result = await fastExport({
        ...options,
        outputPath: safeOutPath,
        onProgress: (progress) => {
          _event.sender.send('ffmpeg:export-progress', progress);
        },
        onDone: (result) => {
          _event.sender.send('ffmpeg:export-done', result);
        }
      });
      return result;
    } catch (err: unknown) {
      console.error('[Main] 快速导出失败:', err);
      return { success: false, error: (err as Error).message };
    }
  });

  // ── 导出：将导出的 FFmpeg 临时文件移动到最终位置 ───────────────
  ipcMain.handle('ffmpeg:save-video', async (_event, tempPath: string, fileName: string) => {
    try {
      const { BrowserWindow, dialog } = require('electron');
      const fsSync = require('node:fs');
      const parentWindow = BrowserWindow.getFocusedWindow();
      const exportTempDir = getExportTempDir();
      const recordingsDir = getRecordingsDir();

      // 检查临时文件是否存在，并严格校验路径位于受控目录（防止路径穿越误删任意文件）
      const absoluteTempPath = path.resolve(
        path.isAbsolute(tempPath) ? tempPath : path.join(exportTempDir, path.basename(tempPath))
      );
      const allowedRoots = [
        path.resolve(exportTempDir),
        path.resolve(path.join(app.getPath('temp'), 'openscreenplus-exports')),
        path.resolve(recordingsDir),
        path.resolve(RECORDINGS_DIR),
        path.resolve(process.cwd()),
      ];
      const isAllowedPath = allowedRoots.some((root) => {
        const rel = path.relative(root, absoluteTempPath);
        return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
      });
      if (!isAllowedPath || !absoluteTempPath.toLowerCase().endsWith('.mp4')) {
        return { success: false, message: '拒绝访问受控导出目录以外的文件路径' };
      }

      if (!fsSync.existsSync(absoluteTempPath)) {
        return { success: false, message: '找不到临时导出文件' };
      }

      let targetFilePath: string;
      const defaultExportDir = getDefaultExportDir();
      if (defaultExportDir) {
        // 已配置默认导出路径：直接写入该目录，不再弹出保存对话框
        await fs.mkdir(defaultExportDir, { recursive: true });
        targetFilePath = path.join(defaultExportDir, path.basename(fileName || `export-${Date.now()}.mp4`));
      } else {
        const result = await dialog.showSaveDialog(parentWindow!, {
          title: 'Save Exported Video',
          defaultPath: path.join(app.getPath('downloads'), fileName),
          filters: [
            { name: 'MP4 Video', extensions: ['mp4'] }
          ],
          properties: ['createDirectory', 'showOverwriteConfirmation']
        });

        if (result.canceled || !result.filePath) {
          return { success: false, cancelled: true };
        }
        targetFilePath = result.filePath;
      }

      // 优先同盘瞬时移动，跨盘回退复制并删除临时文件
      try {
        await fs.rename(absoluteTempPath, targetFilePath);
      } catch {
        await fs.copyFile(absoluteTempPath, targetFilePath);
        await fs.unlink(absoluteTempPath).catch(() => undefined);
      }

      return { success: true, path: targetFilePath };
    } catch (err: unknown) {
      console.error('[FFmpegSave] 移动文件失败:', err);
      return { success: false, error: (err as Error).message };
    }
  });

  createTray()
  updateTrayMenu()
  // Ensure recordings directory exists
  await ensureRecordingsDir()

  // 注册全局快捷键
  registerGlobalShortcuts();

  registerIpcHandlers(
    createEditorWindowWrapper,
    createSourceSelectorWindowWrapper,
    () => mainWindow,
    () => sourceSelectorWindow,
    (recording: boolean, sourceName: string) => {
      selectedSourceName = sourceName
      isRecording = recording  // 更新录制状态
      if (!tray) createTray();
      updateTrayMenu(recording);
      if (!recording) {
        // 录制停止，恢复主窗口
        if (mainWindow) mainWindow.show();
      }
    }
  )
  createWindow()

  // 初始化自动更新
  initAutoUpdater(() => mainWindow)
})

// 应用退出时注销快捷键并清理原生录屏子进程
app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  nativeRecorder.shutdown();
})
