<p align="center">
  <img src="openscreen.png" alt="OpenScreenPlus Logo" width="72" />
</p>

<h1 align="center">OpenScreenPlus</h1>

<p align="center">
  <strong>免费开源的屏幕录制与视频编辑工具，Screen Studio 的开源替代品</strong>
</p>

<p align="center">
  <a href="./README中文.md">中文</a> · <a href="./README.md">English</a> · <a href="./CHANGELOG.md">更新日志</a>
</p>

<p align="center">
  🌟 本项目基于 <a href="https://github.com/siddharthvaddem/openscreen">siddharthvaddem/openscreen</a> 与 <a href="https://github.com/yzz05220-rgb/openscreen-chinese">yzz05220-rgb/openscreen-chinese</a> 进行二次开发与深度增强
</p>

<p align="center">
  <a href="https://github.com/clhome/openscreenPlus/releases">
    <img src="https://img.shields.io/github/v/release/clhome/openscreenPlus?style=flat-square" alt="Latest Release" />
  </a>
  <a href="https://github.com/clhome/openscreenPlus/blob/main/LICENSE">
    <img src="https://img.shields.io/github/license/clhome/openscreenPlus?style=flat-square" alt="License" />
  </a>
  <a href="https://github.com/clhome/openscreenPlus/stargazers">
    <img src="https://img.shields.io/github/stars/clhome/openscreenPlus?style=flat-square" alt="Stars" />
  </a>
</p>

---

<p align="center">
  <img src="all.jpg" alt="OpenScreenPlus 主界面预览" />
</p>

## ✨ 项目亮点

- **原生硬件加速录屏**：集成 Rust 原生录屏引擎（Windows 基于 `windows-capture` + `WASAPI` + Direct3D11 纹理环形池），画质更清晰、显存更省、帧率更稳定。
- **专业软件友好，零阻塞输入**：Windows 原生录制采用异步 Raw Input 监听与紧凑型悬浮窗，无全局低级鼠标钩子阻塞，录制或暂停 CAD 等硬件加速软件时鼠标依然丝滑流畅。
- **开箱即用的中英双语**：自动识别系统语言并匹配中文 / 英文界面，无需手动切换。
- **高颜值成片效果**：内置精美壁纸、渐变背景、圆角阴影、运动模糊与智能缩放，一键导出媲美专业演示的视频。
- **更快的导出体验**：支持硬件加速与高倍速防丢帧导出，预览与成片效果高度一致。

---

## 🎯 核心功能

### 📹 录制功能

- ✅ 支持录制整个屏幕或指定应用窗口，支持多屏直观预览与实时刷新
- ✅ 灵活的音频录制模式：**静音 / 仅系统声音 / 仅麦克风 / 系统+麦克风**
- ✅ 自动检测音频设备，录制时实时显示麦克风音量指示
- ✅ 支持 3 秒录前倒计时与录制过程中随时暂停/继续（暂停期自动释放捕获与输入监听，零后台介入）
- ✅ 轻量低频鼠标轨迹与异步点击采集，兼容 CAD 等硬件加速软件，不卡顿、不抢占焦点
- ✅ 支持自定义文件保存路径与应用偏好设置

### 🎬 编辑功能

- ✅ 时间轴精细化编辑：支持手动添加缩放片段，自由调节缩放深度、时长与焦点位置
- ✅ 基于鼠标轨迹的智能缩放建议，快速突出演示重点
- ✅ 支持视频画面裁剪、片段修剪与精准插入位置控制
- ✅ 支持添加多样化标注（文字、箭头、图片）

### 🎨 视觉效果

- ✅ 丰富的画布背景：内置壁纸、纯色、渐变或自定义本地图片
- ✅ 平滑的运动模糊效果，让镜头平移与缩放更自然流畅
- ✅ 可自由调节视频圆角、阴影强度与画布边距

### 📤 导出功能

- ✅ 支持多种画幅宽高比、分辨率与画质档位
- ✅ 支持高速渲染导出与 FFmpeg 加速，兼顾速度与不丢帧

---

## 🖼️ 界面预览

<p align="center">
  <img src="preview.jpg" alt="编辑器界面预览" height="300" />
  <img src="preview2.jpg" alt="录制控制预览" height="300" />
</p>
<p align="center">
  <img src="preview3.jpg" alt="样式与视觉设置预览" height="300" />
  <img src="preview4.jpg" alt="导出配置预览" height="300" />
</p>
<p align="center">
  <img src="export.gif" alt="导出效果演示" />
