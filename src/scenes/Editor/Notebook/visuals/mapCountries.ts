import { mapCountryCodes } from "./mapCountryCodes"
import { toLabel, type StatementRows } from "./statementRows"

export const COUNTRY_FORMAT =
  "Use an English country name or a 2- or 3-letter ISO code."

const aliases: Record<string, string[]> = {
  TR: ["Türkiye", "Turkey"],
  US: ["United States", "United States of America"],
  GB: ["United Kingdom", "UK"],
  CI: ["Ivory Coast"],
  CZ: ["Czech Republic"],
}

const normalize = (value: string) =>
  value
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[’‘]/g, "'")

export const countries = mapCountryCodes
  .map(([mapName, alpha2, alpha3, name = mapName]) => {
    const names = [
      ...new Set([name, mapName, ...(aliases[alpha2 ?? ""] ?? [])]),
    ]
    const keys = [...names, ...(alpha2 && alpha3 ? [alpha2, alpha3] : [])]
    return { name, mapName, alpha2, alpha3, names, keys }
  })
  .sort((a, b) => a.name.localeCompare(b.name, "en"))

const lookup = new Map(
  countries.flatMap((country) =>
    country.keys.map((key) => [normalize(key), country] as const),
  ),
)

export const findCountry = (value: string) => lookup.get(normalize(value))
export const searchCountries = (term: string) => {
  const query = normalize(term)
  return query
    ? countries.filter((country) =>
        country.keys.some((key) => normalize(key).includes(query)),
      )
    : countries
}

export const matchCountryValues = (
  rows: StatementRows["rows"],
  index: number,
) => {
  const byValue = new Map<unknown, string | undefined>()
  const unmatched: unknown[] = []
  for (const row of rows) {
    const value = row[index]
    if (byValue.has(value)) continue
    const name =
      typeof value === "string" ? findCountry(value)?.mapName : undefined
    byValue.set(value, name)
    if (!name) unmatched.push(value)
  }
  return { byValue, unmatched, matched: byValue.size - unmatched.length }
}

const MAX_UNMATCHED_EXAMPLES = 10

export const countryMatchMessage = ({
  matched,
  unmatched,
}: ReturnType<typeof matchCountryValues>) => {
  const total = matched + unmatched.length
  if (!unmatched.length)
    return total === 1
      ? "1 value matched."
      : `All ${total} distinct values matched.`
  const examples = unmatched
    .slice(0, MAX_UNMATCHED_EXAMPLES)
    .map((v) => (v == null ? "NULL" : JSON.stringify(toLabel(v).slice(0, 70))))
    .join(", ")
  return `${unmatched.length} of ${total} distinct ${total === 1 ? "value" : "values"} couldn’t be mapped: ${examples}${unmatched.length > MAX_UNMATCHED_EXAMPLES ? ", ..." : "."}`
}
