export const queryLabel = (index: number) => `Query ${index + 1}`

export const queryPreview = (query: string, maxLen = 30): string => {
  const oneLine = query.replace(/\s+/g, " ").trim()
  return oneLine.length > maxLen
    ? oneLine.substring(0, maxLen) + "..."
    : oneLine
}
