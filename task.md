# OpenScreenPlus 方案 A 底层架构升级任务清单

目标：执行速度快、资源占用低、录制与导出清晰度大幅提升、导出速度大幅提升（Windows 优先，macOS 零额外开销同步支持）。

## Phase 1：导出引擎极速化与画质重构

- [x] 1.1 环境核验（依赖完整性、`tsc` / `eslint` 基线、`mediabunny` 与 `pixi.js` v8 API 核对）
- [x] 1.2 重构 `src/lib/exporter/frameRenderer.ts`：移除 2D `shadowCanvas` / `compositeCanvas`，实现单 Pass WebGL 合成（预烘焙背景 + SDF 圆角阴影 Shader + Bicubic 锐化采样 Shader + 纹理复用）
- [x] 1.3 升级 `src/lib/exporter/muxer.ts` 与主进程 IPC：将内存 `BufferTarget` 改造为流式分块写盘，消除大文件内存峰值与二次 IPC 拷贝
- [x] 1.4 重构 `src/lib/exporter/videoExporter.ts` 与 `src/lib/exporter/audioExtractor.ts`：统一导出管线、升级 BT.709 与高画质硬件编码参数、修复 Trim 音频逻辑反转 Bug、默认保留原画清晰度
- [x] 1.5 升级 `electron/ffmpegExport.ts` 快速导出与编码预设（`lanczos` + `bt709` + 高画质硬件预设，精准控制 Fast Path 触发条件）
- [x] 1.6 Phase 1 完整测试与验证（`tsc`、`lint`、单元测试/自动化验证脚本、性能与画质回归）

## Phase 2：Rust 原生硬件录屏引擎

- [x] 2.1 创建 `native/recorder` Rust 独立 Sidecar 项目与 JSON IPC 控制协议
- [x] 2.2 实现 Windows 原生采集与硬件编码（WGC 物理像素 1:1 采集 + D3D11/Media Foundation/NVENC/AMF/QSV 硬编 + WASAPI 系统音频/麦克风采集 + 流式 MP4 落盘）
- [x] 2.3 实现 macOS 条件编译适配层（ScreenCaptureKit + VideoToolbox）
- [x] 2.4 接入 Electron 主进程与 `src/hooks/useScreenRecorder.ts`：替换 `MediaRecorder`，修正高 DPI 鼠标坐标映射，更新 `electron-builder.json5`
- [x] 2.5 Phase 2 完整测试与验证（Rust `cargo fmt`/`clippy`/`test`/`build`、Electron 构建、录制与导出端到端测试）

## P0 / P1 安全性、可靠性、性能与资源占用深度加固

- [x] 3.1 原生录屏音频推流解耦：独立 20ms 音频泵线程，彻底消除静止画面丢音/断音
- [x] 3.2 `MP4Demuxer` + `VideoExporter` 音频零拷贝流式透传（无 Trim 场景消除 1GB+ 视频内存尖峰）与 VFR 首帧时间归零对齐
- [x] 3.3 `FrameRenderer` 动态开关空跑 `BlurFilter`/`CasSharpenFilter`，减少显存与多余全屏 GPU Pass
- [x] 3.4 主进程安全与资源回收加固：`ffmpeg:save-video` 路径白名单、`open-external-url` 协议白名单、`export-stream:write` 边界校验、窗口销毁自动回收句柄、24h 残留临时文件清理、`getGpuType()` 缓存与 Sidecar 空闲自动退出
