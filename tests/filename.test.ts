import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertPathInsideDirectory,
  buildUniqueTrackFilename,
  formatSessionTimestamp,
  resolveNonCollidingFilePath,
  sanitizeFilename,
} from '../src/utils/filename.js';

describe('filename utilities', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  describe('sanitizeFilename', () => {
    it('日本語表示名や英数字・アンダースコアをそのまま保持すること', () => {
      expect(sanitizeFilename('あまぞら_Yumi01')).toBe('あまぞら_Yumi01');
    });

    it('Windows禁止文字・パス区切り・相対パス・制御文字を除去すること', () => {
      expect(sanitizeFilename('../..\\user<name>:test|*?/"a\u0000b')).toBe('user_name_test_a_b');
    });

    it('Windows予約デバイス名を安全に回避すること', () => {
      expect(sanitizeFilename('CON')).toBe('CON_track');
      expect(sanitizeFilename('nul')).toBe('nul_track');
      expect(sanitizeFilename('COM1')).toBe('COM1_track');
      expect(sanitizeFilename('lpt9.txt')).toBe('lpt9.txt_track');
    });

    it('すべて禁止文字で空になった場合はフォールバック名を返すこと', () => {
      expect(sanitizeFilename('...///\\\\', 'user_fallback')).toBe('user_fallback');
    });

    it('64文字を超える長い名前を切り詰めること', () => {
      const longName = 'あ'.repeat(100);
      expect(Array.from(sanitizeFilename(longName)).length).toBe(64);
    });
  });

  describe('buildUniqueTrackFilename', () => {
    it('同名ユーザーが存在する場合にID末尾や連番で衝突を回避すること', () => {
      const used = new Set<string>();
      const first = buildUniqueTrackFilename('2026-12-05', '田中', '10000001111', used);
      const second = buildUniqueTrackFilename('2026-12-05', '田中', '10000002222', used);
      const third = buildUniqueTrackFilename('2026-12-05', 'TANAKA', '10000003333', used);
      const fourth = buildUniqueTrackFilename('2026-12-05', 'tanaka', '10000004333', used);
      const fifth = buildUniqueTrackFilename('2026-12-05', 'tanaka', '20000004333', used);

      expect(first).toBe('2026-12-05_田中.wav');
      expect(second).toBe('2026-12-05_田中_2222.wav');
      expect(third).toBe('2026-12-05_TANAKA.wav');
      expect(fourth).toBe('2026-12-05_tanaka_4333.wav');
      expect(fifth).toBe('2026-12-05_tanaka_4333_2.wav');
    });
  });

  describe('assertPathInsideDirectory', () => {
    it('基準ディレクトリ配下の安全なパスを許可すること', () => {
      const base = path.resolve('C:/recordings');
      const resolved = assertPathInsideDirectory(base, 'session/user.wav');
      expect(resolved).toBe(path.join(base, 'session', 'user.wav'));
    });

    it('上位ディレクトリへのパストラバーサルを拒否すること', () => {
      const base = path.resolve('C:/recordings');
      expect(() => assertPathInsideDirectory(base, '../../secret.txt')).toThrow(/許可されていないパス/);
      expect(() => assertPathInsideDirectory(base, '.')).toThrow(/許可されていないパス/);
    });
  });

  describe('resolveNonCollidingFilePath', () => {
    it('既存ファイルがある場合に連番を付与したパスを返すこと', async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), 'discobsrec-fn-'));
      tempDirs.push(dir);

      const original = path.join(dir, 'track.wav');
      expect(await resolveNonCollidingFilePath(original)).toBe(original);

      await writeFile(original, 'dummy');
      const firstNext = await resolveNonCollidingFilePath(original);
      expect(firstNext).toBe(path.join(dir, 'track_1.wav'));

      await writeFile(firstNext, 'dummy');
      const secondNext = await resolveNonCollidingFilePath(original);
      expect(secondNext).toBe(path.join(dir, 'track_2.wav'));
    });
  });

  describe('formatSessionTimestamp', () => {
    it('YYYY-MM-DD_HH-mm-ss 形式で出力すること', () => {
      const date = new Date(2026, 11, 5, 9, 4, 3);
      expect(formatSessionTimestamp(date)).toBe('2026-12-05_09-04-03');
    });
  });
});
