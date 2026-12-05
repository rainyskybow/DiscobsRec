import path from 'node:path';
import { RecordingSession } from '../audio/recordingSession.js';
import type { RecordingSessionResult, TrackUserInfo } from '../audio/types.js';
import type { AppConfig } from '../config.js';
import type { ConnectedChannelInfo, IVoiceRecorder } from '../discord/voiceRecorder.js';
import type { IObsController, ObsRecordStoppedEvent } from '../obs/obsController.js';
import { createLogger } from '../utils/logger.js';

const logger = createLogger('Coordinator');

const OBS_START_WAIT_TIMEOUT_MS = 5000;
const OBS_STOP_WAIT_TIMEOUT_MS = 10000;
const FALLBACK_RECORDINGS_DIR = './recordings';

export type CoordinatorState = 'idle' | 'starting' | 'recording' | 'paused' | 'stopping';

export interface CoordinatorStatus {
  state: CoordinatorState;
  obsConnected: boolean;
  voiceConnected: boolean;
  voiceChannel: ConnectedChannelInfo | null;
  memberCount: number;
  trackCount: number;
  elapsedMs: number;
  standaloneMode: boolean;
  outputDir?: string;
}

export type CoordinatorConfig = Pick<
  AppConfig,
  | 'outputDir'
  | 'matchObsFilename'
  | 'createSessionSubfolder'
  | 'writerMode'
  | 'ffmpegPath'
  | 'allowStandaloneRecording'
>;

/**
 * OBS WebSocket の録画状態と Discord ボイスチャンネルの個別録音を同期・一元管理するコーディネーター。
 */
export class RecordingCoordinator {
  private readonly obs: IObsController;
  private readonly voice: IVoiceRecorder;
  private readonly config: CoordinatorConfig;

  private state: CoordinatorState = 'idle';
  private standaloneMode = false;
  private session: RecordingSession | null = null;
  private startPromise: Promise<void> | null = null;
  private stopPromise: Promise<RecordingSessionResult | null> | null = null;

  private pendingObsStartWaiter: {
    resolve: () => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  } | null = null;

  private pendingObsStopWaiter: {
    resolve: (res: RecordingSessionResult) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  } | null = null;

  private readonly onObsRecordStarted = (): void => {
    void this.handleObsRecordStarted();
  };

  private readonly onObsRecordStopped = (event: ObsRecordStoppedEvent): void => {
    void this.handleObsRecordStopped(event);
  };

  private readonly onObsRecordPaused = (): void => {
    void this.handleObsRecordPaused();
  };

  private readonly onObsRecordResumed = (): void => {
    void this.handleObsRecordResumed();
  };

  constructor(obs: IObsController, voice: IVoiceRecorder, config: CoordinatorConfig) {
    this.obs = obs;
    this.voice = voice;
    this.config = config;

    this.obs.on('recordStarted', this.onObsRecordStarted);
    this.obs.on('recordStopped', this.onObsRecordStopped);
    this.obs.on('recordPaused', this.onObsRecordPaused);
    this.obs.on('recordResumed', this.onObsRecordResumed);
  }

  public getState(): CoordinatorState {
    return this.state;
  }

  public isRecordingOrPaused(): boolean {
    return (
      this.state === 'starting' ||
      this.state === 'recording' ||
      this.state === 'paused' ||
      this.state === 'stopping'
    );
  }

  public async getStatus(): Promise<CoordinatorStatus> {
    const channelInfo = this.voice.getConnectedChannelInfo();
    const members = this.voice.getCurrentMembers();
    const obsConnected = this.obs.isConnected();

    let resolvedDir = this.session?.sessionDir;
    if (!resolvedDir) {
      resolvedDir = await this.resolveInitialOutputDir(false);
    }

    return {
      state: this.state,
      obsConnected,
      voiceConnected: this.voice.isConnected(),
      voiceChannel: channelInfo,
      memberCount: members.length,
      trackCount: this.session?.getTrackCount() ?? 0,
      elapsedMs: this.session?.getElapsedMs() ?? 0,
      standaloneMode: this.standaloneMode,
      outputDir: resolvedDir,
    };
  }

  private async resolveInitialOutputDir(logOnFallback = true): Promise<string> {
    if (this.config.outputDir) {
      return path.resolve(this.config.outputDir);
    }
    if (this.obs.isConnected()) {
      try {
        const obsDir = await this.obs.getRecordDirectory();
        if (obsDir) {
          return path.resolve(obsDir);
        }
      } catch (err) {
        if (logOnFallback) {
          logger.warn(
            `OBS 録画フォルダの取得に失敗したため既定フォルダを使用します: ${(err as Error).message}`,
          );
        }
      }
    }
    return path.resolve(FALLBACK_RECORDINGS_DIR);
  }

