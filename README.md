# DiscobsRec

OBS Studio の録画開始・停止と連携し、Discord ボイスチャンネルの通話音声をユーザーごとの個別 WAV トラックとしてローカル保存するシステムです。

## 主な機能

- **OBS基準の自動同期録音**: OBS Studio で「録画開始」を押すと自動で全員分の個別録音がスタートし、「録画停止」で OBS の録画ファイルと同じフォルダに WAV ファイルを自動出力します。
- **Discord コマンド基準の録画連携**: Discord 上で `/rec start` を実行すると OBS の録画開始と個別録音を同時に開始し、`/rec stop` で両方を停止して保存します。
- **無音埋め（同期ズレ防止）**: 録画開始の瞬間を 0 秒として参加メンバー全員分のトラックを同時に開始し、無音区間を `0x00` の PCM データで埋め続けることで、編集ソフトに並べた際の音ズレを防止します。
- **途中参加・一時停止対応**: 録音途中に VC へ入室したユーザーのトラックにも 0 秒からの無音を自動補完し、OBS の録画一時停止・再開にも対応します。
- **DAVE プロトコル対応**: `@discordjs/voice` v0.19.x と `@snazzah/davey` により、Discord の音声エンドツーエンド暗号化（DAVE）に対応しています。
- **柔軟な書き出し方式**: FFmpeg プロセス経由（`ffmpeg` モード、RF64 自動対応）と Node.js 標準機能のみ（`native` モード）の両方をサポートします。

## システム構成図

```mermaid
flowchart LR
    OBS[OBS Studio / WebSocket v5] <-->|録画イベント検知・開始停止命令| COORD[RecordingCoordinator]
    DISCORD[Discord VC / スラッシュコマンド] <-->|Opus音声受信・制御| COORD
    COORD -->|PCM書き込み・無音埋め制御| SESSION[RecordingSession / UserAudioTrack]
    SESSION -->|48kHz 2ch 16bit PCM| WRITER[FFmpeg / Native WAV Writer]
    WRITER -->|ユーザー別WAV出力| DISK[(ローカル保存フォルダ)]
```

## 動作環境

- **OS**: Windows 10 / 11（macOS / Linux でも Node.js と FFmpeg があれば動作）
- **Node.js**: v22.12.0 以上の LTS 推奨（`@discordjs/voice` v0.19.x の推奨要件。Node.js v20.19.5 でも動作確認済みですが、`npm install` 時にエンジン警告が出ます）
- **FFmpeg**: `WRITER_MODE=ffmpeg`（既定）使用時に必要（PATH が通っているか `.env` の `FFMPEG_PATH` で指定）
- **OBS Studio**: 28 以降（WebSocket サーバー v5 が標準搭載）

## セットアップ手順

### 1. Discord Bot の作成と設定

1. Discord Developer Portal で新規アプリケーションを作成し、「Bot」タブで Bot を追加してトークンを取得します。
2. 「OAuth2」>「URL Generator」で以下のスコープと権限を付与してサーバーに招待します。
   - Scopes: `bot`, `applications.commands`
   - Bot Permissions: `View Channels`, `Connect`, `Speak`（受信のみですが接続権限が必要）, `Use Slash Commands`
3. 本 Bot は最小権限設計であり、必要な Gateway Intent は `Guilds` と `GuildVoiceStates` のみです（特権インテントの有効化は不要です）。

### 2. OBS Studio の設定

1. OBS Studio を起動し、メニューの「ツール」>「WebSocketサーバー設定」を開きます。
2. 「WebSocketサーバーを有効にする」にチェックを入れます。
3. サーバーポート（既定: `4455`）とサーバーパスワードを確認・設定します。

### 3. インストールと環境変数設定

```powershell
git clone https://github.com/rainyskybow/DiscobsRec.git
cd DiscobsRec
npm install
copy .env.example .env
```

`.env` をエディタで開き、必要な値を設定します（`.env` は `.gitignore` により Git 管理対象外です）。

| 環境変数名 | 必須 | 既定値 | 説明 |
| :--- | :--- | :--- | :--- |
| `DISCORD_TOKEN` | 必須 | - | Discord Bot のトークン |
| `DISCORD_CLIENT_ID` | 必須 | - | Discord アプリケーションのクライアント ID |
| `DISCORD_GUILD_ID` | 任意 | - | スラッシュコマンドを即時登録する対象サーバー ID |
| `OBS_WEBSOCKET_URL` | 任意 | `ws://127.0.0.1:4455` | OBS WebSocket サーバーの URL（`ws://` または `wss://`） |
| `OBS_WEBSOCKET_PASSWORD` | 任意 | - | OBS WebSocket サーバーのパスワード |
| `OBS_RECONNECT_INTERVAL_MS` | 任意 | `5000` | OBS 再接続時の基本待機時間（ミリ秒） |
| `OUTPUT_DIR` | 任意 | 空欄 | WAV 出力先フォルダ（空欄時は OBS 録画フォルダを自動取得、不可時は `./recordings`） |
| `MATCH_OBS_FILENAME` | 任意 | `true` | 停止時に OBS 録画ファイル名に合わせて `<OBS動画名>_<ユーザー名>.wav` へリネーム |
| `CREATE_SESSION_SUBFOLDER` | 任意 | `false` | セッションごとの日時サブフォルダを作成するかどうか |
| `WRITER_MODE` | 任意 | `ffmpeg` | 書き出し方式（`ffmpeg` または `native`） |
| `FFMPEG_PATH` | 任意 | `ffmpeg` | FFmpeg 実行ファイルのパス |
| `ALLOW_STANDALONE_RECORDING` | 任意 | `false` | OBS 未接続時に `/rec start` での単独録音を許可するか |
| `AUTO_JOIN_USER_ID` | 任意 | - | 指定ユーザーが VC に入室した際に Bot を自動入室させるユーザー ID |
| `AUTO_JOIN_CHANNEL_ID` | 任意 | - | 自動入室先の固定 VC ID（空欄時は対象ユーザーの入室先 VC） |
| `AUTO_LEAVE_ON_EMPTY` | 任意 | `true` | VC に Bot 以外のメンバーがいなくなったら自動退出するか |
| `ALLOWED_USER_IDS` | 任意 | 空欄 | コマンド実行を許可するユーザー ID（カンマ区切り、空欄時は全員許可） |
| `LOG_LEVEL` | 任意 | `info` | ログ出力レベル（`debug` / `info` / `warn` / `error`） |

