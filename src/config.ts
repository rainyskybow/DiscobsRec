import { config as loadDotenv } from 'dotenv';
import { z } from 'zod';
import type { LogLevel } from './utils/logger.js';

export type WriterMode = 'ffmpeg' | 'native';

export interface AppConfig {
  discordToken: string;
  discordClientId: string;
  discordGuildId?: string;
  obsWebsocketUrl: string;
  obsWebsocketPassword?: string;
  obsReconnectIntervalMs: number;
  outputDir?: string;
  matchObsFilename: boolean;
  createSessionSubfolder: boolean;
  writerMode: WriterMode;
  ffmpegPath: string;
  allowStandaloneRecording: boolean;
  autoJoinUserId?: string;
  autoJoinChannelId?: string;
  autoLeaveOnEmpty: boolean;
  allowedUserIds: string[];
  logLevel: LogLevel;
}

const optionalTrimmedString = z
  .string()
  .optional()
  .transform((value) => {
    const trimmed = value?.trim();
    return trimmed && trimmed.length > 0 ? trimmed : undefined;
  });

function parseBooleanEnv(defaultValue: boolean) {
  return z
    .string()
    .optional()
    .transform((value, ctx) => {
      if (value === undefined || value.trim() === '') {
        return defaultValue;
      }
      const normalized = value.trim().toLowerCase();
      if (normalized === 'true' || normalized === '1' || normalized === 'yes') {
        return true;
      }
      if (normalized === 'false' || normalized === '0' || normalized === 'no') {
        return false;
      }
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'true または false を指定してください。',
      });
      return z.NEVER;
    });
}

const envSchema = z.object({
  DISCORD_TOKEN: z
    .string({ required_error: 'DISCORD_TOKEN は必須です。' })
    .trim()
    .min(1, 'DISCORD_TOKEN は空にできません。'),
  DISCORD_CLIENT_ID: z
    .string({ required_error: 'DISCORD_CLIENT_ID は必須です。' })
    .trim()
    .min(1, 'DISCORD_CLIENT_ID は空にできません。'),
  DISCORD_GUILD_ID: optionalTrimmedString,
  OBS_WEBSOCKET_URL: z
    .string()
    .optional()
    .transform((value) => (value && value.trim().length > 0 ? value.trim() : 'ws://127.0.0.1:4455'))
    .refine(
      (value) => {
        try {
          const parsed = new URL(value);
          return parsed.protocol === 'ws:' || parsed.protocol === 'wss:';
        } catch {
          return false;
        }
      },
      { message: 'OBS_WEBSOCKET_URL は ws:// または wss:// で始まる有効なURLを指定してください。' },
    ),
  OBS_WEBSOCKET_PASSWORD: optionalTrimmedString,
  OBS_RECONNECT_INTERVAL_MS: z
    .string()
    .optional()
    .transform((value, ctx) => {
      if (value === undefined || value.trim() === '') {
        return 5000;
      }
      const num = Number(value.trim());
      if (!Number.isInteger(num) || num < 500 || num > 300000) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'OBS_RECONNECT_INTERVAL_MS は 500 以上 300000 以下の整数で指定してください。',
        });
        return z.NEVER;
      }
      return num;
    }),
  OUTPUT_DIR: optionalTrimmedString,
  MATCH_OBS_FILENAME: parseBooleanEnv(true),
  CREATE_SESSION_SUBFOLDER: parseBooleanEnv(false),
  WRITER_MODE: z
    .string()
    .optional()
    .transform((value) => (value && value.trim().length > 0 ? value.trim().toLowerCase() : 'ffmpeg'))
    .pipe(
      z.enum(['ffmpeg', 'native'], {
        errorMap: () => ({ message: 'WRITER_MODE は ffmpeg または native を指定してください。' }),
      }),
    ),
  FFMPEG_PATH: z
    .string()
    .optional()
    .transform((value) => (value && value.trim().length > 0 ? value.trim() : 'ffmpeg')),
  ALLOW_STANDALONE_RECORDING: parseBooleanEnv(false),
  AUTO_JOIN_USER_ID: optionalTrimmedString,
  AUTO_JOIN_CHANNEL_ID: optionalTrimmedString,
  AUTO_LEAVE_ON_EMPTY: parseBooleanEnv(true),
  ALLOWED_USER_IDS: z
    .string()
    .optional()
    .transform((value) => {
      if (!value || value.trim() === '') {
        return [];
      }
      return value
        .split(',')
        .map((id) => id.trim())
        .filter((id) => id.length > 0);
    }),
  LOG_LEVEL: z
    .string()
    .optional()
    .transform((value) => (value && value.trim().length > 0 ? value.trim().toLowerCase() : 'info'))
    .pipe(
      z.enum(['debug', 'info', 'warn', 'error'], {
        errorMap: () => ({ message: 'LOG_LEVEL は debug / info / warn / error のいずれかを指定してください。' }),
      }),
    ),
});

/**
 * 環境変数を検証してアプリケーション設定オブジェクトを返す。
 * テスト時は任意の env オブジェクトを直接注入できる。
 */
export function loadConfig(env?: NodeJS.ProcessEnv): AppConfig {
  if (!env) {
    loadDotenv();
  }
  const source = env ?? process.env;
  const parsed = envSchema.safeParse(source);

  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `- ${issue.path.join('.') || '環境変数'}: ${issue.message}`)
      .join('\n');
    throw new Error(`設定の読み込みに失敗しました。環境変数を確認してください:\n${details}`);
  }

  const data = parsed.data;
  return {
    discordToken: data.DISCORD_TOKEN,
    discordClientId: data.DISCORD_CLIENT_ID,
    discordGuildId: data.DISCORD_GUILD_ID,
    obsWebsocketUrl: data.OBS_WEBSOCKET_URL,
    obsWebsocketPassword: data.OBS_WEBSOCKET_PASSWORD,
    obsReconnectIntervalMs: data.OBS_RECONNECT_INTERVAL_MS,
    outputDir: data.OUTPUT_DIR,
    matchObsFilename: data.MATCH_OBS_FILENAME,
    createSessionSubfolder: data.CREATE_SESSION_SUBFOLDER,
    writerMode: data.WRITER_MODE,
    ffmpegPath: data.FFMPEG_PATH,
    allowStandaloneRecording: data.ALLOW_STANDALONE_RECORDING,
    autoJoinUserId: data.AUTO_JOIN_USER_ID,
    autoJoinChannelId: data.AUTO_JOIN_CHANNEL_ID,
    autoLeaveOnEmpty: data.AUTO_LEAVE_ON_EMPTY,
    allowedUserIds: data.ALLOWED_USER_IDS,
    logLevel: data.LOG_LEVEL,
  };
}
