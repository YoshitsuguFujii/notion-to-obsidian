import { describe, expect, it } from 'vitest';
import {
  extractNotionIdFromPathSegment,
  normalizeNotionId,
} from '../src/notion-id.js';
import {
  buildIdToPathMap,
  extractNotionPageId,
  resolveInternalLinks,
} from '../src/transform/obsidian-links.js';

describe('Notion page identity', () => {
  it.each([
    [
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    ],
    ['AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'],
  ])('ID %s を比較用32桁hexへ正規化する', (input, expected) => {
    expect(normalizeNotionId(input)).toBe(expected);
  });

  it.each([
    'not-an-id',
    'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa',
    'gggggggggggggggggggggggggggggggg',
  ])('不正なID %sを拒否する', (input) => {
    expect(normalizeNotionId(input)).toBeUndefined();
  });

  it.each([
    [
      'Project-Notes-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    ],
    [
      'cccccccc-cccc-cccc-cccc-cccccccccccc',
      'cccccccccccccccccccccccccccccccc',
    ],
  ])('path segment %s の末尾から比較用IDを抽出する', (input, expected) => {
    expect(extractNotionIdFromPathSegment(input)).toBe(expected);
  });

  it('有効なIDで終わらないpath segmentを拒否する', () => {
    expect(
      extractNotionIdFromPathSegment('Project-Notes-not-an-id'),
    ).toBeUndefined();
  });

  it.each([
    [
      'https://www.notion.so/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    ],
    [
      'https://www.notion.so/Project-Notes-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb?source=copy_link',
      'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    ],
    [
      'https://notion.so/cccccccc-cccc-cccc-cccc-cccccccccccc',
      'cccccccccccccccccccccccccccccccc',
    ],
    [
      'https://app.notion.com/p/dddddddddddddddddddddddddddddddd',
      'dddddddddddddddddddddddddddddddd',
    ],
    [
      'https://notion.com/eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
      'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
    ],
    [
      'https://app.notion.com/p/ffffffffffffffffffffffffffffffff#00000000000000000000000000000001',
      'ffffffffffffffffffffffffffffffff',
    ],
  ])('Notion URL %s の末尾からIDを抽出する', (url, expected) => {
    expect(extractNotionPageId(url)).toBe(expected);
  });

  it.each([
    'https://example.com/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    'https://www.notion.so.evil.example/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    'https://app.notion.com.evil.example/p/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    'https://notion.community/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    'ftp://www.notion.so/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    'https://www.notion.so/not-a-page',
    'not a url',
  ])('対象外URL %sからIDを抽出しない', (url) => {
    expect(extractNotionPageId(url)).toBeUndefined();
  });
});

describe('buildIdToPathMap', () => {
  it('path plan の安定IDと期待パスを対応付ける', () => {
    const map = buildIdToPathMap([
      {
        notionId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
        expectedPath: '開発/Rails.md',
        resolvedFilename: 'Rails',
      },
    ]);

    expect(map).toEqual(
      new Map([['aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '開発/Rails.md']]),
    );
  });
});

describe('resolveInternalLinks', () => {
  it('Markdown link と mention を .md 無しの POSIX WikiLink へ変換する', async () => {
    const paths = new Map([
      ['aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Parent\\Page.md'],
      ['bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'Mentioned.md'],
    ]);
    const markdown =
      '[Page](https://www.notion.so/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa) and ' +
      '<mention-page url="https://www.notion.so/bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb">Mention</mention-page>.';

    await expect(resolveInternalLinks(markdown, paths)).resolves.toBe(
      '[[Parent/Page|Page]] and [[Mentioned|Mention]].',
    );
  });

  it('対象外 Notion link、外部 link、code と inline code を変更しない', async () => {
    const markdown = [
      '[Outside](https://www.notion.so/cccccccccccccccccccccccccccccccc)',
      '',
      '[External](https://example.com/page)',
      '',
      '`https://www.notion.so/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`',
      '',
      '```text',
      'https://www.notion.so/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      '```',
    ].join('\n');

    const result = await resolveInternalLinks(
      markdown,
      new Map([['aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Internal.md']]),
    );

    expect(result).toContain(
      '[Outside](https://www.notion.so/cccccccccccccccccccccccccccccccc)',
    );
    expect(result).toContain('[External](https://example.com/page)');
    expect(result).toContain(
      '`https://www.notion.so/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`',
    );
    expect(result).toContain(
      '```text\nhttps://www.notion.so/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n```',
    );
    expect(result).not.toContain('[[Internal');
  });

  it('<page> タグのDB row pageをIDで解決する', async () => {
    const markdown =
      '<page url="https://www.notion.so/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa">Related row</page>';

    await expect(
      resolveInternalLinks(
        markdown,
        new Map([['aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Database/Row.md']]),
      ),
    ).resolves.toBe('[[Database/Row|Related row]]');
  });

  it('GFM テーブルのセル内 link は、区切りの | をエスケープした WikiLink へ変換する（テーブルの列が壊れないように）', async () => {
    const markdown = [
      '| Name | Related |',
      '| --- | --- |',
      '| Alice | [Page](https://www.notion.so/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa) |',
    ].join('\n');

    const result = await resolveInternalLinks(
      markdown,
      new Map([['aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Internal.md']]),
    );

    expect(result).toContain('[[Internal\\|Page]]');
    expect(result.trim().split('\n')).toHaveLength(3);
  });

  it('GFM テーブルのセル内 mention-page も、区切りの | をエスケープした WikiLink へ変換する', async () => {
    const markdown = [
      '| Name | Related |',
      '| --- | --- |',
      '| Alice | <mention-page url="https://www.notion.so/bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb">Mention</mention-page> |',
    ].join('\n');

    const result = await resolveInternalLinks(
      markdown,
      new Map([['bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'Mentioned.md']]),
    );

    expect(result).toContain('[[Mentioned\\|Mention]]');
    expect(result.trim().split('\n')).toHaveLength(3);
  });

  it('リンク解決の対象でない本文を、リンク解決の前後でバイト単位に保持する', async () => {
    // リンク解決はWikiLinkの置換だけを行い、それ以外の本文へ触れない。
    // Obsidian独自記法（callout・ハイライト）と行構造がそのまま残ることを仕様とする。
    const markdown = [
      '> [!note]',
      '> 注意点の本文',
      '',
      '==ハイライト==',
      '',
      '> 1. 引用の中の番号付き見出し',
      '',
      '- 箇条書き',
      '    <empty-block/>',
      '',
      '[Page](https://www.notion.so/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa)',
    ].join('\n');

    const result = await resolveInternalLinks(
      markdown,
      new Map([['aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Internal.md']]),
    );

    expect(result).toBe(
      markdown.replace(
        '[Page](https://www.notion.so/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa)',
        '[[Internal|Page]]',
      ),
    );
  });

  it('解決できるリンクが1つも無い本文を、そのまま返す', async () => {
    const markdown = '> [!warning]\n> 本文\n\n[External](https://example.com/)';

    await expect(resolveInternalLinks(markdown, new Map())).resolves.toBe(
      markdown,
    );
  });

  it('強調・inline code・画像を含む link のラベルを平文へ均して alias にする', async () => {
    const markdown =
      '[**強い** `code` ![alt](i.png)](https://www.notion.so/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa)';

    await expect(
      resolveInternalLinks(
        markdown,
        new Map([['aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Internal.md']]),
      ),
    ).resolves.toBe('[[Internal|強い code alt]]');
  });

  it('ラベルが空の link は、パス末尾のファイル名を alias にする', async () => {
    const markdown =
      '[](https://www.notion.so/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa)';

    await expect(
      resolveInternalLinks(
        markdown,
        new Map([
          ['aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Parent/Internal.md'],
        ]),
      ),
    ).resolves.toBe('[[Parent/Internal|Internal]]');
  });

  it('開始タグと終了タグが別の段落に分かれた mention-page を、両タグを含む範囲ごと WikiLink へ変換する', async () => {
    const markdown = [
      '<mention-page url="https://www.notion.so/bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb">',
      '',
      'ラベル',
      '',
      '</mention-page>',
    ].join('\n');

    await expect(
      resolveInternalLinks(
        markdown,
        new Map([['bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'Mentioned.md']]),
      ),
    ).resolves.toBe('[[Mentioned|ラベル]]');
  });

  it('終了タグの無い mention-page は変換せず、元の文字列を残す', async () => {
    const markdown =
      '<mention-page url="https://www.notion.so/bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb">ラベル';

    await expect(
      resolveInternalLinks(
        markdown,
        new Map([['bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'Mentioned.md']]),
      ),
    ).resolves.toBe(markdown);
  });

  it('fenced code 内の mention-page タグは変換せず、元の文字列を残す', async () => {
    const markdown = [
      '```html',
      '<mention-page url="https://www.notion.so/bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb">ラベル</mention-page>',
      '```',
    ].join('\n');

    await expect(
      resolveInternalLinks(
        markdown,
        new Map([['bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'Mentioned.md']]),
      ),
    ).resolves.toBe(markdown);
  });

  it('同じ段落に複数の link がある場合、いずれも取りこぼさず変換する', async () => {
    const markdown =
      'A [One](https://www.notion.so/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa) B ' +
      '[Two](https://www.notion.so/bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb) C';

    await expect(
      resolveInternalLinks(
        markdown,
        new Map([
          ['aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'One.md'],
          ['bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'Two.md'],
        ]),
      ),
    ).resolves.toBe('A [[One|One]] B [[Two|Two]] C');
  });

  it('autolink 形式で書かれた Notion URL も WikiLink へ変換する', async () => {
    const markdown =
      'see <https://www.notion.so/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa> end';

    await expect(
      resolveInternalLinks(
        markdown,
        new Map([['aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Internal.md']]),
      ),
    ).resolves.toBe(
      'see [[Internal|https://www.notion.so/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa]] end',
    );
  });

  it('解決できる link の中に mention-page がある場合、外側の link の変換だけを適用する', async () => {
    const markdown =
      '[<mention-page url="https://www.notion.so/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa">X</mention-page>]' +
      '(https://www.notion.so/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa)';

    await expect(
      resolveInternalLinks(
        markdown,
        new Map([['aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Target.md']]),
      ),
    ).resolves.toBe('[[Target|X]]');
  });

  it('外側の link が解決できない場合、その中の mention-page を変換する', async () => {
    const markdown =
      '[<mention-page url="https://www.notion.so/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa">X</mention-page>]' +
      '(https://example.com/)';

    const result = await resolveInternalLinks(
      markdown,
      new Map([['aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Target.md']]),
    );

    expect(result).toContain('[[Target|X]]');
    expect(result).toContain('(https://example.com/)');
  });

  it('終了タグが開始タグと同じ親の兄弟でない mention-page は変換せず、元の文字列を残す', async () => {
    // 開始タグはリスト項目の中、終了タグはリストの外にある。範囲を結合すると
    // 間のリスト構造ごと1つの WikiLink へ潰れるため、変換しない。
    const markdown = [
      '- <mention-page url="https://www.notion.so/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa">',
      '',
      'ラベル',
      '',
      '</mention-page>',
      '',
    ].join('\n');

    await expect(
      resolveInternalLinks(
        markdown,
        new Map([['aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Target.md']]),
      ),
    ).resolves.toBe(markdown);
  });

  it('本文を持たない自己終了の mention-page を、パス末尾を alias にした WikiLink へ変換する', async () => {
    const markdown =
      '前の本文\n<mention-page url="https://app.notion.com/p/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"/>\n後の本文';

    await expect(
      resolveInternalLinks(
        markdown,
        new Map([['aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Parent/Target.md']]),
      ),
    ).resolves.toBe('前の本文\n[[Parent/Target|Target]]\n後の本文');
  });

  it('自己終了の page タグも WikiLink へ変換する', async () => {
    const markdown =
      '本文 <page url="https://app.notion.com/p/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"/> 続き';

    await expect(
      resolveInternalLinks(
        markdown,
        new Map([['aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Database/Row.md']]),
      ),
    ).resolves.toBe('本文 [[Database/Row|Row]] 続き');
  });

  it('テーブルのセル内の自己終了 mention-page は、区切りの | をエスケープする', async () => {
    const markdown = [
      '| Name | Related |',
      '| --- | --- |',
      '| Alice | <mention-page url="https://app.notion.com/p/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"/> |',
    ].join('\n');

    const result = await resolveInternalLinks(
      markdown,
      new Map([['aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Internal.md']]),
    );

    expect(result).toContain('[[Internal\\|Internal]]');
    expect(result.split('\n')).toHaveLength(3);
  });

  it('同期対象に無いページを指す自己終了 mention-page は変換せず、元の文字列を残す', async () => {
    const markdown =
      '<mention-page url="https://app.notion.com/p/cccccccccccccccccccccccccccccccc"/>';

    await expect(
      resolveInternalLinks(
        markdown,
        new Map([['aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Internal.md']]),
      ),
    ).resolves.toBe(markdown);
  });

  it('1つの html ノードに自己終了タグが複数含まれる場合は変換せず、元の文字列を残す', async () => {
    // 空行の直後では連続する自己終了タグが1つのHTMLブロックへまとまる。範囲を
    // ノード全体にすると複数のタグが1つのWikiLinkへ潰れるため、変換しない。
    const markdown = [
      '',
      '<mention-page url="https://app.notion.com/p/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"/>',
      '<mention-page url="https://app.notion.com/p/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"/>',
      '',
    ].join('\n');

    await expect(
      resolveInternalLinks(
        markdown,
        new Map([
          ['aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'A.md'],
          ['bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'B.md'],
        ]),
      ),
    ).resolves.toBe(markdown);
  });

  it('閉じタグの後に続く本文を残したまま mention-page を WikiLink へ変換する', async () => {
    // HTMLブロックは空行まで後続行を吸収するため、閉じタグ直後の本文も同じノードへ
    // 混入する。置換範囲を閉じタグの終わりまでに限り、後続本文を失わない。
    const markdown = [
      '',
      '<mention-page url="https://app.notion.com/p/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa">',
      'ラベル',
      '</mention-page>',
      '閉じタグの後に続く本文',
      '',
    ].join('\n');

    await expect(
      resolveInternalLinks(
        markdown,
        new Map([['aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Target.md']]),
      ),
    ).resolves.toBe('\n[[Target|ラベル]]\n閉じタグの後に続く本文\n');
  });

  it('閉じタグの後に続く複数行の本文をすべて残す', async () => {
    const markdown = [
      '',
      '<mention-page url="https://app.notion.com/p/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa">',
      'ラベル',
      '</mention-page>',
      '一行目',
      '二行目',
      '',
    ].join('\n');

    await expect(
      resolveInternalLinks(
        markdown,
        new Map([['aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Target.md']]),
      ),
    ).resolves.toBe('\n[[Target|ラベル]]\n一行目\n二行目\n');
  });

  it('テーブル外の link は従来どおりエスケープしない WikiLink へ変換する', async () => {
    const markdown =
      '[Page](https://www.notion.so/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa)';

    await expect(
      resolveInternalLinks(
        markdown,
        new Map([['aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Internal.md']]),
      ),
    ).resolves.toBe('[[Internal|Page]]');
  });
});
