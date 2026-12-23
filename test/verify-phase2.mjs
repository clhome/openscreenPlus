import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const binName = process.platform === 'win32' ? 'openscreen-recorder.exe' : 'openscreen-recorder';
const binPath = path.resolve('native/recorder/target/release', binName);

async function run() {
  const stat = await fs.stat(binPath);
  console.log(`[INFO] Native recorder binary: ${binPath} (${(stat.size / 1024 / 1024).toFixed(2)} MB)`);

  const child = spawn(binPath, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const rl = readline.createInterface({ input: child.stdout });

  const events = [];
  let resolver = null;

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const ev = JSON.parse(trimmed);
    if (resolver) {
      const fn = resolver;
      resolver = null;
      fn(ev);
    } else {
      events.push(ev);
    }
  });

  child.stderr.on('data', (d) => {
    const msg = d.toString().trim();
    if (msg) console.log('[STDERR]', msg);
  });

  const nextEvent = (timeoutMs = 10000) => {
    if (events.length > 0) return Promise.resolve(events.shift());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timeout waiting for native recorder event')), timeoutMs);
      resolver = (ev) => {
        clearTimeout(timer);
        resolve(ev);
      };
    });
  };

  const send = (cmd) => {
    child.stdin.write(`${JSON.stringify(cmd)}\n`);
  };

  // 1. Ready
  const ready = await nextEvent();
  assert.equal(ready.event, 'ready');
  console.log(`[PASS] 1. Ready event received (platform=${ready.platform})`);

  // 2. Ping
  send({ cmd: 'ping' });
  const pong = await nextEvent();
  assert.equal(pong.event, 'pong');
  assert.ok(Array.isArray(pong.capabilities) && pong.capabilities.includes('wgc'));
  console.log(`[PASS] 2. Pong capabilities: ${pong.capabilities.join(', ')}`);

  // 3. List Monitors
  send({ cmd: 'list_monitors' });
  const monitorsEv = await nextEvent();
  assert.equal(monitorsEv.event, 'monitors');
  assert.ok(monitorsEv.monitors.length >= 1, 'At least 1 monitor should be detected');
  const primary = monitorsEv.monitors[0];
  console.log(`[PASS] 3. Detected ${monitorsEv.monitors.length} monitor(s), primary=${primary.width}x${primary.height}@${primary.refresh_rate}Hz (${primary.name})`);

  // 4. Real Hardware Recording Test (2s + pause/resume)
  const testOut = path.join(os.tmpdir(), `openscreen_native_e2e_${Date.now()}.mp4`);
  send({
    cmd: 'start',
    output_path: testOut,
    source_id: 'screen:0:0',
    monitor_index: primary.index,
    fps: 60,
    audio_mode: 'none',
    codec: 'h264',
    capture_cursor: true,
  });
  const started = await nextEvent();
  assert.equal(started.event, 'started', `Expected started, got ${JSON.stringify(started)}`);
  console.log(`[PASS] 4. Recording started: ${started.width}x${started.height} @ ${started.fps}fps, bitrate=${(started.bitrate / 1e6).toFixed(0)}Mbps`);

  await new Promise((r) => setTimeout(r, 1200));

  send({ cmd: 'pause' });
  const paused = await nextEvent();
  assert.equal(paused.event, 'paused');
  await new Promise((r) => setTimeout(r, 400));

  send({ cmd: 'resume' });
  const resumed = await nextEvent();
  assert.equal(resumed.event, 'resumed');
  await new Promise((r) => setTimeout(r, 1000));

  send({ cmd: 'stop' });
  const stopped = await nextEvent(15000);
  assert.equal(stopped.event, 'stopped', `Expected stopped, got ${JSON.stringify(stopped)}`);
  console.log(`[PASS] 5. Recording stopped: duration=${stopped.duration_ms}ms, frames=${stopped.frames}`);

  // 5. Verify MP4 file integrity
  const mp4Stat = await fs.stat(testOut);
  assert.ok(mp4Stat.size > 4096, `MP4 file too small: ${mp4Stat.size} bytes`);
  const header = Buffer.alloc(16);
  const fh = await fs.open(testOut, 'r');
  await fh.read(header, 0, 16, 0);
  await fh.close();
  assert.equal(header.subarray(4, 8).toString('ascii'), 'ftyp', 'Valid MP4 must start with ftyp box');
  console.log(`[PASS] 6. Valid MP4 written directly to disk (${(mp4Stat.size / 1024).toFixed(1)} KB, ftyp verified)`);

  await fs.unlink(testOut);
  send({ cmd: 'quit' });
  await new Promise((r) => child.once('exit', r));
  console.log('=== Phase 2 原生硬件录屏端到端测试全部通过 ===');
}

run().catch((err) => {
  console.error('[FAIL]', err);
  process.exit(1);
});
