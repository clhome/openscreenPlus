<p align="center">
  <img src="openscreen.png" alt="OpenScreenPlus Logo" width="72" />
</p>

<h1 align="center">OpenScreenPlus</h1>

<p align="center">
  <strong>Free and open-source screen recording and video editing tool — an open-source alternative to Screen Studio</strong>
</p>

<p align="center">
  <a href="./README中文.md">中文</a> · <a href="./README.md">English</a> · <a href="./CHANGELOG.md">Changelog</a>
</p>

<p align="center">
  🌟 Built upon <a href="https://github.com/siddharthvaddem/openscreen">siddharthvaddem/openscreen</a> and <a href="https://github.com/yzz05220-rgb/openscreen-chinese">yzz05220-rgb/openscreen-chinese</a> with enhanced native recording and workflow improvements.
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
  <img src="all.jpg" alt="OpenScreenPlus Overview" />
</p>

## ✨ Highlights

- **Native Hardware-Accelerated Recording**: Powered by a Rust native recorder sidecar (`windows-capture` + `WASAPI` + Direct3D11 texture ring pool on Windows) for sharper clarity, lower VRAM usage, and higher stability.
- **Zero-Blocking Input for CAD & Pro Apps**: Uses asynchronous Windows Raw Input and a compact HUD overlay without global low-level mouse hooks, keeping cursor movement smooth while recording or paused over CAD and GPU-accelerated apps.
- **Automatic Internationalization**: Automatically detects system locale and switches between English and Chinese out of the box.
- **Polished Presentation Visuals**: Built-in wallpapers, gradient backgrounds, rounded corners, shadows, motion blur, and smooth zoom animations.
- **Fast & Consistent Exporting**: Accelerated rendering pipeline with frame-drop protection so exported videos match the editor preview accurately.

---

## 🎯 Core Features

### 📹 Recording

- ✅ Record full screens or specific application windows with multi-monitor preview and one-click refresh
- ✅ Flexible audio modes: **Mute / System Audio / Microphone / System + Mic**
- ✅ Automatic audio device detection with live microphone level indicator during recording
- ✅ 3-second pre-recording countdown and true pause/resume support (releases capture and input listeners while paused)
- ✅ Lightweight mouse trajectory and async click capture designed for CAD and hardware-accelerated apps without cursor stutter
- ✅ Customizable save directory and application preferences

### 🎬 Editing

- ✅ Timeline-based editing with manual zoom segments (customizable depth, duration, and focus point)
- ✅ Mouse-tracking smart zoom suggestions to highlight key actions automatically
- ✅ Video cropping, segment trimming, and precise timeline insertion
- ✅ Rich annotations including text, arrows, and images

### 🎨 Visual Effects

- ✅ Customizable backgrounds: built-in wallpapers, solid colors, gradients, or custom local images
- ✅ Motion blur for fluid panning and zooming transitions
- ✅ Adjustable corner radius, drop shadow, and canvas padding

### 📤 Exporting

- ✅ Multiple aspect ratios, resolutions, and quality presets
- ✅ Fast browser rendering and FFmpeg-accelerated export with frame-drop prevention

---

## 🖼️ Previews

<p align="center">
  <img src="preview.jpg" alt="Editor Preview" height="300" />
  <img src="preview2.jpg" alt="Recorder Preview" height="300" />
</p>
<p align="center">
  <img src="preview3.jpg" alt="Styling Preview" height="300" />
  <img src="preview4.jpg" alt="Export Preview" height="300" />
</p>
<p align="center">
  <img src="export.gif" alt="Export Demo" />
</p>

---

## 📥 Download & Install

Download the latest release for your platform from the [Releases](https://github.com/clhome/openscreenPlus/releases) page:

| Platform | Installation |
| :--- | :--- |
| **Windows** | Download `OpenScreenPlus-x.x.x-Setup.exe` and run the installer |
| **macOS** | Download the `.dmg` file and drag the app into your `Applications` folder |
| **Linux** | Download the `.AppImage` file, grant execution permission, and run it |

---

## 🚀 Quick Start

### 1. Record Video

1. Launch the app and click **Select Screen** on the floating HUD to pick a display or window.
2. Click the audio button to choose an audio mode:
   - **Mute**: No audio recorded
   - **System**: System audio only
   - **Mic**: Microphone only
   - **All**: Both system audio and microphone
3. Click **Record** to begin after the 3-second countdown; pause or stop anytime.

### 2. Edit Video

1. After recording, the video opens directly in the editor (or click **Open** to import an existing file).
2. Add zoom segments, trim clips, or place annotations on the timeline.
3. Fine-tune background wallpapers, corners, shadows, padding, and motion blur with live preview.

### 3. Export Video

1. Click **Export**, choose the target aspect ratio, resolution, and quality.
2. Wait for rendering to complete and save to your configured output folder.
   > Export renders at 2x playback speed by default; higher speeds may introduce frame drops.

---

## 🛠️ Build from Source

### Prerequisites

- **Node.js** 18+ & npm
- **Rust / Cargo** (required to build the `native/recorder` sidecar, Rust 2024 edition)

### Build Steps

```bash
# 1. Clone the repository
git clone https://github.com/clhome/openscreenPlus.git
cd openscreenPlus

# 2. Install dependencies
npm install

# 3. Run in development mode
npm run dev

# 4. Build installers (automatically builds the Rust native recorder first)
npm run build:win    # Windows
npm run build:mac    # macOS
npm run build:linux  # Linux
```

> **Tip**: To customize export rendering speed, adjust `video.playbackRate = 2.0;` in `src/lib/exporter/videoExporter.ts`.

---

## 🔧 Platform-Specific Notes

### Windows

On first launch, Windows Defender may show "Windows protected your PC". Click **More info → Run anyway**.

### macOS

If macOS Gatekeeper blocks the unsigned app, run the following command in Terminal:

```bash
xattr -rd com.apple.quarantine /Applications/OpenScreenPlus.app
```

Then go to **System Settings > Privacy & Security** to grant **Screen Recording** and **Accessibility** permissions.

### Linux

Make the `.AppImage` executable and launch it:

```bash
chmod +x OpenScreenPlus-*.AppImage
./OpenScreenPlus-*.AppImage
```

Depending on your desktop environment, you may need to grant screen recording permissions.

---

## 🏗️ Tech Stack

- **Desktop & UI**: Electron + React + TypeScript + Vite + Tailwind CSS
- **Native Recorder**: Rust (`windows-capture`, `wasapi`, Direct3D11)
- **Rendering & Media**: PixiJS + FFmpeg
- **Timeline**: dnd-timeline
- **Internationalization**: i18next

---

## 🙏 Acknowledgements

This project is based on [OpenScreen](https://github.com/siddharthvaddem/openscreen) and [openscreen-chinese](https://github.com/yzz05220-rgb/openscreen-chinese). Many thanks to [@siddharthvaddem](https://github.com/siddharthvaddem) and [@yzz05220-rgb](https://github.com/yzz05220-rgb) for their open-source contributions!

---

## 📝 License

Licensed under the [MIT License](./LICENSE).

---

## 🌟 Star History

[![Star History Chart](https://api.star-history.com/svg?repos=clhome/openscreenPlus&type=date&legend=top-left)](https://www.star-history.com/#clhome/openscreenPlus&type=date&legend=top-left)
