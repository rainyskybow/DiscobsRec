import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AUDIO_BITS_PER_SAMPLE,
  AUDIO_CHANNELS,
  AUDIO_SAMPLE_RATE,
  BYTES_PER_SAMPLE_FRAME,
} from '../src/audio/types.js';
import {
  FfmpegWavWriter,
  NativeWavWriter,
  verifyFfmpegAvailable,
} from '../src/audio/wavWriter.js';

function parseWavHeader(buf: Buffer) {
  return {
    riff: buf.toString('ascii', 0, 4),
    riffSize: buf.readUInt32LE(4),
    wave: buf.toString('ascii', 8, 12),
    fmt: buf.toString('ascii', 12, 16),
    fmtSize: buf.readUInt32LE(16),
    audioFormat: buf.readUInt16LE(20),
    channels: buf.readUInt16LE(22),
    sampleRate: buf.readUInt32LE(24),
    byteRate: buf.readUInt32LE(28),
    blockAlign: buf.readUInt16LE(32),
    bitsPerSample: buf.readUInt16LE(34),
    dataTag: buf.toString('ascii', 36, 40),
    dataSize: buf.readUInt32LE(40),
  };
}

describe('WAV writers', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('NativeWavWriter が正しい44バイトRIFF/WAVEヘッダとPCMデータを書き出すこと', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'discobsrec-native-'));
    tempDirs.push(dir);
    const wavPath = path.join(dir, 'native_test.wav');

    const writer = new NativeWavWriter(wavPath);
    const pcm1 = Buffer.alloc(4800 * BYTES_PER_SAMPLE_FRAME, 0x11);
    const pcm2 = Buffer.alloc(2400 * BYTES_PER_SAMPLE_FRAME, 0x22);

    await writer.write(pcm1);
    await writer.write(pcm2);
    await writer.close();

    const expectedDataBytes = pcm1.length + pcm2.length;
    expect(writer.getBytesWritten()).toBe(expectedDataBytes);

    const fileBuf = await readFile(wavPath);
    expect(fileBuf.length).toBe(44 + expectedDataBytes);

    const header = parseWavHeader(fileBuf);
    expect(header.riff).toBe('RIFF');
    expect(header.riffSize).toBe(36 + expectedDataBytes);
    expect(header.wave).toBe('WAVE');
    expect(header.fmt).toBe('fmt ');
    expect(header.audioFormat).toBe(1);
    expect(header.channels).toBe(AUDIO_CHANNELS);
    expect(header.sampleRate).toBe(AUDIO_SAMPLE_RATE);
    expect(header.bitsPerSample).toBe(AUDIO_BITS_PER_SAMPLE);
    expect(header.dataTag).toBe('data');
    expect(header.dataSize).toBe(expectedDataBytes);

    expect(fileBuf.subarray(44, 44 + pcm1.length).equals(pcm1)).toBe(true);
    expect(fileBuf.subarray(44 + pcm1.length).equals(pcm2)).toBe(true);
  });

  it('FfmpegWavWriter が実FFmpegプロセス経由で正しいWAVファイルを生成できること', async () => {
    const version = await verifyFfmpegAvailable('ffmpeg');
    expect(version.toLowerCase()).toContain('ffmpeg');

    const dir = await mkdtemp(path.join(os.tmpdir(), 'discobsrec-ffmpeg-'));
    tempDirs.push(dir);
    const wavPath = path.join(dir, 'ffmpeg_test.wav');

    const writer = new FfmpegWavWriter(wavPath, 'ffmpeg');
    // 0.5秒分（24000サンプル）の波形を生成
    const pcm = Buffer.alloc(24000 * BYTES_PER_SAMPLE_FRAME);
    for (let i = 0; i < 24000; i += 1) {
      const sample = Math.round(Math.sin((i / 48000) * 440 * 2 * Math.PI) * 10000);
      pcm.writeInt16LE(sample, i * 4);
      pcm.writeInt16LE(sample, i * 4 + 2);
    }

    await writer.write(pcm);
    await writer.close();

    const info = await stat(wavPath);
    expect(info.size).toBeGreaterThanOrEqual(44 + pcm.length);

    const fileBuf = await readFile(wavPath);
    // FFmpeg が LIST チャンク等を挿入する場合があるため data チャンクを検索して確認
    const dataOffset = fileBuf.indexOf(Buffer.from('data', 'ascii'), 12);
    expect(dataOffset).toBeGreaterThanOrEqual(36);
    const dataSize = fileBuf.readUInt32LE(dataOffset + 4);
    expect(dataSize).toBe(pcm.length);
    const audioPayload = fileBuf.subarray(dataOffset + 8, dataOffset + 8 + dataSize);
    expect(audioPayload.equals(pcm)).toBe(true);
  });

  it('存在しないFFmpegパスを指定した場合に適切なエラーを返すこと', async () => {
    await expect(verifyFfmpegAvailable('nonexistent_ffmpeg_binary_xyz')).rejects.toThrow(
      /FFmpeg の起動に失敗しました/,
    );

    const dir = await mkdtemp(path.join(os.tmpdir(), 'discobsrec-ffmpeg-err-'));
    tempDirs.push(dir);
    const writer = new FfmpegWavWriter(path.join(dir, 'fail.wav'), 'nonexistent_ffmpeg_binary_xyz');
    await expect(writer.close()).rejects.toThrow(/FFmpeg プロセスエラー/);
  });
});
