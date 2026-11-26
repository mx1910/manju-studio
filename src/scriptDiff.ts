interface DiffLine {
  number: number
  text: string
}

interface DiffSide {
  lines: DiffLine[]
  total: number
}

const maxDisplayedLines = 120
const maxTableEntries = 180_000
const lineEnding = /(?:\r\n|\r|\n)$/u

function splitLines(text: string): string[] {
  return text.match(/[^\r\n]+(?:\r\n|\r|\n)?|\r\n|\r|\n/gu) ?? []
}

function displayLine(raw: string, index: number): DiffLine {
  return { number: index + 1, text: raw.replace(lineEnding, '') }
}

function addLine(side: DiffSide, raw: string, index: number) {
  side.total++
  if (side.lines.length < maxDisplayedLines) side.lines.push(displayLine(raw, index))
}

function displayRange(lines: string[], start: number, end: number): DiffSide {
  return {
    lines: lines.slice(start, Math.min(start + maxDisplayedLines, end)).map((line, index) => displayLine(line, start + index)),
    total: end - start,
  }
}

export function compareScriptLines(beforeText: string, afterText: string) {
  const before = splitLines(beforeText)
  const after = splitLines(afterText)
  let start = 0
  while (start < before.length && start < after.length && before[start] === after[start]) start++
  let beforeEnd = before.length
  let afterEnd = after.length
  while (beforeEnd > start && afterEnd > start && before[beforeEnd - 1] === after[afterEnd - 1]) {
    beforeEnd--
    afterEnd--
  }

  const beforeSize = beforeEnd - start
  const afterSize = afterEnd - start
  const width = afterSize + 1
  const rangeOnly = beforeSize > 0 && afterSize > 0 && (beforeSize + 1) * width > maxTableEntries
  if (rangeOnly || !beforeSize || !afterSize) {
    return { before: displayRange(before, start, beforeEnd), after: displayRange(after, start, afterEnd), rangeOnly }
  }

  // Limit the line comparison matrix after removing the identical beginning and end.
  const lengths = new Uint16Array((beforeSize + 1) * width)
  for (let old = beforeSize - 1; old >= 0; old--) {
    for (let next = afterSize - 1; next >= 0; next--) {
      const cell = old * width + next
      lengths[cell] = before[start + old] === after[start + next]
        ? 1 + lengths[cell + width + 1]
        : Math.max(lengths[cell + width], lengths[cell + 1])
    }
  }

  const removed: DiffSide = { lines: [], total: 0 }
  const added: DiffSide = { lines: [], total: 0 }
  let old = 0
  let next = 0
  while (old < beforeSize && next < afterSize) {
    const cell = old * width + next
    if (before[start + old] === after[start + next]) {
      old++
      next++
    } else if (lengths[cell + width] >= lengths[cell + 1]) {
      addLine(removed, before[start + old], start + old)
      old++
    } else {
      addLine(added, after[start + next], start + next)
      next++
    }
  }
  for (; old < beforeSize; old++) addLine(removed, before[start + old], start + old)
  for (; next < afterSize; next++) addLine(added, after[start + next], start + next)
  return { before: removed, after: added, rangeOnly }
}
