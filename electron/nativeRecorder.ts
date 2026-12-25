import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { app, screen } = require('electron');

export interface NativeStartOptions {
  outputPath: string;
  sourceId: string;
  sourceName?: string;
  displayId?: string;
  fps?: number;
  audioMode?: 'none' | 'system' | 'mic' | 'both';
  codec?: 'h264' | 'hevc';
  captureCursor?: boolean;
  bitrate?: number;
}

export interface NativeStartResult {
  success: boolean;
  outputPath?: string;
  width?: number;
  height?: number;
  fps?: number;
  bitrate?: number;
  error?: string;
}

export interface NativeStopResult {
  success: boolean;
  outputPath?: string;
  width?: number;
  height?: number;
  durationMs?: number;
  frames?: number;
  error?: string;
}

type RecorderEvent =
  | { event: 'ready'; platform: string }
  | { event: 'pong'; platform: string; capabilities: string[] }
  | { event: 'started'; output_path: string; width: number; height: number; fps: number; bitrate: number }
  | { event: 'paused' }
  | { event: 'resumed' }
  | { event: 'stopped'; output_path: string; width: number; height: number; duration_ms: number; frames: number }
  | { event: 'mouse_click'; button: 'left' | 'right' | 'middle' }
  | { event: 'error'; message: string };

function getBinaryName(): string {
  return process.platform === 'win32' ? 'openscreen-recorder.exe' : 'openscreen-recorder';
}

export function resolveNativeRecorderBinary(): string | null {
  const binName = getBinaryName();
  const candidates: string[] = [];

  if (app.isPackaged) {
    candidates.push(path.join(process.resourcesPath, 'bin', binName));
  } else {
    const appRoot = app.getAppPath();
    candidates.push(
      path.join(appRoot, 'native', 'recorder', 'target', 'release', binName),
      path.join(appRoot, 'native', 'recorder', 'target', 'debug', binName),
      path.join(process.cwd(), 'native', 'recorder', 'target', 'release', binName),
      path.join(process.cwd(), 'native', 'recorder', 'target', 'debug', binName)
    );
  }

  for (const p of candidates) {
    if (fs.existsSync(p)) {
      return p;
    }
  }
  return null;
}

function resolveMonitorIndex(displayId?: string, sourceId?: string): number {
  const displays = screen.getAllDisplays() as Array<{ id: number }>;
  if (displayId) {
    const idx = displays.findIndex((d) => String(d.id) === String(displayId));
    if (idx >= 0) return idx + 1;
  }
  if (sourceId && sourceId.startsWith('screen:')) {
    const num = Number.parseInt(sourceId.split(':')[1] || '0', 10);
    if (Number.isFinite(num) && num >= 0) return num + 1;
  }
  return 1;
}

class NativeRecorderService {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private pendingResolvers: Array<{
    match: (ev: RecorderEvent) => boolean;
    resolve: (ev: RecorderEvent) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];
  private readyPromise: Promise<void> | null = null;
  private idleShutdownTimer: NodeJS.Timeout | null = null;
  private recordingActive = false;
  private mouseClickListener: ((button: 'left' | 'right' | 'middle') => void) | null = null;

  setMouseClickListener(listener: ((button: 'left' | 'right' | 'middle') => void) | null): void {
    this.mouseClickListener = listener;
  }

  isActive(): boolean {
    return this.recordingActive;
  }

  private cancelIdleShutdown(): void {
    if (this.idleShutdownTimer) {
      clearTimeout(this.idleShutdownTimer);
      this.idleShutdownTimer = null;
    }
  }

  private scheduleIdleShutdown(delayMs = 3000): void {
    this.cancelIdleShutdown();
    this.idleShutdownTimer = setTimeout(() => {
      this.idleShutdownTimer = null;
      this.shutdown();
    }, delayMs);
  }

  private ensureProcess(): Promise<void> {
    this.cancelIdleShutdown();
    if (this.proc && !this.proc.killed && this.readyPromise) {
      return this.readyPromise;
    }

    const binPath = resolveNativeRecorderBinary();
    if (!binPath) {
      return Promise.reject(new Error('Native recorder binary not found'));
    }

    this.readyPromise = new Promise<void>((resolve, reject) => {
      const child = spawn(binPath, [], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      this.proc = child;

      const rl = readline.createInterface({ input: child.stdout });
      let readyDone = false;

      const readyTimer = setTimeout(() => {
        if (!readyDone) {
          readyDone = true;
          reject(new Error('Native recorder startup timeout'));
        }
      }, 5000);

      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let ev: RecorderEvent;
        try {
          ev = JSON.parse(trimmed) as RecorderEvent;
        } catch {
          return;
        }

        if (ev.event === 'ready' && !readyDone) {
          readyDone = true;
          clearTimeout(readyTimer);
          resolve();
          return;
        }

        if (ev.event === 'mouse_click') {
          this.mouseClickListener?.(ev.button);
          return;
        }

        // 优先分发给匹配的等待者
        const idx = this.pendingResolvers.findIndex((w) => w.match(ev) || ev.event === 'error');
        if (idx >= 0) {
          const waiter = this.pendingResolvers.splice(idx, 1)[0];
          clearTimeout(waiter.timer);
          if (ev.event === 'error') {
            waiter.reject(new Error(ev.message));
          } else {
            waiter.resolve(ev);
          }
        }
      });

      child.stderr.on('data', (chunk: Buffer) => {
        const msg = chunk.toString().trim();
        if (msg) console.warn('[NativeRecorder]', msg);
      });

      child.on('exit', (code) => {
        clearTimeout(readyTimer);
        this.proc = null;
        this.readyPromise = null;
        this.recordingActive = false;
        const err = new Error(`Native recorder exited unexpectedly (code=${code})`);
        if (!readyDone) {
          readyDone = true;
          reject(err);
        }
        while (this.pendingResolvers.length > 0) {
          const w = this.pendingResolvers.shift()!;
          clearTimeout(w.timer);
          w.reject(err);
        }
      });

      child.on('error', (err) => {
        clearTimeout(readyTimer);
        this.proc = null;
        this.readyPromise = null;
        if (!readyDone) {
          readyDone = true;
          reject(err);
        }
      });
    });

