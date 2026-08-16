import { describe, expect, it } from 'vitest';
import {
  fencedCodeLineFlags,
  fencedCodeLineKinds,
} from '../src/transform/fence-scanner.js';

describe('fencedCodeLineKinds', () => {
  it('開始フェンス・コード本文・閉じフェンス・フェンス外を区別する', () => {
    expect(
      fencedCodeLineKinds(['before', '```js', 'const a = 1;', '```', 'after']),
    ).toEqual(['outside', 'opening', 'content', 'closing', 'outside']);
  });

  it('コード本文中のフェンスに見えない行はcontentとして扱う', () => {
    expect(fencedCodeLineKinds(['```', '', 'body', '```'])).toEqual([
      'opening',
      'content',
      'content',
      'closing',
    ]);
  });

  it('閉じないフェンスでは以降のすべての行がcontentのまま終わる', () => {
    expect(fencedCodeLineKinds(['```js', 'const a = 1;', 'tail'])).toEqual([
      'opening',
      'content',
      'content',
    ]);
  });

  it('CRLF入力でも閉じフェンスを認識する', () => {
    expect(fencedCodeLineKinds(['```js\r', 'body\r', '```\r'])).toEqual([
      'opening',
      'content',
      'closing',
    ]);
  });

  it('開始フェンスより短い同種markerでは閉じない', () => {
    expect(fencedCodeLineKinds(['````', '```', 'body', '````'])).toEqual([
      'opening',
      'content',
      'content',
      'closing',
    ]);
  });

  it('marker種別が異なる行では閉じない', () => {
    expect(fencedCodeLineKinds(['~~~', '```', 'body', '~~~'])).toEqual([
      'opening',
      'content',
      'content',
      'closing',
    ]);
  });

  it('同一入力に対しflagsはoutside以外をtrueとした結果と一致する', () => {
    const lines = ['before', '```js', 'const a = 1;', '```', 'after'];
    expect(fencedCodeLineFlags(lines)).toEqual(
      fencedCodeLineKinds(lines).map((kind) => kind !== 'outside'),
    );
  });
});
