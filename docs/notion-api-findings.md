# Notion API 調査結果（2026-07 時点）

本ツールの設計根拠となる Notion 公式仕様の確認結果を記録する。すべて公式ドキュメント（developers.notion.com）で確認した事実に基づく。ブログ等の非公式情報より公式仕様を優先している。

## API バージョンと SDK

- 採用 API バージョン: **`2026-03-11`**（コンストラクタで `notionVersion: '2026-03-11'` を指定、または `Notion-Version` ヘッダで送出）。
- 公式 SDK: **`@notionhq/client`**。`2025-09-03` と `2026-03-11` の両バージョンに対応。
- `2026-03-11` では後述の Markdown API（`retrieveMarkdown`）と Data Source モデルが利用可能。

## Markdown API（本文取得の主経路）

- エンドポイント: `GET /v1/pages/{page_id}/markdown`
- SDK: `notion.pages.retrieveMarkdown({ page_id })`
- 必須ヘッダ: `Notion-Version: 2026-03-11`
- リクエスト:
  - `page_id`（path, 必須）: ページIDまたはブロックID。truncated レスポンス由来の非ナビゲート block ID もここに渡せる。
  - `include_transcript`（query, 任意, 既定 false）: 会議ノートのトランスクリプトを含めるか。
- レスポンス `page_markdown` オブジェクト:
  - `object`: 常に `"page_markdown"`
  - `id`: 対象ページ/ブロックの UUID
  - `markdown`: Enhanced Markdown 文字列（本文全体）
  - `truncated`: boolean。約 20,000 block の上限を超えたか
  - `unknown_block_ids`: 配列（最大 100 件）。読み込めなかった block ID。Markdown 内に `<unknown>` タグとして現れる
- **ページネーションは存在しない**。`truncated` または `unknown_block_ids` がある場合、その block ID を `page_id` として再取得し、サブツリーを追加取得する方式。
- 読み取り権限（read content capabilities）が無い connection では 403。

### 本ツールでの扱い（重要）
- `unknown_block_ids` を再取得した結果は、元 Markdown 内の対応位置を**一意かつ確実に特定できる場合だけ**マージする。
- 位置を保証できない場合は、推測でページ末尾等に挿入せず、対象ページ全体を **Block API ベースのフォールバックレンダラー**へ切り替える。
- 追加取得が **404** の場合は「削除」とみなさず、権限不足/取得不能として警告する。
- いずれの場合も情報を黙って破棄せず、placeholder + サイドカー JSON + 警告を残す。
- `<unknown>` は属性付きタグとして返る場合も想定して処理する。`NOTION_TEST_TOKEN`を設定できる環境では、read-only integration testで属性の有無を含む実API形式を継続確認する。

### table ブロックの Markdown 出力形式（実データ実測・2026-08-01）

- 実 Vault（103テーブル）を実測した結果、`<table>` 直下は必ず「任意の `<colgroup>...</colgroup>` → `<tr>...</tr>` の直接の繰り返し」であり、`<thead>` / `<tbody>` / `<tfoot>` によるラップは一度も出現しなかった。セルは常に `<td>` で、`header-row="true"` が付いた場合でも先頭行は `<th>` にならない（Notion独自の視覚スタイル属性であり、HTML5のセマンティックなヘッダー区別ではない）。
- 内訳: header-row属性なし 73件、`header-row="true"` 28件、`header-column="true"`のみ 1件、両属性 1件。colspan/rowspan（結合セル）は0件。
- `src/transform/enhanced-markdown.ts` の `tableMarkdown`（table→Markdownテーブル変換）は、この実測に基づき table 直下を「空白・任意のcolgroup・trのみ」と仮定した厳密パーサーで実装しており、`<thead>`/`<tbody>`/`<tfoot>` でラップされた入力は意図的に非対応（変換せず生HTML維持）としている。将来Notion側の出力形式が変わった場合は、この実測結果を更新し、パーサーの許容範囲も合わせて見直すこと。
- Block API の `table` block では、`table_row.cells` は公式仕様上「rich text配列の配列」（各セル自体がrich text配列）であり、`fallback-block-renderer.ts` の `table` ケースはこの前提（`cells`自体が配列であること・各セルも配列であること・長さが`table_width`と一致すること）を検証してから変換する。満たさない場合は変換せず`unsupported()`へ倒しsidecarへ保全する（API応答の欠損・仕様変更・mock不備を安全側に倒すため）。