</p>

---

## 📥 下载安装

前往 [Releases](https://github.com/clhome/openscreenPlus/releases) 页面下载对应平台的最新版本安装包：

| 平台 | 安装方式 |
| :--- | :--- |
| **Windows** | 下载 `OpenScreenPlus-x.x.x-Setup.exe`，双击运行安装向导即可 |
| **macOS** | 下载 `.dmg` 安装包，将应用拖入 `Applications`（应用程序）文件夹 |
| **Linux** | 下载 `.AppImage` 文件，赋予可执行权限后直接运行 |

---

## 🚀 快速开始

### 1. 录制视频

1. 启动应用后，点击悬浮工具栏中的 **选择屏幕**，选择要录制的屏幕或应用窗口。
2. 点击音频按钮选择录制模式：
   - **静音**：不录制任何声音
   - **系统**：仅录制电脑系统声音
   - **麦克**：仅录制麦克风声音
   - **全部**：同时录制系统声音与麦克风
3. 点击 **录制**，3 秒倒计时后自动开始录制；录制中可随时暂停或停止。

### 2. 编辑视频

1. 录制完成后自动进入编辑器（也可点击 **打开** 导入已有视频）。
2. 在时间轴上添加缩放、修剪片段或插入标注，并可开启智能缩放辅助定位。
3. 在右侧面板调整背景壁纸、圆角、阴影、边距与运动模糊效果，实时预览。

### 3. 导出视频

1. 点击 **导出** 按钮，选择目标分辨率、宽高比与画质。
2. 等待渲染完成即可保存至指定目录。
   > 默认采用 2 倍速播放渲染以加快导出速度（过高倍速可能导致丢帧）。

---

## 🛠️ 从源码构建

### 环境要求

- **Node.js** 18+ & npm
- **Rust / Cargo**（用于编译 `native/recorder` 原生录屏模块，需支持 Rust 2024 edition）

### 构建步骤

```bash
# 1. 克隆仓库
git clone https://github.com/clhome/openscreenPlus.git
cd openscreenPlus

# 2. 安装前端依赖（如国内下载慢，可先切换镜像源）
# npm config set registry https://registry.npmmirror.com
npm install

# 3. 启动开发模式
npm run dev

# 4. 打包各平台安装包（会自动先构建 Rust 原生录屏组件）
npm run build:win    # Windows
npm run build:mac    # macOS
npm run build:linux  # Linux
```

> **提示**：如需调整导出渲染倍速，可修改 `src/lib/exporter/videoExporter.ts` 中的 `video.playbackRate = 2.0;`。

---

## 🔧 平台特定说明

### Windows

首次运行时若 Windows Defender 弹出「Windows 已保护你的电脑」，点击 **更多信息 → 仍要运行** 即可。

### macOS

因未附带 Apple 开发者签名证书，如遇 Gatekeeper 拦截，请在终端执行：

```bash
xattr -rd com.apple.quarantine /Applications/OpenScreenPlus.app
```

随后前往 **系统设置 > 隐私与安全性**，授予「屏幕录制」与「辅助功能」权限。

### Linux

为下载的 `.AppImage` 添加执行权限并启动：

```bash
chmod +x OpenScreenPlus-*.AppImage
./OpenScreenPlus-*.AppImage
```

部分桌面环境需额外授予屏幕录制权限。

---

## 🏗️ 技术栈

- **桌面端与前端**：Electron + React + TypeScript + Vite + Tailwind CSS
- **原生录屏引擎**：Rust (`windows-capture`, `wasapi`, Direct3D11)
- **视频渲染与处理**：PixiJS + FFmpeg
- **时间轴交互**：dnd-timeline
- **国际化**：i18next

---

## 🙏 致谢

本项目基于 [OpenScreen](https://github.com/siddharthvaddem/openscreen) 与 [openscreen-chinese](https://github.com/yzz05220-rgb/openscreen-chinese) 开发，诚挚感谢原作者 [@siddharthvaddem](https://github.com/siddharthvaddem) 和 [@yzz05220-rgb](https://github.com/yzz05220-rgb) 的开源贡献！

---

## 📝 许可证

本项目遵循 [MIT License](./LICENSE) 开源协议。

---

## 🌟 Star History

[![Star History Chart](https://api.star-history.com/svg?repos=clhome/openscreenPlus&type=date&legend=top-left)](https://www.star-history.com/#clhome/openscreenPlus&type=date&legend=top-left)
