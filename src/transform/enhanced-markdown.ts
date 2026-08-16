import type { List, PhrasingContent, Root, RootContent } from 'mdast';
import type { Parent } from 'unist';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkStringify from 'remark-stringify';
import {
  unicodePunctuation,
  unicodeWhitespace,
} from 'micromark-util-character';
import { buildMarkdownTableText } from './table-markdown.js';
import {
  closesFence,
  fencedCodeLineFlags,
  fencedCodeLineKinds,
  openingFence,
} from './fence-scanner.js';
import type { FenceLineKind } from './fence-scanner.js';
import {
  collectCollapsedCodeRangesDeep,
  findKnownTagCloseTrailingRange,
  findExtendedClosingFenceEnd,
  findNestedUnclosedOpenTagHtml,
  findSplitKnownBlockAfterList,
  findUnterminatedFenceStart,
  mergeProbeProtectedRanges,
  overlapsPartially,
  repairBrokenCodeFences,
  stripPositionsDeep,
  validateProtectedRanges,
  type ProtectedRange,
  type UnterminatedFenceStart,
} from './broken-code-fence.js';

interface Range {
  start: number;
  end: number;
}

interface PositionedNode {
  type: string;
  position?: { start: { offset?: number }; end: { offset?: number } };
  children?: PositionedNode[];
}

const parseOnlyProcessor = unified().use(remarkParse).use(remarkGfm);

// code / inlineCode ノードの位置範囲。この範囲内の文字列はpre-parseの
// アンダースコア入りタグ名リネームで一切書き換えない（AGENTS.mdの安全
// 不変条件：code/inline code内を正規表現で壊さない）。stringifyは行わず
// 位置情報だけを取る（signed-asset-urls.tsのdestinationTokenSpans方式を踏襲）。
function collectUneditableRanges(markdown: string): Range[] {
  const ranges: Range[] = [];
  const collect = (node: PositionedNode): void => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (
      (node.type === 'code' || node.type === 'inlineCode') &&
      start !== undefined &&
      end !== undefined
    )
      ranges.push({ start, end });
    for (const child of node.children ?? []) collect(child);
  };
  collect(parseOnlyProcessor.parse(markdown) as PositionedNode);
  return ranges;
}

function isWithinRange(index: number, ranges: readonly Range[]): boolean {
  return ranges.some((range) => index >= range.start && index < range.end);
}

// remarkのHTMLタグ名判定はアンダースコアを許可しないため、Notionが直接
// 出力するアンダースコア入りタグ名（synced_block, table_of_contents）は
// HTMLノードとして認識されず、地の文としてエスケープされ破損する。
// 既知タグ名のみをホワイトリストでリネームし、remarkがHTMLとして正しく
// 認識できる形にする。code/inlineCode内の同名文字列は書き換えない。
const knownUnderscoreTagNames = [
  'synced_block',
  'synced_block_reference',
  'table_of_contents',
] as const;
const syncedBlockTagNames = ['synced-block', 'synced-block-reference'] as const;
const inlineKnownTagNames = ['callout', ...syncedBlockTagNames] as const;
type InlineKnownTagName = (typeof inlineKnownTagNames)[number];

// 既知タグの閉じタグ位置で本体とtrailingを分離してよいタグ。CommonMarkの
// HTMLブロックは次の空行まで後続行を無条件に吸収するため、閉じタグ直後に
// 空行が無いと、本来別ブロックである後続内容が同じhtmlノードへ入り込む。
// 分離してよいのは、このツール自身が意味を理解して変換する既知タグに限る。
// 任意のHTML（著者記述のdiv/section/details等）まで広げると、「未知は保持」
// 「判断できなければfail-closed」という方針を崩すため、明示的なallowlistに
// 限定する。
const KNOWN_TRAILING_SPLIT_TAG_NAMES = [
  ...inlineKnownTagNames,
  'table',
  'columns',
] as const;
type KnownTrailingSplitTagName =
  (typeof KNOWN_TRAILING_SPLIT_TAG_NAMES)[number];

// `externalProtectedRanges`は、崩壊コードフェンスのcode本文として
// pre-scan（collectCollapsedCodeRangesDeep）で事前確定した範囲。
// code/inlineCodeノードとして未認識のため`collectUneditableRanges`の
// 除外範囲に含まれないが、pre-parse正規化の対象外とする必要がある
// （「code本文は元のNotion Markdownと完全一致する」という不変条件）。
// この関数はアンダースコア→ハイフンの1文字対1文字置換のみで文字数を
// 変えないため、呼び出し元は戻り値の文字列に対して同じoffsetの
// 保護範囲をそのまま再利用できる。
function renameKnownUnderscoreTags(
  markdown: string,
  externalProtectedRanges: readonly Range[],
): string {
  if (!knownUnderscoreTagNames.some((name) => markdown.includes(name)))
    return markdown;
  let uneditableRanges: Range[];
  try {
    uneditableRanges = [
      ...collectUneditableRanges(markdown),
      ...externalProtectedRanges,
    ];
  } catch {
    // 除外範囲を確定できない場合、code内を誤って書き換えるより
    // 安全側に倒してリネーム自体を行わない。
    return markdown;
  }
  const pattern = new RegExp(
    `</?(${knownUnderscoreTagNames.join('|')})\\b`,
    'g',
  );
  let result = '';
  let cursor = 0;
  for (const match of markdown.matchAll(pattern)) {
    const index = match.index;
    if (isWithinRange(index, uneditableRanges)) continue;
    const tagName = match[1]!;
    const renamed = match[0].replace(tagName, tagName.replaceAll('_', '-'));
    result += markdown.slice(cursor, index) + renamed;
    cursor = index + match[0].length;
  }
  return result + markdown.slice(cursor);
}

const ZERO_WIDTH_SPACE = '\u200B';

// CommonMarkのflanking規則では、`**`の直後が（Unicode）句読点かつ直前が
// 空白・句読点でない場合、開始デリミタになれずエスケープされる
// （例: 「限り**、実行時に...**」の1つ目の**）。micromarkが実際の判定に
// 使うunicodePunctuation/unicodeWhitespaceをそのまま再利用し、判定基準の
// ズレによる誤検出を避ける。該当箇所の`**`直後にU+200B（ゼロ幅スペース）
// を挿入し、直後の文字を句読点以外に見せることでleft-flankingを成立させる。
// U+200Bはstringify後に除去する（removeZeroWidthSpaces）。
interface BoldFlankingResult {
  text: string;
  adjustedProtectedRanges: ProtectedRange[];
}

// U+200B挿入は文字数を増やすため、挿入位置より後ろの保護範囲offsetは
// ズレる。挿入位置リスト（元markdown基準、昇順）を使い、offset以下の
// 挿入位置の個数だけシフトした新しいoffsetを計算する。
function adjustOffsetForInsertions(
  offset: number,
  insertionPoints: readonly number[],
): number {
  let shift = 0;
  for (const point of insertionPoints) {
    if (point <= offset) shift += 1;
    else break;
  }
  return offset + shift;
}

// `externalProtectedRanges`（pre-scanで確定した崩壊code本文の範囲、
// renameKnownUnderscoreTags適用後も同じoffset）内の`**`はU+200B挿入
// 対象から除外する。挿入によって後続offsetがズレるため、戻り値では
// externalProtectedRangesをズレた分だけ調整した新しいoffsetで返す
// （呼び出し元がこれをrepairBrokenCodeFencesの本修復判定に使う）。
function insertZeroWidthSpaceForBoldFlanking(
  markdown: string,
  externalProtectedRanges: readonly ProtectedRange[],
): BoldFlankingResult {
  if (!markdown.includes('**'))
    return {
      text: markdown,
      adjustedProtectedRanges: [...externalProtectedRanges],
    };
  let uneditableRanges: Range[];
  try {
    uneditableRanges = [
      ...collectUneditableRanges(markdown),
      ...externalProtectedRanges,
    ];
  } catch {
    return {
      text: markdown,
      adjustedProtectedRanges: [...externalProtectedRanges],
    };
  }
  const insertionPoints: number[] = [];
  for (const match of markdown.matchAll(/\*\*/gu)) {
    const index = match.index;
    if (isWithinRange(index, uneditableRanges)) continue;
    const afterChar = markdown[index + 2];
    if (
      afterChar === undefined ||
      !unicodePunctuation(afterChar.codePointAt(0)!)
    )
      continue;
    const beforeChar = index > 0 ? markdown[index - 1] : undefined;
    if (beforeChar === undefined) continue;
    const beforeCode = beforeChar.codePointAt(0)!;
    if (unicodeWhitespace(beforeCode) || unicodePunctuation(beforeCode))
      continue;
    insertionPoints.push(index + 2);
  }
  if (insertionPoints.length === 0)
    return {
      text: markdown,
      adjustedProtectedRanges: [...externalProtectedRanges],
    };
  // 防御的チェック: isWithinRangeによる除外が正しく機能していれば
  // 到達しない想定だが、万一保護範囲の内部（半開区間[start, end)）へ
  // 挿入しようとしていた場合は実装のバグとみなし、補正全体を中止して
  // 未変更のmarkdownを返す（code本文を書き換えるより安全）。
  const insertedIntoProtectedRange = insertionPoints.some((point) =>
    externalProtectedRanges.some(
      (range) => point >= range.start && point < range.end,
    ),
  );
  if (insertedIntoProtectedRange)
    return {
      text: markdown,
      adjustedProtectedRanges: [...externalProtectedRanges],
    };
  let result = '';
  let cursor = 0;
  for (const point of insertionPoints) {
    result += markdown.slice(cursor, point) + ZERO_WIDTH_SPACE;
    cursor = point;
  }
  const text = result + markdown.slice(cursor);
  const adjustedProtectedRanges = externalProtectedRanges.map((range) => ({
    ...range,
    start: adjustOffsetForInsertions(range.start, insertionPoints),
    end: adjustOffsetForInsertions(range.end, insertionPoints),
  }));
  return { text, adjustedProtectedRanges };
}

function removeZeroWidthSpaces(value: string): string {
  return value.replaceAll(ZERO_WIDTH_SPACE, '');
}

// removeZeroWidthSpacesはstringify後のU+200Bを無条件に除去するため、
// pre-parse正規化（insertZeroWidthSpaceForBoldFlanking）が挿入した分だけ
// でなく、Notion本文に著者が元から書いていたU+200Bも区別なく削除して
// しまう（安全不変条件8「黙って情報を捨てない」に抵触）。パイプライン
// 先頭で既存のU+200Bを衝突しないsentinel（Private Use Areaの1文字）へ
// 一時退避し、removeZeroWidthSpaces適用後に元へ復元することで、挿入分
// のみを除去対象にする。単一固定文字だと、その文字自体が本文に既に
// 含まれる場合に退避できず全除去にフォールバックしてしまうため、
// 複数候補から入力に含まれない文字を動的に選ぶ。
const ZERO_WIDTH_SPACE_SENTINEL_CANDIDATES = Array.from(
  { length: 16 },
  (_, index) => String.fromCharCode(0xe000 + index),
);

interface ZeroWidthSpaceEscapeResult {
  text: string;
  sentinel: string | undefined;
}

interface HyphenatedTagEscapeResult {
  text: string;
  sentinel: string | undefined;
}

function pickUnusedSentinel(markdown: string): string | undefined {
  return ZERO_WIDTH_SPACE_SENTINEL_CANDIDATES.find(
    (candidate) => !markdown.includes(candidate),
  );
}

// 全候補が本文に既に含まれる場合（極めて低頻度）は区別できないため
// 退避自体を行わず、既存挙動（全除去）にフォールバックする。
function escapeExistingZeroWidthSpaces(
  markdown: string,
): ZeroWidthSpaceEscapeResult {
  if (!markdown.includes(ZERO_WIDTH_SPACE))
    return { text: markdown, sentinel: undefined };
  const sentinel = pickUnusedSentinel(markdown);
  if (sentinel === undefined) return { text: markdown, sentinel: undefined };
  return {
    text: markdown.replaceAll(ZERO_WIDTH_SPACE, sentinel),
    sentinel,
  };
}

// escapeExistingZeroWidthSpacesが退避を行わなかった場合（U+200Bが元々
// 無い、または全sentinel候補が本文と衝突するため退避を諦めた場合）、
// 呼び出し元は`sentinel`がundefinedのままこの関数を呼ばない。本文中に
// 元から含まれていたsentinel文字を誤ってU+200Bへ書き換えないため。
function restoreEscapedZeroWidthSpaces(
  value: string,
  sentinel: string,
): string {
  return value.replaceAll(sentinel, ZERO_WIDTH_SPACE);
}

function collectBacktickDelimitedRanges(markdown: string): Range[] {
  const ranges: Range[] = [];
  let cursor = 0;
  while (cursor < markdown.length) {
    if (markdown[cursor] !== '`') {
      cursor += 1;
      continue;
    }
    let markerEnd = cursor + 1;
    while (markdown[markerEnd] === '`') markerEnd += 1;
    const marker = markdown.slice(cursor, markerEnd);
    const closingStart = markdown.indexOf(marker, markerEnd);
    if (closingStart === -1) {
      cursor = markerEnd;
      continue;
    }
    ranges.push({ start: cursor, end: closingStart + marker.length });
    cursor = closingStart + marker.length;
  }
  return ranges;
}

