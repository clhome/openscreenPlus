import { HelpCircle, Settings, X, FolderOpen, RotateCcw } from "lucide-react";
import { useState, useEffect, useCallback } from "react";
import { useTranslation } from 'react-i18next';
import { formatShortcut } from "@/utils/platformUtils";
import { Button } from "@/components/ui/button";

interface ShortcutSettings {
  stopRecording: string;
  pauseRecording: string;
}

export interface EditorAppSettings {
  zoomDefaultDurationMs: number;
  zoomFadeInMs: number;
  zoomFadeOutMs: number;
  defaultExportDir: string;
  tempDir: string;
  resolvedTempDir?: string;
}

export const DEFAULT_EDITOR_APP_SETTINGS: EditorAppSettings = {
  zoomDefaultDurationMs: 5000,
  zoomFadeInMs: 600,
  zoomFadeOutMs: 600,
  defaultExportDir: '',
  tempDir: '',
};

interface KeyboardShortcutsHelpProps {
  onAppSettingsChange?: (settings: EditorAppSettings) => void;
}

// 将按键事件转换为 Electron 快捷键格式
function keyEventToAccelerator(e: KeyboardEvent): string {
  const parts: string[] = [];

  if (e.ctrlKey || e.metaKey) parts.push('CommandOrControl');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');

  let key = e.key;
  if (['Control', 'Alt', 'Shift', 'Meta'].includes(key)) return '';

  if (key === ' ') key = 'Space';
  else if (key === 'ArrowUp') key = 'Up';
  else if (key === 'ArrowDown') key = 'Down';
  else if (key === 'ArrowLeft') key = 'Left';
  else if (key === 'ArrowRight') key = 'Right';
  else if (key.length === 1) key = key.toUpperCase();

  parts.push(key);
  if (parts.length < 2) return '';
  return parts.join('+');
}

// 将 Electron 快捷键格式转换为显示格式
function acceleratorToDisplay(accelerator: string): string {
  if (!accelerator) return '未设置';
  return accelerator
    .replace('CommandOrControl', 'Ctrl')
    .replace('Command', '⌘')
    .replace('Control', 'Ctrl')
    .replace(/\+/g, ' + ');
}

