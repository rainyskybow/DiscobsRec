import { spawn, type ChildProcess } from 'node:child_process';
import { open, type FileHandle } from 'node:fs/promises';
import { AUDIO_BITS_PER_SAMPLE, AUDIO_CHANNELS, AUDIO_SAMPLE_RATE } from './types.js';
import { createLogger } from '../utils/logger.js';

const logger = createLogger('WavWriter');

const MAX_STDERR_BYTES = 4096;
const FFMPEG_CLOSE_TIMEOUT_MS = 10000;
const WAV_HEADER_SIZE = 44;
const MAX_RIFF_DATA_BYTES = 0xffffffff - 36;

export interface AudioTrackWriter {
  readonly filePath: string;
  write(pcm: Buffer): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
  getBytesWritten(): number;
}

/**
 * FFmpeg が指定パスで起動可能か検証し、バージョン文字列を返す。
 */
export function verifyFfmpegAvailable(ffmpegPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath, ['-version'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';

    proc.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < 1024) {
        stdout += chunk.toString('utf8');
      }
    });

    proc.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 1024) {
        stderr += chunk.toString('utf8');
      }
    });

    proc.once('error', (error) => {
      reject(
        new Error(
          `FFmpeg の起動に失敗しました (${ffmpegPath}): ${error.message}。FFmpeg をインストールするか FFMPEG_PATH を確認してください。`,
        ),
      );
    });

    proc.once('close', (code) => {
      if (code !== 0) {
        reject(new Error(`FFmpeg の確認が終了コード ${code} で失敗しました: ${stderr.trim()}`));
        return;
      }
      const firstLine = stdout.split(/\r?\n/)[0]?.trim() || 'ffmpeg';
      resolve(firstLine);
    });
  });
}

/**
 * FFmpeg プロセスへ生PCM（s16le / 48kHz / 2ch）をパイプして WAV ファイルを書き出すライター。
 */
export class FfmpegWavWriter implements AudioTrackWriter {
  public readonly filePath: string;
  private readonly process: ChildProcess;
  private readonly exitPromise: Promise<void>;
  private bytesWritten = 0;
  private closed = false;
  private aborted = false;
  private processError: Error | null = null;
  private stderrText = '';
  private closePromise: Promise<void> | null = null;

  constructor(filePath: string, ffmpegPath = 'ffmpeg') {
    this.filePath = filePath;

    const args = [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      's16le',
      '-ar',
      String(AUDIO_SAMPLE_RATE),
      '-ac',
      String(AUDIO_CHANNELS),
      '-i',
      'pipe:0',
      '-rf64',
      'auto',
      '-c:a',
      'pcm_s16le',
      '-y',
      filePath,
    ];

    this.process = spawn(ffmpegPath, args, {
      stdio: ['pipe', 'ignore', 'pipe'],
      shell: false,
      windowsHide: true,
    });

    this.process.stderr?.on('data', (chunk: Buffer) => {
      if (Buffer.byteLength(this.stderrText) < MAX_STDERR_BYTES) {
        this.stderrText += chunk.toString('utf8');
      }
    });

    this.process.stdin?.on('error', (err) => {
      // クローズ／中断時の EPIPE は想定内として扱う
      if (!this.closed && !this.aborted) {
        this.processError = new Error(`FFmpeg stdin 書き込みエラー: ${err.message}`);
      }
    });

    this.exitPromise = new Promise((resolve, reject) => {
      this.process.once('error', (err) => {
        const wrapped = new Error(`FFmpeg プロセスエラー (${ffmpegPath}): ${err.message}`);
        this.processError = wrapped;
        reject(wrapped);
      });

      this.process.once('close', (code, signal) => {
        if (this.aborted) {
          resolve();
          return;
        }
        if (this.processError) {
          reject(this.processError);
          return;
        }
        if (code === 0) {
          resolve();
        } else {
          const detail = this.stderrText.trim() || `signal=${signal ?? 'none'}`;
          const err = new Error(`FFmpeg が異常終了しました (code=${code}): ${detail}`);
          this.processError = err;
          reject(err);
        }
      });
    });

    // close() 呼び出し前に異常終了しても UnhandledPromiseRejection でプロセスが落ちないようにする
    this.exitPromise.catch(() => undefined);
  }

  public getBytesWritten(): number {
    return this.bytesWritten;
  }

  public async write(pcm: Buffer): Promise<void> {
    if (pcm.length === 0) {
      return;
    }
    if (this.closed || this.aborted) {
      throw new Error(`クローズ済みのライターには書き込めません: ${this.filePath}`);
    }
    if (this.processError) {
      throw this.processError;
    }

    const stdin = this.process.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) {
      throw new Error(`FFmpeg の標準入力が書き込み不可です: ${this.filePath}`);
    }

    const canContinue = stdin.write(pcm);
    this.bytesWritten += pcm.length;

