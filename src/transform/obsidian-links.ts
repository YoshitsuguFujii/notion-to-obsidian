import type { PlannedResourcePath } from '../domain/path-plan.js';
import type { Nodes } from 'mdast';
import type { Parent } from 'unist';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import { DomainError } from '../errors.js';
import {
  extractNotionIdFromPathSegment,
  normalizeNotionId,
} from '../notion-id.js';

function isDomain(hostname: string, domain: string): boolean {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

// Notion は `notion.so` と `notion.com` の両方を使う。実際のページ mention は
// `app.notion.com` を出力する。受理範囲はページIDの抽出だけに影響し、抽出したIDは
// 同期対象のIDとパスの対応表で引くため、対応表に無いIDはリンクにならない。
function isNotionPageHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    isDomain(normalized, 'notion.so') || isDomain(normalized, 'notion.com')
  );
}

export function extractNotionPageId(value: string): string | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:') return undefined;
  if (!isNotionPageHost(url.hostname)) return undefined;
  const segment = url.pathname.split('/').filter(Boolean).at(-1);
  if (!segment) return undefined;
  let decoded: string;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    return undefined;
  }
  return extractNotionIdFromPathSegment(decoded);
}

export function buildIdToPathMap(
  paths: readonly PlannedResourcePath[],
): Map<string, string> {
  return new Map(paths.map((path) => [path.notionId, path.expectedPath]));
}

function normalizedPaths(
  idToPath: ReadonlyMap<string, string>,
): ReadonlyMap<string, string> {
  const normalized = new Map<string, string>();
  for (const [notionId, path] of idToPath) {
    const id = normalizeNotionId(notionId);
    if (!id) continue;
    const existing = normalized.get(id);
    if (existing && existing !== path) {
      throw new DomainError(
        'validation',
        `Conflicting paths for Notion page ID: ${notionId}`,
      );
    }
    normalized.set(id, path);
  }
  return normalized;
}

function wikiPath(expectedPath: string): string {
  return expectedPath.replaceAll('\\', '/').replace(/\.md$/iu, '');
}

function wikiAlias(value: string): string {
  return value
    .replaceAll('\n', ' ')
    .replaceAll('|', '\\|')
    .replaceAll(']', '\\]');
}

function wikiLink(
  expectedPath: string,
  label: string,
  insideTableCell: boolean,
): string {
  const path = wikiPath(expectedPath);
  const alias = wikiAlias(label.trim() || path.split('/').at(-1) || path);
  const delimiter = insideTableCell ? '\\|' : '|';
  return `[[${path}${delimiter}${alias}]]`;
}

function nodeText(node: Nodes): string {
  if (node.type === 'text' || node.type === 'inlineCode') return node.value;
  if (node.type === 'image') return node.alt ?? '';
  if (node.type === 'break') return ' ';
  if ('children' in node && Array.isArray(node.children)) {
    return (node.children as Nodes[]).map(nodeText).join('');
  }
  return '';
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

function resolveUrl(
  url: string | undefined,
  paths: ReadonlyMap<string, string>,
): string | undefined {
  if (!url) return undefined;
  const notionId = extractNotionPageId(url);
  return notionId ? paths.get(notionId) : undefined;
}

type PageElementTag = 'mention-page' | 'page';

function pageElementTag(value: string): PageElementTag | undefined {
  const opening = value.trimStart().toLowerCase();
  for (const tag of ['mention-page', 'page'] as const) {
    const prefix = `<${tag}`;
    if (!opening.startsWith(prefix)) continue;
    const boundary = opening[prefix.length];
    if (boundary === '>' || boundary === '/' || /\s/u.test(boundary ?? '')) {
      return tag;
    }
  }
  return undefined;
}

interface PageElementReplacement {
  value: string;
  // 置換すべき範囲の終端。html ノードの value 先頭からの相対offsetで、閉じタグの
  // 終わりを指す。CommonMarkのHTMLブロックは空行まで後続行を吸収するため、閉じタグの
  // 後に別の本文が同じノードへ混入する。ノード全体を範囲にするとその本文を失う。
  end: number;
}

// 開始タグの後にある最初の `</tag>` の開始位置。page 要素は入れ子にならないため、
// 最後ではなく最初の閉じタグが対応する相手である。1つのノードへ複数の page 要素が
// 混入した場合、最後を選ぶと間の要素ごと1つのWikiLinkへ潰れる。
function firstClosingTagStart(
  value: string,
  tag: PageElementTag,
  from: number,
): number | undefined {
  const found = value.toLowerCase().indexOf(`</${tag}>`, from);
  return found === -1 ? undefined : found;
}

function completePageElement(
  value: string,
  paths: ReadonlyMap<string, string>,
  insideTableCell: boolean,
): PageElementReplacement | undefined {
  const leadingTrim = value.length - value.trimStart().length;
  const trimmed = value.trim();
  const tag = pageElementTag(trimmed);
  if (!tag) return undefined;
  const openingEnd = trimmed.indexOf('>');
  if (openingEnd === -1) return undefined;
  const closingStart = firstClosingTagStart(trimmed, tag, openingEnd + 1);
  if (closingStart === undefined) return undefined;
  const openingTag = trimmed.slice(0, openingEnd + 1);
  const path = resolveUrl(attributeValue(openingTag, 'url'), paths);
  if (!path) return undefined;
  const body = trimmed.slice(openingEnd + 1, closingStart);
  const parsed = unified().use(remarkParse).parse(body);
  return {
    value: wikiLink(path, nodeText(parsed), insideTableCell),
    end: leadingTrim + closingStart + `</${tag}>`.length,
  };
}

interface Span {
  start: number;
  end: number;
}

interface Replacement extends Span {
  value: string;
}

function nodeSpan(node: Nodes): Span | undefined {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start === undefined || end === undefined || start >= end)
    return undefined;
  return { start, end };
}

