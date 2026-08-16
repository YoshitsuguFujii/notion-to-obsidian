import { createHash } from 'node:crypto';
import { access, lstat, readFile } from 'node:fs/promises';
import type { AppConfig } from '../config/index.js';
import {
  applyPlannedPageAssets,
  assertAssetPathSafe,
  planPageAssets,
  type PlannedPageAssets,
} from '../assets/processor.js';
import { inspectAssetTargetForPlan } from '../assets/target.js';
import type { DownloadResult } from '../assets/http-downloader.js';
import {
  planResourcePaths,
  type PlannedResourcePath,
} from '../domain/path-plan.js';
import { DomainError, InfraError } from '../errors.js';
import { writeMarkdownAtomic } from '../filesystem/atomic-write.js';
import {
  inspectManagementMarker,
  markdownBody,
} from '../filesystem/management-marker.js';
import { moveManagedFile } from '../filesystem/mover.js';
import {
  assertNoSymlinkEscape,
  joinManagedPath,
} from '../filesystem/safe-path.js';
import { inspectUnsupportedSidecarTarget } from '../filesystem/unsupported-sidecar-target.js';
import { trashManagedFile } from '../filesystem/trash.js';
import type { RootCensus, CensusResource } from '../notion/census.js';
import type { BlockNode } from '../notion/blocks.js';
import type {
  StateStore,
  StoredResource,
  SyncMode,
  SyncRunCounts,
  AssetState,
  WarningState,
} from '../storage/state-store.js';
import { createFrontmatter } from '../transform/frontmatter.js';
import type { UnsupportedSidecar } from '../transform/unsupported.js';
import type { createLogger } from '../logging/index.js';
import { createDataSourceIndex } from '../transform/data-source-index.js';
import {
  convertDataSourceProperties,
  convertDataSourceProperty,
} from '../transform/data-source-properties.js';
import { transformEnhancedMarkdown } from '../transform/enhanced-markdown.js';
import { normalizeEmptyBlocks } from '../transform/normalize-empty-blocks.js';
import {
  buildIdToPathMap,
  resolveInternalLinks,
} from '../transform/obsidian-links.js';
import {
  replaceRetainedSignedUrls,
  replacementsMatch,
  unsafeOccurrencesMatch,
  type Replacement,
  type SignedUrlReplacementResult,
  type UnsafeOccurrence,
} from '../transform/signed-asset-urls.js';
import { planMissingResources } from './deletion-guard.js';
import { allocateOutputPaths } from './output-path-allocator.js';
import { validateSyncPlan, type SyncPlanAction } from './plan-validator.js';
import { reconcileResource, type ResourceFingerprint } from './reconciler.js';
import {
  planUnsupportedSidecars,
  type PlannedUnsupportedSidecar,
} from './unsupported-sidecar-plan.js';