export function KeyboardShortcutsHelp({ onAppSettingsChange }: KeyboardShortcutsHelpProps = {}) {
  const { t } = useTranslation();
  const [shortcuts, setShortcuts] = useState({
    delete: 'Delete',
    pan: 'Shift + Ctrl + Scroll',
    zoom: 'Ctrl + Scroll'
  });

  const [showSettings, setShowSettings] = useState(false);
  const [globalShortcuts, setGlobalShortcuts] = useState<ShortcutSettings>({
    stopRecording: 'CommandOrControl+Shift+S',
    pauseRecording: 'CommandOrControl+Shift+P'
  });
  const [appSettings, setAppSettings] = useState<EditorAppSettings>(DEFAULT_EDITOR_APP_SETTINGS);
  const [zoomDurInput, setZoomDurInput] = useState('5');
  const [fadeInInput, setFadeInInput] = useState('0.6');
  const [fadeOutInput, setFadeOutInput] = useState('0.6');

  const [editingKey, setEditingKey] = useState<keyof ShortcutSettings | null>(null);
  const [tempKey, setTempKey] = useState('');

  useEffect(() => {
    Promise.all([
      formatShortcut(['Delete']),
      formatShortcut(['shift', 'mod', 'Scroll']),
      formatShortcut(['mod', 'Scroll'])
    ]).then(([deleteKey, panKey, zoomKey]) => {
      setShortcuts({
        delete: deleteKey,
        pan: panKey,
        zoom: zoomKey
      });
    });
  }, []);

  // 加载全局快捷键与应用配置
  useEffect(() => {
    if (window.electronAPI?.getShortcutSettings) {
      window.electronAPI.getShortcutSettings().then((settings) => {
        if (settings) setGlobalShortcuts(settings);
      });
    }
    if (window.electronAPI?.getAppSettings) {
      window.electronAPI.getAppSettings().then((saved) => {
        if (saved) {
          setAppSettings(saved);
          setZoomDurInput(String(Number((saved.zoomDefaultDurationMs / 1000).toFixed(2))));
          setFadeInInput(String(Number((saved.zoomFadeInMs / 1000).toFixed(2))));
          setFadeOutInput(String(Number((saved.zoomFadeOutMs / 1000).toFixed(2))));
        }
      });
    }
  }, [showSettings]);

  const persistAppSettings = useCallback(
    async (partial: Partial<EditorAppSettings>) => {
      const next = { ...appSettings, ...partial };
      setAppSettings(next);
      onAppSettingsChange?.(next);
      if (window.electronAPI?.setAppSettings) {
        const res = await window.electronAPI.setAppSettings(partial);
        if (res?.success && res.settings) {
          setAppSettings(res.settings);
          onAppSettingsChange?.(res.settings);
        }
      }
    },
    [appSettings, onAppSettingsChange]
  );

  const commitZoomNumber = (field: 'zoomDefaultDurationMs' | 'zoomFadeInMs' | 'zoomFadeOutMs', rawText: string) => {
    const parsed = Number.parseFloat(rawText);
    const minSec = field === 'zoomDefaultDurationMs' ? 0.5 : 0;
    const maxSec = field === 'zoomDefaultDurationMs' ? 30 : 5;
    const fallbackSec = field === 'zoomDefaultDurationMs' ? 5 : 0.6;
    const clampedSec = Number.isFinite(parsed) ? Math.min(maxSec, Math.max(minSec, parsed)) : fallbackSec;
    const ms = Math.round(clampedSec * 1000);
    const formatted = String(Number((ms / 1000).toFixed(2)));
    if (field === 'zoomDefaultDurationMs') setZoomDurInput(formatted);
    else if (field === 'zoomFadeInMs') setFadeInInput(formatted);
    else setFadeOutInput(formatted);
    void persistAppSettings({ [field]: ms });
  };

  const handlePickDirectory = async (field: 'defaultExportDir' | 'tempDir', title: string) => {
    const res = await window.electronAPI?.selectDirectory?.(title);
    if (res?.success && res.path) {
      await persistAppSettings({ [field]: res.path });
    }
  };

  // 处理按键
  const handleKeyDown = useCallback((e: KeyboardEvent) => {
    if (!editingKey) return;
    e.preventDefault();
    e.stopPropagation();
    const accelerator = keyEventToAccelerator(e);
    if (accelerator) setTempKey(accelerator);
  }, [editingKey]);

  const handleKeyUp = useCallback(() => {
    if (!editingKey || !tempKey) return;
    const newSettings = { ...globalShortcuts, [editingKey]: tempKey };
    setGlobalShortcuts(newSettings);
    if (window.electronAPI?.setShortcutSettings) {
      window.electronAPI.setShortcutSettings(newSettings);
    }
    setEditingKey(null);
    setTempKey('');
  }, [editingKey, tempKey, globalShortcuts]);

  useEffect(() => {
    if (editingKey) {
      window.addEventListener('keydown', handleKeyDown);
      window.addEventListener('keyup', handleKeyUp);
      return () => {
        window.removeEventListener('keydown', handleKeyDown);
        window.removeEventListener('keyup', handleKeyUp);
      };
    }
  }, [editingKey, handleKeyDown, handleKeyUp]);

  const clearShortcut = (key: keyof ShortcutSettings) => {
    const newSettings = { ...globalShortcuts, [key]: '' };
    setGlobalShortcuts(newSettings);
    if (window.electronAPI?.setShortcutSettings) {
      window.electronAPI.setShortcutSettings(newSettings);
    }
  };

  return (
    <div className="relative group">
      <div className="flex items-center gap-1">
        <HelpCircle className="w-4 h-4 text-slate-500 hover:text-[#34B27B] transition-colors cursor-help" />
        <button
          onClick={() => setShowSettings(!showSettings)}
          className="p-0.5 text-slate-500 hover:text-[#34B27B] transition-colors"
          title="应用设置"
        >
          <Settings className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* 快捷键帮助悬浮框 */}
      <div className="absolute right-0 top-full mt-2 w-64 bg-[#09090b] border border-white/10 rounded-lg p-3 opacity-0 invisible group-hover:opacity-100 group-hover:visible transition-all duration-200 shadow-xl z-50">
        <div className="text-xs font-semibold text-slate-200 mb-2">{t('shortcuts.title')}</div>
        <div className="space-y-1.5 text-[10px]">
          <div className="flex items-center justify-between">
            <span className="text-slate-400">{t('shortcuts.addZoom')}</span>
            <kbd className="px-1 py-0.5 bg-white/5 border border-white/10 rounded text-[#34B27B] font-mono">Z</kbd>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-slate-400">{t('shortcuts.addAnnotation')}</span>
            <kbd className="px-1 py-0.5 bg-white/5 border border-white/10 rounded text-[#34B27B] font-mono">C</kbd>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-slate-400">{t('shortcuts.addKeyframe')}</span>
            <kbd className="px-1 py-0.5 bg-white/5 border border-white/10 rounded text-[#34B27B] font-mono">F</kbd>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-slate-400">{t('shortcuts.addTrim')}</span>
            <kbd className="px-1 py-0.5 bg-white/5 border border-white/10 rounded text-[#34B27B] font-mono">X</kbd>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-slate-400">{t('shortcuts.deleteSelected')}</span>
            <kbd className="px-1 py-0.5 bg-white/5 border border-white/10 rounded text-[#34B27B] font-mono">{shortcuts.delete}</kbd>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-slate-400">{t('shortcuts.panTimeline')}</span>
            <kbd className="px-1 py-0.5 bg-white/5 border border-white/10 rounded text-[#34B27B] font-mono">{shortcuts.pan}</kbd>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-slate-400">{t('shortcuts.zoomTimeline')}</span>
            <kbd className="px-1 py-0.5 bg-white/5 border border-white/10 rounded text-[#34B27B] font-mono">{shortcuts.zoom}</kbd>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-slate-400">{t('shortcuts.pausePlay')}</span>
            <kbd className="px-1 py-0.5 bg-white/5 border border-white/10 rounded text-[#34B27B] font-mono">Space</kbd>
          </div>
        </div>
      </div>

      {/* 应用设置弹窗（放大参数 / 导出与临时路径 / 全局快捷键） */}
      {showSettings && (
        <>
          <div
            className="fixed inset-0 bg-black/60 backdrop-blur-sm z-40"
            onClick={() => setShowSettings(false)}
          />
          <div className="fixed top-1/2 left-1/2 transform -translate-x-1/2 -translate-y-1/2 w-[92vw] max-w-[430px] max-h-[85vh] overflow-y-auto bg-[#09090b] border border-white/10 rounded-xl p-5 z-50 shadow-2xl">
            <div className="flex items-center justify-between mb-4">
              <span className="text-sm font-semibold text-slate-100">应用设置</span>
              <Button
                variant="ghost"
                size="icon"
                className="h-6 w-6 text-slate-400 hover:text-white hover:bg-white/10"
                onClick={() => setShowSettings(false)}
              >
                <X className="w-4 h-4" />
              </Button>
            </div>

            <div className="space-y-5">
              {/* 1. 放大框体参数 */}
              <div className="space-y-2.5">
                <div className="text-xs font-semibold text-slate-300">放大框体参数</div>
                <div className="grid grid-cols-3 gap-2.5">
                  <div className="space-y-1">
                    <label className="text-[11px] text-slate-400 block">默认时长 (秒)</label>
                    <input
                      type="number"
                      step="0.5"
                      min="0.5"
                      max="30"
                      value={zoomDurInput}
                      onChange={(e) => setZoomDurInput(e.target.value)}
                      onBlur={() => commitZoomNumber('zoomDefaultDurationMs', zoomDurInput)}
                      className="w-full px-2.5 py-1.5 rounded-lg bg-white/5 border border-white/10 text-xs font-mono text-slate-100 focus:outline-none focus:border-[#34B27B]"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] text-slate-400 block">淡入时间 (秒)</label>
                    <input
                      type="number"
                      step="0.1"
                      min="0"
                      max="5"
                      value={fadeInInput}
                      onChange={(e) => setFadeInInput(e.target.value)}
                      onBlur={() => commitZoomNumber('zoomFadeInMs', fadeInInput)}
                      className="w-full px-2.5 py-1.5 rounded-lg bg-white/5 border border-white/10 text-xs font-mono text-slate-100 focus:outline-none focus:border-[#34B27B]"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] text-slate-400 block">淡出时间 (秒)</label>
                    <input
                      type="number"
                      step="0.1"
                      min="0"
                      max="5"
                      value={fadeOutInput}
                      onChange={(e) => setFadeOutInput(e.target.value)}
                      onBlur={() => commitZoomNumber('zoomFadeOutMs', fadeOutInput)}
                      className="w-full px-2.5 py-1.5 rounded-lg bg-white/5 border border-white/10 text-xs font-mono text-slate-100 focus:outline-none focus:border-[#34B27B]"
                    />
                  </div>
                </div>
              </div>

              {/* 2. 文件存储路径 */}
              <div className="space-y-3 pt-3 border-t border-white/10">
                <div className="text-xs font-semibold text-slate-300">文件存储路径</div>

                {/* 默认导出路径 */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <label className="text-[11px] text-slate-400">默认导出路径</label>
                    <span className="text-[10px] text-slate-500">留空则每次导出弹窗选择</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <div
                      className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg bg-white/5 border border-white/10 text-xs text-slate-300 truncate"
                      title={appSettings.defaultExportDir || '每次导出弹窗选择'}
                    >
                      {appSettings.defaultExportDir || '未设置（每次导出弹窗选择）'}
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => handlePickDirectory('defaultExportDir', '选择默认导出文件夹')}
                      className="h-7 px-2 bg-white/5 hover:bg-white/10 text-slate-200 border border-white/10 text-xs shrink-0"
                    >
                      <FolderOpen className="w-3.5 h-3.5 mr-1" />
                      选择
                    </Button>
                    {appSettings.defaultExportDir && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        title="清空默认导出路径"
                        onClick={() => void persistAppSettings({ defaultExportDir: '' })}
                        className="h-7 w-7 bg-white/5 hover:bg-red-500/20 text-slate-400 hover:text-red-400 border border-white/10 shrink-0"
                      >
                        <X className="w-3.5 h-3.5" />
                      </Button>
                    )}
                  </div>
                </div>

                {/* 临时文件路径 */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <label className="text-[11px] text-slate-400">临时文件路径（录屏与导出缓存）</label>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <div
                      className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg bg-white/5 border border-white/10 text-xs text-slate-300 truncate"
                      title={appSettings.tempDir || appSettings.resolvedTempDir || '系统默认目录'}
                    >
                      {appSettings.tempDir || `默认（${appSettings.resolvedTempDir || '系统目录'}）`}
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => handlePickDirectory('tempDir', '选择临时文件目录')}
                      className="h-7 px-2 bg-white/5 hover:bg-white/10 text-slate-200 border border-white/10 text-xs shrink-0"
                    >
                      <FolderOpen className="w-3.5 h-3.5 mr-1" />
                      选择
                    </Button>
                    {appSettings.tempDir && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        title="恢复默认临时目录"
                        onClick={() => void persistAppSettings({ tempDir: '' })}
                        className="h-7 w-7 bg-white/5 hover:bg-white/10 text-slate-400 hover:text-slate-200 border border-white/10 shrink-0"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                      </Button>
                    )}
                  </div>
                </div>
              </div>

              {/* 3. 全局快捷键 */}
              <div className="space-y-2.5 pt-3 border-t border-white/10">
                <div className="text-xs font-semibold text-slate-300">{t('shortcuts.globalShortcuts')}</div>

                {/* 停止录制 */}
                <div className="space-y-1">
                  <label className="text-[11px] text-slate-400">{t('shortcuts.stopRecording')}</label>
                  <div
                    className={`flex items-center justify-between px-3 py-1.5 rounded-lg cursor-pointer transition-colors ${editingKey === 'stopRecording'
                      ? 'bg-[#34B27B]/20 border border-[#34B27B]/50'
                      : 'bg-white/5 hover:bg-white/10 border border-transparent'
                      }`}
                    onClick={() => { setEditingKey('stopRecording'); setTempKey(''); }}
                  >
                    <span className="text-xs text-slate-200 font-mono">
                      {editingKey === 'stopRecording'
                        ? (tempKey ? acceleratorToDisplay(tempKey) : t('shortcuts.pressKey'))
                        : acceleratorToDisplay(globalShortcuts.stopRecording)
                      }
                    </span>
                    {globalShortcuts.stopRecording && editingKey !== 'stopRecording' && (
                      <button
                        className="text-slate-500 hover:text-red-400"
                        onClick={(e) => { e.stopPropagation(); clearShortcut('stopRecording'); }}
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                {/* 暂停录制 */}
                <div className="space-y-1">
                  <label className="text-[11px] text-slate-400">{t('shortcuts.pauseRecording')}</label>
                  <div
                    className={`flex items-center justify-between px-3 py-1.5 rounded-lg cursor-pointer transition-colors ${editingKey === 'pauseRecording'
                      ? 'bg-[#34B27B]/20 border border-[#34B27B]/50'
                      : 'bg-white/5 hover:bg-white/10 border border-transparent'
                      }`}
                    onClick={() => { setEditingKey('pauseRecording'); setTempKey(''); }}
                  >
                    <span className="text-xs text-slate-200 font-mono">
                      {editingKey === 'pauseRecording'
                        ? (tempKey ? acceleratorToDisplay(tempKey) : t('shortcuts.pressKey'))
                        : acceleratorToDisplay(globalShortcuts.pauseRecording)
                      }
                    </span>
                    {globalShortcuts.pauseRecording && editingKey !== 'pauseRecording' && (
                      <button
                        className="text-slate-500 hover:text-red-400"
                        onClick={(e) => { e.stopPropagation(); clearShortcut('pauseRecording'); }}
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                <p className="text-[10px] text-slate-500">
                  点击快捷键输入框后按下新的按键组合
                </p>
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