    return this.readyPromise;
  }

  private sendAndWait(
    payload: Record<string, unknown>,
    match: (ev: RecorderEvent) => boolean,
    timeoutMs = 10_000
  ): Promise<RecorderEvent> {
    return new Promise<RecorderEvent>((resolve, reject) => {
      if (!this.proc || this.proc.killed) {
        reject(new Error('Native recorder process is not running'));
        return;
      }

      const timer = setTimeout(() => {
        const idx = this.pendingResolvers.findIndex((w) => w.timer === timer);
        if (idx >= 0) this.pendingResolvers.splice(idx, 1);
        reject(new Error('Native recorder command timed out'));
      }, timeoutMs);

      this.pendingResolvers.push({ match, resolve, reject, timer });
      this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  async checkAvailability(): Promise<{ available: boolean; platform?: string; capabilities?: string[] }> {
    try {
      await this.ensureProcess();
      const ev = await this.sendAndWait({ cmd: 'ping' }, (e) => e.event === 'pong', 3000);
      if (ev.event === 'pong') {
        return {
          available: ev.capabilities.length > 0,
          platform: ev.platform,
          capabilities: ev.capabilities,
        };
      }
      return { available: false };
    } catch {
      return { available: false };
    }
  }

  async start(options: NativeStartOptions): Promise<NativeStartResult> {
    try {
      await this.ensureProcess();
      const monitorIndex = resolveMonitorIndex(options.displayId, options.sourceId);
      const ev = await this.sendAndWait(
        {
          cmd: 'start',
          output_path: options.outputPath,
          source_id: options.sourceId,
          source_name: options.sourceName || '',
          monitor_index: monitorIndex,
          fps: options.fps ?? 60,
          audio_mode: options.audioMode ?? 'none',
          codec: options.codec ?? 'h264',
          capture_cursor: options.captureCursor ?? true,
          bitrate: options.bitrate ?? null,
        },
        (e) => e.event === 'started',
        10_000
      );

      if (ev.event === 'started') {
        this.recordingActive = true;
        return {
          success: true,
          outputPath: ev.output_path,
          width: ev.width,
          height: ev.height,
          fps: ev.fps,
          bitrate: ev.bitrate,
        };
      }
      return { success: false, error: 'Unexpected response from native recorder' };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  }

  async pause(): Promise<{ success: boolean; error?: string }> {
    try {
      await this.sendAndWait({ cmd: 'pause' }, (e) => e.event === 'paused', 3000);
      return { success: true };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  }

  async resume(): Promise<{ success: boolean; error?: string }> {
    try {
      await this.sendAndWait({ cmd: 'resume' }, (e) => e.event === 'resumed', 3000);
      return { success: true };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  }

  async stop(): Promise<NativeStopResult> {
    this.recordingActive = false;
    try {
      const ev = await this.sendAndWait({ cmd: 'stop' }, (e) => e.event === 'stopped', 15_000);
      // 录完后延迟释放空闲 Sidecar 进程，使剪辑阶段原生进程内存占用归零
      this.scheduleIdleShutdown(3000);
      if (ev.event === 'stopped') {
        return {
          success: true,
          outputPath: ev.output_path,
          width: ev.width,
          height: ev.height,
          durationMs: ev.duration_ms,
          frames: ev.frames,
        };
      }
      return { success: false, error: 'Unexpected response from native recorder' };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  }

  shutdown(): void {
    this.recordingActive = false;
    if (this.proc && !this.proc.killed) {
      try {
        this.proc.stdin.write(`${JSON.stringify({ cmd: 'quit' })}\n`);
      } catch {
        // ignore write error
      }
      setTimeout(() => {
        if (this.proc && !this.proc.killed) {
          this.proc.kill();
        }
      }, 500);
    }
  }
}

export const nativeRecorder = new NativeRecorderService();