### 4. スラッシュコマンド登録と起動

```powershell
# 初回またはコマンド変更時にスラッシュコマンドを登録
npm run deploy-commands

# ビルドして本番起動
npm run build
npm start

# 開発モードで直接起動する場合
npm run dev
```

## おすすめの運用フロー

### パターン A: OBS 基準で録音する（最も手軽）

1. PC で DiscobsRec を起動しておく（OBS は後から起動しても自動再接続します）。
2. Discord の VC に入り、`/join` コマンド（または `AUTO_JOIN_USER_ID` による自動入室）で Bot を VC に呼び出します。
3. OBS の「録画開始」ボタンを押します。Bot がイベントを検知し、即座に全員分の録音トラックを開始します。
4. OBS の「録画停止」を押すと、OBS の動画ファイルと同じフォルダに `<動画ファイル名>_<ユーザー名>.wav` が人数分保存されます。

### パターン B: Discord のコマンド基準で録音する

1. VC に Bot が入室している状態で `/rec start` を実行します。
2. Bot が OBS に `StartRecord` 命令を送り、OBS 録画と個別録音を同時に開始します。
3. 通話終了後、`/rec stop` を実行すると OBS 録画を停止し、保存結果の一覧を Discord に返信します。

## コマンド一覧

| コマンド | 説明 |
| :--- | :--- |
| `/join` | 実行者が参加している VC に Bot を呼び出します |
| `/leave [force]` | Bot を VC から退出させます（録音中は `force: true` で停止・保存して退出） |
| `/rec start` | OBS 録画と Discord 個別録音を同時開始します |
| `/rec stop` | OBS 録画と Discord 個別録音を停止し、保存先とファイル一覧を返信します |
| `/rec status` | 現在の録音状態・OBS 接続状況・VC 参加人数・経過時間・出力先を表示します |

## 無音埋めによる同期ズレ防止の仕組み

1. 録画開始時を基準点 `0 秒` として、無言のメンバーも含め全員分のトラックと出力ストリームを即座に開始します。
2. Discord から音声パケット（Opus）を受信して 48kHz / 2ch / 16bit PCM にデコードする際、前回の書き込み位置と現在時刻の差がジッター許容量（既定 50ms）を超えていれば、先に `0x00` の無音 PCM を書き込んで隙間を埋めます。
3. 誰も喋っていない間も 200ms 周期で無音データを補完し、録画終了時に全トラックを同一サンプル数まで末尾パディングするため、全 WAV ファイルの長さが 1 サンプル単位で完全に一致します。

## 編集ソフト（Premiere Pro / DaVinci Resolve）での取り込みのコツ

- 出力された OBS 動画ファイルと各 `<動画名>_<ユーザー名>.wav` をタイムラインの先頭（00:00:00:00）にそのまま並べるだけで、全員の会話タイミングが一致します。
- 長時間録画（4GB 以上の WAV になり得る場合）では、`WRITER_MODE=ffmpeg` を使用すると `-rf64 auto` により自動的に RF64 形式へ切り替わり安全に書き出せます。

## Windows 環境でのトラブルシューティング

- **`EBADENGINE` 警告が出る**: `@discordjs/voice@0.19.x` は Node.js `>=22.12.0` を推奨しています。Node.js v20 系でも動作しますが、推奨 LTS である Node.js 22 以上へのアップデートを推奨します。
- **FFmpeg が見つからないエラー**: `ffmpeg -version` が PowerShell で通るか確認するか、`.env` の `FFMPEG_PATH` に `C:\ffmpeg\bin\ffmpeg.exe` のようにフルパスを指定してください。
- **OBS に接続できない**: OBS Studio の「WebSocketサーバー設定」が有効か、ポート番号（既定 `4455`）およびパスワードが `.env` と一致しているか確認してください。
- **音声が途切れる・受信できない**: Bot に VC の「接続」権限があるか、および `@discordjs/voice` v0.19 以上と `@snazzah/davey` がインストールされているか確認してください。

## 開発・テストコマンド

```powershell
npm run typecheck   # TypeScript 型チェック
npm run build       # dist/ へのコンパイル
npm test            # Vitest による全単体・結合テスト実行
```

## 作業情報

- 作業担当モデル: Gemini 4 Neon