### table の外側境界: CommonMark HTML ブロックとしての吸収（実Vault実測・2026-08-11）

前節が table 内部の schema（直下に何が来るか）の実測であるのに対し、これは **`<table>` 要素の外側境界**、すなわち CommonMark が `<table>` をどこまで1つの HTML ブロックとして扱うかの実測である。別の欠陥なので節を分ける。

- `<table>` は CommonMark の HTML ブロック **type 6**（タグ名が既知リストに含まれる）であり、type 7 と同じく **次の空行に到達するまで後続行を無条件に吸収する**。
- **Notion Markdown API は `</table>` の直後に空行を出力しない。** 実測（6ページ・`</table>` 58件）では次のとおり。

  | 観測項目 | 結果 |
  |---|---|
  | `</table>` が行単独で出力される | 58 / 58 |
  | `</table>` と同一行に他の文字が続く | 0 / 58 |
  | `</table>` の直後が空行 | **0 / 58** |
  | `</table>` の直後が非空行 | **58 / 58** |
  | 入れ子 `<table>` を含むページ | 0 |

- この結果、`<table>` から次の空行までが1つの html ノードへ融合する。実例として1ページで **`<table>` 開始行から次の空行まで292行**が吸収され、その中に見出し・リスト・`<callout>` が丸ごと含まれていた。
- 融合した html ノードは `tableMarkdown` の strict 判定（`</table>` より後ろに文字が残らないこと）を満たせないため、**テーブルが変換されず、吸収された本文も生のまま出力される**。
- 影響範囲の実測（実 Vault 全31ファイル、TRANSFORM_VERSION 26 時点）: **13ファイル・未変換 `<table>` 91件**。最大は1ファイル42件。該当ファイルの大半で Markdown テーブル行が0件、つまりそのファイルのテーブルが全滅していた。
- **「生の `<callout>` が残る」という症状の一部は、この欠陥の二次症状だった。** callout 自体に欠陥があったのではなく、`<table>` が吸収した範囲の中に callout が入っていたため展開経路に載らなかった。症状からの推定では真因に到達できなかった実例である。
- 対応（TRANSFORM_VERSION 27）: 既知タグの閉じタグ位置で本体と trailing を分離する処理を共通化し、対象へ `table` を加えた。分離対象は `callout` / `synced-block` / `synced-block-reference` / `table` の明示的な allowlist に限定し、HTML ブロック一般へは広げていない（著者記述の HTML や未知タグを閉じタグで自動分割すると「未知は保持」「判断できなければ fail-closed」という方針を崩すため）。`tableMarkdown` の strict 判定自体は変更していない。

### columns の構造と外側境界（実データ実測・2026-08-12）

`<columns>` は CommonMark HTML ブロック **type 7**（タグ名が CommonMark の既知タグ一覧に
無い）に当たり、**段落を中断できない**。直前行が非空だと html ノードにならず段落へ吸収され、
inline ノードへ分解されて行構造が失われる。

実測（`<columns>` を含むページの全3箇所とも直前行が非空）:

```
</table>
会社/部署
<columns>
→<column ratio="50">
→→<table header-row="true">
<tr>
<td>会社コード</td>
</tr>
→→</table>
→→<empty-block/>
→</column>
```

（`→` はタブ）

判明した性質は3つある。

1. **column 内のインデントは構造的に一貫していない。** `<table>` / `</table>` /
   `<empty-block/>` の各行だけが2タブで、内部の `<tr>` / `<td>` は行頭から始まる。
   実測した2つの column では非空行の共通接頭辞が空文字列にしかならず、
   「共通インデントを除去する」方式は成立しない。

