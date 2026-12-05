import { verifyFfmpegAvailable } from './audio/wavWriter.js';
import { loadConfig } from './config.js';
import { RecordingCoordinator } from './coordinator/recordingCoordinator.js';
import { DiscobsBot } from './discord/bot.js';
import { VoiceConnectionManager } from './discord/voiceRecorder.js';
import { ObsController } from './obs/obsController.js';
import { createLogger, setGlobalLogLevel } from './utils/logger.js';

const logger = createLogger('Main');

async function main(): Promise<void> {
  const config = loadConfig();
  setGlobalLogLevel(config.logLevel);

  logger.info('DiscobsRec を起動しています...');

  if (config.writerMode === 'ffmpeg') {
    const ffmpegVersion = await verifyFfmpegAvailable(config.ffmpegPath);
    logger.info(`FFmpeg を確認しました: ${ffmpegVersion}`);
  } else {
    logger.info('書き出しモード: native (Node.js標準WAVライター)');
  }

  const obs = new ObsController({
    url: config.obsWebsocketUrl,
    password: config.obsWebsocketPassword,
    reconnectIntervalMs: config.obsReconnectIntervalMs,
  });

  const voice = new VoiceConnectionManager();
  const coordinator = new RecordingCoordinator(obs, voice, config);
  const bot = new DiscobsBot({ config, voice, coordinator });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info(`終了シグナル (${signal}) を受信しました。安全にシャットダウンします...`);

    try {
      await coordinator.shutdown();
    } catch (err) {
      logger.error('録音セッションの安全停止中にエラーが発生しました', err);
    }

    try {
      await bot.stop();
    } catch (err) {
      logger.error('Discord Bot 停止中にエラーが発生しました', err);
    }

    try {
      await obs.disconnect();
    } catch (err) {
      logger.error('OBS 切断中にエラーが発生しました', err);
    }

    logger.info('シャットダウンが完了しました。');
  };

  process.once('SIGINT', () => {
    void shutdown('SIGINT').then(() => process.exit(0));
  });
  process.once('SIGTERM', () => {
    void shutdown('SIGTERM').then(() => process.exit(0));
  });
  process.on('unhandledRejection', (reason) => {
    logger.error('未処理の Promise 拒否を検知しました', reason);
  });
  process.on('uncaughtException', (error) => {
    logger.error('未捕捉の例外が発生しました', error);
    void shutdown('uncaughtException').finally(() => process.exit(1));
  });

  // OBS接続はOBS未起動時でも再接続ループを継続するためバックグラウンドで開始する
  void obs.connect();

  await bot.start();
}

main().catch((error) => {
  logger.error('起動に失敗しました', error);
  process.exit(1);
});