  private async beginSession(standalone: boolean): Promise<void> {
    if (this.state !== 'idle') {
      return;
    }

    this.state = 'starting';
    this.standaloneMode = standalone;

    const startTask = (async () => {
      try {
        const outputDir = await this.resolveInitialOutputDir(true);
        const initialUsers = this.voice.getCurrentMembers();

        const session = await RecordingSession.start({
          outputDir,
          initialUsers,
          writerMode: this.config.writerMode,
          ffmpegPath: this.config.ffmpegPath,
          createSessionSubfolder: this.config.createSessionSubfolder,
        });

        this.session = session;
        this.voice.startReceiving(
          (user: TrackUserInfo, pcm: Buffer) => {
            session.pushAudio(user, pcm);
          },
          (user: TrackUserInfo) => {
            if (!session.isStopped()) {
              session.ensureTrack(user);
            }
          },
        );

        this.state = 'recording';
      } catch (err) {
        this.state = 'idle';
        this.session = null;
        this.standaloneMode = false;
        this.voice.stopReceiving();
        throw err;
      }
    })();

    this.startPromise = startTask;
    try {
      await startTask;
    } finally {
      if (this.startPromise === startTask) {
        this.startPromise = null;
      }
    }
  }

  private async finishSession(obsOutputPath?: string): Promise<RecordingSessionResult | null> {
    if (this.stopPromise) {
      return this.stopPromise;
    }

    const stopTask = (async (): Promise<RecordingSessionResult | null> => {
      if (this.startPromise) {
        await this.startPromise.catch(() => undefined);
      }

      const activeSession = this.session;
      if (!activeSession) {
        this.state = 'idle';
        this.standaloneMode = false;
        return null;
      }

      this.state = 'stopping';
      this.voice.stopReceiving();

      try {
        const finalOutputDir =
          !this.config.outputDir && !this.config.createSessionSubfolder && obsOutputPath
            ? path.dirname(obsOutputPath)
            : undefined;

        const result = await activeSession.stop({
          obsOutputPath,
          matchObsFilename: this.config.matchObsFilename,
          finalOutputDir,
        });

        return result;
      } finally {
        this.session = null;
        this.state = 'idle';
        this.standaloneMode = false;
      }
    })();

    this.stopPromise = stopTask;
    try {
      return await stopTask;
    } finally {
      if (this.stopPromise === stopTask) {
        this.stopPromise = null;
      }
    }
  }

  private async handleObsRecordStarted(): Promise<void> {
    if (this.state !== 'idle') {
      if (this.pendingObsStartWaiter) {
        const waiter = this.pendingObsStartWaiter;
        this.pendingObsStartWaiter = null;
        clearTimeout(waiter.timer);
        waiter.resolve();
      }
      return;
    }

    if (!this.voice.isConnected()) {
      logger.info('OBSの録画開始を検知しましたが、BotがVC未接続のため個別録音をスキップしました。');
      if (this.pendingObsStartWaiter) {
        const waiter = this.pendingObsStartWaiter;
        this.pendingObsStartWaiter = null;
        clearTimeout(waiter.timer);
        waiter.reject(new Error('Botがボイスチャンネルに接続していません。'));
      }
      return;
    }

    try {
      await this.beginSession(false);
      if (this.pendingObsStartWaiter) {
        const waiter = this.pendingObsStartWaiter;
        this.pendingObsStartWaiter = null;
        clearTimeout(waiter.timer);
        waiter.resolve();
      }
    } catch (err) {
      logger.error('OBS連動録音の開始に失敗しました', err);
      if (this.pendingObsStartWaiter) {
        const waiter = this.pendingObsStartWaiter;
        this.pendingObsStartWaiter = null;
        clearTimeout(waiter.timer);
        waiter.reject(err instanceof Error ? err : new Error(String(err)));
      }
    }
  }

  private async handleObsRecordStopped(event: ObsRecordStoppedEvent): Promise<void> {
    if (this.state === 'idle' && !this.startPromise) {
      return;
    }

    try {
      const result = await this.finishSession(event.outputPath);
      if (this.pendingObsStopWaiter) {
        const waiter = this.pendingObsStopWaiter;
        this.pendingObsStopWaiter = null;
        clearTimeout(waiter.timer);
        if (result) {
          waiter.resolve(result);
        } else {
          waiter.reject(new Error('録音セッションの結果を取得できませんでした。'));
        }
      }
    } catch (err) {
      logger.error('OBS連動録音の停止処理でエラーが発生しました', err);
      if (this.pendingObsStopWaiter) {
        const waiter = this.pendingObsStopWaiter;
        this.pendingObsStopWaiter = null;
        clearTimeout(waiter.timer);
        waiter.reject(err instanceof Error ? err : new Error(String(err)));
      }
    }
  }

  private async handleObsRecordPaused(): Promise<void> {
    if (this.state !== 'recording' || !this.session) {
      return;
    }
    this.state = 'paused';
    await this.session.pause();
  }

  private async handleObsRecordResumed(): Promise<void> {
    if (this.state !== 'paused' || !this.session) {
      return;
    }
    this.state = 'recording';
    await this.session.resume();
  }

