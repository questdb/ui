import React, { useMemo } from "react"
import styled, { useTheme } from "styled-components"
import { QuestionIcon, WarningIcon, XCircleIcon } from "@phosphor-icons/react"
import { IconButton, Text, Tooltip } from "../../../../components"
import { useToggletip } from "../../../../components/Tooltip/useToggletip"
import {
  FieldGroup,
  FieldLabel,
  SectionTitle,
  SettingsSection,
} from "./chartSettingsStyles"
import { CodeEditorField } from "./CodeEditorField"
import { parseCustomJson } from "./drawSettings"
import type { StatementRows } from "../visuals/statementRows"
import {
  prepareCustomOption,
  problemsOf,
} from "../customChart/prepareCustomOption"
import type { RenderProblem } from "../renderReports"
import {
  customSeriesCount,
  hasCustomGraphics,
} from "../customChart/buildCustomOption"
import { NO_CUSTOM_SERIES } from "../customChart/customOutcome"

const Help = styled.span`
  display: grid;
  gap: 0.8rem;
  font-size: 1.2rem;
  line-height: 1.45;

  strong {
    color: ${({ theme }) => theme.color.contentPrimary};
    font-weight: 600;
  }

  code {
    padding: 0 0.3rem;
    border-radius: 0.3rem;
    font-family: ${({ theme }) => theme.fontMonospace};
    font-size: 1.1rem;
    color: ${({ theme }) => theme.color.contentPrimary};
    background: ${({ theme }) => theme.color.surfaceRaised};
  }
`

const Problems = styled.ul`
  display: flex;
  flex-direction: column;
  gap: 0.6rem;
  margin: 0;
  padding: 0;
  list-style: none;
`

const Problem = styled.li<{ $error: boolean }>`
  display: grid;
  grid-template-columns: 1.4rem minmax(0, 1fr);
  gap: 0.6rem;
  font-size: 1.2rem;
  line-height: 1.4;
  color: ${({ theme, $error }) =>
    $error ? theme.color.statusDanger : theme.color.contentPrimary};

  svg {
    margin-top: 0.15rem;
    color: ${({ theme, $error }) =>
      $error ? theme.color.statusDanger : theme.color.statusWarning};
  }

  code {
    font-family: ${({ theme }) => theme.fontMonospace};
    font-size: 1.1rem;
    color: ${({ theme, $error }) =>
      $error ? "inherit" : theme.color.contentSecondary};
  }
`

const TitleGroup = styled.span`
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
`

const JsonSpecHelp = () => {
  const { tooltipProps, triggerProps } = useToggletip()

  return (
    <Tooltip
      {...tooltipProps}
      placement="bottom-start"
      maxWidth="32rem"
      onEscapeKeyDown={(event) => {
        tooltipProps.onEscapeKeyDown()
        event.stopPropagation()
      }}
      content={
        <Help>
          <span>
            The console supplies the query results. In <code>series</code>,{" "}
            <code>&quot;datasetId&quot;: &quot;q0&quot;</code> uses the first
            query. Use <code>q1</code> for the second.
          </span>
          <span>
            In <code>encode</code>, set <code>x</code> and <code>y</code> to
            column names from that query. For example, a query returning
            <code>ts</code> and <code>price</code> can use{" "}
            <code>{'{"x": "ts", "y": "price"}'}</code>.
          </span>
        </Help>
      }
    >
      <IconButton label="About the JSON spec" size="sm" {...triggerProps}>
        <QuestionIcon size={16} aria-hidden />
      </IconButton>
    </Tooltip>
  )
}

type Props = {
  json: string
  statements: (StatementRows | null)[]
  statementCount: number
  onChange: (json: string) => void
}

/** An ECharts option written as JSON, with what will happen to it. */
export const CustomOptionSettings: React.FC<Props> = ({
  json,
  statements,
  statementCount,
  onChange,
}) => {
  const theme = useTheme()
  const parsed = useMemo(() => parseCustomJson(json), [json])
  const problems = useMemo((): RenderProblem[] => {
    if (!parsed.ok) return []
    const prepared = prepareCustomOption(parsed.option, {
      colors: theme.color,
      statements,
      statementCount,
      live: false,
    })
    const diagnostics = problemsOf(prepared)
    if (
      customSeriesCount(prepared.built.option) === 0 &&
      !hasCustomGraphics(prepared.built.option.graphic) &&
      !diagnostics.some(({ severity }) => severity === "error")
    )
      diagnostics.push({
        path: "series",
        severity: "warning",
        message: NO_CUSTOM_SERIES,
      })
    return diagnostics
  }, [parsed, theme.color, statements, statementCount])

  return (
    <>
      <FieldGroup>
        <TitleGroup>
          <FieldLabel>JSON spec</FieldLabel>
          <JsonSpecHelp />
        </TitleGroup>
        <CodeEditorField
          value={json}
          onChange={onChange}
          language="json"
          ariaLabel="ECharts option"
          invalid={!parsed.ok && json.trim() !== ""}
        />
      </FieldGroup>

      <SettingsSection>
        <SectionTitle>Check</SectionTitle>
        {!parsed.ok ? (
          <Problems>
            <Problem $error>
              <XCircleIcon size={14} weight="fill" />
              <span>{parsed.error}</span>
            </Problem>
          </Problems>
        ) : problems.length === 0 ? (
          <Text color="contentSecondary" size="xs">
            No binding problems found. Data is evaluated when the chart draws.
          </Text>
        ) : (
          <Problems aria-label="Problems with the option">
            {problems.map((p) => (
              <Problem
                key={`${p.path ?? ""}:${p.message}`}
                $error={p.severity === "error"}
              >
                {p.severity === "error" ? (
                  <XCircleIcon size={14} weight="fill" />
                ) : (
                  <WarningIcon size={14} weight="fill" />
                )}
                <span>
                  {p.path && <code>{p.path}: </code>}
                  {p.message}
                </span>
              </Problem>
            ))}
          </Problems>
        )}
      </SettingsSection>
    </>
  )
}
