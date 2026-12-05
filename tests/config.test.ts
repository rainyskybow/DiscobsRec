import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

describe('loadConfig', () => {
  const validBaseEnv: NodeJS.ProcessEnv = {
    DISCORD_TOKEN: 'dummy_token_value',
    DISCORD_CLIENT_ID: '123456789012345678',
  };

  it('必須環境変数のみ指定した場合に既定値で読み込めること', () => {
    const config = loadConfig(validBaseEnv);

    expect(config.discordToken).toBe('dummy_token_value');
    expect(config.discordClientId).toBe('123456789012345678');
    expect(config.discordGuildId).toBeUndefined();
    expect(config.obsWebsocketUrl).toBe('ws://127.0.0.1:4455');
    expect(config.obsWebsocketPassword).toBeUndefined();
    expect(config.obsReconnectIntervalMs).toBe(5000);
    expect(config.outputDir).toBeUndefined();
    expect(config.matchObsFilename).toBe(true);
    expect(config.createSessionSubfolder).toBe(false);
    expect(config.writerMode).toBe('ffmpeg');
    expect(config.ffmpegPath).toBe('ffmpeg');
    expect(config.allowStandaloneRecording).toBe(false);
    expect(config.autoLeaveOnEmpty).toBe(true);
    expect(config.allowedUserIds).toEqual([]);
    expect(config.logLevel).toBe('info');
  });

  it('すべての任意設定を明示的に指定した場合に正しくパースされること', () => {
    const config = loadConfig({
      ...validBaseEnv,
      DISCORD_GUILD_ID: '999888777',
      OBS_WEBSOCKET_URL: 'wss://localhost:4456',
      OBS_WEBSOCKET_PASSWORD: 'secret_password',
      OBS_RECONNECT_INTERVAL_MS: '10000',
      OUTPUT_DIR: 'C:/Recordings',
      MATCH_OBS_FILENAME: 'false',
      CREATE_SESSION_SUBFOLDER: 'true',
      WRITER_MODE: 'native',
      FFMPEG_PATH: 'C:/ffmpeg/bin/ffmpeg.exe',
      ALLOW_STANDALONE_RECORDING: '1',
      AUTO_JOIN_USER_ID: '111222',
      AUTO_JOIN_CHANNEL_ID: '333444',
      AUTO_LEAVE_ON_EMPTY: 'no',
      ALLOWED_USER_IDS: '100, 200, , 300',
      LOG_LEVEL: 'debug',
    });

    expect(config.discordGuildId).toBe('999888777');
    expect(config.obsWebsocketUrl).toBe('wss://localhost:4456');
    expect(config.obsWebsocketPassword).toBe('secret_password');
    expect(config.obsReconnectIntervalMs).toBe(10000);
    expect(config.outputDir).toBe('C:/Recordings');
    expect(config.matchObsFilename).toBe(false);
    expect(config.createSessionSubfolder).toBe(true);
    expect(config.writerMode).toBe('native');
    expect(config.ffmpegPath).toBe('C:/ffmpeg/bin/ffmpeg.exe');
    expect(config.allowStandaloneRecording).toBe(true);
    expect(config.autoJoinUserId).toBe('111222');
    expect(config.autoJoinChannelId).toBe('333444');
    expect(config.autoLeaveOnEmpty).toBe(false);
    expect(config.allowedUserIds).toEqual(['100', '200', '300']);
    expect(config.logLevel).toBe('debug');
  });

  it('DISCORD_TOKEN が欠落している場合にエラーを送出すること', () => {
    expect(() =>
      loadConfig({
        DISCORD_CLIENT_ID: '123456',
      }),
    ).toThrow(/DISCORD_TOKEN/);
  });

  it('不正な OBS_WEBSOCKET_URL を拒否すること', () => {
    expect(() =>
      loadConfig({
        ...validBaseEnv,
        OBS_WEBSOCKET_URL: 'http://127.0.0.1:4455',
      }),
    ).toThrow(/OBS_WEBSOCKET_URL/);
  });

  it('不正な WRITER_MODE や LOG_LEVEL を拒否し、エラー文に秘密情報を含めないこと', () => {
    const secretToken = 'super_secret_bot_token_12345';
    let caughtMessage = '';
    try {
      loadConfig({
        DISCORD_TOKEN: secretToken,
        DISCORD_CLIENT_ID: '123456',
        WRITER_MODE: 'invalid_mode',
      });
    } catch (error) {
      caughtMessage = error instanceof Error ? error.message : String(error);
    }

    expect(caughtMessage).toMatch(/WRITER_MODE/);
    expect(caughtMessage).not.toContain(secretToken);
  });

  it('範囲外の OBS_RECONNECT_INTERVAL_MS を拒否すること', () => {
    expect(() =>
      loadConfig({
        ...validBaseEnv,
        OBS_RECONNECT_INTERVAL_MS: '100',
      }),
    ).toThrow(/OBS_RECONNECT_INTERVAL_MS/);
  });
});