  /**
   * Discord `/rec start` からの録音開始要求を処理する。
   */
  public async startFromDiscord(): Promise<{ standalone: boolean; outputDir: string }> {
    if (!this.voice.isConnected()) {
      throw new Error('Botがボイスチャンネルに接続していません。先に /join でVCに呼び出してください。');
    }
    if (this.state !== 'idle') {
      throw new Error('すでに録音を実行中です。');
    }

    if (this.obs.isConnected()) {
      const status = await this.obs.getRecordStatus();
      if (status.outputActive) {
        await this.beginSession(false);
        return {
          standalone: false,
          outputDir: this.session?.sessionDir ?? (await this.resolveInitialOutputDir(false)),
        };
      }

      const waitPromise = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          if (this.pendingObsStartWaiter?.timer === timer) {
            this.pendingObsStartWaiter = null;
          }
          reject(new Error('OBS の録画開始イベント待機がタイムアウトしました。'));
        }, OBS_START_WAIT_TIMEOUT_MS);

        this.pendingObsStartWaiter = { resolve, reject, timer };
      });

      try {
        await this.obs.startRecord();
        await waitPromise;
      } catch (err) {
        if (this.pendingObsStartWaiter) {
          clearTimeout(this.pendingObsStartWaiter.timer);
          this.pendingObsStartWaiter = null;
        }
        throw err;
      }

      return {
        standalone: false,
        outputDir: this.session?.sessionDir ?? (await this.resolveInitialOutputDir(false)),
      };
    }

    if (!this.config.allowStandaloneRecording) {
      throw new Error(
        'OBS WebSocket に接続されていないため録画を開始できません。OBSを起動してWebSocket設定を確認してください。',
      );
    }

    await this.beginSession(true);
    return {
      standalone: true,
      outputDir: this.session?.sessionDir ?? (await this.resolveInitialOutputDir(false)),
    };
  }

  /**
   * Discord `/rec stop` からの録音停止要求を処理する。
   */
  public async stopFromDiscord(): Promise<RecordingSessionResult> {
    if (this.state !== 'recording' && this.state !== 'paused') {
      throw new Error('現在録音は行われていません。');
    }

    if (!this.standaloneMode && this.obs.isConnected()) {
      const waitPromise = new Promise<RecordingSessionResult>((resolve, reject) => {
        const timer = setTimeout(() => {
          if (this.pendingObsStopWaiter?.timer === timer) {
            this.pendingObsStopWaiter = null;
          }
          reject(new Error('OBS の録画停止イベント待機がタイムアウトしました。'));
        }, OBS_STOP_WAIT_TIMEOUT_MS);

        this.pendingObsStopWaiter = { resolve, reject, timer };
      });

      try {
        const stopRes = await this.obs.stopRecord();
        try {
          return await waitPromise;
        } catch (waitErr) {
          // RecordStateChanged を受け取れなかった場合でも録音データは必ず確定保存する
          logger.warn(
            `OBS停止イベントの待機に失敗したためフォールバック停止を実行します: ${(waitErr as Error).message}`,
          );
          const fallback = await this.finishSession(stopRes.outputPath);
          if (!fallback) {
            throw waitErr;
          }
          return fallback;
        }
      } catch (err) {
        if (this.pendingObsStopWaiter) {
          clearTimeout(this.pendingObsStopWaiter.timer);
          this.pendingObsStopWaiter = null;
        }
        // OBS側の StopRecord 自体が失敗した場合もローカル音声トラックは確実に保存する
        const fallback = await this.finishSession(undefined);
        if (fallback) {
          logger.warn(
            `OBS録画停止の呼び出しに失敗しましたが、ローカル音声トラックは保存しました: ${(err as Error).message}`,
          );
          return fallback;
        }
        throw err;
      }
    }

    const result = await this.finishSession(undefined);
    if (!result) {
      throw new Error('録音セッションの停止処理に失敗しました。');
    }
    return result;
  }

  /**
   * 終了時に進行中の録音があれば確実に確定・保存してからイベントリスナーを解除する。
   */
  public async shutdown(): Promise<RecordingSessionResult | null> {
    if (this.pendingObsStartWaiter) {
      clearTimeout(this.pendingObsStartWaiter.timer);
      this.pendingObsStartWaiter.reject(new Error('シャットダウンのため開始待機を中断しました。'));
      this.pendingObsStartWaiter = null;
    }
    if (this.pendingObsStopWaiter) {
      clearTimeout(this.pendingObsStopWaiter.timer);
      this.pendingObsStopWaiter.reject(new Error('シャットダウンのため停止待機を中断しました。'));
      this.pendingObsStopWaiter = null;
    }

    let finalResult: RecordingSessionResult | null = null;
    if (this.isRecordingOrPaused()) {
      logger.info('シャットダウン前に進行中の録音セッションを安全に確定・保存します。');
      finalResult = await this.finishSession(undefined);
    }

    this.obs.off('recordStarted', this.onObsRecordStarted);
    this.obs.off('recordStopped', this.onObsRecordStopped);
    this.obs.off('recordPaused', this.onObsRecordPaused);
    this.obs.off('recordResumed', this.onObsRecordResumed);

    return finalResult;
  }
}
