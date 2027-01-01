import {
  asNumeric,
  compareValues,
  type Numeric,
} from "../../../../components/ResultGrid/highlight/comparable"
import type {
  ListSort,
  ListVariable,
  VariableOption,
} from "../../../../store/notebook"

const ALIAS = " as "

const scan = (
  text: string,
  visit: (
    char: string,
    context: "quoted" | "nested" | "top",
    index: number,
  ) => void,
) => {
  let quote: string | null = null
  let depth = 0
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (quote) {
      visit(char, "quoted", index)
      if (char === quote) quote = null
    } else if (char === "'" || char === '"') {
      quote = char
      visit(char, "quoted", index)
    } else {
      if (char === "(" || char === "[") depth++
      if ((char === ")" || char === "]") && depth > 0) depth--
      visit(char, depth === 0 ? "top" : "nested", index)
    }
  }
}

const splitEntries = (text: string): string[] => {
  const entries: string[] = []
  let current = ""
  scan(text, (char, context) => {
    if (context === "top" && char === ",") {
      entries.push(current)
      current = ""
    } else {
      current += char
    }
  })
  entries.push(current)
  return entries
}

const normalizeWhitespace = (entry: string): string => {
  let result = ""
  let pendingSpace = false
  scan(entry, (char, context) => {
    if (context !== "quoted" && /\s/.test(char)) {
      pendingSpace = true
      return
    }
    if (pendingSpace && result !== "") result += " "
    pendingSpace = false
    result += char
  })
  return result
}

const lastAliasIndex = (entry: string): number => {
  let found = -1
  scan(entry, (_, context, index) => {
    if (
      context === "top" &&
      entry.slice(index, index + ALIAS.length).toLowerCase() === ALIAS
    ) {
      found = index
    }
  })
  return found
}

const unquote = (label: string): string => {
  const quote = label[0]
  return label.length > 1 &&
    (quote === "'" || quote === '"') &&
    label.endsWith(quote)
    ? label.slice(1, -1)
    : label
}

const toOption = (entry: string): VariableOption => {
  const aliasAt = lastAliasIndex(entry)
  if (aliasAt < 0) return { value: entry, label: entry }
  const value = entry.slice(0, aliasAt)
  const label = unquote(entry.slice(aliasAt + ALIAS.length))
  return { value, label: label === "" ? value : label }
}

export const parseCustomEntries = (entries: string): VariableOption[] =>
  splitEntries(entries)
    .map(normalizeWhitespace)
    .filter((entry) => entry !== "")
    .map(toOption)

export const stripDelimiters = (pattern: string): string =>
  pattern.length > 2 && pattern.startsWith("/") && pattern.endsWith("/")
    ? pattern.slice(1, -1)
    : pattern

export const compileRegex = (pattern: string): RegExp | null => {
  try {
    return new RegExp(stripDelimiters(pattern))
  } catch {
    return null
  }
}

export const matchOption = (
  option: VariableOption,
  regex: RegExp,
): VariableOption | null => {
  const match = regex.exec(option.value)
  if (!match) return null
  const value = match.groups?.value
  const text = match.groups?.text
  return {
    value: value ?? option.value,
    label: text ?? value ?? option.label,
  }
}

export const dedupeOptions = (options: VariableOption[]): VariableOption[] => {
  const seen = new Set<string>()
  return options.filter((option) => {
    if (seen.has(option.value)) return false
    seen.add(option.value)
    return true
  })
}

const QUOTED_STRING = /^'((?:[^']|'')*)'$/
const HEX_LITERAL = /^([+-]?)0x([0-9a-f]+)l?$/i
const LONG_LITERAL = /^([+-]?\d+)l$/i
const NUMERIC_LITERAL =
  /^([+-]?)(\d+(?:\.\d*)?|\.\d+)(?:e([+-]?\d+)[fmd]?|[fm]?)$/i
const MAX_EXACT_EXPONENT = 308
const DOUBLE_DIGITS = 15

const exactScientific = (
  sign: string,
  mantissa: string,
  exponent: number,
): Numeric => {
  const [whole, fraction = ""] = mantissa.split(".")
  const digits = `${whole}${fraction}`
  const scale = fraction.length - exponent
  return scale > 0
    ? { unscaled: BigInt(`${sign}${digits}`), scale }
    : BigInt(`${sign}${digits}${"0".repeat(-scale)}`)
}

const numericOf = (raw: string): Numeric | null => {
  const text = raw.trim()
  if (text === "") return null
  const quoted = QUOTED_STRING.exec(text)
  if (quoted) return asNumeric(quoted[1].replace(/''/g, "'"))
  const hex = HEX_LITERAL.exec(text)
  if (hex) {
    const value = BigInt(`0x${hex[2]}`)
    return hex[1] === "-" ? -value : value
  }
  const long = LONG_LITERAL.exec(text)
  if (long) return asNumeric(long[1])
  const match = NUMERIC_LITERAL.exec(text)
  if (!match) return null
  const [, sign, mantissa, expText] = match
  if (expText === undefined) {
    const plain = mantissa.endsWith(".") ? mantissa.slice(0, -1) : mantissa
    return asNumeric(`${sign}${plain}`)
  }
  const parsed = asNumeric(`${sign}${mantissa}e${expText}`)
  if (parsed === null) return null
  const exponent = Number(expText)
  const significant = mantissa.replace(".", "").replace(/^0+/, "").length
  return significant > DOUBLE_DIGITS && Math.abs(exponent) <= MAX_EXACT_EXPONENT
    ? exactScientific(sign, mantissa, exponent)
    : parsed
}

type NumericEntry = {
  option: VariableOption
  numeric: Numeric | null
}

const compareNumericEntries = (
  a: NumericEntry,
  b: NumericEntry,
  direction: 1 | -1,
): number => {
  if (a.numeric !== null && b.numeric !== null) {
    const order = compareValues(a.numeric, b.numeric)
    return order !== 0
      ? order * direction
      : a.option.label.localeCompare(b.option.label)
  }
  if (a.numeric !== null) return -1
  if (b.numeric !== null) return 1
  return a.option.label.localeCompare(b.option.label)
}

const sortNumeric = (
  options: VariableOption[],
  direction: 1 | -1,
): VariableOption[] =>
  options
    .map((option) => ({ option, numeric: numericOf(option.value) }))
    .sort((a, b) => compareNumericEntries(a, b, direction))
    .map(({ option }) => option)

export const sortOptions = (
  options: VariableOption[],
  sort: ListSort,
): VariableOption[] => {
  switch (sort) {
    case "none":
      return options
    case "alphaAsc":
      return options.slice().sort((a, b) => a.label.localeCompare(b.label))
    case "alphaDesc":
      return options.slice().sort((a, b) => b.label.localeCompare(a.label))
    case "numAsc":
      return sortNumeric(options, 1)
    case "numDesc":
      return sortNumeric(options, -1)
  }
}

export const deriveListOptions = (
  variable: ListVariable,
  options: VariableOption[],
): VariableOption[] => sortOptions(dedupeOptions(options), variable.sort)

export const customListOptions = (variable: ListVariable): VariableOption[] =>
  variable.source.type === "custom"
    ? deriveListOptions(variable, parseCustomEntries(variable.source.entries))
    : []
