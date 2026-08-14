import type { Code, List, RootContent } from 'mdast';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';

function isEmptyCodeWithLang(node: RootContent): node is Code {
  return (
    node.type === 'code' &&
    node.value === '' &&
    typeof node.lang === 'string' &&
    node.lang.length > 0
  );
}

function isBareCode(node: RootContent): node is Code {
  return (
    node.type === 'code' && (node.lang === null || node.lang === undefined)
  );
}

function offsetOf(
  node: RootContent,
  edge: 'start' | 'end',
): number | undefined {
  return node.position?.[edge].offset;
}

// 崩壊した開始フェンス（閉じフェンスを持たない、単独行のみの不正な
// フェンス）は、CommonMark上そのフェンス行1行だけがcodeノードの
// position範囲になる（間に改行を含まない）。一方、開始・閉じフェンスが
// 揃った意図的な空コードブロックは、開始行から閉じ行までの複数行が
// position範囲になる。この違いで両者を区別し、後者（意図的な空コード
// ブロック）を崩壊シグネチャの開始・終了ノードとして誤検出しない。
// ノードが文書末尾の行に位置する場合、position範囲の末尾に区切りの
// 改行1つが含まれることがあるため、判定前にその1つだけを取り除く。
function isUnclosedFenceLine(node: Code, sourceText: string): boolean {
  const start = offsetOf(node, 'start');
  const end = offsetOf(node, 'end');
  if (start === undefined || end === undefined) return false;
  const slice = sourceText.slice(start, end).replace(/\n$/u, '');
  return !slice.includes('\n');
}

interface FenceMarker {
  char: '`' | '~';
  length: number;
  indent: string;
  // 行のmarker以降（前後の空白を除いた）文字列。開始フェンスなら言語指定
  // （info string）、閉じフェンスなら空文字列になる。
  infoString: string;
}

