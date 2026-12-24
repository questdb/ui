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
import { defer, EMPTY, merge, of, timer, Observable } from "rxjs"
import {
  catchError,
  filter,
  ignoreElements,
  map,
  mergeMap,
  repeat,
  retry,
  switchMap,
  takeUntil,
  takeWhile,
  tap,
} from "rxjs/operators"
import { API } from "../../consts"
import { authSessionState } from "../../modules/OAuth2/authSessionState"
import { isSessionEnded } from "../../modules/OAuth2/session"
import actions from "../actions"
import {
  StoreAction,
  StoreShape,
  TelemetryAction,
  TelemetryAT,
  TelemetryConfigShape,
} from "../../types"
import { fromFetch } from "../../utils/fromFetch"
import * as QuestDB from "../../utils/questdb"
import { questClient as quest } from "../../utils/questdb/queryClient"
import {
  sendServerInfoTelemetry,
  getTelemetryTimestamp,
} from "../../utils/telemetry"
import {
  readTelemetryConfig,
  reportTelemetryDelivered,
  TELEMETRY_STARTUP_QUERY_OPTIONS,
} from "../../utils/telemetryQueries"
import { readBatch } from "./usage"

const sessionEnded$ = new Observable<void>((subscriber) =>
  authSessionState.onEnd(() => subscriber.next()),
)

const MAX_RETRIES = 5
const RETRY_BASE_DELAY_MS = 1000
const RETRY_MAX_DELAY_MS = 30000
const TELEMETRY_INTERVAL_MS = 36e5
const METADATA_INTERVAL_MS = 24 * TELEMETRY_INTERVAL_MS

const retryDelay = (attempt: number) =>
  timer(Math.min(RETRY_BASE_DELAY_MS * 2 ** (attempt - 1), RETRY_MAX_DELAY_MS))

const isConnectionError = (error: unknown) =>
  !!error &&
  typeof error === "object" &&
  "connectionError" in error &&
  error.connectionError === true

export const getServerInfo: Epic<StoreAction, TelemetryAction, StoreShape> = (
  action$,
) =>
  action$.pipe(
    ofType<StoreAction, TelemetryAT.START>(TelemetryAT.START),
    switchMap(() =>
      defer(() =>
        readTelemetryConfig(quest, TELEMETRY_STARTUP_QUERY_OPTIONS),
      ).pipe(
        // Without the config, Metrics stays unavailable until the next login.
        retry({
          count: MAX_RETRIES,
          delay: (error: unknown, attempt) => {
            if (!isConnectionError(error)) throw error
            return retryDelay(attempt)
          },
        }),
        // Keep the root epic alive so a later login/START can retry.
        catchError(() => EMPTY),
        takeUntil(sessionEnded$),
      ),
    ),
    map((current) =>
      actions.telemetry.setConfig(current?.config, current?.walTable),
    ),
  )

class UploadError extends Error {}

const sendUsage = (
  id: string,
  walTable: string,
  { columns, dataset }: Pick<QuestDB.RawDqlResult, "columns" | "dataset">,
) =>
  // A restart during the query or retry backoff can change consent or identity.
  defer(() => readTelemetryConfig(quest)).pipe(
    switchMap((current) => {
      if (!current?.config.enabled) return of(false)
      const { config } = current
      if (config.id !== id || current.walTable !== walTable) return EMPTY
      const { version, os, package: pkg } = config
      return fromFetch<{ _: void }>(
        `${API}/add`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            sender: "console",
            columns,
            dataset,
            id,
            version,
            os,
            package: pkg,
          }),
        },
        false,
      ).pipe(
        map((response) => {
          if (response.error) throw new UploadError("Telemetry request failed")
          return true
        }),
      )
    }),
    retry({
      count: MAX_RETRIES,
      delay: (error: unknown, attempt) => {
        if (!(error instanceof UploadError)) throw error
        return retryDelay(attempt)
      },
    }),
  )

const sendMetadata = (config: TelemetryConfigShape) =>
  defer(() => sendServerInfoTelemetry(config, quest)).pipe(
    tap((sent) => {
      if (sent) reportTelemetryDelivered(quest)
    }),
    catchError(() => EMPTY),
    ignoreElements(),
  )

const usageLoop = (
  initialConfig: TelemetryConfigShape,
  initialWalTable?: string,
) => {
  let first = true
  // The server skips its daily metadata upload while this page reports
  // deliveries. metadata$ uploads metadata when this loop starts.
  let metadataSentAt = Date.now()
  const dailyMetadata = (config: TelemetryConfigShape) => {
    if (Date.now() - metadataSentAt < METADATA_INTERVAL_MS) return EMPTY
    metadataSentAt = Date.now()
    return sendMetadata(config)
  }
  return defer(() => {
    if (!first) return readTelemetryConfig(quest)
    first = false
    return of({ config: initialConfig, walTable: initialWalTable })
  }).pipe(
    switchMap((current) => {
      if (!current?.config.enabled) return of(false)
      const { config, walTable } = current
      if (!walTable) return dailyMetadata(config)
      return merge(
        dailyMetadata(config),
        getTelemetryTimestamp(config).pipe(
          switchMap((since) => readBatch(quest, walTable, since)),
          switchMap((batch) => {
            // Only a verified empty check or a successful upload reports delivery.
            if (!batch) return EMPTY
            return batch.dataset.length
              ? sendUsage(config.id, walTable, batch)
              : of(true)
          }),
        ),
      )
    }),
    catchError((error: unknown) =>
      error &&
      typeof error === "object" &&
      (("status" in error && error.status === 401) || isSessionEnded(error))
        ? of(false)
        : EMPTY,
    ),
    // Wait after completion; never overlap cycles or retain a browser cursor.
    repeat({ delay: TELEMETRY_INTERVAL_MS }),
    takeWhile((enabled) => enabled),
    tap(() => reportTelemetryDelivered(quest)),
  )
}

export const startTelemetry: Epic<StoreAction, TelemetryAction, StoreShape> = (
  action$,
) => {
  const config$ = action$.pipe(
    ofType<StoreAction, TelemetryAT.SET_CONFIG>(TelemetryAT.SET_CONFIG),
  )

  // Retry can reload the same config while an earlier metadata upload is
  // still in flight. Report both successes, but keep only one usage loop.
  const metadata$ = config$.pipe(
    mergeMap(({ payload: config }) =>
      config
        ? sendMetadata(config).pipe(
            takeUntil(sessionEnded$),
            takeUntil(
              config$.pipe(filter((next) => next.payload?.id !== config.id)),
            ),
          )
        : EMPTY,
    ),
  )
  const usage$ = config$.pipe(
    switchMap(({ payload: config, walTable }) =>
      config?.enabled
        ? usageLoop(config, walTable).pipe(takeUntil(sessionEnded$))
        : EMPTY,
    ),
  )
  return merge(metadata$, usage$).pipe(ignoreElements())
}

export default [
  getServerInfo,
  ...(import.meta.env.MODE === "development" ? [] : [startTelemetry]),
]
