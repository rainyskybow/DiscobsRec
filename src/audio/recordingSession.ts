import { copyFile, mkdir, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { WriterMode } from '../config.js';
import {
  assertPathInsideDirectory,
  buildUniqueTrackFilename,
  formatSessionTimestamp,
  resolveNonCollidingFilePath,
  sanitizeFilename,
} from '../utils/filename.js';
import { createLogger } from '../utils/logger.js';
import {
  defaultClock,
  type ClockProvider,
  type RecordingSessionResult,
  type TrackOutputInfo,
  type TrackUserInfo,
} from './types.js';
import { nsToSamples, UserAudioTrack } from './userAudioTrack.js';
import { FfmpegWavWriter, NativeWavWriter, type AudioTrackWriter } from './wavWriter.js';

const logger = createLogger('RecordingSession');

const DEFAULT_FLUSH_INTERVAL_MS = 200;

export interface RecordingSessionOptions {
  outputDir: string;
  initialUsers: TrackUserInfo[];
  writerMode: WriterMode;
  ffmpegPath?: string;
  createSessionSubfolder?: boolean;
  clock?: ClockProvider;
  flushIntervalMs?: number;
  jitterToleranceSamples?: number;
}

export interface StopSessionOptions {
  obsOutputPath?: string;
  matchObsFilename?: boolean;
  finalOutputDir?: string;
}

/**
 * クロスドライブ移動（EXDEV）に対応した安全なファイル移動ヘルパー。
 */
async function moveFileSafely(sourcePath: string, destinationPath: string): Promise<void> {
  if (path.resolve(sourcePath) === path.resolve(destinationPath)) {
    return;
  }
  try {
    await rename(sourcePath, destinationPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EXDEV') {
      await copyFile(sourcePath, destinationPath);
      await unlink(sourcePath);
      return;
    }
    throw err;
  }
}

/**
 * 1回の録画に対応する全ユーザー分のトラック生成・無音維持・確定保存を統括するセッション。
 */
export class RecordingSession {
  public readonly startedAt: Date;
  public readonly sessionDir: string;

  private readonly sessionPrefix: string;
  private readonly writerMode: WriterMode;
  private readonly ffmpegPath: string;
  private readonly clock: ClockProvider;
  private readonly sessionStartNs: bigint;
  private readonly jitterToleranceSamples?: number;
  private readonly flushIntervalMs: number;

  private readonly tracks = new Map<string, UserAudioTrack>();
  private readonly usedFilenames = new Set<string>();
  private readonly errors: string[] = [];

  private flushTimer: NodeJS.Timeout | null = null;
  private pausedTotalNs = 0n;
  private pauseStartedNs: bigint | null = null;
  private stopped = false;
  private stopPromise: Promise<RecordingSessionResult> | null = null;

  private constructor(options: RecordingSessionOptions, sessionDir: string, sessionPrefix: string) {
    this.startedAt = new Date();
    this.sessionDir = sessionDir;
    this.sessionPrefix = sessionPrefix;
    this.writerMode = options.writerMode;
    this.ffmpegPath = options.ffmpegPath ?? 'ffmpeg';
    this.clock = options.clock ?? defaultClock;
    this.sessionStartNs = this.clock();
    this.flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
    this.jitterToleranceSamples = options.jitterToleranceSamples;
  }

  /**
   * 出力ディレクトリを準備し、初期参加メンバー全員のトラックを同時開始したセッションを生成する。
   */
  public static async start(options: RecordingSessionOptions): Promise<RecordingSession> {
    const now = new Date();
    const timestampPrefix = formatSessionTimestamp(now);
    const resolvedBaseDir = path.resolve(options.outputDir);
    const sessionDir = options.createSessionSubfolder
      ? assertPathInsideDirectory(resolvedBaseDir, timestampPrefix)
      : resolvedBaseDir;

    await mkdir(sessionDir, { recursive: true });

    const session = new RecordingSession(options, sessionDir, timestampPrefix);

    // 録音開始と同時に、発話前であっても全参加メンバー分のトラックを生成する
    for (const user of options.initialUsers) {
      session.ensureTrack(user);
    }

    session.startFlushTimer();
    logger.info(
      `録音セッションを開始しました (出力先: ${sessionDir}, 初期トラック数: ${session.tracks.size})`,
    );

    return session;
  }

  private startFlushTimer(): void {
    if (this.flushIntervalMs <= 0) {
      return;
    }
    this.flushTimer = setInterval(() => {
      void this.flushAllTracks();
    }, this.flushIntervalMs);
  }

  private createWriter(filePath: string): AudioTrackWriter {
    if (this.writerMode === 'native') {
      return new NativeWavWriter(filePath);
    }
    return new FfmpegWavWriter(filePath, this.ffmpegPath);
  }

  /**
   * 指定ユーザーのトラックが未生成であれば、セッション開始時刻基準で新規作成する。
   */
  public ensureTrack(user: TrackUserInfo): UserAudioTrack {
    const existing = this.tracks.get(user.userId);
    if (existing) {
      return existing;
    }
    if (this.stopped) {
      throw new Error('終了済みのセッションに新規トラックを追加することはできません。');
    }

    const filename = buildUniqueTrackFilename(
      this.sessionPrefix,
      user.displayName,
      user.userId,
      this.usedFilenames,
    );
    const filePath = assertPathInsideDirectory(this.sessionDir, filename);
    const writer = this.createWriter(filePath);
    const track = new UserAudioTrack({
      user,
      writer,
      sessionStartNs: this.sessionStartNs,
      clock: this.clock,
      jitterToleranceSamples: this.jitterToleranceSamples,
    });

    this.tracks.set(user.userId, track);
    logger.debug(`トラックを作成しました: ${user.displayName} (${user.userId}) -> ${filePath}`);
    return track;
  }

  /**
   * 受信したPCM音声データを該当ユーザーのトラックへ書き込む。
   */
  public pushAudio(user: TrackUserInfo, pcm: Buffer): void {
    if (this.stopped) {
      return;
    }
    const track = this.ensureTrack(user);
    void track.appendPcm(pcm).catch((err) => {
      const msg = `トラック書き込み失敗 (${user.displayName}): ${(err as Error).message}`;
      this.errors.push(msg);
      logger.error(msg);
    });
  }

  /**
   * 全トラックの無音埋めを現在時刻付近まで進める。
   */
  public async flushAllTracks(): Promise<void> {
    if (this.stopped) {
      return;
    }
    const nowNs = this.clock();
    await Promise.all(
      Array.from(this.tracks.values()).map((track) =>
        track.flushSilenceUpTo(nowNs).catch((err) => {
          const msg = `無音フラッシュ失敗 (${track.user.displayName}): ${(err as Error).message}`;
          this.errors.push(msg);
          logger.error(msg);
        }),
      ),
    );
  }

  public isPaused(): boolean {
    return this.pauseStartedNs !== null;
  }

  public isStopped(): boolean {
    return this.stopped;
  }

  public getTrackCount(): number {
    return this.tracks.size;
  }

  public getElapsedMs(): number {
    const activeEnd = this.pauseStartedNs ?? this.clock();
    const elapsedNs = activeEnd - this.sessionStartNs - this.pausedTotalNs;
    if (elapsedNs <= 0n) {
      return 0;
    }
    return Number(elapsedNs / 1_000_000n);
  }

  /**
   * セッション全体を一時停止する。
   */
  public async pause(): Promise<void> {
    if (this.stopped || this.pauseStartedNs !== null) {
      return;
    }
    const nowNs = this.clock();
    this.pauseStartedNs = nowNs;
    await Promise.all(
      Array.from(this.tracks.values()).map((track) => track.pause(nowNs)),
    );
    logger.info('録音セッションを一時停止しました。');
  }

  /**
   * 一時停止していたセッションを再開する。
   */
  public async resume(): Promise<void> {
    if (this.stopped || this.pauseStartedNs === null) {
      return;
    }
    const nowNs = this.clock();
    const delta = nowNs - this.pauseStartedNs;
    if (delta > 0n) {
      this.pausedTotalNs += delta;
    }
    this.pauseStartedNs = null;
    await Promise.all(
      Array.from(this.tracks.values()).map((track) => track.resume(nowNs)),
    );
    logger.info('録音セッションを再開しました。');
  }

  /**
   * 全トラックを同一の総サンプル数で確定し、必要に応じてOBS録画名・出力先に合わせて移動・リネームする。
   */
  public stop(options: StopSessionOptions = {}): Promise<RecordingSessionResult> {
    if (this.stopPromise) {
      return this.stopPromise;
    }
    this.stopped = true;

    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }

    this.stopPromise = this.finalizeSession(options);
    return this.stopPromise;
  }

  private async finalizeSession(options: StopSessionOptions): Promise<RecordingSessionResult> {
    const endedAt = new Date();
    const endNs = this.pauseStartedNs ?? this.clock();
    const activeElapsedNs = endNs - this.sessionStartNs - this.pausedTotalNs;
    const elapsedTotalSamples = nsToSamples(activeElapsedNs > 0n ? activeElapsedNs : 0n);

    // 進行中の非同期書き込み完了を待ってから最大サンプル数を集計する
    await Promise.allSettled(
      Array.from(this.tracks.values()).map((track) => track.waitIdle()),
    );

    // どのトラックよりも短くならないよう最大書き込みサンプル数との大きい方を採用する
    let maxTrackSamples = 0;
    for (const track of this.tracks.values()) {
      if (track.getWrittenSamples() > maxTrackSamples) {
        maxTrackSamples = track.getWrittenSamples();
      }
    }
    const finalTotalSamples = Math.max(elapsedTotalSamples, maxTrackSamples);

    const settled = await Promise.allSettled(
      Array.from(this.tracks.values()).map((track) => track.finalize(finalTotalSamples)),
    );

    const completedTracks: TrackOutputInfo[] = [];
    for (const result of settled) {
      if (result.status === 'fulfilled') {
        completedTracks.push(result.value);
      } else {
        const msg = `トラック確定処理でエラーが発生しました: ${(result.reason as Error).message}`;
        this.errors.push(msg);
        logger.error(msg);
      }
    }

    const targetDir = options.finalOutputDir ? path.resolve(options.finalOutputDir) : this.sessionDir;
    const obsBasePrefix =
      options.matchObsFilename && options.obsOutputPath
        ? sanitizeFilename(path.parse(options.obsOutputPath).name, '')
        : '';

    const needsRenameOrMove =
      Boolean(obsBasePrefix) || path.resolve(targetDir) !== path.resolve(this.sessionDir);

    if (needsRenameOrMove && completedTracks.length > 0) {
      await mkdir(targetDir, { recursive: true });
      const usedFinalNames = new Set<string>();
      const prefix = obsBasePrefix || this.sessionPrefix;

      for (const trackInfo of completedTracks) {
        try {
          const filename = buildUniqueTrackFilename(
            prefix,
            trackInfo.displayName,
            trackInfo.userId,
            usedFinalNames,
          );
          const candidatePath = assertPathInsideDirectory(targetDir, filename);
          const nonCollidingPath = await resolveNonCollidingFilePath(candidatePath);
          await moveFileSafely(trackInfo.filePath, nonCollidingPath);
          trackInfo.filePath = nonCollidingPath;
        } catch (err) {
          const msg = `出力ファイルの移動・リネームに失敗しました (${trackInfo.filePath}): ${(err as Error).message}`;
          this.errors.push(msg);
          logger.error(msg);
        }
      }
    }

    const durationMs =
      activeElapsedNs > 0n ? Number(activeElapsedNs / 1_000_000n) : 0;

    logger.info(
      `録音セッションを終了しました (時間: ${(durationMs / 1000).toFixed(2)}秒, 出力トラック数: ${completedTracks.length})`,
    );

    return {
      startedAt: this.startedAt,
      endedAt,
      durationMs,
      totalSamples: finalTotalSamples,
      outputDir: targetDir,
      tracks: completedTracks,
      errors: [...this.errors],
    };
  }
}
