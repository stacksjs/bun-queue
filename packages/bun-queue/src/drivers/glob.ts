/** Escape text so that a Redis key pattern matches it literally. */
export function escapeGlob(text: string): string {
  return text.replace(/[\\*?[\]]/g, '\\$&')
}

/** Compile the `*`, `?` and backslash-escape subset of Redis key patterns. */
export function globToRegExp(pattern: string): RegExp {
  const source = pattern.replace(/\\(.)|([\s\S])/g, (_, escaped?: string, char?: string) => {
    if (char === '*') return '[\\s\\S]*'
    if (char === '?') return '[\\s\\S]'
    return (escaped ?? char!).replace(/[\\^$.|+*?()[\]{}]/g, '\\$&')
  })
  return new RegExp(`^${source}$`)
}
