import { describe, expect, it } from 'vitest';
import { validateProtectedRanges } from '../src/transform/broken-code-fence.js';

describe('validateProtectedRanges', () => {
  it('同じ範囲がnestedとextendedの両方で見つかった場合、extended由来として1件へ統合する', () => {
    // トップレベルのindented code修復は「既知タグの吸収を追って開始・閉じ
    // 位置を確認できた」extended由来のrangeだけを根拠にする。統合で由来を
    // nestedへ落とすと、同じ範囲に両方の経路が到達しただけで修復が
    // 通らなくなる。
    expect(
      validateProtectedRanges(
        [
          { start: 10, end: 20, origin: 'nested' },
          { start: 10, end: 20, origin: 'extended' },
        ],
        100,
      ),
    ).toEqual([{ start: 10, end: 20, origin: 'extended' }]);
  });

  it('由来が異なっても範囲が部分的に重なる場合は全体をfail-closedにする', () => {
    expect(
      validateProtectedRanges(
        [
          { start: 10, end: 20, origin: 'nested' },
          { start: 15, end: 25, origin: 'extended' },
        ],
        100,
      ),
    ).toEqual([]);
  });
});
