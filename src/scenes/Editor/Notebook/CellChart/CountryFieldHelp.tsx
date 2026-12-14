import React, { useMemo, useState } from "react"
import styled from "styled-components"
import * as Popover from "@radix-ui/react-popover"
import { MagnifyingGlassIcon, CaretDownIcon } from "@phosphor-icons/react"
import { Input, TextButton, Text } from "../../../../components"
import {
  menuContainerStyles,
  menuInputStyles,
} from "../../../../components/menuStyles"
import {
  COUNTRY_FORMAT,
  countryMatchMessage,
  matchCountryValues,
  searchCountries,
} from "../visuals/mapCountries"
import { CountryMatchStatus } from "../visuals/CountryMatchStatus"
import type { StatementRows } from "../visuals/statementRows"

const Browse = styled(TextButton)`
  && {
    min-height: 2rem;
    padding: 0 0.4rem;
    gap: 0.3rem;
    font-size: 1.2rem;
    font-weight: 400;
    color: ${({ theme }) => theme.color.contentSecondary};
  }
  &[data-state="open"] svg {
    transform: rotate(180deg);
  }
`

const Panel = styled(Popover.Content)`
  ${menuContainerStyles}
  width: min(34rem, var(--radix-popover-content-available-width));
  max-height: min(32rem, var(--radix-popover-content-available-height));
  padding: 0;
  overflow: hidden;
  gap: 0;
`

const Search = styled.div`
  position: relative;
  flex-shrink: 0;
  margin: 0.8rem;
  > svg {
    pointer-events: none;
    position: absolute;
    top: 50%;
    left: 0.9rem;
    transform: translateY(-50%);
    color: ${({ theme }) => theme.color.contentSecondary};
  }
`

const SearchInput = styled(Input)`
  ${menuInputStyles}
  width: 100%;
  padding-left: 3.2rem;
`

const Results = styled.div`
  overflow: auto;
  overscroll-behavior: contain;
  user-select: text;
  table {
    table-layout: fixed;
    width: 100%;
    border-spacing: 0;
    font-size: 1.3rem;
    line-height: 1.45;
  }
  th,
  td {
    text-align: left;
  }
  th {
    position: sticky;
    top: 0;
    z-index: 1;
    padding: 0.5rem 0.8rem;
    font-size: 1.1rem;
    font-weight: 500;
    background: ${({ theme }) => theme.color.surfaceOverlay};
    border-bottom: 1px solid ${({ theme }) => theme.color.borderSubtle};
    color: ${({ theme }) => theme.color.contentSecondary};
  }
  td {
    padding: 0.6rem 0.8rem;
  }
  th:first-child,
  td:first-child {
    padding-left: 1.2rem;
    overflow-wrap: anywhere;
  }
  th:not(:first-child) {
    width: 6rem;
  }
  td:not(:first-child) {
    font: 1.2rem ${({ theme }) => theme.fontMonospace};
    color: ${({ theme }) => theme.color.contentSecondary};
  }
  tbody tr:hover {
    background: ${({ theme }) => theme.color.interactionHover};
  }
  small {
    display: block;
    font-size: 1.1rem;
    color: ${({ theme }) => theme.color.contentSecondary};
  }
`

export function CountryDirectory() {
  const [term, setTerm] = useState("")
  const filtered = searchCountries(term)
  return (
    <Popover.Root
      onOpenChange={(open) => {
        if (!open) setTerm("")
      }}
    >
      <Popover.Trigger asChild>
        <Browse type="button">
          View supported countries
          <CaretDownIcon size={12} aria-hidden="true" />
        </Browse>
      </Popover.Trigger>
      <Popover.Portal>
        <Panel
          aria-label="Supported countries"
          align="end"
          sideOffset={4}
          collisionPadding={8}
        >
          <Search>
            <MagnifyingGlassIcon size={16} aria-hidden="true" />
            <SearchInput
              aria-label="Search by country name or code"
              placeholder="Search by country name or code…"
              value={term}
              onChange={(event) => setTerm(event.target.value)}
            />
          </Search>
          <Results>
            {filtered.length ? (
              <table aria-label="Supported countries">
                <thead>
                  <tr>
                    <th>Country</th>
                    <th>2-letter</th>
                    <th>3-letter</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((country) => (
                    <tr key={country.mapName}>
                      <td>
                        {country.name}
                        {country.names.length > 1 && (
                          <small>{country.names.slice(1).join(", ")}</small>
                        )}
                      </td>
                      <td>{country.alpha2 ?? "—"}</td>
                      <td>{country.alpha3 ?? "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <Text
                size="sm"
                color="contentSecondary"
                padding="0.4rem 1.2rem 1.2rem"
              >
                No matching countries.
              </Text>
            )}
          </Results>
        </Panel>
      </Popover.Portal>
    </Popover.Root>
  )
}

const MatchNotice = styled.div`
  margin-top: 0.6rem;
`

export function CountryFieldHelp({
  result,
  column,
}: {
  result: StatementRows | null | undefined
  column?: string
}) {
  const matches = useMemo(() => {
    const index = result?.columns.findIndex((c) => c.name === column) ?? -1
    return result?.rows.length && index >= 0
      ? matchCountryValues(result.rows, index)
      : undefined
  }, [result, column])
  return (
    <>
      <Text size="xs" color="contentSecondary">
        {COUNTRY_FORMAT}
      </Text>
      {matches && (
        <MatchNotice>
          <CountryMatchStatus
            warning={matches.unmatched.length > 0}
            message={countryMatchMessage(matches)}
          />
        </MatchNotice>
      )}
    </>
  )
}