2. **段落へ吸収されると `</columns>` は段落の外へ出る。** 上記を parse すると
   paragraph は `<table header-row="true">` の途中で終わり、`</columns>` を含む残りは
   別の html ノードになる。段落の範囲だけを見て切り出すことはできない。

3. **`</table>` の直後に空行が出ない**（別項「table の外側境界」参照）ため、
   table の分離で生じた trailing が `会社/部署\n<columns>\n…` の形になり、
   これが段落吸収の入口になる。連鎖はここで止まり、同じ html ノード内の後続 table も
   すべて生のまま残る。

#### 本ツールでの扱い

段落の inline html ノードを開始位置の候補として使い、その絶対 offset を起点に元文書を
走査して生のまま切り出す。開始タグ・終了タグが物理行単独であることを要求し、著者が段落中に
書いたインライン HTML は変換しない。

インデントの除去は `<table>` / `</table>` の2種類の行に限り、**行頭空白を除去した範囲が
strict table parser に受理されることを事前条件**とする。入力だけからは Notion が出力した
table か著者が indented code として置いた raw HTML かを判別できないため、
**columns 内の strict table は Notion の意味構造として扱う**契約を採る。代償として、
fenced code の外に手書きで置かれた strict table として妥当な raw HTML の保全は保証しない。

#### 既知の制約

columns 内で字下げされた `<empty-block/>` は正規化されず、indented code として
code block に描画される場合がある。本文の削除・書き換えは行わない。
`normalizeEmptyBlocks` が「字下げされた空ブロックは変更しない」ことを明示的に保証しており、
別経路からその方針を崩さないため、変換対象に含めていない。

### callout・synced-block 本文の構造インデント（実データ実測・2026-08-16）

実データで確認した範囲では、Notion Markdown API は `callout` および `synced_block` 本文の構造行へ
先頭タブ1文字を付けて出力する。検証コーパス8ページの callout 43件では、本文の非空行が全てタブ始まり
のものが41件、インデントなしが0件、混在が2件だった。`synced_block_reference` の複数行本文は実データ
では未観測だが、本ツールでは callout・`synced_block` と同じ `knownTagExpansion` の本文契約を適用し、
合成入力による公開API回帰テストで構造タブ除去を固定している。

混在2件はいずれも fenced code を含む本文で、opening・closing フェンス行には構造タブが付き、
code 本文は Notion が追加字下げせず著者の内容をそのまま出力していた。fenced code を含む
callout・synced-block 2件では、タブで始まる code 本文行は観測されなかった。`synced_block` 本文にも
同じ構造タブを確認した。

この構造タブを残したまま `> ` を付けると、CommonMark が blockquote 内のタブを4カラム相当の
インデントとして解釈するため、callout 内の箇条書きが箇条書きとして認識されず `- ` がリテラル表示に
なり、fenced code もフェンスとして認識されない（実Vaultで描画崩れを確認）。

#### 本ツールでの扱い

TRANSFORM_VERSION 40 から、well-formed な Notion 出力を対象に構造タブ1文字だけを除去する。
code 本文は変更せず、構造インデントで説明できない本文またはフェンス対応が一意でない本文は未変換で
残す。

#### 既知の制約

- 同一本文に同種・同長の fenced code が2つ以上ある場合は、安全側に本文全体を未変換で残す
- 著者の code 本文にタブ付き marker 行があり、本物の closing を欠く契約外入力は、構造上の closing と
  文字列だけでは判別できない
- 通常本文の途中に空行を含む callout は、HTML ブロックが空行で終端するため単一ノードにならず、
  この除去経路に到達しない

## Enhanced Markdown の既知の変換欠陥（実Vault実測・2026-08-02）

`src/transform/enhanced-markdown.ts`が変換する "Enhanced Markdown" 文字列（Markdown API `retrieveMarkdown`が返す`markdown`フィールドの内容）に、Notion側の出力形式に起因する5件の変換欠陥が実データで確認された。実Vault（notion-to-obsidian管理下、31ファイル）を目視・remark再現テストで実測した。

