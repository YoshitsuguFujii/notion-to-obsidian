import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { transformEnhancedMarkdown } from '../src/transform/enhanced-markdown.js';

describe('transformEnhancedMarkdown', () => {
  it('Enhanced Markdown を AST で Obsidian Markdown へ変換する', async () => {
    const input = await readFile(
      new URL('./fixtures/enhanced-markdown-input.md', import.meta.url),
      'utf8',
    );
    const expected = await readFile(
      new URL('./fixtures/enhanced-markdown-expected.md', import.meta.url),
      'utf8',
    );

    expect(await transformEnhancedMarkdown(input)).toBe(expected);
  });

  it('種別不明の callout を note として変換する', async () => {
    await expect(
      transformEnhancedMarkdown('<callout>Body</callout>'),
    ).resolves.toBe('> [!note]\n> Body\n');
  });

  it('header-row="true" の table を、先頭行をヘッダーとした Markdown テーブルへ変換する', async () => {
    await expect(
      transformEnhancedMarkdown(
        '<table header-row="true"><tr><td>Name</td><td>Score</td></tr><tr><td>Alice</td><td>90</td></tr></table>',
      ),
    ).resolves.toBe(
      '| Name  | Score |\n| ----- | ----- |\n| Alice | 90    |\n',
    );
  });

  it('header-row 属性がない table は、空のヘッダー行を合成した Markdown テーブルへ変換する', async () => {
    await expect(
      transformEnhancedMarkdown(
        '<table><tr><td>Alice</td><td>90</td></tr><tr><td>Bob</td><td>80</td></tr></table>',
      ),
    ).resolves.toBe(
      '|       |    |\n| ----- | -- |\n| Alice | 90 |\n| Bob   | 80 |\n',
    );
  });

  it('header-column="true" のみの table は、データを保持しつつ空のヘッダー行として扱う', async () => {
    await expect(
      transformEnhancedMarkdown(
        '<table header-column="true"><tr><td>Alice</td><td>90</td></tr></table>',
      ),
    ).resolves.toBe('|       |    |\n| ----- | -- |\n| Alice | 90 |\n');
  });

  it('header-row="true" と header-column="true" が両方ある table は、先頭行をヘッダーとして変換する', async () => {
    await expect(
      transformEnhancedMarkdown(
        '<table header-row="true" header-column="true"><tr><td>Name</td><td>Score</td></tr><tr><td>Alice</td><td>90</td></tr></table>',
      ),
    ).resolves.toBe(
      '| Name  | Score |\n| ----- | ----- |\n| Alice | 90    |\n',
    );
  });

  it('空セルを持つ table を正しく変換する', async () => {
    await expect(
      transformEnhancedMarkdown(
        '<table header-row="true"><tr><td>Name</td><td>Score</td></tr><tr><td>Alice</td><td></td></tr></table>',
      ),
    ).resolves.toBe(
      '| Name  | Score |\n| ----- | ----- |\n| Alice |       |\n',
    );
  });

  it('セル内の bold と改行が Markdown として機能する table へ変換する（テーブル構造を壊さない）', async () => {
    const output = await transformEnhancedMarkdown(
      '<table header-row="true"><tr><td>Name</td><td>Note</td></tr><tr><td>**Alice**</td><td>Line one<br>Line two</td></tr></table>',
    );
    const lines = output.trim().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[2]).toContain('**Alice**');
    expect(lines[2]).toContain('Line one<br>Line two');
  });

  it('セル内の | 文字を \\| へエスケープする', async () => {
    await expect(
      transformEnhancedMarkdown(
        '<table header-row="true"><tr><td>Name</td><td>Note</td></tr><tr><td>Alice</td><td>a|b</td></tr></table>',
      ),
    ).resolves.toBe('| Name  | Note |\n| ----- | ---- |\n| Alice | a\\|b |\n');
  });

  it('colspan を持つ table は変換せず元の HTML を維持する', async () => {
    const input =
      '<table header-row="true"><tr><td colspan="2">Merged</td></tr><tr><td>Alice</td><td>90</td></tr></table>';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(`${input}\n`);
  });

  it('rowspan を持つ table は変換せず元の HTML を維持する', async () => {
    const input =
      '<table header-row="true"><tr><td rowspan="2">Alice</td><td>90</td></tr><tr><td>80</td></tr></table>';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(`${input}\n`);
  });

  it('行内に <th> が混在する table は変換せず元の HTML を維持する（td 数だけでは列数不一致を検出できないため）', async () => {
    const input =
      '<table header-row="true"><tr><th>Name</th><td>Score</td></tr><tr><th>Alice</th><td>90</td></tr></table>';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(`${input}\n`);
  });

  it('セル内で既にエスケープ済みの \\| はそのまま維持する（二重エスケープしない）', async () => {
    await expect(
      transformEnhancedMarkdown(
        '<table header-row="true"><tr><td>Name</td><td>Note</td></tr><tr><td>Alice</td><td>a\\|b</td></tr></table>',
      ),
    ).resolves.toBe('| Name  | Note |\n| ----- | ---- |\n| Alice | a\\|b |\n');
  });

  it('セル内のパイプに関係しないバックスラッシュ（Markdown のエスケープ記法）を壊さない', async () => {
    await expect(
      transformEnhancedMarkdown(
        '<table header-row="true"><tr><td>Name</td><td>Note</td></tr><tr><td>Alice</td><td>\\*not bold\\*</td></tr></table>',
      ),
    ).resolves.toBe(
      '| Name  | Note         |\n| ----- | ------------ |\n| Alice | \\*not bold\\* |\n',
    );
  });

  it('caption を含む table は変換せず元の HTML を維持する（caption は認識対象外のため）', async () => {
    const input =
      '<table header-row="true"><caption>Important</caption><tr><td>Name</td><td>Score</td></tr></table>';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(`${input}\n`);
  });

  it('セル間に孤立したテキストがある table は変換せず元の HTML を維持する', async () => {
    const input =
      '<table header-row="true"><tr><td>A</td>ORPHAN<td>B</td></tr></table>';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(`${input}\n`);
  });

  it('table 終了後に同一 HTML ノード内で別コンテンツが続く場合は変換せず元の HTML を維持する', async () => {
    const input =
      '<table header-row="true"><tr><td>A</td><td>B</td></tr></table>TRAILING';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(`${input}\n`);
  });

  it('行間に未知タグがある table は変換せず元の HTML を維持する', async () => {
    const input =
      '<table header-row="true"><tr><td>A</td><td>B</td></tr><unknown/><tr><td>C</td><td>D</td></tr></table>';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(`${input}\n`);
  });

  it('<trfoo> のような類似タグは tr として認識せず、table を変換せず元の HTML を維持する', async () => {
    const input = '<table header-row="true"><trfoo><td>A</td></trfoo></table>';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(`${input}\n`);
  });

  it('<tdfoo> のような類似タグは td として認識せず、table を変換せず元の HTML を維持する', async () => {
    const input = '<table header-row="true"><tr><tdfoo>A</tdfoo></tr></table>';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(`${input}\n`);
  });

  it('colgroup が空白と col のみで構成される table は変換する', async () => {
    await expect(
      transformEnhancedMarkdown(
        '<table header-row="true"><colgroup><col><col width="617"></colgroup><tr><td>Name</td><td>Score</td></tr><tr><td>Alice</td><td>90</td></tr></table>',
      ),
    ).resolves.toBe(
      '| Name  | Score |\n| ----- | ----- |\n| Alice | 90    |\n',
    );
  });

  it('colgroup 内に col 以外の未認識コンテンツがある table は変換せず元の HTML を維持する', async () => {
    const input =
      '<table header-row="true"><colgroup>UNEXPECTED<col></colgroup><tr><td>Name</td><td>Score</td></tr></table>';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(`${input}\n`);
  });

  it('table_of_contents（属性なし）を削除する', async () => {
    await expect(
      transformEnhancedMarkdown('<table_of_contents/>'),
    ).resolves.toBe('');
  });

  it('table_of_contents（属性あり）を削除する', async () => {
    await expect(
      transformEnhancedMarkdown('<table_of_contents color="gray"/>'),
    ).resolves.toBe('');
  });

  it('文書中に複数回出現する table_of_contents を全て削除し、前後の本文を保持する', async () => {
    const input =
      'Before\n\n<table_of_contents/>\n\nMiddle\n\n<table_of_contents color="gray"/>\n\nAfter';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      'Before\n\nMiddle\n\nAfter\n',
    );
  });

  it('インラインコード・コードフェンス内の table_of_contents という文字列は削除しない', async () => {
    const input = '`<table_of_contents/>`\n\n```\n<table_of_contents/>\n```\n';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(input);
  });

  it('段落途中に現れる table_of_contents を削除し、前後の本文を保持する', async () => {
    await expect(
      transformEnhancedMarkdown('Before <table_of_contents/> after'),
    ).resolves.toBe('Before  after\n');
  });

  it('table_of_contents の直後（空行なし）に本文が続く場合は削除せず元の HTML を維持する', async () => {
    const input = '<table_of_contents/>\nImportant text on the next line';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(`${input}\n`);
  });

  it('synced_blockはタグを外し中身をそのまま段落として残す', async () => {
    const input = '<synced_block url="https://example.com">Body</synced_block>';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe('Body\n');
  });

  it('synced_block_referenceは本文を展開し、閉じタグ後の本文を保持する', async () => {
    const input =
      '<synced_block_reference url="https://example.com">\nBody\n</synced_block_reference>\nTrailing';

    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      'Body\n\nTrailing\n',
    );
  });

  it('段落中間のcalloutを前後の本文を保って独立したブロックへ展開する', async () => {
    const input = 'Before\n<callout>Note</callout>\nAfter';

    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      'Before\n\n> [!note]\n> Note\n\nAfter\n',
    );
  });

  it('段落中間のcallout内の取り消し線を保持して展開する', async () => {
    const input = 'Before <callout>~~struck~~</callout> After';

    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      'Before\n\n> [!note]\n> ~~struck~~\n\nAfter\n',
    );
  });

  it('段落中間のsynced_block内calloutと前後の装飾付き本文を展開する', async () => {
    const input =
      'Before <span color="orange">**Composition**</span> and <span underline="true">compose</span>.\n<synced_block url="https://example.com">\n<callout icon="💡">\n**Principle**\nPrefer composition\n</callout>\n</synced_block>\nAfter';

    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      'Before ==**Composition**== and <u>compose</u>.\n\n> [!note]\n> **Principle**\n> Prefer composition\n\nAfter\n',
    );
  });

  it('同一段落内の複数calloutを出現順に展開する', async () => {
    const input =
      'Before <callout>First</callout> Middle <callout>Second</callout> After';

    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      'Before\n\n> [!note]\n> First\n\nMiddle\n\n> [!note]\n> Second\n\nAfter\n',
    );
  });

  it('入れ子のsynced_blockを対応する閉じタグまで展開する', async () => {
    const input =
      'Before <synced_block url="outer">Outer <synced_block url="inner">Inner</synced_block> Tail</synced_block> After';

    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      'Before\n\nOuter\n\nInner\n\nTail\n\nAfter\n',
    );
  });

  it('対応関係を確定できない段落中間の既知タグは本文とともに保持する', async () => {
    const input =
      'Before <callout>Note <synced_block url="x"></callout></synced_block> After';

    await expect(transformEnhancedMarkdown(input)).resolves.toBe(`${input}\n`);
  });

  it('閉じタグがない段落中間の既知タグは本文とともに保持する', async () => {
    const input = 'Before <callout>Note After';

    await expect(transformEnhancedMarkdown(input)).resolves.toBe(`${input}\n`);
  });

  it('対応する開始タグがない段落中間の閉じタグは本文とともに保持する', async () => {
    const input = 'Before Note</callout> After';

    await expect(transformEnhancedMarkdown(input)).resolves.toBe(`${input}\n`);
  });

  it('calloutに別のcalloutが入れ子の場合は本文とともに保持する', async () => {
    const input =
      'Before <callout>Outer <callout>Inner</callout></callout> After';

    await expect(transformEnhancedMarkdown(input)).resolves.toBe(`${input}\n`);
  });

  it('calloutに似た未知タグは変換せず本文を保持する', async () => {
    const input = 'Before <calloutish>Note</calloutish> After';

    await expect(transformEnhancedMarkdown(input)).resolves.toBe(`${input}\n`);
  });

  it('codeとinlineCode内のsynced_block_reference状文字列を変更しない', async () => {
    const input =
      'Inline `<synced_block_reference>text</synced_block_reference>`\n\n```text\n<synced_block_reference>text</synced_block_reference>\n```';

    await expect(transformEnhancedMarkdown(input)).resolves.toBe(`${input}\n`);
  });

  it('fragment内のcodeとinlineCodeにあるハイフン形参照タグを変更しない', async () => {
    const input =
      '<columns>\n<column>\n`<synced-block-reference>`\n\n```text\n<synced-block-reference>\n```\n</column>\n</columns>';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toContain('`<synced-block-reference>`');
    expect(output).toContain('```text\n<synced-block-reference>\n```');
    expect(output).not.toContain('<synced_block-reference>');
  });

  it('空のsynced_blockはエラーにならず何も残さない', async () => {
    const input = '<synced_block url="https://example.com"></synced_block>';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe('');
  });

  it('synced_block内のcalloutは展開後も既存のEnhanced Markdown変換が適用される', async () => {
    const input =
      '<synced_block url="https://example.com">\n<callout icon="💡">Note</callout>\n</synced_block>';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      '> [!note]\n> Note\n',
    );
  });

  it('synced_block終了タグ直後（空行なし）に本文が続く場合もtrailingを失わず展開し、後続本文を独立した段落として保全する', async () => {
    const input =
      '<synced_block url="https://example.com">\nBody\n</synced_block>\nTrailing text';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      'Body\n\nTrailing text\n',
    );
  });

  it('synced_blockのtrailingに崩壊コードフェンスがあっても正しく修復される', async () => {
    const input =
      '<synced_block url="https://example.com">\nBody\n</synced_block>\n1. text\n   ```javascript\nconsole.log(1);\nconsole.log(2);\n   ```\n';
    const output = await transformEnhancedMarkdown(input);
    expect(output).toContain('Body');
    expect(output).toContain('console.log(1);');
    expect(output).toContain('console.log(2);');
    expect(output).not.toContain('\\`\\`\\`');
  });

  it('同じHTMLブロックに複数のsynced_blockが続く場合、それぞれの対応する閉じタグまでを展開する', async () => {
    const input = await readFile(
      new URL('./fixtures/multiple-synced-blocks-input.md', import.meta.url),
      'utf8',
    );
    const expected = await readFile(
      new URL('./fixtures/multiple-synced-blocks-expected.md', import.meta.url),
      'utf8',
    );

    await expect(transformEnhancedMarkdown(input)).resolves.toBe(expected);
  });

  it('対応する閉じタグを一意に判別できないsynced_blockは展開せず内容を保持する', async () => {
    const input =
      '<synced_block url="outer">\n<synced_block url="inner">\nInner\n</synced_block>\nTrailing';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toContain('<synced_block url="outer">');
    expect(output).toContain('<synced_block url="inner">');
    expect(output).toContain('Inner');
    expect(output).toContain('</synced_block>');
    expect(output).toContain('Trailing');
  });

  it('別要素の引用符付き属性にsynced_blockの閉じタグ状文字列があっても外側の対応する閉じタグまでを展開する', async () => {
    const input =
      '<synced_block url="outer">\n<div data-value="</synced_block>">Attribute</div>\nBody after attribute\n</synced_block>\nTrailing';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toBe(
      '<div data-value="</synced_block>">Attribute</div>\nBody after attribute\n\nTrailing\n',
    );
  });

  it('HTMLコメントにsynced_blockの閉じタグ状文字列があっても外側の対応する閉じタグまでを展開する', async () => {
    const input =
      '<synced_block url="outer">\n<!-- </synced_block> -->\nBody after comment\n</synced_block>\nTrailing';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toBe(
      '<!-- </synced_block> -->\n\nBody after comment\n\nTrailing\n',
    );
  });

  it('CDATAにsynced_blockの閉じタグ状文字列があっても外側の対応する閉じタグまでを展開する', async () => {
    const input =
      '<synced_block url="outer">\n<![CDATA[</synced_block>]]>\nBody after CDATA\n</synced_block>\nTrailing';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toBe(
      '<![CDATA[</synced_block>]]>\n\nBody after CDATA\n\nTrailing\n',
    );
  });

  it('小文字化で長さが変わるUnicode文字が本文にあっても外側の対応する閉じタグまでを展開する', async () => {
    const input =
      '<synced_block url="outer">\nİ before boundary\n</synced_block>\nTrailing';

    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      'İ before boundary\n\nTrailing\n',
    );
  });

  it('開始フェンスがHTML fragment境界、終了フェンスが元文書の次ノードに分断されても単一のcodeブロックとして修復される', async () => {
    const input =
      '<synced_block url="first">\n<callout>First note</callout>\n</synced_block>\nBetween\n<synced_block url="second">\n<callout>Second note</callout>\n</synced_block>\n- item\n  <callout>Nested note\n</callout>\n1. code example\n   ```plain text\npublic abstract class Duck {\n  QuackBehabior quackBehavior;\n\n  public void performQuack() {\n    quackBehavior.quack();\n  }\n}\n   ```\nAfter';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toBe(
      '> [!note]\n> First note\n\nBetween\n\n> [!note]\n> Second note\n\n- item\n  > [!note]\n  > Nested note\n\n1. code example\n   ```plain text\n   public abstract class Duck {\n     QuackBehabior quackBehavior;\n\n     public void performQuack() {\n       quackBehavior.quack();\n     }\n   }\n   ```\n\nAfter\n',
    );
  });

  it('番号付きリストに包まれないトップレベルのコードフェンスがcallout吸収境界をまたいで分断されても単一のcodeブロックとして修復される', async () => {
    const input =
      '<callout icon="💡">\nNote\n</callout>\n```plain text\n\npublic abstract class Duck {\n}\n```\nAfter';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toContain('public abstract class Duck {\n}');
    expect(output).not.toContain('\\`\\`\\`');
    expect(output.match(/```/gu)?.length).toBe(2);
    expect(output).toContain('After');
  });

  // 以下5件は、実Notion Markdown APIから取得した生Markdownの該当箇所を
  // 最小抜粋したもの。コードフェンス部分（開始フェンス・コード本文・
  // 閉じフェンス）は実データをそのまま保持し、吸収元calloutの本文だけを
  // 短縮している。コード本文中の「空白のみの行」「行末スペース」は
  // CommonMarkのHTMLブロック(type 7)吸収を終端させる当事者であり、
  // 1文字でも変えると再現しなくなるため、整形してはならない。

  it('コード本文が空行で始まる場合、callout吸収で分断されたフェンスが本文を失わず単一のcodeブロックへ復元される', async () => {
    // 開始フェンス行の直後が空行のため、吸収は開始フェンス行までで終端する。
    const input =
      '<callout icon="💡" color="gray_bg">\n' +
      '\tObserverパターンでは、オブジェクト間の**1対多の依存関係**が定義されている。\n' +
      '</callout>\n' +
      '## スターバズのコードを書く<br>Beverageクラスは変更する必要がない\n' +
      '```java\n' +
      '\n' +
      'public abstract class Beverage{\n' +
      '  String description = "不明な飲み物";\n' +
      '  \n' +
      '  public abstract double cost();\n' +
      '}\n' +
      '```\n' +
      'デコレータ用の抽象クラス\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toBe(
      '> [!note]\n' +
        '> Observerパターンでは、オブジェクト間の**1対多の依存関係**が定義されている。\n' +
        '\n' +
        '## スターバズのコードを書く<br>Beverageクラスは変更する必要がない\n' +
        '\n' +
        '```java\n' +
        '\n' +
        'public abstract class Beverage{\n' +
        '  String description = "不明な飲み物";\n' +
        '  \n' +
        '  public abstract double cost();\n' +
        '}\n' +
        '```\n' +
        '\n' +
        'デコレータ用の抽象クラス\n',
    );
  });

  it('コード本文中の空白のみの行で吸収が終端する場合、フェンスが本文の途中で分断されても単一のcodeブロックへ復元される', async () => {
    // 吸収はコード本文2行目の直後（空白2文字のみの行）で終端する。
    const input =
      '<callout icon="💡" color="gray_bg">\n' +
      '\tFactory Methodパターンはオブジェクトを作成するためのインターフェイスを定義する\n' +
      '</callout>\n' +
      '# 5章 Singletonパターン\n' +
      'Singletonパターンはグローバルなアクセスポイントを提供する。\n' +
      '```java\n' +
      'public class Singltone {\n' +
      '  private static Singleton uniqueInstance;\n' +
      '  \n' +
      '  // 便利なメソッドを定義\n' +
      '}\n' +
      '```\n' +
      '## Singletonパターンの定義\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toBe(
      '> [!note]\n' +
        '> Factory Methodパターンはオブジェクトを作成するためのインターフェイスを定義する\n' +
        '\n' +
        '# 5章 Singletonパターン\n' +
        '\n' +
        'Singletonパターンはグローバルなアクセスポイントを提供する。\n' +
        '\n' +
        '```java\n' +
        'public class Singltone {\n' +
        '  private static Singleton uniqueInstance;\n' +
        '  \n' +
        '  // 便利なメソッドを定義\n' +
        '}\n' +
        '```\n' +
        '\n' +
        '## Singletonパターンの定義\n',
    );
  });

  it('コード本文中の完全な空行で吸収が終端し、閉じフェンスの直後に別のcalloutが続く場合も両方とも正しく変換される', async () => {
    const input =
      '<callout icon="💡" color="gray_bg">\n' +
      '\tCommandパターンはリクエストをオブジェクトとしてカプセル化する\n' +
      '</callout>\n' +
      '### リモコンを試す\n' +
      'コンストラクタで最初にすべてのslotをうめるNoCommandはなに？\n' +
      '```java\n' +
      '// NoCommandがない場合(存在確認が必要)\n' +
      'public void onButtonWasPushed(int slot){\n' +
      '}\n' +
      '\n' +
      '// でもそう書きたくないのでNoCommand実装\n' +
      'public class NoCommand implements Command {\n' +
      '}\n' +
      '```\n' +
      '<callout icon="💡" color="gray_bg">\n' +
      '\t**パターン特別賞**\n' +
      '</callout>\n' +
      '### 本格的なコーディング\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toBe(
      '> [!note]\n' +
        '> Commandパターンはリクエストをオブジェクトとしてカプセル化する\n' +
        '\n' +
        '### リモコンを試す\n' +
        '\n' +
        'コンストラクタで最初にすべてのslotをうめるNoCommandはなに？\n' +
        '\n' +
        '```java\n' +
        '// NoCommandがない場合(存在確認が必要)\n' +
        'public void onButtonWasPushed(int slot){\n' +
        '}\n' +
        '\n' +
        '// でもそう書きたくないのでNoCommand実装\n' +
        'public class NoCommand implements Command {\n' +
        '}\n' +
        '```\n' +
        '\n' +
        '> [!note]\n' +
        '> **パターン特別賞**\n' +
        '\n' +
        '### 本格的なコーディング\n',
    );
  });

  it('コード本文に行末スペースを含む行があっても、分断されたフェンスが行末スペースを保ったまま単一のcodeブロックへ復元される', async () => {
    const input =
      '<callout icon="💡" color="gray_bg">\n' +
      '\tIteratorパターンは集約オブジェクトの要素に順にアクセスする方法を提供する\n' +
      '</callout>\n' +
      '### イテレータを使ってDinnerMenuを書き直す\n' +
      '```java\n' +
      'public class DinerMenu {\n' +
      '  public MenuItem[] getMenuItems(){\n' +
      '    return menuItems; \n' +
      '  }\n' +
      '  \n' +
      '  public Iterator createIterator(){\n' +
      '  }\n' +
      '}\n' +
      '```\n' +
      '### 現在の設計を見直す\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toBe(
      '> [!note]\n' +
        '> Iteratorパターンは集約オブジェクトの要素に順にアクセスする方法を提供する\n' +
        '\n' +
        '### イテレータを使ってDinnerMenuを書き直す\n' +
        '\n' +
        '```java\n' +
        'public class DinerMenu {\n' +
        '  public MenuItem[] getMenuItems(){\n' +
        '    return menuItems; \n' +
        '  }\n' +
        '  \n' +
        '  public Iterator createIterator(){\n' +
        '  }\n' +
        '}\n' +
        '```\n' +
        '\n' +
        '### 現在の設計を見直す\n',
    );
  });

  it('synced_blockの吸収がリスト内のタブインデントされたコードフェンスを本文の途中で分断しても単一のcodeブロックへ復元される', async () => {
    const input =
      '<synced_block url="https://example.invalid/block">\n' +
      '\t<callout icon="💡" color="gray_bg">\n' +
      '\t\t継承に伴う負担を負うことなく再利用のメリットを享受できます\n' +
      '\t</callout>\n' +
      '</synced_block>\n' +
      '## カモの振る舞いを統合する\n' +
      '1. DuckクラスにFlyBehavior型のインスタンス変数を追加する。\n' +
      '2. Duckクラスのfly()をperformFly()に置き換える。\n' +
      '\t```plain text\n' +
      'public abstract class Duck{\n' +
      '  QuackBehabior quackBehavior;\n' +
      '  \n' +
      '  public void performQuack(){\n' +
      '  }\n' +
      '}\n' +
      '\t```\n' +
      '大切なのはそのオブジェクトがquack()の実行方法をしっているということだけ。\n';

    const output = await transformEnhancedMarkdown(input);

    // コード本文が単一のcodeブロックへ収まり、エスケープされたフェンス記号
    // （分断の痕跡）が残らず、後続本文も独立した段落として保持される。
    expect(output).not.toContain('\\`\\`\\`');
    expect(output.match(/```/gu)?.length).toBe(2);
    expect(output).toContain('public abstract class Duck{');
    expect(output).toContain('  QuackBehabior quackBehavior;');
    expect(output).toContain('  public void performQuack(){');
    expect(output).toContain(
      '大切なのはそのオブジェクトがquack()の実行方法をしっているということだけ。',
    );
    expect(output).not.toContain('<synced_block');
    expect(output).not.toContain('<callout');
  });

  // 以下2件は、吸収を起こすcalloutの直前にリスト項目がある形。CommonMarkでは
  // HTMLブロック(type 7)は段落を中断できないため、リスト項目の段落が開いた
  // ままだとcalloutは独立したhtmlブロックにならず、リスト項目の段落の
  // lazy continuationとして開始フェンス行まで飲み込まれる。上の各ケースは
  // calloutがトップレベルのhtmlノードになる形であり、リストが先行するこの形は
  // 別経路を通る。

  it('吸収を起こすcalloutの直前にリスト項目があり、calloutがリストのlazy continuationへ飲み込まれる場合も、分断されたフェンスが単一のcodeブロックへ復元される', async () => {
    const input =
      '- 新しいオブザーバーをいつでも追加できる。\n' +
      '- サブジェクトやオブザーバーをそれぞれ独立して再利用できる\n' +
      '<callout icon="💡" color="gray_bg">\n' +
      '\t相互にやり取りを行うオブジェクトの間には、疎結合設計を使う。\n' +
      '</callout>\n' +
      '## スターバズのコードを書く\n' +
      '```java\n' +
      '\n' +
      'public abstract class Beverage{\n' +
      '  String description = "不明な飲み物";\n' +
      '}\n' +
      '```\n' +
      '後続本文\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).not.toContain('\\`\\`\\`');
    expect(output.match(/```/gu)?.length).toBe(2);
    expect(output).toContain(
      '```java\n\npublic abstract class Beverage{\n  String description = "不明な飲み物";\n}\n```',
    );
    expect(output).toContain('後続本文');
    expect(output).not.toContain('<callout');
  });

  it('リストが先行してcalloutが飲み込まれ、かつ開始フェンスがリスト項目内でタブインデントされている場合も、分断されたフェンスが単一のcodeブロックへ復元される', async () => {
    const input =
      '- `a = getAnimal(); a.makeSound();`\n' +
      '\t→ 実行時に具体オブジェクトを渡す。\n' +
      '例)FlyBehavirorインターフェースを実装する具象クラスを実装する。\n' +
      '<callout icon="💡" color="gray_bg">\n' +
      '\tこの設計では、飛ぶ振る舞いがDuckのサブクラス内に隠蔽されなくなります。\n' +
      '</callout>\n' +
      '## カモの振る舞いを統合する\n' +
      '1. DuckクラスにFlyBehavior型の変数を追加する。\n' +
      '2. Duckクラスのfly()を、performFly()に置き換える。\n' +
      '\t```plain text\n' +
      'public abstract class Duck{\n' +
      '  QuackBehabior quackBehavior;\n' +
      '  \n' +
      '  public void performQuack(){\n' +
      '  }\n' +
      '}\n' +
      '\t```\n' +
      '大切なのはそのオブジェクトがquack()の実行方法をしっているということだけ。\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).not.toContain('\\`\\`\\`');
    expect(output.match(/```/gu)?.length).toBe(2);
    expect(output).toContain('public abstract class Duck{');
    expect(output).toContain('  QuackBehabior quackBehavior;');
    expect(output).toContain('  public void performQuack(){');
    expect(output).toContain(
      '大切なのはそのオブジェクトがquack()の実行方法をしっているということだけ。',
    );
    // 修復はchildrenを再構成するため、フェンスの前後にある本文が落ちやすい。
    // コード本文だけでなく、見出しとリスト項目も残ることを固定する。
    expect(output).toContain('## カモの振る舞いを統合する');
    expect(output).toContain('1. DuckクラスにFlyBehavior型の変数を追加する。');
    expect(output).toContain(
      '2. Duckクラスのfly()を、performFly()に置き換える。',
    );
    expect(output).not.toContain('<callout');
  });

  // 以下は、リストの外でタブインデントされた開始フェンスが吸収で分断される形。
  // CommonMarkでは実効4カラムのインデントを持つフェンス行はリストの外だと
  // インデントコードブロックとして解釈され、codeノードが言語指定を失う。
  // 既知タグの吸収を追って開始・閉じ位置を確認できた場合に限り修復し、
  // それ以外は元の構造を保つ（誤修復はfail-closedより悪い）。

  it('リストの外でタブインデントされた開始フェンスが既知タグの吸収で分断された場合、単一のcodeブロックへ復元される', async () => {
    const input =
      '<synced_block url="https://example.invalid/block">\n' +
      '</synced_block>\n' +
      '\t```plain text\n' +
      'public abstract class Duck{\n' +
      '  QuackBehabior quackBehavior;\n' +
      '  \n' +
      '  public void performQuack(){\n' +
      '  }\n' +
      '}\n' +
      '\t```\n' +
      '大切なのはそのオブジェクトがquack()の実行方法をしっているということだけ。\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toBe(
      '```plain text\n' +
        'public abstract class Duck{\n' +
        '  QuackBehabior quackBehavior;\n' +
        '  \n' +
        '  public void performQuack(){\n' +
        '  }\n' +
        '}\n' +
        '```\n' +
        '\n' +
        '大切なのはそのオブジェクトがquack()の実行方法をしっているということだけ。\n',
    );
  });

  it('synced_blockの吸収がcalloutとリストごとコードフェンスを飲み込んだ場合も、単一のcodeブロックへ復元される', async () => {
    // synced_blockはリネーム前だと有効なHTMLタグ名にならないため、rename前後の
    // pre-scanが同じ崩壊フェンスへ別経路で到達し、開始offsetがフェンス行の
    // インデント1文字分だけ食い違う。本処理のparseはrename後のテキストに対して
    // 行われるので、rename後の範囲を採らないと修復側のゲートが通らない。
    const input =
      '<synced_block url="https://example.invalid/block">\n' +
      '\t<callout icon="💡" color="gray_bg">\n' +
      '\t\t**設計原則**\n' +
      '\t</callout>\n' +
      '</synced_block>\n' +
      'それぞれの振る舞いを表すインターフェイスを使用する。\n' +
      '- `Dog d = new Dog(); d.bark();`\n' +
      '\t→ 具象実装に対してコードを書くことになる。\n' +
      '- `a = getAnimal(); a.makeSound();`\n' +
      '\t→ 実行時に具体オブジェクトを渡す。\n' +
      '例)FlyBehavirorインターフェースを実装する具象クラスを実装する。\n' +
      '<callout icon="💡" color="gray_bg">\n' +
      '\tこの設計では、振る舞いがサブクラス内に隠蔽されなくなります。\n' +
      '</callout>\n' +
      '## カモの振る舞いを統合する\n' +
      '1. DuckクラスにFlyBehavior型の変数を追加する。\n' +
      '2. Duckクラスのfly()を、performFly()に置き換える。\n' +
      '\t```plain text\n' +
      'public abstract class Duck{\n' +
      '  QuackBehabior quackBehavior;\n' +
      '  \n' +
      '  public void performQuack(){\n' +
      '  }\n' +
      '}\n' +
      '\t```\n' +
      '大切なのはそのオブジェクトがquack()の実行方法をしっているということだけ。\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).not.toContain('\\`\\`\\`');
    expect(output.match(/```/gu)?.length).toBe(2);
    expect(output).toContain(
      '   ```plain text\n' +
        '   public abstract class Duck{\n' +
        '     QuackBehabior quackBehavior;\n' +
        '     \n' +
        '     public void performQuack(){\n' +
        '     }\n' +
        '   }\n' +
        '   ```',
    );
    expect(output).toContain('> **設計原則**');
    expect(output).toContain('## カモの振る舞いを統合する');
    expect(output).toContain(
      '大切なのはそのオブジェクトがquack()の実行方法をしっているということだけ。',
    );
  });

  it('開始フェンス行の直後の本文行もインデントされている場合、その行を失わずに復元する', async () => {
    // インデントコードブロックは連続するインデント行を1つのcodeノードへ
    // まとめるため、開始フェンス行の直後にインデントされた本文行が続くと
    // 開始ノードが複数行になる。本文の起点をノード終端に取ると、
    // 取り込まれた行が復元結果から消える。
    const input =
      '<synced_block url="https://example.invalid/block">\n' +
      '</synced_block>\n' +
      '\t```plain text\n' +
      '\tpublic void performQuack(){\n' +
      '}\n' +
      '  \n' +
      'tail();\n' +
      '\t```\n' +
      '後続本文\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toBe(
      '```plain text\n' +
        '\tpublic void performQuack(){\n' +
        '}\n' +
        '  \n' +
        'tail();\n' +
        '```\n' +
        '\n' +
        '後続本文\n',
    );
  });

  it('復元されたコード本文の既知タグ・強調記号は元のバイト列のまま保持される', async () => {
    const input =
      '<synced_block url="https://example.invalid/block">\n' +
      '</synced_block>\n' +
      '\t```plain text\n' +
      'emit("<synced_block>");\n' +
      'emit("<table_of_contents>");\n' +
      '  \n' +
      'label = 値**、次の行;\n' +
      '\t```\n' +
      '後続本文\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toContain(
      '```plain text\n' +
        'emit("<synced_block>");\n' +
        'emit("<table_of_contents>");\n' +
        '  \n' +
        'label = 値**、次の行;\n' +
        '```',
    );
    expect(output).toContain('後続本文');
  });

  it('復元時に開始フェンス行のinfo stringを言語とmetaへ分けて復元する', async () => {
    const input =
      '<synced_block url="https://example.invalid/block">\n' +
      '</synced_block>\n' +
      '\t```js title="duck.js"\n' +
      'const duck = 1;\n' +
      '  \n' +
      'const goose = 2;\n' +
      '\t```\n' +
      '後続本文\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toContain(
      '```js title="duck.js"\nconst duck = 1;\n  \nconst goose = 2;\n```',
    );
  });

  it('閉じフェンス候補の文字種が開始フェンスと違う場合は修復せず本文を失わない', async () => {
    const input =
      '<synced_block url="https://example.invalid/block">\n' +
      '</synced_block>\n' +
      '\t```plain text\n' +
      'public abstract class Duck{\n' +
      '  \n' +
      '}\n' +
      '\t~~~\n' +
      '後続本文\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toContain('public abstract class Duck{');
    expect(output).toContain('後続本文');
    expect(output).not.toContain('```plain text\npublic abstract class Duck{');
  });

  it('閉じフェンス候補のmarkerが開始フェンスより短い場合は修復せず本文を失わない', async () => {
    const input =
      '<synced_block url="https://example.invalid/block">\n' +
      '</synced_block>\n' +
      '\t````plain text\n' +
      'public abstract class Duck{\n' +
      '  \n' +
      '}\n' +
      '\t```\n' +
      '後続本文\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toContain('public abstract class Duck{');
    expect(output).toContain('後続本文');
    expect(output).not.toContain('````plain text\npublic abstract class Duck{');
  });

  it('閉じフェンス候補が開始フェンスより深くインデントされている場合は修復せず本文を失わない', async () => {
    const input =
      '<synced_block url="https://example.invalid/block">\n' +
      '</synced_block>\n' +
      '\t```plain text\n' +
      'public abstract class Duck{\n' +
      '  \n' +
      '}\n' +
      '\t\t```\n' +
      '後続本文\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toContain('public abstract class Duck{');
    expect(output).toContain('後続本文');
    expect(output).not.toContain('```plain text\npublic abstract class Duck{');
  });

  it('既知タグの吸収を経ていない通常のインデントコードブロックは、同じ形をしていても修復しない', async () => {
    // 「info string付きのフェンス風の開始行 → 段落 → info stringなしのフェンス風行」
    // という形は、著者が意図して書いたインデントコードブロックでも偶然成立しうる。
    // 修復してよいのは既知タグの吸収が確認できた範囲だけであり、それ以外は
    // 元の構造を保つ（誤修復はfail-closedより悪い）。
    const input =
      '導入の段落。\n' +
      '\n' +
      '\t```plain text\n' +
      '\n' +
      '段落として書かれた本文\n' +
      '\n' +
      '\t```\n' +
      '\n' +
      '後続本文\n';

    const output = await transformEnhancedMarkdown(input);

    // 修復されないので、著者が書いた文字列がそのまま残る。
    expect(output).toContain('段落として書かれた本文');
    expect(output).toContain('後続本文');
    expect(output).not.toContain('```plain text\n段落として書かれた本文');
  });

  it('リストの外でタブインデントされた開始フェンスでも、閉じフェンスがどこにも無ければ修復せず本文を失わない', async () => {
    const input =
      '<synced_block url="https://example.invalid/block">\n' +
      '</synced_block>\n' +
      '\t```plain text\n' +
      'public abstract class Duck{\n' +
      '  QuackBehabior quackBehavior;\n' +
      '  \n' +
      '  public void performQuack(){\n' +
      '  }\n' +
      '}\n' +
      '後続本文\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toContain('public abstract class Duck{');
    expect(output).toContain('QuackBehabior quackBehavior;');
    expect(output).toContain('後続本文');
  });

  it('リストが先行してcalloutが飲み込まれた形でも、閉じフェンスがどこにも無ければ修復せず、コード本文の文字列を失わない', async () => {
    const input =
      '- 新しいオブザーバーをいつでも追加できる。\n' +
      '- サブジェクトやオブザーバーをそれぞれ独立して再利用できる\n' +
      '<callout icon="💡" color="gray_bg">\n' +
      '\t相互にやり取りを行うオブジェクトの間には、疎結合設計を使う。\n' +
      '</callout>\n' +
      '## スターバズのコードを書く\n' +
      '```java\n' +
      '\n' +
      'public abstract class Beverage{\n' +
      '  String description = "不明な飲み物";\n' +
      '}\n' +
      '後続本文\n';

    const output = await transformEnhancedMarkdown(input);

    // 閉じフェンス行が存在しないので拡張は採用されない。修復しない代わりに、
    // コード本文の各行と後続本文は文字列として保持される（安全不変条件8）。
    expect(output).toContain('public abstract class Beverage{');
    expect(output).toContain('String description = "不明な飲み物";');
    expect(output).toContain('後続本文');
    expect(output).not.toContain('<callout');
  });

  // 以下は、分断されたフェンスの閉じ候補を元文書側で探すときの採否を
  // 固定する。CommonMarkの閉じフェンス条件（info stringなし・文字種一致・
  // marker長が開始以上・インデント実効幅が開始以下）を満たさない行は
  // 閉じ候補にならない。条件を満たす行が後方にあればそこまでが本文になり、
  // どこにもなければ修復せず元の構造を保つ（fail-closed）。
  // いずれのケースも出力全体を固定し、本文がコードブロックの内と外の
  // どちらに置かれたかまで弁別する（toContainだけでは誤採用を検出できない）。

  it('info string付きのフェンス行は閉じ候補にならず、他に候補がなければ修復せず元の構造を保つ', async () => {
    const input =
      '<callout icon="💡">\nNote\n</callout>\n```java\ncode line one;\n\ncode line two;\n```js\nafter\n';

    const output = await transformEnhancedMarkdown(input);

    // "```js" はinfo stringを持つため閉じ候補にならない。他に候補がないので
    // 拡張は行われず、"code line two;" はコードブロックの外に残る。
    expect(output).toBe(
      '> [!note]\n> Note\n\n```java\ncode line one;\n```\n\ncode line two;\n\n```js\nafter\n```\n',
    );
  });

  it('開始フェンスより短いmarkerの行は閉じ候補にならず、他に候補がなければ修復せず元の構造を保つ', async () => {
    const input =
      '<callout icon="💡">\nNote\n</callout>\n````java\ncode line one;\n\ncode line two;\n```\nafter\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toBe(
      '> [!note]\n> Note\n\n```java\ncode line one;\n```\n\ncode line two;\n\n```\nafter\n```\n',
    );
  });

  it('開始フェンスと異なる文字種のフェンス行は閉じ候補にならず、他に候補がなければ修復せず元の構造を保つ', async () => {
    const input =
      '<callout icon="💡">\nNote\n</callout>\n```java\ncode line one;\n\ncode line two;\n~~~\nafter\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toBe(
      '> [!note]\n> Note\n\n```java\ncode line one;\n```\n\ncode line two;\n\n```\nafter\n```\n',
    );
  });

  it('開始フェンスより深くインデントされたフェンス行は閉じ候補にならず、他に候補がなければ修復せず元の構造を保つ', async () => {
    const input =
      '<callout icon="💡">\nNote\n</callout>\n```java\ncode line one;\n\ncode line two;\n\t```\nafter\n';

    const output = await transformEnhancedMarkdown(input);

    // タブインデント（実効幅4）は開始フェンス（幅0）を超えるため閉じ候補に
    // ならない。著者が書いた "```" という文字列自体はエスケープされて残り、
    // 失われない。
    expect(output).toBe(
      '> [!note]\n> Note\n\n```java\ncode line one;\n```\n\ncode line two;\n\\`\\`\\`\nafter\n',
    );
  });

  it('コード本文中に紛れた深くインデントされたフェンス風の行は読み飛ばし、その先の有効な閉じフェンスまでを本文とする', async () => {
    const input =
      '<callout icon="💡">\nNote\n</callout>\n```java\ncode line one;\n\n\t```\ncode line two;\n```\nafter\n';

    const output = await transformEnhancedMarkdown(input);

    // 深インデントの "\t```" は閉じ候補にならないので読み飛ばし、
    // インデントなしの "```" までが本文になる。本文に "```" を含むため
    // stringifyは4連続バッククォートで囲む。
    expect(output).toBe(
      '> [!note]\n> Note\n\n````java\ncode line one;\n\n\t```\ncode line two;\n````\n\nafter\n',
    );
  });

  it('閉じ候補にならないinfo string付きフェンスの先に有効な閉じフェンスがある場合、CommonMarkの解釈どおりそこまでを本文とする', async () => {
    const input =
      '<callout icon="💡">\nNote\n</callout>\n```java\ncode line one;\n\nplain paragraph text\n\n```js\nunrelated();\n```\nafter\n';

    const output = await transformEnhancedMarkdown(input);

    // "```js" はinfo string付きで閉じ候補にならないため、その先の "```" が
    // 閉じフェンスになる。結果として間の段落と "```js" 行までが本文へ入るが、
    // これは分断のない元のMarkdownをCommonMarkとして読んだ場合と同じ解釈で
    // あり、文字列は1つも失われない。
    expect(output).toBe(
      '> [!note]\n> Note\n\n````java\ncode line one;\n\nplain paragraph text\n\n```js\nunrelated();\n````\n\nafter\n',
    );
  });

  // 以下は、拡張が消費する範囲が呼び出し元で実際にスキップされる兄弟ノードの
  // 途中を指していないことを固定する。途中を指したまま採用すると、その兄弟が
  // 丸ごと捨てられて本文が失われる。

  it('リスト項目内のcalloutが吸収した場合も、リスト外の閉じフェンスまでを本文とし後続を失わない', async () => {
    const input =
      '- 項目\n  <callout icon="💡">Note\n</callout>\n```java\ncode line one;\n\ncode line two;\n```\nafter\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toBe(
      '- 項目\n  > [!note]\n  > Note\n\n```java\ncode line one;\n\ncode line two;\n```\n\nafter\n',
    );
  });

  it('blockquote内で分断されたフェンスを扱う場合も、blockquoteの範囲を越えて消費せず後続を失わない', async () => {
    const input =
      '> <callout icon="💡">Note\n> </callout>\n> ```java\n> code line one;\n>\n> code line two;\n> ```\nafter\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toBe(
      '> > [!note]\n> > Note\n>\n> ```java\n> code line one;\n>\n> code line two;\n> ```\n\nafter\n',
    );
  });

  it('分断されたフェンスが複数ある文書で、各拡張が他方の範囲や後続本文を二重に消費しない', async () => {
    const input =
      '<callout icon="💡">First\n</callout>\n```java\nfirst code;\n\nfirst tail;\n```\nbetween paragraph\n' +
      '<callout icon="💡">Second\n</callout>\n```java\nsecond code;\n\nsecond tail;\n```\nafter\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toContain('first code;');
    expect(output).toContain('first tail;');
    expect(output).toContain('between paragraph');
    expect(output).toContain('second code;');
    expect(output).toContain('second tail;');
    expect(output).toContain('after');
    // 各本文が1度ずつだけ出力される（拡張の二重消費・二重出力がない）
    expect(output.match(/between paragraph/gu)?.length).toBe(1);
    expect(output.match(/second code;/gu)?.length).toBe(1);
    expect(output.match(/after/gu)?.length).toBe(1);
  });

  it('CRLF改行の入力でも閉じ候補を行単位で正しく判定し、単一のcodeブロックへ復元する', async () => {
    const input =
      '<callout icon="💡">\r\nNote\r\n</callout>\r\n```java\r\ncode line one;\r\n\r\ncode line two;\r\n```\r\nafter\r\n';

    const output = await transformEnhancedMarkdown(input);

    // コード本文は元のバイト列をそのまま保持するため、本文内の改行はCRLFの
    // まま残る（code内を変更しないという不変条件を優先する）。
    expect(output).toBe(
      '> [!note]\n> Note\n\n```java\ncode line one;\r\n\r\ncode line two;\n```\n\nafter\n',
    );
  });

  it('4本バッククォートで開始したフェンスは、本文中の3本の行を閉じ候補にせず4本の行までを本文とする', async () => {
    const input =
      '<callout icon="💡">\nNote\n</callout>\n````java\ncode line one;\n\n```\ncode line two;\n````\nafter\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toBe(
      '> [!note]\n> Note\n\n````java\ncode line one;\n\n```\ncode line two;\n````\n\nafter\n',
    );
  });

  it('チルダで開始したフェンスが分断された場合、同じチルダの閉じフェンスまでを単一のcodeブロックへ復元する', async () => {
    const input =
      '<callout icon="💡">\nNote\n</callout>\n~~~java\ncode line one;\n\ncode line two;\n~~~\nafter\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toBe(
      '> [!note]\n> Note\n\n```java\ncode line one;\n\ncode line two;\n```\n\nafter\n',
    );
  });

  it('分断されたトップレベルコードフェンスの直後に別のcalloutが続いても、両方とも生タグを残さず正しく変換される', async () => {
    // 実データ（Singleton/Commandパターン）で確認された症状: コード
    // フェンスの分裂に加え、直後のcalloutタグ自体も未変換の生文字列の
    // まま出力される複合パターン。
    const input =
      '<callout icon="💡">\nNote\n</callout>\n```plain text\n\npublic abstract class Duck {\n}\n```\n<callout icon="💡">\nSecond\n</callout>\nAfter';

    const output = await transformEnhancedMarkdown(input);

    expect(output).not.toContain('<callout');
    expect(output).not.toContain('</callout>');
    expect(output).toContain('public abstract class Duck {\n}');
    expect(output).toContain('> [!note]\n> Second');
    expect(output).toContain('After');
  });

  it('HTML fragment境界をまたいでも対応する閉じフェンスが元文書側に見つからない場合は内容を失わず安全側で未修復のまま保持する', async () => {
    const input =
      '<synced_block url="first">\n<callout>First note</callout>\n</synced_block>\n- item\n  <callout>Nested note\n</callout>\n1. code example\n   ```plain text\npublic abstract class Duck {\n  QuackBehabior quackBehavior;';

    const output = await transformEnhancedMarkdown(input);

    // 対応する閉じフェンスが元文書のどこにも存在しない（入力がそこで
    // 終わっている）ため、拡張スキャンで確認できずfail-closedのまま
    // 保持される。
    expect(output).toBe(
      '> [!note]\n> First note\n\n- item\n  > [!note]\n  > Nested note\n\n1. code example\n   ```plain text\n   ```\n\npublic abstract class Duck {\nQuackBehabior quackBehavior;\n',
    );
  });

  it('閉じフェンス行が後続本文を巻き込んだノードの途中にある場合、そのノード境界まで消費して修復し後続本文も独立した段落として保持する', async () => {
    const input =
      '<synced_block url="a">\n<callout>Note</callout>\n</synced_block>\n1. more\n\t```plain text\npublic abstract class Duck{\n\n}\n\t```\nafter fence text.\n';

    const output = await transformEnhancedMarkdown(input);

    // 閉じフェンス行（"\t```"）は、元文書のASTでは直後の
    // "after fence text." を巻き込んだ1つのノードとしてparseされるため、
    // 閉じフェンス行の終端で切ると呼び出し元がそのノードごと破棄して
    // 後続本文を失う。消費終端を兄弟ノードの境界まで丸めることで、
    // 巻き込まれていた本文も再parse対象に入り、コードブロックの外の
    // 独立した段落として復元される。
    expect(output).toBe(
      '> [!note]\n> Note\n\n1. more\n   ```plain text\n   public abstract class Duck{\n\n   }\n   ```\n\nafter fence text.\n',
    );
  });

  it('リスト境界をまたぐcallout分裂のtrailingが本文途中で切れても後続ノードのコードフェンスを含めて単一のcodeブロックとして修復される', async () => {
    const input =
      '- リスト項目\n  <callout>この設計では、飛ぶ振る舞いや鳴く振る舞いが継承ではなく実装に任される\n</callout>\n1. サンプル\n   ```java\npublic class Duck {\n  FlyBehavior flyBehavior;\n\n  public void performFly() {\n    flyBehavior.fly();\n  }\n}\n   ```\nAfter2';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toBe(
      '- リスト項目\n  > [!note]\n  > この設計では、飛ぶ振る舞いや鳴く振る舞いが継承ではなく実装に任される\n\n1. サンプル\n   ```java\n   public class Duck {\n     FlyBehavior flyBehavior;\n\n     public void performFly() {\n       flyBehavior.fly();\n     }\n   }\n   ```\n\nAfter2\n',
    );
  });

  it('columns内にネストしたsynced_blockを本文として展開する', async () => {
    const input =
      '<columns>\n<column>\n<synced_block url="https://example.com">Body</synced_block>\n</column>\n</columns>';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe('Body\n');
  });

  it('callout内にネストしたsynced_blockを本文として展開する', async () => {
    const input =
      '<callout>See <synced_block url="https://example.com">Body</synced_block></callout>';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      '> [!note]\n> See\n>\n> Body\n',
    );
  });

  it('table セル内のインラインコードに書かれたタグ状の文字列は元の綴りのまま出力される', async () => {
    const input =
      '<table header-row="true"><tr><td>Name</td><td>Code</td></tr><tr><td>Example</td><td>`<synced_block/>`</td></tr></table>';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      '| Name    | Code              |\n| ------- | ----------------- |\n| Example | `<synced_block/>` |\n',
    );
  });

  it('synced_block内のインラインコードに著者が書いたハイフン形のタグ状文字列は書き換えない', async () => {
    const input =
      '<synced_block url="a">before `<synced-block>` after</synced_block>';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      'before `<synced-block>` after\n',
    );
  });

  it('span の color 属性のみを Obsidian ハイライト記法へ変換する', async () => {
    const input = '<span color="orange">text</span>';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe('==text==\n');
  });

  it('span の underline="true" 属性のみを下線タグへ変換する', async () => {
    const input = '<span underline="true">text</span>';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      '<u>text</u>\n',
    );
  });

  it('span の color と underline が両方ある場合、両方を重ねて適用する', async () => {
    const input = '<span color="orange" underline="true">text</span>';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      '<u>==text==</u>\n',
    );
  });

  it('span の discussion-urls 属性のみの場合、タグだけ外し中身を保持する', async () => {
    const input = '<span discussion-urls="a,b">text</span>';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe('text\n');
  });

  it('span の color と discussion-urls が併存する場合、color 変換を適用し discussion-urls は無視する', async () => {
    const input = '<span color="orange" discussion-urls="a,b">text</span>';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe('==text==\n');
  });

  it('color/underline/discussion-urls のいずれも持たない span は変換せず元の HTML を維持する', async () => {
    const input = '<span class="foo">text</span>';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(`${input}\n`);
  });

  it('インラインコード内の span 状の文字列は変換しない', async () => {
    const input = '`<span class="foo">text</span>`';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(`${input}\n`);
  });

  it('終了タグが同一 children 配列内に見つからない span は変換せず開始タグを維持する', async () => {
    const input = 'before <span color="red">text after';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(`${input}\n`);
  });

  it('中身が空の span は何も残さない', async () => {
    const input = '<span color="red"></span>';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe('');
  });

  it('開始タグ直後（空行なし）に本文が続く span は変換せず元の HTML を維持する', async () => {
    const input = '<span color="red">\nhello\n\nworld\n\n</span>';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      '<span color="red">\nhello\n\nworld\n\n</span>\n',
    );
  });

  it('コードフェンス内の span 状の文字列は変換しない', async () => {
    const input = '```\n<span class="foo">text</span>\n```';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(`${input}\n`);
  });

  it('同一段落内に複数の span が存在する場合、それぞれ個別に正しく変換する', async () => {
    const input =
      'A <span color="red">B</span> C <span underline="true">D</span> E';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      'A ==B== C <u>D</u> E\n',
    );
  });

  it('全角読点直後の**太字**が正しくstrongとして認識される', async () => {
    const input = '限り**、実行時に変更する**ことができる';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      '限り**、実行時に変更する**ことができる\n',
    );
  });

  it('句読点の種類（。」』）が直後にある場合も正しく認識される', async () => {
    await expect(transformEnhancedMarkdown('前**。後**続')).resolves.toBe(
      '前**。後**続\n',
    );
    await expect(transformEnhancedMarkdown('前**」後**続')).resolves.toBe(
      '前**」後**続\n',
    );
    await expect(transformEnhancedMarkdown('前**』後**続')).resolves.toBe(
      '前**』後**続\n',
    );
  });

  it('開始**の直前が句読点自体の場合も正しくstrongとして認識される', async () => {
    const input = '。**、text**続く';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      '。**、text**続く\n',
    );
  });

  it('文頭にある**も正しくstrongとして認識される', async () => {
    const input = '**、text**続く';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      '**、text**続く\n',
    );
  });

  it('対をなす終了**がない**は本文としてそのまま保全される', async () => {
    const input = 'text**';
    const output = await transformEnhancedMarkdown(input);
    expect(output).toBe('text\\*\\*\n');
    expect(output).not.toContain('\u200B');
  });

  it('コードフェンス内の全角読点隣接**は変換しない', async () => {
    const input = '```\n限り**、text**続く\n```';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(`${input}\n`);
  });

  it('インラインコード内の全角読点隣接**は変換しない', async () => {
    const input = '`限り**、text**続く`';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(`${input}\n`);
  });

  it('最終出力に不可視文字が残らない', async () => {
    const input = '限り**、実行時に変更する**ことができる';
    const output = await transformEnhancedMarkdown(input);
    expect(output).not.toContain('\u200B');
  });

  it('終了**の直後に句読点が続く場合も既存の強調が壊れない（回帰）', async () => {
    const input = 'これは**太字**、です';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      'これは**太字**、です\n',
    );
  });

  it('番号付きリスト内で崩壊したコードフェンスが正しいcodeブロックとして復元される', async () => {
    const input =
      '1. text\n   ```javascript\nconsole.log(1);\nconsole.log(2);\n   ```\n';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      '1. text\n   ```javascript\n   console.log(1);\n   console.log(2);\n   ```\n',
    );
  });

  it('リスト項目内に意図的に書かれた空のコードブロックは変換されない', async () => {
    const input = '1. text\n\n   ```js\n   ```\n';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(input);
  });

  it('意図的な空コードブロックの後に他の本文・別のコードブロックが続いても誤って吸収しない', async () => {
    const input =
      '1. text\n\n   ```js\n   ```\n\nSome paragraph.\n\n```\nplain code\n```\n';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(input);
  });

  it('リスト外（トップレベル）の通常のコードフェンスは変更されない', async () => {
    const input = '```js\nconsole.log(1);\n```\n';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(input);
  });

  it('復元後のコード本文にMarkdown特殊文字がエスケープされず保持される', async () => {
    const input =
      '1. text\n   ```js\n**not bold** `inline` # heading\n   ```\n';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      '1. text\n   ```js\n   **not bold** `inline` # heading\n   ```\n',
    );
  });

  it('崩壊したコードフェンスの直後に本文が続く場合、コードを復元しつつ後続本文も保持する', async () => {
    const input =
      '1. text\n   ```js\nline1\nline2\n   ```\n\nAfter list paragraph.\n';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      '1. text\n   ```js\n   line1\n   line2\n   ```\n\nAfter list paragraph.\n',
    );
  });

  it('崩壊終了フェンス跡が後続の別リストの崩壊フェンスを巻き込み、その閉じ行が独立コードブロックの終了フェンスに見える場合、誤って中身をMarkdownとして再解釈しない', async () => {
    const input =
      '1. text\n   ```js\nline1\n   ```\n\n2. more\n   ```ts\nline2\n   ```\n';
    // 1番目のリストの崩壊終了フェンス跡は、後続の2番目のリスト全体を
    // 巻き込む（value非空）。巻き込んだ内容の最後の行（2番目のリストの
    // 本当の閉じフェンス）が、たまたま有効な終了フェンス行に見えるため、
    // hasOwnClosingFenceLineが「独立した正常なコードブロック」と判定し
    // 崩壊シグネチャの終了ノードとして扱わない（fail-closed）。1番目の
    // リストの崩壊は修復されないままになるが（既知の制約）、"line1"・
    // "2. more"・"line2"のいずれのテキストも失われず、Markdown構文
    // として誤って再解釈もされない（内容に```を含むためstringifyが
    // 自動的に4連続バッククォートのフェンスで囲む）。
    const output = await transformEnhancedMarkdown(input);
    // 仕様の核心（テキスト内容が失われないこと）をstringifyのフォーマット
    // 副産物とは独立に固定する。
    expect(output).toContain('line1');
    expect(output).toContain('2. more');
    expect(output).toContain('line2');
    expect(output).toBe(
      '1. text\n   ```js\n   ```\n\nline1\n\n````\n\n2. more\n```ts\nline2\n````\n',
    );
  });

  it('隣接する2つの崩壊リストがフェンス文字種違いで連続する場合、両方とも再帰的に修復される', async () => {
    const input =
      '1. text\n   ```js\nline1\n   ```\n\n2. more\n   ~~~ts\nline2\n   ~~~\n';
    // 1番目は```、2番目は~~~を使うため、1番目の崩壊終了フェンス跡の
    // 巻き込み範囲の最後の行（2番目の閉じフェンス~~~）はhasOwnClosingFenceLine
    // の文字種チェック（marker[0] === ownOpeningMarker.char）で一致せず、
    // 独立した正常なコードブロックとは判定されない。1番目の崩壊は正しく
    // 修復され、差し戻したtrailingがrepairBrokenCodeFencesへ再帰的に渡され、
    // 2番目の崩壊（```とは異なるフェンス文字種）も正しく修復される。
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      '1. text\n   ```js\n   line1\n   ```\n\n2) more\n   ```ts\n   line2\n   ```\n',
    );
  });

  it('巻き込んだ後続本文の末尾に閉じフェンス行が現れない場合、1番目の崩壊は修復され後続内容は失われない', async () => {
    const input =
      '1. text\n   ```js\nline1\n   ```\n\n2. more\n   ```ts\nline2\n\nAfter.\n';
    // 1番目のリストの崩壊終了フェンス跡が巻き込む範囲（2番目のリストの
    // 崩壊開始・本文・後続段落）に、閉じフェンスに見える行が一つも
    // 現れないため、hasOwnClosingFenceLineはfalseを返し、1番目の崩壊は
    // 正しく修復される。差し戻したtrailingはrepairBrokenCodeFencesへ
    // 再帰的に渡されるが、2番目のリストは閉じフェンスがないため崩壊
    // シグネチャが揃わず変換されない（"2. more"・"line2"・"After."の
    // いずれも失われない）。
    const output = await transformEnhancedMarkdown(input);
    expect(output).toContain('more');
    expect(output).toContain('line2');
    expect(output).toContain('After.');
    expect(output).toBe(
      '1. text\n   ```js\n   line1\n   ```\n\n2) more\n   ```ts\n   ```\n\nline2\n\nAfter.\n',
    );
  });

  it('リスト項目番号が2桁になりインデント幅が4スペース以上でも崩壊したコードフェンスが復元される', async () => {
    const items = Array.from(
      { length: 9 },
      (_, i) => `${i + 1}. item${i + 1}`,
    ).join('\n');
    const input = `${items}\n10. text\n    \`\`\`js\nconsole.log(1);\n\`\`\`\n`;
    const expected = `${items}\n10. text\n    \`\`\`js\n    console.log(1);\n    \`\`\`\n`;
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(expected);
  });

  it('崩壊開始の直後に続くインデントコードブロックを閉じフェンス跡と誤認せず内容を保持する', async () => {
    const input = '1. text\n   ```js\nline1\n\n    separate\n    code\n';
    // 崩壊シグネチャが揃わないため変換せず元のASTのままstringifyする
    // （安全側フォールバック）。開始フェンスは独立した空コードブロックとして
    // 出力される形になるが、"line1"・"separate"・"code"のいずれも失われない。
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      '1. text\n   ```js\n   ```\n\nline1\n\n```\nseparate\ncode\n```\n',
    );
  });

  it('崩壊開始の直後に完結した別のコードフェンスが続く場合、そのコード内容を誤ってMarkdownとして変換しない', async () => {
    const input =
      '1. text\n   ```js\nline1\n\n```\n**not bold** # not heading\n```\n';
    // 独立した完結コードブロックの終了フェンスを崩壊シグネチャの終了候補
    // として誤認識すると、その中身が生Markdown文字列として再parseされ、
    // コード内容（**not bold**等）が通常のMarkdown構文として変換されて
    // しまう（AGENTS.mdの安全不変条件「code内を変更しない」に抵触）。
    // 崩壊シグネチャとして扱わず変換をスキップする（安全側フォールバック。
    // 崩壊開始ノードが独立した空コードブロックとして出力される形式上の
    // 変化はあるが、コード内容は生のまま保持されstrongノード等へ変換
    // されない）。
    const output = await transformEnhancedMarkdown(input);
    // 仕様の核心（**not bold**がMarkdown構文として再解釈されずstrong
    // ノード等へ変換されないこと）を、remark-stringifyのフォーマット
    // 副産物とは独立に固定する。
    expect(output).toContain('**not bold** # not heading');
    expect(output).toBe(
      '1. text\n   ```js\n   ```\n\nline1\n\n```\n**not bold** # not heading\n```\n',
    );
  });

  it('崩壊開始の直後にインデントコードブロックが続き、その内容がフェンス記号で始まる場合でも内容を保持する', async () => {
    const input = '1. text\n   ```js\nline1\n\n    ```\n    secret\n';
    // 終了候補が4スペースインデントのコードブロック（フェンスでない）で
    // あり、その内容の1行目がたまたま```で始まる場合でも、終了候補として
    // 誤認識せず、著者が書いた```という文字列自体を失わない（stringifyは
    // 内容に```を含むため自動的に4連続バッククォートのフェンスで囲む）。
    const output = await transformEnhancedMarkdown(input);
    expect(output).toContain('```\nsecret');
    expect(output).toBe(
      '1. text\n   ```js\n   ```\n\nline1\n\n````\n```\nsecret\n````\n',
    );
  });

  it('本文に著者が元から書いたU+200Bは削除されずそのまま保持される', async () => {
    const zwsp = String.fromCharCode(0x200b);
    const input = `before${zwsp}after`;
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      `before${zwsp}after\n`,
    );
  });

  it('著者記述のU+200Bと太字修復で挿入されたU+200Bが混在しても、挿入分だけが除去される', async () => {
    const zwsp = String.fromCharCode(0x200b);
    const input = `前${zwsp}後 限り**、実行時に変更する**ことができる`;
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      `前${zwsp}後 限り**、実行時に変更する**ことができる\n`,
    );
  });

  it('U+200Bを含まない本文中の私用領域文字（sentinelと同じ文字）は書き換えられない', async () => {
    const privateUseChar = String.fromCharCode(0xe000);
    const input = `before${privateUseChar}after`;
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      `before${privateUseChar}after\n`,
    );
  });

  it('U+200Bと既定sentinel（U+E000）が同時に含まれる場合でも、別の私用領域文字へ退避し両方保持する', async () => {
    const zwsp = String.fromCharCode(0x200b);
    const defaultSentinel = String.fromCharCode(0xe000);
    const input = `before${zwsp}middle${defaultSentinel}after`;
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      `before${zwsp}middle${defaultSentinel}after\n`,
    );
  });

  it('タブでインデントされた開始フェンス行を持つ崩壊コードフェンスが正しく復元される', async () => {
    const input = '1. text\n\t```js\nconsole.log(1);\n```\n';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      '1. text\n   ```js\n   console.log(1);\n   ```\n',
    );
  });

  it('タブとスペースが混在するインデントの開始フェンス行でも崩壊コードフェンスが復元される', async () => {
    const input = '1. text\n \t```js\nconsole.log(1);\n```\n';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      '1. text\n   ```js\n   console.log(1);\n   ```\n',
    );
  });

  it('終了候補行がタブ1つ（4スペース相当）でインデントされている場合、実効幅が0〜3を超えるため終了候補として誤って許容されない', async () => {
    const input = '1. text\n   ```js\nline1\n\n\t```\n';
    const output = await transformEnhancedMarkdown(input);
    // 終了候補が誤って許容されると崩壊シグネチャとして修復されてしまうが、
    // タブ1つ=実効幅4はmaxIndent:3を超えるため終了候補として扱われず、
    // 安全側フォールバック（未修復のまま）になる。テキスト内容自体は
    // 失われない。
    expect(output).toContain('line1');
    expect(output).toBe(
      '1. text\n   ```js\n   ```\n\nline1\n\n````\n```\n````\n',
    );
  });

  it('開始・終了フェンスともにタブ1つ（幅4）でインデントされ、間に空行を挟み終了フェンスが孤立ノードになる場合は単一のコードブロックとして復元される', async () => {
    const input = '1. text\n\t```js\nline1\n\n\t```\n';
    const output = await transformEnhancedMarkdown(input);
    // 開始フェンスの実測インデント幅（タブ1つ=4）を上限にすることで、
    // 開始・終了とも同じ幅4の終了候補が正当な閉じ候補として許容される。
    expect(output).toContain('```js');
    expect(output).toContain('line1');
    expect(output).not.toContain('\\`\\`\\`');
    expect(output.match(/```/gu)?.length).toBe(2);
  });

  it('実Notion API生Markdown（callout直後・空行なしで続くリスト内のタブインデントコードフェンスを含む複合ケース）でコード本文が失われず保持される', async () => {
    const input =
      '<callout icon="\u{1F4A1}" color="gray_bg">\n\tこの設計では、飛ぶ振る舞いや鳴く振る舞いがDuckのサブクラス内に隠蔽されなくなるので、別の型のオブジェクトが振る舞いを再利用できます。\n\tまた既存の振る舞いクラスを変更したり、飛ぶ振る舞いをしようするDuckのサブクラスに触れたりすることなく、新しい振る舞いを追加できます。\n\tそのため継承に伴うすべての負担を負うことなく、「再利用」のメリットを享受できます\n</callout>\nDuckもインターフェイスにすべき？→すべきではない。子クラスの共通のプロパティと子で挙動をを変えないメソッドを実装すればメリットを享受できる。\n## カモの振る舞いを統合する\n<span underline="true">重要なのは</span>カモがDuckクラスで定義された鳴くためのメソッドや飛ぶためのメソッドを使用する代わりに、鳴く振る舞いや飛ぶ振る舞いを<span underline="true">委譲(デリゲート)するようになること</span>。\n1. DuckクラスにFlyBehavior型とQuackBehavior型の2つのインスタンス変数を追加する。\n\t1. カモオブジェクト実行時に、これらの変数に特定の振る舞いを代入します。\n2. Duckクラスのfly()とquack()を、performFly()とperformQuack()に置き換える。\n\t```plain text\npublic abstract class Duck{\n  QuackBehabior quackBehavior;\n  \n  public void performQuack(){\n    quackBehavior.quack(); // 参照するオブジェクトに委譲する\n  }\n}\n\t```\n大切なのはそのオブジェクトがquack()の実行方法をしっているということだけ。\n## 振る舞いを動的に設定する';
    const output = await transformEnhancedMarkdown(input);
    // このケースは、コード本文中の空白のみの行（"  \n"）がcalloutタグの
    // HTML block（CommonMark type7、終端条件が空行）の終端条件を満たして
    // しまい、callout直後から空行なしで続くリスト・コードフェンスまでが
    // 巨大な1つのHTMLブロックに吸収される、タブインデント修正とは別の
    // 既存の残存課題（design.md記録済み）を伴う。単一コードブロックへの
    // 復元はこのケースでは成立しないが、コード本文の内容自体は失われず
    // 保持される（fail-closed）ことを確認する。
    expect(output).toContain('QuackBehabior quackBehavior');
    expect(output).toContain('performQuack(){');
    expect(output).toContain('quackBehavior.quack();');
    expect(output).toContain('参照するオブジェクトに委譲する');
    expect(output).toContain(
      '大切なのはそのオブジェクトがquack()の実行方法をしっているということだけ。',
    );
    expect(output).toContain('振る舞いを動的に設定する');
  });

  it('空行を挟んで開始タグ・終了タグが別ノードに分裂した callout が正しく変換される', async () => {
    const input =
      '例)text\n<callout icon="💡" color="gray_bg">\nbody line1\nbody line2\n\n</callout>\n次の段落\n';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      '例)text\n\n> [!note]\n> body line1\n> body line2\n\n次の段落\n',
    );
  });

  it('分裂したcalloutの終了ノードが後続本文を巻き込む場合、その本文が失われず独立したブロックとして復元される', async () => {
    const input =
      '例)text\n<callout icon="💡" color="gray_bg">\nbody\n\n</callout>\nDuckもインターフェイスにすべき？\n';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      '例)text\n\n> [!note]\n> body\n\nDuckもインターフェイスにすべき？\n',
    );
  });

  it('開始callout段落にtext以外の型が混ざる場合は結合せず元のHTMLノードのまま出力する', async () => {
    const input = '例)text\n<callout icon="💡">\n**bold**\n\n</callout>\n次\n';
    const output = await transformEnhancedMarkdown(input);
    expect(output).toContain('<callout');
    expect(output).toContain('</callout>');
  });

  it('分裂したcalloutが巻き込んだ後続本文にさらにネストした崩壊コードフェンスがあっても、誤ったoffsetでsourceTextをスライスせず安全側フォールバックする', async () => {
    const input =
      '例)text\n<callout icon="💡">\nbody\n\n</callout>\n1. more\n\t```js\nconsole.log(1);\n```\n';
    const output = await transformEnhancedMarkdown(input);
    // trailing fragment内のネストした崩壊コードフェンスは、位置情報が
    // trailing文字列基準のまま元のsourceTextに対して誤ってスライスされる
    // ことがない（stripPositionsDeepでposition削除→offset未定義→安全側
    // フォールバック）。誤った内容に化けず、著者が書いた内容が失われない
    // ことを確認する。
    expect(output).toContain('console.log(1);');
    expect(output).toContain('> [!note]');
    expect(output).toContain('> body');
  });

  it('分裂したcalloutが巻き込んだ後続本文内の崩壊コードフェンスが正しく修復される', async () => {
    const input =
      '例)text\n<callout icon="💡">\nbody\n\n</callout>\n1. text\n   ```javascript\nconsole.log(1);\nconsole.log(2);\n   ```\n';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      '例)text\n\n> [!note]\n> body\n\n1. text\n   ```javascript\n   console.log(1);\n   console.log(2);\n   ```\n',
    );
  });

  it('開始calloutの直後の兄弟がhtml型でない場合は結合せず元のHTMLノードのまま出力する', async () => {
    const input =
      '例)text\n<callout icon="💡">\nbody\n\nnot html node\n\n</callout>\n';
    const output = await transformEnhancedMarkdown(input);
    expect(output).toContain('<callout');
  });

  it('リスト境界をまたぐcallout分裂（開始タグがリスト最後の項目内にネストし終了タグがリスト直後の兄弟に出現する場合）が正しく結合される', async () => {
    const input =
      '- item one\n- item two\n  <callout icon="💡">\n  本文\n</callout>\n続きのテキスト\n';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      '- item one\n- item two\n  > [!note]\n  > 本文\n\n続きのテキスト\n',
    );
  });

  it('リスト項目の本文に続くcallout開始タグだけを除去し、本文・callout・後続本文を順に一度ずつ保持する', async () => {
    const input =
      '- 先行項目\n- 保持する本文\n  <callout icon="💡">\n  callout本文\n</callout>\ncallout後続\n';

    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      '- 先行項目\n- 保持する本文\n  > [!note]\n  > callout本文\n\ncallout後続\n',
    );
  });

  it('開始タグだけを持つ末尾のリスト項目を除去し、先行項目・table・後続本文を順に一度ずつ保持する', async () => {
    const input =
      '- 保持する項目\n- <table>\n  <colgroup>\n  <col>\n  </colgroup>\n<tr>\n<td>A</td>\n<td>B</td>\n</tr>\n</table>\ntable後続\n';

    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      '- 保持する項目\n\n|   |   |\n| - | - |\n| A | B |\n\ntable後続\n',
    );
  });

  it('callout開始タグだけのリストは残さず、calloutと後続本文を順に一度ずつ保持する', async () => {
    const input =
      '- <callout icon="💡">\n  callout本文\n</callout>\ncallout後続\n';

    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      '> [!note]\n> callout本文\n\ncallout後続\n',
    );
  });

  it('table開始タグだけのリストは残さず、tableと後続本文を順に一度ずつ保持する', async () => {
    const input =
      '- <table>\n  <colgroup>\n  <col>\n  </colgroup>\n<tr>\n<td>A</td>\n<td>B</td>\n</tr>\n</table>\ntable後続\n';

    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      '|   |   |\n| - | - |\n| A | B |\n\ntable後続\n',
    );
  });

  it('箇条書きリスト内で崩壊したコードフェンスも、番号付きリストと同様に復元される', async () => {
    // 崩壊が起きる構造条件（インデント不足の行がリストを終了させるため、
    // 最後のlistItemの末尾でのみ起こる）はリストの種別に依らない。
    const input =
      '- Exclude\n\t- 説明\n\t```typescript\ntype A = number\ntype B = string\n\t```\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toContain('type A = number\n  type B = string');
    expect(output).not.toContain('\\`\\`\\`');
  });

  it('callout本文のコードフェンスが空行を含む場合も、calloutとコードの両方を復元する', async () => {
    // HTMLブロックの吸収は空行で終わる。コード本文に空行があると、そこで
    // calloutのノードが切れ、残りのコードと閉じタグが別ノードへ落ちる。
    const input =
      '<callout icon="i">\n\t本文\n\t```ruby\nclass A\n\nend\n\t```\n</callout>\n後続\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).not.toContain('<callout');
    expect(output).not.toContain('\\`\\`\\`');
    expect(output).toContain('> [!note]');
    expect(output).toContain('後続');
  });

  it('callout本文のコードフェンス内の#で始まる行を、見出しに変えず保持する', async () => {
    const input =
      '<callout icon="i">\n\t本文\n\t```ruby\nclass A\n\n# コメント\nend\n\t```\n</callout>\n後続\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).not.toMatch(/^#+ コメント/mu);
    expect(output).toContain('# コメント');
  });

  it('入れ子リスト項目の直後に置かれたcalloutを、間に挟まる本文ごと結合して変換する', async () => {
    // 入れ子リストでは開始タグが内側listの中に閉じ込められ、callout本文が
    // 内側listの次の兄弟として別ノードへ分かれる。開始タグの直後の兄弟だけを
    // 見ると閉じタグに届かない。
    const input =
      '- 親\n\t- 子\n<callout icon="\u{1F4A1}">\n\t中身\n</callout>\n後続\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).not.toContain('<callout');
    expect(output).toContain('> [!note]');
    expect(output).toContain('中身');
    expect(output).toContain('後続');
  });

  it('入れ子リストの遅延継続行の直後に置かれたcalloutを変換する', async () => {
    const input =
      '- 親\n\t- 子\n地の文\n<callout icon="\u{1F4A1}">\n\t中身\n</callout>\n後続\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).not.toContain('<callout');
    expect(output).toContain('> [!note]');
    expect(output).toContain('中身');
    expect(output).toContain('後続');
  });

  it('閉じタグが後続リストの末尾項目に吸収されたcalloutを、間に挟まる本文ごと結合して変換する', async () => {
    // 本文の末尾が番号付きリストだと、閉じタグはそのリストの最後の項目へ
    // 吸収され、開始タグのある内側listとは別のサブツリーに落ちる。開始側と
    // 同じ深さの探索を閉じ側にも行わないと閉じタグへ到達できない。
    const input =
      '- 親\n\t- 子\n<callout icon="\u{1F4A1}">\n\t本文\n\t1. 一\n\t2. 二\n</callout>\n後続\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).not.toContain('<callout');
    expect(output).toContain('> [!note]');
    expect(output).toContain('> 本文');
    expect(output).toContain('一');
    expect(output).toContain('二');
    expect(output).toContain('後続');
  });

  it('リスト項目内で開いたtableの残りが後続の兄弟へ落ちても表として変換される', async () => {
    // 字下げされた開始タグと`<colgroup>`はlistItemの中に、字下げのない`<tr>`
    // 以降はlistの外へ分かれる。両者を元文書から繋ぎ直さないと表にならない。
    const input =
      '- 項目\n\t- 子\n\t<table>\n\t<colgroup>\n\t<col>\n\t</colgroup>\n<tr>\n<td>A</td>\n<td>B</td>\n</tr>\n</table>\n後続\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).not.toContain('<table');
    expect(output).toContain('| A');
    expect(output).toContain('B |');
    expect(output).toContain('- 項目');
    expect(output).toContain('後続');
  });

  it('閉じタグが後続リストの末尾項目に吸収されたsynced_blockも結合して展開する', async () => {
    // 閉じ側の探索はcalloutとsynced_block系で共有している。
    const input =
      '- 親\n\t- 子\n<synced_block url="https://example.com/a">\n\t本文\n\t1. 一\n</synced_block>\n後続\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).not.toContain('<synced_block');
    expect(output).toContain('本文');
    expect(output).toContain('一');
    expect(output).toContain('後続');
  });

  it('tableの閉じタグ直後に吸収されたコードフェンスが空行で切れてもコードブロックとして修復される', async () => {
    // HTMLブロックtype 6は空行まで後続行を吸収する。tableの閉じタグ直後に置かれた
    // コードフェンスは本文の空行でノードが切れ、閉じフェンスが後続の兄弟へ落ちる。
    const input =
      '<table>\n<tr>\n<td>A</td>\n</tr>\n</table>\n- 項目\n\t- 子\n\t```sql\nselect 1;\n\nselect 2;\n\t```\n- 次の項目\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).not.toContain('\\`\\`\\`');
    expect(output).toContain('```sql');
    expect(output).toContain('select 1;');
    expect(output).toContain('select 2;');
    expect(output).toContain('次の項目');
  });

  it('対応する閉じフェンスが元文書に無い場合は修復せず、崩壊したままの出力を保つ', async () => {
    // 保護範囲は「未終端の開始フェンス」と「元文書側の対応する閉じフェンス」の
    // 両方が揃って初めて確定する。閉じフェンスが無ければ修復しない（誤修復は
    // fail-closedより悪い）。本文は地の文として残るので失われない。
    const input =
      '<table>\n<tr>\n<td>A</td>\n</tr>\n</table>\n- 項目\n\t- 子\n\t```sql\nselect 1;\n\nselect 2;\n- 次の項目\n';

    const output = await transformEnhancedMarkdown(input);

    // 修復された場合は開始フェンスの直後に本文が続く。その形になっていないことを
    // 見る（出力全体を固定するとremarkのstringify仕様に依存し、依存更新で
    // 仕様と無関係に落ちる）。
    expect(output).not.toMatch(/```sql\n\s*select 1;/u);
    expect(output).toContain('select 1;');
    expect(output).toContain('select 2;');
    expect(output).toContain('次の項目');
  });

  it('段落へ吸収されたcolumnsの後続に落ちたコードフェンスが空行で切れてもコードブロックとして修復される', async () => {
    // type 7の`<columns>`は直前の段落を中断できず段落へ吸収される。字下げのない
    // `<tr>`がtype 6として段落を中断し、後続をまとめて吸収する。そのノードの末尾に
    // あるコードフェンスは本文の空行で切れ、閉じフェンスは後続の兄弟へ落ちる。
    const input =
      '導入の段落\n<columns>\n\t<column ratio="50">\n\t\t<table>\n<tr>\n<td>A</td>\n</tr>\n</table>\n\t</column>\n</columns>\n- 項目\n\t- 子\n\t```sql\nselect 1;\n\nselect 2;\n\t```\n- 次の項目\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).not.toContain('\\`\\`\\`');
    expect(output).toContain('```sql');
    expect(output).toContain('select 1;');
    expect(output).toContain('select 2;');
    expect(output).toContain('導入の段落');
    // 閉じフェンスより後ろの本文は、消費済みの兄弟として二重に出力されない
    expect(output.split('次の項目')).toHaveLength(2);
  });

  it('段落へ吸収されたcolumnsの後続本文は、フェンス拡張が不要でも一度だけ出力される', async () => {
    const input =
      '導入の段落\n<columns>\n\t<column ratio="50">\n\t\t<table>\n<tr>\n<td>A</td>\n</tr>\n</table>\n\t</column>\n</columns>\n巻き込まれた本文\n\n独立した段落\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toContain('導入の段落');
    expect(output.split('巻き込まれた本文')).toHaveLength(2);
    expect(output.split('独立した段落')).toHaveLength(2);
  });

  it('閉じタグと同じ行に本文が続く分裂tableは繋ぎ直さずHTMLのまま保持する', async () => {
    // 閉じタグの後ろが改行でない場合、どこまでが表でどこからが地の文かを
    // 元文書から証明できない。既存のtable変換と同じく変換しない。
    const input =
      '- 項目\n\t- 子\n\t<table>\n\t<colgroup>\n\t<col>\n\t</colgroup>\n<tr>\n<td>A</td>\n<td>B</td>\n</tr>\n</table>同じ行の続き\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toContain('<table>');
    expect(output).toContain('同じ行の続き');
  });

  it('リスト境界をまたぐcallout分裂が巻き込んだ後続本文内の崩壊コードフェンスが正しく修復される', async () => {
    const input =
      '- item one\n  <callout icon="💡">\n  本文\n</callout>\n1. text\n   ```javascript\nconsole.log(1);\nconsole.log(2);\n   ```\n';
    const output = await transformEnhancedMarkdown(input);
    expect(output).toContain('> [!note]');
    expect(output).toContain('> 本文');
    expect(output).toContain('console.log(1);');
    expect(output).toContain('console.log(2);');
    expect(output).not.toContain('\\`\\`\\`');
  });

  it('タブ開始・終了インデント、plain textのinfo string、終了フェンスがparagraph途中に吸収、直後に空行なしの本文、続いて見出しという実データ相当のケースが正しく修復される', async () => {
    const input =
      '1. text\n\t1. nested\n2. more\n\t```plain text\npublic abstract class Duck{\n  // **not bold** `inline code` <b>html</b>\n}\n\t```\nafter fence with **bold** and `code` and [link](http://example.com).\n## Next heading\n';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      '1. text\n   1. nested\n2. more\n   ```plain text\n   public abstract class Duck{\n     // **not bold** `inline code` <b>html</b>\n   }\n   ```\n\nafter fence with **bold** and `code` and [link](http://example.com).\n\n## Next heading\n',
    );
  });

  it('終了候補がparagraph最終行にある従来ケース（後続本文なし）も引き続き成功する', async () => {
    const input =
      '1. text\n\t1. nested\n2. more\n\t```plain text\npublic abstract class Duck{\n}\n\t```\n';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      '1. text\n   1. nested\n2. more\n   ```plain text\n   public abstract class Duck{\n   }\n   ```\n',
    );
  });

  it('marker長不足（終了側のマーカー長が開始側未満）は修復しない', async () => {
    const input = '1. text\n\t````plain text\nline1\n\t```\nafter\n';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      '1. text\n   ```plain text\n   ```\n\nline1\n\\`\\`\\`\nafter\n',
    );
  });

  it('indentation実効幅不一致（開始タブ4幅・終了スペース+タブ5幅）は修復しない', async () => {
    const input = '1. text\n\t```plain text\nline1\n \t```\nafter\n';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      '1. text\n   ```plain text\n   ```\n\nline1\n\\`\\`\\`\nafter\n',
    );
  });

  it('indentation実効幅が一致すればraw文字列（タブ・スペース構成）が異なっても修復される（開始タブ4幅・終了スペース4幅）', async () => {
    const input =
      '1. text\n\t```plain text\npublic abstract class Duck{\n}\n    ```\nafter fence text.\n';
    const output = await transformEnhancedMarkdown(input);
    expect(output).toContain('```plain text');
    expect(output).toContain('public abstract class Duck{');
    expect(output).toContain('after fence text.');
    expect(output).not.toContain('\\`\\`\\`');
  });

  it('paragraph内に終了フェンス候補が複数見つかる場合はどれが本当の終端か判別できず修復しない', async () => {
    const input = '1. text\n\t```plain text\nline1\n\t```\nmid\n\t```\nafter\n';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      '1. text\n   ```plain text\n   ```\n\nline1\n`\nmid\n\t`\nafter\n',
    );
  });

  it('marker行に後方本文が同一行で混在する場合（行全体がフェンスのみでない）は修復しない', async () => {
    const input =
      '1. text\n\t```plain text\nline1\n\t``` trailing text\nafter\n';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      '1. text\n   ```plain text\n   ```\n\nline1\n\\`\\`\\` trailing text\nafter\n',
    );
  });

  it('崩壊開始シグネチャ（ordered listの末尾がlang付き空code）がない通常paragraphは変更しない', async () => {
    const input = '普通の段落。\n\t```\nこれは崩壊開始ではない。\n';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      '普通の段落。\n\\`\\`\\`\nこれは崩壊開始ではない。\n',
    );
  });

  it('CRLFの崩壊コードフェンスでも本文・後続本文を失わない', async () => {
    const input =
      '1. text\r\n\t```plain text\r\npublic class X{\r\n  int a;\r\n}\r\n\t```\r\nafter fence text.\r\n';
    const output = await transformEnhancedMarkdown(input);
    expect(output).toContain('public class X{');
    expect(output).toContain('int a;');
    expect(output).toContain('after fence text.');
  });

  it('崩壊code本文内の既知underscoreタグ（synced_block/table_of_contents）はpre-parse正規化でリネームされない', async () => {
    const input =
      '1. text\n\t```plain text\n<synced_block>\n<table_of_contents/>\n\t```\nafter\n';
    const output = await transformEnhancedMarkdown(input);
    expect(output).toContain('<synced_block>');
    expect(output).toContain('<table_of_contents/>');
    expect(output).not.toContain('<synced-block>');
    expect(output).not.toContain('<table-of-contents/>');
  });

  it('崩壊code本文内に元からハイフン表記の文字列があっても逆変換されずそのまま保持される', async () => {
    const input =
      '1. text\n\t```plain text\nline before\n<synced-block>\n<table-of-contents/>\n\t```\nafter\n';
    const output = await transformEnhancedMarkdown(input);
    expect(output).toContain('<synced-block>');
    expect(output).toContain('<table-of-contents/>');
  });

  it('崩壊code本文内の太字flanking補正対象文字列がU+200B挿入されず元入力の文字列のまま保持される', async () => {
    const input =
      '1. text\n\t```plain text\n限り**、実行時に変更する**こと\n\t```\nafter\n';
    const output = await transformEnhancedMarkdown(input);
    expect(output).toContain('限り**、実行時に変更する**こと');
  });

  it('崩壊codeより前の通常本文にflanking補正がありoffsetがずれても崩壊code本文の境界が正しく特定される', async () => {
    const input =
      '限り**、直前の補正**あり\n\n1. text\n\t```plain text\npublic class X{}\n\t```\nafter\n';
    const output = await transformEnhancedMarkdown(input);
    expect(output).toContain('public class X{}');
  });

  it('崩壊codeより前に複数の太字flanking補正挿入箇所があっても累積offsetのずれを正しく吸収する', async () => {
    const input =
      '限り**、1つ目**あり 限り**、2つ目**あり\n\n1. a\n\t```plain text\npublic class A{}\n\t```\nmid\n\n1. b\n\t```plain text\npublic class B{}\n\t```\nafter\n';
    const output = await transformEnhancedMarkdown(input);
    expect(output).toContain('public class A{}');
    expect(output).toContain('public class B{}');
  });

  it('同一文書に複数の崩壊code rangeがあっても両方とも正しく修復される', async () => {
    const input =
      '1. text\n\t```plain text\npublic class A{}\n\t```\nmiddle\n\n1. text2\n\t```plain text\npublic class B{}\n\t```\nafter\n';
    const output = await transformEnhancedMarkdown(input);
    expect(output).toContain('public class A{}');
    expect(output).toContain('public class B{}');
    expect(output).toContain('middle');
    expect(output).toContain('after');
  });

  it('U+200BとU+E000〜U+E00Fの全16sentinel候補を同時に含む場合、全候補衝突によりsentinel退避を諦めても著者記述のU+200Bと全候補文字が失われず保持される', async () => {
    const zwsp = String.fromCharCode(0x200b);
    const allSentinels = Array.from({ length: 16 }, (_, i) =>
      String.fromCharCode(0xe000 + i),
    ).join('');
    const input = `before${zwsp}${allSentinels}after`;
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      `before${zwsp}${allSentinels}after\n`,
    );
  });

  it('synced_block内に崩壊コードフェンスがあっても、fragment化された別sourceText基準のため修復されないが文字列は失われず、code内容がstrong等として誤って再解釈されない', async () => {
    const input =
      '<synced_block url="x">\n1. text\n\t```plain text\npublic class X{ **not real bold** }\n\t```\nafter\n</synced_block>\n';
    const output = await transformEnhancedMarkdown(input);
    expect(output).toContain('public class X{');
    expect(output).toContain('**not real bold**');
    expect(output).toContain('after');
  });

  it('閉じタグ直後に空行がないcalloutは、CommonMarkのHTMLブロック(type 7)吸収により後続の見出しが巻き込まれても内容を失わず、見出しとして保持する', async () => {
    const input = '<callout icon="💡">\nbody\n</callout>\n## Next\nmore\n';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      '> [!note]\n> body\n\n## Next\n\nmore\n',
    );
  });

  it('閉じタグ直後に空行がなく後続にリストが続くcalloutは、リストを見出し同様に独立したブロックとして保持する', async () => {
    const input =
      '<callout icon="💡">\nbody\n</callout>\n- item one\n- item two\n';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      '> [!note]\n> body\n\n- item one\n- item two\n',
    );
  });

  it('閉じタグ直後に空行がなく後続に別のcalloutが続く場合、両方とも正しく展開され取り違えない', async () => {
    const input =
      '<callout icon="💡">\nfirst\n</callout>\n<callout icon="💡">\nsecond\n</callout>\n';
    await expect(transformEnhancedMarkdown(input)).resolves.toBe(
      '> [!note]\n> first\n\n> [!note]\n> second\n',
    );
  });

  // 以下は、CommonMarkのHTMLブロック(type 6)である<table>が、次の空行まで
  // 後続行を吸収してしまう形。吸収された内容が同じhtmlノードへ入るため、
  // tableMarkdownのstrict判定（</table>の後ろに文字が残らないこと）が成立せず
  // テーブルが変換されない。既知タグの閉じタグ位置で本体とtrailingを分離し、
  // 本体だけをstrict parserへ渡す。分離してよいのは、このツール自身が意味を
  // 理解して変換する既知タグに限る（著者記述のHTMLは対象外）。
  const tableRows =
    '<tr>\n<td>ドメイン</td>\n<td>必要な行動</td>\n</tr>\n' +
    '<tr>\n<td>明確系</td>\n<td>ベストプラクティスを適用する</td>\n</tr>\n';
  const tableHtml = `<table header-row="true">\n${tableRows}</table>\n`;
  const expectedTable =
    '| ドメイン | 必要な行動          |\n' +
    '| ---- | -------------- |\n' +
    '| 明確系  | ベストプラクティスを適用する |\n';

  it('</table>の直後に空行がある場合は、これまでどおりMarkdownテーブルへ変換される', async () => {
    const output = await transformEnhancedMarkdown(`${tableHtml}\n次の段落\n`);

    expect(output).toBe(`${expectedTable}\n次の段落\n`);
  });

  it('</table>の直後に空行がなく段落が続く場合も、テーブルを変換し段落を保持する', async () => {
    const output = await transformEnhancedMarkdown(`${tableHtml}次の段落\n`);

    expect(output).not.toContain('<table');
    expect(output).toContain('| ドメイン | 必要な行動          |');
    expect(output).toContain('次の段落');
  });

  it('</table>の直後に空行がなく見出しが続く場合、テーブルを変換し見出しとして保持する', async () => {
    const output = await transformEnhancedMarkdown(
      `${tableHtml}## 次の見出し\n`,
    );

    expect(output).not.toContain('<table');
    expect(output).toContain('| ドメイン | 必要な行動          |');
    expect(output).toContain('## 次の見出し');
  });

  it('</table>の直後に空行がなくcalloutが続く場合、テーブルとcalloutの両方が変換される', async () => {
    const output = await transformEnhancedMarkdown(
      `${tableHtml}<callout icon="💡">\n注記\n</callout>\n`,
    );

    expect(output).not.toContain('<table');
    expect(output).not.toContain('<callout');
    expect(output).toContain('| ドメイン | 必要な行動          |');
    expect(output).toContain('> [!note]\n> 注記');
  });

  it('</table>の直後に空行がなくsynced_blockが続く場合、テーブル変換後にsynced_blockも展開される', async () => {
    const output = await transformEnhancedMarkdown(
      `${tableHtml}<synced_block url="https://example.invalid/block">\n共有本文\n</synced_block>\n`,
    );

    expect(output).not.toContain('<table');
    expect(output).not.toContain('<synced_block');
    expect(output).toContain('| ドメイン | 必要な行動          |');
    expect(output).toContain('共有本文');
  });

  it('trailingにコードフェンスが含まれる場合、コード本文を1バイトも変更しない', async () => {
    const output = await transformEnhancedMarkdown(
      `${tableHtml}説明の段落\n\n` +
        '```ts\n' +
        'const a = { b: "**強調ではない**", c: "<synced_block>" };\n' +
        '```\n',
    );

    expect(output).toContain('| ドメイン | 必要な行動          |');
    expect(output).toContain(
      '```ts\nconst a = { b: "**強調ではない**", c: "<synced_block>" };\n```',
    );
  });

  it('trailingが長大でも、テーブル本体だけを切り離し後続本文を1行も失わない', async () => {
    const trailingLines = Array.from(
      { length: 60 },
      (_, index) => `- 項目${index + 1}`,
    );
    const output = await transformEnhancedMarkdown(
      `${tableHtml}## 長い後続\n${trailingLines.join('\n')}\n`,
    );

    expect(output).toContain('| ドメイン | 必要な行動          |');
    expect(output).toContain('## 長い後続');
    for (const line of trailingLines) expect(output).toContain(line);
  });

  it('切り出したtable本体をstrict parserが拒否する場合は、trailingも分離せずHTML全体を保持する', async () => {
    // colspanはstrict parserが拒否する。本体を変換できないのにtrailingだけ
    // 分離すると、本文の二重出力や欠落を招く経路ができるため、分離自体を行わない。
    const input =
      '<table header-row="true">\n' +
      '<tr>\n<td colspan="2">結合セル</td>\n</tr>\n' +
      '</table>\n' +
      '次の段落\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toContain('<table header-row="true">');
    expect(output).toContain('<td colspan="2">結合セル</td>');
    expect(output).toContain('次の段落');
    expect(output).not.toContain('| 結合セル |');
  });

  it('</table>と同じ行に文字が続く場合は分離せずHTML全体を保持する', async () => {
    // Notion Markdown APIの実測（6ページ・58件）では</table>は必ず行単独で
    // 出力される。同一行に続く形は正当性を確認できていないためfail-closedにする。
    const input =
      '<table header-row="true">\n<tr>\n<td>ドメイン</td>\n</tr>\n</table>次の段落\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toContain('<table header-row="true">');
    expect(output).toContain('次の段落');
    expect(output).not.toContain('| ドメイン |');
  });

  it('入れ子のtableで閉じタグの対応を一意に決められない場合は分離せずHTML全体を保持する', async () => {
    const input =
      '<table header-row="true">\n' +
      '<tr>\n<td>外側</td>\n</tr>\n' +
      '<table>\n<tr>\n<td>内側</td>\n</tr>\n</table>\n' +
      '</table>\n' +
      '次の段落\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toContain('<table header-row="true">');
    expect(output).toContain('<td>内側</td>');
    expect(output).toContain('次の段落');
    expect(output).not.toContain('| 外側 |');
  });

  it('著者が書いた未知のHTMLブロックは、同じ形でも新しい分離機構の対象にならない', async () => {
    // allowlistに無いタグは従来どおり。閉じタグで勝手に分割すると
    // 「未知は保持」という方針を崩す。
    const input =
      '<details>\n<summary>詳細</summary>\n本文\n</details>\n次の段落\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toContain('<details>');
    expect(output).toContain('<summary>詳細</summary>');
    expect(output).toContain('次の段落');
  });

  // columnsも、このツール自身が意味を理解して変換する既知Notion block tagである。
  // trailing分離を持たないままだと、閉じタグ以降が黙って捨てられ（安全不変条件8
  // 違反）、さらに同じhtmlノードに続くtableの変換連鎖もそこで止まる。
  const columnsHtml =
    '<columns>\n<column>\n本文左\n</column>\n<column>\n本文右\n</column>\n</columns>\n';

  it.each([
    {
      name: 'リスト境界をまたぐcallout',
      input:
        '- item one\n- item two\n  <callout icon="💡">\n  本文\n</callout>\nリスト境界後続\n',
      trailing: 'リスト境界後続',
      sourceTag: '<callout',
    },
    {
      name: '段落へ吸収されたcallout',
      input: '導入\n<callout icon="💡">\n本文\n\n</callout>\n段落境界後続\n',
      trailing: '段落境界後続',
      sourceTag: '<callout',
    },
    {
      name: 'listItem内で開いたtable',
      input:
        '- 項目\n\t- 子\n\t<table>\n\t<colgroup>\n\t<col>\n\t</colgroup>\n<tr>\n<td>A</td>\n<td>B</td>\n</tr>\n</table>\n表境界後続\n',
      trailing: '表境界後続',
      sourceTag: '<table',
    },
    {
      name: '段落へ吸収されたcolumns',
      input: `導入\n${columnsHtml}段落吸収後続\n\n段落吸収独立\n`,
      trailing: '段落吸収後続',
      sourceTag: '<columns',
    },
    {
      name: 'リストへ吸収された閉じタグを持つcallout（コードフェンス内包）',
      input:
        '<callout icon="i">\n\t本文\n\t```ruby\nclass A\n\nend\n\t```\n</callout>\n再結合後続\n',
      trailing: '再結合後続',
      sourceTag: '<callout',
    },
    {
      name: '単独のcolumns直後に後続本文',
      input: `${columnsHtml}columns後続\n`,
      trailing: 'columns後続',
      sourceTag: '<columns',
    },
    {
      name: '単独のtable直後に後続本文',
      input: `${tableHtml}table後続\n`,
      trailing: 'table後続',
      sourceTag: '<table',
    },
    {
      name: '単独のsynced_block直後に後続本文',
      input:
        '<synced_block url="https://example.invalid/block">\n共有本文\n</synced_block>\nsynced後続\n',
      trailing: 'synced後続',
      sourceTag: '<synced_block',
    },
  ])(
    '$name: 構文上の分裂や吸収を経ても後続本文を一度だけ保持する',
    async ({ input, trailing, sourceTag }) => {
      const output = await transformEnhancedMarkdown(input);

      expect(output).not.toContain(sourceTag);
      expect(output.split(trailing)).toHaveLength(2);
    },
  );

  it('</columns>の直後に空行がない場合も、閉じタグ以降の本文を捨てずに保持する', async () => {
    const output = await transformEnhancedMarkdown(
      `${columnsHtml}後続の段落\n`,
    );

    expect(output).not.toContain('<columns');
    expect(output).toContain('本文左');
    expect(output).toContain('本文右');
    expect(output).toContain('後続の段落');
  });

  it('</columns>の直後に空行がなくtableが続く場合、columnsとtableの両方が変換される', async () => {
    const output = await transformEnhancedMarkdown(
      `${columnsHtml}${tableHtml}`,
    );

    expect(output).not.toContain('<columns');
    expect(output).not.toContain('<table');
    expect(output).toContain('本文左');
    expect(output).toContain('| ドメイン | 必要な行動          |');
  });

  it('tableの連鎖の途中にcolumnsが挟まっても、後続のtableまで変換が続く', async () => {
    const output = await transformEnhancedMarkdown(
      `${tableHtml}${columnsHtml}${tableHtml}`,
    );

    expect(output).not.toContain('<columns');
    expect(output).not.toContain('<table');
    expect(output.match(/^\| ドメイン/gmu)?.length).toBe(2);
    expect(output).toContain('本文左');
  });

  it('直前に空行が無く段落へ吸収されたcolumnsも変換し、前後の本文を保持する', async () => {
    // columnsはCommonMarkのHTMLブロックtype 7に当たり段落を中断できないため、
    // 直前に空行が無いとhtmlノードにならず段落へ吸収される。段落から生のoffsetで
    // 切り出すことで、この形でも変換できる。
    const output = await transformEnhancedMarkdown(
      `社員テーブル\n${columnsHtml}部署テーブル\n`,
    );

    expect(output).not.toContain('<columns');
    expect(output).toContain('社員テーブル');
    expect(output).toContain('本文左');
    expect(output).toContain('本文右');
    expect(output).toContain('部署テーブル');
  });

  it('対応する</columns>が無い場合は分離せずHTML全体を保持する', async () => {
    const input = '<columns>\n<column>\n本文左\n</column>\n後続の段落\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toContain('<columns>');
    expect(output).toContain('本文左');
    expect(output).toContain('後続の段落');
  });

  it('</columns>と同じ行に文字が続く場合は分離せずHTML全体を保持する', async () => {
    const input =
      '<columns>\n<column>\n本文左\n</column>\n</columns>後続の段落\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toContain('<columns>');
    expect(output).toContain('後続の段落');
  });

  it('実Vault由来の形（tableの直後に空行なしで見出し・リスト・calloutが続く）を完全な出力で固定する', async () => {
    const input =
      `${tableHtml}` +
      '## クネビンフレームワークと複雑性\n' +
      '- 専門家に相談できるのであれば、それは煩雑系である\n' +
      '簡潔に定義するならDRY原則への違反。\n' +
      '<callout icon="💡" color="gray_bg">\n' +
      '\t重複なく表現されていなければならない\n' +
      '</callout>\n' +
      '結合強度の尺度で高い理由は2つ\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toBe(
      `${expectedTable}` +
        '\n' +
        '## クネビンフレームワークと複雑性\n' +
        '\n' +
        '- 専門家に相談できるのであれば、それは煩雑系である\n' +
        '  簡潔に定義するならDRY原則への違反。\n' +
        '\n' +
        '> [!note]\n' +
        '> 重複なく表現されていなければならない\n' +
        '\n' +
        '結合強度の尺度で高い理由は2つ\n',
    );
  });
});

