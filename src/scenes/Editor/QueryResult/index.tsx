/*******************************************************************************
 *     ___                  _   ____  ____
 *    / _ \ _   _  ___  ___| |_|  _ \| __ )
 *   | | | | | | |/ _ \/ __| __| | | |  _ \
 *   | |_| | |_| |  __/\__ \ |_| |_| | |_) |
 *    \__\_\\__,_|\___||___/\__|____/|____/
 *
 *  Copyright (c) 2014-2019 Appsicle
 *  Copyright (c) 2019-2022 QuestDB
 *
 *  Licensed under the Apache License, Version 2.0 (the "License");
 *  you may not use this file except in compliance with the License.
 *  You may obtain a copy of the License at
 *
 *  http://www.apache.org/licenses/LICENSE-2.0
 *
 *  Unless required by applicable law or agreed to in writing, software
 *  distributed under the License is distributed on an "AS IS" BASIS,
 *  WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 *  See the License for the specific language governing permissions and
 *  limitations under the License.
 *
 ******************************************************************************/

import React from "react"
import styled from "styled-components"

import {
  collapseTransition,
  Text,
  TransitionDuration,
} from "../../../components"
import { color, Timings } from "../../../utils"

type Props = Timings &
  Readonly<{
    count: number
    rowCount: number
    totalRowCount?: number
  }>

const Wrapper = styled.div`
  display: flex;
  align-items: center;
  overflow: hidden;
  ${collapseTransition};

  svg {
    margin-right: 0.2rem;
    color: ${color("contentPrimary")};
  }
`

const Details = styled.div`
  display: flex;
`

const DetailsColumn = styled.div`
  margin-left: 1rem;
`

const DetailsText = styled(Text)`
  margin-right: 0.5rem;
`

const TruncatedTag = styled.span`
  color: ${color("statusWarning")};
`

const roundTiming = (time: number): number =>
  Math.round((time + Number.EPSILON) * 100) / 100

const addColor = (timing: string) => {
  if (timing === "0") {
    return <Text color="contentSecondary">0</Text>
  }

  return <Text color="statusWarning">{timing}</Text>
}

export const formatTiming = (nanos: number) => {
  if (nanos === 0) {
    return "0"
  }

  if (nanos > 1e9) {
    return `${roundTiming(nanos / 1e9)}s`
  }

  if (nanos > 1e6) {
    return `${roundTiming(nanos / 1e6)}ms`
  }

  if (nanos > 1e3) {
    return `${roundTiming(nanos / 1e3)}μs`
  }

  return `${nanos}ns`
}

export const formatScriptRunSummary = (
  duration: number,
  successful: number,
  failed: number,
  completed: boolean,
) => {
  if (!completed && successful + failed === 0) {
    return "Stopped before running any query"
  }
  const prefix = completed
    ? `Running completed in ${formatTiming(duration)} with`
    : "Stopped after running"
  const counts = [
    successful > 0 ? `${successful} successful` : "",
    failed > 0 ? `${failed} failed` : "",
  ].filter(Boolean)
  const noun = successful + failed > 1 ? "queries" : "query"
  return `${prefix} ${counts.join(" and ")} ${noun}`
}

const QueryResult = ({
  compiler,
  authentication,
  count,
  execute,
  fetch,
  rowCount,
  totalRowCount,
}: Props) => {
  const truncated =
    typeof totalRowCount === "number" && totalRowCount > rowCount
  return (
    <Wrapper _height={95} duration={TransitionDuration.FAST}>
      <div>
        <Text color="contentSecondary">
          {truncated ? (
            <>
              {rowCount.toLocaleString()} of {totalRowCount.toLocaleString()}{" "}
              rows in&nbsp;{formatTiming(fetch)}&nbsp;
              <TruncatedTag>(truncated)</TruncatedTag>
            </>
          ) : (
            <>
              {rowCount.toLocaleString()} row
              {rowCount > 1 || rowCount === 0 ? "s" : ""} in&nbsp;
              {formatTiming(fetch)}
            </>
          )}
        </Text>
      </div>

      <Details>
        <DetailsColumn>
          <DetailsText color="contentPrimary">
            Execute: {addColor(formatTiming(execute))}
          </DetailsText>
          <DetailsText color="contentPrimary">
            Network:&nbsp;
            {addColor(formatTiming(fetch - execute))}
          </DetailsText>
          <DetailsText color="contentPrimary">
            Total:&nbsp;
            {addColor(formatTiming(fetch))}
          </DetailsText>
        </DetailsColumn>
        <DetailsColumn>
          <DetailsText align="right" color="contentSecondary" size="sm">
            Count: {formatTiming(count)}
          </DetailsText>
          <DetailsText align="right" color="contentSecondary" size="sm">
            Authentication: {formatTiming(authentication)}
          </DetailsText>
          <DetailsText align="right" color="contentSecondary" size="sm">
            Compile: {formatTiming(compiler)}
          </DetailsText>
        </DetailsColumn>
      </Details>
    </Wrapper>
  )
}

export default QueryResult