- **欠陥1（synced_block文字化け、3/31ファイル）**: `<synced_block url="...">...</synced_block>`のタグ名にアンダースコアを含む。remarkのHTMLタグ名判定はアンダースコアを許可しないためHTMLノードとして認識されず、地の文としてエスケープされ文字化けする（`\<synced\_block ...`）。中身をタグを外して段落として展開する。
- **欠陥2（table_of_contents文字化け、27/31ファイル・最多）**: `<table_of_contents .../>`も同根の理由（タグ名のアンダースコア）で文字化けする。Notion自動生成の目次ウィジェットで著者情報を含まないため、変換せず削除する。
- **欠陥3（span装飾の生HTML残存、17/31ファイル）**: `<span color="...">`, `<span underline="...">`, `<span discussion-urls="...">`が変換されず生HTMLのまま本文に残る。実測した属性の組み合わせ分布（span出現の内訳）: `color`のみ 154件（`color="orange"` 152件、`color="red"` 1件、`color="green"` 1件）、`underline="true"`のみ 130件、`color`と`underline`の両方 3件、`discussion-urls`のみ 3件、`discussion-urls`と`color`の併存 2件。`class`属性のみ等、上記いずれも持たないspanは著者記述のHTML/CSS例として変換せず現状維持する必要がある（コードブロック内のspan例との区別）。
- **欠陥4（番号付きリスト内コードフェンスの崩壊、4/31ファイル）**: Notion Markdown APIは、番号付きリスト内のコードフェンスで開始行のみリスト継続に必要な分だけインデントし、本文行をインデントしない癖がある（推測: Notion側のMarkdown生成ロジックがリストマーカー幅の考慮を開始行にしか適用していない）。CommonMarkのリスト継続判定は本文行のインデント不足を検出するとリストをそこで終了させるため、開始フェンスが空codeノードに、本文行が独立paragraphに、閉じフェンスが孤立codeノードに分裂する。生Markdown文字列から該当範囲を直接スライスして修復する。
- **欠陥5（全角句読点隣接の太字破損、17/31ファイル）**: `**太字**`の直後が全角句読点（「、」「。」「」」「』」等）かつ直前が非空白・非句読点の場合、CommonMarkのflanking規則により開始デリミタとして認識されず`**`がエスケープされる。**これはCommonMark仕様上の正しい挙動であり、Notion側の不具合ではない**（欠陥1〜4とは無関係の別原因）。U+200B（ゼロ幅スペース）を該当箇所へ一時的に挿入しleft-flankingを成立させ、最終出力からは除去する。

対応は`src/transform/enhanced-markdown.ts`（欠陥1・2・3・5）と新規`src/transform/broken-code-fence.ts`（欠陥4）に実装済み。詳細な設計判断は`docs/adr/008-pre-parse-normalization-for-enhanced-markdown.md`を参照。

### 上記修正の残欠陥2件（2026-08-03）

初回修正（上記）の実装レビューで、以下2件の残存欠陥が判明し追加修正した。

- **欠陥4の修正漏れ**: 崩壊コードフェンスの検出が、終了候補ノードの`lang`の有無のみで判定していたため、4スペースインデントによるコードブロックを誤って崩壊シグネチャの終了ノードと認識し、その中身を誤って吸収する（本文が消失する）ケースがあった。終了候補が生Markdown文字列上で実際にfence marker行であり、info stringを持たず、文字種・長さが開始フェンスと整合することを検証するよう修正した。インデント幅は判定に使わない（Notion Markdown APIの「開始行のみインデントし本文行・閉じフェンス跡はインデントしない」という既知の癖があり、開始フェンスとのインデント一致を要求すると、この典型的なパターンを誤って拒否してしまうため）。
- **欠陥5修正の副作用**: `removeZeroWidthSpaces`が最終出力中のU+200Bを無条件に除去する実装だったため、欠陥5の修正で挿入した分だけでなく、Notion本文に著者が元から書いていたU+200Bも区別なく削除していた。パイプライン先頭で既存のU+200Bを衝突しないsentinel文字列（Private Use Areaの1文字）へ一時退避し、除去処理後に復元することで、挿入分のみを除去対象にするよう修正した。

