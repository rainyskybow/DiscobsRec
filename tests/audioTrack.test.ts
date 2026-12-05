import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RecordingSession } from '../src/audio/recordingSession.js';
import { AUDIO_SAMPLE_RATE, BYTES_PER_SAMPLE_FRAME } from '../src/audio/types.js';
import { UserAudioTrack } from '../src/audio/userAudioTrack.js';
import { NativeWavWriter } from '../src/audio/wavWriter.js';

const MS_TO_NS = 1_000_000n;

function createVirtualClock(initialNs = 1_000_000_000_000n) {
  let currentNs = initialNs;
  return {
    now: () => currentNs,
    advanceMs: (ms: number) => {
      currentNs += BigInt(ms) * MS_TO_NS;
      return currentNs;
    },
    setMsFromStart: (startNs: bigint, ms: number) => {
      currentNs = startNs + BigInt(ms) * MS_TO_NS;
      return currentNs;
    },
  };
}

function makeTonePcm(samples: number, value = 0x3a): Buffer {
  return Buffer.alloc(samples * BYTES_PER_SAMPLE_FRAME, value);
}

describe('UserAudioTrack & RecordingSession (無音埋め・同期検証)', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('完全無音ユーザーのトラックが総サンプル数分の 0x00 PCMで満たされること', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'discobsrec-silence-'));
    tempDirs.push(dir);
    const wavPath = path.join(dir, 'silent.wav');

    const clock = createVirtualClock();
    const startNs = clock.now();
    const track = new UserAudioTrack({
      user: { userId: 'u1', displayName: 'SilentUser' },
      writer: new NativeWavWriter(wavPath),
      sessionStartNs: startNs,
      clock: clock.now,
    });

    clock.advanceMs(500);
    await track.flushSilenceUpTo(clock.now());
    clock.advanceMs(500); // 合計 1000ms = 48000サンプル

    const info = await track.finalize(AUDIO_SAMPLE_RATE);
    expect(info.writtenSamples).toBe(48000);
    expect(info.bytesWritten).toBe(48000 * BYTES_PER_SAMPLE_FRAME);

    const wav = await readFile(wavPath);
    const pcm = wav.subarray(44);
    expect(pcm.length).toBe(48000 * BYTES_PER_SAMPLE_FRAME);
    expect(pcm.every((byte) => byte === 0)).toBe(true);
  });

  it('断続発話ユーザーの先頭無音・発話区間・中間無音・末尾無音が正確なバイト位置に配置されること', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'discobsrec-burst-'));
    tempDirs.push(dir);
    const wavPath = path.join(dir, 'speaker.wav');

    const clock = createVirtualClock();
    const startNs = clock.now();
    const track = new UserAudioTrack({
      user: { userId: 'u2', displayName: 'Speaker' },
      writer: new NativeWavWriter(wavPath),
      sessionStartNs: startNs,
      clock: clock.now,
    });

    // 0ms..500ms: 無音 -> 500ms..600ms (100ms = 4800サンプル) 発話完了時刻=600ms
    clock.setMsFromStart(startNs, 600);
    const voiceA = makeTonePcm(4800, 0x55);
    await track.appendPcm(voiceA, clock.now());

    // 600ms..1200ms: 無音 -> 1200ms..1300ms (100ms = 4800サンプル) 発話完了時刻=1300ms
    clock.setMsFromStart(startNs, 1300);
    const voiceB = makeTonePcm(4800, 0x77);
    await track.appendPcm(voiceB, clock.now());

    // 1500ms (= 72000サンプル) で終了
    const info = await track.finalize(72000);
    expect(info.writtenSamples).toBe(72000);

    const wav = await readFile(wavPath);
    const pcm = wav.subarray(44);
    const s = BYTES_PER_SAMPLE_FRAME;

    // 0..24000サンプル (0..500ms) は無音
    expect(pcm.subarray(0, 24000 * s).every((b) => b === 0)).toBe(true);
    // 24000..28800サンプル (500..600ms) は voiceA
    expect(pcm.subarray(24000 * s, 28800 * s).equals(voiceA)).toBe(true);
    // 28800..57600サンプル (600..1200ms) は無音
    expect(pcm.subarray(28800 * s, 57600 * s).every((b) => b === 0)).toBe(true);
    // 57600..62400サンプル (1200..1300ms) は voiceB
    expect(pcm.subarray(57600 * s, 62400 * s).equals(voiceB)).toBe(true);
    // 62400..72000サンプル (1300..1500ms) は末尾無音
    expect(pcm.subarray(62400 * s, 72000 * s).every((b) => b === 0)).toBe(true);
  });

  it('±20ms程度のUDP到着ジッターでは無音挿入が発生せず連続発話が途切れないこと', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'discobsrec-jitter-'));
    tempDirs.push(dir);
    const wavPath = path.join(dir, 'jitter.wav');

    const clock = createVirtualClock();
    const startNs = clock.now();
    const track = new UserAudioTrack({
      user: { userId: 'u3', displayName: 'JitterUser' },
      writer: new NativeWavWriter(wavPath),
      sessionStartNs: startNs,
      clock: clock.now,
    });

    // 20msパケット (960サンプル) を 20ms 到着し、次はジッターで +20ms 遅れて 60ms 時点で到着
    const pkt1 = makeTonePcm(960, 0x21);
    const pkt2 = makeTonePcm(960, 0x22);
    await track.appendPcm(pkt1, startNs + 20n * MS_TO_NS);
    await track.appendPcm(pkt2, startNs + 60n * MS_TO_NS); // gap = 960サンプル (20ms < 許容50ms)

    const info = await track.finalize(1920);
    expect(info.writtenSamples).toBe(1920);

    const wav = await readFile(wavPath);
    const pcm = wav.subarray(44);
    expect(pcm.subarray(0, pkt1.length).equals(pkt1)).toBe(true);
    expect(pcm.subarray(pkt1.length, pkt1.length + pkt2.length).equals(pkt2)).toBe(true);
  });

  it('一時停止と再開の間の経過時間が録画サンプル数から正しく除外されること', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'discobsrec-pause-'));
    tempDirs.push(dir);

    const clock = createVirtualClock();
    const session = await RecordingSession.start({
      outputDir: dir,
      initialUsers: [{ userId: 'u1', displayName: 'Alice' }],
      writerMode: 'native',
      clock: clock.now,
      flushIntervalMs: 0,
    });

    // 0..500ms 録音
    clock.advanceMs(500);
    await session.pause();

    // 5000ms 一時停止（この間は無音も音声も伸びない）
    clock.advanceMs(5000);
    await session.resume();

    // 再開後 500ms 録音 -> 合計有効録音時間は 1000ms = 48000サンプル
    clock.advanceMs(500);
    const result = await session.stop();

    expect(result.durationMs).toBe(1000);
    expect(result.totalSamples).toBe(48000);
    expect(result.tracks[0]?.writtenSamples).toBe(48000);
  });

  it('3名同時セッション（無音・断続発話・途中参加）で全WAVファイルサイズが1バイトの誤差もなく一致すること', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'discobsrec-multi-'));
    tempDirs.push(dir);
    const obsDir = path.join(dir, 'obs_out');

    const clock = createVirtualClock();
    const session = await RecordingSession.start({
      outputDir: dir,
      initialUsers: [
        { userId: '1001', displayName: '無音太郎' },
        { userId: '1002', displayName: '発話花子' },
      ],
      writerMode: 'native',
      clock: clock.now,
      flushIntervalMs: 0,
    });

    // 300ms時点で 発話花子 が 100ms 発話
    clock.advanceMs(300);
    session.pushAudio({ userId: '1002', displayName: '発話花子' }, makeTonePcm(4800, 0x44));
    await session.flushAllTracks();

    // 1000ms時点で 途中参加次郎 が入室して 100ms 発話
    clock.advanceMs(700);
    session.pushAudio({ userId: '1003', displayName: '途中参加次郎' }, makeTonePcm(4800, 0x66));

    // 1500ms時点で停止、OBS録画名に合わせて移動・リネーム
    clock.advanceMs(500);
    const obsVideoPath = path.join(obsDir, '2026-12-05 20-00-00.mkv');
    const result = await session.stop({
      obsOutputPath: obsVideoPath,
      matchObsFilename: true,
      finalOutputDir: obsDir,
    });

    expect(result.errors).toEqual([]);
    expect(result.tracks).toHaveLength(3);
    expect(result.totalSamples).toBe(72000); // 1500ms * 48 = 72000

    const sizes = await Promise.all(
      result.tracks.map(async (track) => {
        const st = await stat(track.filePath);
        return st.size;
      }),
    );

    const expectedFileSize = 44 + 72000 * BYTES_PER_SAMPLE_FRAME;
    expect(sizes).toEqual([expectedFileSize, expectedFileSize, expectedFileSize]);

    const fileNames = result.tracks.map((t) => path.basename(t.filePath)).sort();
    expect(fileNames).toEqual([
      '2026-12-05 20-00-00_無音太郎.wav',
      '2026-12-05 20-00-00_発話花子.wav',
      '2026-12-05 20-00-00_途中参加次郎.wav',
    ]);

    // 途中参加次郎の先頭900ms (43200サンプル) はすべて 0x00 の無音であること
    const lateTrack = result.tracks.find((t) => t.userId === '1003');
    expect(lateTrack).toBeDefined();
    const lateWav = await readFile(lateTrack!.filePath);
    const latePcm = lateWav.subarray(44);
    expect(latePcm.subarray(0, 43200 * BYTES_PER_SAMPLE_FRAME).every((b) => b === 0)).toBe(true);
    expect(
      latePcm
        .subarray(43200 * BYTES_PER_SAMPLE_FRAME, 48000 * BYTES_PER_SAMPLE_FRAME)
        .every((b) => b === 0x66),
    ).toBe(true);
  });
});