    if (!canContinue) {
      await new Promise<void>((resolve, reject) => {
        const onDrain = (): void => {
          cleanup();
          resolve();
        };
        const onError = (err: Error): void => {
          cleanup();
          reject(err);
        };
        const onClose = (): void => {
          cleanup();
          resolve();
        };
        const cleanup = (): void => {
          stdin.off('drain', onDrain);
          stdin.off('error', onError);
          stdin.off('close', onClose);
        };

        stdin.once('drain', onDrain);
        stdin.once('error', onError);
        stdin.once('close', onClose);
      });
    }
  }

  public close(): Promise<void> {
    if (this.closePromise) {
      return this.closePromise;
    }
    this.closed = true;

    this.closePromise = (async () => {
      if (this.process.stdin && !this.process.stdin.destroyed) {
        this.process.stdin.end();
      }

      let timeoutId: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          this.exitPromise,
          new Promise<never>((_, reject) => {
            timeoutId = setTimeout(() => {
              this.process.kill('SIGKILL');
              reject(new Error(`FFmpeg の終了待機がタイムアウトしました: ${this.filePath}`));
            }, FFMPEG_CLOSE_TIMEOUT_MS);
          }),
        ]);
      } finally {
        if (timeoutId) {
          clearTimeout(timeoutId);
        }
      }
    })();

    return this.closePromise;
  }

  public async abort(): Promise<void> {
    if (this.aborted) {
      return;
    }
    this.aborted = true;
    this.closed = true;
    try {
      this.process.stdin?.destroy();
      if (this.process.exitCode === null) {
        this.process.kill('SIGTERM');
      }
      await this.exitPromise.catch((err) => {
        logger.debug('FFmpeg 中断時の終了エラーを無視しました', err);
      });
    } catch (err) {
      logger.debug('FFmpeg 中断処理中に例外が発生しました', err);
    }
  }
}

/**
 * 外部バイナリに依存せず Node.js のみで RIFF/WAVE ファイルを書き出すネイティブライター。
 */
export class NativeWavWriter implements AudioTrackWriter {
  public readonly filePath: string;
  private handle: FileHandle | null = null;
  private opChain: Promise<void>;
  private bytesWritten = 0;
  private closed = false;

  constructor(filePath: string) {
    this.filePath = filePath;
    this.opChain = this.initializeHeader();
    this.opChain.catch(() => undefined);
  }

  private async initializeHeader(): Promise<void> {
    this.handle = await open(this.filePath, 'w+');
    const header = buildWavHeader(0);
    await this.handle.write(header, 0, header.length, 0);
  }

  public getBytesWritten(): number {
    return this.bytesWritten;
  }

  public write(pcm: Buffer): Promise<void> {
    if (pcm.length === 0) {
      return Promise.resolve();
    }
    if (this.closed) {
      return Promise.reject(new Error(`クローズ済みのライターには書き込めません: ${this.filePath}`));
    }

    const copy = Buffer.from(pcm);
    this.opChain = this.opChain.then(async () => {
      if (!this.handle) {
        throw new Error(`ファイルハンドルが開かれていません: ${this.filePath}`);
      }
      const offset = WAV_HEADER_SIZE + this.bytesWritten;
      await this.handle.write(copy, 0, copy.length, offset);
      this.bytesWritten += copy.length;
    });

    return this.opChain;
  }

  public close(): Promise<void> {
    if (this.closed) {
      return this.opChain;
    }
    this.closed = true;

    this.opChain = this.opChain.then(async () => {
      if (!this.handle) {
        return;
      }
      try {
        const clampedSize = Math.min(this.bytesWritten, MAX_RIFF_DATA_BYTES);
        const header = buildWavHeader(clampedSize);
        await this.handle.write(header, 0, header.length, 0);
      } finally {
        await this.handle.close();
        this.handle = null;
      }
    });

    return this.opChain;
  }

  public async abort(): Promise<void> {
    this.closed = true;
    await this.opChain.catch(() => undefined);
    if (this.handle) {
      await this.handle.close().catch(() => undefined);
      this.handle = null;
    }
  }
}

/**
 * 44バイトの標準 PCM RIFF/WAVE ヘッダを生成する。
 */
export function buildWavHeader(dataBytes: number): Buffer {
  const header = Buffer.alloc(WAV_HEADER_SIZE);
  const byteRate = AUDIO_SAMPLE_RATE * AUDIO_CHANNELS * (AUDIO_BITS_PER_SAMPLE / 8);
  const blockAlign = AUDIO_CHANNELS * (AUDIO_BITS_PER_SAMPLE / 8);

  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE((36 + dataBytes) >>> 0, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16); // PCM チャンクサイズ
  header.writeUInt16LE(1, 20); // オーディオフォーマット: 1 = 非圧縮リニアPCM
  header.writeUInt16LE(AUDIO_CHANNELS, 22);
  header.writeUInt32LE(AUDIO_SAMPLE_RATE, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(AUDIO_BITS_PER_SAMPLE, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataBytes >>> 0, 40);

  return header;
}
