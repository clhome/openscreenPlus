import { createRequire } from 'node:module'
import type { BrowserWindow as BrowserWindowType } from 'electron'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const electronModule = require('electron')
const { BrowserWindow: BrowserWindowConstructor, screen, ipcMain, nativeImage } = electronModule
const BrowserWindow = BrowserWindowConstructor


const __dirname = path.dirname(fileURLToPath(import.meta.url))

const APP_ROOT = path.join(__dirname, '..')
const VITE_DEV_SERVER_URL = process.env['VITE_DEV_SERVER_URL']
const RENDERER_DIST = path.join(APP_ROOT, 'dist')
const ICON_PATH = path.join(APP_ROOT, 'icons/icons/png/256x256.png')

let hudOverlayWindow: BrowserWindowType | null = null;

ipcMain.on('hud-overlay-hide', () => {
  if (hudOverlayWindow && !hudOverlayWindow.isDestroyed()) {
    hudOverlayWindow.minimize();
  }
});

// 设置点击穿透（让透明区域可以点击到下面的内容）
ipcMain.on('set-ignore-mouse-events', (_event: unknown, ignore: boolean, options?: { forward: boolean }) => {
  if (hudOverlayWindow && !hudOverlayWindow.isDestroyed()) {
    hudOverlayWindow.setIgnoreMouseEvents(ignore, options);
  }
});

export function createHudOverlayWindow(): BrowserWindowType {
  const primaryDisplay = screen.getPrimaryDisplay();
  const { workArea } = primaryDisplay;

  // 默认使用紧凑高度仅包裹底部工具栏，避免大面积透明置顶层覆盖 CAD 等硬件加速窗口；
  // 展开音频设置面板时由渲染进程通过 resize-overlay 临时扩展至 350px
  const windowWidth = 500;
  const windowHeight = 64;

  const x = Math.floor(workArea.x + (workArea.width - windowWidth) / 2);
  // 窗口底部紧贴任务栏上方（留出 16px 间距），工具条贴底渲染
  const y = Math.floor(workArea.y + workArea.height - windowHeight - 16);

  const win = new BrowserWindow({
    width: windowWidth,
    height: windowHeight,
    minWidth: 500,
    maxWidth: 500,
    minHeight: 64,
    maxHeight: 600,
    x: x,
    y: y,
    frame: false,
    transparent: true,
    resizable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: false,
    icon: nativeImage.createFromPath(ICON_PATH),
    webPreferences: {
      preload: path.join(__dirname, 'preload.mjs'),
      nodeIntegration: false,
      contextIsolation: true,
      backgroundThrottling: false,
    },
  })


  win.webContents.on('did-finish-load', () => {
    win?.webContents.send('main-process-message', (new Date).toLocaleString())
  })

  hudOverlayWindow = win;

  win.on('closed', () => {
    if (hudOverlayWindow === win) {
      hudOverlayWindow = null;
    }
  });


  // 添加加载失败重试逻辑（开发模式下 Vite 可能还没准备好）
  win.webContents.on('did-fail-load', (_event: Electron.Event, errorCode: number, errorDescription: string) => {
    console.log(`Window load failed: ${errorCode} - ${errorDescription}, retrying in 500ms...`);
    if (VITE_DEV_SERVER_URL && errorCode === -102) { // ERR_CONNECTION_REFUSED
      setTimeout(() => {
        if (!win.isDestroyed()) {
          win.loadURL(VITE_DEV_SERVER_URL + '?windowType=hud-overlay');
        }
      }, 500);
    }
  });

  if (VITE_DEV_SERVER_URL) {
    win.loadURL(VITE_DEV_SERVER_URL + '?windowType=hud-overlay')
  } else {
    win.loadFile(path.join(RENDERER_DIST, 'index.html'), {
      query: { windowType: 'hud-overlay' }
    })
  }

  return win
}

export function createEditorWindow(): BrowserWindowType {
  const isMac = process.platform === 'darwin';
  const isWindows = process.platform === 'win32';

  const win = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    ...(isMac && {
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: 12, y: 12 },
    }),
    // Windows: 隐藏菜单栏，使用自定义标题栏
    ...(isWindows && {
      autoHideMenuBar: true,
    }),
    transparent: false,
    resizable: true,
    alwaysOnTop: false,
    skipTaskbar: false,
    title: 'OpenScreenPlus',
    backgroundColor: '#09090b',
    icon: nativeImage.createFromPath(ICON_PATH),
    webPreferences: {
      preload: path.join(__dirname, 'preload.mjs'),
      nodeIntegration: false,
      contextIsolation: true,
      webSecurity: false,
      backgroundThrottling: false,
    },
  })

  // Maximize the window by default
  win.maximize();

  win.webContents.on('did-finish-load', () => {
    win?.webContents.send('main-process-message', (new Date).toLocaleString())
  })

  if (VITE_DEV_SERVER_URL) {
    win.loadURL(VITE_DEV_SERVER_URL + '?windowType=editor')
  } else {
    win.loadFile(path.join(RENDERER_DIST, 'index.html'), {
      query: { windowType: 'editor' }
    })
  }

  return win
}

export function createSourceSelectorWindow(): BrowserWindowType {
  const { width, height } = screen.getPrimaryDisplay().workAreaSize

  const windowWidth = 620
  const windowHeight = 520

  const win = new BrowserWindow({
    width: windowWidth,
    height: windowHeight,
    minHeight: 460,
    maxHeight: 600,
    x: Math.round((width - windowWidth) / 2),
    y: Math.round((height - windowHeight) / 2),
    frame: false,
    resizable: false,
    alwaysOnTop: true,
    transparent: true,
    backgroundColor: '#00000000',
    icon: nativeImage.createFromPath(ICON_PATH),
    webPreferences: {
      preload: path.join(__dirname, 'preload.mjs'),
      nodeIntegration: false,
      contextIsolation: true,
    },
  })

  if (VITE_DEV_SERVER_URL) {
    win.loadURL(VITE_DEV_SERVER_URL + '?windowType=source-selector')
  } else {
    win.loadFile(path.join(RENDERER_DIST, 'index.html'), {
      query: { windowType: 'source-selector' }
    })
  }

  return win
}

export function createCountdownWindow(): BrowserWindowType {
  const primaryDisplay = screen.getPrimaryDisplay();
  const { width, height } = primaryDisplay.bounds;

  const win = new BrowserWindow({
    width: width,
    height: height,
    x: primaryDisplay.bounds.x,
    y: primaryDisplay.bounds.y,
    frame: false,
    transparent: true,
    resizable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: false,
    focusable: true,
    fullscreen: false,
    icon: nativeImage.createFromPath(ICON_PATH),
    webPreferences: {
      preload: path.join(__dirname, 'preload.mjs'),
      nodeIntegration: false,
      contextIsolation: true,
    },
  });

  // 设置窗口为全屏但不使用系统全屏模式
  win.setFullScreen(false);
  win.setBounds({ x: primaryDisplay.bounds.x, y: primaryDisplay.bounds.y, width, height });

  if (VITE_DEV_SERVER_URL) {
    win.loadURL(VITE_DEV_SERVER_URL + '?windowType=countdown');
  } else {
    win.loadFile(path.join(RENDERER_DIST, 'index.html'), {
      query: { windowType: 'countdown' }
    });
  }

  return win;
}
