import { useState, useEffect, useRef, useCallback } from "react";
import { useTranslation } from 'react-i18next';
import styles from "./LaunchWindow.module.css";
import { useScreenRecorder } from "../../hooks/useScreenRecorder";
import { useAudioDevices, type AudioMode } from "../../hooks/useAudioDevices";
import { AudioSettingsPanel } from "./AudioSettingsPanel";
import { MicIndicator } from "./MicIndicator";
// import { FirstTimeHelp } from "./FirstTimeHelp";
import { Button } from "../ui/button";
import { BsRecordCircle, BsPauseFill, BsPlayFill } from "react-icons/bs";
import { FaRegStopCircle } from "react-icons/fa";
import { MdMonitor } from "react-icons/md";
import { RxDragHandleDots2 } from "react-icons/rx";
import { FaFolderMinus } from "react-icons/fa6";
import { FiMinus, FiX, FiChevronDown } from "react-icons/fi";
import { HiMiniSpeakerWave, HiMiniSpeakerXMark, HiMiniMicrophone } from "react-icons/hi2";
import { ContentClamp } from "../ui/content-clamp";

export function LaunchWindow() {
  const { t } = useTranslation();

  // 使用新的音频设备管理 Hook
  const {
    selectedMicDevice,
    audioMode,
    setAudioMode,
  } = useAudioDevices();

  // 录制 Hook，传入选中的麦克风设备 ID
  const { recording, paused, toggleRecording, togglePause } = useScreenRecorder(
    audioMode,
    selectedMicDevice?.deviceId || null
  );

  const [showAudioOptions, setShowAudioOptions] = useState(false);
  const audioRef = useRef<HTMLDivElement>(null);
  const [recordingStart, setRecordingStart] = useState<number | null>(null);
  const [pausedDuration, setPausedDuration] = useState(0);
  const [pauseStart, setPauseStart] = useState<number | null>(null);
  const [elapsed, setElapsed] = useState(0);

  useEffect(() => {
    let timer: NodeJS.Timeout | null = null;
    if (recording) {
      if (!recordingStart) setRecordingStart(Date.now());
      timer = setInterval(() => {
        if (recordingStart) {
          const now = Date.now();
          let totalPaused = pausedDuration;
          if (paused && pauseStart) {
            totalPaused += now - pauseStart;
          }
          setElapsed(Math.floor((now - recordingStart - totalPaused) / 1000));
        }
      }, 1000);
    } else {
      setRecordingStart(null);
      setElapsed(0);
      setPausedDuration(0);
      setPauseStart(null);
      if (timer) clearInterval(timer);
    }
    return () => {
      if (timer) clearInterval(timer);
    };
  }, [recording, recordingStart, paused, pauseStart, pausedDuration]);

  // 处理暂停状态变化
  useEffect(() => {
    if (paused) {
      setPauseStart(Date.now());
    } else if (pauseStart) {
      setPausedDuration(prev => prev + (Date.now() - pauseStart));
      setPauseStart(null);
    }
  }, [paused]);

  const formatTime = (seconds: number) => {
    const m = Math.floor(seconds / 60).toString().padStart(2, '0');
    const s = (seconds % 60).toString().padStart(2, '0');
    return `${m}:${s}`;
  };
  const [selectedSource, setSelectedSource] = useState<string | null>(null);
  const [hasSelectedSource, setHasSelectedSource] = useState(false);
  const [showCountdown, setShowCountdown] = useState(false);

  // 处理录制按钮点击
  const handleRecordClick = useCallback(() => {
    if (recording) {
      // 正在录制时，直接停止
      toggleRecording();
    } else if (hasSelectedSource) {
      // 有选择源时，显示全屏倒计时窗口
      setShowCountdown(true);
      window.electronAPI?.showCountdown();
    } else {
      // 没有选择源时，打开源选择器
      openSourceSelector();
    }
  }, [recording, hasSelectedSource, toggleRecording]);

  // 监听倒计时完成事件
  useEffect(() => {
    const cleanupComplete = window.electronAPI?.onCountdownComplete(() => {
      setShowCountdown(false);
      toggleRecording();
    });

    const cleanupCancelled = window.electronAPI?.onCountdownCancelled(() => {
      setShowCountdown(false);
    });

    return () => {
      if (cleanupComplete) cleanupComplete();
      if (cleanupCancelled) cleanupCancelled();
    };
  }, [toggleRecording]);

  useEffect(() => {
    // 录制期间源选择器已禁用，暂停 500ms 轮询以减少主进程 IPC 唤醒
    if (recording) return;

    const checkSelectedSource = async () => {
      if (window.electronAPI) {
        const source = await window.electronAPI.getSelectedSource();
        if (source) {
          setSelectedSource(source.name);
          setHasSelectedSource(true);
        } else {
          setSelectedSource(null);
          setHasSelectedSource(false);
        }
      }
    };

    checkSelectedSource();

    const interval = setInterval(checkSelectedSource, 500);
    return () => clearInterval(interval);
  }, [recording]);

  const openSourceSelector = () => {
    if (window.electronAPI) {
      window.electronAPI.openSourceSelector();
    }
  };

  const openVideoFile = async () => {
    const result = await window.electronAPI.openVideoFilePicker();

    if (result.cancelled) {
      return;
    }

    if (result.success && result.path) {
      await window.electronAPI.setCurrentVideoPath(result.path);
      await window.electronAPI.switchToEditor();
    }
  };

  // IPC events for hide/close
  const sendHudOverlayHide = () => {
    if (window.electronAPI && window.electronAPI.hudOverlayHide) {
      window.electronAPI.hudOverlayHide();
    }
  };
  const sendHudOverlayClose = () => {
    if (window.electronAPI && window.electronAPI.hudOverlayClose) {
      window.electronAPI.hudOverlayClose();
    }
  };

  // 获取音频模式图标
  const getAudioIcon = (mode: AudioMode) => {
    switch (mode) {
      case 'system':
        return <HiMiniSpeakerWave size={14} />;
      case 'mic':
        return <HiMiniMicrophone size={14} />;
      case 'both':
        return (
          <div className="flex items-center -space-x-1">
            <HiMiniSpeakerWave size={12} />
            <HiMiniMicrophone size={12} />
          </div>
        );
      default:
        return <HiMiniSpeakerXMark size={14} />;
    }
  };

  // 获取当前选中模式的标签
  const getAudioLabel = () => {
    return t(`recording.audio_${audioMode}_short`);
  };

  // 点击外部关闭下拉
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      // 检查点击是否在音频按钮区域内
      const isInAudioRef = audioRef.current && audioRef.current.contains(target);
      // 检查点击是否在弹出面板内（Portal 渲染的元素）
      const isInPanel = (target as Element).closest?.('[data-audio-panel="true"]');

      if (!isInAudioRef && !isInPanel) {
        setShowAudioOptions(false);
      }
    };
    if (showAudioOptions) {
      // 使用 mousedown 而不是 click，并添加延迟以避免立即触发
      const timer = setTimeout(() => {
        document.addEventListener('mousedown', handleClickOutside);
      }, 100);
      return () => {
        clearTimeout(timer);
        document.removeEventListener('mousedown', handleClickOutside);
      };
    }
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [showAudioOptions]);

  // 按需伸缩悬浮窗高度：仅展开音频面板时撑高至 350px，平时与录制/暂停期间收紧至 64px，
  // 避免大面积透明置顶窗覆盖 CAD 视口触发高频 WM_NCHITTEST 与 DWM 合成冲突
  useEffect(() => {
    const targetHeight = showAudioOptions && !recording ? 350 : 64;
    window.electronAPI?.resizeOverlay(500, targetHeight);
  }, [showAudioOptions, recording]);

  // Windows 平台上 setIgnoreMouseEvents 的 forward 选项不能正常工作
  // 所以我们不使用它，而是依赖 CSS pointer-events 来控制点击区域
  // 窗口本身不设置 ignoreMouseEvents，让 CSS 来处理透明区域的点击穿透
  useEffect(() => {
    // 强制启用鼠标事件，解决无法点击的问题
    // Windows 上如果之前被设置为 true，会导致完全无法点击
    window.electronAPI?.setIgnoreMouseEvents(false);
  }, []);

  return (
    <div className="w-full h-screen flex items-end justify-center pb-2 bg-transparent hud-overlay">
      <div
        className={`w-full max-w-[500px] mx-auto flex items-center justify-between px-4 py-2 ${styles.electronDrag}`}
        style={{
          borderRadius: 16,
          background: recording
            ? 'rgba(24,24,34,0.95)'
            : 'linear-gradient(135deg, rgba(30,30,40,0.92) 0%, rgba(20,20,30,0.85) 100%)',
          ...(recording
            ? {}
            : {
                backdropFilter: 'blur(32px) saturate(180%)',
                WebkitBackdropFilter: 'blur(32px) saturate(180%)',
              }),
          boxShadow: '0 4px 24px 0 rgba(0,0,0,0.28), 0 1px 3px 0 rgba(0,0,0,0.14) inset',
          border: '1px solid rgba(80,80,120,0.22)',
          minHeight: 44,
          pointerEvents: 'auto' // Ensure this element captures clicks
        }}
      >
        <div className={`flex items-center gap-1 ${styles.electronDrag}`}> <RxDragHandleDots2 size={18} className="text-white/40" /> </div>

        <Button
          variant="link"
          size="sm"
          className={`gap-1.5 flex-1 text-left text-xs whitespace-nowrap transition-all hover:no-underline ${styles.electronNoDrag} ${
            !hasSelectedSource && !recording
              ? "h-7 px-2 mx-1 rounded-lg bg-[#34B27B]/15 hover:bg-[#34B27B]/25 ring-1 ring-[#34B27B]/45 text-[#4EE09E]"
              : "px-0 text-white bg-transparent hover:bg-transparent"
          }`}
          onClick={openSourceSelector}
          disabled={recording}
          title={selectedSource || t('recording.selectSource')}
        >
          <span className="relative inline-flex items-center justify-center shrink-0">
            <MdMonitor size={14} className={!hasSelectedSource && !recording ? "text-[#34B27B]" : "text-white"} />
            {!hasSelectedSource && !recording && (
              <span className="absolute -top-0.5 -right-0.5 flex h-1.5 w-1.5">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[#34B27B] opacity-75" />
                <span className="relative inline-flex rounded-full h-1.5 w-1.5 bg-[#34B27B]" />
              </span>
            )}
          </span>
          {hasSelectedSource && selectedSource ? (
            <ContentClamp truncateLength={6}>{selectedSource}</ContentClamp>
          ) : (
            <>
              <span className="font-medium">{t('common.selectScreen')}</span>
              <FiChevronDown size={12} className="text-[#34B27B]/80 shrink-0" />
            </>
          )}
        </Button>

        <div className="w-px h-6 bg-white/30" />

        {/* 音频选项 */}
        <div className={`relative flex-1 ${styles.electronNoDrag}`} ref={audioRef}>
          <Button
            variant="link"
            size="sm"
            onClick={() => {
              if (!recording) {
                setShowAudioOptions(!showAudioOptions);
              }
            }}
            disabled={recording}
            className={`gap-1 text-white bg-transparent hover:bg-transparent px-0 w-full text-left text-xs ${styles.electronNoDrag}`}
          >
            <span className={audioMode !== 'none' ? "text-[#34B27B]" : "text-white"}>
              {getAudioIcon(audioMode)}
            </span>
            <span className={audioMode !== 'none' ? "text-[#34B27B]" : "text-white"}>
              {getAudioLabel()}
            </span>
          </Button>

          {/* 音频设置面板 */}
          <AudioSettingsPanel
            audioMode={audioMode}
            onAudioModeChange={(mode) => {
              setAudioMode(mode);
              setShowAudioOptions(false);
            }}
            isOpen={showAudioOptions}
            anchorRef={audioRef}
          />
        </div>

        <div className="w-px h-6 bg-white/30" />

        {/* 暂停按钮 - 仅在录制时显示 */}
        {recording && (
          <>
            <Button
              variant="link"
              size="sm"
              onClick={togglePause}
              className={`gap-1 text-white bg-transparent hover:bg-transparent px-2 text-center text-xs ${styles.electronNoDrag}`}
              title={paused ? t('recording.resume') : t('recording.pause')}
            >
              {paused ? (
                <BsPlayFill size={16} className="text-green-400" />
              ) : (
                <BsPauseFill size={16} className="text-yellow-400" />
              )}
            </Button>
            <div className="w-px h-6 bg-white/30" />
          </>
        )}

        {/* 麦克风状态指示器 - 仅在录制时显示，在暂停和停止之间 */}
        {recording && (audioMode === 'mic' || audioMode === 'both') && (
          <>
            <div className={`px-1 ${styles.electronNoDrag}`}>
              <MicIndicator
                isRecording={recording}
                hasMic={audioMode === 'mic' || audioMode === 'both'}
                micDeviceId={selectedMicDevice?.deviceId}
                size="sm"
              />
            </div>
            <div className="w-px h-6 bg-white/30" />
          </>
        )}

        <Button
          variant="link"
          size="sm"
          onClick={handleRecordClick}
          disabled={(!hasSelectedSource && !recording) || showCountdown}
          className={`gap-1 text-white bg-transparent hover:bg-transparent px-0 flex-1 text-center text-xs ${styles.electronNoDrag}`}
        >
          {recording ? (
            <>
              <FaRegStopCircle size={14} className="text-red-400" />
              <span className={paused ? "text-yellow-400" : "text-red-400"}>{formatTime(elapsed)}</span>
            </>
          ) : (
            <>
              <BsRecordCircle size={14} className={hasSelectedSource ? "text-white" : "text-white/50"} />
              <span className={hasSelectedSource ? "text-white" : "text-white/50"}>{t('recording.record')}</span>
            </>
          )}
        </Button>

        <div className="w-px h-6 bg-white/30" />


        <Button
          variant="link"
          size="sm"
          onClick={openVideoFile}
          className={`gap-1 text-white bg-transparent hover:bg-transparent px-0 flex-1 text-right text-xs ${styles.electronNoDrag} ${styles.folderButton}`}
          disabled={recording}
        >
          <FaFolderMinus size={14} className="text-white" />
          <span className={styles.folderText}>{t('common.open')}</span>
        </Button>

        {/* Separator before hide/close buttons */}
        <div className="w-px h-6 bg-white/30 mx-2" />
        <Button
          variant="link"
          size="icon"
          className={`ml-2 ${styles.electronNoDrag} hudOverlayButton`}
          title="Hide HUD"
          onClick={sendHudOverlayHide}
        >
          <FiMinus size={18} style={{ color: '#fff', opacity: 0.7 }} />

        </Button>

        <Button
          variant="link"
          size="icon"
          className={`ml-1 ${styles.electronNoDrag} hudOverlayButton`}
          title="Close App"
          onClick={sendHudOverlayClose}
        >
          <FiX size={18} style={{ color: '#fff', opacity: 0.7 }} />
        </Button>
      </div>

      {/* 初次使用帮助 */}
      {/* <FirstTimeHelp /> */}
    </div>
  );
}