### 上記修正の境界ケース2件（2026-08-04）

上記追加修正のレビューで、以下2件の境界ケースが判明し追加修正した。

- **終了候補の先頭空白の未制限**: 4スペースインデントによる本物のインデントコードブロックの内容が偶然fence marker風の文字列（例: ` ``` `）で始まる場合、これを崩壊シグネチャの終了候補と誤認識し、著者が書いたその文字列自体を消失させるケースがあった。終了候補の先頭空白をCommonMarkのfenced codeとして成立する0〜3文字に制限して修正した。
- **独立した正常なコードブロックの誤通過**: 崩壊開始の直後に開始・終了フェンスが揃った独立した正常なコードブロックが続く場合、これを崩壊シグネチャの終了候補として誤って通過させると、後続処理がそのコード内容を生Markdown文字列として再parseする際、コード内容が通常のMarkdown構文として解釈され変換されてしまうことが判明した（安全不変条件「code内を変更しない」に抵触）。終了候補ノード自身が有効な閉じフェンス行を持ち、かつそのフェンス文字種が崩壊開始ノードと一致する場合は崩壊シグネチャの終了ノードとして扱わないfail-closed判定を追加した。この結果、崩壊終了フェンス跡が後続の別リストの崩壊フェンスを巻き込み、かつ両方が同じフェンス文字種を使うケースの再帰修復は拒否されるようになったが（既知の制約として許容）、テキスト内容自体は失われずMarkdown構文として誤って再解釈されることもない。2つの崩壊リストが異なるフェンス文字種を使う場合は拒否されず、両方とも正しく再帰的に修復される。

あわせて、U+200B退避のsentinelを単一固定文字から複数候補の動的選択に変更し、sentinel自体が本文と衝突するリスクを低減した。

### 欠陥4の第2実測シグネチャ（実Vault実測・2026-08-05）

実`sync --full`後にObsidianで実Vaultを目視確認したところ、上記の対応（実測日2026-08-02〜08-04）だけでは解消しない表示崩れが1件確認された。原因調査の結果、欠陥4には既知の「孤立codeノード型」（開始行のみインデント、本文行・閉じフェンス跡はインデントしない）とは別に、もう1つの実測シグネチャが存在することが判明した。

- **第2シグネチャ（paragraph吸収型）**: Notion Markdown APIは、番号付きリスト内のコードフェンスにおいて開始行だけでなく**閉じフェンス行もタブでインデントして出力する**ことがある。CommonMarkはタブを次のタブストップ（4の倍数列）まで展開するため、この閉じフェンス行は実効的に4スペース以上のインデントとなる。直前の本文行との間に空行がないため、CommonMarkのlazy continuationにより閉じフェンス行は独立したcodeノードにならず、直前のparagraphへ生文字列としてただ吸収される。さらに、閉じフェンス行の直後（空行なし）に別の本文行が続く場合、その本文行も同じparagraphへ吸収され、閉じフェンス行がparagraphの「途中」に位置することもある（実データで確認: 閉じフェンス行の直後に段落テキストが1行続き、その次に見出しが続くパターン）。この場合、第1シグネチャの検出ロジック（`isCollapsedFenceTerminator`、孤立codeノードを終了候補とする経路）が前提とする「孤立した終了候補ノード」自体がASTに存在しないため、既存の検出では捕捉できない。
- 対応として、崩壊開始の直後に連続する各paragraphの`position`範囲（生Markdown文字列のoffset範囲のみ。paragraphのinline構造・children配列は一切参照しない）を物理行単位でraw文字列として走査し、開始フェンスとraw indentation（タブ・スペースを区別、実効幅換算しない）が完全一致する閉じフェンス行を探す独立した経路（`src/transform/broken-code-fence.ts`の`tryRepairAbsorbedParagraphSignature`）を追加した。探索範囲全体を通して候補が複数見つかった場合はどれが本当の終端か判別できないためfail-closedとする。
- **pre-parse正規化との相互作用（重要な設計制約）**: 崩壊コードフェンスのcode本文は、初回parse時点ではcodeノードとして認識されないため、既存の`renameKnownUnderscoreTags`/`insertZeroWidthSpaceForBoldFlanking`が使う除外範囲（`collectUneditableRanges`、code/inlineCodeノードのみ対象）に含まれない。対応せず放置すると、pre-parse正規化がcode本文を書き換えてしまい（例: `<synced_block>`→`<synced-block>`への誤リネーム、`**`直後への意図しないU+200B挿入）、「code本文は元のNotion Markdownと完全一致する」という安全不変条件に違反する。pre-parse正規化より前の時点で、同じ崩壊シグネチャ判定ロジックをASTを書き換えずに範囲収集のみ行う形で先に実行し（`collectCollapsedCodeRangesDeep`）、崩壊code本文の範囲を事前確定してpre-parse正規化の除外範囲に追加する設計とした。詳細設計は`docs/adr/008-pre-parse-normalization-for-enhanced-markdown.md`を参照。

## Block API（フォールバック・補助）

- Markdown API だけで済ませられると仮定しない。以下で Block API を補助的に使う:
  - `truncated: true` / `unknown_block_ids` が存在 / `<unknown>` が出力される / Markdown 未対応ブロック
  - 添付ファイルの安定識別に block ID が必要なとき
  - child page / child database の正確な構造検出、内部リンク解決、ページ階層の正確な構築
- 子要素の列挙は `blocks.children.list`（ページネーションあり）。`child_page` / `child_database` ブロックで子ページ・子DBを検出する。

## Database / Data Source モデル（2026-03-11）

- **database はコンテナ**であり、複数の **data source**（レコードのテーブル）を保持する。
- `databases.query` は**レガシー**で、`2026-03-11` ヘッダ使用時は利用不可（呼ぶと警告/エラー）。代わりに `notion.dataSources.query({ data_source_id, ... })` を使う。
- `child_database` ブロックが参照する database を retrieve すると `data_sources` 配列（id 群）が得られる。linked view 経由で同じ data source を複数回発見しうるため **ID で重複排除**する。
- 実装とテストは `databases.retrieve({ database_id })` が `{ id, data_sources: [{ id, name }] }` を返す形状に依存する。mock clientもこの形状に合わせ、`NOTION_TEST_TOKEN`を設定できる環境ではread-only integration testで実API応答との一致を継続確認する。

## レート制限とエラー

- レート制限: 平均 **3 req/s / connection**（バースト許容）。加えてワークスペース単位の制限（プラン依存）。
- 超過時: **HTTP 429**（`error code: rate_limited`）。過負荷時: **HTTP 529**（`service_overload`）。`additional_data.rate_limit_reason` に理由。
- **`Retry-After` ヘッダ**（整数秒）が返る場合は必ず尊重する。それ以外は指数バックオフ + jitter。
- 本ツール既定: `request_rate_per_second: 2.5`, `concurrency: 2`（3 req/s をやや下回る安全側）。
- リトライ対象: 429 / 529 / 500 / 502 / 503 / 504 / ネットワークタイムアウト / 接続リセット。認証・権限・validation エラーは即分類し無駄なリトライをしない。
- ペイロード制約（主に書き込み側だが参考）: 最大 1000 block / 500KB。

## 一時 URL（添付ファイル）

- ファイル/画像の URL は署名付きの一時 URL。**最終 Markdown にそのまま保存してはならない**。
- クエリ文字列が変わっただけで別ファイル扱いしないため、差分判定には ETag / Last-Modified / Content-Length / content hash / block の `last_edited_time` を用いる。

## 削除・アーカイブの検出

- ページ/ブロック/データソースは `in_trash`（旧 `archived`）で trash 状態を判定できる。
- 「ルート配下から外れた」「親がルート外に出た」もツール側の census で検出する。ただし API 失敗（429/529/5xx/権限）を削除と誤認しないため、**census が完全成功したルートでのみ削除判定を許可**する（`deletion_allowed`）。
