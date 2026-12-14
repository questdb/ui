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

import { Epic, ofType } from "redux-observable"
import {
  delay,
  map,
  switchMap,
  withLatestFrom,
  retry,
  tap,
  catchError,
  takeUntil,
} from "rxjs/operators"
import { defer, EMPTY, from, NEVER, of, timer, Observable } from "rxjs"
import { authSessionState } from "../../modules/OAuth2/authSessionState"
import { isSessionEnded } from "../../modules/OAuth2/session"

const sessionEnded$ = new Observable<void>((subscriber) =>
  authSessionState.onEnd(() => subscriber.next()),
)

const MAX_RETRIES = 5
const RETRY_BASE_DELAY_MS = 1000
const RETRY_MAX_DELAY_MS = 30000
const TELEMETRY_INTERVAL_MS = 36e5 // 1 hour

import { API, TelemetryTable } from "../../consts"
import actions from "../actions"
import selectors from "../selectors"
import {
  StoreAction,
  StoreShape,
  TelemetryAction,
  TelemetryAT,
  TelemetryConfigShape,
} from "../../types"

import { fromFetch } from "../../utils"
import * as QuestDB from "../../utils/questdb"
import { questClient as quest } from "../../utils/questdb/queryClient"
import {
  sendServerInfoTelemetry,
  getTelemetryTimestamp,
} from "../../utils/telemetry"

import {
  queryTelemetryConfig,
  readTelemetryConfig,
  TELEMETRY_QUERY_OPTIONS,
  TELEMETRY_STARTUP_QUERY_OPTIONS,
} from "../../utils/telemetryQueries"

export const getServerInfo: Epic<StoreAction, TelemetryAction, StoreShape> = (
  action$,
) =>
  action$.pipe(
    ofType<StoreAction, TelemetryAT.START>(TelemetryAT.START),
    switchMap(() =>
      from(queryTelemetryConfig(quest, TELEMETRY_STARTUP_QUERY_OPTIONS)).pipe(
        // Keep the root epic alive so a later login/START can retry.
        catchError(() => EMPTY),
        takeUntil(sessionEnded$),
      ),
    ),
    switchMap((response) => {
      if (response.type === QuestDB.Type.DQL) {
        return of(actions.telemetry.setConfig(response.data[0]))
      }

      return NEVER
    }),
  )

export const getLatestTelemetryTimestamp: Epic<
  StoreAction,
  TelemetryAction,
  StoreShape
> = (action$, state$) =>
  action$.pipe(
    ofType<StoreAction, TelemetryAT.SET_CONFIG>(TelemetryAT.SET_CONFIG),
    withLatestFrom(state$),
    switchMap(([_, state]) => {
      const serverInfo = selectors.telemetry.getConfig(state)
      if (serverInfo) {
        void sendServerInfoTelemetry(serverInfo)
      }
      return getTelemetryTimestamp(serverInfo).pipe(takeUntil(sessionEnded$))
    }),
    map((response) => {
      // The reducer supplies a default cursor if /config has no history.
      return actions.telemetry.setRemoteConfig(
        response.error ? {} : response.data,
      )
    }),
  )

const singleLine = (query: string) => query.replace(/\s+/g, " ").trim()

const newestUsageRowQuery = (since: string) =>
  singleLine(`
    SELECT max(created) FROM (
      SELECT max(created) created FROM ${TelemetryTable.MAIN}
      WHERE created > '${since}'
      UNION ALL
      SELECT max(created) created FROM ${TelemetryTable.WAL}
      WHERE created > '${since}' and rowCount > 0
    )
  `)