const fenceMarkerLinePattern = /^([ \t]*)(`{3,}|~{3,})([^\n]*)$/u;

// インデント文字列の実効幅を計算する。タブは4スペース相当として扱う
// （CommonMarkが定義する「次のタブストップまで」という絶対位置依存の
// 展開ルールを、行頭からのみのスコープに簡略化したもの。行頭からの
// 計算のみなので実務上のズレは生じない）。Notion Markdown APIは番号
// 付きリスト内のコードフェンス開始行を、リスト継続に必要な分だけタブで
// インデントして出力することがあるため、maxIndent判定（CommonMarkの
// fenced codeとして成立する0〜3相当）はこの実効幅で行い、タブ1文字を
// 単純に1文字としてカウントして実効インデント幅を過小評価しない。
function indentWidth(indent: string): number {
  let width = 0;
  for (const char of indent) width += char === '\t' ? 4 : 1;
  return width;
}

// 生Markdown文字列上でoffsetが指す物理行を取り出し、その行がfence marker
// （`または~の3連続以上）で始まるかを判定する。開始フェンスは言語指定
// （info string）を持ちうるため許容し、終了候補は`requireNoInfoString`で
// info stringなしを必須にする（インデントコードブロックの誤認防止）。
// 開始フェンスのインデント幅には上限を設けない（リスト内フェンスは
// コンテナ相対のインデントを持ち、番号付きリストの項目番号が2桁になると
// マーカー幅が4文字になるため絶対インデントは変動する）。一方、終了候補
// （`maxIndent`指定時）は先頭空白の実効幅を、呼び出し元が渡す上限
// （通常は対応する開始フェンス自身の実効幅）に制限する。これを超える
// インデントを持つcode(lang無し)ノードは、開始フェンスと無関係な
// インデントコードブロックである可能性が高く、その1行目がたまたま
// fence marker風の文字列で始まっていても、崩壊シグネチャの終了候補として
// 誤認識してはならない。戻り値の`indent`は
// raw文字列のまま（タブ・スペースを区別）保持する。paragraph吸収型
// シグネチャ（findFenceLineCandidatesInParagraph）の開始・終了行
// indentation判定は、raw文字列の完全一致ではなく`indentWidth`による
// 実効幅の一致で行う（Phase 9。Notion実データで開始・終了フェンス行の
// タブ・スペース構成が異なるが実効幅は一致するケースが確認されたため）。
function lineStartOf(sourceText: string, offset: number): number {
  return sourceText.lastIndexOf('\n', offset - 1) + 1;
}

function fenceMarkerAtLineOf(
  sourceText: string,
  offset: number,
  {
    requireNoInfoString,
    maxIndent,
  }: { requireNoInfoString: boolean; maxIndent?: number },
): FenceMarker | undefined {
  const lineStart = lineStartOf(sourceText, offset);
  const lineEndIndex = sourceText.indexOf('\n', offset);
  const lineEnd = lineEndIndex === -1 ? sourceText.length : lineEndIndex;
  const line = sourceText.slice(lineStart, lineEnd);
  const match = fenceMarkerLinePattern.exec(line);
  if (!match) return undefined;
  const indent = match[1]!;
  if (maxIndent !== undefined && indentWidth(indent) > maxIndent)
    return undefined;
  const marker = match[2]!;
  const infoString = match[3]!.trim();
  if (requireNoInfoString && infoString.length > 0) return undefined;
  return {
    char: marker[0] as '`' | '~',
    length: marker.length,
    indent,
    infoString,
  };
}

// 終了候補ノードの最後の物理行が、それ自体を閉じる有効な終了フェンス
// 行になっているかを判定する。なっている場合、そのノードは「開始・終了
// フェンスが揃った独立した正常なコードブロック」である（崩壊した終了
// フェンス跡ではない）。単独行の崩壊フェンス跡（開始行=終了行）は除外
// する。`ownOpeningMarker`はこのノード自身の開始行（＝崩壊シグネチャの
// 終了候補としての開始位置）のマーカーを渡す。閉じ行はノード自身の開始
// フェンスと文字種・長さが対応していなければならない（別ノードの開始
// フェンスとの対応は無関係）。閉じ行の先頭空白は、`ownOpeningMarker`
// 自身の実測インデント幅を上限に制限する（`isCollapsedFenceTerminator`の
// 終了候補判定と条件を揃える。CommonMark上、リスト継続に必要な分だけ
// インデントされた閉じフェンスは開始フェンスと同じかそれ以下の幅であれば
// 妥当なため。実Notion APIが番号付きリスト内のフェンスをタブ（実効幅4）
// でインデントして出力するケースに対応する）。
function hasOwnClosingFenceLine(
  node: Code,
  sourceText: string,
  ownOpeningMarker: FenceMarker,
): boolean {
  const start = offsetOf(node, 'start');
  const end = offsetOf(node, 'end');
  if (start === undefined || end === undefined) return false;
  let searchEnd = end;
  if (sourceText[searchEnd - 1] === '\n') searchEnd -= 1;
  const lastLineStart = sourceText.lastIndexOf('\n', searchEnd - 1) + 1;
  const firstLineStart = sourceText.lastIndexOf('\n', start - 1) + 1;
  if (lastLineStart === firstLineStart) return false;
  const line = sourceText.slice(lastLineStart, searchEnd);
  const match = fenceMarkerLinePattern.exec(line);
  if (!match) return false;
  const indent = match[1]!;
  if (indentWidth(indent) > indentWidth(ownOpeningMarker.indent)) return false;
  const infoString = match[3]!.trim();
  if (infoString.length > 0) return false;
  const marker = match[2]!;
  return (
    marker[0] === ownOpeningMarker.char &&
    marker.length >= ownOpeningMarker.length
  );
}

// 崩壊シグネチャの終了候補（isBareCodeで見つかったlang無しcodeノード）が、
// 本当に「崩壊した開始フェンスに対応する閉じフェンス跡」でありうるかを
// 検証する。次の条件をすべて満たさない限り、終了候補として扱わない：
// (1) 生Markdown文字列上で実際にfence marker行から始まり、info string
//     （言語指定）を持たない、かつ先頭空白の実効幅が開始フェンス自身の
//     実効幅以下である（無関係な、開始フェンスより深くインデントされた
//     コードブロックを誤って終了候補と認識しない）
// (2) fence文字種が開始ノードと一致する
// (3) fence marker長が開始ノード以上（CommonMarkの閉じフェンス条件）
// (4) 終了候補ノード自身を閉じる有効な終了フェンス行を持たない（持つ
//     場合は「開始・終了フェンスが揃った独立した正常なコードブロック」
//     であり、崩壊シグネチャの終了ノードとして扱うとそのコード内容が
//     生Markdown文字列として再parseされ通常のMarkdown構文として変換
//     されてしまう。AGENTS.mdの安全不変条件「code内を変更しない」に
//     抵触するため、判別できない場合は修復せず元のASTを維持する
//     fail-closed方針を取る）
function isCollapsedFenceTerminator(
  startNode: Code,
  endNode: Code,
  sourceText: string,
): boolean {
  const startOffset = offsetOf(startNode, 'start');
  const endOffset = offsetOf(endNode, 'start');
  if (startOffset === undefined || endOffset === undefined) return false;
  const openMarker = fenceMarkerAtLineOf(sourceText, startOffset, {
    requireNoInfoString: false,
  });
  if (openMarker === undefined) return false;
  const closeMarker = fenceMarkerAtLineOf(sourceText, endOffset, {
    requireNoInfoString: true,
    maxIndent: indentWidth(openMarker.indent),
  });
  if (closeMarker === undefined) return false;
  if (openMarker.char !== closeMarker.char) return false;
  if (closeMarker.length < openMarker.length) return false;
  return !hasOwnClosingFenceLine(endNode, sourceText, closeMarker);
}

// 崩壊したリスト内コードフェンスの開始ノード（空code+lang付き、かつ閉じ
// フェンスを持たない単独行）を、最後のlistItemの最後の子として持つ場合のみ
// 返す。CommonMarkの仕様上、インデント不足で崩壊した行はリスト全体を終了
// させるため、崩壊が起こりうるのは最後のlistItemの末尾に限られる。
// この構造条件はリストの種別に依らないため、番号付き・番号なしを区別しない
// （findNestedUnclosedOpenTagHtmlと同じ判断）。
function findTrailingBrokenCodeStart(
  list: List,
  sourceText: string,
): Code | undefined {
  const lastItem = list.children.at(-1);
  const lastChild = lastItem?.children.at(-1);
  if (
    lastChild === undefined ||
    !isEmptyCodeWithLang(lastChild) ||
    !isUnclosedFenceLine(lastChild, sourceText)
  )
    return undefined;
  return lastChild;
}

// 開始・終了フェンスに挟まれた生文字列から、フェンス行自体（開始側の
// 改行、終了側の改行とインデント）だけを取り除き、コード本文を取り出す。
// 崩壊時に生じていた本文行の元のインデント・空行は、正規化・trimせず
// そのまま保持する。
// コード本文の起点は、開始ノードの終端ではなく開始フェンス「行」の終端で
// 求める。indented codeとしてparseされた開始ノードは、直後に続くインデント
// された本文行まで1つのノードへまとめてしまうため、ノード終端を起点にすると
// 取り込まれた本文行が復元結果から丸ごと落ちる。行末で切れば、開始ノードが
// 単独行の場合（リスト内の崩壊フェンス）と結果は変わらない。
function fenceLineEndOf(sourceText: string, node: Code): number | undefined {
  const start = offsetOf(node, 'start');
  if (start === undefined) return undefined;
  const newlineIndex = sourceText.indexOf('\n', start);
  return newlineIndex === -1 ? sourceText.length : newlineIndex;
}

function extractRawContent(
  sourceText: string,
  startNode: Code,
  endNode: Code,
): string | undefined {
  const contentStart = fenceLineEndOf(sourceText, startNode);
  const contentEnd = offsetOf(endNode, 'start');
  if (contentStart === undefined || contentEnd === undefined) return undefined;
  if (contentEnd < contentStart) return undefined;
  const between = sourceText.slice(contentStart, contentEnd);
  const withoutLeadingNewline = between.replace(/^\r?\n/u, '');
  return withoutLeadingNewline.replace(/\r?\n[ \t]*$/u, '');
}

// CommonMarkはタブを次のタブストップ（4の倍数列）まで展開するため、
// 終了フェンス行がタブでインデントされていると実効的に4スペース以上の
// インデントになる。この行が直前の本文行の直後（間に空行なし）にある
// 場合、lazy continuationにより独立したcodeノードにならず、直前の
// paragraphへ生文字列としてただ吸収されてしまう（実Notion Markdown API
// データで確認済み。開始行だけでなく終了行もタブでインデントされる
// パターン）。さらに、終了フェンス行の直後（空行なし）に別の本文行が
// 続く場合、その本文行も同じparagraphへ吸収され、終了フェンス行が
// paragraphの「途中」に位置することもある（実データで確認済み）。
// この場合、isCollapsedFenceTerminator（孤立codeノードを終了候補とする
// 経路）が前提とする「孤立した終了候補ノード」自体がASTに存在しない。
//
// paragraph吸収型として、崩壊開始の直後に連続する各paragraphの
// `position`範囲（生Markdown文字列のoffset範囲のみ。paragraphのinline
// 構造・children配列は一切参照しない。すでにMarkdownとして解釈された
// 結果を材料にすると、strong/inlineCode等へ変換済みの内容を誤ってcode
// 本文へ混入させかねないため）を、物理行単位でraw文字列として走査し、
// 終了フェンス行として成立する行を探す（paragraphの最終行に限定しない。
// ただし探索範囲全体を通して候補が複数見つかった場合は、どれが本当の
// 終端か判別できないためfail-closedとする。候補が一意の場合のみ修復
// する）。
interface FenceLineCandidate {
  paragraphIndex: number;
  lineStart: number;
  lineEnd: number;
}

// 単一paragraphのposition範囲内を物理行単位で走査し、終了フェンス行の
// 条件（indentation実効幅一致・marker文字種一致・marker長以上・
// info stringなし・行全体がindentation+marker+後方空白のみ）を満たす
// 行をすべて収集する（一意性判定は呼び出し元の責務）。
function findFenceLineCandidatesInParagraph(
  paragraph: RootContent,
  paragraphIndex: number,
  sourceText: string,
  openMarker: FenceMarker,
): FenceLineCandidate[] {
  const start = offsetOf(paragraph, 'start');
  const end = offsetOf(paragraph, 'end');
  if (start === undefined || end === undefined) return [];
  let searchEnd = end;
  if (sourceText[searchEnd - 1] === '\n') searchEnd -= 1;
  if (sourceText[searchEnd - 1] === '\r') searchEnd -= 1;
  if (searchEnd < start) return [];
  const candidates: FenceLineCandidate[] = [];
  let lineStart = start;
  while (lineStart <= searchEnd) {
    const newlineIndex = sourceText.indexOf('\n', lineStart);
    const lineEndExclusive =
      newlineIndex === -1 || newlineIndex > searchEnd
        ? searchEnd
        : newlineIndex;
    let effectiveLineEnd = lineEndExclusive;
    if (sourceText[effectiveLineEnd - 1] === '\r') effectiveLineEnd -= 1;
    const line = sourceText.slice(lineStart, effectiveLineEnd);
    const match = fenceMarkerLinePattern.exec(line);
    if (match) {
      const indent = match[1]!;
      const marker = match[2]!;
      const infoString = match[3]!.trim();
      if (
        infoString.length === 0 &&
        indentWidth(indent) === indentWidth(openMarker.indent) &&
        marker[0] === openMarker.char &&
        marker.length >= openMarker.length
      ) {
        candidates.push({
          paragraphIndex,
          lineStart,
          lineEnd: effectiveLineEnd,
        });
      }
    }
    if (lineEndExclusive >= searchEnd) break;
    lineStart = lineEndExclusive + 1;
  }
  return candidates;
}

interface AbsorbedFenceTermination {
  paragraphIndex: number;
  fenceLineStart: number;
  fenceLineEnd: number;
}

// 崩壊開始の直後に連続するparagraph群全体を通して終了フェンス行候補を
// 収集する。候補が0件（見つからない）または2件以上（どれが本当の終端か
// 判別不能）の場合はfail-closedとしてundefinedを返す。候補が一意の
// 場合のみ、そのparagraph・行位置を終端として返す。
function findAbsorbedFenceTermination(
  paragraphs: readonly RootContent[],
  sourceText: string,
  openMarker: FenceMarker,
): AbsorbedFenceTermination | undefined {
  const allCandidates: FenceLineCandidate[] = [];
  for (const [paragraphIndex, paragraph] of paragraphs.entries()) {
    allCandidates.push(
      ...findFenceLineCandidatesInParagraph(
        paragraph,
        paragraphIndex,
        sourceText,
        openMarker,
      ),
    );
  }
  if (allCandidates.length !== 1) return undefined;
  const candidate = allCandidates[0]!;
  return {
    paragraphIndex: candidate.paragraphIndex,
    fenceLineStart: candidate.lineStart,
    fenceLineEnd: candidate.lineEnd,
  };
}

// 開始フェンス行の直後から、指定offset（終了フェンス行の行頭）までの
// 生Markdown文字列をそのままスライスする。複数paragraph境界（空行）を
// 跨いでいても正規化・trim・再parseせず、byte-for-byteで保持する。
function extractRawContentToOffset(
  sourceText: string,
  startNode: Code,
  contentEndOffset: number,
): string | undefined {
  const contentStart = fenceLineEndOf(sourceText, startNode);
  if (contentStart === undefined) return undefined;
  if (contentEndOffset < contentStart) return undefined;
  const between = sourceText.slice(contentStart, contentEndOffset);
  const withoutLeadingNewline = between.replace(/^\r?\n/u, '');
  return withoutLeadingNewline.replace(/\r?\n$/u, '');
}

// 終了フェンス行が、終端paragraphの最終行でなかった場合（フェンス行の
// 直後に空行なしで別の本文行が同一paragraphへ吸収されているケース）、
// フェンス行より後・paragraph終端までの生Markdown文字列を取り出す。
// フェンス行がparagraphの最終行だった場合は空文字列を返す（従来ケース）。
function extractTrailingFromParagraph(
  sourceText: string,
  paragraph: RootContent,
  fenceLineEnd: number,
): string | undefined {
  const paragraphEnd = offsetOf(paragraph, 'end');
  if (paragraphEnd === undefined) return undefined;
  if (fenceLineEnd > paragraphEnd) return undefined;
  // フェンス行がparagraphの最終行と一致する場合（フェンス行の終端と
  // paragraph自体の終端が同じoffset）、後続本文は存在しない（従来
  // ケース）。この場合、sourceText[fenceLineEnd]がparagraph自体を終端
  // させる改行と一致することがあり、それを「フェンス行後の改行を1つ
  // 消費する」ロジックでスキップするとcontentStartがparagraphEndを
  // 超えてしまう。これは実際にはエラーではなく「trailingが空」を
  // 意味するため、先に空文字列として確定させる。
  if (fenceLineEnd === paragraphEnd) return '';
  let contentStart = fenceLineEnd;
  if (sourceText[contentStart] === '\r') contentStart += 1;
  if (sourceText[contentStart] === '\n') contentStart += 1;
  if (contentStart > paragraphEnd) return undefined;
  return sourceText.slice(contentStart, paragraphEnd);
}

// 閉じフェンス跡（孤立codeノード）は、実効インデント幅が0〜3のときは
// CommonMark上「新たに開いたが閉じられていないコードフェンス」として
// 扱われ、その直後に他の本文が続く実データでは、次の実際のフェンスまたは
// EOFまでの本文をvalueへ巻き込んでしまう（value===''にならない）。一方、
// 実効インデント幅が4以上（例: タブ1つ）のときはCommonMarkの「インデント
// コードブロック」規則で扱われ、value自体がインデント除去後の生の内容
// （フェンス跡の文字列そのもの含む）になるため、value===''になるとは
// 限らない。いずれの場合も、閉じフェンス自身の行の直後（次の改行の後）から
// ノード終端までを巻き込まれた後続本文として取り出す。閉じフェンス自身の
// 行がノードの最後の行（後続本文が無い）の場合はその改行がノード終端と
// 一致するため、空文字列を返す（異常ではない）。
function extractTrailingContent(
  sourceText: string,
  endNode: Code,
): string | undefined {
  if (endNode.value === '') return '';
  const delimiterStart = offsetOf(endNode, 'start');
  const contentEnd = offsetOf(endNode, 'end');
  if (delimiterStart === undefined || contentEnd === undefined)
    return undefined;
  const afterDelimiterNewline = sourceText.indexOf('\n', delimiterStart);
  if (afterDelimiterNewline === -1 || afterDelimiterNewline > contentEnd)
    return undefined;
  if (afterDelimiterNewline === contentEnd) return '';
  return sourceText.slice(afterDelimiterNewline + 1, contentEnd);
}

// 保護範囲がどの経路で確定したか。修復側が「この根拠でしか修復してよく
// ない」形を限定するために使う。
//
// - `nested`: 崩壊シグネチャが1つの文字列の中で開始・終了とも完結している
//   （リスト内の崩壊フェンス、trailing内部で閉じている崩壊フェンス）
// - `extended`: 既知タグの吸収を追い、吸収境界より後ろにある閉じフェンスまで
//   到達して開始・閉じ位置の両方を確認できた
//
// トップレベルのindented codeとして現れる崩壊フェンスは、著者が意図して
// 書いたインデントコードブロックと見た目が区別できない。修復根拠を
// `extended`に限定することで、既知タグの吸収を確認できた場合だけに絞る。
export type ProtectedRangeOrigin = 'nested' | 'extended';

export interface ProtectedRange {
  start: number;
  end: number;
  origin: ProtectedRangeOrigin;
}

// protectedRangesの整合性を検証する。半開区間[start, end)で
// 0 <= start < end <= textLengthを満たさないrangeが1件でもあれば、
// pre-scan全体を信頼できないとみなし空配列を返す（fail-closed）。
// 完全一致するrangeはdeduplicateする。異なるrange同士が部分的にでも
// 重なる場合は、どちらが正しいか判別できないため空配列を返す（重なった
// rangeを広くmergeして保護する設計は、誤検出した範囲までcode扱いして
// 通常のMarkdown変換を止めてしまうため採用しない）。呼び出し元は
// pre-scan直後・offset調整後・trailing相対座標変換後のそれぞれで
// この関数を通す。
export function validateProtectedRanges(
  ranges: readonly ProtectedRange[],
  textLength: number,
): ProtectedRange[] {
  for (const range of ranges) {
    if (
      !Number.isInteger(range.start) ||
      !Number.isInteger(range.end) ||
      range.start < 0 ||
      range.end <= range.start ||
      range.end > textLength
    )
      return [];
  }
  // 完全一致するrangeは1件へ統合する。複数の経路が同じ範囲へ到達した場合、
  // 由来は`extended`を優先する（`nested`へ落とすと、由来を見る修復側の
  // ゲートが「両方の経路で見つかった」ことを理由に通らなくなる）。
  const deduped: ProtectedRange[] = [];
  for (const range of ranges) {
    const existing = deduped.find(
      (d) => d.start === range.start && d.end === range.end,
    );
    if (existing === undefined) {
      deduped.push({ ...range });
      continue;
    }
    if (range.origin === 'extended') existing.origin = 'extended';
  }
  const sorted = [...deduped].sort((a, b) => a.start - b.start);
  for (let i = 1; i < sorted.length; i += 1) {
    if (sorted[i]!.start < sorted[i - 1]!.end) return [];
  }
  return sorted;
}

// `candidate`が`ranges`のいずれかと部分的に重なる（完全一致ではない重なりを
// 持つ）かを判定する。同じ崩壊を別々の経路が検出したとき、閉じフェンス跡の
// 扱いの違いから終端だけが数バイトずれることがある。そのまま両方を渡すと
// validateProtectedRangesが部分重複とみなして全体をfail-closedにし、本来
// 通っていた修復まで止まってしまうため、呼び出し元は追加候補をこの判定で
// 選別する。完全一致はvalidateProtectedRangesが1件へ統合できるので重複と
// みなさない。
export function overlapsPartially(
  candidate: ProtectedRange,
  ranges: readonly ProtectedRange[],
): boolean {
  return ranges.some(
    (range) =>
      range.start < candidate.end &&
      candidate.start < range.end &&
      !(range.start === candidate.start && range.end === candidate.end),
  );
}

// rename前後の2回のpre-scanが同じ崩壊フェンスへ到達しても、検出経路が違うと
// 開始offsetが数バイトずれることがある（rename前はcalloutのtrailing内の
// リスト項目として、rename後はsynced-blockのtrailing内の行として検出され、
// フェンス行の先頭インデントを範囲に含むかどうかが変わる）。
//
// 本処理のparseはrename後のテキストに対して行われるため、修復側のゲートが
// 見るべきはrename後（probe）の範囲である。ただしrename自体の保護を弱めては
// ならないので、probeの範囲がrename前の範囲を包含している場合だけ置き換え、
// 包含していなければprobe側を捨ててrename前の範囲を残す（修復はfail-closedに
// なるが、code本文のバイト列は守られる）。
export function mergeProbeProtectedRanges(
  initialRanges: readonly ProtectedRange[],
  probeRanges: readonly ProtectedRange[],
): ProtectedRange[] {
  const merged = [...initialRanges];
  for (const probe of probeRanges) {
    const overlapping = merged.filter(
      (range) => range.start < probe.end && probe.start < range.end,
    );
    const contains = overlapping.every(
      (range) => probe.start <= range.start && range.end <= probe.end,
    );
    if (!contains) continue;
    for (const range of overlapping) merged.splice(merged.indexOf(range), 1);
    merged.push(probe);
  }
  return merged;
}

// pre-parse正規化（renameKnownUnderscoreTags/insertZeroWidthSpaceForBoldFlanking）
// は、code/inlineCodeノードの範囲（collectUneditableRanges）だけを除外
// 範囲としている。しかし崩壊コードフェンスのcode本文は、初回parse時点
// ではcodeノードとして認識されず、その除外範囲に含まれない。放置すると
// pre-parse正規化がcode本文を書き換えてしまい（例:
// `<synced_block>`→`<synced-block>`、`**`直後のU+200B挿入）、「code本文は
// 元のNotion Markdownと完全一致する」という不変条件に違反する。
//
// pre-parse正規化より前の時点（sentinel退避後・rename前）のmarkdownに
// 対して、repairBrokenCodeFencesと同じ崩壊シグネチャ判定ロジックを、
// ASTを書き換えずに範囲収集のみ行う形で先に実行し、崩壊code本文の範囲を
// 確定する。これをpre-parse正規化の除外範囲に追加することで、崩壊code
// 本文がrename/U+200B挿入の対象にならないようにする。
//
// root.children（トップレベル）のみを対象にする。listItem内のネスト、
// calloutMarkdown/columnsMarkdownが生成するfragment内（既存の非再帰的
// 変換という別の既知の制約。Phase 2/3参照）で崩壊コードフェンスが発生
// するケースは実データで未確認のため、対象外とする（本修復側で、対応
// する保護範囲が見つからない場合はfail-closedとして修復しない設計の
// ため、安全側に倒れる。過検出にはならない）。
//
// 一方、空行を挟んで分裂したcallout（Phase 8 AC-11、enhanced-markdown.ts
// のjoinSplitCallouts）のtrailing部分は、この関数の主要ループ内で
// callout分裂パターンを検出し、後述のcollectCollapsedCodeCalloutTrailingRanges
// 相当の処理で対象に含める（Phase 10）。joinSplitCallouts自体が同種の
// 開始・終了ペア検出ロジックを持つが、broken-code-fence.tsは
// enhanced-markdown.tsに依存しない設計（依存方向を一方向に保つ）ため、
// 判定ロジックをここに複製する。
//
// 経路1（孤立codeノード型）の保護範囲は「開始フェンス行の先頭」〜
// 「終了ノードのフェンス跡の開始位置」まで（trailing巻き込み部分は
// 通常Markdownとして正規化対象にすべきなので保護しない。extractRawContent
// と同じ境界）。経路2（paragraph吸収型）の保護範囲は「開始フェンス行の
// 先頭」〜「終了フェンス行の末尾」まで（trailing部分は保護しない。
// extractRawContentToOffsetと同じ境界）。
// 経路1・経路2どちらも、崩壊シグネチャが確定した際に後続本文
// （trailing）をfragmentとして再帰的にrepairBrokenCodeFencesへ渡す
// 設計になっている（隣接する崩壊リストの再帰修復等）。trailingは
// sourceTextからスライスされ、fragmentとして独立にparseされるため、
// pre-scanもこれと同じtrailing抽出・fragment化・再帰探索を行わないと、
// trailing内にネストした崩壊コードフェンスの保護範囲を検出できない
// （既存のPhase 7回帰テスト「隣接する2つの崩壊リストが...再帰的に
// 修復される」で確認済み）。ネストして見つかった範囲は、trailing文字列
// 基準のoffsetから、外側のsourceText基準のoffsetへtrailingBaseOffsetを
// 加算して変換する。
function collectNestedRangesFromTrailing(
  trailing: string,
  trailingBaseOffset: number,
): ProtectedRange[] {
  if (trailing === '') return [];
  try {
    const fragment = fragmentProcessor.parse(trailing);
    return collectCollapsedCodeRanges(fragment.children, trailing).map(
      (range) => ({
        ...range,
        start: range.start + trailingBaseOffset,
        end: range.end + trailingBaseOffset,
      }),
    );
  } catch {
    // remark-parseは通常どのような文字列に対しても例外を投げないため
    // 実行時には到達しない想定。本修復側と同じくfail-closed（何も
    // 追加しない）として扱う。
    return [];
  }
}

// 呼び出し元は2種類ある。(1) 開始・閉じタグの両方を自身の中に持つ既知タグhtmlノードの
// 後続本文（trailing）を渡す経路。(2) 閉じタグを自身の中に持たないhtmlノードが、
// ノード自身の範囲を渡す経路（タグ名は問わない。HTMLブロックの吸収が本文の空行で
// 終わると、閉じフェンスが後続の兄弟へ落ちるため）。どちらも渡された範囲を
// 独立にparseした結果が、崩壊フェンス開始シグネチャ（findUnterminatedFenceStart）
// で終わっている場合、本来の閉じフェンスはtrailingの境界より後の元文書側に
// 存在する（階層B、Phase 16の仕組みと同型だが、trailing側の開始・終了が
// 別ノードに分裂するのではなく、開始ノード自身が既にtrailingとして自己
// 完結しているケース。実データで確認済み：番号付きリストに包まれない
// トップレベルのコードフェンスが、callout吸収境界の直後で開始し、閉じ
// フェンスは元文書側の後続ノードに残る）。trailingの終端（元文書の絶対
// offset）から先を独立にparseし、最初のトップレベルノードが自然に
// 完結していることを確認できた場合のみ、開始フェンス行から閉じフェンス
// 自然終端までの範囲をprotectedRangesへ追加する。確認できない場合は
// 何も追加しない（fail-closed）。
// 呼び出しタイミングの注意: このpre-scanは`renameKnownUnderscoreTags`（`synced_block`→
// `synced-block`等のリネーム）より前の生Markdownに対して実行される。
// アンダースコア付きタグ名はリネーム前は無効なHTMLタグ名としてただの
// 地の文になり`html`型ノードとして認識されないため、この分岐が
// トップレベルで実際に発火するのは主に`callout`（アンダースコアを
// 含まないため常に有効なタグ名）である。`synced-block`/
// `synced-block-reference`をトップレベルで拾うには、呼び出し元が
// リネーム後のテキストへもう一度pre-scanを掛ける必要がある
// （enhanced-markdown.tsのprobe pre-scanと`mergeProbeProtectedRanges`）。
function collectExtendedRangeForUnterminatedTrailing(
  trailing: string,
  trailingStart: number,
  trailingEnd: number,
  fullSourceText: string,
): ProtectedRange[] {
  try {
    const fragment = fragmentProcessor.parse(trailing);
    const unterminated = findUnterminatedFenceStart(
      fragment.children,
      trailing,
    );
    if (unterminated === undefined) return [];
    const openFenceLineAbsoluteStart = trailingStart + unterminated.startOffset;
    const extendedEnd = findFenceExtensionEnd(
      fullSourceText,
      openFenceLineAbsoluteStart,
      trailingEnd,
    );
    if (extendedEnd === undefined || extendedEnd <= trailingEnd) return [];
    return [
      {
        start: openFenceLineAbsoluteStart,
        end: extendedEnd,
        origin: 'extended',
      },
    ];
  } catch {
    return [];
  }
}

// paragraphが「未閉じcallout開始」（開始<callout ...>タグをinline HTML
// ノードとして含み、そのparagraph内に対応する</callout>を含まない）かを
// 判定する。enhanced-markdown.tsのunclosedCalloutOpenParagraphと同型の
// 判定（依存方向を保つための複製、上のコメント参照）。pre-scanでは
// openingTag/bodyPrefixの取り出しは不要なため、判定結果のみ返す。
function isUnclosedCalloutOpenParagraph(node: RootContent): boolean {
  if (node.type !== 'paragraph') return false;
  const children = node.children;
  const openIndex = children.findIndex(
    (child) =>
      child.type === 'html' &&
      child.value.trim().toLowerCase().startsWith('<callout'),
  );
  if (openIndex === -1) return false;
  const rest = children.slice(openIndex);
  return !rest.some(
    (child) =>
      child.type === 'html' && child.value.toLowerCase().includes('</callout>'),
  );
}

export interface KnownTagCloseTrailingRange {
  trailingStart: number;
  trailingEnd: number;
  // `</callout>`タグ自体の終端offset（trailingStartは後続の改行スキップ
  // 後のoffsetのため、タグ直後の生位置が別途必要な呼び出し元向け。
  // Phase 11のリスト境界をまたぐcallout結合で使用する。
  closeTagEnd: number;
}

// callout終了ノード（html型、value中に</callout>を含む）の生Markdown
// 文字列上での位置から、`</callout>`直後（改行を1つスキップした後）から
// ノード終端までのoffset範囲を計算する。node.valueの文字列操作ではなく
// sourceTextのoffsetベースで計算する（他のtrailing抽出関数と同じ設計
// 方針。remarkのparse正規化でvalueがsourceTextと厳密に一致しない場合が
// あっても、offsetベースなら安全）。`</callout>`を含まない、または
// position情報が欠落している場合はundefinedを返す。
// enhanced-markdown.tsのinlineKnownTagNamesと同じ値だが、依存方向を
// 保つため（broken-code-fence.tsはenhanced-markdown.tsに依存しない）
// ここで複製する。callout/synced-block/synced-block-referenceの
// リスト境界分裂検出はPhase 15でcallout専用からタグ名パラメータ化した。
export type KnownBlockTagName =
  'callout' | 'synced-block' | 'synced-block-reference' | 'table';

// 崩壊コードフェンスのpre-scanが対象にするタグ。tableは型には含めるが
// この一覧には入れない。tableの本文はセル要素だけで構成され、コードフェンスを
// 直接持たないため、フェンスの保護範囲を確定する経路の対象にならない。
const KNOWN_BLOCK_TAG_NAMES: readonly KnownBlockTagName[] = [
  'callout',
  'synced-block',
  'synced-block-reference',
];

// nodeの開始行が、tagName自身の開始タグ（`<tagName ...>`）であるかを
// 判定する。findNestedUnclosedOpenTagHtmlと同じ境界判定
// （タグ名の後にwhitespace/`>`/`/`を要求し、`synced-block`が
// `synced-block-reference`のprefixとして誤マッチしないようにする）。
function matchesOwnOpenTag(value: string, tagName: KnownBlockTagName): boolean {
  const openTagPattern = new RegExp(`^<${tagName}(?:[\\s>/]|$)`, 'iu');
  return openTagPattern.test(value.trim());
}

export function findKnownTagCloseTrailingRange(
  sourceText: string,
  closeNode: RootContent,
  tagName: KnownBlockTagName = 'callout',
): KnownTagCloseTrailingRange | undefined {
  if (closeNode.type !== 'html') return undefined;
  const start = offsetOf(closeNode, 'start');
  const end = offsetOf(closeNode, 'end');
  if (start === undefined || end === undefined) return undefined;
  const raw = sourceText.slice(start, end);
  const closeTag = `</${tagName}>`;
  const closeIndex = raw.toLowerCase().indexOf(closeTag);
  if (closeIndex === -1) return undefined;
  const closeTagEnd = start + closeIndex + closeTag.length;
  let trailingStart = closeTagEnd;
  if (sourceText[trailingStart] === '\r') trailingStart += 1;
  if (sourceText[trailingStart] === '\n') trailingStart += 1;
  return { trailingStart, trailingEnd: end, closeTagEnd };
}

// リスト境界をまたぐcallout/synced-block/synced-block-reference分裂
// （Phase 11、Phase 15でタグ名パラメータ化）: 開始タグが、リストの
// 最後のlistItemの最後の子としてブロックレベルのhtmlノードで存在し、
// そのノード自身の中に対応する閉じタグを含まない場合を検出する。
// 「最後のlistItemの最後の子」限定はfindTrailingBrokenCodeStartと
// 同じ設計判断（CommonMarkのHTML block吸収がコンテナ境界で打ち切られる
// 位置は、リスト全体の最後のlistItemの末尾に限られるため）。番号付き・
// 番号なしどちらのリストにも起こりうるため、orderedの制限は設けない
// （Phase 5の崩壊コードフェンス検出とは異なる制約）。
export interface SplitKnownBlockMatch {
  openNode: RootContent;
  // 閉じタグノードの直前の兄弟の終端。開始タグを含むlistの直後に閉じタグが来る
  // 隣接形では、listの終端（＝開始htmlノードの終端）と一致する。
  bodyEnd: number;
  closeNode: RootContent;
  closeIndex: number;
}

// 閉じタグのhtmlノードとして受理できるのは、先頭の空白を除いた直後が対象タグの
// 閉じタグそのものである場合に限る。ノード内のどこかに`</tag>`という文字列が
// あるだけでは、コメント・CDATA・属性値・コード風の内容を閉じタグと取り違える。
function startsWithClosingTag(
  node: RootContent,
  tagName: KnownBlockTagName,
): boolean {
  if (node.type !== 'html') return false;
  return node.value.trimStart().toLowerCase().startsWith(`</${tagName}>`);
}

// リスト境界をまたぐ既知タグの分裂を、同一children配列の前方走査で対応付ける。
// 開始タグがlistの中に閉じ込められ、本文が別のノードとしてlistと閉じタグの間へ
// 分かれる形（入れ子リストの直後にタグを置いた場合に生じる）を扱う。
//
// 間に許すのはparagraphだけにする。list・blockquote・code・html・table等が
// 挟まる場合、それが開始タグの本文なのか独立した兄弟なのかをASTからは
// 証明できないため、結合せず元のHTMLを保持する。
export function findSplitKnownBlockAfterList(
  children: readonly RootContent[],
  listIndex: number,
  tagName: KnownBlockTagName,
): SplitKnownBlockMatch | undefined {
  const list = children[listIndex];
  if (list === undefined || list.type !== 'list') return undefined;
  const openNode = findNestedUnclosedOpenTagHtml(list, tagName);
  if (openNode === undefined) return undefined;

  let closeIndex = listIndex + 1;
  while (children[closeIndex]?.type === 'paragraph') closeIndex += 1;
  const candidate = children[closeIndex];
  if (candidate === undefined) return undefined;
  const nested =
    candidate.type === 'list'
      ? findNestedClosingTagHtml(candidate, tagName)
      : undefined;
  const closeNode = nested?.closeNode ?? candidate;
  if (!startsWithClosingTag(closeNode, tagName)) return undefined;

  // 閉じタグが入れ子listの中にある場合はその直前のノードを本文終端に使う。
  // 入れ子でない場合と、入れ子だが閉じタグだけの単一項目listだった場合は、
  // どちらもlist自体の直前の兄弟へ落とす（後者ではlistが閉じタグ以外の内容を
  // 持たないため、本文終端としては同じ位置になる）。
  const previous = nested?.previous ?? children[closeIndex - 1];
  const openStart = offsetOf(openNode, 'start');
  const bodyEnd =
    previous === undefined ? undefined : offsetOf(previous, 'end');
  const closeStart = offsetOf(closeNode, 'start');
  if (
    openStart === undefined ||
    bodyEnd === undefined ||
    closeStart === undefined
  )
    return undefined;
  if (!(openStart < bodyEnd && bodyEnd <= closeStart)) return undefined;

  return { openNode, bodyEnd, closeNode, closeIndex };
}

// 閉じタグが後続listの末尾へ吸収された形を検出する。開始側が「最後のlistItemの
// 最後の子」を探すのと対称に、閉じ側も同じ深さまで降りる。本文の末尾が箇条書きだと、
// 閉じタグはその最後の項目へ吸収され、開始タグのあるlistとは別のサブツリーに落ちる。
// 探索の深さを開始側と閉じ側で揃えないと、片側だけが到達できず黙ってfail-closedになる。
function findNestedClosingTagHtml(
  list: List,
  tagName: KnownBlockTagName,
): { closeNode: RootContent; previous: RootContent | undefined } | undefined {
  const lastItem = list.children.at(-1);
  const lastChild = lastItem?.children.at(-1);
  if (lastChild === undefined || !startsWithClosingTag(lastChild, tagName))
    return undefined;
  // 本文の終端は閉じタグ直前のノード。閉じタグが項目の唯一の子である場合は、
  // 1つ前のlistItem自身が直前のノードになる。
  const previous = lastItem?.children.at(-2) ?? list.children.at(-2);
  return { closeNode: lastChild, previous };
}

export function findNestedUnclosedOpenTagHtml(
  list: List,
  tagName: KnownBlockTagName = 'callout',
): RootContent | undefined {
  const lastItem = list.children.at(-1);
  const lastChild = lastItem?.children.at(-1);
  if (
    lastChild === undefined ||
    lastChild.type !== 'html' ||
    !matchesOwnOpenTag(lastChild.value, tagName) ||
    lastChild.value.toLowerCase().includes(`</${tagName}>`)
  )
    return undefined;
  return lastChild;
}

// 既知タグの吸収が生んだtrailing範囲から、保護すべき範囲をすべて集める。
// 収集は2種類あり、どちらか一方だけを呼ぶと片方の欠陥が黙って未修復になる。
//
// - nested range: trailing内部に閉じている崩壊コードフェンスの本文範囲
// - extended range: trailingの末尾へ開いたまま到達したフェンスに対応する、
//   trailing境界より後ろの閉じフェンスまでを含む範囲
//
// 修復側（transformParentの各分岐）はどちらの形も扱えるので、pre-scan側が
// 片方しか呼ばないと修復側のゲート（protectedRangesとの一致確認）が通らず
// fail-closedのまま残る。両者の対称性をこの関数1つで担保する。
function collectRangesForKnownTagTrailing(
  trailing: string,
  trailingStart: number,
  trailingEnd: number,
  sourceText: string,
): ProtectedRange[] {
  return [
    ...collectNestedRangesFromTrailing(trailing, trailingStart),
    ...collectExtendedRangeForUnterminatedTrailing(
      trailing,
      trailingStart,
      trailingEnd,
      sourceText,
    ),
  ];
}

export function collectCollapsedCodeRanges(
  children: readonly RootContent[],
  sourceText: string,
): ProtectedRange[] {
  const ranges: ProtectedRange[] = [];
  let index = 0;
  while (index < children.length) {
    const node = children[index]!;
    if (isUnclosedCalloutOpenParagraph(node)) {
      const nextNode = children[index + 1];
      const trailingRange =
        nextNode === undefined
          ? undefined
          : findKnownTagCloseTrailingRange(sourceText, nextNode);
      if (trailingRange !== undefined) {
        const { trailingStart, trailingEnd } = trailingRange;
        if (trailingEnd > trailingStart) {
          const trailing = sourceText.slice(trailingStart, trailingEnd);
          ranges.push(
            ...collectRangesForKnownTagTrailing(
              trailing,
              trailingStart,
              trailingEnd,
              sourceText,
            ),
          );
        }
        index += 2;
        continue;
      }
      index += 1;
      continue;
    }
    if (node.type === 'html') {
      const tagName = KNOWN_BLOCK_TAG_NAMES.find((name) =>
        matchesOwnOpenTag(node.value, name),
      );
      const trailingRange =
        tagName === undefined
          ? undefined
          : findKnownTagCloseTrailingRange(sourceText, node, tagName);
      if (trailingRange !== undefined) {
        const { trailingStart, trailingEnd } = trailingRange;
        if (trailingEnd > trailingStart) {
          const trailing = sourceText.slice(trailingStart, trailingEnd);
          ranges.push(
            ...collectRangesForKnownTagTrailing(
              trailing,
              trailingStart,
              trailingEnd,
              sourceText,
            ),
          );
        }
      } else {
        // 閉じタグがこのノードの中に無い場合。HTMLブロックの吸収が本文の空行で
        // 終わると、閉じフェンスも閉じタグも後続の兄弟ノードへ落ちる。ノード自身の
        // 範囲を対象に未終端フェンスを探し、対応する閉じフェンスまでを保護範囲として
        // 確定する。これが無いと修復側のゲート（protectedRangesとの一致確認）が
        // 通らず、コード本文が地の文として出力される（`#`で始まる行が見出しへ
        // 化ける等の情報破壊を伴う）。
        //
        // 対象をノード先頭のタグ名で絞らない。保護範囲の確定が要求する証拠は
        // 「単体parseした末尾が未終端フェンスであること」と「元文書側に対応する
        // 閉じフェンスが見つかること」の2つで、どちらもタグ名に依らない。実データでは
        // type 6の`<tr>`が段落を中断して始まるノードと、`<table>`起点のノードの
        // 両方でフェンスが吸収されており、タグ名で絞ると到達できなかった。
        const start = offsetOf(node, 'start');
        const end = offsetOf(node, 'end');
        if (start !== undefined && end !== undefined) {
          ranges.push(
            ...collectExtendedRangeForUnterminatedTrailing(
              sourceText.slice(start, end),
              start,
              end,
              sourceText,
            ),
          );
        }
      }
      index += 1;
      continue;
    }
    if (node.type !== 'list') {
      index += 1;
      continue;
    }
    const splitMatch = findSplitKnownBlockAfterList(children, index, 'callout');
    if (splitMatch !== undefined) {
      const trailingRange = findKnownTagCloseTrailingRange(
        sourceText,
        splitMatch.closeNode,
      );
      if (trailingRange !== undefined) {
        const { trailingStart, trailingEnd } = trailingRange;
        if (trailingEnd > trailingStart) {
          const trailing = sourceText.slice(trailingStart, trailingEnd);
          ranges.push(
            ...collectRangesForKnownTagTrailing(
              trailing,
              trailingStart,
              trailingEnd,
              sourceText,
            ),
          );
        }
        index = splitMatch.closeIndex + 1;
        continue;
      }
    }
    const startNode = findTrailingBrokenCodeStart(node, sourceText);
    if (startNode === undefined) {
      index += 1;
      continue;
    }
    let cursor = index + 1;
    while (children[cursor]?.type === 'paragraph') cursor += 1;
    const paragraphCount = cursor - (index + 1);
    if (paragraphCount === 0) {
      index += 1;
      continue;
    }
    const startOffset = offsetOf(startNode, 'start');
    const endNode = children[cursor];
    if (
      startOffset !== undefined &&
      endNode !== undefined &&
      isBareCode(endNode) &&
      isCollapsedFenceTerminator(startNode, endNode, sourceText)
    ) {
      const end = offsetOf(endNode, 'start');
      if (end !== undefined) {
        ranges.push({ start: startOffset, end, origin: 'nested' });
        const trailing = extractTrailingContent(sourceText, endNode);
        const delimiterStart = offsetOf(endNode, 'start');
        if (
          trailing !== undefined &&
          trailing !== '' &&
          delimiterStart !== undefined
        ) {
          const afterDelimiterNewline = sourceText.indexOf(
            '\n',
            delimiterStart,
          );
          if (afterDelimiterNewline !== -1)
            ranges.push(
              ...collectNestedRangesFromTrailing(
                trailing,
                afterDelimiterNewline + 1,
              ),
            );
        }
      }
      index = cursor + 1;
      continue;
    }
    const openMarker =
      startOffset === undefined
        ? undefined
        : fenceMarkerAtLineOf(sourceText, startOffset, {
            requireNoInfoString: false,
          });
    if (openMarker !== undefined && startOffset !== undefined) {
      const paragraphs = children.slice(index + 1, cursor);
      const termination = findAbsorbedFenceTermination(
        paragraphs,
        sourceText,
        openMarker,
      );
      if (termination !== undefined) {
        ranges.push({
          start: startOffset,
          end: termination.fenceLineEnd,
          origin: 'nested',
        });
        const terminationParagraph = paragraphs[termination.paragraphIndex]!;
        const trailing = extractTrailingFromParagraph(
          sourceText,
          terminationParagraph,
          termination.fenceLineEnd,
        );
        if (trailing !== undefined && trailing !== '') {
          let trailingBaseOffset = termination.fenceLineEnd;
          if (sourceText[trailingBaseOffset] === '\r') trailingBaseOffset += 1;
          if (sourceText[trailingBaseOffset] === '\n') trailingBaseOffset += 1;
          ranges.push(
            ...collectNestedRangesFromTrailing(trailing, trailingBaseOffset),
          );
        }
        index = index + 1 + termination.paragraphIndex + 1;
        continue;
      }
    }
    index += 1;
  }
  return ranges;
}

interface MaybeParent {
  children?: RootContent[];
}

// transformParentは各parentの`children`に対して再帰的に処理を適用する
// （listItem内のネストしたlist等）。pre-scanもこれと同じ再帰構造で
// documentのASTツリー全体を辿り、各階層のchildren配列に対して
// collectCollapsedCodeRangesを適用する。html型ノード（synced_block等の
// 中身）は`children`を持たずtransformParent側も別のsourceTextで再帰
// fragment化するため、この再帰では潜らない（fragment内は既存の設計どおり
// pre-scan対象外＝fail-closedとして扱う。broken-code-fence.tsの
// repairBrokenCodeFences呼び出し側コメント参照）。
export function collectCollapsedCodeRangesDeep(
  parent: MaybeParent,
  sourceText: string,
): ProtectedRange[] {
  const children = parent.children;
  if (children === undefined) return [];
  const ranges = collectCollapsedCodeRanges(children, sourceText);
  for (const child of children) {
    if ('children' in child && Array.isArray(child.children))
      ranges.push(...collectCollapsedCodeRangesDeep(child, sourceText));
  }
  return ranges;
}

// 経路1・経路2それぞれで確定した候補範囲が、pre-scan（collectCollapsedCodeRanges）
// で事前に検出された保護範囲のいずれかと完全一致するかを確認する。
// pre-scanはpre-parse正規化前のmarkdownに対して行われ、本修復はpre-parse
// 正規化後のsourceTextに対して行われる（呼び出し元がoffsetを正規化後の
// 座標へ調整済みのprotectedRangesを渡す）。一致しない場合、pre-scanで
// 保護されなかった範囲がpre-parse正規化の影響を受けた可能性があるため、
// 安全側に倒して修復しない。
// `requiredOrigin`を指定した場合、範囲が一致するだけでなく由来も一致して
// いなければ確認済みとみなさない（トップレベルのindented code経路が、
// 既知タグの吸収を確認できていない範囲を根拠に修復しないようにする）。
function isProtectedRangeConfirmed(
  start: number,
  end: number,
  protectedRanges: readonly ProtectedRange[],
  requiredOrigin?: ProtectedRangeOrigin,
): boolean {
  return protectedRanges.some(
    (range) =>
      range.start === start &&
      range.end === end &&
      (requiredOrigin === undefined || range.origin === requiredOrigin),
  );
}

// trailingをfragmentとして再帰的にrepairBrokenCodeFencesへ渡す際、
// pre-scanが検出した保護範囲（外側sourceText基準）のうち、trailingの
// 範囲内に完全に収まるものだけを、trailing文字列基準のoffsetへ変換して
// 引き継ぐ（collectNestedRangesFromTrailingの逆方向の変換）。
// enhanced-markdown.tsのjoinSplitCallouts（callout分裂結合のtrailing）も
// 同じ変換を必要とするためexportする（Phase 10）。
export function extractProtectedRangesForTrailing(
  protectedRanges: readonly ProtectedRange[],
  trailingBaseOffset: number,
  trailingLength: number,
): ProtectedRange[] {
  const trailingEnd = trailingBaseOffset + trailingLength;
  const result: ProtectedRange[] = [];
  for (const range of protectedRanges) {
    if (range.start >= trailingBaseOffset && range.end <= trailingEnd)
      result.push({
        ...range,
        start: range.start - trailingBaseOffset,
        end: range.end - trailingBaseOffset,
      });
  }
  return result;
}

const fragmentProcessor = unified().use(remarkParse).use(remarkGfm);

interface MaybePositioned {
  position?: unknown;
  children?: RootContent[];
}

// 差し戻すfragmentのノードはfragment化前の文字列基準のoffsetを持つ。
// 呼び出し元のtransformParentはこの後、元文書のsourceText基準でノードを
// 再帰処理するため、position情報を保持したままにすると、fragment内部
// （さらにネストしたlistItem等）で崩壊コードフェンスの検出やcallout結合
// が働いた場合に誤ったoffsetでsourceTextをスライスし、無関係な文字列を
// コード本文として書き込みかねない。以後の処理がoffsetに依存する関数は
// offset未定義を安全側フォールバックとして扱う設計のため、position自体
// を再帰的に削除しておけば以後は必ずフォールバックする。
// broken-code-fence.ts内のrepairBrokenCodeFencesだけでなく、
// enhanced-markdown.tsのjoinSplitCallouts（callout結合で後続本文を
// 再parseする際）でも同じ理由で必要なためexportする。
export function stripPositionsDeep(node: MaybePositioned): void {
  delete node.position;
  for (const child of node.children ?? []) stripPositionsDeep(child);
}

// 経路1（孤立codeノード型）を試す。成功時はtrue、それ以外の場合
// （シグネチャ不成立・fragment parse失敗を含む）はfalseを返す。
// 成功時は`result`への追加と`sourceIndexRef`の更新を呼び出し元の代わりに
// この関数が行う。確定した候補範囲（開始フェンス行〜フェンス跡の開始
// 位置）がprotectedRangesと完全一致しない場合、pre-parse正規化がcode
// 本文へ影響した可能性を排除できないため修復しない（fail-closed）。
function tryRepairIsolatedCodeSignature(
  node: RootContent,
  startNode: Code,
  children: readonly RootContent[],
  cursor: number,
  sourceText: string,
  result: RootContent[],
  protectedRanges: readonly ProtectedRange[],
  requiredOrigin?: ProtectedRangeOrigin,
): number | undefined {
  const endNode = children[cursor];
  if (
    endNode === undefined ||
    !isBareCode(endNode) ||
    !isCollapsedFenceTerminator(startNode, endNode, sourceText)
  )
    return undefined;
  const candidateStart = offsetOf(startNode, 'start');
  const candidateEnd = offsetOf(endNode, 'start');
  if (
    candidateStart === undefined ||
    candidateEnd === undefined ||
    !isProtectedRangeConfirmed(
      candidateStart,
      candidateEnd,
      protectedRanges,
      requiredOrigin,
    )
  )
    return undefined;
  const rawContent = extractRawContent(sourceText, startNode, endNode);
  const trailing = extractTrailingContent(sourceText, endNode);
  if (rawContent === undefined || trailing === undefined) return undefined;
  let fragmentChildren: RootContent[] = [];
  if (trailing !== '') {
    try {
      const fragment = fragmentProcessor.parse(trailing);
      // trailingはsourceText（pre-parse正規化後）からスライスされたもの。
      // pre-scan（collectCollapsedCodeRanges）もtrailingを同じ手順で
      // 再帰的に辿っているため、外側のprotectedRangesのうちtrailing範囲に
      // 収まるものをtrailing相対offsetへ変換して引き継ぐ（隣接する崩壊
      // リストの再帰修復に対応するため）。
      const delimiterStart = offsetOf(endNode, 'start');
      const afterDelimiterNewline =
        delimiterStart === undefined
          ? -1
          : sourceText.indexOf('\n', delimiterStart);
      const trailingProtectedRanges =
        afterDelimiterNewline === -1
          ? []
          : validateProtectedRanges(
              extractProtectedRangesForTrailing(
                protectedRanges,
                afterDelimiterNewline + 1,
                trailing.length,
              ),
              trailing.length,
            );
      fragment.children = repairBrokenCodeFences(
        fragment.children,
        trailing,
        trailingProtectedRanges,
      );
      for (const fragmentChild of fragment.children)
        stripPositionsDeep(fragmentChild);
      fragmentChildren = fragment.children;
    } catch {
      // remark-parseは通常どのような文字列に対しても例外を投げないため
      // 実行時には到達しない想定だが、中途半端に修復するより安全側に
      // 倒し、この崩壊リストは変換せず元のASTを維持するフォールバック
      // として残す。
      return undefined;
    }
  }
  startNode.value = rawContent;
  result.push(node);
  result.push(...fragmentChildren);
  return cursor + 1;
}

// 経路2（paragraph吸収型）を試す。成功時は次のindexを返し、それ以外は
// undefinedを返す（経路1と同じ規約）。終了フェンス行がparagraphの途中に
// あり、直後に同一paragraphへ吸収された後続本文がある場合、その本文は
// codeノードのvalueへ混ぜず、fragmentとして独立にraw parseしてから
// 修復済みcodeノードの直後へ差し戻す（code本文自体は絶対に再parseしない。
// 経路1のtrailing処理と同じ設計）。fragmentのparseまたは再構成に失敗
// した場合は、部分的に適用せず修復全体を中止する。
function tryRepairAbsorbedParagraphSignature(
  node: RootContent,
  startNode: Code,
  children: readonly RootContent[],
  index: number,
  cursor: number,
  sourceText: string,
  result: RootContent[],
  protectedRanges: readonly ProtectedRange[],
  requiredOrigin?: ProtectedRangeOrigin,
): number | undefined {
  const openOffset = offsetOf(startNode, 'start');
  if (openOffset === undefined) return undefined;
  const openMarker = fenceMarkerAtLineOf(sourceText, openOffset, {
    requireNoInfoString: false,
  });
  if (openMarker === undefined) return undefined;
  const paragraphs = children.slice(index + 1, cursor);
  const termination = findAbsorbedFenceTermination(
    paragraphs,
    sourceText,
    openMarker,
  );
  if (termination === undefined) return undefined;
  if (
    !isProtectedRangeConfirmed(
      openOffset,
      termination.fenceLineEnd,
      protectedRanges,
      requiredOrigin,
    )
  )
    return undefined;
  const rawContent = extractRawContentToOffset(
    sourceText,
    startNode,
    termination.fenceLineStart,
  );
  if (rawContent === undefined) return undefined;
  const terminationParagraph = paragraphs[termination.paragraphIndex]!;
  const trailing = extractTrailingFromParagraph(
    sourceText,
    terminationParagraph,
    termination.fenceLineEnd,
  );
  if (trailing === undefined) return undefined;
  let fragmentChildren: RootContent[] = [];
  if (trailing !== '') {
    try {
      const fragment = fragmentProcessor.parse(trailing);
      // 経路1と同じ理由で、外側のprotectedRangesのうちtrailing範囲に
      // 収まるものをtrailing相対offsetへ変換して引き継ぐ。
      let trailingBaseOffset = termination.fenceLineEnd;
      if (sourceText[trailingBaseOffset] === '\r') trailingBaseOffset += 1;
      if (sourceText[trailingBaseOffset] === '\n') trailingBaseOffset += 1;
      const trailingProtectedRanges = validateProtectedRanges(
        extractProtectedRangesForTrailing(
          protectedRanges,
          trailingBaseOffset,
          trailing.length,
        ),
        trailing.length,
      );
      fragment.children = repairBrokenCodeFences(
        fragment.children,
        trailing,
        trailingProtectedRanges,
      );
      for (const fragmentChild of fragment.children)
        stripPositionsDeep(fragmentChild);
      fragmentChildren = fragment.children;
    } catch {
      // remark-parseは通常どのような文字列に対しても例外を投げないため
      // 実行時には到達しない想定だが、後続本文だけ再構成に失敗した状態で
      // code本文だけ修復するのは中途半端になるため、修復全体を中止する。
      return undefined;
    }
  }
  startNode.value = rawContent;
  result.push(node);
  result.push(...fragmentChildren);
  const consumedCount = termination.paragraphIndex + 1;
  for (const remaining of paragraphs.slice(consumedCount))
    result.push(remaining);
  return index + 1 + consumedCount;
}

// Notion Markdown APIは、番号付きリスト内のコードフェンスにおいて開始行
// だけをリスト継続に必要な分だけインデントし、本文行をインデントしない
// ことがある。CommonMarkのリスト継続判定は本文行のインデント不足を検出
// するとリストをそこで終了させるため、本文行は独立したparagraphへ、
// 閉じフェンス行は独立したcodeノード（lang無し）へ分裂する（崩壊シグ
// ネチャ1: 空code+lang付き → 連続paragraph → 孤立code+lang無し）。
//
// さらに、開始行だけでなく閉じフェンス行もタブでインデントされている
// 場合、CommonMarkのタブ展開（次のタブストップまで）により閉じフェンス
// 行が実効的に4スペース以上のインデントとなり、直前の本文行との間に
// 空行がないためlazy continuationで独立ノードにならず、直前のparagraph
// へ生文字列として吸収される（崩壊シグネチャ2: 空code+lang付き →
// 連続paragraph、うち最後のparagraphの末尾物理行が閉じフェンス行）。
// 生Markdown文字列から該当範囲を直接スライスし、元のインデント・空行を
// 保ったまま正しいcodeノードとして再構成する。閉じフェンス跡が後続本文
// を巻き込んでいる場合（シグネチャ1）は、その本文を取り出して再parseし、
// 修復したcodeノードの直後へ差し戻す（後続本文自体は失わない）。
// シグネチャが一部しか揃わない場合（意図的な空コードブロック等）は
// 変換せず元のASTを維持する。
//
// `protectedRanges`は、pre-parse正規化（renameKnownUnderscoreTags/
// insertZeroWidthSpaceForBoldFlanking）より前にcollectCollapsedCodeRangesで
// 事前確定した崩壊code本文の範囲（呼び出し元がpre-parse正規化後の座標へ
// 調整済み）。経路1・経路2どちらも、確定した候補範囲がこの一覧に含まれる
// 場合のみ実際に修復する。含まれない場合、pre-scanで保護されなかった
// range（トップレベル以外、またはfragment再帰内）であり、pre-parse
// 正規化の影響を受けた可能性を排除できないため修復しない。
// 階層B（HTML fragment/root境界をまたぐ崩壊コードフェンス）: trailingを
// 独立文字列として再parseした結果、崩壊フェンス開始シグネチャ（空code+
// lang付き、閉じフェンス行のみ）を持つlistが、後続の兄弟ノード（すべて
// paragraph型）を伴ったままtrailingの配列末尾に達し、閉じフェンス側の
// 終端候補が見つからないまま終わっている場合を検出する。この場合、
// 本来の閉じフェンスはtrailingの境界より後の元文書側に存在する。
export interface UnterminatedFenceStart {
  startOffset: number;
}

// info string付きのフェンス行で始まるcodeノードのうち、自身の中に有効な
// 閉じフェンス行を持たないものを「未終端フェンス」として判定する。
// HTMLブロック(type 7)の吸収がコード本文の途中で終端した場合、trailingを
// 独立にparseした結果は「開始フェンス + 途中までの本文」を値に持つcode
// ノードになり、本文が空とは限らない。そのため`value === ''`（空フェンス）
// を条件にすると実データの大半を取りこぼす。
//
// 判定根拠はparse結果の`lang`ではなく元文書の開始行に置く。フェンス行が
// タブでインデントされている場合、リスト項目の中ならタブがリストの
// インデントへ吸収されてfenced codeになるが、リストの外ではCommonMarkの
// タブ展開により実効4カラムのインデントとみなされindented codeとして
// parseされ、`lang`を失う。同じ崩壊をリストの内外で取りこぼさないために、
// 「開始行がinfo string付きのフェンス行として読めるか」を条件にする。
function isUnterminatedFenceCode(
  node: RootContent,
  sourceText: string,
): node is Code {
  if (node.type !== 'code') return false;
  const start = offsetOf(node, 'start');
  if (start === undefined) return false;
  const openMarker = fenceMarkerAtLineOf(sourceText, start, {
    requireNoInfoString: false,
  });
  if (openMarker === undefined) return false;
  if (openMarker.infoString.length === 0) return false;
  return !hasOwnClosingFenceLine(node, sourceText, openMarker);
}

// 崩壊フェンス開始の候補ノードを返す。番号付きリストの最後のlistItemの
// 末尾（findTrailingBrokenCodeStart、Phase 5以来の既存パターン）だけで
// なく、リストに包まれないトップレベルの未終端フェンスも候補として返す。
function findBrokenCodeFenceStartCandidate(
  node: RootContent,
  sourceText: string,
): Code | undefined {
  if (isUnterminatedFenceCode(node, sourceText)) return node;
  if (node.type === 'list')
    return findTrailingBrokenCodeStart(node, sourceText);
  return undefined;
}

// htmlノードの範囲内を物理行単位で走査し、開いたまま閉じていないフェンス
// 開始行の位置を返す。type 7のHTML吸収は多段に起こりうる（外側calloutの
// trailingの末尾が、さらに後続を吸収した別のcalloutになる）。この内側の
// htmlノードがコードフェンスを飲み込んでいる場合、その中の開始フェンスは
// codeノードとしてparseされないため、codeノードだけを見る判定では
// 検出できない。内側の座標系では対応する閉じフェンスが範囲外にあり
// 拡張しようがないので、外側の拡張でまとめて取り込めるようここで検出する。
//
// 開閉を追跡して「最後に開いたまま閉じていないもの」だけを返すため、
// callout本文中に対で閉じたコード例が含まれていても誤検出しない。
function findUnterminatedFenceInHtml(
  node: RootContent,
  sourceText: string,
): number | undefined {
  if (node.type !== 'html') return undefined;
  const start = offsetOf(node, 'start');
  const end = offsetOf(node, 'end');
  if (start === undefined || end === undefined) return undefined;
  let openStart: number | undefined;
  let openMarker: FenceMarker | undefined;
  let lineStart = start;
  while (lineStart < end) {
    const newlineIndex = sourceText.indexOf('\n', lineStart);
    const lineEnd =
      newlineIndex === -1 || newlineIndex > end ? end : newlineIndex;
    let effectiveEnd = lineEnd;
    if (sourceText[effectiveEnd - 1] === '\r') effectiveEnd -= 1;
    const match = fenceMarkerLinePattern.exec(
      sourceText.slice(lineStart, effectiveEnd),
    );
    if (match) {
      const indent = match[1]!;
      const marker = match[2]!;
      const infoString = match[3]!.trim();
      if (openMarker === undefined) {
        openMarker = {
          char: marker[0] as '`' | '~',
          length: marker.length,
          indent,
          infoString,
        };
        openStart = lineStart;
      } else if (
        infoString.length === 0 &&
        marker[0] === openMarker.char &&
        marker.length >= openMarker.length &&
        indentWidth(indent) <= indentWidth(openMarker.indent)
      ) {
        openMarker = undefined;
        openStart = undefined;
      }
    }
    if (newlineIndex === -1 || newlineIndex >= end) break;
    lineStart = newlineIndex + 1;
  }
  return openStart;
}

export function findUnterminatedFenceStart(
  children: readonly RootContent[],
  sourceText: string,
): UnterminatedFenceStart | undefined {
  for (let index = children.length - 1; index >= 0; index -= 1) {
    const node = children[index]!;
    const rest = children.slice(index + 1);
    if (!rest.every((child) => child.type === 'paragraph')) continue;
    const startNode = findBrokenCodeFenceStartCandidate(node, sourceText);
    if (startNode !== undefined) {
      const startOffset = offsetOf(startNode, 'start');
      if (startOffset === undefined) continue;
      return { startOffset };
    }
    const htmlFenceStart = findUnterminatedFenceInHtml(node, sourceText);
    if (htmlFenceStart !== undefined) return { startOffset: htmlFenceStart };
  }
  return undefined;
}

// 未終端フェンスの開始マーカーに対応する閉じフェンス行を、元文書の
// `searchFrom`以降から物理行単位で探し、その行の終端（絶対offset）を返す。
// 候補の条件はCommonMarkの閉じフェンス規則に従う（info stringを持たない、
// 文字種が一致する、marker長が開始以上、先頭空白の実効幅が開始フェンス
// 以下）。条件を満たす最初の行を採用する。CommonMark上、その位置で
// コードブロックは実際に閉じるため、後続に別の候補があることを理由に
// fail-closedにはしない（正当なMarkdownまで修復不能になる）。
//
// 拡張終端を「境界の直後を独立parseして得たノードの終端」から求める方式は
// 採らない。独立parseはコンテナ文脈（リストのマーカーやインデント基準）を
// 失うため真の構造とズレるうえ、コード本文の途中で分断されたケースでは
// 閉じフェンス行まで到達できない。raw文字列上の行走査ならどちらも生じない。
function findClosingFenceLineEnd(
  fullSourceText: string,
  openMarker: FenceMarker,
  searchFrom: number,
): number | undefined {
  const maxIndent = indentWidth(openMarker.indent);
  let lineStart = searchFrom;
  // `searchFrom`が行の途中を指す場合、その行は既にtrailing側へ含まれて
  // いるため、次の行頭まで進めてから走査を始める。
  if (lineStart > 0 && fullSourceText[lineStart - 1] !== '\n') {
    const newlineIndex = fullSourceText.indexOf('\n', lineStart);
    if (newlineIndex === -1) return undefined;
    lineStart = newlineIndex + 1;
  }
  while (lineStart < fullSourceText.length) {
    const newlineIndex = fullSourceText.indexOf('\n', lineStart);
    const lineEnd = newlineIndex === -1 ? fullSourceText.length : newlineIndex;
    let effectiveEnd = lineEnd;
    if (fullSourceText[effectiveEnd - 1] === '\r') effectiveEnd -= 1;
    const match = fenceMarkerLinePattern.exec(
      fullSourceText.slice(lineStart, effectiveEnd),
    );
    if (match) {
      const indent = match[1]!;
      const marker = match[2]!;
      const infoString = match[3]!.trim();
      if (
        infoString.length === 0 &&
        indentWidth(indent) <= maxIndent &&
        marker[0] === openMarker.char &&
        marker.length >= openMarker.length
      )
        return effectiveEnd;
    }
    if (newlineIndex === -1) break;
    lineStart = newlineIndex + 1;
  }
  return undefined;
}

// 未終端フェンスの開始位置（絶対offset）から開始マーカーを取り出し、
// `searchFrom`以降で対応する閉じフェンス行の終端を返す。開始行が
// フェンス行として読めない場合はundefined（fail-closed）。
function findFenceExtensionEnd(
  fullSourceText: string,
  openFenceLineAbsoluteStart: number,
  searchFrom: number,
): number | undefined {
  const openMarker = fenceMarkerAtLineOf(
    fullSourceText,
    openFenceLineAbsoluteStart,
    { requireNoInfoString: false },
  );
  if (openMarker === undefined) return undefined;
  return findClosingFenceLineEnd(fullSourceText, openMarker, searchFrom);
}

// findUnterminatedFenceStartが検出した未終端フェンス開始（絶対offset
// `openFenceLineAbsoluteStart`）に対応する閉じフェンスの終端を返す。
//
// pre-scan（collectCollapsedCodeRanges経由のcollectExtendedRangeForUnterminatedTrailing）
// が同じ判定ロジックで独立に到達した範囲が`protectedRanges`（元文書の
// 絶対offset座標系）に登録されていることを先に確認し、一致した場合のみ
// 拡張終端を返す。閉じフェンスの行走査だけを修復根拠にはしない（pre-parse
// 正規化前後の双方で同じ範囲へ到達できたことを、修復を実行する条件とする）。
//
// 消費範囲が呼び出し元の兄弟ノードの途中を指さないことの検査は、実際に
// ノードを破棄する側（enhanced-markdown.tsのnextIndexAfterConsumed）が
// 行う。ここで元文書全体を再parseしてトップレベル境界と突き合わせる方式は
// 採らない。listItem/blockquote内では全体ASTのトップレベルノードが親
// コンテナ全体を覆うため正当な消費まで拒否してしまい、かつ将来別の配列を
// スキップする経路が増えた場合に安全性を保証できないため。
export function findExtendedClosingFenceEnd(
  fullSourceText: string,
  openFenceLineAbsoluteStart: number,
  boundaryEnd: number,
  protectedRanges: readonly ProtectedRange[],
): number | undefined {
  // 一致の判定は行単位で行う。pre-scanと修復側は同じ元文書に対して同じ判定
  // ロジックで到達するが、開始offsetが指す位置は経路によって「フェンス行の
  // 行頭」と「マーカーの先頭」に分かれる（字下げされたフェンスでは両者が
  // ずれる）。byte一致を要求すると、同じフェンスへ到達しているのに照合が
  // 外れて黙ってfail-closedになる。この関数が扱う単位はフェンス「行」で、
  // 開始offsetもfenceMarkerAtLineOfで行へ解決してから使うため、照合も
  // 同じ粒度に揃える。
  const openLineStart = lineStartOf(fullSourceText, openFenceLineAbsoluteStart);
  const confirmedRange = protectedRanges.find(
    (range) =>
      lineStartOf(fullSourceText, range.start) === openLineStart &&
      range.end > boundaryEnd,
  );
  if (confirmedRange === undefined) return undefined;
  return findFenceExtensionEnd(
    fullSourceText,
    openFenceLineAbsoluteStart,
    boundaryEnd,
  );
}

// indented codeとしてparseされた崩壊フェンスは、開始行のinfo stringが
// `lang`へ渡らない。復元後のcodeノードへ言語指定を戻すため、開始行から
// 先頭インデントだけを落とした行を独立にparseし、remarkが解釈した
// `lang`/`meta`を取り出す。info string全体を`lang`へ代入すると、meta付き
// （例: ```js title="a.js"）で言語名とmetaの区切りを失うため、分解は
// remarkの解釈に委ねる。単一のcodeノードにならなければ復元しない
// （fail-closed）。
function readFenceInfoAtOpeningLine(
  sourceText: string,
  startNode: Code,
): Pick<Code, 'lang' | 'meta'> | undefined {
  const start = offsetOf(startNode, 'start');
  if (start === undefined) return undefined;
  const openMarker = fenceMarkerAtLineOf(sourceText, start, {
    requireNoInfoString: false,
  });
  if (openMarker === undefined || openMarker.infoString.length === 0)
    return undefined;
  const marker = openMarker.char.repeat(openMarker.length);
  try {
    const fragment = fragmentProcessor.parse(
      `${marker}${openMarker.infoString}\n${marker}\n`,
    );
    const only =
      fragment.children.length === 1 ? fragment.children[0] : undefined;
    if (only === undefined || only.type !== 'code') return undefined;
    return { lang: only.lang, meta: only.meta };
  } catch {
    return undefined;
  }
}

export function repairBrokenCodeFences(
  children: RootContent[],
  sourceText: string,
  protectedRanges: readonly ProtectedRange[],
): RootContent[] {
  const result: RootContent[] = [];
  let index = 0;
  while (index < children.length) {
    const node = children[index]!;
    const startNode = findBrokenCodeFenceStartCandidate(node, sourceText);
    if (startNode === undefined) {
      result.push(node);
      index += 1;
      continue;
    }
    // 開始ノードがcodeノード自身の場合、リストに包まれないトップレベルの
    // 崩壊フェンス（indented codeとしてparseされた形）である。この形は
    // 著者が意図して書いたインデントコードブロックと見た目が区別できない
    // ため、既知タグの吸収を追って確認できた`extended`由来の保護範囲だけを
    // 修復根拠にする。言語指定の復元に失敗する場合も修復しない。
    const isTopLevelFence = startNode === node;
    const restoredInfo = isTopLevelFence
      ? readFenceInfoAtOpeningLine(sourceText, startNode)
      : undefined;
    if (isTopLevelFence && restoredInfo === undefined) {
      result.push(node);
      index += 1;
      continue;
    }
    const requiredOrigin: ProtectedRangeOrigin | undefined = isTopLevelFence
      ? 'extended'
      : undefined;
    let cursor = index + 1;
    while (children[cursor]?.type === 'paragraph') cursor += 1;
    const paragraphCount = cursor - (index + 1);
    if (paragraphCount === 0) {
      result.push(node);
      index += 1;
      continue;
    }
    const nextIndex =
      tryRepairIsolatedCodeSignature(
        node,
        startNode,
        children,
        cursor,
        sourceText,
        result,
        protectedRanges,
        requiredOrigin,
      ) ??
      tryRepairAbsorbedParagraphSignature(
        node,
        startNode,
        children,
        index,
        cursor,
        sourceText,
        result,
        protectedRanges,
        requiredOrigin,
      );
    if (nextIndex === undefined) {
      result.push(node);
      index += 1;
      continue;
    }
    if (restoredInfo !== undefined) {
      startNode.lang = restoredInfo.lang;
      startNode.meta = restoredInfo.meta;
      // 修復後のcodeノードの内容は、元のposition範囲（開始フェンス行のみ）
      // とは対応しなくなる。positionを残すと、開始行を見る未終端フェンス
      // 判定（isUnterminatedFenceCode）が修復済みのノードを再び未終端と
      // みなし、呼び出し元の「拡張後もなお未解決なら採用しない」検査が
      // 修復そのものを取り消してしまう。リスト経路では修復によって開始
      // ノードが崩壊シグネチャの条件（空code）から外れるため同じ問題は
      // 起きないが、トップレベル経路では明示的にpositionを外す必要がある。
      stripPositionsDeep(startNode);
    }
    index = nextIndex;
  }
  return result;
}
