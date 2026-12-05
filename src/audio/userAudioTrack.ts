import {
  AUDIO_SAMPLE_RATE,
  BYTES_PER_SAMPLE_FRAME,
  BYTES_PER_SECOND,
  defaultClock,
  type ClockProvider,
  type TrackOutputInfo,
  type TrackUserInfo,
} from './types.js';
import type { AudioTrackWriter } from './wavWriter.js';

/**
 * 1秒分（48kHz / 2ch / 16bit = 192,000バイト）の共有無音PCMバッファ（すべて 0x00）。
 * メモリ割り当てを抑えるため全トラックで再利用する。
 */
const SILENCE_ONE_SECOND_BUFFER = Buffer.alloc(BYTES_PER_SECOND);

/**
 * UDPパケット到着ジッターの許容サンプル数（既定: 2400サンプル = 50ms）。
 * この範囲内のギャップは連続発話とみなし無音を挿入しない。
 */
export const DEFAULT_JITTER_TOLERANCE_SAMPLES = 2400;

/**
 * 定期無音埋め時に現在時刻より手前に残す猶予（既定: 4800サンプル = 100ms）。
 */
export const DEFAULT_LOOKBEHIND_SAMPLES = 4800;

export interface UserAudioTrackOptions {
  user: TrackUserInfo;
  writer: AudioTrackWriter;
  sessionStartNs: bigint;
  clock?: ClockProvider;
  jitterToleranceSamples?: number;
}

/**
 * ナノ秒の経過時間から 48kHz のサンプルフレーム数を算出する。
 */
export function nsToSamples(elapsedNs: bigint): number {
  if (elapsedNs <= 0n) {
    return 0;
  }
  const samplesBigInt = (elapsedNs * BigInt(AUDIO_SAMPLE_RATE)) / 1_000_000_000n;
  return Number(samplesBigInt);
}

/**
 * 1人のユーザーに対応する個別音声トラック。
 * 録音開始時刻を 0秒 として、無音区間を 0x00 のPCMデータで埋めることで動画との同期ズレを防止する。
 */
export class UserAudioTrack {
  public readonly user: TrackUserInfo;
  public readonly writer: AudioTrackWriter;

  private readonly sessionStartNs: bigint;
  private readonly clock: ClockProvider;
  private readonly jitterToleranceSamples: number;

  private writtenSamples = 0;
  private pausedTotalNs = 0n;
  private pauseStartedNs: bigint | null = null;
  private finalized = false;

  /**
   * 定期無音埋め・音声パケット書き込み・一時停止・確定処理を厳密に直列化するチェーン。
   */
  private opChain: Promise<void> = Promise.resolve();

  constructor(options: UserAudioTrackOptions) {
    this.user = options.user;
    this.writer = options.writer;
    this.sessionStartNs = options.sessionStartNs;
    this.clock = options.clock ?? defaultClock;
    this.jitterToleranceSamples =
      options.jitterToleranceSamples ?? DEFAULT_JITTER_TOLERANCE_SAMPLES;
  }

  public getWrittenSamples(): number {
    return this.writtenSamples;
  }

  public waitIdle(): Promise<void> {
    return this.opChain;
  }

  public isFinalized(): boolean {
    return this.finalized;
  }

  private getEffectiveElapsedNs(nowNs: bigint): bigint {
    const activeEnd = this.pauseStartedNs ?? nowNs;
    const rawElapsed = activeEnd - this.sessionStartNs - this.pausedTotalNs;
    return rawElapsed > 0n ? rawElapsed : 0n;
  }

  private async writeSilenceSamples(sampleCount: number): Promise<void> {
    let remaining = sampleCount;
    while (remaining > 0) {
      const chunkSamples = Math.min(remaining, AUDIO_SAMPLE_RATE);
      const byteLength = chunkSamples * BYTES_PER_SAMPLE_FRAME;
      await this.writer.write(SILENCE_ONE_SECOND_BUFFER.subarray(0, byteLength));
      this.writtenSamples += chunkSamples;
      remaining -= chunkSamples;
    }
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const resultPromise = this.opChain.then(task);
    this.opChain = resultPromise.then(
      () => undefined,
      () => undefined,
    );
    return resultPromise;
  }

