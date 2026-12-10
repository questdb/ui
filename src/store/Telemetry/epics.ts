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
  retryWhen,
  tap,
  catchError,
  scan,
  delayWhen,
  takeUntil,
} from "rxjs/operators"
import {
  defer,
  EMPTY,
  from,
  NEVER,
  of,
  timer,
  throwError,
  Observable,
} from "rxjs"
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
  readTelemetryConsent,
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
      // Start the loop even if fetching remote config fails.
      // startTelemetry will handle missing lastUpdated by scheduling next check.
      return actions.telemetry.setRemoteConfig(
        response.error ? {} : response.data,
      )
    }),
  )

const singleLine = (query: string) => query.replace(/\s+/g, " ").trim()

const newestUsageRowQuery = (since: string) =>
  singleLine(`
    SELECT cast(max(created) as long) FROM (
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

// A batch ends at the newest row of both tables, read before the batch, so
// that the next batch, which starts after it, sends each row once.
const readBatchEnd = async (since: string) => {
  const result = await quest.queryRaw(
    newestUsageRowQuery(since),
    TELEMETRY_QUERY_OPTIONS,
  )
  const newestMicros =
    result.type === QuestDB.Type.DQL ? result.dataset[0]?.[0] : null
  if (newestMicros == null) return undefined
  // /exec returns the long microseconds as a string for the console. Rounded
  // down, the rest of that millisecond goes to the next batch.
  return new Date(Math.floor(Number(newestMicros) / 1000)).toISOString()
}

const readUsageBatch = async (since: string) => {
  const consent = await readTelemetryConsent(quest)
  if (consent.status === "withdrawn") return { type: "stop" as const }
  if (consent.status === "unknown") return { type: "skip" as const }
  const until = await readBatchEnd(since)
  if (!until) return { type: "skip" as const }
  const result = await quest.queryRaw(
    usageQuery(since, until),
    TELEMETRY_QUERY_OPTIONS,
  )
  if (result.type !== QuestDB.Type.DQL || result.count === 0) {
    return { type: "skip" as const }
  }
  return { type: "send" as const, config: consent.config, result, until }
}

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

      if (!remoteConfig?.lastUpdated) {
        // No lastUpdated yet, schedule next check in 1 hour
        return of({ type: "skip" as const, remoteConfig })
      }

      const since = new Date(remoteConfig.lastUpdated).toISOString()
      return from(readUsageBatch(since)).pipe(
        map((batch) => ({ ...batch, remoteConfig })),
        // Keep the root listener alive for a later login, but stop the old
        // session's loop on authentication failure. Transient failures retry.
        catchError((error: unknown) =>
          error &&
          typeof error === "object" &&
          (("status" in error && error.status === 401) || isSessionEnded(error))
            ? of({ type: "stop" as const })
            : of({ type: "skip" as const, remoteConfig }),
        ),
        takeUntil(sessionEnded$),
      )
    }),
    switchMap((payload) => {
      if (payload.type === "stop") return EMPTY

      if (payload.type === "skip") {
        return of(null).pipe(
          delay(TELEMETRY_INTERVAL_MS),
          takeUntil(sessionEnded$),
          map(() =>
            actions.telemetry.setRemoteConfig(payload.remoteConfig ?? {}),
          ),
        )
      }

      const { config, result, until, remoteConfig } = payload
      return defer(() =>
        fromFetch<{ _: void }>(
          `${API}/add`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              columns: result.columns,
              dataset: result.dataset,
              id: config.id,
              version: config.version,
              os: config.os,
              package: config.package,
            }),
          },
          false,
        ),
      ).pipe(
        tap((response) => {
          if (response.error) {
            throw new Error("Telemetry request failed")
          }
        }),
        retryWhen((errors) =>
          errors.pipe(
            scan((retryCount) => retryCount + 1, 0),
            delayWhen((retryCount) => {
              if (retryCount > MAX_RETRIES) {
                return throwError(() => new Error("Max retries exceeded"))
              }
              const delayMs = Math.min(
                RETRY_BASE_DELAY_MS * Math.pow(2, retryCount - 1),
                RETRY_MAX_DELAY_MS,
              )
              return timer(delayMs)
            }),
          ),
        ),
        map(() => ({ ...remoteConfig, lastUpdated: until })),
        catchError(() => of(remoteConfig)),
        delay(TELEMETRY_INTERVAL_MS),
        takeUntil(sessionEnded$),
        map((cfg) => actions.telemetry.setRemoteConfig(cfg)),
      )
    }),
  )

export default [
  getServerInfo,
  ...(import.meta.env.MODE === "development"
    ? []
    : [getLatestTelemetryTimestamp, startTelemetry]),
]
