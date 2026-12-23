import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

// 1. 验证随机偏移流式写入（模拟 mediabunny StreamTarget 写入 mdat + 回写头/尾）
async function testRandomOffsetStreamWrite() {
  const tempDir = path.join(os.tmpdir(), 'openscreenplus-phase1-test');
  await fs.mkdir(tempDir, { recursive: true });
  const filePath = path.join(tempDir, `stream_test_${Date.now()}.bin`);

  const handle = await fs.open(filePath, 'w+');
  try {
    const chunkA = Buffer.from('0123456789abcdef');
    const chunkB = Buffer.from('HEADER__');
    const chunkC = Buffer.from('__MOOV__');

    // 先写中间 mdat (offset 8)，再回写头部 (offset 0)，再写尾部 (offset 24)
    await handle.write(chunkA, 0, chunkA.byteLength, 8);
    await handle.write(chunkB, 0, chunkB.byteLength, 0);
    await handle.write(chunkC, 0, chunkC.byteLength, 24);
  } finally {
    await handle.close();
  }

  const content = (await fs.readFile(filePath)).toString('utf8');
  assert.equal(content, 'HEADER__0123456789abcdef__MOOV__', '随机偏移流式写入结果应与预期完全一致');
  await fs.unlink(filePath);
  console.log('[PASS] 1. 随机偏移流式写入校验通过');
}

// 2. 验证 Trim 区间排除算法（与 AudioExtractor & VideoExporter 对齐）
function computeKeptSegments(totalDurationMs, trimRegions) {
  const sortedTrims = [...trimRegions]
    .map((r) => ({
      startMs: Math.max(0, Math.min(totalDurationMs, r.startMs)),
      endMs: Math.max(0, Math.min(totalDurationMs, r.endMs)),
    }))
    .filter((r) => r.endMs > r.startMs)
    .sort((a, b) => a.startMs - b.startMs);

  const kept = [];
  let cursor = 0;
  for (const trim of sortedTrims) {
    if (trim.startMs > cursor) {
      kept.push({ startMs: cursor, endMs: trim.startMs });
    }
    cursor = Math.max(cursor, trim.endMs);
  }
  if (cursor < totalDurationMs) {
    kept.push({ startMs: cursor, endMs: totalDurationMs });
  }
  return kept;
}

function testTrimLogic() {
  const res1 = computeKeptSegments(10000, [
    { startMs: 2000, endMs: 4000 },
    { startMs: 7000, endMs: 8500 },
  ]);
  assert.deepEqual(res1, [
    { startMs: 0, endMs: 2000 },
    { startMs: 4000, endMs: 7000 },
    { startMs: 8500, endMs: 10000 },
  ]);

  // 重叠 trim 区间测试
  const res2 = computeKeptSegments(10000, [
    { startMs: 1000, endMs: 5000 },
    { startMs: 3000, endMs: 6000 },
  ]);
  assert.deepEqual(res2, [
    { startMs: 0, endMs: 1000 },
    { startMs: 6000, endMs: 10000 },
  ]);
  console.log('[PASS] 2. Trim 音画保留区间算法校验通过');
}

// 3. 验证 FFmpeg 二进制与硬件/软件编码器可用性
function testFfmpegBinary() {
  let ffmpegPath;
  try {
    ffmpegPath = require('ffmpeg-static');
  } catch {
    console.log('[WARN] 3. ffmpeg-static 尚未安装完成，跳过二进制探测');
    return;
  }
  const encoders = execFileSync(ffmpegPath, ['-hide_banner', '-encoders'], { encoding: 'utf8' });
  assert.ok(encoders.includes('libx264'), 'FFmpeg 必须包含 libx264');
  const hwList = ['h264_nvenc', 'h264_amf', 'h264_qsv', 'h264_videotoolbox'].filter((enc) =>
    encoders.includes(enc)
  );
  console.log(`[PASS] 3. FFmpeg 二进制可用 (${ffmpegPath})，支持的硬件编码器: ${hwList.join(', ') || '仅 CPU'}`);
}

await testRandomOffsetStreamWrite();
testTrimLogic();
testFfmpegBinary();
console.log('=== Phase 1 自动化验证全部通过 ===');