// Notionのcolumnsは、直前に空行が無いとCommonMarkのHTMLブロックtype 7として
// 段落へ吸収され、columnsMarkdownが必要とする行構造を失う。段落から生のoffsetで
// 切り出し、内部を再帰変換し、構造タグ行のインデントだけを落とすことで変換する。
// 変換対象を「columns内のstrict table」に限る契約を採っており、fenced codeの外に
// 手書きで置かれたstrict tableとして妥当なraw HTMLの保全は保証しない。
describe('段落へ吸収されたcolumnsの変換', () => {
  // 実データと同じインデント分布。開始・終了タグだけが構造インデントを持ち、
  // 内部のtr/tdは行頭から始まる。
  const realShapeColumns =
    '<columns>\n' +
    '\t<column ratio="50">\n' +
    '\t\t<table header-row="true">\n' +
    '<tr>\n<td>会社コード</td>\n<td>会社名</td>\n</tr>\n' +
    '<tr>\n<td>C0001</td>\n<td>A商事</td>\n</tr>\n' +
    '\t\t</table>\n' +
    '\t</column>\n' +
    '\t<column ratio="50">\n' +
    '\t\t<table header-row="true">\n' +
    '<tr>\n<td>部署コード</td>\n<td>部署名</td>\n</tr>\n' +
    '<tr>\n<td>D01</td>\n<td>開発</td>\n</tr>\n' +
    '\t\t</table>\n' +
    '\t</column>\n' +
    '</columns>\n';

  const simpleColumns =
    '<columns>\n<column>\n本文左\n</column>\n<column>\n本文右\n</column>\n</columns>\n';

  it('直前に空行が無く段落へ吸収された場合も、columnsを変換して前後の本文を保持する', async () => {
    const output = await transformEnhancedMarkdown(
      `社員テーブル\n${simpleColumns}部署テーブル\n`,
    );

    expect(output).not.toContain('<columns');
    expect(output).not.toContain('<column>');
    expect(output).toContain('社員テーブル');
    expect(output).toContain('本文左');
    expect(output).toContain('本文右');
    expect(output).toContain('部署テーブル');
  });

  it('開始・終了タグだけが字下げされ内部のtr/tdが行頭から始まるtableを2つとも変換する', async () => {
    const output = await transformEnhancedMarkdown(
      `会社/部署\n${realShapeColumns}`,
    );

    expect(output).toBe(
      '会社/部署\n' +
        '\n' +
        '| 会社コード | 会社名 |\n' +
        '| ----- | --- |\n' +
        '| C0001 | A商事 |\n' +
        '\n' +
        '| 部署コード | 部署名 |\n' +
        '| ----- | --- |\n' +
        '| D01   | 開発  |\n',
    );
  });

  it('段落へ吸収されたcolumnsの後に続くtableも変換される', async () => {
    const output = await transformEnhancedMarkdown(
      `会社/部署\n${realShapeColumns}社員\n` +
        '<table header-row="true">\n' +
        '<tr>\n<td>社員コード</td>\n</tr>\n' +
        '<tr>\n<td>E01</td>\n</tr>\n' +
        '</table>\n',
    );

    expect(output).not.toContain('<table');
    expect(output.match(/^\| 会社コード/gmu)?.length).toBe(1);
    expect(output.match(/^\| 部署コード/gmu)?.length).toBe(1);
    expect(output.match(/^\| 社員コード/gmu)?.length).toBe(1);
  });

  it('columns内のcalloutは展開後も既存のEnhanced Markdown変換が適用される', async () => {
    const output = await transformEnhancedMarkdown(
      '前書き\n<columns>\n<column>\n<callout icon="💡" color="gray_bg">\n注意点\n</callout>\n</column>\n</columns>\n',
    );

    expect(output).toContain('> [!note]');
    expect(output).toContain('注意点');
    expect(output).not.toContain('<callout');
  });

  it('段落へ吸収されたcolumnsでもコード内の既知タグ表記を書き換えない', async () => {
    const input =
      '前置き\n<columns>\n<column>\n`<synced-block-reference>`\n\n```text\n<synced_block url="https://example.com">\n```\n</column>\n</columns>\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toContain('`<synced-block-reference>`');
    expect(output).toContain(
      '```text\n<synced_block url="https://example.com">\n```',
    );
  });
});