const usageQuery = (since: string, until: string) => {
  const inBatch = `created > '${since}' and created <= '${until}'`
  return singleLine(`
    with tel as (
      SELECT cast(created as long), event, origin
      FROM ${TelemetryTable.MAIN}
      WHERE ${inBatch}
      LIMIT -10000
    )
    SELECT cast(created as long), cast(1000 as short), cast(case when sm >= 0 then sm else 32767 end as short) FROM (
      SELECT created, cast(ceil(sum(rowCount) / 1000.0) as short) sm
      FROM ${TelemetryTable.WAL}
      WHERE ${inBatch} and rowCount > 0
      SAMPLE BY 1h align to calendar
    )
    UNION ALL
    SELECT cast(created as long), cast(2000 as short), cast(case when sm >= 0 then sm else 32767 end as short) FROM (
      SELECT created, cast(count() as short) sm
      FROM ${TelemetryTable.WAL}
      WHERE ${inBatch} and rowCount > 0
      SAMPLE BY 1h align to calendar
    )
    UNION ALL
    SELECT cast(created as long), cast(3000 as short), cast(case when sm >= 0 then sm else 32767 end as short) FROM (
      SELECT created, cast(max(latency) / 1000.0 as short) sm
      FROM ${TelemetryTable.WAL}
      WHERE ${inBatch} and rowCount > 0
      SAMPLE BY 1h align to calendar
    )
    UNION ALL
    SELECT * FROM tel
  `)
}

const readUsageBatch = async (lastUpdated?: string) => {
  if (!lastUpdated) return { type: "skip" as const }

  const config = await readTelemetryConfig(quest)
  if (!config) return { type: "skip" as const }
  if (!config.enabled) return { type: "stop" as const }

  // The last upload row can be a WAL hour bucket. Use the newest source
  // TIMESTAMP instead, keeping all six fractional digits without a JS Date.
  const since = QuestDB.escapeSqlLiteral(lastUpdated)
  const latest = await quest.queryRaw(
    newestUsageRowQuery(since),
    TELEMETRY_QUERY_OPTIONS,
  )
  const until = latest.type === QuestDB.Type.DQL ? latest.dataset[0]?.[0] : null
  if (typeof until !== "string") return { type: "skip" as const }

  const result = await quest.queryRaw(
    usageQuery(since, QuestDB.escapeSqlLiteral(until)),
    TELEMETRY_QUERY_OPTIONS,
  )
  if (result.type !== QuestDB.Type.DQL || result.count === 0) {
    return { type: "skip" as const }
  }
  return { type: "send" as const, config, result, until }
}

const sendUsage = (
  { id, version, os, package: pkg }: TelemetryConfigShape,
  { columns, dataset }: Pick<QuestDB.RawDqlResult, "columns" | "dataset">,
) =>
  defer(() =>
    fromFetch<{ _: void }>(
      `${API}/add`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          columns,
          dataset,
          id,
          version,
          os,
          package: pkg,
        }),
      },
      false,
    ),
  ).pipe(
    tap((response) => {
      if (response.error) throw new Error("Telemetry request failed")
    }),
    retry({
      count: MAX_RETRIES,
      delay: (_, attempt) =>
        timer(
          Math.min(
            RETRY_BASE_DELAY_MS * 2 ** (attempt - 1),
            RETRY_MAX_DELAY_MS,
          ),
        ),
    }),
  )

export const startTelemetry: Epic<StoreAction, TelemetryAction, StoreShape> = (
  action$,
  state$,
) =>
  action$.pipe(
    ofType<StoreAction, TelemetryAT.SET_REMOTE_CONFIG>(
      TelemetryAT.SET_REMOTE_CONFIG,
    ),
    withLatestFrom(state$),
    switchMap(([_, state]) => {
      const remoteConfig = selectors.telemetry.getRemoteConfig(state)
      return from(readUsageBatch(remoteConfig?.lastUpdated)).pipe(
        switchMap((batch) => {
          if (batch.type === "stop") return EMPTY
          if (batch.type === "skip") return of(remoteConfig)
          return sendUsage(batch.config, batch.result).pipe(
            map(() => ({ ...remoteConfig, lastUpdated: batch.until })),
          )
        }),
        // On transient failures retry next hour from the same cursor.
        catchError((error: unknown) =>
          error &&
          typeof error === "object" &&
          (("status" in error && error.status === 401) || isSessionEnded(error))
            ? EMPTY
            : of(remoteConfig),
        ),
        delay(TELEMETRY_INTERVAL_MS),
        takeUntil(sessionEnded$),
        map((cfg) => actions.telemetry.setRemoteConfig(cfg ?? {})),
      )
    }),
  )

export default [
  getServerInfo,
  ...(import.meta.env.MODE === "development"
    ? []
    : [getLatestTelemetryTimestamp, startTelemetry]),
]