const API_VERSION = '2026-03-11';
const TOOL_VERSION = '0.1.0';
// v6: rewriteAssetUrls の destination `&` エスケープ追加と autolink の通常リンク形式
// への変換により、これらの構文を含むページの生成物が変わる。
// v7: <table> HTML（Markdown 主経路）と table/table_row ブロック（Block API
// フォールバック経路）を Markdown テーブルへ変換するようになり、これらを含む
// ページの生成物が変わる。
// v8: table 変換を caption・セル間孤立テキスト・</table>後方の後続コンテンツ・
// <trfoo>等の類似タグを検出して安全側（生HTML維持/sidecar保全）へ倒す厳密パーサーへ
// 置き換え、Block APIフォールバック経路もtable_widthを検証するようになった。これら
// の形に該当していたページ（旧実装では黙って情報を落として変換していた）の生成物が
// 変わる。
// v9: Enhanced Markdown変換の欠陥5件を修正した。(1) synced_blockのタグ名文字化けを
// 解消し中身を展開、(2) table_of_contentsのタグ名文字化けを解消し削除、(3) span
// color/underline/discussion-urlsをObsidian向け記法へ変換、(4) 番号付きリスト内の
// 崩壊したコードフェンスを検出・修復、(5) 全角句読点に隣接する太字のエスケープ破損
// を修正。これらのパターンを含むページ（旧実装では文字化け・変換漏れ・破損のまま
// 出力していた）の生成物が変わる。
// v10: v9修正の残欠陥2件を修正した。(1) 崩壊コードフェンス検出が、4スペース
// インデントコードブロックを誤って崩壊シグネチャの終了ノードと認識し中身を
// 誤って吸収するケースを、生Markdown文字列上のfence marker検証（文字種・
// 長さの一致）で防止、(2) U+200B除去が、太字修復のために挿入した分だけで
// なくNotion本文に著者が元から書いていたU+200Bも区別なく削除していたのを、
// sentinel退避方式で著者記述分を保全するよう修正。これらのパターンを含む
// ページ（旧実装では本文の一部消失・不可視文字の消失のまま変換していた）
// の生成物が変わる。
// v11: v10修正の境界ケース2件を修正した。(1) 終了候補の先頭空白に上限が
// なかったため、4スペースインデントコードの内容が偶然fence marker風の
// 文字列で始まる場合に誤って終了ノードと認識し内容を消失させていたのを、
// 先頭空白0〜3文字に制限して防止、(2) 崩壊開始の直後に開始・終了フェンスが
// 揃った独立した正常なコードブロックが続く場合、そのコード内容が生Markdown
// 文字列として再parseされ通常のMarkdown構文として変換されてしまう
// （code内を変更しない安全不変条件に抵触）のを、終了候補自身が有効な
// 閉じフェンス行を持つ場合は崩壊シグネチャとして扱わないfail-closed方針に
// 変更して防止。あわせてU+200B退避のsentinelを単一固定文字から複数候補の
// 動的選択に変更し、sentinel文字自体が本文に既存する場合の衝突リスクを
// 低減した。これらのパターンを含むページの生成物が変わる。
// Phase 8（'11'→'12'）: 崩壊コードフェンス検出のタブインデント対応、
// 空行を挟んで分裂したcalloutブロックの結合対応。これらのパターンを
// 含むページの生成物が変わる。
// v13: '12'バンプ後に判明した残欠陥に対応してPhase 8の設計をさらに拡張した。
// 崩壊コードフェンスの終端検出を「paragraph最終行限定」から「paragraph内の
// 任意物理行を走査し候補一意性を判定する」方式へ拡張、pre-parse正規化
// （タグ名リネーム・太字flanking補正）より前に崩壊code本文の範囲を確定する
// pre-scanと保護範囲の整合性検証を追加、終了フェンス行がparagraph最終行と
// 一致する場合に誤ってfail-closedになっていた境界条件バグを修正した。
// これらのパターンを含むページの生成物が'12'時点からさらに変わる。
// Phase 9（'13'→'14'）: paragraph吸収型シグネチャの終了フェンス候補
// インデント判定を、raw文字列完全一致から実効幅一致（indentWidth）へ
// 拡張した。開始・終了フェンス行のタブ・スペース構成が異なるが実効幅は
// 一致するケース（実Vaultで確認済み）を含むページの生成物が変わる。
// Phase 10（'14'→'15'）: 空行を挟んで分裂したcalloutブロック
// （joinSplitCallouts）が巻き込んだ後続本文（trailing）に対し、
// 崩壊コードフェンス修復（repairBrokenCodeFences）を再帰適用するように
// なった。従来はtrailing内の崩壊コードフェンスが修復されず生の
// フェンス文字列が残っていたページの生成物が変わる。
// Phase 11（'15'→'16'）: リスト境界をまたぐcallout分裂（開始<callout>
// タグがリスト最後のlistItem内部にネストし、終了</callout>を含む
// ノードがそのリスト自体の直後の兄弟として出現するケース）を検出し、
// 結合・trailing修復するようになった。従来はこのパターンが検出されず
// 生HTMLのまま出力されていたページの生成物が変わる。
// Phase 12（'16'→'17'）: synced_blockの閉じタグ直後（空行なし）に
// 本文が続く場合、展開を諦めるfail-closedではなく、trailingを分離して
// 展開しつつtrailing自体を独立にpre-scan・修復するようになった。従来は
// このケースでsynced_block全体（巻き込んだtrailingを含む）が生HTMLの
// まま出力されていたページの生成物が変わる。
// v18: CommonMarkのHTMLブロックが複数のsynced_blockを吸収した場合も、
// 同名要素の入れ子を考慮して先頭要素と対応する閉じタグまでを展開する。
// 後続のsynced_blockを本文として誤って取り込んでいたページの生成物が変わる。
// v19: 同期ブロック参照タグと、段落中間でinline HTMLとして解釈される
// callout・同期ブロックを展開する。前後の本文を保ったままブロック境界を
// 復元できるため、従来生HTMLとして残っていたページの生成物が変わる。
// v20: 閉じタグ直後に空行がないcallout/synced_block/synced_block_referenceが
// CommonMarkのHTMLブロック(type 7)吸収により後続文書（見出し・リスト・
// 別の既知タグ等）を巻き込む問題と、リスト境界をまたぐsynced_block/
// synced_block_reference分裂（従来calloutのみ対応）を修正した。該当パターンを
// 含んでいたページの生成物が変わる。
// v21: callout/synced_block/synced_block_referenceのtrailing境界と、
// リスト内の崩壊コードフェンスの開始・終了が別々の処理単位（trailing
// 文字列と元文書の後続ノード）に分断されるケースを検出し、対応する
// 閉じフェンスを元文書側から探して単一のcodeブロックへ修復するように
// なった。従来は開始フェンスのみが未修復のまま残っていたページの
// 生成物が変わる。
// v22: 崩壊コードフェンスの閉じ候補インデント上限を、固定値3ではなく
// 開始フェンス自身の実測インデント幅に変更した。実Notion Markdown APIが
// 番号付きリスト内のコードフェンスをタブ（実効幅4）でインデントして
// 出力するケースを閉じ候補として検出できず、pre-scanで保護されずに
// fail-closedのまま残っていたページの生成物が変わる。
// v23: 階層B（HTML fragment/root境界をまたぐ崩壊コードフェンス）の
// 拡張機構を、番号付きリストに包まれないトップレベルのコードフェンス
// （callout/synced-block等が自身の中に開始・閉じタグを両方持ち、その
// 後続本文=trailingが崩壊フェンス開始で終わるケース）にも対応させた。
// あわせて拡張終端の自然な境界判定を、独立parse結果の先頭ノードが
// offset0から始まる場合限定から、先頭ノードまでの間が空行のみである
// 場合まで緩和した。従来list限定・offset0限定だったため未修復のまま
// 残っていたページの生成物が変わる。
// v24: callout/synced_blockのHTMLブロック(type 7)吸収が、コード本文内部の
// 空行（または空白のみの行）に到達するまで続き、正常なコードフェンスを
// 本文の途中で分断するケースを修復するようになった。未終端フェンスの
// 検出条件を空フェンス限定から「閉じフェンス行を自身の中に持たないcode
// ノード」へ広げ、拡張終端を対応する閉じフェンス行の行走査で求める。
// 該当パターンを含むページの生成物が変わる。
// v25: 上記の修復が、吸収を起こすcalloutの直前にリスト項目がある形にも
// 適用されるようになった。CommonMarkではHTMLブロック(type 7)は段落を
// 中断できないため、リスト項目の段落が開いたままだとcalloutは独立した
// htmlノードにならず、リストのlazy continuationとして開始フェンス行まで
// 飲み込まれる。pre-scanがこの経路で保護範囲を登録していなかったため
// 修復側のゲートが通らず未修復のまま残っていたページの生成物が変わる。
// v26: 上記の修復が、開始フェンス行がタブでインデントされ、リストの外で
// インデントコードブロックとしてparseされる形にも適用されるようになった。
// あわせて、アンダースコアを含む既知タグ（synced_block等）はリネーム前だと
// 有効なHTMLタグ名にならずpre-scanが発火しないため、リネーム後のテキストへ
// 2回目のpre-scanを行い保護範囲を補うようにした。どちらも欠けていると
// 修復側のゲートが通らず未修復のまま残っていたページの生成物が変わる。
// v27: CommonMarkのHTMLブロックが次の空行まで後続行を吸収する問題を、
// `<table>`にも適用するようにした。Notion Markdown APIは`</table>`の直後に
// 空行を出力しないため、テーブル本体と後続本文が同じhtmlノードへ入り、
// strict parserが「`</table>`の後ろに文字が残らない」条件を満たせず
// テーブルが変換されないままだった。既知タグの閉じタグ位置で本体と
// trailingを分離する処理を共通化し、対象へtableを加えた。テーブルを含む
// ページの生成物が変わる。
// v28: 上記の分離処理を`columns`にも適用した。columnsMarkdownは
// `</columns>`をlastIndexOfで探すため、HTMLブロック吸収で同じhtmlノードへ
// 入った後続本文を変換結果へ含めず捨てていた。columnsを含むページの
// 生成物が変わる。
// v35: 既知タグの本文にあるコードフェンスが空行を含む場合に、タグが展開されず
// コード本文が地の文として出力される欠陥を直した。HTMLブロックの吸収が空行で
// 終わり、閉じフェンスも閉じタグも後続の兄弟ノードへ落ちるため、閉じタグに
// 到達できずタグの展開が成立していなかった。pre-scanが確定した保護範囲を根拠に
// 元文書から要素全体を切り出して展開する。callout本文にコードブロックを持つ
// ページの生成物が変わる。
// v36: 閉じタグが後続リストの末尾項目へ吸収されたcallout等の既知タグが展開されず、
// 開始タグと閉じタグが生のまま残る欠陥を直した。開始タグはリストの最後の項目の
// 最後の子として探していたが、閉じタグは同じ配列の直接の兄弟しか見ておらず、
// 本文の末尾が箇条書きの場合に到達できなかった。閉じ側の探索を開始側と同じ深さに
// 揃える。本文が箇条書きで終わるcalloutを含むページの生成物が変わる。
// v37: リスト項目の中で開いたtableが表へ変換されず、生のHTMLが残る欠陥を直した。
// 字下げされた開始タグと`<colgroup>`だけがlistItemに残り、字下げのない`<tr>`以降が
// listの外の兄弟へ分かれるため、どちら側から見ても要素として完成していなかった。
// 元文書から要素全体を切り出して繋ぎ直し、strict table parserの受理を証拠とする。
// リスト項目内に表を置いたページの生成物が変わる。
// v38: HTMLブロックの吸収で分裂したコードフェンスが、修復されず地の文として
// 出力される欠陥を直した。原因は2つあり、どちらもpre-scanと修復側の非対称。
// (1) pre-scanがノード先頭のタグ名で走査対象を絞っており、type 6の`<tr>`や
// `<table>`から始まるノードを見ていなかった。保護範囲の確定が要求する証拠は
// 未終端フェンスと元文書側の閉じフェンスの2つでタグ名に依らないため、絞りを外した。
// (2) 保護範囲と修復側の照合がbyte一致で、字下げされたフェンスでは行頭とマーカー
// 先頭の1文字差で外れていた。扱う単位がフェンス行なので照合も行単位へ揃えた。
// リスト内に字下げしたコードフェンスを持つページの生成物が変わる。
// v39: 段落へ吸収されたcolumnsの後続に落ちたコードフェンスが修復されず、
// コード本文が地の文として出力される欠陥を直した。この分岐だけがtrailingを
// 座標系を持たない経路へ渡しており、元文書側の閉じフェンスまで伸ばす仕組みに
// 到達できなかった。他の既知タグ分岐と同じ形へ揃える。
// columnsを含むページの生成物が変わる。
// v40: callout・synced-block本文の構造行に残っていたタブ1文字を取り除いた。
// Notionは本文の各構造行の先頭へタブを付けて出力するが、これを残したまま
// `> `を付けるとCommonMarkがタブを4カラムのインデントと解釈し、callout内の
// 箇条書きもfenced codeも認識されなくなる（実Vaultで描画崩れを確認）。
// code本文と著者の意味的なインデントは保ち、構造インデントとして説明できない
// 本文とフェンス対応が一意に定まらない本文は従来出力のまま残す。
// タブ字下げされた本文を持つcalloutまたはsynced-blockを含むページの生成物が変わる。
// ロールバックする場合、この値を39へ戻すとprovenance比較が同一版と誤認して
// 再同期されないため、41以降の新しい値を割り当てる。
const TRANSFORM_VERSION = '40';
function signedUrlSafetyMessage(notionIds: ReadonlySet<string>): string {
  return `Cannot safely process retained Notion signed asset URLs on page ID(s): ${[...notionIds].sort().join(', ')}. One or more URLs could not be parsed, or their extent could not be determined from the surrounding syntax. A URL is only safe to process inside a Markdown link or image destination, an autolink such as <URL>, or a quoted HTML attribute; a bare URL is not, even when it is the whole value. In Notion, put the URL into one of those forms, then run sync --dry-run to verify the correction before syncing. Inside a code block, inline code, a page title, or a database property, none of those forms are available; remove the signed URL from that value or exclude the page from the sync instead.`;
}

