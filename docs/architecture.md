# DiscobsRec アーキテクチャ設計書

## 1. モジュール構成と責務分離

```text
src/
├── index.ts                              エントリーポイント・依存組み立て・グレースフルシャットダウン
├── deployCommands.ts                     スラッシュコマンド登録CLI
├── config.ts                             zodによる環境変数バリデーション
├── obs/
│   └── obsController.ts                  OBS WebSocket v5 接続・自動再接続・イベント配信
├── discord/
│   ├── bot.ts                            Discord Gateway管理・自動入室・空VC自動退出
│   ├── commands.ts                       スラッシュコマンド定義・権限検証・ハンドリング
│   └── voiceRecorder.ts                  VC接続管理・Opusストリーム購読・PCMデコード保護
├── coordinator/
│   └── recordingCoordinator.ts           状態マシンによるOBS基準/Discord基準の録音一元制御
├── audio/
│   ├── types.ts                          48kHz/2ch/16bit PCM定数および型定義
│   ├── wavWriter.ts                      FFmpegパイプ / Native RIFF-WAVE 書き出し実装
│   ├── userAudioTrack.ts                 マスタークロック基準の無音埋め・ジッター吸収・一時停止補正
│   └── recordingSession.ts               全トラック生成・定期フラッシュ・終了時確定・リネーム移動
└── utils/
    ├── filename.ts                       ファイル名サニタイズ・予約名回避・パストラバーサル防止
    └── logger.ts                         レベル制御・機密マスク対応日本語ロガー
```

## 2. マスタークロック方式の無音埋めアルゴリズム

OBS の動画と複数ユーザーの音声を 1 ミリ秒単位で同期させるため、各トラックはシステム全体のモノトニッククロック（`process.hrtime.bigint()`）を基準点 `sessionStartNs` として共有します。

### 2.1 パケット到着時のギャップ補完

1. `UserAudioTrack` は自身の総書き込みサンプルフレーム数 `writtenSamples`（48kHz、1フレーム = 4バイト）を保持します。
2. パケット到着時刻 `nowNs` から一時停止累積時間 `pausedTotalNs` を差し引き、現在の理論サンプル位置を算出します。
   - `elapsedNs = max(0, nowNs - sessionStartNs - pausedTotalNs)`
   - `expectedEndSample = floor(elapsedNs * 48000 / 1_000_000_000)`
   - `packetStartSample = max(0, expectedEndSample - chunkSamples)`
   - `gap = packetStartSample - writtenSamples`
3. `gap` がジッター許容量（`DEFAULT_JITTER_TOLERANCE_SAMPLES = 2400`、50ms 相当）を超えている場合のみ、先に `gap` サンプル分の `0x00` バッファを書き込み、その後に音声 PCM を追記します。
4. 20ms 〜 50ms 未満の UDP 到着揺らぎ（ジッター）では無音を挟まず連続書き込みを行うことで、発話中のブツ切れを防止します。

### 2.2 定期無音フラッシュとレースコンディション防止

- `RecordingSession` は 200ms 間隔で `flushSilenceUpTo(nowNs, lookbehindSamples = 4800)` を実行し、現在時刻の 100ms 手前まで無音を補完します。これにより長時間無言のユーザーでもメモリにデータを溜め込まずリアルタイムにファイルへ書き出されます。
- `appendPcm`、`flushSilenceUpTo`、`pause`、`resume`、`finalize` はすべて `UserAudioTrack` 内部の非同期直列キュー (`opChain`) を経由して実行されるため、タイマーとパケット受信が同時に発火しても `writtenSamples` の整合性が崩れません。

### 2.3 途中参加・一時停止・終了時揃え

- **途中参加**: 録音途中で新規ユーザーが VC に入室または発話した場合でも、同一の `sessionStartNs` で `UserAudioTrack` を作成するため、最初の音声またはフラッシュ時点で録音開始 0 秒からの無音が自動的に先頭へ挿入されます。
- **一時停止 / 再開**: OBS の `OBS_WEBSOCKET_OUTPUT_PAUSED` で現在時刻までの無音を確定し、再開時（`OBS_WEBSOCKET_OUTPUT_RESUMED`）に停止区間の経過時間を `pausedTotalNs` へ加算することで、動画の一時停止と完全同期します。
- **終了時確定**: `RecordingSession.stop()` 時に全トラックの保留中操作を `waitIdle()` で完了させた上で、経過時間から算出した総サンプル数と最大書き込みサンプル数の大きい方を `finalTotalSamples` とし、すべてのトラック末尾を `finalTotalSamples` まで `0x00` でパディングします。

## 3. RecordingCoordinator の状態遷移

```mermaid
stateDiagram-v2
    [*] --> idle
    idle --> starting : OBS録画開始 / Discord /rec start
    starting --> recording : セッション開始完了
    starting --> idle : 開始失敗 / VC未接続
    recording --> paused : OBS録画一時停止
    paused --> recording : OBS録画再開
    recording --> stopping : OBS録画停止 / Discord /rec stop
    paused --> stopping : OBS録画停止 / Discord /rec stop
    stopping --> idle : 全トラック確定・保存完了
```

- Discord からの `/rec start` 実行時は、`ObsController.getRecordStatus()` を確認した上で未録画なら `StartRecord` を送信し、`RecordStateChanged`（`OBS_WEBSOCKET_OUTPUT_STARTED`）によるセッション開始完了を待機します。これにより二重起動や重複セッション生成を防止しています。
- 終了シグナル（`SIGINT` / `SIGTERM`）受信時は `coordinator.shutdown()` が進行中のセッションを即座に確定・保存した後に Bot と OBS 接続を切断します。

## 4. セキュリティおよび堅牢性設計

- **機密情報の保護**: トークン・パスワードは `.env`（`.gitignore` 登録済み）で管理し、設定エラー文および `Logger`（`maskSensitiveText`）から秘密情報が標準出力へ漏洩しないようマスク処理を行います。
- **ファイル名・パスの安全性**: Discord 表示名は任意の文字列を設定できるため、`sanitizeFilename` でパス区切り文字・`..`・制御文字・Windows 禁止文字（`<>:"/\|?*`）・Windows 予約デバイス名（`CON`, `PRN`, `AUX`, `NUL`, `COM1`-`COM9`, `LPT1`-`LPT9`）を無害化し、`assertPathInsideDirectory` で保存先ディレクトリ外へのパストラバーサルを拒否します。
- **安全な外部プロセス起動**: FFmpeg 呼び出しには `child_process.spawn(..., { shell: false })` を使用し、シェルインジェクションを構造的に排除しています。
- **デコードエラー耐性**: Discord 側の音声パケット破損や DAVE 暗号鍵移行時に `prism.opus.Decoder` がエラーを発生させても、該当ユーザーのデコーダーのみを安全に再構築し、他ユーザーの録音やプロセス全体を停止させません。

## 5. 作業情報

- 作業担当モデル: Gemini 4 Neon
