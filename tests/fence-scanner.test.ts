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

  it('flagsは開始フェンス行と閉じフェンス行自体もフェンス内として返す', () => {
    expect(
      fencedCodeLineFlags(['before', '```js', 'const a = 1;', '```', 'after']),
    ).toEqual([false, true, true, true, false]);
  });
});
