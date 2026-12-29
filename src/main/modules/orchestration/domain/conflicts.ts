export type Change = {
  path: string
  diff: string
  ranges: { start: number; count: number }[]
}

// Compare coordinates in the shared base. Insertions occupy a gap after start.
export function findConflicts(left: Change[], right: Change[]) {
  const byPath = new Map(right.map(change => [change.path, change]))
  return left.flatMap(({ path, ranges }) => {
    const other = byPath.get(path)
    if (!other) return []
    const lineOverlap = ranges.some(a => other.ranges.some(b =>
      Math.max(a.start, b.start) <= Math.min(
        a.start + Math.max(1, a.count) - 1,
        b.start + Math.max(1, b.count) - 1
      )
    ))
    return [{ path, lineOverlap }]
  })
}