  /**
   * 受信したデコード済みPCMデータを書き込む。
   * 前回の書き込み終端との間に許容値を超える空白があれば、先に 0x00 の無音PCMで埋める。
   */
  public appendPcm(pcm: Buffer, capturedAtNs?: bigint): Promise<void> {
    const nowNs = capturedAtNs ?? this.clock();
    const alignedLength = pcm.length - (pcm.length % BYTES_PER_SAMPLE_FRAME);
    if (alignedLength <= 0) {
      return Promise.resolve();
    }
    const alignedPcm =
      alignedLength === pcm.length ? Buffer.from(pcm) : Buffer.from(pcm.subarray(0, alignedLength));

    return this.enqueue(async () => {
      if (this.finalized || this.pauseStartedNs !== null) {
        return;
      }

      const elapsedNs = this.getEffectiveElapsedNs(nowNs);
      const expectedEndSample = nsToSamples(elapsedNs);
      const chunkSamples = alignedPcm.length / BYTES_PER_SAMPLE_FRAME;
      const packetStartSample = Math.max(0, expectedEndSample - chunkSamples);
      const gap = packetStartSample - this.writtenSamples;

      if (gap > this.jitterToleranceSamples) {
        await this.writeSilenceSamples(gap);
      }

      await this.writer.write(alignedPcm);
      this.writtenSamples += chunkSamples;
    });
  }

  /**
   * 指定時刻（既定は現在時刻から100ms手前）までの不足分を無音データで埋める。
   */
  public flushSilenceUpTo(
    capturedAtNs?: bigint,
    lookbehindSamples = DEFAULT_LOOKBEHIND_SAMPLES,
  ): Promise<void> {
    const nowNs = capturedAtNs ?? this.clock();

    return this.enqueue(async () => {
      if (this.finalized || this.pauseStartedNs !== null) {
        return;
      }

      const elapsedNs = this.getEffectiveElapsedNs(nowNs);
      const expectedSample = nsToSamples(elapsedNs);
      const targetSample = Math.max(0, expectedSample - lookbehindSamples);
      const gap = targetSample - this.writtenSamples;

      if (gap > 0) {
        await this.writeSilenceSamples(gap);
      }
    });
  }

  /**
   * 録音を一時停止する（OBSの一時停止イベントと同期）。
   */
  public pause(capturedAtNs?: bigint): Promise<void> {
    const nowNs = capturedAtNs ?? this.clock();

    return this.enqueue(async () => {
      if (this.finalized || this.pauseStartedNs !== null) {
        return;
      }

      const elapsedNs = this.getEffectiveElapsedNs(nowNs);
      const targetSample = nsToSamples(elapsedNs);
      const gap = targetSample - this.writtenSamples;
      if (gap > 0) {
        await this.writeSilenceSamples(gap);
      }
      this.pauseStartedNs = nowNs;
    });
  }

  /**
   * 一時停止されていた録音を再開する。停止中の経過時間は累積経過から除外する。
   */
  public resume(capturedAtNs?: bigint): Promise<void> {
    const nowNs = capturedAtNs ?? this.clock();

    return this.enqueue(async () => {
      if (this.finalized || this.pauseStartedNs === null) {
        return;
      }

      const pausedDelta = nowNs - this.pauseStartedNs;
      if (pausedDelta > 0n) {
        this.pausedTotalNs += pausedDelta;
      }
      this.pauseStartedNs = null;
    });
  }

  /**
   * セッション終了時の総サンプル数に合わせて末尾を無音で埋め、ファイルを確定する。
   */
  public finalize(finalTotalSamples: number): Promise<TrackOutputInfo> {
    return this.enqueue(async () => {
      if (this.finalized) {
        return {
          userId: this.user.userId,
          displayName: this.user.displayName,
          filePath: this.writer.filePath,
          writtenSamples: this.writtenSamples,
          bytesWritten: this.writer.getBytesWritten(),
        };
      }

      this.finalized = true;
      this.pauseStartedNs = null;

      const missingSamples = finalTotalSamples - this.writtenSamples;
      if (missingSamples > 0) {
        await this.writeSilenceSamples(missingSamples);
      }

      await this.writer.close();

      return {
        userId: this.user.userId,
        displayName: this.user.displayName,
        filePath: this.writer.filePath,
        writtenSamples: this.writtenSamples,
        bytesWritten: this.writer.getBytesWritten(),
      };
    });
  }

  /**
   * 異常中断時にライターを即時破棄する。
   */
  public abort(): Promise<void> {
    return this.enqueue(async () => {
      this.finalized = true;
      await this.writer.abort();
    });
  }
}