describe('columnsを変換せず本文を保持する条件', () => {
  const preserved = async (input: string): Promise<string> => {
    const output = await transformEnhancedMarkdown(input);
    return output;
  };

  it('段落の行の途中で開始するcolumnsは変換せず本文をすべて保持する', async () => {
    const input = '説明文 <columns><column>左</column></columns> 続き\n';

    const output = await preserved(input);

    expect(output).toContain('説明文');
    expect(output).toContain('左');
    expect(output).toContain('続き');
    expect(output).toContain('<columns>');
  });

  it('タグ名が一致しないcolumnishは変換せず本文をすべて保持する', async () => {
    const input =
      '前書き\n<columns>\n<columnish>\n本文\n</columnish>\n</columns>\n';

    const output = await preserved(input);

    expect(output).toContain('<columnish>');
    expect(output).toContain('本文');
  });

  it('column開始タグが閉じられていない場合は変換せず本文をすべて保持する', async () => {
    const input = '前書き\n<columns>\n<column>\n本文\n</columns>\n';

    const output = await preserved(input);

    expect(output).toContain('<columns>');
    expect(output).toContain('<column>');
    expect(output).toContain('本文');
  });

  it('column外に非空のテキストがある場合は変換せず本文をすべて保持する', async () => {
    const input =
      '前書き\n<columns>\ncolumn外の本文\n<column>\n本文\n</column>\n</columns>\n';

    const output = await preserved(input);

    expect(output).toContain('column外の本文');
    expect(output).toContain('<columns>');
  });

  it('入れ子のcolumnsは変換せず本文をすべて保持する', async () => {
    const input =
      '前書き\n<columns>\n<column>\n<columns>\n<column>\n内側\n</column>\n</columns>\n</column>\n</columns>\n';

    const output = await preserved(input);

    expect(output).toContain('内側');
    expect(output.match(/<columns>/gu)?.length).toBe(2);
  });

  it('段落にcolumns候補が複数ある場合は変換せず本文をすべて保持する', async () => {
    const input =
      '前書き\n<columns>\n<column>\n左1\n</column>\n</columns>\n<columns>\n<column>\n左2\n</column>\n</columns>\n';

    const output = await preserved(input);

    expect(output).toContain('左1');
    expect(output).toContain('左2');
  });

  it('コメント内の偽の閉じタグでは分離せず本文をすべて保持する', async () => {
    const input =
      '前書き\n<columns>\n<column>\n<!-- </columns> -->\n本文\n</column>\n</columns>\n';

    const output = await preserved(input);

    expect(output).toContain('本文');
    expect(output).toContain('<!-- </columns> -->');
  });
});

