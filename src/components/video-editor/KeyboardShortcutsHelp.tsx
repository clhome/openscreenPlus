import { Settings, X, FolderOpen, RotateCcw, Check, Keyboard } from "lucide-react";
import { useState, useEffect, useCallback } from "react";
import { useTranslation } from 'react-i18next';
import { toast } from "sonner";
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

export function ShortcutsPanel() {
  const { t } = useTranslation();
  const [shortcuts, setShortcuts] = useState({
    delete: 'Delete',
    pan: 'Shift + Ctrl + Scroll',
    zoom: 'Ctrl + Scroll'
  });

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

  const items = [
    { label: t('shortcuts.addZoom'), key: 'Z' },
    { label: t('shortcuts.addAnnotation'), key: 'C' },
    { label: t('shortcuts.addKeyframe'), key: 'F' },
    { label: t('shortcuts.addTrim'), key: 'X' },
    { label: t('shortcuts.deleteSelected'), key: shortcuts.delete },
    { label: t('shortcuts.panTimeline'), key: shortcuts.pan },
    { label: t('shortcuts.zoomTimeline'), key: shortcuts.zoom },
    { label: t('shortcuts.pausePlay'), key: 'Space' },
  ];

  return (
    <div className="w-[188px] flex-shrink-0 h-full bg-[#09090b]/85 border border-white/5 rounded-2xl p-3.5 flex flex-col justify-between overflow-y-auto select-none">
      <div>
        <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-200 mb-3 pb-2 border-b border-white/5">
          <Keyboard className="w-3.5 h-3.5 text-[#34B27B]" />
          <span>{t('shortcuts.title')}</span>
        </div>
        <div className="space-y-2.5 text-[11px]">
          {items.map((item) => (
            <div key={item.label} className="flex flex-col gap-1">
              <span className="text-slate-400 leading-none">{item.label}</span>
              <div>
                <kbd className="inline-block px-1.5 py-0.5 bg-white/5 border border-white/10 rounded text-[#34B27B] font-mono text-[10px]">
                  {item.key}
                </kbd>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export function KeyboardShortcutsHelp({ onAppSettingsChange }: KeyboardShortcutsHelpProps = {}) {
  const { t } = useTranslation();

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
  const [isSaving, setIsSaving] = useState(false);

  // 每次打开设置弹窗时重新拉取已保存的配置作为草稿
  useEffect(() => {
    if (!showSettings) return;
    setEditingKey(null);
    setTempKey('');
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

  const parseClampedMs = (rawText: string, minSec: number, maxSec: number, fallbackSec: number) => {
    const parsed = Number.parseFloat(rawText);
    const clampedSec = Number.isFinite(parsed) ? Math.min(maxSec, Math.max(minSec, parsed)) : fallbackSec;
    return Math.round(clampedSec * 1000);
  };

  const handlePickDirectory = async (field: 'defaultExportDir' | 'tempDir', title: string) => {
    const res = await window.electronAPI?.selectDirectory?.(title);
    if (res?.success && res.path) {
      setAppSettings((prev) => ({ ...prev, [field]: res.path! }));
    }
  };

  const handleSaveAll = async () => {
    setIsSaving(true);
    try {
      const nextAppSettings: EditorAppSettings = {
        ...appSettings,
        zoomDefaultDurationMs: parseClampedMs(zoomDurInput, 0.5, 30, 5),
        zoomFadeInMs: parseClampedMs(fadeInInput, 0, 5, 0.6),
        zoomFadeOutMs: parseClampedMs(fadeOutInput, 0, 5, 0.6),
      };

      if (window.electronAPI?.setAppSettings) {
        const res = await window.electronAPI.setAppSettings({
          zoomDefaultDurationMs: nextAppSettings.zoomDefaultDurationMs,
          zoomFadeInMs: nextAppSettings.zoomFadeInMs,
          zoomFadeOutMs: nextAppSettings.zoomFadeOutMs,
          defaultExportDir: nextAppSettings.defaultExportDir,
          tempDir: nextAppSettings.tempDir,
        });
        if (res?.success && res.settings) {
          setAppSettings(res.settings);
          onAppSettingsChange?.(res.settings);
        } else {
          onAppSettingsChange?.(nextAppSettings);
        }
      } else {
        onAppSettingsChange?.(nextAppSettings);
      }

      if (window.electronAPI?.setShortcutSettings) {
        await window.electronAPI.setShortcutSettings(globalShortcuts);
      }

      toast.success('设置已保存');
      setShowSettings(false);
    } catch (err) {
      toast.error(`保存设置失败: ${String(err)}`);
    } finally {
      setIsSaving(false);
    }
  };

  // 处理按键（仅更新本地草稿，点击“确认”后统一保存）
  const handleKeyDown = useCallback((e: KeyboardEvent) => {
    if (!editingKey) return;
    e.preventDefault();
    e.stopPropagation();
    const accelerator = keyEventToAccelerator(e);
    if (accelerator) setTempKey(accelerator);
  }, [editingKey]);

  const handleKeyUp = useCallback(() => {
    if (!editingKey || !tempKey) return;
    setGlobalShortcuts((prev) => ({ ...prev, [editingKey]: tempKey }));
    setEditingKey(null);
    setTempKey('');
  }, [editingKey, tempKey]);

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
    setGlobalShortcuts((prev) => ({ ...prev, [key]: '' }));
  };

  return (
    <div className="relative">
      <button
        onClick={() => setShowSettings(!showSettings)}
        className="p-1 text-slate-400 hover:text-[#34B27B] transition-colors rounded-md hover:bg-white/5"
        title="应用设置"
      >
        <Settings className="w-4 h-4" />
      </button>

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
              {/* 1. 放大框体参数（顺序：淡入时间 → 默认时长 → 淡出时间） */}
              <div className="space-y-2.5">
                <div className="text-xs font-semibold text-slate-300">放大框体参数</div>
                <div className="grid grid-cols-3 gap-2.5">
                  <div className="space-y-1">
                    <label className="text-[11px] text-slate-400 block">淡入时间 (秒)</label>
                    <input
                      type="number"
                      step="0.1"
                      min="0"
                      max="5"
                      value={fadeInInput}
                      onChange={(e) => setFadeInInput(e.target.value)}
                      className="w-full px-2.5 py-1.5 rounded-lg bg-white/5 border border-white/10 text-xs font-mono text-slate-100 focus:outline-none focus:border-[#34B27B]"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] text-slate-400 block">默认时长 (秒)</label>
                    <input
                      type="number"
                      step="0.5"
                      min="0.5"
                      max="30"
                      value={zoomDurInput}
                      onChange={(e) => setZoomDurInput(e.target.value)}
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
                        onClick={() => setAppSettings((prev) => ({ ...prev, defaultExportDir: '' }))}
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
                        onClick={() => setAppSettings((prev) => ({ ...prev, tempDir: '' }))}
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

              {/* 底部确认/取消按钮 */}
              <div className="pt-3 border-t border-white/10 flex items-center justify-end gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => setShowSettings(false)}
                  disabled={isSaving}
                  className="px-4 h-9 bg-white/5 hover:bg-white/10 text-slate-300 border border-white/10 rounded-lg text-xs"
                >
                  取消
                </Button>
                <Button
                  type="button"
                  onClick={() => void handleSaveAll()}
                  disabled={isSaving}
                  className="px-5 h-9 bg-[#34B27B] hover:bg-[#34B27B]/90 text-white font-semibold rounded-lg text-xs flex items-center gap-1.5 shadow-md shadow-[#34B27B]/20"
                >
                  <Check className="w-3.5 h-3.5" />
                  <span>{isSaving ? '保存中...' : '确认'}</span>
                </Button>
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
