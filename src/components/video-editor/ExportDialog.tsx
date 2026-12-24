import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { X, Download, Loader2, Cpu, Zap, ShieldCheck, Clock, Sparkles, Rocket } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import {
  buildExportStrategyOptions,
  formatEstimatedDuration,
  type ExportProgress,
  type ExportQuality,
  type ExportStrategy,
  type HardwareProfile,
} from '@/lib/exporter';

interface ExportDialogProps {
  isOpen: boolean;
  onClose: () => void;
  progress: ExportProgress | null;
  isExporting: boolean;
  error: string | null;
  onCancel?: () => void;
  onStartExport: () => void;
  exportQuality: ExportQuality;
  onExportQualityChange: (quality: ExportQuality) => void;
  exportStrategy: ExportStrategy;
  onExportStrategyChange: (strategy: ExportStrategy) => void;
  hardwareProfile: HardwareProfile | null;
  effectiveDurationSec: number;
  sourceWidth: number;
  sourceHeight: number;
  hasAnnotations: boolean;
}

const FALLBACK_PROFILE: HardwareProfile = {
  platform: 'win32',
  cpuModel: '检测中...',
  cpuCores: typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 4 : 4,
  totalMemoryGB: 16,
  gpus: [],
  gpuTier: 'medium',
};

