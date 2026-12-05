import { EventEmitter } from 'node:events';
import OBSWebSocket from 'obs-websocket-js';
import { createLogger } from '../utils/logger.js';

const logger = createLogger('ObsController');

const MAX_RECONNECT_INTERVAL_MS = 30000;

export interface ObsRecordStatus {
  outputActive: boolean;
  outputPaused: boolean;
  outputTimecode: string;
  outputDuration: number;
  outputBytes: number;
}

export interface ObsStopRecordResult {
  outputPath?: string;
}

export interface ObsRecordStoppedEvent {
  outputPath?: string;
}

export interface ObsControllerEvents {
  connected: [];
  disconnected: [];
  recordStarted: [];
  recordStopped: [event: ObsRecordStoppedEvent];
  recordPaused: [];
  recordResumed: [];
}

export interface IObsController {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  isConnected(): boolean;
  getRecordDirectory(): Promise<string>;
  getRecordStatus(): Promise<ObsRecordStatus>;
  startRecord(): Promise<void>;
  stopRecord(): Promise<ObsStopRecordResult>;
  on<K extends keyof ObsControllerEvents>(
    event: K,
    listener: (...args: ObsControllerEvents[K]) => void,
  ): this;
  off<K extends keyof ObsControllerEvents>(
    event: K,
    listener: (...args: ObsControllerEvents[K]) => void,
  ): this;
  once<K extends keyof ObsControllerEvents>(
    event: K,
    listener: (...args: ObsControllerEvents[K]) => void,
  ): this;
}

export interface ObsControllerOptions {
  url: string;
  password?: string;
  reconnectIntervalMs?: number;
}

/**
 * OBS WebSocket v5 との接続管理・録画状態監視・録画操作を行うコントローラー。
 */
export class ObsController extends EventEmitter implements IObsController {
  private readonly obs = new OBSWebSocket();
  private readonly url: string;
  private readonly password?: string;
  private readonly baseReconnectMs: number;

  private connected = false;
  private connecting = false;
  private disposed = false;
  private reconnectAttempts = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;

  constructor(options: ObsControllerOptions) {
    super();
    this.url = options.url;
    this.password = options.password;
    this.baseReconnectMs = options.reconnectIntervalMs ?? 5000;
    this.registerListeners();
  }

  private registerListeners(): void {
    this.obs.on('ConnectionClosed', (error) => {
      const wasConnected = this.connected;
      this.connected = false;
      if (wasConnected) {
        logger.warn(`OBS WebSocket 接続が切断されました: ${error?.message ?? '理由不明'}`);
        this.emit('disconnected');
      }
      if (!this.disposed) {
        this.scheduleReconnect();
      }
    });

    this.obs.on('ConnectionError', (error) => {
      logger.warn(`OBS WebSocket 接続エラー: ${error.message}`);
    });

    this.obs.on('RecordStateChanged', (data) => {
      logger.debug(
        `OBS録画状態変更: state=${data.outputState}, active=${String(data.outputActive)}`,
      );

      switch (data.outputState) {
        case 'OBS_WEBSOCKET_OUTPUT_STARTED':
          this.emit('recordStarted');
          break;
        case 'OBS_WEBSOCKET_OUTPUT_STOPPED':
          this.emit('recordStopped', { outputPath: data.outputPath || undefined });
          break;
        case 'OBS_WEBSOCKET_OUTPUT_PAUSED':
          this.emit('recordPaused');
          break;
        case 'OBS_WEBSOCKET_OUTPUT_RESUMED':
          this.emit('recordResumed');
          break;
        default:
          break;
      }
    });
  }

  public isConnected(): boolean {
    return this.connected;
  }

  public async connect(): Promise<void> {
    if (this.disposed || this.connected || this.connecting) {
      return;
    }

    this.clearReconnectTimer();
    this.connecting = true;

    try {
      await this.obs.connect(this.url, this.password);
      this.connected = true;
      this.reconnectAttempts = 0;
      logger.info(`OBS WebSocket に接続しました (${this.url})`);
      this.emit('connected');
    } catch (error) {
      this.connected = false;
      const msg = error instanceof Error ? error.message : String(error);
      logger.warn(`OBS WebSocket への接続に失敗しました (${this.url}): ${msg}`);
      if (!this.disposed) {
        this.scheduleReconnect();
      }
    } finally {
      this.connecting = false;
    }
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectTimer || this.connected || this.connecting) {
      return;
    }

    const backoff = Math.min(
      this.baseReconnectMs * Math.pow(2, Math.min(this.reconnectAttempts, 4)),
      MAX_RECONNECT_INTERVAL_MS,
    );
    this.reconnectAttempts += 1;

    logger.debug(`${backoff}ms 後に OBS WebSocket へ再接続を試みます (試行回数: ${this.reconnectAttempts})`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, backoff);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  public async disconnect(): Promise<void> {
    this.disposed = true;
    this.clearReconnectTimer();
    if (this.connected) {
      this.connected = false;
      await this.obs.disconnect().catch((err) => {
        logger.debug('OBS 切断処理中のエラーを無視しました', err);
      });
      this.emit('disconnected');
    }
    this.obs.removeAllListeners();
  }

  private ensureConnected(): void {
    if (!this.connected) {
      throw new Error('OBS WebSocket に接続されていません。');
    }
  }

  public async getRecordDirectory(): Promise<string> {
    this.ensureConnected();
    const res = await this.obs.call('GetRecordDirectory');
    return res.recordDirectory;
  }

  public async getRecordStatus(): Promise<ObsRecordStatus> {
    this.ensureConnected();
    const res = await this.obs.call('GetRecordStatus');
    return {
      outputActive: res.outputActive,
      outputPaused: res.outputPaused,
      outputTimecode: res.outputTimecode,
      outputDuration: res.outputDuration,
      outputBytes: res.outputBytes,
    };
  }

  public async startRecord(): Promise<void> {
    this.ensureConnected();
    await this.obs.call('StartRecord');
  }

  public async stopRecord(): Promise<ObsStopRecordResult> {
    this.ensureConnected();
    const res = await this.obs.call('StopRecord');
    return {
      outputPath: res.outputPath || undefined,
    };
  }
}
