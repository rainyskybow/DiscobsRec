export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LOG_LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

let globalLogLevel: LogLevel = 'info';

/**
 * ロガー全体の最小出力レベルを設定する。
 */
export function setGlobalLogLevel(level: LogLevel): void {
  globalLogLevel = level;
}

/**
 * 現在のグローバルログレベルを取得する。
 */
export function getGlobalLogLevel(): LogLevel {
  return globalLogLevel;
}

/**
 * ログメッセージ中の既知の機密パターンをマスクする。
 * トークンやパスワード等の漏洩を防止するための安全装置。
 */
export function maskSensitiveText(text: string, secrets: readonly string[] = []): string {
  let sanitized = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      sanitized = sanitized.split(secret).join('***');
    }
  }
  // Discord Bot トークン形式に類似する文字列をマスクする
  sanitized = sanitized.replace(/[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{20,}/g, '[MASKED_TOKEN]');
  return sanitized;
}

function formatTimestamp(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  const ms = String(date.getMilliseconds()).padStart(3, '0');
  return `${y}-${m}-${d} ${hh}:${mm}:${ss}.${ms}`;
}

function formatMeta(meta: unknown): string {
  if (meta === undefined) {
    return '';
  }
  if (meta instanceof Error) {
    return ` (${meta.name}: ${meta.message})`;
  }
  if (typeof meta === 'string') {
    return ` ${meta}`;
  }
  try {
    return ` ${JSON.stringify(meta)}`;
  } catch {
    return ' [シリアライズ不可のメタデータ]';
  }
}

export interface Logger {
  debug(message: string, meta?: unknown): void;
  info(message: string, meta?: unknown): void;
  warn(message: string, meta?: unknown): void;
  error(message: string, meta?: unknown): void;
}

/**
 * スコープ付きの日本語ロガーを生成する。
 */
export function createLogger(scope: string, overrideLevel?: LogLevel): Logger {
  const secretsToMask: string[] = [];
  if (process.env.DISCORD_TOKEN) {
    secretsToMask.push(process.env.DISCORD_TOKEN);
  }
  if (process.env.OBS_WEBSOCKET_PASSWORD) {
    secretsToMask.push(process.env.OBS_WEBSOCKET_PASSWORD);
  }

  const write = (level: LogLevel, message: string, meta?: unknown): void => {
    const threshold = overrideLevel ?? globalLogLevel;
    if (LOG_LEVEL_PRIORITY[level] < LOG_LEVEL_PRIORITY[threshold]) {
      return;
    }

    const timestamp = formatTimestamp(new Date());
    const levelLabel = level.toUpperCase().padEnd(5, ' ');
    const safeMessage = maskSensitiveText(`${message}${formatMeta(meta)}`, secretsToMask);
    const line = `[${timestamp}] [${levelLabel}] [${scope}] ${safeMessage}`;

    if (level === 'error') {
      console.error(line);
    } else if (level === 'warn') {
      console.warn(line);
    } else {
      console.log(line);
    }
  };

  return {
    debug: (message: string, meta?: unknown) => write('debug', message, meta),
    info: (message: string, meta?: unknown) => write('info', message, meta),
    warn: (message: string, meta?: unknown) => write('warn', message, meta),
    error: (message: string, meta?: unknown) => write('error', message, meta),
  };
}