describe('columns内のインデント除去', () => {
  it('コードフェンス内の閉じタグに見える行を削除せず保持する', async () => {
    const input =
      '前書き\n\n<columns>\n<column>\n```html\n<table>\n</column>\n```\n</column>\n</columns>\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toContain('```html\n<table>\n</column>\n```');
  });

  it('意図的に字下げされたコードブロック内のtableタグはインデントを変えずに保持する', async () => {
    const input =
      '前書き\n\n<columns>\n<column>\n    <table>\n    not a Notion table\n    </table>\n</column>\n</columns>\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toContain('<columns>');
    expect(output).toContain('    <table>');
    expect(output).toContain('    not a Notion table');
    expect(output).toContain('    </table>');
    expect(output).not.toMatch(/^\|/mu);
  });

  it('字下げされたtableがstrict tableとして受理されない場合はcolumns全体を保持する', async () => {
    const input =
      '前書き\n\n<columns>\n<column>\n\t\t<table>\n\t\tテーブルではない本文\n\t\t</table>\n</column>\n</columns>\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toContain('<columns>');
    expect(output).toContain('テーブルではない本文');
  });

  it('先頭がネストリストのcolumnsはリストのインデントを変えずに保持する', async () => {
    const input =
      '前書き\n\n<columns>\n<column>\n\t- ネストしたリスト\n通常の本文\n</column>\n</columns>\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toContain('ネストしたリスト');
    expect(output).toContain('通常の本文');
  });

  it('字下げされたempty-blockは正規化せずバイト単位で保持する', async () => {
    const input =
      '前書き\n\n<columns>\n<column>\n\t\t<table header-row="true">\n<tr>\n<td>A</td>\n</tr>\n<tr>\n<td>1</td>\n</tr>\n\t\t</table>\n\t\t<empty-block/>\n</column>\n</columns>\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toContain('| A |');
    expect(output).toContain('<empty-block/>');
  });
});

