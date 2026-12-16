/** Splits plain text into runs, marking each http(s) URL with its link target. */
export function linkSegments(text: string) {
  const result: { text: string; href?: string }[] = []
  let last = 0

  for (const match of text.matchAll(/https?:\/\/[^\s<>"'`]+/g)) {
    // Sentence punctuation and closing brackets after a URL are almost never part of it.
    let end = match[0].length
    while (end && "),.;:!?]".includes(match[0].charAt(end - 1))) end--
    const href = match[0].slice(0, end)

    if (!URL.canParse(href)) continue

    if (match.index > last) result.push({ text: text.slice(last, match.index) })
    result.push({ text: href, href })
    last = match.index + href.length
  }

  if (last < text.length) result.push({ text: text.slice(last) })

  return result
}