interface LockBoundary {
  acquire(): Promise<void>;
  release(): Promise<void>;
}

interface RetrievedContent {
  markdown: string;
  warnings: Array<{ type: string; message: string }>;
  sidecars: UnsupportedSidecar[];
}

export interface OrchestratorDependencies {
  store: StateStore;
  lock: LockBoundary;
  census(rootId: string): Promise<RootCensus>;
  retrieveContent(pageId: string): Promise<RetrievedContent>;
  fetchDataSourceRows?(
    dataSourceId: string,
  ): Promise<Array<Record<string, unknown>>>;
  now(): string;
  runId(): string;
  recover?(dryRun: boolean): Promise<void>;
  retrieveBlocks?(pageId: string): Promise<BlockNode[]>;
  downloadAsset?(request: {
    url: URL;
    destination: string;
    maximumBytes: number;
  }): Promise<DownloadResult>;
  logger?: ReturnType<typeof createLogger>;
}

export interface SyncOptions {
  dryRun?: boolean;
  full?: boolean;
  pageId?: string;
  rootId?: string;
  strict?: boolean;
  allowLargeTrash?: boolean;
  verbose?: boolean;
}

export type OrchestratedAction =
  | {
      type: 'CREATE' | 'UPDATE' | 'MOVE' | 'TRASH' | 'UNCHANGED' | 'WARNING';
      notionId: string;
      stableKey?: never;
      path?: string;
      message?: string;
    }
  | {
      type: 'ASSET_DEFERRED';
      stableKey: string;
      notionId?: never;
      path: string;
      message?: never;
    };

export interface SyncResult {
  runId: string;
  dryRun: boolean;
  partial: boolean;
  partialFailure: boolean;
  actions: OrchestratedAction[];
  counts: SyncRunCounts;
}

interface PlannedContent {
  resource: CensusResource;
  path: PlannedResourcePath;
  body: string;
  bodyReplacements: Replacement[];
  bodyUnsafe: UnsafeOccurrence[];
  frontmatterTitle: string;
  contentHash: string;
  structureHash: string;
  warnings: Array<{ type: string; message: string }>;
  fingerprint: ResourceFingerprint;
  stored: StoredResource | undefined;
  reconciliation: ReturnType<typeof reconcileResource>;
  properties?: Readonly<Record<string, unknown>>;
  dataSourceIndex: boolean;
  assets: AssetState[];
  assetStateUpdates: AssetState[];
  assetWarnings: WarningState[];
  plannedSidecars: PlannedUnsupportedSidecar[];
  assetPlan?: PlannedPageAssets;
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

async function finalizePageBody(
  markdown: string,
  idToPath: ReadonlyMap<string, string>,
  resolveLinks: boolean,
): Promise<SignedUrlReplacementResult> {
  const linked = resolveLinks
    ? await resolveInternalLinks(markdown, idToPath)
    : markdown;
  return replaceRetainedSignedUrls(linked);
}

function configHash(config: AppConfig): string {
  return hash(
    JSON.stringify({
      roots: config.notion.roots,
      obsidian: config.obsidian,
      sync: config.sync,
    }),
  );
}

function mode(options: SyncOptions): SyncMode {
  if (options.pageId) return 'page';
  if (options.rootId) return 'root';
  if (options.full) return 'full';
  return 'incremental';
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    const message = error instanceof Error ? error.message : 'unknown error';
    throw new InfraError('storage', `Path inspection failed: ${message}`, {
      cause: error,
    });
  }
}