describe('columnsの境界ケース', () => {
  it('CRLF改行でも段落へ吸収されたcolumnsを変換し、前後の本文を保持する', async () => {
    const input =
      '会社/部署\r\n<columns>\r\n<column>\r\n本文左\r\n</column>\r\n</columns>\r\n部署\r\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).not.toContain('<columns');
    expect(output).toContain('会社/部署');
    expect(output).toContain('本文左');
    expect(output).toContain('部署');
  });

  it('自己終了形のcolumnタグは対応関係を確定できないため変換せず本文を保持する', async () => {
    const input =
      '前書き\n\n<columns>\n<column/>\n本文\n</column>\n</columns>\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toContain('<columns>');
    expect(output).toContain('<column/>');
    expect(output).toContain('本文');
  });

  it('tableの開始タグと終了タグで字下げ幅が異なっても変換する', async () => {
    const input =
      '前書き\n\n<columns>\n<column>\n\t<table header-row="true">\n<tr>\n<td>A</td>\n</tr>\n<tr>\n<td>1</td>\n</tr>\n\t\t\t</table>\n</column>\n</columns>\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toContain('| A |');
    expect(output).toContain('| 1 |');
    expect(output).not.toContain('<table');
  });

  it('CRLF改行のcolumns内でも、フェンスを閉じた後の閉じタグを構造として認識する', async () => {
    const input =
      '前書き\r\n\r\n<columns>\r\n<column>\r\n```html\r\n</column>\r\n```\r\n本文\r\n</column>\r\n</columns>\r\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).not.toContain('<columns>');
    expect(output).toContain('本文');
    expect(output).toContain('</column>');
  });

  it('複数あるtable候補の一つでもstrict tableとして受理されない場合はcolumns全体を保持する', async () => {
    const input =
      '前書き\n\n<columns>\n<column>\n\t\t<table header-row="true">\n<tr>\n<td>A</td>\n</tr>\n\t\t</table>\n</column>\n' +
      '<column>\n\t\t<table>\n\t\tテーブルではない本文\n\t\t</table>\n</column>\n</columns>\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toContain('<columns>');
    expect(output).toContain('テーブルではない本文');
    expect(output).not.toMatch(/^\| A \|/mu);
  });
});

