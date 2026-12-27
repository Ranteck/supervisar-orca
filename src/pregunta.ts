// `estado` sends `orq-?` when the question is not tied to any job.
export const UNNAMED = 'orq-?'
export const askerName = (name: string, unnamed = 'quien preguntó') => name === UNNAMED ? unnamed : name
export const jobLabel = (name: string) => askerName(name, 'Sin trabajo anotado')

/** Slice `text` to at most `max` UTF-16 code units without splitting a surrogate pair. */
export function safeSlice(text: string, max: number) {
  if (max <= 0) return ''
  if (text.length <= max) return text
  const lead = text.charCodeAt(max - 1)
  const trail = text.charCodeAt(max)
  const end = lead >= 0xd800 && lead <= 0xdbff && trail >= 0xdc00 && trail <= 0xdfff ? max - 1 : max
  return text.slice(0, end)
}

/** Truncate `text` to at most `max` chars, cut at the last space (mid-word if none) plus '…'; `consumed` is the cut offset in `text`. */
export function cutAtWord(text: string, max: number): { heading: string; consumed: number } {
  if (text.length <= max) return { heading: text, consumed: text.length }
  const slice = safeSlice(text, max - 1)
  const space = slice.lastIndexOf(' ')
  const prefix = (space > 0 ? slice.slice(0, space) : slice).trimEnd()
  return { heading: prefix + '…', consumed: prefix.length }
}

export function withoutReplacement(question: string) {
  return question.replace(/\s*(?:[·—–-]\s*)?(?:\(\s*reemplaza a\s+msg_[\p{L}\p{N}_-]+(?:[\s,]+(?:y\s+)?msg_[\p{L}\p{N}_-]+)*\s*\)|\breemplaza a\s+msg_[\p{L}\p{N}_-]+(?:[\s,]+(?:y\s+)?msg_[\p{L}\p{N}_-]+)*)/giu, '')
}

const PATH = /^(?:[\w.@~-]+\/)+[\w.@~-]+$|^\/(?:[\w.@~-]+\/)*[\w.@~-]+$/

export function isPath(context: string): boolean {
  return PATH.test(context)
}
