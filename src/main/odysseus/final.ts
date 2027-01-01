// The server's `final_response` = the streamed answer plus checker sentences (docs/odysseus.md).

/** Below this an answer ("ok", "Done.") can be part of a sentence by chance, so only a whole paragraph counts. */
const SHORT = 40

/**
 * What `final` adds to the `streamed` answer (both trimmed), without repeating the answer. All of `final` when the answer
 * is not in it.
 */
export function finalRest(final: string, streamed: string): string {
  const join = (parts: string[]): string => parts.map((p) => p.trim()).filter(Boolean).join('\n\n')
  // Occurrences that are whole paragraphs.
  const parts: string[] = []
  let from = 0
  for (let i = final.indexOf(streamed); i >= 0; i = final.indexOf(streamed, i + 1)) {
    if (i < from) continue
    const before = final.slice(0, i)
    const after = final.slice(i + streamed.length)
    if (!/(^|\n[ \t\r]*\n[ \t]*)$/.test(before) || !/^($|[ \t\r]*\n[ \t\r]*\n)/.test(after)) continue
    parts.push(final.slice(from, i))
    from = i + streamed.length
  }
  if (from) return join([...parts, final.slice(from)])
  if (streamed.length >= SHORT) {
    if (final.startsWith(streamed)) return final.slice(streamed.length).trim()
    if (final.endsWith(streamed)) return final.slice(0, -streamed.length).trim()
  }
  return final
}