// Notion Markdown APIはcallout・synced-block系の本文の各構造行へタブ1文字を
// 付けて出力する。この構造インデントを残したままblockquoteへ入れると、
// CommonMarkがタブを4カラムのインデントとして解釈し、箇条書きもfenced code
// も認識されなくなる（実Vaultで描画崩れを確認）。構造行からタブ1文字だけを
// 取り除き、code本文と著者の意味的なインデントは保つことを固定する。
describe('callout・synced-block本文の構造インデント除去', () => {
  it('構造インデント付きの箇条書きがblockquote内で箇条書きとして解釈される形になる', async () => {
    const input =
      '<callout icon="💡">\n\t導入文\n\t- 一つ目\n\t- 二つ目\n</callout>\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toBe('> [!note]\n> 導入文\n> - 一つ目\n> - 二つ目\n');
  });

  it('入れ子の箇条書きは構造インデント1段分だけ取り除き相対インデントを保つ', async () => {
    const input =
      '<callout icon="💡">\n\t- 親\n\t\t- 子\n\t\t\t- 孫\n</callout>\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toBe('> [!note]\n> - 親\n> \t- 子\n> \t\t- 孫\n');
  });

  it('fenced codeの開始行と閉じ行は行頭へ寄せ、code本文は1バイトも変えない', async () => {
    const input =
      '<callout>\n\t説明\n\t```ruby\nclass A\n  def b\n\t  タブ始まりの本文\n  end\nend\n\t```\n</callout>\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toBe(
      '> [!note]\n> 説明\n> ```ruby\n> class A\n>   def b\n> \t  タブ始まりの本文\n>   end\n> end\n> ```\n',
    );
  });

  it('fenced code内の空行のみのcode本文は元の文字列のまま維持される', async () => {
    const input = '<callout>\n\t```\nA\n\nB\n\t```\n</callout>\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toBe('> [!note]\n> ```\n> A\n>\n> B\n> ```\n');
  });

  it('構造インデントを持たない著者記述の本文は変換結果が変わらない', async () => {
    const input = '<callout>\n本文A\n本文B\n</callout>\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toBe('> [!note]\n> 本文A\n> 本文B\n');
  });

  it('構造インデントに続く意味的な水平インデントは最初の行でも保たれる', async () => {
    const input =
      '<callout>\n\t  字下げした一行目\n\t  字下げした二行目\n</callout>\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toBe(
      '> [!note]\n>   字下げした一行目\n>   字下げした二行目\n',
    );
  });

  it('フェンス外の非空行で構造インデントが混在する場合は一部だけ除去せず元の本文を保つ', async () => {
    const input = '<callout>\n\t構造行\n混在した行\n\t構造行\n</callout>\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toBe('> [!note]\n> 構造行\n> 混在した行\n> \t構造行\n');
  });

  it('code本文に閉じフェンスに見える構造インデント付きの行がある場合は対応が定まらないため元の本文を保つ', async () => {
    const input =
      '<callout>\n\t```markdown\n\t```\n\tコード\n\t```\n</callout>\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toBe(
      '> [!note]\n> ```markdown\n> \t```\n> \tコード\n> \t```\n',
    );
  });

  it('同種同長のfenced codeが本文に2つある場合は対応が定まらないため元の本文を保つ', async () => {
    const input =
      '<callout>\n\t```\nA\n\t```\n\t間の文\n\t```\nB\n\t```\n</callout>\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toBe(
      '> [!note]\n> ```\n> A\n> \t```\n> \t間の文\n> \t```\n> B\n> \t```\n',
    );
  });

  it('marker種別の異なるfenced codeが1つずつなら対応が定まり両方とも除去される', async () => {
    const input = '<callout>\n\t```\nA\n\t```\n\t~~~\nB\n\t~~~\n</callout>\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toBe('> [!note]\n> ```\n> A\n> ```\n> ~~~\n> B\n> ~~~\n');
  });

  it('閉じないフェンスを含む本文は対応が定まらないため元の本文を保つ', async () => {
    const input = '<callout>\n\t説明\n\t```ruby\nコード\n</callout>\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toBe('> [!note]\n> 説明\n> \t```ruby\n> コード\n');
  });

  it('CRLF入力でもフェンス境界を保ちcode本文を変えずに構造インデントを除去する', async () => {
    const input =
      '<callout>\r\n\t説明\r\n\t```ruby\r\nコード\r\n\t```\r\n</callout>\r\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toBe(
      '> [!note]\n> 説明\r\n> ```ruby\r\n> コード\r\n> ```\n',
    );
  });

  // 構造タブを剥がした後に残る水平インデントは著者由来なので保つ。4スペース
  // 以上ならblockquote内でindented codeとして描画されるが、それは著者が
  // 書いたとおりの解釈であり、構造タブが残って全行が崩れる従来とは異なる。
  it('構造インデントに続く水平インデントが4スペースでもそのまま保たれる', async () => {
    const input =
      '<callout>\n\t    字下げ4スペース\n\t    二行目\n</callout>\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toBe('> [!note]\n>     字下げ4スペース\n>     二行目\n');
  });

  it('構造インデントを欠くフェンス行がある本文は一部だけ除去せず元の本文を保つ', async () => {
    const input = '<callout>\n\t説明\n```\nコード\n```\n</callout>\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toBe('> [!note]\n> 説明\n> ```\n> コード\n> ```\n');
  });

  // 構造インデントを持つ行は構造行であり、code本文はNotionが字下げせず
  // そのまま出力する、という実測済みの契約に従って解釈する。この本文は
  // 「空のfenced codeと、それに続く構造行」であって、閉じフェンスを欠いた
  // code本文ではない。
  it('構造インデント付きのフェンス行は閉じ候補が定まる限り構造行として扱う', async () => {
    const input = '<callout>\n\t```python\n\t```\n\tコード\n</callout>\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toBe('> [!note]\n> ```python\n> ```\n> コード\n');
  });

  it('複数行のsynced-block-reference本文がindented codeにならず段落として展開される', async () => {
    const input =
      '<synced_block_reference url="https://example.com">\n\t一行目\n\t二行目\n</synced_block_reference>\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).toBe('一行目\n二行目\n');
  });

  it('複数行のsynced-block本文がindented codeにならず段落として展開される', async () => {
    const input =
      '<synced_block url="https://example.com">\n\t一行目\n\t二行目\n</synced_block>\n';

    const output = await transformEnhancedMarkdown(input);

    expect(output).not.toMatch(/^ {4}/mu);
    expect(output).toContain('一行目');
    expect(output).toContain('二行目');
  });
});
