# notion-to-obsidian

[English](README.md)

Notionの指定ルート配下を、Obsidian Vault内の管理対象ディレクトリへMarkdownとしてミラーするCLIです。階層、内部リンク、アセット、Data Source、改名、移動、削除を反映します。

## 特徴

- **Notionが唯一の正本**です。同期はNotionからObsidianへの片方向で、Notionへは書き込みません。
- 変更するのは`obsidian.managed_path`配下の、管理マーカーとstate DBで管理下と確認できたファイルだけです。
- 改名・階層移動はMOVE、削除は`.trash`への退避として扱い、完全削除はしません。
- 未対応ブロックは捨てず、プレースホルダーとサイドカーJSONで保全します。

Obsidian側は読み取り専用として扱ってください。管理対象のMarkdownを編集しても、次回の同期で上書きされます。

## 必要要件

- Node.js 22以上、npm
- macOSまたはLinux（Windowsではアセット取得が停止します。[詳細](docs/operations.md#windowsとo_nofollow)）
- 既存のObsidian Vault
- 読み取り権限のNotion Internal Integration
- macOSで`better-sqlite3`のビルドが必要な場合はXcode Command Line Tools（`xcode-select --install`）

Node.jsのバージョンを変えた後は`npm rebuild better-sqlite3`を実行してください。

## セットアップ

```sh
git clone https://github.com/YoshitsuguFujii/notion-to-obsidian.git
cd notion-to-obsidian
npm install
npm run build
cp .env.example .env && chmod 600 .env
cp config.example.yaml config.yaml
```

### Notionの準備

1. 読み取りcapabilityだけのInternal Integrationを作成します。
2. 同期したい各ルートページのConnectionsにIntegrationを追加します。
3. ルートページのURLからpage IDを取得します。

### 設定

`.env`にTokenを設定します。Tokenはconfigに書かず、この環境変数からだけ読み込みます。

```dotenv
NOTION_TOKEN=<your-integration-token>
```

`config.yaml`で少なくとも次を設定します。全項目は[config.example.yaml](config.example.yaml)を参照してください。

- `notion.roots[].page_id`: ルートのpage ID。ルート同士を重ねることはできません
- `notion.roots[].local_name`: ローカルのルート名
- `obsidian.vault_path`: Vaultのパス
- `obsidian.managed_path`: Vault内の専用ディレクトリ（Vaultルートは不可）

## 使い方

初回は`doctor` → `plan` → `sync --dry-run` → `sync`の順に実行します。

```sh
node --env-file=.env dist/cli/index.js doctor --config config.yaml
node --env-file=.env dist/cli/index.js plan --config config.yaml
node --env-file=.env dist/cli/index.js sync --config config.yaml --dry-run
node --env-file=.env dist/cli/index.js sync --config config.yaml
```

| コマンド         | 内容                                                         |
| ---------------- | ------------------------------------------------------------ |
| `doctor`         | config、Token、Vault、権限、Notion接続を確認する             |
| `plan`           | 予定のaction（CREATE / UPDATE / MOVE / TRASHなど）を表示する |
| `sync --dry-run` | 何も変更せずにsyncの流れを確認する                           |
| `sync`           | 同期する                                                     |
| `status`         | 直近の同期結果と件数を表示する                               |
| `verify`         | state DB、管理マーカー、ファイルの実在を照合する             |

同期はページ数に比例して時間がかかります（1ページあたり数十秒）。進捗はstderrに出るので、ログが進んでいる間は中断しないでください。

### syncのオプション

```text
--dry-run                 永続的な変更を行わない
--full                    全ページを再生成する
--page-id <id>            1ページだけを同期する
--root <id>               1ルートだけを同期する
--verbose                 debugログを有効にする
--strict                  warning・一部失敗を非0終了にする
--allow-large-trash       大量退避の安全弁を解除する
-c, --config <path>       configパス（既定: config.yaml）
--json                    JSONで出力する
```

## 同期の挙動

- **改名と移動**: page IDで追跡し、新しいパスへ移します。同名衝突時はpage IDの短縮値を付けます。
- **削除**: 完全なcensusで`deletion_grace_runs`回連続して不在だったページを`<managed>/.trash/YYYY-MM-DD/`へ退避します。API障害や`--page-id`実行では退避しません。
- **アセット**: 画像・ファイルを`<managed>/_assets/<page-id>/`へ保存し、ローカル参照に書き換えます。外部URLは既定ではダウンロードしません。
- **Data Source**: `_index.md`と行ページに変換し、プロパティをfrontmatterへ出力します。
- **未対応ブロック**: プレースホルダー、サイドカーJSON、warningで保全します。

`_assets/`と`_unsupported/`は本ツールの予約領域です。手作業でファイルを置かないでください。

詳しい挙動、既知の制約、旧バージョンからの移行手順は[docs/operations.md](docs/operations.md)を参照してください。

### `.trash`からの復元

1. 自動実行を止め、Vaultとstate DBをバックアップします。
2. Notionでページを復元し、ルート配下とIntegrationの読取範囲に戻します。
3. `plan`と`sync --dry-run`で、`.trash`から元のパスへ戻ることを確認します。
4. 同期して`verify`で照合します。

`.trash`内のファイルを直接移動しないでください。state DBとの整合が崩れます。

## トラブルシューティング

- **doctorで`root_read_permission`が失敗する**: ルートページにIntegrationのConnectionが追加されていません。Notionは未共有のページに404（`object_not_found`）を返します。
- **終了コード5で止まる**: 別のsyncが実行中です。強制終了で残ったlockは次回syncが自動で削除します。
- **画像が更新されない**: ローカルにあるアセットは再取得しません。対象ファイルを`_assets/`から削除して再同期してください。
- **強制終了後に同期が止まる**: [強制終了後の復旧](docs/operations.md#強制終了後の復旧)を参照してください。

## バックアップ

初回同期と設定変更の前に、syncを止めてから次を同じ時点でバックアップしてください。

- Obsidian Vault（managed directoryと`.trash`を含む）
- state DB（`-wal` / `-shm`があればそれも）
- `config.yaml`

Vault自体をGit管理しておくと、同期結果を`git diff`で確認できます。その場合はstate DBをVaultの外に置くか除外してください。

## macOS launchd

[examples/launchd/com.example.notion-to-obsidian.plist](examples/launchd/com.example.notion-to-obsidian.plist)のプレースホルダーを絶対パスに書き換えて使います（30分ごとに同期）。Tokenはplistに書かず、`--env-file`で`.env`を読み込みます。

```sh
cp examples/launchd/com.example.notion-to-obsidian.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.example.notion-to-obsidian.plist
```

停止するときは`launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.example.notion-to-obsidian.plist`を実行します。

## 終了コード

| Code | 意味                                  |
| ---: | ------------------------------------- |
|    0 | 成功                                  |
|    1 | config・認証・その他の重大エラー      |
|    2 | warningを含む一部失敗（`--strict`等） |
|    3 | 安全性検証によるApply中止             |
|    4 | `verify`不整合                        |
|    5 | 同時実行lock失敗                      |

## セキュリティ

Token、managed path、外部アセットの扱いは[SECURITY.md](SECURITY.md)を参照してください。

## ライセンス

[Apache License 2.0](LICENSE)

Copyright 2026 Yoshitsugu Fujii
