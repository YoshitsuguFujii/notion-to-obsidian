import { type Fence, closesFence, openingFence } from './fence-scanner.js';

const emptyBlockPattern = /^<empty-block\/>[ \t]*$/u;
const blankLinePattern = /^[ \t]*$/u;

export function normalizeEmptyBlocks(markdown: string): string {
  const lineEnding = markdown.includes('\r\n') ? '\r\n' : '\n';
  const lines = markdown.split(lineEnding);
  const output: string[] = [];
  let fence: Fence | undefined;
  let gap: string[] = [];
  let gapHasEmptyBlock = false;
  let hasEmptyBlock = false;

  const flushGap = (hasFollowingLine: boolean): void => {
    if (gapHasEmptyBlock) {
      if (output.length > 0 && hasFollowingLine) output.push('');
    } else {
      output.push(...gap);
    }
    gap = [];
    gapHasEmptyBlock = false;
  };

  for (const line of lines) {
    if (fence) {
      flushGap(true);
      output.push(line);
      if (closesFence(line, fence)) fence = undefined;
      continue;
    }

    const openedFence = openingFence(line);
    if (openedFence) {
      flushGap(true);
      output.push(line);
      fence = openedFence;
      continue;
    }

    if (emptyBlockPattern.test(line)) {
      gap.push(line);
      gapHasEmptyBlock = true;
      hasEmptyBlock = true;
      continue;
    }
    if (blankLinePattern.test(line)) {
      gap.push(line);
      continue;
    }

    flushGap(true);
    output.push(line);
  }
  flushGap(false);

  return hasEmptyBlock ? output.join(lineEnding) : markdown;
}
