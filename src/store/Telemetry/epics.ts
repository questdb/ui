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
import { defer, EMPTY, from, merge, of, timer, Observable } from "rxjs"
import {
  catchError,
  filter,
  finalize,
  ignoreElements,
  map,
  mergeMap,
  repeat,
  retry,
  share,
  switchMap,
  takeUntil,
  takeWhile,
  tap,
  timeout,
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
  TelemetryDisableReason,
} from "../../types"
import { fromFetch } from "../../utils/fromFetch"
import * as QuestDB from "../../utils/questdb"
import { questClient as quest } from "../../utils/questdb/queryClient"
import {
  sendServerInfoTelemetry,
  getTelemetryTimestamp,
} from "../../utils/telemetry"
import {
  getTelemetryDisableReason,
  readTelemetryConfig,
  reportTelemetryDelivered,
  TELEMETRY_STARTUP_QUERY_OPTIONS,
  type TelemetryConfigReadResult,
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
// Bound the cursor lookup and the entire metadata attempt (including retries)
// so a stalled collector cannot hold the next hourly check indefinitely.
const COLLECTOR_TIMEOUT_MS = 60_000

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
      actions.telemetry.setConfig(
        current.config,
        current.walTable,
        getTelemetryDisableReason(current),
      ),
    ),
  )

class UploadError extends Error {}

type UsageOutcome =
  | { kind: "delivered" }
  | { kind: "stop" }
  | {
      kind: "disabled"
      config?: TelemetryConfigShape
      disableReason?: TelemetryDisableReason
    }

const sendUsage = (
  id: string,
  walTable: string,
  { columns, dataset }: Pick<QuestDB.RawDqlResult, "columns" | "dataset">,
) =>
  // A restart during the query or retry backoff can change consent or identity.
  defer(() => readTelemetryConfig(quest)).pipe(
    switchMap((current) => {
      if (!current.config?.enabled) {
        return of<UsageOutcome>({
          kind: "disabled",
          config: current.config,
          disableReason: getTelemetryDisableReason(current),
        })
      }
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
        map((response): UsageOutcome => {
          if (response.error) throw new UploadError("Telemetry request failed")
          return { kind: "delivered" }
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

const createMetadataSender = () => {
  let pending = false
  let lastSentAt: number | undefined
  return (config: TelemetryConfigShape) =>
    defer(() => {
      if (
        pending ||
        (lastSentAt !== undefined &&
          Date.now() - lastSentAt < METADATA_INTERVAL_MS)
      )
        return EMPTY
      const controller = new AbortController()
      pending = true
      return from(
        sendServerInfoTelemetry(config, quest, controller.signal),
      ).pipe(
        timeout(COLLECTOR_TIMEOUT_MS),
        finalize(() => {
          controller.abort()
          pending = false
        }),
      )
    }).pipe(
      tap((sent) => {
        if (!sent) return
        lastSentAt = Date.now()
        reportTelemetryDelivered(quest)
      }),
      catchError(() => EMPTY),
      ignoreElements(),
    )
}

const handleUsageError = (error: unknown) =>
  error &&
  typeof error === "object" &&
  (("status" in error && error.status === 401) || isSessionEnded(error))
    ? of<UsageOutcome>({ kind: "stop" })
    : EMPTY

const usageLoop = (
  sendMetadata: ReturnType<typeof createMetadataSender>,
  initialConfig: TelemetryConfigShape,
  initialWalTable?: string,
) => {
  let first = true
  return defer(() => {
    if (!first) return readTelemetryConfig(quest)
    first = false
    return of<TelemetryConfigReadResult>({
      config: initialConfig,
      walTable: initialWalTable,
      disabledCompletely: false,
      telemetryEnabled: initialConfig.enabled,
    })
  }).pipe(
    switchMap((current) => {
      if (!current.config?.enabled) {
        return of<UsageOutcome>({
          kind: "disabled",
          config: current.config,
          disableReason: getTelemetryDisableReason(current),
        })
      }
      const { config, walTable } = current
      if (!walTable) return sendMetadata(config)
      return merge(
        sendMetadata(config),
        getTelemetryTimestamp(config).pipe(
          timeout(COLLECTOR_TIMEOUT_MS),
          switchMap((since) => readBatch(quest, walTable, since)),
          switchMap((batch) => {
            // Only a verified empty check or a successful upload reports delivery.
            if (!batch) return EMPTY
            return batch.dataset.length
              ? sendUsage(config.id, walTable, batch)
              : of<UsageOutcome>({ kind: "delivered" })
          }),
          // A failed cursor lookup must not cancel a pending metadata retry.
          catchError(handleUsageError),
        ),
      )
    }),
    catchError(handleUsageError),
    // Wait after completion; never overlap cycles or retain a browser cursor.
    repeat({ delay: TELEMETRY_INTERVAL_MS }),
    takeWhile((outcome) => outcome.kind === "delivered", true),
    tap((outcome) => {
      if (outcome.kind === "delivered") reportTelemetryDelivered(quest)
    }),
    filter(
      (outcome): outcome is Extract<UsageOutcome, { kind: "disabled" }> =>
        outcome.kind === "disabled",
    ),
    map((outcome) =>
      actions.telemetry.syncConfig(outcome.config, outcome.disableReason),
    ),
  )
}

export const startTelemetry: Epic<StoreAction, TelemetryAction, StoreShape> = (
  action$,
) => {
  const config$ = action$.pipe(
    ofType<StoreAction, TelemetryAT.SET_CONFIG>(TelemetryAT.SET_CONFIG),
    // Startup and hourly checks share one success clock per config load.
    map((action) => ({ ...action, sendMetadata: createMetadataSender() })),
    share(),
  )
  const sync$ = action$.pipe(
    ofType<StoreAction, TelemetryAT.SYNC_CONFIG>(TelemetryAT.SYNC_CONFIG),
    share(),
  )
  const syncDisabled$ = sync$.pipe(filter((action) => !action.payload?.enabled))
  const syncCompletelyOff$ = sync$.pipe(
    filter((action) => action.payload === undefined),
  )

  // Retry can reload the same config while an earlier metadata upload is
  // still in flight. Report both successes, but keep only one usage loop.
  const metadata$ = config$.pipe(
    mergeMap(({ payload: config, sendMetadata }) =>
      config
        ? sendMetadata(config).pipe(
            takeUntil(sessionEnded$),
            takeUntil(syncCompletelyOff$),
            takeUntil(
              config$.pipe(filter((next) => next.payload?.id !== config.id)),
            ),
          )
        : EMPTY,
    ),
  )
  const usage$ = config$.pipe(
    switchMap(({ payload: config, walTable, sendMetadata }) =>
      config?.enabled
        ? usageLoop(sendMetadata, config, walTable).pipe(
            takeUntil(sessionEnded$),
            takeUntil(syncDisabled$),
          )
        : EMPTY,
    ),
  )
  return merge(metadata$, usage$)
}

export default [
  getServerInfo,
  ...(import.meta.env.MODE === "development" ? [] : [startTelemetry]),
]