// html ノードは、その position が元文書の該当範囲と一致していて初めて置換範囲として
// 使える。一致を確認できないノードは、範囲を誤って本文を潰すより変換しない方を選ぶ。
function verifiedHtmlSpan(node: Nodes, markdown: string): Span | undefined {
  if (node.type !== 'html') return undefined;
  const span = nodeSpan(node);
  if (!span) return undefined;
  return markdown.slice(span.start, span.end) === node.value ? span : undefined;
}

// 本文を持たない自己終了形（`<mention-page url="..."/>`）。Notion が出力する mention は
// ほとんどがこの形である。ラベルが無いため alias はパス末尾へ委ねる。
// タグが1つだけのノードに限る: 空行の直後では連続する自己終了タグが1つのHTMLブロックへ
// まとまり、ノード全体を範囲にすると複数のタグが1つのWikiLinkへ潰れるため。
function selfClosingPageElement(
  value: string,
  paths: ReadonlyMap<string, string>,
  insideTableCell: boolean,
): string | undefined {
  const trimmed = value.trim();
  if (!pageElementTag(trimmed)) return undefined;
  if (!trimmed.endsWith('/>')) return undefined;
  if (trimmed.indexOf('>') !== trimmed.length - 1) return undefined;
  const path = resolveUrl(attributeValue(trimmed, 'url'), paths);
  return path ? wikiLink(path, '', insideTableCell) : undefined;
}

function collectReplacements(
  parent: Parent,
  markdown: string,
  paths: ReadonlyMap<string, string>,
  insideTableCell: boolean,
  replacements: Replacement[],
): void {
  const children = parent.children as Nodes[];
  for (let index = 0; index < children.length; index += 1) {
    const child = children[index];
    if (!child) continue;
    if (child.type === 'link') {
      const path = resolveUrl(child.url, paths);
      const span = nodeSpan(child);
      if (path && span) {
        replacements.push({
          ...span,
          value: wikiLink(path, nodeText(child), insideTableCell),
        });
        continue;
      }
    }
    if (child.type === 'html') {
      const span = verifiedHtmlSpan(child, markdown);
      if (span) {
        const complete = completePageElement(
          child.value,
          paths,
          insideTableCell,
        );
        if (complete !== undefined) {
          replacements.push({
            start: span.start,
            end: span.start + complete.end,
            value: complete.value,
          });
          continue;
        }
        const selfClosing = selfClosingPageElement(
          child.value,
          paths,
          insideTableCell,
        );
        if (selfClosing !== undefined) {
          replacements.push({ ...span, value: selfClosing });
          continue;
        }
        const tag = pageElementTag(child.value);
        if (tag) {
          const closingIndex = children.findIndex(
            (candidate, candidateIndex) =>
              candidateIndex > index &&
              candidate.type === 'html' &&
              candidate.value.toLowerCase() === `</${tag}>`,
          );
          const closing =
            closingIndex > index ? children[closingIndex] : undefined;
          const closingSpan = closing
            ? verifiedHtmlSpan(closing, markdown)
            : undefined;
          const path = resolveUrl(attributeValue(child.value, 'url'), paths);
          if (closingSpan && path) {
            const label = children
              .slice(index + 1, closingIndex)
              .map(nodeText)
              .join('');
            replacements.push({
              start: span.start,
              end: closingSpan.end,
              value: wikiLink(path, label, insideTableCell),
            });
            index = closingIndex;
            continue;
          }
        }
      }
    }
    if ('children' in child && Array.isArray(child.children)) {
      collectReplacements(
        child,
        markdown,
        paths,
        insideTableCell || child.type === 'tableCell',
        replacements,
      );
    }
  }
}

function applyReplacements(
  markdown: string,
  replacements: readonly Replacement[],
): string {
  const ordered = replacements
    .filter(
      (replacement) =>
        replacement.start >= 0 &&
        replacement.end > replacement.start &&
        replacement.end <= markdown.length,
    )
    .sort((left, right) => left.start - right.start);
  const output: string[] = [];
  let sourceStart = 0;
  for (const replacement of ordered) {
    // 重なりを許すと sourceStart が後退して本文が出力へ二重に現れる。重なった側は
    // 変換せず元の文字列を残す。
    if (replacement.start < sourceStart) continue;
    output.push(
      markdown.slice(sourceStart, replacement.start),
      replacement.value,
    );
    sourceStart = replacement.end;
  }
  output.push(markdown.slice(sourceStart));
  return output.join('');
}

// parse だけを行い stringify はしない。AGENTS.md が禁じる round-trip（複数回の
// parse→stringify）は Obsidian 独自記法（callout `> [!type]`、ハイライト `==text==`）を
// エスケープし、`<empty-block/>` の行構造も崩す。位置ベース置換なら、WikiLink へ
// 置き換えた範囲以外は元の本文をバイト単位で保つ。asset-urls.ts と同じ方針。
const markdownParser = unified().use(remarkParse).use(remarkGfm);

export function resolveInternalLinks(
  markdown: string,
  idToPath: ReadonlyMap<string, string>,
): Promise<string> {
  const paths = normalizedPaths(idToPath);
  if (paths.size === 0) return Promise.resolve(markdown);

  let tree: Nodes;
  try {
    tree = markdownParser.parse(markdown);
  } catch {
    return Promise.resolve(markdown);
  }

  const replacements: Replacement[] = [];
  collectReplacements(tree, markdown, paths, false, replacements);
  return Promise.resolve(applyReplacements(markdown, replacements));
}
