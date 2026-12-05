export const AUDIO_SAMPLE_RATE = 48000;
export const AUDIO_CHANNELS = 2;
export const AUDIO_BITS_PER_SAMPLE = 16;
export const BYTES_PER_SAMPLE_FRAME = (AUDIO_CHANNELS * AUDIO_BITS_PER_SAMPLE) / 8; // 4 bytes
export const BYTES_PER_SECOND = AUDIO_SAMPLE_RATE * BYTES_PER_SAMPLE_FRAME; // 192,000 bytes/sec

/**
 * 決定論的テストを可能にするナノ秒精度クロック関数
 */
export type ClockProvider = () => bigint;

export const defaultClock: ClockProvider = () => process.hrtime.bigint();

/**
 * 録音トラックに対応するDiscordユーザー情報
 */
export interface TrackUserInfo {
  userId: string;
  displayName: string;
}

/**
 * 完了した個別トラックの出力情報
 */
export interface TrackOutputInfo {
  userId: string;
  displayName: string;
  filePath: string;
  writtenSamples: number;
  bytesWritten: number;
}

/**
 * 録音セッション完了時のサマリー情報
 */
export interface RecordingSessionResult {
  startedAt: Date;
  endedAt: Date;
  durationMs: number;
  totalSamples: number;
  outputDir: string;
  tracks: TrackOutputInfo[];
  errors: string[];
}