export function ExportDialog({
  isOpen,
  onClose,
  progress,
  isExporting,
  error,
  onCancel,
  onStartExport,
  exportQuality,
  onExportQualityChange,
  exportStrategy,
  onExportStrategyChange,
  hardwareProfile,
  effectiveDurationSec,
  sourceWidth,
  sourceHeight,
  hasAnnotations,
}: ExportDialogProps) {
  const { t } = useTranslation();
  const [showSuccess, setShowSuccess] = useState(false);

  const profile = hardwareProfile ?? FALLBACK_PROFILE;

  const strategyOptions = useMemo(
    () =>
      buildExportStrategyOptions({
        profile,
        effectiveDurationSec,
        exportQuality,
        sourceWidth,
        sourceHeight,
        hasAnnotations,
      }),
    [profile, effectiveDurationSec, exportQuality, sourceWidth, sourceHeight, hasAnnotations]
  );

  const activeStrategyOption = useMemo(
    () => strategyOptions.find((opt) => opt.id === exportStrategy) ?? strategyOptions[0],
    [strategyOptions, exportStrategy]
  );

  useEffect(() => {
    if (!isExporting && progress && progress.percentage >= 100 && !error) {
      setShowSuccess(true);
      const timer = setTimeout(() => {
        setShowSuccess(false);
        onClose();
      }, 2000);
      return () => clearTimeout(timer);
    }
  }, [isExporting, progress, error, onClose]);

  if (!isOpen) return null;

  const gpuSummary = profile.gpus.length > 0 ? profile.gpus.join(' / ') : '默认系统显卡';
  const showConfigView = !isExporting && !showSuccess;

  const renderStrategyIcon = (id: ExportStrategy) => {
    if (id === 'ffmpeg_cpu') return <Rocket className="w-4 h-4 text-[#34B27B]" />;
    if (id === 'hybrid') return <Sparkles className="w-4 h-4 text-emerald-400" />;
    if (id === 'gpu') return <Zap className="w-4 h-4 text-amber-400" />;
    return <ShieldCheck className="w-4 h-4 text-sky-400" />;
  };

  return (
    <>
      <div
        className="fixed inset-0 bg-black/80 backdrop-blur-md z-50 animate-in fade-in duration-200"
        onClick={isExporting ? undefined : onClose}
      />
      <div className="fixed top-1/2 left-1/2 transform -translate-x-1/2 -translate-y-1/2 z-[60] bg-[#09090b] rounded-2xl shadow-2xl border border-white/10 p-6 w-[92vw] max-w-lg animate-in zoom-in-95 duration-200">
        {/* Header */}
        <div className="flex items-center justify-between mb-5">
          <div className="flex items-center gap-3.5">
            {showSuccess ? (
              <>
                <div className="w-11 h-11 rounded-full bg-[#34B27B]/20 flex items-center justify-center ring-1 ring-[#34B27B]/50">
                  <Download className="w-5 h-5 text-[#34B27B]" />
                </div>
                <div>
                  <span className="text-lg font-bold text-slate-200 block">{t('editor.exportComplete')}</span>
                  <span className="text-xs text-slate-400">{t('editor.yourVideoIsReady')}</span>
                </div>
              </>
            ) : (
              <>
                {isExporting ? (
                  <div className="w-11 h-11 rounded-full bg-[#34B27B]/10 flex items-center justify-center">
                    <Loader2 className="w-5 h-5 text-[#34B27B] animate-spin" />
                  </div>
                ) : (
                  <div className="w-11 h-11 rounded-full bg-[#34B27B]/15 flex items-center justify-center border border-[#34B27B]/30">
                    <Download className="w-5 h-5 text-[#34B27B]" />
                  </div>
                )}
                <div>
                  <span className="text-lg font-bold text-slate-200 block">
                    {error ? t('editor.exportFailed') : isExporting ? t('export.exporting') : t('editor.exportVideo')}
                  </span>
                  <span className="text-xs text-slate-400">
                    {error
                      ? t('export.tryAgain')
                      : isExporting
                        ? `当前方案：${activeStrategyOption?.name ?? ''}`
                        : `已根据本机硬件自动匹配最优方案（视频时长 ${Math.max(1, Math.round(effectiveDurationSec))} 秒）`}
                  </span>
                </div>
              </>
            )}
          </div>
          {!isExporting && (
            <Button
              variant="ghost"
              size="icon"
              onClick={onClose}
              className="hover:bg-white/10 text-slate-400 hover:text-white rounded-full"
            >
              <X className="w-5 h-5" />
            </Button>
          )}
        </div>

        {/* Error banner */}
        {error && (
          <div className="mb-4 animate-in slide-in-from-top-2">
            <div className="bg-red-500/10 border border-red-500/20 rounded-xl p-3.5 flex items-start gap-2.5">
              <div className="p-1 bg-red-500/20 rounded-full shrink-0 mt-0.5">
                <X className="w-3 h-3 text-red-400" />
              </div>
              <p className="text-xs text-red-400 leading-relaxed">{error}</p>
            </div>
          </div>
        )}

        {/* 配置选择态 */}
        {showConfigView && (
          <div className="space-y-4">
            {/* 本机硬件画像摘要 */}
            <div className="bg-white/[0.03] border border-white/10 rounded-xl px-3.5 py-2.5 flex items-start gap-2.5">
              <Cpu className="w-4 h-4 text-slate-400 shrink-0 mt-0.5" />
              <div className="min-w-0 text-xs space-y-0.5">
                <div className="text-slate-300 truncate">
                  <span className="text-slate-500">CPU：</span>
                  {profile.cpuModel}（{profile.cpuCores} 线程 · {profile.totalMemoryGB}GB 内存）
                </div>
                <div className="text-slate-300 truncate">
                  <span className="text-slate-500">GPU：</span>
                  {gpuSummary}
                </div>
              </div>
            </div>

            {/* 导出质量选择 */}
            <div>
              <div className="mb-2 text-xs font-medium text-slate-400">{t('editor.exportQuality')}</div>
              <div className="bg-white/5 border border-white/10 p-1 w-full grid grid-cols-3 gap-1 rounded-xl">
                <button
                  type="button"
                  onClick={() => onExportQualityChange('medium')}
                  className={cn(
                    'py-2 rounded-lg transition-all text-xs font-medium',
                    exportQuality === 'medium'
                      ? 'bg-[#34B27B] text-white shadow-sm'
                      : 'text-slate-400 hover:bg-white/5 hover:text-slate-200'
                  )}
                >
                  {t('common.low')}
                </button>
                <button
                  type="button"
                  onClick={() => onExportQualityChange('good')}
                  className={cn(
                    'py-2 rounded-lg transition-all text-xs font-medium',
                    exportQuality === 'good'
                      ? 'bg-[#34B27B] text-white shadow-sm'
                      : 'text-slate-400 hover:bg-white/5 hover:text-slate-200'
                  )}
                >
                  {t('common.medium')}
                </button>
                <button
                  type="button"
                  onClick={() => onExportQualityChange('source')}
                  className={cn(
                    'py-2 rounded-lg transition-all text-xs font-medium',
                    exportQuality === 'source'
                      ? 'bg-[#34B27B] text-white shadow-sm'
                      : 'text-slate-400 hover:bg-white/5 hover:text-slate-200'
                  )}
                >
                  {t('common.high')}
                </button>
              </div>
            </div>

            {/* 导出方案选择 */}
            <div>
              <div className="mb-2 flex items-center justify-between text-xs">
                <span className="font-medium text-slate-400">导出加速方案</span>
                <span className="text-[11px] text-slate-500">可切换指定方案</span>
              </div>
              <div className="space-y-2">
                {strategyOptions.map((opt) => {
                  const isSelected = exportStrategy === opt.id && !opt.disabled;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      disabled={opt.disabled}
                      onClick={() => !opt.disabled && onExportStrategyChange(opt.id)}
                      className={cn(
                        'w-full text-left rounded-xl p-3 border transition-all flex items-center justify-between gap-3',
                        opt.disabled
                          ? 'bg-white/[0.02] border-white/5 opacity-45 cursor-not-allowed'
                          : isSelected
                            ? 'bg-[#34B27B]/10 border-[#34B27B]/60 ring-1 ring-[#34B27B]/30'
                            : 'bg-white/[0.03] border-white/10 hover:bg-white/[0.06] hover:border-white/20'
                      )}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2 mb-0.5">
                          {renderStrategyIcon(opt.id)}
                          <span className="text-sm font-semibold text-slate-100">{opt.name}</span>
                          {opt.recommended && (
                            <span className="px-1.5 py-0.5 text-[10px] font-semibold rounded bg-[#34B27B]/20 text-[#34B27B] border border-[#34B27B]/30">
                              本机推荐
                            </span>
                          )}
                        </div>
                        <p className="text-[11px] text-slate-400 leading-snug">
                          {opt.disabled && opt.disabledReason ? opt.disabledReason : opt.subtitle}
                        </p>
                      </div>
                      <div className="shrink-0 text-right">
                        <div className="flex items-center justify-end gap-1 text-xs font-mono font-semibold text-slate-200">
                          <Clock className="w-3.5 h-3.5 text-slate-400" />
                          <span>{formatEstimatedDuration(opt.estimatedSeconds)}</span>
                        </div>
                        <div className="text-[10px] text-slate-500 mt-0.5">
                          {opt.calibrated ? '本机实测校准' : '预计耗时'}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 底部按钮 */}
            <div className="pt-2 flex items-center gap-2.5">
              <Button
                type="button"
                variant="ghost"
                onClick={onClose}
                className="flex-1 py-5 bg-white/5 hover:bg-white/10 text-slate-300 border border-white/10 rounded-xl"
              >
                {t('export.cancel')}
              </Button>
              <Button
                type="button"
                onClick={onStartExport}
                className="flex-[2] py-5 bg-[#34B27B] hover:bg-[#34B27B]/90 text-white font-semibold rounded-xl shadow-lg shadow-[#34B27B]/20 flex items-center justify-center gap-2"
              >
                <Download className="w-4 h-4" />
                <span>开始导出（{formatEstimatedDuration(activeStrategyOption?.estimatedSeconds ?? 1)}）</span>
              </Button>
            </div>
          </div>
        )}

        {/* 导出进度态 */}
        {isExporting && progress && (
          <div className="space-y-5">
            <div className="space-y-2">
              <div className="flex justify-between text-xs font-medium text-slate-400 uppercase tracking-wider">
                <span>{t('export.progress')}</span>
                <span className="font-mono text-slate-200">{progress.percentage.toFixed(0)}%</span>
              </div>
              <div className="h-2 bg-white/5 rounded-full overflow-hidden border border-white/5">
                <div
                  className="h-full bg-[#34B27B] shadow-[0_0_10px_rgba(52,178,123,0.3)] transition-all duration-300 ease-out"
                  style={{ width: `${Math.min(progress.percentage, 100)}%` }}
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="bg-white/5 rounded-xl p-3 border border-white/5">
                <div className="text-[10px] text-slate-500 uppercase tracking-wider mb-1">{t('export.status')}</div>
                <div className="text-slate-200 font-medium text-sm flex items-center gap-2 h-[24px]">
                  <span className="w-2 h-2 rounded-full bg-[#34B27B] animate-pulse" />
                  {t('export.processing')}
                </div>
              </div>
              <div className="bg-white/5 rounded-xl p-3 border border-white/5">
                <div className="text-[10px] text-slate-500 uppercase tracking-wider mb-1">预计剩余</div>
                <div className="text-slate-200 font-mono font-medium text-sm flex items-center gap-1.5 h-[24px]">
                  <Clock className="w-3.5 h-3.5 text-slate-400" />
                  {progress.estimatedTimeRemaining > 0
                    ? formatEstimatedDuration(progress.estimatedTimeRemaining)
                    : '即将完成'}
                </div>
              </div>
            </div>

            {onCancel && (
              <div className="pt-1">
                <Button
                  onClick={onCancel}
                  variant="destructive"
                  className="w-full py-5 bg-red-500/10 text-red-400 border border-red-500/20 hover:bg-red-500/20 hover:border-red-500/30 transition-all rounded-xl"
                >
                  {t('export.cancel')}
                </Button>
              </div>
            )}
          </div>
        )}

        {/* 完成态 */}
        {showSuccess && (
          <div className="text-center py-4 animate-in zoom-in-95">
            <p className="text-lg text-slate-200 font-medium">{t('export.savedSuccess')}</p>
          </div>
        )}
      </div>
    </>
  );
}