async function isSymbolicLink(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isSymbolicLink();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function zeroCounts(): SyncRunCounts {
  return { create: 0, update: 0, move: 0, trash: 0, unchanged: 0, error: 0 };
}

function assetFingerprint(assets: readonly AssetState[]): string {
  return assets
    .filter(({ cacheStatus }) => cacheStatus !== 'unverified')
    .map(({ stableKey, contentHash, etag, lastModified, size }) =>
      JSON.stringify({ stableKey, contentHash, etag, lastModified, size }),
    )
    .sort()
    .join('|');
}

function selectedAssetPlan(
  item: PlannedContent,
): PlannedPageAssets | undefined {
  const plan = item.assetPlan;
  if (!plan) return undefined;
  const { type, reasons } = item.reconciliation;
  if (
    type !== 'CREATE' &&
    type !== 'UPDATE' &&
    !(type === 'MOVE' && reasons.length > 1)
  ) {
    return undefined;
  }
  const force = reasons.some((reason) =>
    ['content', 'last_edited_time', 'asset'].includes(reason),
  );
  return {
    ...plan,
    downloads: plan.downloads.filter(({ cached }) => force || !cached),
  };
}

// stored 側は「そのresourceを最後に生成したときの」設定・変換ロジックのversionと比較する
// 必要がある。現在のTRANSFORM_VERSION/API_VERSIONをそのまま注入すると自分自身との比較に
// なり、変換ロジックやAPIバージョンを上げても既存resourceが再同期されない。
// provenance未設定（migration直後のNULL）は空文字列を使い、現在値と一致しないことで
// 一度だけの安全な再生成を強制する。
function storedFingerprint(
  stored: StoredResource | undefined,
  assets: readonly AssetState[],
): Parameters<typeof reconcileResource>[0] {
  if (!stored) return undefined;
  return {
    ...stored,
    configHash: stored.generatedConfigHash ?? '',
    transformVersion: stored.generatedTransformVersion ?? '',
    apiVersion: stored.generatedApiVersion ?? '',
    assetFingerprint: assetFingerprint(assets),
  };
}

export async function runSyncOrchestrator(
  config: AppConfig,
  options: SyncOptions,
  dependencies: OrchestratorDependencies,
): Promise<SyncResult> {
  const dryRun = options.dryRun ?? false;
  const runId = dependencies.runId();
  const startedAt = dependencies.now();
  const currentConfigHash = configHash(config);
  const counts = zeroCounts();
  const actions: OrchestratedAction[] = [];
  let beganRun = false;
  await dependencies.lock.acquire();
  try {
    dependencies.logger?.debug('sync started', {
      run_id: runId,
      action: dryRun ? 'plan' : 'apply',
    });
    if (dependencies.store.listUnfinishedRuns().length > 0) {
      await dependencies.recover?.(dryRun);
    }
    if (!dryRun) {
      dependencies.store.beginRun({
        runId,
        startedAt,
        mode: mode(options),
        configHash: currentConfigHash,
        apiVersion: API_VERSION,
        toolVersion: TOOL_VERSION,
        transformVersion: TRANSFORM_VERSION,
      });
      beganRun = true;
    }

    const validationRoots = config.notion.roots;
    const actionRoots = config.notion.roots.filter(
      (root) => !options.rootId || root.pageId === options.rootId,
    );
    const censuses: RootCensus[] = [];
    const pathCensuses: RootCensus[] = [];
    const dataSourceRows = new Map<
      string,
      Array<{ notionId: string; properties: Record<string, unknown> }>
    >();
    const rowProperties = new Map<string, Record<string, unknown>>();
    const sourceTitleById = new Map<string, string>();
    const titleReplacedCounts = new Map<string, number>();
    let titleUnsafeCount = 0;
    const titleUnsafeIds = new Set<string>();
    const seenDataSources = new Set<string>();
    for (const root of validationRoots) {
      const result = await dependencies.census(root.pageId);
      const pathResources = result.resources.map((resource) =>
        resource.notionId === root.pageId
          ? { ...resource, title: root.localName }
          : resource,
      );
      const pathExpanded = [...pathResources];
      for (const resource of pathResources) {
        if (
          resource.objectType !== 'database' ||
          !resource.dataSourceId ||
          seenDataSources.has(resource.dataSourceId) ||
          !dependencies.fetchDataSourceRows
        )
          continue;
        seenDataSources.add(resource.dataSourceId);
        const rows = await dependencies.fetchDataSourceRows(
          resource.dataSourceId,
        );
        const indexedRows: Array<{
          notionId: string;
          properties: Record<string, unknown>;
        }> = [];
        for (const row of rows) {
          const notionId = typeof row.id === 'string' ? row.id : undefined;
          const properties =
            row.properties && typeof row.properties === 'object'
              ? (row.properties as Record<string, unknown>)
              : undefined;
          if (!notionId || !properties) continue;
          const titleProperty = Object.values(properties).find(
            (property) =>
              property !== null &&
              typeof property === 'object' &&
              (property as Record<string, unknown>).type === 'title',
          );
          const convertedTitle = convertDataSourceProperty(titleProperty);
          const title =
            typeof convertedTitle === 'string' && convertedTitle.length > 0
              ? convertedTitle
              : notionId;
          const expandedRow: CensusResource = {
            notionId,
            objectType: 'page',
            title,
            parentId: resource.notionId,
            parentType: 'database',
            rootId: resource.rootId,
            lastEditedTime:
              typeof row.last_edited_time === 'string'
                ? row.last_edited_time
                : '',
            inTrash: row.in_trash === true || row.archived === true,
            url: typeof row.url === 'string' ? row.url : '',
          };
          pathExpanded.push(expandedRow);
          rowProperties.set(notionId, properties);
          indexedRows.push({ notionId, properties });
        }
        dataSourceRows.set(resource.notionId, indexedRows);
      }
      const finalizedPathExpanded = pathExpanded.map((resource) => {
        sourceTitleById.set(resource.notionId, resource.title);
        const finalizedTitle = replaceRetainedSignedUrls(resource.title);
        if (finalizedTitle.replacedCount > 0) {
          titleReplacedCounts.set(
            resource.notionId,
            (titleReplacedCounts.get(resource.notionId) ?? 0) +
              finalizedTitle.replacedCount,
          );
        }
        const unsafeCount =
          finalizedTitle.boundaryUndeterminedCount +
          finalizedTitle.unparseableSignedUrlCount;
        titleUnsafeCount += unsafeCount;
        if (unsafeCount > 0) titleUnsafeIds.add(resource.notionId);
        return { ...resource, title: finalizedTitle.markdown };
      });
      const expanded = finalizedPathExpanded.filter(
        (resource) => !options.pageId || resource.notionId === options.pageId,
      );
      if (actionRoots.some(({ pageId }) => pageId === root.pageId)) {
        censuses.push({ ...result, resources: expanded });
      }
      pathCensuses.push({ ...result, resources: finalizedPathExpanded });
    }

    if (titleUnsafeCount > 0) {
      throw new DomainError('safety', signedUrlSafetyMessage(titleUnsafeIds));
    }

    const rootIdByNotionId = new Map<string, string>();
    for (const census of pathCensuses) {
      for (const resource of census.resources) {
        const firstRootId = rootIdByNotionId.get(resource.notionId);
        if (firstRootId && firstRootId !== census.rootId) {
          throw new DomainError(
            'validation',
            `Sync cannot continue because Notion page ID ${resource.notionId} belongs to configured roots ${firstRootId} and ${census.rootId}. Remove overlapping roots from notion.roots so each page belongs to one root`,
          );
        }
        rootIdByNotionId.set(resource.notionId, census.rootId);
      }
    }
    const pathResourceById = new Map(
      pathCensuses.flatMap((census) =>
        census.resources.map((resource) => [resource.notionId, resource]),
      ),
    );

    const existing = dependencies.store.listResources();
    const existingAssets = dependencies.store.listAssets();
    const existingById = new Map(
      existing.map((resource) => [resource.notionId, resource]),
    );
    const allPaths: PlannedResourcePath[] = [];
    for (const census of pathCensuses) {
      const previousResolvedFilenames = new Map(
        existing
          .filter((resource) => resource.rootId === census.rootId)
          .map((resource) => [resource.notionId, resource.resolvedFilename]),
      );
      const paths = planResourcePaths(census.resources, {
        previousResolvedFilenames,
      });
      const resourcesById = new Map(
        census.resources.map((resource) => [resource.notionId, resource]),
      );
      allPaths.push(
        ...paths.map((path) => {
          const resource = resourcesById.get(path.notionId);
          if (resource?.objectType !== 'database' || !resource.dataSourceId)
            return path;
          return {
            ...path,
            expectedPath: `${path.expectedPath.replace(/\.md$/iu, '')}/_index.md`,
          };
        }),
      );
    }
    const outputPathAllocation = await allocateOutputPaths({
      paths: allPaths,
      existingById,
      managedRoot: config.obsidian.managedPath,
      exists,
    });
    const pathById = new Map(
      outputPathAllocation.paths.map((path) => [path.notionId, path]),
    );
    const idToPath = buildIdToPathMap(outputPathAllocation.paths);
    const collisionWarningsById = new Map<string, string[]>();
    for (const warning of outputPathAllocation.warnings) {
      collisionWarningsById.set(warning.notionId, [
        ...(collisionWarningsById.get(warning.notionId) ?? []),
        warning.message,
      ]);
    }
    const planned: PlannedContent[] = [];
    let warningCount = 0;
    let contentUnsafeCount = 0;
    const contentUnsafeIds = new Set<string>();
    for (const census of censuses) {
      for (const resource of census.resources) {
        const path = pathById.get(resource.notionId);
        if (!path) continue;
        const indexedRows = dataSourceRows.get(resource.notionId);
        const retrieved = indexedRows
          ? { markdown: '', warnings: [], sidecars: [] }
          : await dependencies.retrieveContent(resource.notionId);
        const sourceBody = indexedRows
          ? createDataSourceIndex({
              name: sourceTitleById.get(resource.notionId) ?? resource.title,
              notionUrl: resource.url,
              dataSourceId: resource.dataSourceId ?? resource.notionId,
              schema: Object.entries(indexedRows[0]?.properties ?? {}).map(
                ([name, property]) => {
                  const propertyType =
                    property !== null && typeof property === 'object'
                      ? (property as Record<string, unknown>).type
                      : undefined;
                  return {
                    name,
                    type:
                      typeof propertyType === 'string'
                        ? propertyType
                        : 'unknown',
                  };
                },
              ),
              rows: indexedRows.flatMap(({ notionId }) => {
                const rowPath = pathById.get(notionId);
                const rowResource = pathResourceById.get(notionId);
                return rowPath && rowResource
                  ? [
                      {
                        title:
                          sourceTitleById.get(notionId) ?? rowResource.title,
                        path: rowPath.expectedPath,
                      },
                    ]
                  : [];
              }),
              syncedAt: startedAt,
              notionId: resource.notionId,
            })
          : await transformEnhancedMarkdown(
              normalizeEmptyBlocks(retrieved.markdown),
            );
        let body = sourceBody;
        let plannedAssets: AssetState[] = [];
        const assetStateUpdates: AssetState[] = [];
        let assetWarnings: WarningState[] = [];
        let plannedAssetPlan: PlannedPageAssets | undefined;
        if (
          !indexedRows &&
          dependencies.retrieveBlocks &&
          dependencies.downloadAsset
        ) {
          const blocks = await dependencies.retrieveBlocks(resource.notionId);
          const assetPlan = await planPageAssets(
            {
              pageId: resource.notionId,
              markdown: body,
              pagePath: path.expectedPath,
              blocks,
              managedRoot: config.obsidian.managedPath,
              runId,
              now: startedAt,
              maximumBytes: config.sync.maximum_asset_size_mb * 1024 * 1024,
              notionAssetAllowedContentTypes:
                config.sync.notion_asset_allowed_content_types,
              notionAssetAllowedExtensions:
                config.sync.notion_asset_allowed_extensions,
              externalAssetAllowedContentTypes:
                config.sync.external_asset_allowed_content_types,
              externalAssetAllowedExtensions:
                config.sync.external_asset_allowed_extensions,
              downloadExternalAssets: config.sync.download_external_assets,
            },
            {
              getAsset: (stableKey) => dependencies.store.getAsset(stableKey),
            },
          );
          body = assetPlan.markdown;
          plannedAssets = assetPlan.assets;
          assetWarnings = assetPlan.warnings;
          plannedAssetPlan = assetPlan;
        }
        const finalizedBody = await finalizePageBody(
          body,
          idToPath,
          !indexedRows,
        );
        body = finalizedBody.markdown;
        const bodyReplacedCount = finalizedBody.replacedCount;
        const bodyBoundaryUndeterminedCount =
          finalizedBody.boundaryUndeterminedCount;
        const bodyUnparseableSignedUrlCount =
          finalizedBody.unparseableSignedUrlCount;
        const bodyReplacements = finalizedBody.replacements;
        const bodyUnsafe = finalizedBody.unsafe;
        const contentHash = hash(body);
        const structureHash = hash(
          JSON.stringify({
            rootId: resource.rootId,
            parentId: resource.parentId,
            expectedPath: path.expectedPath,
          }),
        );
        const fingerprint: ResourceFingerprint = {
          notionId: resource.notionId,
          title: resource.title,
          ...(resource.parentId ? { parentId: resource.parentId } : {}),
          rootId: resource.rootId,
          lastEditedTime: resource.lastEditedTime,
          expectedPath: path.expectedPath,
          resolvedFilename: path.resolvedFilename,
          contentHash,
          structureHash,
          configHash: currentConfigHash,
          transformVersion: TRANSFORM_VERSION,
          apiVersion: API_VERSION,
          assetFingerprint: assetFingerprint(plannedAssets),
        };
        const stored = existingById.get(resource.notionId);
        const rawProperties = rowProperties.get(resource.notionId);
        const convertedProperties = rawProperties
          ? convertDataSourceProperties(rawProperties, idToPath)
          : undefined;
        const properties = convertedProperties?.properties;
        const unsafeCount =
          bodyBoundaryUndeterminedCount +
          bodyUnparseableSignedUrlCount +
          (convertedProperties?.boundaryUndeterminedCount ?? 0) +
          (convertedProperties?.unparseableSignedUrlCount ?? 0);
        contentUnsafeCount += unsafeCount;
        if (unsafeCount > 0) contentUnsafeIds.add(resource.notionId);
        const finalizedTitle = replaceRetainedSignedUrls(resource.title);
        const propertyReplacedCount =
          (convertedProperties?.replacedCount ?? 0) +
          (indexedRows
            ? 0
            : (titleReplacedCounts.get(resource.notionId) ?? 0)) +
          finalizedTitle.replacedCount;
        const signedUrlReplacedCount =
          bodyReplacedCount + propertyReplacedCount;
        if (signedUrlReplacedCount > 0) {
          assetWarnings = [
            ...assetWarnings,
            {
              runId,
              resourceId: resource.notionId,
              warningType: 'asset_signed_url_replaced',
              message: `Replaced ${signedUrlReplacedCount} retained Notion signed asset URL occurrence(s) with stable references.`,
              createdAt: startedAt,
            },
          ];
        }
        let reconciliation = reconcileResource(
          storedFingerprint(
            stored,
            existingAssets.filter(({ pageId }) => pageId === resource.notionId),
          ),
          fingerprint,
        );
        if (options.full && stored && reconciliation.type === 'UNCHANGED') {
          reconciliation = { ...reconciliation, type: 'UPDATE' };
        }
        if (stored && !indexedRows && reconciliation.type === 'UNCHANGED') {
          const targetPath = joinManagedPath(
            config.obsidian.managedPath,
            path.expectedPath,
          );
          if (!(await exists(targetPath))) {
            reconciliation = { ...reconciliation, type: 'UPDATE' };
          } else {
            const localContent = await readFile(targetPath, 'utf8');
            const marker = inspectManagementMarker({
              managedRoot: config.obsidian.managedPath,
              filePath: targetPath,
              content: localContent,
              stored,
            });
            const localBody = markdownBody(localContent);
            const localHash =
              localBody === undefined ? undefined : hash(localBody);
            if (!marker.managed || localHash !== stored.contentHash) {
              reconciliation = { ...reconciliation, type: 'UPDATE' };
            }
          }
        }
        const warnings = [
          ...retrieved.warnings,
          ...(collisionWarningsById.get(resource.notionId) ?? []).map(
            (message) => ({ type: 'move_collision', message }),
          ),
        ];
        warningCount += warnings.length + assetWarnings.length;
        const plannedSidecars = planUnsupportedSidecars({
          managedRoot: config.obsidian.managedPath,
          pageId: resource.notionId,
          sidecars: retrieved.sidecars,
        });
        const plannedItem: PlannedContent = {
          resource,
          path,
          body,
          bodyReplacements,
          bodyUnsafe,
          frontmatterTitle: finalizedTitle.markdown,
          contentHash,
          structureHash,
          warnings,
          fingerprint,
          stored,
          reconciliation,
          ...(properties ? { properties } : {}),
          dataSourceIndex: Boolean(indexedRows),
          assets: plannedAssets,
          assetStateUpdates,
          assetWarnings,
          plannedSidecars,
          ...(plannedAssetPlan ? { assetPlan: plannedAssetPlan } : {}),
        };
        planned.push(plannedItem);
        actions.push({
          type: reconciliation.type,
          notionId: resource.notionId,
          path: path.expectedPath,
        });
        for (const warning of assetWarnings) {
          actions.push({
            type: 'WARNING',
            notionId: resource.notionId,
            message: warning.message,
          });
        }
        if (dryRun) {
          const assetPlan = selectedAssetPlan(plannedItem);
          for (const download of assetPlan?.downloads ?? []) {
            await assertAssetPathSafe(
              config.obsidian.managedPath,
              download.target.absolutePath,
            );
            if (
              (await inspectAssetTargetForPlan(download.target)) === 'deferred'
            ) {
              actions.push({
                type: 'ASSET_DEFERRED',
                stableKey: download.target.stableKey,
                path: download.target.localPath,
              });
            }
          }
        }
      }
      actions.push(
        ...census.warnings.map((warning) => ({
          type: 'WARNING' as const,
          notionId: warning.resourceId,
          message: warning.message,
        })),
      );
      warningCount += census.warnings.length;
    }

    const globallySeenIds = new Set(
      censuses.flatMap(({ resources }) =>
        resources.map(({ notionId }) => notionId),
      ),
    );
    const configuredRootIds = new Set(
      config.notion.roots.map(({ pageId }) => pageId),
    );
    const removedRootCensuses: RootCensus[] = options.rootId
      ? []
      : dependencies.store
          .listRoots()
          .filter(
            ({ rootPageId, lastSuccessfulCensus }) =>
              !configuredRootIds.has(rootPageId) &&
              lastSuccessfulCensus !== undefined,
          )
          .map(({ rootPageId }) => ({
            rootId: rootPageId,
            status: 'complete',
            deletionAllowed: true,
            resources: [],
            warnings: [],
          }));
    const trashPlans = [
      ...censuses.map((census) => ({
        census,
        plan: planMissingResources({
          root: census,
          existing,
          mode: mode(options),
          graceRuns: config.sync.deletion_grace_runs,
          globallySeenIds,
        }),
      })),
      ...removedRootCensuses.map((census) => ({
        census,
        plan: planMissingResources({
          root: census,
          existing,
          mode: mode(options),
          graceRuns: config.sync.deletion_grace_runs,
          globallySeenIds,
          missingReason: 'root_removed_from_config',
        }),
      })),
    ];
    for (const { plan } of trashPlans) {
      for (const candidate of plan.trash) {
        const stored = existingById.get(candidate.notionId);
        if (stored?.localPath) {
          actions.push({
            type: 'TRASH',
            notionId: candidate.notionId,
            path: stored.localPath,
          });
        }
      }
    }

    if (contentUnsafeCount > 0) {
      throw new DomainError('safety', signedUrlSafetyMessage(contentUnsafeIds));
    }

    const validationActions: SyncPlanAction[] = [];
    for (const item of planned) {
      const targetPath = joinManagedPath(
        config.obsidian.managedPath,
        item.path.expectedPath,
      );
      if (
        item.reconciliation.type === 'CREATE' ||
        item.reconciliation.type === 'UPDATE'
      ) {
        let targetState: 'absent' | 'managed' | 'unmanaged' = 'absent';
        if (await exists(targetPath)) {
          const content = await readFile(targetPath, 'utf8');
          targetState = inspectManagementMarker({
            managedRoot: config.obsidian.managedPath,
            filePath: targetPath,
            content,
            stored: item.stored,
          }).managed
            ? 'managed'
            : 'unmanaged';
        }
        validationActions.push({
          type: 'WRITE',
          notionId: item.resource.notionId,
          targetPath,
          targetState,
        });
      } else if (
        item.reconciliation.type === 'MOVE' &&
        item.stored?.localPath
      ) {
        validationActions.push({
          type: 'MOVE',
          notionId: item.resource.notionId,
          sourcePath: joinManagedPath(
            config.obsidian.managedPath,
            item.stored.localPath,
          ),
          targetPath,
          managed: true,
        });
      }
      for (const sidecar of item.plannedSidecars) {
        await assertNoSymlinkEscape(
          { isSymbolicLink },
          config.obsidian.managedPath,
          sidecar.targetPath,
        );
        const inspection = await inspectUnsupportedSidecarTarget({
          managedRoot: config.obsidian.managedPath,
          targetPath: sidecar.targetPath,
          expectedPageId: sidecar.pageId,
          expectedSidecarId: sidecar.sidecarId,
          storedPage: item.stored,
        });
        if (inspection.kind === 'not-regular') {
          throw new DomainError(
            'safety',
            'Unsupported sidecar target is not a regular file; inspect or remove the conflicting path before syncing',
          );
        }
        if (inspection.kind === 'unreadable') {
          throw new InfraError(
            'storage',
            'Unsupported sidecar target cannot be read; inspect its permissions before syncing',
          );
        }
        validationActions.push({
          type: 'WRITE',
          notionId: sidecar.actionId,
          targetPath: sidecar.targetPath,
          targetState:
            inspection.kind === 'owned'
              ? 'managed'
              : inspection.kind === 'unmanaged'
                ? 'unmanaged'
                : 'absent',
        });
      }
    }
    for (const { plan } of trashPlans) {
      for (const candidate of plan.trash) {
        const stored = existingById.get(candidate.notionId);
        if (stored?.localPath) {
          validationActions.push({
            type: 'TRASH',
            notionId: candidate.notionId,
            sourcePath: joinManagedPath(
              config.obsidian.managedPath,
              stored.localPath,
            ),
            managed: true,
          });
        }
      }
    }
    await validateSyncPlan({
      managedRoot: config.obsidian.managedPath,
      vaultRoot: config.obsidian.vaultPath,
      censusComplete: censuses.every(
        ({ status, deletionAllowed }) =>
          status === 'complete' && deletionAllowed,
      ),
      managedResourceCount: existing.length,
      allowLargeTrash: options.allowLargeTrash ?? false,
      maximumTrashRatio: config.sync.maximum_trash_ratio,
      maximumTrashCount: config.sync.maximum_trash_count,
      actions: validationActions,
    });

    if (!dryRun) {
      for (const root of actionRoots) {
        const census = censuses.find(({ rootId }) => rootId === root.pageId);
        if (!census) continue;
        dependencies.store.upsertRoot({
          rootPageId: root.pageId,
          localName: root.localName,
          status: census.status,
          ...(census.status === 'complete'
            ? { lastSuccessfulCensus: startedAt }
            : {}),
          lastSeenRunId: runId,
        });
      }
      for (const item of planned) {
        const type = item.reconciliation.type;
        if (type === 'MOVE' && item.stored?.localPath) {
          await moveManagedFile({
            managedRoot: config.obsidian.managedPath,
            sourcePath: item.stored.localPath,
            targetPath: item.path.expectedPath,
            stored: item.stored,
          });
        }
        const absolutePath = joinManagedPath(
          config.obsidian.managedPath,
          item.path.expectedPath,
        );
        // 純粋なMOVE（reasons が local_path のみ）は本文・frontmatterを再生成せず
        // ファイルを移動するだけなので、生成provenance（config/transform/apiのversion）を
        // 更新しない。MOVEと本文変更が同時に起きた場合はここが true になる。
        const shouldRegenerateBody =
          type === 'CREATE' ||
          type === 'UPDATE' ||
          (type === 'MOVE' && item.reconciliation.reasons.length > 1);
        if (shouldRegenerateBody) {
          const assetPlan = selectedAssetPlan(item);
          if (assetPlan && dependencies.downloadAsset) {
            const processed = await applyPlannedPageAssets(
              {
                managedRoot: config.obsidian.managedPath,
                runId,
                now: startedAt,
                maximumBytes: config.sync.maximum_asset_size_mb * 1024 * 1024,
              },
              assetPlan,
              {
                download: (request) => dependencies.downloadAsset!(request),
              },
            );
            const finalizedBody = await finalizePageBody(
              processed.markdown,
              idToPath,
              true,
            );
            // 件数だけの比較では「同じ件数でも別のURLを置換した」を見逃す。置換元URLのhash・
            // 置換後の値・構文分類の多重集合で比較する（offsetはアセット処理で正当にずれうる
            // ため比較対象に含めない）。
            if (
              !replacementsMatch(
                finalizedBody.replacements,
                item.bodyReplacements,
              ) ||
              !unsafeOccurrencesMatch(finalizedBody.unsafe, item.bodyUnsafe)
            ) {
              throw new DomainError(
                'safety',
                'Signed asset URL finalization changed between Plan and Apply. Run a dry-run again before retrying the sync.',
              );
            }
            item.body = finalizedBody.markdown;
            item.assets = processed.assets;
            item.assetStateUpdates = processed.assetStateUpdates;
            // Apply の戻り値は Apply 中の警告だけなので、Plan で保持した警告へ追加する。
            item.assetWarnings = [...item.assetWarnings, ...processed.warnings];
            warningCount += processed.warnings.length;
          }
          item.contentHash = hash(item.body);
          const frontmatter = item.dataSourceIndex
            ? ''
            : createFrontmatter({
                notionId: item.resource.notionId,
                notionUrl: item.resource.url,
                notionRootId: item.resource.rootId,
                notionParentId: item.resource.parentId ?? null,
                notionObjectType: item.resource.objectType,
                notionLastEditedTime: item.resource.lastEditedTime,
                syncedAt: startedAt,
                title: item.frontmatterTitle,
                contentHash: item.contentHash,
                ...(item.properties ? { properties: item.properties } : {}),
              });
          await writeMarkdownAtomic(
            absolutePath,
            `${frontmatter}${item.body}`,
            type === 'CREATE' || type === 'UPDATE'
              ? {
                  managedRoot: config.obsidian.managedPath,
                  ownership: {
                    kind: 'markdown-marker',
                    stored: item.stored,
                  } as const,
                }
              : { managedRoot: config.obsidian.managedPath },
          );
        }
        for (const sidecar of item.plannedSidecars) {
          await writeMarkdownAtomic(sidecar.targetPath, sidecar.content, {
            managedRoot: config.obsidian.managedPath,
            ownership: {
              kind: 'unsupported-sidecar',
              expectedPageId: sidecar.pageId,
              expectedSidecarId: sidecar.sidecarId,
              storedPage: item.stored,
            },
          });
        }
        if (type !== 'UNCHANGED') {
          dependencies.store.transaction(() => {
            dependencies.store.upsertResource({
              notionId: item.resource.notionId,
              objectType: item.resource.objectType,
              rootId: item.resource.rootId,
              ...(item.resource.parentId
                ? { parentId: item.resource.parentId }
                : {}),
              title: item.resource.title,
              localPath: item.path.expectedPath,
              expectedPath: item.path.expectedPath,
              resolvedFilename: item.path.resolvedFilename,
              lastEditedTime: item.resource.lastEditedTime,
              lastSeenRunId: runId,
              inTrash: false,
              status: 'active',
              contentHash: item.contentHash,
              structureHash: item.structureHash,
              ...(shouldRegenerateBody
                ? {
                    generatedConfigHash: currentConfigHash,
                    generatedTransformVersion: TRANSFORM_VERSION,
                    generatedApiVersion: API_VERSION,
                  }
                : {}),
              missingCount: 0,
              createdAt: item.stored?.createdAt ?? startedAt,
              updatedAt: startedAt,
            });
            // Plan 由来の asset（cached adoption）と Apply で確定した最終状態を
            // stable key ごとに1件へまとめて upsert する。同じ key を2回書かない。
            // Apply の確定状態（assetStateUpdates）を後に set して Plan 時点の状態
            // より優先する。並べ替えるとこの優先関係が壊れるため順序を保つこと。
            const assetsByStableKey = new Map<string, AssetState>();
            for (const asset of item.assets) {
              assetsByStableKey.set(asset.stableKey, asset);
            }
            for (const asset of item.assetStateUpdates) {
              assetsByStableKey.set(asset.stableKey, asset);
            }
            for (const asset of assetsByStableKey.values()) {
              dependencies.store.upsertAsset(asset);
            }
          });
        }
        for (const warning of [
          ...item.warnings.map((value) => ({
            runId,
            resourceId: item.resource.notionId,
            warningType: value.type,
            message: value.message,
            createdAt: startedAt,
          })),
          ...item.assetWarnings,
        ]) {
          dependencies.store.insertWarning(warning);
        }
        counts[type.toLowerCase() as keyof SyncRunCounts] += 1;
        dependencies.logger?.debug('sync action', {
          run_id: runId,
          resource_id: item.resource.notionId,
          action: type,
          local_path: item.path.expectedPath,
        });
      }
      for (const census of censuses) {
        for (const warning of census.warnings) {
          dependencies.store.insertWarning({
            runId,
            ...(dependencies.store.getResource(warning.resourceId)
              ? { resourceId: warning.resourceId }
              : {}),
            warningType: warning.type,
            message: warning.message,
            createdAt: startedAt,
          });
          dependencies.logger?.warn(warning.message, {
            run_id: runId,
            resource_id: warning.resourceId,
            warning_type: warning.type,
          });
        }
      }
      for (const { plan } of trashPlans) {
        for (const update of plan.updates) {
          dependencies.store.updateResourceMissingState(update.notionId, {
            missingCount: update.missingCount,
            status: update.missingCount > 0 ? 'missing' : 'active',
          });
        }
        for (const candidate of plan.trash) {
          const stored = dependencies.store.getResource(candidate.notionId);
          if (!stored?.localPath) continue;
          await trashManagedFile({
            managedRoot: config.obsidian.managedPath,
            sourcePath: stored.localPath,
            notionId: stored.notionId,
            stored,
            reason: candidate.reason,
            date: startedAt.slice(0, 10),
            onTrashed: ({ trashPath, reason }) =>
              dependencies.store.upsertResource({
                ...stored,
                localPath: trashPath,
                inTrash: true,
                status: 'tombstoned',
                tombstonedAt: startedAt,
                trashReason: reason,
                updatedAt: startedAt,
              }),
          });
          counts.trash += 1;
        }
      }
      dependencies.store.finishRun({
        runId,
        finishedAt: dependencies.now(),
        success: true,
        partial: censuses.some(({ status }) => status === 'partial'),
        counts,
      });
    } else {
      for (const action of actions) {
        const key = action.type.toLowerCase();
        if (key in counts) counts[key as keyof SyncRunCounts] += 1;
      }
    }
    return {
      runId,
      dryRun,
      partial: censuses.some(({ status }) => status === 'partial'),
      partialFailure: Boolean(options.strict && warningCount > 0),
      actions,
      counts,
    };
  } catch (error) {
    if (beganRun) {
      dependencies.store.finishRun({
        runId,
        finishedAt: dependencies.now(),
        success: false,
        partial: true,
        counts: { ...counts, error: counts.error + 1 },
      });
    }
    throw error;
  } finally {
    await dependencies.lock.release();
  }
}
