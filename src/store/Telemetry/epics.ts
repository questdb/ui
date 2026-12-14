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
  ignoreElements,
  map,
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
} from "../../types"
import { fromFetch } from "../../utils/fromFetch"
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
import { completeBatch, usageQuery } from "./usage"

const sessionEnded$ = new Observable<void>((subscriber) =>
  authSessionState.onEnd(() => subscriber.next()),
)

const MAX_RETRIES = 5
const RETRY_BASE_DELAY_MS = 1000
const RETRY_MAX_DELAY_MS = 30000
const TELEMETRY_INTERVAL_MS = 36e5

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
      if (response.type === QuestDB.Type.DQL && response.data[0]) {
        return of(actions.telemetry.setConfig(response.data[0]))
      }

      return EMPTY
    }),
  )

class UploadError extends Error {}

const sendUsage = (
  id: string,
  { columns, dataset }: Pick<QuestDB.RawDqlResult, "columns" | "dataset">,
) =>
  // A restart during the query or retry backoff can change consent or identity.
  defer(() => readTelemetryConfig(quest)).pipe(
    switchMap((config) => {
      if (!config || config.id !== id) return EMPTY
      if (!config.enabled) return of(false)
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
        return timer(
          Math.min(
            RETRY_BASE_DELAY_MS * 2 ** (attempt - 1),
            RETRY_MAX_DELAY_MS,
          ),
        )
      },
    }),
  )

const reportDelivery = () => {
  // Best effort only: a lost report must not retry an accepted upload or
  // prevent the next check. The quest client supplies src=con and auth.
  void quest
    .queryRaw("select 1", {
      ...TELEMETRY_QUERY_OPTIONS,
      telemetry: "delivered",
    })
    .catch(() => {})
}

// Emit true only after a complete check, false to stop on opt-out.
// An incomplete check completes without emitting, so fallback stays active.
const sendBatches = (id: string, since?: string): Observable<boolean> =>
  defer(() => quest.queryRaw(usageQuery(since), TELEMETRY_QUERY_OPTIONS)).pipe(
    switchMap((result) => {
      if (result.type !== QuestDB.Type.DQL) return EMPTY
      const batch = completeBatch(result)
      if (!batch) return EMPTY
      if (!batch.dataset.length) return of(true)

      return sendUsage(id, batch).pipe(
        switchMap((sent) =>
          sent && batch.next ? sendBatches(id, batch.next) : of(sent),
        ),
      )
    }),
  )

const usageLoop = () =>
  defer(() => readTelemetryConfig(quest)).pipe(
    switchMap((config) => {
      if (!config) return EMPTY
      if (!config.enabled) return of(false)
      return getTelemetryTimestamp(config).pipe(
        switchMap((since) => sendBatches(config.id, since)),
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
    tap(reportDelivery),
  )

export const startTelemetry: Epic<StoreAction, TelemetryAction, StoreShape> = (
  action$,
) =>
  action$.pipe(
    ofType<StoreAction, TelemetryAT.SET_CONFIG>(TelemetryAT.SET_CONFIG),
    switchMap(({ payload: config }) =>
      merge(
        from(sendServerInfoTelemetry(config)).pipe(
          tap((sent) => {
            if (sent && !config.enabled) reportDelivery()
          }),
          catchError(() => EMPTY),
        ),
        config.enabled ? usageLoop() : EMPTY,
      ).pipe(ignoreElements(), takeUntil(sessionEnded$)),
    ),
  )

export default [
  getServerInfo,
  ...(import.meta.env.MODE === "development" ? [] : [startTelemetry]),
]
