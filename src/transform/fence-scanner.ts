// CommonMarkのfenced codeを行単位で走査するための共通判定。
// フェンス内の行を「本文」として扱いたい変換が複数あり、それぞれが簡略判定を
// 持つとmarkerの種類・長さ・インデントの扱いがずれてcode本文を壊す退行が起きる。
// 判定規則をここへ集約する。

export interface Fence {
  marker: '`' | '~';
  length: number;
}

// 呼び出し側が行末を`\n`で分割した場合、CRLFの入力では各行の末尾に`\r`が残る。
// 閉じフェンスの判定でこれを許容しないと、フェンスが閉じずに以降の行がすべて
// code領域として扱われる。行の終端記号として受け入れる。
const openingFencePattern = /^ {0,3}(`{3,}|~{3,})(.*?)\r?$/u;
const closingFencePattern = /^ {0,3}(`{3,}|~{3,})[ \t]*\r?$/u;

export function openingFence(line: string): Fence | undefined {
  const match = openingFencePattern.exec(line);
  if (!match) return undefined;
  const run = match[1]!;
  const suffix = match[2]!;
  const marker = run[0] as Fence['marker'];
  // backtickフェンスのinfo stringにbacktickは置けない（CommonMark）。
  if (marker === '`' && suffix.includes('`')) return undefined;
  return { marker, length: run.length };
}

export function closesFence(line: string, fence: Fence): boolean {
  const match = closingFencePattern.exec(line);
  if (!match) return false;
  const run = match[1]!;
  return run[0] === fence.marker && run.length >= fence.length;
}

// 各行が fenced code の内側かどうかを返す。開始フェンス行と閉じフェンス行
// 自体もcode領域の一部として true を返す（フェンス行を構造タグとして
// 解釈させないため）。
export function fencedCodeLineFlags(lines: readonly string[]): boolean[] {
  const flags: boolean[] = [];
  let fence: Fence | undefined;
  for (const line of lines) {
    if (fence) {
      flags.push(true);
      if (closesFence(line, fence)) fence = undefined;
      continue;
    }
    const opened = openingFence(line);
    if (opened) {
      flags.push(true);
      fence = opened;
      continue;
    }
    flags.push(false);
  }
  return flags;
}