// HTMLブロック内のcode/inlineCodeは初回parseで不透明になる場合があり、
// リネーム痕跡を復元する段階では、元からハイフン形だったタグと
// アンダースコア形からリネームされたタグを区別できない。元からハイフン形の
// タグだけを同じ長さのsentinelで退避し、復元対象から外すことでcode本文を
// 変更しない。
function escapeExistingHyphenatedKnownTagsInCode(
  markdown: string,
): HyphenatedTagEscapeResult {
  let uneditableRanges: Range[];
  try {
    uneditableRanges = [
      ...collectUneditableRanges(markdown),
      ...collectBacktickDelimitedRanges(markdown),
    ];
  } catch {
    return { text: markdown, sentinel: undefined };
  }
  if (uneditableRanges.length === 0)
    return { text: markdown, sentinel: undefined };
  const sentinel = pickUnusedSentinel(markdown);
  if (sentinel === undefined) return { text: markdown, sentinel: undefined };
  const renamedTagNames = knownUnderscoreTagNames
    .map((name) => name.replaceAll('_', '-'))
    .sort((left, right) => right.length - left.length);
  const pattern = new RegExp(`</?(${renamedTagNames.join('|')})\\b`, 'g');
  let result = '';
  let cursor = 0;
  for (const match of markdown.matchAll(pattern)) {
    const index = match.index;
    if (
      !uneditableRanges.some(
        (range) => index >= range.start && index + match[0].length <= range.end,
      )
    )
      continue;
    result +=
      markdown.slice(cursor, index) + match[0].replaceAll('-', sentinel);
    cursor = index + match[0].length;
  }
  return { text: result + markdown.slice(cursor), sentinel };
}

// リネーム後のタグ名が、削除・変換のいずれにも該当せずhtmlノードとして
// そのまま出力に残る場合（例: 直後に空行なしで本文が続くtable_of_contents、
// 変換が未実装のタグ）に、内部処理用のリネーム痕跡を元の綴りへ戻す。
// html型ノードはremark-stringifyがそのまま出力するため、ここで戻しても
// 再度エスケープされて壊れることはない（実測で確認済み）。
function restoreKnownUnderscoreTags(value: string): string {
  const renamedTagNames = knownUnderscoreTagNames
    .map((name) => name.replaceAll('_', '-'))
    .sort((left, right) => right.length - left.length);
  const pattern = new RegExp(`</?(${renamedTagNames.join('|')})\\b`, 'g');
  return value.replace(pattern, (match) => match.replaceAll('-', '_'));
}

interface HtmlLikeNode {
  type: string;
  value?: string;
  children?: HtmlLikeNode[];
}

const restorableFragmentNodeTypes = new Set(['html', 'code', 'inlineCode']);
const restorableHtmlOnlyNodeTypes = new Set(['html']);

// callout/columns/tableの変換結果（生成した文字列そのもの、または再parse
// したfragment）にリネーム痕跡が紛れ込む場合がある。table/columnsは
// CommonMark上は不透明なHTMLブロックのため、元文書の1回目のparse時点では
// セル内のバッククォート区間がcode/inlineCodeノードとして認識されず、
// collectUneditableRangesの除外対象にならない。そのためfragment内では
// html/code/inlineCodeのいずれも復元対象にする（fragmentは元々table/columns
// のHTMLブロック内にあった文字列だけが由来のため、元文書の正規のcode/
// inlineCodeノードを壊す心配はない）。
//
// 一方、expandInlineKnownTagsで展開される段落中間のsynced_blockの中身は
// 元文書の1回目のparseで既にcode/inlineCodeノードとして認識済み＝リネーム
// 対象外だったノードそのものであり、fragment由来ではない。ここでcode/
// inlineCodeまで復元対象にすると、著者が本文にハイフン形（例:
// `<synced-block>`）をインラインコードとして書いていた場合に誤って書き換えて
// しまう。そのため、この経路ではhtml型のみを復元対象にする。
function restoreUnderscoreTagsDeep(
  node: HtmlLikeNode,
  restorableTypes: ReadonlySet<string> = restorableFragmentNodeTypes,
): void {
  if (restorableTypes.has(node.type) && typeof node.value === 'string') {
    node.value = restoreKnownUnderscoreTags(node.value);
  }
  for (const child of node.children ?? [])
    restoreUnderscoreTagsDeep(child, restorableTypes);
}

function attributeValue(openingTag: string, name: string): string | undefined {
  let offset = 0;
  while (offset < openingTag.length) {
    const position = openingTag.indexOf(name, offset);
    if (position === -1) return undefined;
    const before = openingTag[position - 1];
    const after = openingTag[position + name.length];
    if (
      (before === undefined || /\s/u.test(before)) &&
      (after === '=' || /\s/u.test(after ?? ''))
    ) {
      let cursor = position + name.length;
      while (/\s/u.test(openingTag[cursor] ?? '')) cursor += 1;
      if (openingTag[cursor] !== '=') {
        offset = position + name.length;
        continue;
      }
      cursor += 1;
      while (/\s/u.test(openingTag[cursor] ?? '')) cursor += 1;
      const quote = openingTag[cursor];
      if (quote !== '"' && quote !== "'") return undefined;
      const end = openingTag.indexOf(quote, cursor + 1);
      return end === -1 ? undefined : openingTag.slice(cursor + 1, end);
    }
    offset = position + name.length;
  }
  return undefined;
}

function elementBody(value: string, tag: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed.toLowerCase().startsWith(`<${tag}`)) return undefined;
  const openingEnd = trimmed.indexOf('>');
  const closingStart = trimmed.toLowerCase().lastIndexOf(`</${tag}>`);
  if (openingEnd === -1 || closingStart < openingEnd) return undefined;
  return trimmed.slice(openingEnd + 1, closingStart).trim();
}

function formatCallout(openingTag: string, body: string): string {
  const requestedType = attributeValue(openingTag, 'type') ?? 'note';
  const type = /^[a-z][a-z0-9-]*$/iu.test(requestedType)
    ? requestedType.toLowerCase()
    : 'note';
  const quotedBody = body
    .split('\n')
    .map((line) => (line.length > 0 ? `> ${line}` : '>'))
    .join('\n');
  return `> [!${type}]${quotedBody ? `\n${quotedBody}` : ''}`;
}

// columnsの本文行から、columnの制御行だけを取り除いた各columnの内容行を返す。
// 1文字でも構造として説明できない内容があればundefinedを返す。
// 行のprefix一致（`startsWith('<column')`）で判定すると`<columnish>`のような
// 別タグの行まで捨ててしまうため、タグ名境界と対応関係を字句として確認する。
// fenced code内は本文としてそのまま通し、構造タグの候補として解釈しない。
function parseStrictColumns(body: string): string[][] | undefined {
  const lines = body.split('\n');
  const inFence = fencedCodeLineFlags(lines);
  const columns: string[][] = [];
  let current: string[] | undefined;

  for (const [index, line] of lines.entries()) {
    if (inFence[index] === true) {
      if (current === undefined) return undefined;
      current.push(line);
      continue;
    }
    const trimmed = line.trim();
    if (isColumnOpeningTagLine(trimmed)) {
      // ネストしたcolumnは構造として認めない。
      if (current !== undefined) return undefined;
      current = [];
      continue;
    }
    if (trimmed.toLowerCase() === '</column>') {
      if (current === undefined) return undefined;
      columns.push(current);
      current = undefined;
      continue;
    }
    if (current === undefined) {
      // column外の空白以外の内容は説明できない。
      if (trimmed !== '') return undefined;
      continue;
    }
    current.push(line);
  }

  if (current !== undefined) return undefined;
  return columns;
}

function isColumnOpeningTagLine(trimmed: string): boolean {
  if (!hasCaseInsensitivePrefixAt(trimmed, '<column', 0)) return false;
  if (!hasTagNameBoundary(trimmed, '<column'.length)) return false;
  const tagEnd = htmlTagEnd(trimmed, 0);
  if (tagEnd !== trimmed.length - 1) return false;
  // 自己終了形は本文を持たないため、後続の`</column>`と対応づけられない。
  // 開始タグとして受理すると、対応関係を証明できないまま両方の制御行を
  // 出力から落としてしまう。
  return !trimmed.slice(0, tagEnd).trimEnd().endsWith('/');
}

// Notionはcolumn内のtable開始・終了タグを構造インデント付きで出力するが、
// 内部のtr/tdは行頭から出力する。開始・終了タグだけが字下げされたままだと
// indented codeとしてparseされ、tableが変換できず本文表示も壊れる。
// 開始・終了行の行頭空白を落とした範囲が既存のstrict table parserに受理される
// 場合にだけ、その2行のインデントを除去する。受理を変換の事前条件にすることで、
// 「著者が意図して字下げした本文」を誤って構造として持ち上げる余地を狭める。
interface TableDedentPlan {
  openingIndex: number;
  closingIndex: number;
}

function planTableDedent(
  lines: readonly string[],
): TableDedentPlan[] | undefined {
  const inFence = fencedCodeLineFlags(lines);
  const plans: TableDedentPlan[] = [];
  let openingIndex: number | undefined;

  for (const [index, line] of lines.entries()) {
    if (inFence[index] === true) continue;
    const trimmed = line.trim();
    if (startsWithTagBoundary(trimmed, 0, 'table')) {
      const tagEnd = htmlTagEnd(trimmed, 0);
      if (tagEnd !== trimmed.length - 1) continue;
      // 対応を確定できない開始タグがあれば「候補なし」として通さず拒否する。
      if (openingIndex !== undefined) return undefined;
      openingIndex = index;
      continue;
    }
    if (trimmed.toLowerCase() === '</table>') {
      if (openingIndex === undefined) return undefined;
      plans.push({ openingIndex, closingIndex: index });
      openingIndex = undefined;
    }
  }
  if (openingIndex !== undefined) return undefined;
  return plans;
}

function dedentedTableLines(
  lines: readonly string[],
  plans: readonly TableDedentPlan[],
): string[] | undefined {
  const result = [...lines];
  for (const plan of plans) {
    result[plan.openingIndex] = lines[plan.openingIndex]!.trimStart();
    result[plan.closingIndex] = lines[plan.closingIndex]!.trimStart();
    // 検証と適用で同じ文字列を使う。ここで受理されなかった候補が1つでもあれば
    // columns全体を変換しない（先行候補だけ適用して戻せない状態にしない）。
    const candidate = result
      .slice(plan.openingIndex, plan.closingIndex + 1)
      .join('\n');
    if (parseStrictTable(candidate) === undefined) return undefined;
  }
  return result;
}

function columnsMarkdown(value: string): string | undefined {
  const body = elementBody(value, 'columns');
  if (body === undefined) return undefined;
  // 入れ子のcolumnsは対応関係を一意に決められないため変換しない。
  if (/(?:^|\n)\s*<columns[\s>]/iu.test(body)) return undefined;

  const columns = parseStrictColumns(body);
  if (columns === undefined) return undefined;

  const rendered: string[][] = [];
  for (const column of columns) {
    const plans = planTableDedent(column);
    if (plans === undefined) return undefined;
    const dedented =
      plans.length === 0 ? [...column] : dedentedTableLines(column, plans);
    if (dedented === undefined) return undefined;
    rendered.push(dedented);
  }

  const output: string[] = [];
  for (const column of rendered) {
    output.push(...column);
    if (output.at(-1) !== '') output.push('');
  }
  while (output.at(-1) === '') output.pop();
  return output.join('\n');
}

interface KnownTagExpansion {
  body: string;
  trailing: string;
  // trailingの絶対offset（sourceText基準）。呼び出し元がhtmlノードの
  // position.start.offsetを渡した場合のみ計算される（HTML fragment/root
  // 境界をまたぐ崩壊コードフェンスのtrailing拡張に使う）。
  trailingStart?: number;
}

interface KnownTagRange {
  bodyStart: number;
  closingStart: number;
  closingEnd: number;
}

function htmlTagEnd(value: string, tagStart: number): number | undefined {
  let quote: '"' | "'" | undefined;
  for (let index = tagStart + 1; index < value.length; index += 1) {
    const char = value[index];
    if (quote !== undefined) {
      if (char === quote) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '>') return index;
  }
  return undefined;
}

function hasTagNameBoundary(value: string, nameEnd: number): boolean {
  const after = value[nameEnd];
  return after === '>' || after === '/' || /\s/u.test(after ?? '');
}

function hasCaseInsensitivePrefixAt(
  value: string,
  prefix: string,
  start: number,
): boolean {
  return value.slice(start, start + prefix.length).toLowerCase() === prefix;
}

