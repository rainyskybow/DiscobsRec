import { access } from 'node:fs/promises';
import path from 'node:path';

const MAX_SEGMENT_LENGTH = 64;

/**
 * Windows予約デバイス名（拡張子を除いたベース名、大文字小文字を区別しない）
 */
const WINDOWS_RESERVED_NAMES = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'COM1',
  'COM2',
  'COM3',
  'COM4',
  'COM5',
  'COM6',
  'COM7',
  'COM8',
  'COM9',
  'LPT1',
  'LPT2',
  'LPT3',
  'LPT4',
  'LPT5',
  'LPT6',
  'LPT7',
  'LPT8',
  'LPT9',
]);

/**
 * 安全なファイル名セグメントへサニタイズする。
 * パス区切り、相対パス記号、制御文字、Windows禁止文字、予約デバイス名を除去・回避する。
 */
export function sanitizeFilename(rawName: string, fallback = 'unknown'): string {
  const cleanOnce = (input: string): string => {
    // 制御文字（0x00-0x1F, 0x7F）とWindows禁止文字・パス区切りを置換する
    let cleaned = input
      .replace(/[\u0000-\u001f\u007f]/g, '_')
      .replace(/[<>:"/\\|?*]/g, '_')
      .replace(/\.\.+/g, '_');

    // 連続するアンダースコアを圧縮し、先頭末尾の空白・ドット・アンダースコアを除去する
    cleaned = cleaned
      .replace(/_+/g, '_')
      .replace(/^[\s._]+|[\s._]+$/g, '');

    // サロゲートペアを壊さないように最大文字数で切り詰める
    const chars = Array.from(cleaned);
    if (chars.length > MAX_SEGMENT_LENGTH) {
      cleaned = chars.slice(0, MAX_SEGMENT_LENGTH).join('').replace(/[\s._]+$/g, '');
    }

    return cleaned;
  };

  let result = cleanOnce(rawName);
  if (!result) {
    result = cleanOnce(fallback) || 'unknown';
  }

  // Windows予約デバイス名（例: CON, NUL, COM1 など）に一致する場合は接尾辞を付けて回避する
  const upperBase = result.split('.')[0]?.toUpperCase() ?? '';
  if (WINDOWS_RESERVED_NAMES.has(upperBase)) {
    result = `${result}_track`;
  }

  return result;
}

/**
 * 録音トラック用の重複しないファイル名（拡張子 .wav 付き）を生成する。
 * Windows環境の大文字小文字非区別を考慮し、小文字正規化キーで衝突を判定する。
 */
export function buildUniqueTrackFilename(
  prefix: string,
  displayName: string,
  userId: string,
  usedNames: Set<string>,
): string {
  const safeUserPart = sanitizeFilename(displayName, `user_${userId.slice(-4) || 'unknown'}`);
  const safePrefix = prefix ? sanitizeFilename(prefix, '') : '';
  const baseCandidate = safePrefix ? `${safePrefix}_${safeUserPart}` : safeUserPart;

  const isTaken = (filename: string): boolean => usedNames.has(filename.toLowerCase());

  const firstFilename = `${baseCandidate}.wav`;
  if (!isTaken(firstFilename)) {
    usedNames.add(firstFilename.toLowerCase());
    return firstFilename;
  }

  // 同名ユーザーが複数存在する場合はユーザーID末尾4文字を付与する
  const idSuffix = sanitizeFilename(userId.slice(-4) || 'id', 'id');
  const withIdBase = `${baseCandidate}_${idSuffix}`;
  const withIdFilename = `${withIdBase}.wav`;
  if (!isTaken(withIdFilename)) {
    usedNames.add(withIdFilename.toLowerCase());
    return withIdFilename;
  }

  // それでも衝突する場合は連番を付与して一意化する
  let counter = 2;
  while (counter < 10000) {
    const numbered = `${withIdBase}_${counter}.wav`;
    if (!isTaken(numbered)) {
      usedNames.add(numbered.toLowerCase());
      return numbered;
    }
    counter += 1;
  }

  throw new Error('一意なトラックファイル名の生成に失敗しました。');
}

/**
 * ターゲットパスが基準ディレクトリ配下に厳密に収まっていることを検証する。
 * パストラバーサルや別ドライブへの逸脱を検知した場合は例外を送出する。
 */
export function assertPathInsideDirectory(baseDir: string, targetPath: string): string {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, targetPath);
  const relative = path.relative(resolvedBase, resolvedTarget);

  if (
    !relative ||
    relative === '.' ||
    relative.startsWith('..') ||
    path.isAbsolute(relative)
  ) {
    throw new Error(`許可されていないパスへのアクセスが検出されました: ${targetPath}`);
  }

  return resolvedTarget;
}

/**
 * 既存ファイルが存在する場合、上書きを防ぐため連番 (_1, _2, ...) を付与したパスを返す。
 */
export async function resolveNonCollidingFilePath(filePath: string): Promise<string> {
  const resolved = path.resolve(filePath);
  const parsed = path.parse(resolved);

  const exists = async (candidate: string): Promise<boolean> => {
    try {
      await access(candidate);
      return true;
    } catch {
      return false;
    }
  };

  if (!(await exists(resolved))) {
    return resolved;
  }

  for (let index = 1; index <= 10000; index += 1) {
    const candidate = path.join(parsed.dir, `${parsed.name}_${index}${parsed.ext}`);
    if (!(await exists(candidate))) {
      return candidate;
    }
  }

  throw new Error(`衝突しない出力ファイルパスを決定できませんでした: ${resolved}`);
}

/**
 * 日時を YYYY-MM-DD_HH-mm-ss 形式のセッション識別文字列へ整形する。
 */
export function formatSessionTimestamp(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  return `${y}-${m}-${d}_${hh}-${mm}-${ss}`;
}