// CommonMarkのHTMLブロックが後続の同名要素まで吸収しても、先頭の
// synced_blockと対応する閉じタグだけを境界として使う。同名要素の入れ子は
// 深さで追跡し、コード内のタグ状文字列や壊れたタグで対応関係を証明できない
// 場合は、内容を誤って分割するより元のHTMLを保持する。
function matchingKnownTagRange(
  value: string,
  tagName: KnownTrailingSplitTagName,
): KnownTagRange | undefined {
  // allowlistを型だけでなく実行時にも確認する。この関数は閉じタグ位置で
  // 本文を分割する唯一の入口であり、将来ここへ別のタグ名が渡された場合に
  // 「未知のHTMLを閉じタグで自動分割する」挙動へ黙って広がらないようにする。
  if (!KNOWN_TRAILING_SPLIT_TAG_NAMES.includes(tagName)) return undefined;
  const openingPrefix = `<${tagName}`;
  const closingPrefix = `</${tagName}`;
  if (
    !hasCaseInsensitivePrefixAt(value, openingPrefix, 0) ||
    !hasTagNameBoundary(value, openingPrefix.length)
  )
    return undefined;
  const openingEnd = htmlTagEnd(value, 0);
  if (
    openingEnd === undefined ||
    value.slice(0, openingEnd).trimEnd().endsWith('/')
  )
    return undefined;

  let uneditableRanges: Range[];
  try {
    // value.slice(openingEnd + 1)は元文書から切り出した独立文字列であり、
    // 先頭行のインデント文脈（この内容が実際にはHTMLブロック内の継続行
    // であること）が失われる。そのため本文の先頭がタブ/4スペース以上の
    // インデントで始まる場合、この独立parseではインデントコードブロック
    // として誤認識される（実際の全文書parseではHTMLブロックの継続行と
    // して扱われ、コードブロックにはならない）。フェンス（`または~）で
    // 開始しないcodeノードはこの誤認識によるものとみなして除外し、
    // 真にバッククォート/フェンスで区切られたcode/inlineCodeのみを
    // タグ状文字列の誤マッチ防止対象として扱う。
    const bodySlice = value.slice(openingEnd + 1);
    uneditableRanges = collectUneditableRanges(bodySlice)
      .filter((range) => /^[`~]/u.test(bodySlice[range.start] ?? ''))
      .map((range) => ({
        start: range.start + openingEnd + 1,
        end: range.end + openingEnd + 1,
      }));
  } catch {
    return undefined;
  }

  let depth = 1;
  let cursor = openingEnd + 1;
  while (cursor < value.length) {
    const tagStart = value.indexOf('<', cursor);
    if (tagStart === -1) return undefined;
    const uneditableRange = uneditableRanges.find(
      (range) => tagStart >= range.start && tagStart < range.end,
    );
    if (uneditableRange !== undefined) {
      cursor = uneditableRange.end;
      continue;
    }

    if (value.startsWith('<!--', tagStart)) {
      const commentEnd = value.indexOf('-->', tagStart + 4);
      if (commentEnd === -1) return undefined;
      cursor = commentEnd + 3;
      continue;
    }
    if (hasCaseInsensitivePrefixAt(value, '<![cdata[', tagStart)) {
      const cdataEnd = value.indexOf(']]>', tagStart + 9);
      if (cdataEnd === -1) return undefined;
      cursor = cdataEnd + 3;
      continue;
    }

    const marker = value[tagStart + 1];
    const nameStart = marker === '/' ? tagStart + 2 : tagStart + 1;
    if (!/[A-Za-z]/u.test(value[nameStart] ?? '')) {
      const isDeclaration = marker === '!' || marker === '?';
      if (!isDeclaration) {
        cursor = tagStart + 1;
        continue;
      }
    }

    const tagEnd = htmlTagEnd(value, tagStart);
    if (tagEnd === undefined) return undefined;

    const isClosing = hasCaseInsensitivePrefixAt(
      value,
      closingPrefix,
      tagStart,
    );
    const isOpening = hasCaseInsensitivePrefixAt(
      value,
      openingPrefix,
      tagStart,
    );
    const prefix = isClosing
      ? closingPrefix
      : isOpening
        ? openingPrefix
        : undefined;
    if (prefix === undefined) {
      cursor = tagEnd + 1;
      continue;
    }
    const nameEnd = tagStart + prefix.length;
    if (!hasTagNameBoundary(value, nameEnd)) {
      cursor = tagEnd + 1;
      continue;
    }

    if (isClosing) {
      if (value.slice(nameEnd, tagEnd).trim() !== '') return undefined;
      depth -= 1;
      if (depth === 0)
        return {
          bodyStart: openingEnd + 1,
          closingStart: tagStart,
          closingEnd: tagEnd + 1,
        };
    } else if (!value.slice(tagStart, tagEnd).trimEnd().endsWith('/')) {
      depth += 1;
    }
    cursor = tagEnd + 1;
  }
  return undefined;
}

// Notion Markdown APIは、callout・synced-block系の本文の各構造行の先頭へ
// タブ1文字を付けて出力する。これを残したまま`> `を付けると、CommonMarkが
// タブを4カラムのインデントとして解釈し、箇条書きもfenced codeも認識され
// なくなる（実Vaultで描画崩れを確認）。
//
// 実測で確定しているのはタブ1文字という形だけなので、剥がす量もタブ1文字に
// 固定する。先頭空白列をまとめて構造由来と見なすと、著者が意図して付けた
// 水平インデントや箇条書きのネストまで平坦化してしまう。
//
// ここでの判定は次の契約に依存する。構造行は必ずタブ1文字で始まり、Notionは
// code本文を字下げせずそのまま出力し、開始フェンスには対応する閉じフェンスが
// 必ず出力される。
//
// この契約の下では、著者のcode本文にタブ付きのフェンスmarker行があっても、
// その後ろに本物の閉じフェンスが続くため閉じ候補が2つ以上になり、本文全体が
// 拒否される。つまり著者由来のタブは書き換わらない。閉じ候補がちょうど1つに
// 定まる本文では、そのタブ付きmarker行は構造行の閉じフェンスである。
//
// 契約から外れる入力（著者のcode本文にタブ付きmarker行があり、かつ本物の
// 閉じフェンスを欠くもの）では両者が同一の文字列になり判別できない。この
// 場合は唯一の候補を閉じフェンスとして扱う（既知の制約）。
const STRUCTURE_INDENT = '\t';

// 構造インデントを除去できた本文を返す。除去対象がない場合と、構造インデント
// として説明できず除去を拒否した場合はいずれもundefinedを返し、呼び出し元は
// 元の本文をそのまま使う。誤って剥がすのはfail-closedより悪い（安全不変条件8）。
//
// code本文（kindがcontentの行）は1バイトも変えない。これはこの関数単体の契約で
// あり、呼び出し元が本文の前後で行う境界処理とは別の話である。
function stripStructureIndent(body: string): string | undefined {
  const lines = body.split('\n');
  const firstNonBlankLine = lines.find((line) => line.trim() !== '');
  if (firstNonBlankLine === undefined) return undefined;
  if (!firstNonBlankLine.startsWith(STRUCTURE_INDENT)) return undefined;

  // openingFenceは行頭スペース3つまでしか許容せずタブを許さないため、
  // 構造インデントを剥がした後の文字列でないとフェンスを検出できない。
  const strippedLines = lines.map((line) =>
    line.startsWith(STRUCTURE_INDENT)
      ? line.slice(STRUCTURE_INDENT.length)
      : line,
  );
  const kinds = fencedCodeLineKinds(strippedLines);
  if (lacksUniqueFenceClosing(strippedLines, kinds)) return undefined;

  const explainedByStructureIndent = lines.every(
    (line, index) =>
      kinds[index] === 'content' ||
      line.trim() === '' ||
      line.startsWith(STRUCTURE_INDENT),
  );
  if (!explainedByStructureIndent) return undefined;

  return lines
    .map((line, index) =>
      kinds[index] === 'content' ? line : strippedLines[index]!,
    )
    .join('\n');
}

// 開始フェンスに対する閉じ候補がちょうど1つに定まらない本文を検出する
// （候補が2つ以上の場合と、1つも無い＝閉じない場合の両方をtrueにする）。
// 構造インデントを剥がした後の文字列では、code本文として書かれた
// タブ付きのmarker行と、Notionが構造インデントを付けた本物の閉じフェンスが
// 同じ文字列になり、走査結果からは区別できない。どちらとも解釈できる本文は
// 除去せず元のまま残す。
//
// 同種同長のfenced codeが本文に2つ以上ある正当な本文もここで拒否する
// （既知の制約）。実データの検証コーパス（callout 43件）では、この規則で
// 新たに拒否される本文は観測されていない。
function lacksUniqueFenceClosing(
  strippedLines: readonly string[],
  kinds: readonly FenceLineKind[],
): boolean {
  for (const [index, line] of strippedLines.entries()) {
    if (kinds[index] !== 'opening') continue;
    const fence = openingFence(line);
    if (fence === undefined) return true;
    const closingCandidates = strippedLines
      .slice(index + 1)
      .filter((candidate) => closesFence(candidate, fence)).length;
    if (closingCandidates !== 1) return true;
  }
  return false;
}

// Notionの同期ブロック（synced_block、リネーム後synced-block）は、複数箇所に
// 同一内容を複製表示するUI機能であり、片方向ミラーであるObsidian側では
// 複製元・複製先の区別に意味が無い。タグを外し中身をそのまま段落として残す。
// url属性は開始タグ側にありbody抽出の対象外なので、リンクとして誤認識される
// ことはない。
//
// HTMLブロックは空行まで後続行を吸収するため、閉じタグ直後（空行なし）に
// 本文が続く場合、その本文（trailing）も同じノードのvalueに混入する。
// 従来は展開自体を諦めるfail-closedだったが（trailingを失わないための
// 安全策）、実データでこの巻き込みが数KB規模の後続コンテンツ全体
// （別のリスト・コードフェンス等）を丸ごと生HTMLのまま出力する重大な
// 表示崩れを引き起こすことが判明した。Phase 10/11のcallout trailing
// 処理と同型のパターンで、trailingを分離して呼び出し元で独立に
// 再parse・修復する設計へ変更した（Phase 12）。
// tagNameをInlineKnownTagNameへ限定しているのは、本文をそのまま中身として
// 扱う（開始・閉じタグを含めない）契約がcalloutとsynced-block系にしか
// 成り立たないため。tableは本文へタグを含める必要があり、columnsは
// 専用のstrict parserを通す。
function knownTagExpansion(
  value: string,
  tagName: InlineKnownTagName,
  valueStartOffset?: number,
): KnownTagExpansion | undefined {
  const leadingTrim = value.length - value.trimStart().length;
  const trimmed = value.trim();
  const range = matchingKnownTagRange(trimmed, tagName);
  if (range === undefined) return undefined;
  const rawBody = trimmed.slice(range.bodyStart, range.closingStart);
  const stripped = stripStructureIndent(rawBody);
  // 構造インデントを除去できたときだけ、最初の非空行の水平インデントを残す
  // 境界処理へ切り替える。除去しなかった経路で境界処理まで変えると、
  // 除去を拒否したのに出力が変わってしまう。
  const body =
    stripped === undefined
      ? rawBody.trim()
      : stripped.replace(/^(?:[ \t]*\r?\n)+/u, '').trimEnd();
  const rawTrailing = trimmed.slice(range.closingEnd);
  const trailing = rawTrailing.replace(/^\r?\n/u, '');
  const newlineSkip = rawTrailing.length - trailing.length;
  if (valueStartOffset === undefined) return { body, trailing };
  const trailingStart =
    valueStartOffset + leadingTrim + range.closingEnd + newlineSkip;
  return { body, trailing, trailingStart };
}

// tableは本体を既存のstrict parser（tableMarkdown）へそのまま渡すため、
// bodyへ開始タグと閉じタグを含める。callout/synced-blockは中身だけを渡す
// 契約なので、knownTagExpansionとは別関数にする。
//
// 閉じタグと同じ行に文字が続く形は、Notion Markdown APIの実測（6ページ・
// `</table>`58件）で1件も観測されていない。正当な出力だと確認できていない
// 形を推測で分割すると誤った境界で本文を割りうるため、fail-closedにする。
function splitKnownBlockWithTags(
  value: string,
  tagName: KnownTrailingSplitTagName,
  valueStartOffset?: number,
): KnownTagExpansion | undefined {
  const leadingTrim = value.length - value.trimStart().length;
  const trimmed = value.trim();
  const range = matchingKnownTagRange(trimmed, tagName);
  if (range === undefined) return undefined;
  const body = trimmed.slice(0, range.closingEnd);
  const rawTrailing = trimmed.slice(range.closingEnd);
  if (rawTrailing !== '' && !/^\r?\n/u.test(rawTrailing)) return undefined;
  const trailing = rawTrailing.replace(/^\r?\n/u, '');
  const newlineSkip = rawTrailing.length - trailing.length;
  if (valueStartOffset === undefined) return { body, trailing };
  const trailingStart =
    valueStartOffset + leadingTrim + range.closingEnd + newlineSkip;
  return { body, trailing, trailingStart };
}

// CommonMarkのHTMLブロック（type 7）は次の空行に到達するまで後続行を
// 無条件に吸収し続けるため、callout/synced-block/synced-block-referenceの
// 閉じタグ直後に空行がない場合、閉じタグ以降の内容（見出し・リスト・
// 別の既知タグ・コードフェンス開始行等）が同じHTMLノードのvalueに
// 混入する。この巻き込まれた内容（trailing）を独立した文字列として
// 再parseし、pre-scan（collectCollapsedCodeRangesDeep）で崩壊コード
// フェンスの保護範囲を確定してから修復し、transformParentを再帰適用
// する。trailingは独立した文字列のため、外側のprotectedRanges/
// sourceTextとは無関係に扱える。
//
// HTML fragment/root境界をまたぐ崩壊コードフェンス: trailingを独立
// 文字列として再parseした結果が崩壊フェンス開始シグネチャで終わる
// 場合（本来の閉じフェンスがtrailing
// の境界より後の元文書側にある場合）、`extension`（絶対offsetの
// trailingStart・元文書全体のfullSourceText・pre-scanで確定済みの
// protectedRanges）を使い、元文書側で対応する閉じフェンスをprotectedRanges
// で確認できた範囲に限って探し、trailingをその閉じフェンスの終端まで
// 拡張して再度reparseし直す。`extension`が渡されない呼び出し元
// （trailingの絶対offsetを安全に算出できない場合）では従来どおり
// fail-closedのまま返す。
interface TrailingExtensionContext {
  trailingStart: number;
  fullSourceText: string;
  protectedRanges: readonly ProtectedRange[];
  // 拡張が消費する範囲（絶対offset）を、呼び出し元が実際に破棄する兄弟
  // ノードの境界へ丸める。呼び出し元だけが「どのchildren配列のどこから
  // 捨てるか」を知っているため、この判断はそちらに委ねる。undefinedなら
  // 拡張を採用しない（fail-closed）。
  alignConsumedEnd: (consumedEnd: number) => number | undefined;
}

interface TrailingExpansionResult {
  nodes: RootContent[];
  // 「元の境界」を超えて追加の絶対offset範囲を消費した場合の消費終端。
  // 呼び出し元はこれより前方に位置する後続の兄弟ノードを二重に出力
  // しないようスキップする。
  consumedEnd?: number;
}

function tryExtendTrailingAcrossBoundary(
  unterminated: UnterminatedFenceStart,
  trailing: string,
  extension: TrailingExtensionContext,
): { fragment: Root; consumedEnd: number } | undefined {
  // trailingが呼び出し元の主張どおりfullSourceText[trailingStart...]と
  // 一致することを確認する。listItem等のコンテナ内では、htmlノードの
  // valueからインデント接頭辞が除去されることがあり、position.start.offset
  // を起点にした計算がずれる場合がある。ずれた状態で拡張すると誤った
  // 範囲を切り出しうるため、前提が崩れている場合は拡張せずfail-closedへ
  // 倒す。
  if (!extension.fullSourceText.startsWith(trailing, extension.trailingStart))
    return undefined;
  const openFenceLineAbsoluteStart =
    extension.trailingStart + unterminated.startOffset;
  const boundaryEnd = extension.trailingStart + trailing.length;
  const extendedEnd = findExtendedClosingFenceEnd(
    extension.fullSourceText,
    openFenceLineAbsoluteStart,
    boundaryEnd,
    extension.protectedRanges,
  );
  if (extendedEnd === undefined || extendedEnd <= boundaryEnd) return undefined;
  // 閉じフェンス行の終端は、元文書のAST上では兄弟ノードの途中を指すことが
  // 多い（閉じフェンス行自身が、その後続本文を巻き込んだノードの一部として
  // parseされるため）。呼び出し元は兄弟ノード単位でしか破棄できないので、
  // 消費終端をその兄弟の境界まで丸めてから切り出す。丸めた範囲は再parse
  // されるため、巻き込まれていた後続本文も失われない。
  const alignedEnd = extension.alignConsumedEnd(extendedEnd);
  if (alignedEnd === undefined || alignedEnd <= boundaryEnd) return undefined;
  const extendedTrailing = extension.fullSourceText.slice(
    extension.trailingStart,
    alignedEnd,
  );
  try {
    const extendedFragment = unified()
      .use(remarkParse)
      .use(remarkGfm)
      .parse(extendedTrailing);
    // 拡張後のフラグメントを単体でpre-scanしても、吸収を起こした既知タグは
    // この文字列の外にあるため、崩壊フェンスの保護範囲が見つからないことが
    // ある。一方この時点では、開始フェンス位置と閉じフェンス終端が外側の
    // protectedRangesと一致することをfindExtendedClosingFenceEndで既に
    // 確認できている。その確認結果をフラグメント相対の`extended`由来range
    // として足し、修復側のゲートが通るようにする（pre-scanと修復の
    // カバレッジを揃えないと黙ってfail-closedになる）。
    const collectedRanges = collectCollapsedCodeRangesDeep(
      extendedFragment,
      extendedTrailing,
    );
    const confirmedRange: ProtectedRange = {
      start: unterminated.startOffset,
      end: extendedEnd - extension.trailingStart,
      origin: 'extended',
    };
    const extendedProtectedRanges = validateProtectedRanges(
      overlapsPartially(confirmedRange, collectedRanges)
        ? collectedRanges
        : [...collectedRanges, confirmedRange],
      extendedTrailing.length,
    );
    transformParent(
      extendedFragment,
      extendedTrailing,
      extendedProtectedRanges,
    );
    // 拡張後もなお未解決な場合は、過剰に消費するより安全側に倒し
    // 拡張を採用しない（既存のfail-closedへフォールバックする）。変換で
    // 解決するケースもあるため、判定はtransformParentの後に行う。
    if (
      findUnterminatedFenceStart(
        extendedFragment.children,
        extendedTrailing,
      ) !== undefined
    )
      return undefined;
    return { fragment: extendedFragment, consumedEnd: alignedEnd };
  } catch {
    return undefined;
  }
}

// 既知タグの本文にあるコードフェンスが空行を含むと、HTMLブロックの吸収がそこで
// 終わり、閉じフェンスも閉じタグも後続の兄弟ノードへ落ちる。閉じタグに到達できない
// ためタグの展開が成立せず、コード本文が地の文として出力される（`#`で始まる行が
// 見出しへ化ける等の情報破壊を伴う）。
//
// 元文書から要素全体（開始タグから閉じタグまで）を切り出して展開する。再parseでは
// 同じ位置で吸収が切れるため構造は変わらない。切り出す根拠は、pre-scanが確定した
// `extended`保護範囲が開始タグと閉じタグの間を覆っていること。この範囲は
// 「ここは崩壊したコードフェンスの本文である」という確認済みの証拠であり、
// 間に見出しや段落として現れているノードを本文として取り込んでよいことを保証する。
// 証拠が無ければ何もしない。
function unclosedKnownTagElementSource(
  child: RootContent,
  siblings: readonly RootContent[],
  childIndex: number,
  sourceText: string,
  protectedRanges: readonly ProtectedRange[],
): { value: string; consumedEnd: number } | undefined {
  if (child.type !== 'html') return undefined;
  const start = child.position?.start.offset;
  const end = child.position?.end.offset;
  if (start === undefined || end === undefined) return undefined;
  const trimmed = child.value.trimStart();
  const lowered = child.value.toLowerCase();
  // 吸収は多段に起こるため、1つのhtmlノードが複数の既知タグを含むことがある。
  // 「閉じタグを1つも含まない」ではなく開始と閉じの数の不均衡で判定する。
  // 実データでは10個の開始に対し閉じが9個で、最後の1つだけが未閉じだった。
  const tagName = inlineKnownTagNames.find((name) => {
    if (!startsWithTagBoundary(trimmed, 0, name)) return false;
    const opens = lowered.split(`<${name}`).length - 1;
    const closes = lowered.split(`</${name}>`).length - 1;
    return opens > closes;
  });
  if (tagName === undefined) return undefined;

  const closeTag = `</${tagName}>`;
  const closeStart = sourceText.toLowerCase().indexOf(closeTag, end);
  if (closeStart === -1) return undefined;
  const closeEnd = closeStart + closeTag.length;

  // ノード終端から閉じタグ直前までが、確認済みの崩壊コード範囲に収まること。
  const evidenced = protectedRanges.some(
    (range) =>
      range.origin === 'extended' &&
      range.start >= start &&
      range.start < end &&
      range.end >= closeStart - 1,
  );
  if (!evidenced) return undefined;

  // 閉じタグ行は後続本文を巻き込んだ兄弟ノードの途中を指す。呼び出し元は兄弟単位で
  // しか読み飛ばせないため、消費終端を兄弟の境界まで丸める。丸めた範囲は要素の
  // 値として再度展開されるので、巻き込まれていた後続本文はtrailingとして残る。
  const consumedEnd = alignConsumedSiblings(
    siblings,
    childIndex + 1,
    closeEnd,
  )?.alignedEnd;
  if (consumedEnd === undefined || consumedEnd < closeEnd) return undefined;

  return { value: sourceText.slice(start, consumedEnd), consumedEnd };
}

function expandTrailingHtmlFragment(
  trailing: string,
  extension?: TrailingExtensionContext,
): TrailingExpansionResult {
  if (trailing.length === 0) return { nodes: [] };
  try {
    const trailingFragment = unified()
      .use(remarkParse)
      .use(remarkGfm)
      .parse(trailing);
    const trailingProtectedRanges = validateProtectedRanges(
      collectCollapsedCodeRangesDeep(trailingFragment, trailing),
      trailing.length,
    );
    // 未終端フェンスの検出はtransformParentの前後で行う。どちらか一方では
    // 取りこぼす種類があるため。
    // - 変換前にしか見えないもの: 多段吸収（trailingの末尾がさらに後続を
    //   吸収した別のcalloutになる形）でhtmlノードの中に残っている未終端
    //   フェンス。変換後はcalloutへ置き換わりpositionも除去される。
    // - 変換後にしか見えないもの: transformParentが冒頭で適用する
    //   repairBrokenCodeFencesによって形が確定するリスト内の崩壊フェンス。
    const unterminatedBeforeTransform =
      extension === undefined
        ? undefined
        : findUnterminatedFenceStart(trailingFragment.children, trailing);
    // transformParentは内部で先頭にrepairBrokenCodeFencesを適用するため、
    // ここで個別に呼ぶと二重適用になり誤修復の原因になる（実データで
    // 確認済み：二重適用時に崩壊コードフェンスが未修復のまま残った）。
    transformParent(trailingFragment, trailing, trailingProtectedRanges);
    const unterminatedAfterTransform =
      extension === undefined
        ? undefined
        : findUnterminatedFenceStart(trailingFragment.children, trailing);
    // 検出位置が異なれば両方を順に試す。片方が拡張に失敗しても、もう一方が
    // 対応する閉じフェンスへ到達できることがある。
    const candidates = [
      unterminatedBeforeTransform,
      unterminatedAfterTransform,
    ].filter(
      (candidate, candidateIndex, all): candidate is UnterminatedFenceStart =>
        candidate !== undefined &&
        all.findIndex(
          (other) => other?.startOffset === candidate.startOffset,
        ) === candidateIndex,
    );
    let extended: { fragment: Root; consumedEnd: number } | undefined;
    if (extension !== undefined)
      for (const candidate of candidates) {
        extended = tryExtendTrailingAcrossBoundary(
          candidate,
          trailing,
          extension,
        );
        if (extended !== undefined) break;
      }
    const resultFragment = extended?.fragment ?? trailingFragment;
    for (const node of resultFragment.children) {
      restoreUnderscoreTagsDeep(node);
      stripPositionsDeep(node);
    }
    return extended === undefined
      ? { nodes: resultFragment.children }
      : { nodes: resultFragment.children, consumedEnd: extended.consumedEnd };
  } catch {
    // remark-parseは通常どのような文字列に対しても例外を投げないため
    // 実行時には到達しない想定だが、中途半端に変換するより安全側に倒し、
    // trailingは生文字列のまま段落として保全する（情報損失にはならない）。
    return {
      nodes: [
        { type: 'paragraph', children: [{ type: 'text', value: trailing }] },
      ],
    };
  }
}

// 拡張が`consumedEnd`（絶対offset）まで消費したとき、`fromIndex`以降で
// 消費範囲に重なる兄弟ノードをすべて飲み込む位置まで終端を丸め、
// 「丸めた終端」と「次の未消費index」を返す。
//
// 丸めが必要なのは、閉じフェンス行の終端が元文書のAST上では兄弟ノードの
// 途中を指すことが多いため。閉じフェンス行はその後続本文を巻き込んだ
// 1つのノードとしてparseされる（フェンス分断の産物）ので、その途中で
// 切ると呼び出し元がノードごと破棄して後続本文を失う。ノード境界まで
// 丸めておけば、巻き込まれていた本文も拡張後の再parse対象に入る。
//
// 位置情報を持たない兄弟はundefinedを返して拡張自体を見送る。
// stripPositionsDeepがpositionを除去したノードが同じ配列に混ざる経路が
// 実在し、そのノードが消費範囲に重なるかを判定できない以上、安全と
// 証明できないため（fail-closed）。
//
// 採用前の丸め（TrailingExtensionContext.alignConsumedEnd）と採用後の
// スキップ位置の算出を同じ関数で行い、両者が乖離しないようにする。
// `consumedEnd`と兄弟の`position`は、いずれも同じ元文書（sourceText）を
// 基準にした絶対offsetでなければならない。
interface ConsumedSiblingRange {
  alignedEnd: number;
  nextIndex: number;
}

function alignConsumedSiblings(
  children: readonly RootContent[],
  fromIndex: number,
  consumedEnd: number,
): ConsumedSiblingRange | undefined {
  let alignedEnd = consumedEnd;
  let index = fromIndex;
  while (index < children.length) {
    const position = children[index]?.position;
    const start = position?.start.offset;
    if (start === undefined) return undefined;
    if (start >= alignedEnd) break;
    const end = position?.end.offset;
    if (end === undefined) return undefined;
    if (end > alignedEnd) alignedEnd = end;
    index += 1;
  }
  // この配列がネストしたコンテナ（listItem/blockquote等）の子である場合、
  // 最後の兄弟の終端がそのコンテナの実質的な終端になる。それを超えて
  // 消費すると、コンテナの外にあるノードを内側で取り込んでしまい、外側の
  // ループはその兄弟をスキップしないため二重出力になる。閉じフェンスの
  // 行走査は文書末尾までを対象にするので、ここで配列の範囲へ抑える。
  const lastEnd = children[children.length - 1]?.position?.end.offset;
  if (lastEnd !== undefined && alignedEnd > lastEnd) return undefined;
  return { alignedEnd, nextIndex: index };
}

function nextIndexAfterConsumed(
  children: readonly RootContent[],
  fromIndex: number,
  consumedEnd: number | undefined,
): number {
  if (consumedEnd === undefined) return fromIndex;
  return (
    alignConsumedSiblings(children, fromIndex, consumedEnd)?.nextIndex ??
    fromIndex
  );
}

interface TrailingExpansionOptions {
  trailing: string;
  trailingStart: number | undefined;
  fullSourceText: string;
  protectedRanges: readonly ProtectedRange[];
  siblings: readonly RootContent[];
  fromIndex: number;
  additionalConsumedEnd?: number | undefined;
}

interface TrailingExpansionAndNextIndex {
  nodes: RootContent[];
  nextIndex: number;
}

// expandTrailingHtmlFragmentの呼び出しと、それに続く「次に処理する兄弟indexの
// 算出」（nextIndexAfterConsumed）はtrailing展開を扱うすべての呼び出し元で必ず対に
// なる。この対応を1箇所へ集約し、結果配列への追加は呼び出し元に委ねる（この関数は
// 展開結果を計算するだけで、呼び出し元の結果配列を直接変更しない）。
function computeTrailingExpansion({
  trailing,
  trailingStart,
  fullSourceText,
  protectedRanges,
  siblings,
  fromIndex,
  additionalConsumedEnd,
}: TrailingExpansionOptions): TrailingExpansionAndNextIndex {
  const expansion = expandTrailingHtmlFragment(
    trailing,
    trailingStart === undefined
      ? undefined
      : {
          trailingStart,
          fullSourceText,
          protectedRanges,
          alignConsumedEnd: (consumedEnd) =>
            alignConsumedSiblings(siblings, fromIndex, consumedEnd)?.alignedEnd,
        },
  );
  const consumedEnd =
    Math.max(expansion.consumedEnd ?? 0, additionalConsumedEnd ?? 0) ||
    undefined;
  return {
    nodes: expansion.nodes,
    nextIndex: nextIndexAfterConsumed(siblings, fromIndex, consumedEnd),
  };
}

interface JoinedBlockAfterListOptions {
  children: readonly RootContent[];
  list: List;
  closeIndex: number;
  elementValue: string;
  trailingStart: number;
  trailingEnd: number;
  sourceText: string;
  protectedRanges: readonly ProtectedRange[];
}

interface JoinedBlockAfterListResult {
  nodes: RootContent[];
  nextIndex: number;
}

// 呼び出し元の検出が成功した時点で、listは1つ以上のlistItemを持ち、最後の
// listItemの最後の子が分裂した要素の開始タグであることが証明されている。
// ここでは証拠の判定を行わず、証明済みの開始タグを取り除いた後の出力だけを計算する。
// 開始タグを取り除いた結果、最後のlistItemが空になる場合はそのlistItemごと落とし、
// list自体が空になる場合はlistを出力しない。
function computeJoinedBlockAfterList({
  children,
  list,
  closeIndex,
  elementValue,
  trailingStart,
  trailingEnd,
  sourceText,
  protectedRanges,
}: JoinedBlockAfterListOptions): JoinedBlockAfterListResult {
  const nodes: RootContent[] = [];
  const lastItem = list.children.at(-1)!;
  const remainingChildren = lastItem.children.slice(0, -1);
  const remainingItems =
    remainingChildren.length > 0
      ? [
          ...list.children.slice(0, -1),
          { ...lastItem, children: remainingChildren },
        ]
      : list.children.slice(0, -1);
  if (remainingItems.length > 0)
    nodes.push({ ...list, children: remainingItems });
  nodes.push({ type: 'html', value: elementValue });

  let nextIndex = closeIndex + 1;
  const trailing = sourceText.slice(trailingStart, trailingEnd);
  if (trailing.length > 0) {
    const expansion = computeTrailingExpansion({
      trailing,
      trailingStart,
      fullSourceText: sourceText,
      protectedRanges,
      siblings: children,
      fromIndex: nextIndex,
    });
    nodes.push(...expansion.nodes);
    nextIndex = expansion.nextIndex;
  }
  return { nodes, nextIndex };
}

function inlineParagraph(children: readonly PhrasingContent[]): RootContent[] {
  if (children.length === 0) return [];
  return [{ type: 'paragraph', children: [...children] }];
}

function trimInlineBoundaryWhitespace(
  children: readonly PhrasingContent[],
  edge: 'start' | 'end',
): PhrasingContent[] {
  const result = [...children];
  const index = edge === 'start' ? 0 : result.length - 1;
  const node = result[index];
  if (node?.type !== 'text') return result;
  const value =
    edge === 'start'
      ? node.value.replace(/^[\t \r\n]+/u, '')
      : node.value.replace(/[\t \r\n]+$/u, '');
  if (value.length === 0) result.splice(index, 1);
  else result[index] = { ...node, value };
  return result;
}

function inlineKnownTagOpen(
  node: PhrasingContent,
): InlineKnownTagName | undefined {
  if (node.type !== 'html') return undefined;
  const value = node.value.trim();
  for (const tagName of inlineKnownTagNames) {
    const prefix = `<${tagName}`;
    if (
      !hasCaseInsensitivePrefixAt(value, prefix, 0) ||
      !hasTagNameBoundary(value, prefix.length)
    )
      continue;
    const tagEnd = htmlTagEnd(value, 0);
    if (
      tagEnd === undefined ||
      tagEnd !== value.length - 1 ||
      value.slice(0, tagEnd).trimEnd().endsWith('/')
    )
      continue;
    return tagName;
  }
  return undefined;
}

function inlineKnownTagClose(
  node: PhrasingContent,
): InlineKnownTagName | undefined {
  if (node.type !== 'html') return undefined;
  const value = node.value.trim().toLowerCase();
  return inlineKnownTagNames.find((tagName) => value === `</${tagName}>`);
}

// 同一段落内の既知タグは、異種タグを含めて対応関係を確定できる場合だけ
// 展開する。途中まで展開すると壊れたタグ境界の外側にある本文の構造を
// 変えてしまうため、未閉じ・余分な閉じ・交差した終了タグは段落全体を
// そのまま保持する。
function supportsInlineKnownTagExpansion(
  children: readonly PhrasingContent[],
): boolean {
  const stack: InlineKnownTagName[] = [];
  for (const child of children) {
    const opening = inlineKnownTagOpen(child);
    if (opening !== undefined) {
      if (opening === 'callout' && stack.includes('callout')) return false;
      stack.push(opening);
      continue;
    }
    const closing = inlineKnownTagClose(child);
    if (closing === undefined) continue;
    if (stack.pop() !== closing) return false;
  }
  return stack.length === 0;
}

function inlineKnownTagPairEnd(
  children: readonly PhrasingContent[],
  openingIndex: number,
): number | undefined {
  const opening = inlineKnownTagOpen(children[openingIndex]!);
  if (opening === undefined) return undefined;
  const stack: InlineKnownTagName[] = [opening];
  for (let index = openingIndex + 1; index < children.length; index += 1) {
    const nestedOpening = inlineKnownTagOpen(children[index]!);
    if (nestedOpening !== undefined) {
      stack.push(nestedOpening);
      continue;
    }
    const closing = inlineKnownTagClose(children[index]!);
    if (closing === undefined) continue;
    if (stack.pop() !== closing) return undefined;
    if (stack.length === 0) return index;
  }
  return undefined;
}

function expandInlineKnownTagsUnchecked(
  children: readonly PhrasingContent[],
): RootContent[] {
  const openingIndex = children.findIndex(
    (child) => inlineKnownTagOpen(child) !== undefined,
  );
  if (openingIndex === -1) return inlineParagraph(children);
  const tagName = inlineKnownTagOpen(children[openingIndex]!);
  const closingIndex = inlineKnownTagPairEnd(children, openingIndex);
  if (tagName === undefined || closingIndex === undefined)
    return inlineParagraph(children);

  const before = trimInlineBoundaryWhitespace(
    children.slice(0, openingIndex),
    'end',
  );
  const inner = children.slice(openingIndex + 1, closingIndex);
  const after = trimInlineBoundaryWhitespace(
    children.slice(closingIndex + 1),
    'start',
  );
  const beforeNodes = inlineParagraph(before);
  const afterNodes = expandInlineKnownTagsUnchecked(after);

  if (tagName === 'callout') {
    const innerNodes = expandInlineKnownTagsUnchecked(inner);
    const body = unified()
      .use(remarkGfm)
      .use(remarkStringify)
      .stringify({ type: 'root', children: innerNodes })
      .trim();
    const openingTag = (children[openingIndex]! as { value: string }).value;
    return [
      ...beforeNodes,
      { type: 'html', value: formatCallout(openingTag, body) },
      ...afterNodes,
    ];
  }

  return [
    ...beforeNodes,
    ...expandInlineKnownTagsUnchecked(inner),
    ...afterNodes,
  ];
}

function expandInlineKnownTags(children: PhrasingContent[]): RootContent[] {
  if (!supportsInlineKnownTagExpansion(children))
    return inlineParagraph(children);
  try {
    return expandInlineKnownTagsUnchecked(children);
  } catch {
    return inlineParagraph(children);
  }
}

function prepareInlineExpansionNodes(
  nodes: RootContent[],
  sourceText: string,
  protectedRanges: readonly ProtectedRange[],
): RootContent[] {
  for (const node of nodes) {
    if (node.type === 'paragraph')
      transformParent(node, sourceText, protectedRanges);
    restoreUnderscoreTagsDeep(node, restorableHtmlOnlyNodeTypes);
  }
  return nodes;
}

// `<table>` の中身は、tableMarkdown が丸ごと置換する対象になる。<tr>/<td> だけを
// 正規表現で拾う実装だと、caption・セル間の孤立テキスト・</table> 後方の後続内容・
// <trfoo> のような類似タグを黙って捨ててしまう（安全不変条件8違反）。そのため、
// 空白・colgroup（任意）・tr だけで body 全体が過不足なく消費されることを検証し、
// 1文字でも未認識の残りがあれば undefined を返して元の HTML を維持する。
function startsWithTagBoundary(
  source: string,
  pos: number,
  tag: string,
): boolean {
  const prefix = `<${tag}`;
  if (source.slice(pos, pos + prefix.length).toLowerCase() !== prefix)
    return false;
  const after = source[pos + prefix.length];
  return after === '>' || (after !== undefined && /\s/u.test(after));
}

function parseStrictRow(rowBody: string): string[] | undefined {
  const cells: string[] = [];
  let pos = 0;
  while (pos < rowBody.length) {
    while (pos < rowBody.length && /\s/u.test(rowBody[pos] ?? '')) pos += 1;
    if (pos >= rowBody.length) break;
    if (!startsWithTagBoundary(rowBody, pos, 'td')) return undefined;
    const openingEnd = rowBody.indexOf('>', pos);
    if (openingEnd === -1) return undefined;
    const attrs = rowBody.slice(pos + '<td'.length, openingEnd);
    if (/\b(?:colspan|rowspan)\s*=/iu.test(attrs)) return undefined;
    const closing = rowBody.toLowerCase().indexOf('</td>', openingEnd + 1);
    if (closing === -1) return undefined;
    const cellText = rowBody.slice(openingEnd + 1, closing);
    cells.push(cellText.trim().replace(/\s*\n\s*/gu, ' '));
    pos = closing + '</td>'.length;
  }
  return cells;
}

// colgroup の中身は空白と <col ...> （void 要素。閉じタグなし）だけを許可する。
// この検証を欠くと、colgroup 全体を丸ごと読み飛ばす分岐だけが「1文字でも
// 未認識の残りがあれば undefined を返す」という不変条件から外れてしまう。
function isStrictColgroupBody(colgroupBody: string): boolean {
  let pos = 0;
  while (pos < colgroupBody.length) {
    while (pos < colgroupBody.length && /\s/u.test(colgroupBody[pos] ?? ''))
      pos += 1;
    if (pos >= colgroupBody.length) break;
    if (!startsWithTagBoundary(colgroupBody, pos, 'col')) return false;
    const tagEnd = colgroupBody.indexOf('>', pos);
    if (tagEnd === -1) return false;
    pos = tagEnd + 1;
  }
  return true;
}

function parseStrictTable(
  value: string,
): { openingTag: string; rows: string[][] } | undefined {
  const trimmed = value.trim();
  if (!startsWithTagBoundary(trimmed, 0, 'table')) return undefined;
  const openingEnd = trimmed.indexOf('>');
  if (openingEnd === -1) return undefined;
  const openingTag = trimmed.slice(0, openingEnd + 1);
  const closingTag = '</table>';
  const closingStart = trimmed
    .toLowerCase()
    .indexOf(closingTag, openingEnd + 1);
  if (closingStart === -1) return undefined;
  if (trimmed.slice(closingStart + closingTag.length).trim() !== '')
    return undefined;
  const body = trimmed.slice(openingEnd + 1, closingStart);

  const rows: string[][] = [];
  let pos = 0;
  let sawColgroup = false;
  while (pos < body.length) {
    while (pos < body.length && /\s/u.test(body[pos] ?? '')) pos += 1;
    if (pos >= body.length) break;
    if (
      !sawColgroup &&
      rows.length === 0 &&
      startsWithTagBoundary(body, pos, 'colgroup')
    ) {
      const colgroupOpeningEnd = body.indexOf('>', pos);
      if (colgroupOpeningEnd === -1) return undefined;
      const colgroupEnd = body
        .toLowerCase()
        .indexOf('</colgroup>', colgroupOpeningEnd + 1);
      if (colgroupEnd === -1) return undefined;
      if (
        !isStrictColgroupBody(body.slice(colgroupOpeningEnd + 1, colgroupEnd))
      )
        return undefined;
      pos = colgroupEnd + '</colgroup>'.length;
      sawColgroup = true;
      continue;
    }
    if (startsWithTagBoundary(body, pos, 'tr')) {
      const rowOpeningEnd = body.indexOf('>', pos);
      if (rowOpeningEnd === -1) return undefined;
      const rowClosing = body.toLowerCase().indexOf('</tr>', rowOpeningEnd + 1);
      if (rowClosing === -1) return undefined;
      const cells = parseStrictRow(body.slice(rowOpeningEnd + 1, rowClosing));
      if (cells === undefined) return undefined;
      rows.push(cells);
      pos = rowClosing + '</tr>'.length;
      continue;
    }
    return undefined;
  }

  return { openingTag, rows };
}

function tableMarkdown(value: string): string | undefined {
  const parsed = parseStrictTable(value);
  if (parsed === undefined) return undefined;
  const { openingTag, rows } = parsed;

  const columnCount = rows[0]?.length ?? 0;
  if (columnCount === 0 || rows.some((row) => row.length !== columnCount))
    return undefined;

  const hasHeaderRow = attributeValue(openingTag, 'header-row') === 'true';
  return buildMarkdownTableText(rows, hasHeaderRow);
}

// table_of_contents（リネーム後 table-of-contents）はNotion自動生成の目次
// ウィジェットで著者の本文を含まないため、変換ではなく削除する（ADR-006の
// 「未知は保持」方針の例外）。CommonMarkのHTMLブロックは空行まで後続行を
// 吸収するため、自己終了タグの直後（trim後）に本文が続く場合は同じhtml
// ノードにその本文が混入している。安全側に倒し、タグ単体で完結する場合
// （自己終了 `/>` の直後が空白のみ）に限って削除する。
function isTableOfContentsMarkdown(value: string): boolean {
  const trimmed = value.trim();
  const prefix = '<table-of-contents';
  if (!trimmed.toLowerCase().startsWith(prefix)) return false;
  const after = trimmed[prefix.length];
  if (
    after !== '>' &&
    after !== '/' &&
    !(after !== undefined && /\s/u.test(after))
  )
    return false;
  const closingIndex = trimmed.indexOf('>');
  if (closingIndex === -1 || trimmed[closingIndex - 1] !== '/') return false;
  return trimmed.slice(closingIndex + 1).trim() === '';
}

const spanOpenPattern = /^<span\b/iu;

// CommonMarkのHTMLブロックは空行まで後続行を吸収するため、単独行の
// `<span ...>`の直後（空行なし）に本文が続く場合、同じhtmlノードの
// valueにその本文が混入する（table_of_contents/synced_blockと同型の
// 問題）。タグ単体で完結する場合（trim後の値が開始タグの`>`で終わる
// 場合）に限ってspan開始として扱い、そうでなければ安全側に倒して
// 通常のhtmlノードとして素通しする。
function isSpanOpen(node: RootContent): boolean {
  if (node.type !== 'html') return false;
  const trimmed = node.value.trim();
  if (!spanOpenPattern.test(trimmed)) return false;
  const closingBracket = trimmed.indexOf('>');
  return closingBracket !== -1 && closingBracket === trimmed.length - 1;
}

function isSpanClose(node: RootContent): boolean {
  return node.type === 'html' && node.value.trim().toLowerCase() === '</span>';
}

function findSpanCloseIndex(
  children: readonly RootContent[],
  fromIndex: number,
): number {
  for (let cursor = fromIndex; cursor < children.length; cursor += 1) {
    if (isSpanClose(children[cursor]!)) return cursor;
  }
  return -1;
}

// color/underline/discussion-urls属性に応じてspanの中身を変換する。
// いずれも持たない場合（例: class属性のみ）はundefinedを返し、
// 呼び出し側で元のHTMLノードをそのまま残す判断に使う。
function transformSpanContent(
  openingTag: string,
  inner: readonly RootContent[],
): RootContent[] | undefined {
  const color = attributeValue(openingTag, 'color');
  const hasUnderline = attributeValue(openingTag, 'underline') === 'true';
  const hasDiscussionUrls =
    attributeValue(openingTag, 'discussion-urls') !== undefined;
  if (color === undefined && !hasUnderline && !hasDiscussionUrls)
    return undefined;
  // 中身が空の場合、`==`/`<u>`同士が隣接するだけの無意味な出力
  // （例: `====`）になるため、何も残さない（安全不変条件8には
  // 反しない。空synced_blockの既存挙動と同じ扱い）。
  if (inner.length === 0) return [];
  let wrapped: RootContent[] = [...inner];
  if (color !== undefined)
    wrapped = [
      { type: 'html', value: '==' },
      ...wrapped,
      { type: 'html', value: '==' },
    ];
  if (hasUnderline)
    wrapped = [
      { type: 'html', value: '<u>' },
      ...wrapped,
      { type: 'html', value: '</u>' },
    ];
  return wrapped;
}

// <span color/underline/discussion-urls> をObsidian向けに変換する。開始・終了
// タグが別々のhtmlノードとしてASTに載る（callout等と同様、remarkのinline HTML
// 分割）ため、同一children配列内で開始タグ以降の最初の終了タグをペアとして
// 扱う。ペアが同一配列内に見つからない場合、またはcolor/underline/
// discussion-urlsのいずれも持たない場合（例: class属性のみ）は変換せず元の
// HTMLノードのまま残す（誤って段落境界をまたいだ内容を巻き込まない安全側判定）。
function expandSpans(children: RootContent[]): RootContent[] {
  const result: RootContent[] = [];
  let index = 0;
  while (index < children.length) {
    const node = children[index]!;
    if (!isSpanOpen(node)) {
      result.push(node);
      index += 1;
      continue;
    }
    const closeIndex = findSpanCloseIndex(children, index + 1);
    if (closeIndex === -1) {
      result.push(node);
      index += 1;
      continue;
    }
    const inner = children.slice(index + 1, closeIndex);
    const openingTag = (node as { value: string }).value.trim();
    const transformed = transformSpanContent(openingTag, inner);
    result.push(...(transformed ?? [node, ...inner, children[closeIndex]!]));
    index = closeIndex + 1;
  }
  return result;
}

// paragraph内でinline HTMLとして存在する<callout>開始タグが、本文中の
// 空行によりCommonMarkのHTMLブロック規則で閉じタグ</callout>と別ノードに
// 分裂した場合を検出する。paragraph内の開始タグ以降の子ノードがすべて
// text型であることを要求する（他の型が混ざる場合は安全側で対象外とし、
// 呼び出し側で元のまま出力する）。
function unclosedCalloutOpenParagraph(node: RootContent):
  | {
      openingTag: string;
      before: PhrasingContent[];
      bodyPrefix: string;
    }
  | undefined {
  if (node.type !== 'paragraph') return undefined;
  const children = node.children;
  const openIndex = children.findIndex(
    (child) =>
      child.type === 'html' &&
      child.value.trim().toLowerCase().startsWith('<callout'),
  );
  if (openIndex === -1) return undefined;
  const openNode = children[openIndex]!;
  if (openNode.type !== 'html') return undefined;
  const rest = children.slice(openIndex);
  if (
    rest.some(
      (child) =>
        child.type === 'html' &&
        child.value.toLowerCase().includes('</callout>'),
    )
  )
    return undefined;
  const after = children.slice(openIndex + 1);
  if (!after.every((child) => child.type === 'text')) return undefined;
  const openingTag = openNode.value.trim();
  const bodyPrefix = after
    .map((child) => (child.type === 'text' ? child.value : ''))
    .join('');
  return { openingTag, before: children.slice(0, openIndex), bodyPrefix };
}

// html型ノードのvalueに含まれる</callout>で分割する。含まない場合は
// undefinedを返す（このノードは終了ノードの候補ではない）。
function splitAtCalloutClose(
  value: string,
): { before: string; after: string } | undefined {
  const closeTag = '</callout>';
  const index = value.toLowerCase().indexOf(closeTag);
  if (index === -1) return undefined;
  return {
    before: value.slice(0, index),
    after: value.slice(index + closeTag.length),
  };
}

// 開始タグと終了タグが空行を挟んで別ノードに分裂したcalloutを結合する。
// 開始paragraphの直後の兄弟ノードのみを終了候補として扱う（間に他の
// ノードが挟まる場合、または直後のノードがhtml型でない場合は対象外とし
// 変換しない安全側判定）。終了ノードが後続本文を巻き込んでいる場合
// （CommonMarkのHTMLブロックが次の空行まで後続行を巻き込む挙動）、その
// 本文を生Markdown文字列として再parseし、結合したcalloutの直後へ復元する。
//
// 巻き込まれた本文（trailing）自体に崩壊コードフェンスがネストしている
// 場合（Phase 10、実データで確認）、pre-scan（broken-code-fence.tsの
// collectCollapsedCodeRanges）が同じcallout分裂パターンを辿って事前に
// 検出した保護範囲（`protectedRanges`）をtrailing相対offsetへ変換して
// `repairBrokenCodeFences`を再帰適用する（broken-code-fence.ts自身の
// trailing処理と同型のパターン）。offset計算に失敗した場合（通常到達
// しない想定）は、修復を諦めて従来どおりparseのみ行う（fail-closed。
// 情報損失にはならない）。
function joinSplitCallouts(
  children: RootContent[],
  sourceText: string,
  protectedRanges: readonly ProtectedRange[],
): RootContent[] {
  const result: RootContent[] = [];
  let index = 0;
  while (index < children.length) {
    const node = children[index]!;
    // リスト境界をまたぐcallout/synced-block/synced-block-reference分裂
    // （Phase 11、Phase 15でタグ名パラメータ化）: 開始タグがリストの
    // 最後のlistItemの最後の子としてhtmlノードで存在し、対応する閉じ
    // タグがそのリスト自体の直後の兄弟ノードとして出現するケース。
    // CommonMarkのHTML block吸収がlistItem/listのコンテナ境界を越えて
    // 継続するため、開始側と終了側が異なるchildren配列に分裂する
    // （開始paragraph・終了htmlが同一children配列内に隣接する通常の
    // callout分裂とは別パターン。実データで確認済み）。既知タグ名を
    // 順に試し、最初に一致したものを採用する（同一listItem内で複数の
    // 既知タグが未閉じになることは想定しない）。
    if (node.type === 'list') {
      let splitMatch: ReturnType<typeof findSplitKnownBlockAfterList>;
      let closeRange: ReturnType<typeof findKnownTagCloseTrailingRange>;
      for (const tagName of inlineKnownTagNames) {
        const candidate = findSplitKnownBlockAfterList(
          children,
          index,
          tagName,
        );
        if (candidate === undefined) continue;
        const candidateCloseRange = findKnownTagCloseTrailingRange(
          sourceText,
          candidate.closeNode,
          tagName,
        );
        if (candidateCloseRange === undefined) continue;
        splitMatch = candidate;
        closeRange = candidateCloseRange;
        break;
      }
      const openStart = splitMatch?.openNode.position?.start.offset;
      const bodyEnd = splitMatch?.bodyEnd;
      const closeStart = splitMatch?.closeNode.position?.start.offset;
      if (
        splitMatch !== undefined &&
        closeRange !== undefined &&
        openStart !== undefined &&
        bodyEnd !== undefined &&
        closeStart !== undefined
      ) {
        // 開始タグから本文の終端までを一続きに切り出し、閉じタグは改行1つで繋ぐ。
        // 本文が複数ノードへ分かれていても、兄弟は元文書上で連続しているため
        // この範囲に収まる。閉じタグ直前の隙間（空行を含みうる）は改行1つへ
        // 正規化する。隣接形ではbodyEndが開始htmlノードの終端と一致するため、
        // 従来の連結と同じ文字列になる。
        const combined =
          sourceText.slice(openStart, bodyEnd) +
          '\n' +
          sourceText.slice(closeStart, closeRange.closeTagEnd);
        const joined = computeJoinedBlockAfterList({
          children,
          list: node,
          closeIndex: splitMatch.closeIndex,
          elementValue: combined,
          trailingStart: closeRange.trailingStart,
          trailingEnd: closeRange.trailingEnd,
          sourceText,
          protectedRanges,
        });
        result.push(...joined.nodes);
        index = joined.nextIndex;
        continue;
      }
    }
    const openInfo = unclosedCalloutOpenParagraph(node);
    const nextNode = children[index + 1];
    if (openInfo === undefined || nextNode?.type !== 'html') {
      result.push(node);
      index += 1;
      continue;
    }
    const closeInfo = splitAtCalloutClose(nextNode.value);
    if (closeInfo === undefined) {
      result.push(node);
      index += 1;
      continue;
    }
    const { before } = openInfo;
    if (before.length > 0) {
      const lastBefore = before[before.length - 1]!;
      if (lastBefore.type === 'text')
        lastBefore.value = lastBefore.value.replace(/\r?\n$/u, '');
      result.push({ type: 'paragraph', children: before });
    }
    const combined = `${openInfo.openingTag}${openInfo.bodyPrefix}${closeInfo.before}\n</callout>`;
    result.push({ type: 'html', value: combined });
    const trailingRange = findKnownTagCloseTrailingRange(sourceText, nextNode);
    const trailing =
      trailingRange !== undefined
        ? sourceText.slice(
            trailingRange.trailingStart,
            trailingRange.trailingEnd,
          )
        : closeInfo.after.replace(/^\r?\n/u, '');
    // trailingの崩壊コードフェンス保護範囲は、外側のprotectedRanges
    // （元文書全体の座標系）を単純に再投影するのではなく、trailing自身を
    // 基準に独立してpre-scanする（expandTrailingHtmlFragmentと同じ方式）。
    // 外側のprotectedRangesの再投影だけに頼ると、このtrailing範囲に
    // 対応する保護範囲が元文書側で確定していない場合（callout吸収の
    // 影響で元のpre-scanが正しく走らなかった等）に保護範囲が空になり、
    // trailing内の崩壊コードフェンスが未検出のまま残る欠陥が実データで
    // 確認された。
    let nextIndex = index + 2;
    if (trailing.length > 0) {
      const fromIndex = nextIndex;
      const expansion = computeTrailingExpansion({
        trailing,
        trailingStart: trailingRange?.trailingStart,
        fullSourceText: sourceText,
        protectedRanges,
        siblings: children,
        fromIndex,
      });
      result.push(...expansion.nodes);
      nextIndex = expansion.nextIndex;
    }
    index = nextIndex;
  }
  return result;
}

interface SplitTableMatch {
  // 元文書から切り出した`<table>`要素全体。
  element: string;
  closeIndex: number;
  trailingStart: number;
  trailingEnd: number;
}

// リスト項目の中で開いた`<table>`は、字下げされた開始タグと`<colgroup>`だけが
// listItemに残り、字下げのない`<tr>`以降がlistの外の兄弟ノードへ分かれる。開始タグと
// 閉じタグが別の親に落ちるため、どちら側から見ても要素として完成せず生のHTMLが残る。
//
// 両者は元文書の上では連続しているので、開始タグの位置から閉じタグまでを切り出せば
// 元の要素に戻せる。切り戻してよい証拠には、復元した本文をstrict table parserが
// 受理することを使う。受理されなければ何もしない（誤って繋いだ範囲は表として
// 成立しないため、受理はそのまま「繋ぎ方が正しい」ことの証明になる）。
function findSplitTable(
  children: readonly RootContent[],
  listIndex: number,
  sourceText: string,
): SplitTableMatch | undefined {
  const list = children[listIndex];
  if (list === undefined || list.type !== 'list') return undefined;
  const openNode = findNestedUnclosedOpenTagHtml(list, 'table');
  const openStart = openNode?.position?.start.offset;
  if (openStart === undefined) return undefined;
  // listItem内のhtmlノードはvalueから字下げが除かれるため、valueと元文書の
  // 同じ位置の文字列は一致しない。切り出しは元文書に対して行うので、開始位置が
  // 本当に開始タグを指していることを元文書側で確かめる（ずれたまま切り出すと
  // 別の範囲を拾う）。
  if (!startsWithTagBoundary(sourceText, openStart, 'table')) return undefined;
  const closeIndex = listIndex + 1;
  const closeNode = children[closeIndex];
  if (closeNode === undefined) return undefined;
  const closeRange = findKnownTagCloseTrailingRange(
    sourceText,
    closeNode,
    'table',
  );
  if (closeRange === undefined || closeRange.closeTagEnd <= openStart)
    return undefined;
  // 閉じタグの後ろが改行でもノード終端でもない場合は繋ぎ直さない。どこまでが表で
  // どこからが地の文かを元文書から証明できないため（分裂していないtableに対する
  // splitKnownBlockWithTagsの判定と同じ。要素全体を切り出す経路ではその判定を
  // 通らないので、ここで同じ条件を課す）。
  const afterCloseTag = sourceText.slice(
    closeRange.closeTagEnd,
    closeRange.trailingEnd,
  );
  if (afterCloseTag !== '' && !/^\r?\n/u.test(afterCloseTag)) return undefined;
  const element = sourceText.slice(openStart, closeRange.closeTagEnd);
  const split = splitKnownBlockWithTags(element, 'table');
  if (split === undefined || tableMarkdown(split.body) === undefined)
    return undefined;
  return {
    element,
    closeIndex,
    trailingStart: closeRange.trailingStart,
    trailingEnd: closeRange.trailingEnd,
  };
}

// 分裂したtableを元文書から繋ぎ直し、1つのhtmlノードへ戻す。表への変換自体は
// 後続のhtml分岐に任せ、ここでは要素の形を復元することだけを行う。
function joinSplitTables(
  children: RootContent[],
  sourceText: string,
  protectedRanges: readonly ProtectedRange[],
): RootContent[] {
  const result: RootContent[] = [];
  let index = 0;
  while (index < children.length) {
    const node = children[index]!;
    const match =
      node.type === 'list'
        ? findSplitTable(children, index, sourceText)
        : undefined;
    if (node.type !== 'list' || match === undefined) {
      result.push(node);
      index += 1;
      continue;
    }
    const joined = computeJoinedBlockAfterList({
      children,
      list: node,
      closeIndex: match.closeIndex,
      elementValue: match.element,
      trailingStart: match.trailingStart,
      trailingEnd: match.trailingEnd,
      sourceText,
      protectedRanges,
    });
    result.push(...joined.nodes);
    index = joined.nextIndex;
  }
  return result;
}

// CommonMarkのHTMLブロックtype 7である`columns`は段落を中断できない。直前行が
// 非空だと段落へ吸収され、inlineノードへ分解されて`columnsMarkdown`が必要とする
// 行構造が失われる。段落のinline htmlノードを開始位置の候補として使い、その
// 絶対offsetを起点に元文書を走査して、生のまま切り出す。閉じ位置はinlineノードの
// valueからは決めず、既存のmatchingKnownTagRangeへ委ねる（入れ子・コメント・
// CDATA・属性値・コード範囲の判定を1箇所に保つため）。
interface AbsorbedColumns {
  before: string;
  body: string;
  // `</columns>`の終端位置（元文書のoffset）。兄弟の消費範囲を丸める基準に使う。
  closeEnd: number;
  // `</columns>`の行末の次の位置（元文書のoffset）。trailingの開始位置になる。
  // trailingの終端は、段落の終端と、吸収された範囲が食い込んだ後続の兄弟
  // ノードの終端の両方を見て呼び出し側が決める。
  trailingStart: number;
}

function isColumnsOpeningHtmlNode(node: PhrasingContent): boolean {
  if (node.type !== 'html') return false;
  const value = node.value.trim();
  if (!hasCaseInsensitivePrefixAt(value, '<columns', 0)) return false;
  if (!hasTagNameBoundary(value, '<columns'.length)) return false;
  const tagEnd = htmlTagEnd(value, 0);
  return (
    tagEnd === value.length - 1 &&
    !value.slice(0, tagEnd).trimEnd().endsWith('/')
  );
}

// 行末までの範囲が空白だけかを判定する。CRLFの場合この範囲の末尾に`\r`が
// 残るため、行の終端記号として許容する。
function isBlankSlice(value: string): boolean {
  return /^[ \t]*\r?$/u.test(value);
}

function absorbedColumnsInParagraph(
  paragraph: Parent,
  sourceText: string,
  protectedRanges: readonly ProtectedRange[],
): AbsorbedColumns | undefined {
  const children = paragraph.children as PhrasingContent[];
  const candidates = children.filter(isColumnsOpeningHtmlNode);
  // 候補が複数ある段落は、一意に分離して再帰処理できることを示せないため
  // 変換しない（先頭1件だけ変換して残りを組み直すことはしない）。
  if (candidates.length !== 1) return undefined;

  const openStart = candidates[0]!.position?.start.offset;
  const paragraphStart = paragraph.position?.start.offset;
  const paragraphEnd = paragraph.position?.end.offset;
  if (
    openStart === undefined ||
    paragraphStart === undefined ||
    paragraphEnd === undefined
  )
    return undefined;

  const range = matchingKnownTagRange(sourceText.slice(openStart), 'columns');
  if (range === undefined) return undefined;
  const closeEnd = openStart + range.closingEnd;
  // 吸収された範囲は段落の終端を越えて後続の兄弟ノードへ食い込むことがある。
  // ここでは越えること自体は許し、どこまで消費したかは呼び出し側が
  // alignConsumedSiblingsで兄弟の境界へ丸めて確定する。

  // 開始タグ・終了タグが物理行単独であることを要求する。段落の途中に著者が
  // 書いたインラインHTMLをブロックとして変換してしまわないため。
  const lineStart = sourceText.lastIndexOf('\n', openStart - 1) + 1;
  if (!isBlankSlice(sourceText.slice(lineStart, openStart))) return undefined;
  const nextNewline = sourceText.indexOf('\n', closeEnd);
  const lineEnd = nextNewline === -1 ? sourceText.length : nextNewline;
  if (!isBlankSlice(sourceText.slice(closeEnd, lineEnd))) return undefined;

  // 切り出す範囲がpre-scanで確定した保護範囲と交差する場合は、code本文を
  // 巻き込む可能性を排除できないため変換しない。
  if (
    protectedRanges.some(
      (protectedRange) =>
        protectedRange.start < closeEnd && openStart < protectedRange.end,
    )
  )
    return undefined;

  return {
    before: sourceText.slice(paragraphStart, lineStart),
    body: sourceText.slice(openStart, closeEnd),
    closeEnd,
    trailingStart: Math.min(lineEnd + 1, sourceText.length),
  };
}

function transformedFragmentNodes(source: string): RootContent[] {
  const fragment = unified().use(remarkParse).use(remarkGfm).parse(source);
  // sourceは元文書から切り出した独立文字列で、offsetの基準もsource自身になる。
  // pre-scanは元文書全体に対してのみ行っているため保護範囲は渡せない
  // （内部で崩壊コードフェンスが検出されてもfail-closedとなる既知の制約）。
  transformParent(fragment, source, []);
  for (const node of fragment.children) restoreUnderscoreTagsDeep(node);
  // 返すノードのpositionはsource基準のoffsetを持つ。呼び出し側は出力用の配列へ
  // 積むだけにし、以後のoffset判定（alignConsumedSiblings等、元文書基準の絶対
  // offsetを前提とする処理）へ渡してはならない。座標系が異なるため、渡すと
  // 消費範囲の丸めが壊れる。
  return fragment.children;
}

function transformParent(
  parent: Parent,
  sourceText: string,
  protectedRanges: readonly ProtectedRange[],
): void {
  parent.children = expandSpans(parent.children as RootContent[]);
  parent.children = repairBrokenCodeFences(
    parent.children as RootContent[],
    sourceText,
    protectedRanges,
  );
  parent.children = joinSplitCallouts(
    parent.children as RootContent[],
    sourceText,
    protectedRanges,
  );
  parent.children = joinSplitTables(
    parent.children as RootContent[],
    sourceText,
    protectedRanges,
  );
  const transformed: RootContent[] = [];
  // HTML fragment/root境界をまたぐフェンス分断に対するtrailing拡張が
  // trailingの「元の境界」を超えて後続の兄弟ノードを消費した場合、
  // 消費済みの兄弟を二重に出力しないよう読み飛ばす。読み飛ばし先の
  // indexはnextIndexAfterConsumedが決めるため、兄弟のindexを正確に扱える
  // indexベースのループにする（拡張の採否判定にも同じ関数を使い、判定と
  // スキップが乖離しないようにする）。
  const siblings = parent.children as RootContent[];
  let childIndex = 0;
  while (childIndex < siblings.length) {
    const child = siblings[childIndex]!;
    // 既定では次の兄弟へ進む。拡張が兄弟を消費した場合のみ、下の分岐が
    // この値を書き換える。
    let nextChildIndex = childIndex + 1;
    if (child.type === 'paragraph') {
      const absorbed = absorbedColumnsInParagraph(
        child,
        sourceText,
        protectedRanges,
      );
      const absorbedColumnsText =
        absorbed === undefined ? undefined : columnsMarkdown(absorbed.body);
      const consumed =
        absorbed === undefined
          ? undefined
          : alignConsumedSiblings(siblings, childIndex + 1, absorbed.closeEnd);
      if (
        absorbed !== undefined &&
        absorbedColumnsText !== undefined &&
        consumed !== undefined
      ) {
        const paragraphEnd = child.position?.end.offset ?? 0;
        const regionEnd = Math.max(paragraphEnd, consumed.alignedEnd);
        const trailing = sourceText.slice(absorbed.trailingStart, regionEnd);
        if (absorbed.before.trim() !== '')
          transformed.push(...transformedFragmentNodes(absorbed.before));
        transformed.push(...transformedFragmentNodes(absorbedColumnsText));
        nextChildIndex = consumed.nextIndex;
        if (trailing.trim() !== '') {
          // trailingは元文書の連続したスライスなので、他の既知タグ分岐と同じく
          // 絶対offsetを渡せる。transformedFragmentNodesは座標系を持たず
          // protectedRangesを渡せないため、trailing末尾で開いたままのフェンスを
          // 元文書側の閉じフェンスまで伸ばす経路に到達できなかった。
          // （before・columns本文は元文書のスライスではない派生文字列なので、
          //  こちらはtransformedFragmentNodesのままにする。）
          const fromIndex = childIndex + 1;
          // 既にtrailingへ含めた兄弟（consumed）と、拡張が追加で消費した兄弟の
          // 大きい方まで読み飛ばす。片方だけを見ると、もう片方に含まれる兄弟を
          // 次のループで再び出力してしまう。
          const expansion = computeTrailingExpansion({
            trailing,
            trailingStart: absorbed.trailingStart,
            fullSourceText: sourceText,
            protectedRanges,
            siblings,
            fromIndex,
            additionalConsumedEnd: consumed.alignedEnd,
          });
          transformed.push(...expansion.nodes);
          nextChildIndex = expansion.nextIndex;
        }
        childIndex = nextChildIndex;
        continue;
      }
      transformed.push(
        ...prepareInlineExpansionNodes(
          expandInlineKnownTags(child.children),
          sourceText,
          protectedRanges,
        ),
      );
      childIndex = nextChildIndex;
      continue;
    }
    if (child.type === 'html') {
      if (isTableOfContentsMarkdown(child.value)) {
        childIndex = nextChildIndex;
        continue;
      }
      const childStart = child.position?.start.offset;
      const reunited = unclosedKnownTagElementSource(
        child,
        siblings,
        childIndex,
        sourceText,
        protectedRanges,
      );
      const expansionValue = reunited?.value ?? child.value;
      const calloutExpansion = knownTagExpansion(
        expansionValue,
        'callout',
        childStart,
      );
      if (calloutExpansion !== undefined) {
        const trimmedValue = child.value.trim();
        const openingEnd = trimmedValue.indexOf('>');
        const openingTag =
          openingEnd === -1 ? '' : trimmedValue.slice(0, openingEnd + 1);
        transformed.push({
          type: 'html',
          value: restoreKnownUnderscoreTags(
            formatCallout(openingTag, calloutExpansion.body),
          ),
        });
        const fromIndex = childIndex + 1;
        const expansion = computeTrailingExpansion({
          trailing: calloutExpansion.trailing,
          trailingStart: calloutExpansion.trailingStart,
          fullSourceText: sourceText,
          protectedRanges,
          siblings,
          fromIndex,
          // 要素を元文書から切り出し直した場合、trailingの拡張が兄弟を消費しなくても
          // 切り出しの時点で既に後続の兄弟を取り込んでいる。大きい方を採る。
          additionalConsumedEnd: reunited?.consumedEnd,
        });
        transformed.push(...expansion.nodes);
        nextChildIndex = expansion.nextIndex;
        childIndex = nextChildIndex;
        continue;
      }
      // columnsもtableと同じく、閉じタグ位置で本体とtrailingを分ける。
      // elementBodyは`</columns>`をlastIndexOfで探すため、分離しないと
      // 閉じタグ以降に巻き込まれた本文が黙って捨てられる。
      const columnsSplit = splitKnownBlockWithTags(
        child.value,
        'columns',
        childStart,
      );
      const columns =
        columnsSplit === undefined
          ? undefined
          : columnsMarkdown(columnsSplit.body);
      if (columns !== undefined && columnsSplit !== undefined) {
        const fragment = unified()
          .use(remarkParse)
          .use(remarkGfm)
          .parse(columns);
        // 中身のtable・callout・synced_block等へ既存の変換を届かせる。
        // fragmentはcolumns本文を独立に再parseしたものなのでoffsetの基準も
        // 本文自身になる。pre-scanは元文書全体に対してのみ行っており本文基準の
        // 座標には対応しないため空配列を渡す（内部で崩壊コードフェンスが
        // 検出されてもfail-closedとなる。synced_block分岐と同じ既知の制約）。
        transformParent(fragment, columns, []);
        for (const node of fragment.children) restoreUnderscoreTagsDeep(node);
        transformed.push(...fragment.children);
        const fromIndex = childIndex + 1;
        const expansion = computeTrailingExpansion({
          trailing: columnsSplit.trailing,
          trailingStart: columnsSplit.trailingStart,
          fullSourceText: sourceText,
          protectedRanges,
          siblings,
          fromIndex,
        });
        transformed.push(...expansion.nodes);
        nextChildIndex = expansion.nextIndex;
        childIndex = nextChildIndex;
        continue;
      }
      // 本体を切り出せても既存のstrict parserが拒否する場合は、trailingの
      // 分離も行わない。本体を変換できないのにtrailingだけ切り離すと、
      // 本文の二重出力や欠落を招く経路ができるため、両方まとめて見送る。
      const tableSplit = splitKnownBlockWithTags(
        child.value,
        'table',
        childStart,
      );
      const table =
        tableSplit === undefined ? undefined : tableMarkdown(tableSplit.body);
      if (table !== undefined && tableSplit !== undefined) {
        const fragment = unified().use(remarkParse).use(remarkGfm).parse(table);
        for (const node of fragment.children) restoreUnderscoreTagsDeep(node);
        transformed.push(...fragment.children);
        const fromIndex = childIndex + 1;
        const expansion = computeTrailingExpansion({
          trailing: tableSplit.trailing,
          trailingStart: tableSplit.trailingStart,
          fullSourceText: sourceText,
          protectedRanges,
          siblings,
          fromIndex,
        });
        transformed.push(...expansion.nodes);
        nextChildIndex = expansion.nextIndex;
        childIndex = nextChildIndex;
        continue;
      }
      const syncedBlock = syncedBlockTagNames
        .map((tagName) => knownTagExpansion(child.value, tagName, childStart))
        .find((expansion) => expansion !== undefined);
      if (syncedBlock !== undefined) {
        const fragment = unified()
          .use(remarkParse)
          .use(remarkGfm)
          .parse(syncedBlock.body);
        // 中身にcallout等の既存Enhanced Markdown構文が入っていてもそのまま
        // 維持し後段の既存変換が適用されるよう、再帰的に変換する。
        // fragmentはsyncedBlock.body文字列を独立に再parseしたものなので、
        // 位置オフセットの基準もbody自身になる。pre-scanは元文書全体に
        // 対してのみ行っており、body文字列自体のoffset基準には対応しない
        // ため、空配列を渡す（内部で崩壊コードフェンスが検出されても
        // fail-closedとなる。既知の制約）。
        transformParent(fragment, syncedBlock.body, []);
        for (const node of fragment.children) restoreUnderscoreTagsDeep(node);
        transformed.push(...fragment.children);
        const fromIndex = childIndex + 1;
        const expansion = computeTrailingExpansion({
          trailing: syncedBlock.trailing,
          trailingStart: syncedBlock.trailingStart,
          fullSourceText: sourceText,
          protectedRanges,
          siblings,
          fromIndex,
        });
        transformed.push(...expansion.nodes);
        nextChildIndex = expansion.nextIndex;
        childIndex = nextChildIndex;
        continue;
      }
      transformed.push({
        ...child,
        value: restoreKnownUnderscoreTags(child.value),
      });
      childIndex = nextChildIndex;
      continue;
    }
    if ('children' in child && Array.isArray(child.children)) {
      transformParent(child, sourceText, protectedRanges);
    }
    transformed.push(child);
    childIndex = nextChildIndex;
  }
  parent.children = transformed;
}

// processorはprotectedRangesを呼び出しごとに変えて注入する必要があるため、
// グローバルな単一インスタンスではなくtransformEnhancedMarkdown呼び出し
// ごとに構築する。remark pluginは`.use(plugin, options)`の形で静的な
// optionsしか受け取れないため、クロージャでprotectedRangesを渡す。
function buildProcessor(protectedRanges: readonly ProtectedRange[]) {
  return unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(() => (tree: Root, file: { toString(): string }) => {
      transformParent(tree, String(file), protectedRanges);
    })
    .use(remarkStringify, {
      bullet: '-',
      fences: true,
      listItemIndent: 'one',
      rule: '-',
    });
}

export async function transformEnhancedMarkdown(
  markdown: string,
): Promise<string> {
  const { text: escaped, sentinel } = escapeExistingZeroWidthSpaces(markdown);
  const { text: escapedHyphenatedTags, sentinel: hyphenatedTagSentinel } =
    escapeExistingHyphenatedKnownTagsInCode(escaped);
  // 全sentinel候補（U+E000〜U+E00F）が本文と衝突し、既存のU+200Bを
  // 退避できなかった場合（極めて低頻度）、著者記述のU+200Bと太字
  // flanking補正で挿入するU+200Bを区別できない。太字補正の挿入・
  // stringify後の除去の両方をスキップし、著者記述のU+200Bを完全に
  // 保持する（安全不変条件8「黙って情報を捨てない」を優先し、太字
  // 補正を諦める方を選ぶ。以前は全除去にフォールバックしていたが、
  // これは著者記述のU+200Bまで削除してしまうため不採用に変更した）。
  const hasUnprotectableZeroWidthSpace =
    sentinel === undefined && markdown.includes(ZERO_WIDTH_SPACE);
  // pre-parse正規化（rename/U+200B挿入）は、code/inlineCodeノードとして
  // 未認識の崩壊コードフェンスのcode本文を書き換えてしまいうる。正規化
  // より前のescaped markdownに対してpre-scanを行い、崩壊code本文の範囲を
  // 事前確定し、正規化の除外範囲へ加える（「code本文は元のNotion
  // Markdownと完全一致する」という不変条件を維持するため）。整合性が
  // 崩れているrangeが1件でもあればpre-scan全体をfail-closedとする。
  const initialProtectedRanges = validateProtectedRanges(
    collectCollapsedCodeRangesDeep(
      parseOnlyProcessor.parse(escapedHyphenatedTags),
      escapedHyphenatedTags,
    ),
    escapedHyphenatedTags.length,
  );
  // アンダースコアはCommonMarkの有効なHTMLタグ名に使えないため、rename前の
  // `synced_block`等はhtmlノードにならず、既知タグの吸収を追うpre-scanが
  // 発火しない。renameは1文字対1文字の置換で長さを変えないので、rename後の
  // テキストを同じoffset座標系でもう一度pre-scanし、そこで初めて見つかる
  // 範囲を足す。
  //
  // ただし1回目のrename結果をそのまま本処理へ使ってはならない。その時点で
  // 未保護だったcode本文は既に書き換わっており、あとから範囲を足しても元の
  // バイト列を回復できない。1回目は構造検出専用のprobeとして捨て、結合した
  // 範囲で元のテキストからrenameをやり直す。
  const probeRenamed = renameKnownUnderscoreTags(
    escapedHyphenatedTags,
    initialProtectedRanges,
  );
  // リネーム対象のタグが無ければprobeRenamedはescapedHyphenatedTagsと同一
  // 文字列であり、2回目のpre-scanは1回目と同じ結果にしかならない。
  //
  // probe側も単体でvalidateProtectedRangesに通す。probe同士が部分的に重なった
  // まま結合すると、結合後の検証がpre-scan全体をfail-closedにし、rename前に
  // 確定していた正当な保護範囲まで巻き添えで失われる。
  const probeProtectedRanges =
    probeRenamed === escapedHyphenatedTags
      ? []
      : validateProtectedRanges(
          collectCollapsedCodeRangesDeep(
            parseOnlyProcessor.parse(probeRenamed),
            probeRenamed,
          ),
          probeRenamed.length,
        );
  const combinedProtectedRanges = validateProtectedRanges(
    mergeProbeProtectedRanges(initialProtectedRanges, probeProtectedRanges),
    escapedHyphenatedTags.length,
  );
  const renamed = renameKnownUnderscoreTags(
    escapedHyphenatedTags,
    combinedProtectedRanges,
  );
  const { text: normalized, adjustedProtectedRanges: rawAdjustedRanges } =
    hasUnprotectableZeroWidthSpace
      ? {
          text: renamed,
          adjustedProtectedRanges: combinedProtectedRanges,
        }
      : insertZeroWidthSpaceForBoldFlanking(renamed, combinedProtectedRanges);
  const adjustedProtectedRanges = validateProtectedRanges(
    rawAdjustedRanges,
    normalized.length,
  );
  const processor = buildProcessor(adjustedProtectedRanges);
  const result = String(await processor.process(normalized));
  const withoutInsertedZeroWidthSpaces = hasUnprotectableZeroWidthSpace
    ? result
    : removeZeroWidthSpaces(result);
  const restoredHyphenatedTags =
    hyphenatedTagSentinel === undefined
      ? withoutInsertedZeroWidthSpaces
      : withoutInsertedZeroWidthSpaces.replaceAll(hyphenatedTagSentinel, '-');
  return sentinel !== undefined
    ? restoreEscapedZeroWidthSpaces(restoredHyphenatedTags, sentinel)
    : restoredHyphenatedTags;
}
