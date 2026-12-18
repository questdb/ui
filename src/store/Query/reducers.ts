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

import { QueryAction, QueryAT, QueryStateShape, RunningType } from "../../types"
import {
  NotificationType,
  type NotificationNamespaceKey,
  type NotificationShape,
  type QueryKey,
  type QueryNotifications,
} from "./types"
import type { InformationSchemaColumn } from "utils/questdb"
import { MAX_TRACKED_QUERY_EXECUTIONS } from "../../utils/queryExecutionKey"

export const initialState: QueryStateShape = {
  notifications: [],
  tables: [],
  columns: {},
  running: RunningType.NONE,
  queryNotifications: {},
  activeNotification: null,
  queriesToRun: [],
}

// Moving a query's notifications to another key or namespace can copy them.
// A copy of a running query's notification shows what that run shows next.
const settleCopies = (
  queryNotifications: Record<
    NotificationNamespaceKey,
    Record<QueryKey, QueryNotifications>
  >,
  running: NotificationShape,
  settle: (group: QueryNotifications) => QueryNotifications,
) => {
  for (const [namespace, groups] of Object.entries(queryNotifications)) {
    const copies = Object.entries(groups).filter(
      ([, group]) => group.latest === running,
    )
    if (copies.length === 0) continue
    const settled = { ...groups }
    for (const [key, group] of copies) settled[key as QueryKey] = settle(group)
    queryNotifications[namespace] = settled
  }
}

const query = (state = initialState, action: QueryAction): QueryStateShape => {
  switch (action.type) {
    case QueryAT.RECORD_QUERY_EXECUTION: {
      const counts = { ...state.executionCounts }
      const count = counts[action.payload] ?? 0
      delete counts[action.payload]
      counts[action.payload] = Math.min(2, count + 1)
      const keys = Object.keys(counts)
      if (keys.length > MAX_TRACKED_QUERY_EXECUTIONS) delete counts[keys[0]]
      return { ...state, executionCounts: counts }
    }
    case QueryAT.CLEAR_QUERY_EXECUTIONS:
      return { ...state, executionCounts: undefined }
    case QueryAT.ADD_NOTIFICATION: {
      const {
        query: queryText,
        isExplain = false,
        updateActiveNotification = true,
        bufferId,
      } = action.payload

      const notificationWithTimestamp = {
        ...action.payload,
        createdAt: action.payload.createdAt || new Date(),
      }
      const { bufferId: _, ...cleanNotification } = notificationWithTimestamp

      if (bufferId !== undefined) {
        const bufferNotifications = state.queryNotifications[bufferId] || {}
        const existingQueryNotifications = bufferNotifications[queryText] || {}
        const settle = (group: Partial<QueryNotifications>) => ({
          ...group,
          latest: cleanNotification,
          [isExplain ? "explain" : "regular"]: cleanNotification,
        })
        const queryNotifications = {
          ...state.queryNotifications,
          [bufferId]: {
            ...bufferNotifications,
            [queryText]: settle(existingQueryNotifications),
          },
        }
        const replaced = existingQueryNotifications.latest
        if (replaced?.type === NotificationType.LOADING) {
          settleCopies(queryNotifications, replaced, settle)
        }

        return {
          ...state,
          notifications: [...state.notifications, cleanNotification],
          queryNotifications,
          ...(updateActiveNotification
            ? { activeNotification: cleanNotification }
            : {}),
        }
      }

      return {
        ...state,
        notifications: [...state.notifications, cleanNotification],
        ...(updateActiveNotification
          ? { activeNotification: cleanNotification }
          : {}),
      }
    }

    case QueryAT.CLEANUP_NOTIFICATIONS: {
      return {
        ...state,
        notifications: [],
        queryNotifications: {},
        activeNotification: null,
      }
    }

    case QueryAT.CLEANUP_BUFFER_NOTIFICATIONS: {
      const { bufferId } = action.payload
      const bufferNotifications = state.queryNotifications[bufferId] || {}

      const filteredNotifications = state.notifications.filter(
        (notification) => !bufferNotifications[notification.query],
      )

      const updatedQueryNotifications = { ...state.queryNotifications }
      delete updatedQueryNotifications[bufferId]

      const updatedActiveNotification =
        state.activeNotification &&
        bufferNotifications[state.activeNotification.query]
          ? null
          : state.activeNotification

      return {
        ...state,
        notifications: filteredNotifications,
        queryNotifications: updatedQueryNotifications,
        activeNotification: updatedActiveNotification,
      }
    }

    case QueryAT.SET_ACTIVE_NOTIFICATION: {
      return {
        ...state,
        activeNotification: action.payload,
      }
    }

    case QueryAT.REMOVE_NOTIFICATION: {
      const { bufferId } = action
      const filteredNotifications = state.notifications.filter(
        (notification) => notification.query !== action.payload,
      )

      if (bufferId !== undefined) {
        const bufferNotifications = state.queryNotifications[bufferId] || {}
        const updatedBufferNotifications = { ...bufferNotifications }
        delete updatedBufferNotifications[action.payload]

        return {
          ...state,
          notifications: filteredNotifications,
          queryNotifications: {
            ...state.queryNotifications,
            [bufferId]: updatedBufferNotifications,
          },
        }
      }

      return {
        ...state,
        notifications: filteredNotifications,
      }
    }

    case QueryAT.UPDATE_NOTIFICATION_KEY: {
      const { oldKey, newKey, bufferId, preserveOldKey } = action.payload
      if (newKey === oldKey) {
        return { ...state }
      }

      if (bufferId !== undefined) {
        const bufferNotifications = state.queryNotifications[bufferId] || {}
        const updatedBufferNotifications = { ...bufferNotifications }

        const moved = updatedBufferNotifications[oldKey]
        const existing = updatedBufferNotifications[newKey]
        if (
          moved &&
          existing &&
          existing.latest.createdAt > moved.latest.createdAt
        ) {
          return state
        }

        if (moved) {
          updatedBufferNotifications[newKey] = moved
          if (!preserveOldKey) {
            delete updatedBufferNotifications[oldKey]
          }
        }

        const updatedNotifications = state.notifications.map((notification) =>
          notification.query === oldKey
            ? { ...notification, query: newKey }
            : notification,
        )

        const updatedActiveNotification =
          state.activeNotification?.query === oldKey
            ? { ...state.activeNotification, query: newKey }
            : state.activeNotification

        return {
          ...state,
          notifications: updatedNotifications,
          queryNotifications: {
            ...state.queryNotifications,
            [bufferId]: updatedBufferNotifications,
          },
          activeNotification: updatedActiveNotification,
        }
      }

      const updatedNotifications = state.notifications.map((notification) =>
        notification.query === oldKey
          ? { ...notification, query: newKey }
          : notification,
      )

      const updatedActiveNotification =
        state.activeNotification?.query === oldKey
          ? { ...state.activeNotification, query: newKey }
          : state.activeNotification

      return {
        ...state,
        notifications: updatedNotifications,
        activeNotification: updatedActiveNotification,
      }
    }

    case QueryAT.UPDATE_NOTIFICATION_KEYS: {
      const { updates, bufferId } = action.payload
      const effectiveUpdates = updates.filter(
        ({ oldKey, newKey }) => oldKey !== newKey,
      )
      if (effectiveUpdates.length === 0) return state

      const bufferNotifications = state.queryNotifications[bufferId] || {}
      const updatedBufferNotifications = { ...bufferNotifications }
      const keyMap = new Map(
        effectiveUpdates.map(({ oldKey, newKey }) => [oldKey, newKey]),
      )

      // Vacate every source before writing any destination so chained moves
      // such as 0 -> 10 and 10 -> 20 cannot collide with transient keys.
      effectiveUpdates.forEach(({ oldKey }) => {
        delete updatedBufferNotifications[oldKey]
      })

      effectiveUpdates.forEach(({ oldKey, newKey }) => {
        const moved = bufferNotifications[oldKey]
        if (!moved) return
        const existing = updatedBufferNotifications[newKey]
        if (!existing || existing.latest.createdAt <= moved.latest.createdAt) {
          updatedBufferNotifications[newKey] = moved
        }
      })

      const updatedNotifications = state.notifications.map((notification) => {
        const newKey = keyMap.get(notification.query)
        return newKey ? { ...notification, query: newKey } : notification
      })

      const activeNotificationKey = state.activeNotification
        ? keyMap.get(state.activeNotification.query)
        : undefined

      return {
        ...state,
        notifications: updatedNotifications,
        queryNotifications: {
          ...state.queryNotifications,
          [bufferId]: updatedBufferNotifications,
        },
        activeNotification:
          state.activeNotification && activeNotificationKey
            ? { ...state.activeNotification, query: activeNotificationKey }
            : state.activeNotification,
      }
    }

    case QueryAT.MOVE_NOTIFICATION_NAMESPACE: {
      const { fromBufferId, toBufferId, keyUpdate } = action.payload
      if (fromBufferId === toBufferId) {
        return state
      }

      const fromNotifications = state.queryNotifications[fromBufferId] || {}
      if (Object.keys(fromNotifications).length === 0) {
        return state
      }

      const toNotifications = state.queryNotifications[toBufferId] || {}
      const mergedNotifications = {
        ...toNotifications,
        ...fromNotifications,
      }
      // Keep the chat key too: subsequent runs in chat and the editor are independent.
      const { oldKey, newKey } = keyUpdate
      if (fromNotifications[oldKey]) {
        mergedNotifications[newKey] = fromNotifications[oldKey]
      }
      const updatedQueryNotifications = { ...state.queryNotifications }
      updatedQueryNotifications[toBufferId] = mergedNotifications
      // A run still going settles where it started. Keep its entry there, so
      // that its copies here settle with it.
      const running = Object.entries(fromNotifications).filter(
        ([, group]) => group.latest.type === NotificationType.LOADING,
      )
      if (running.length > 0) {
        updatedQueryNotifications[fromBufferId] = Object.fromEntries(running)
      } else {
        delete updatedQueryNotifications[fromBufferId]
      }

      return {
        ...state,
        queryNotifications: updatedQueryNotifications,
      }
    }

    case QueryAT.SET_RESULT: {
      return {
        ...state,
        result: action.payload,
        resultSource: action.source,
      }
    }

    case QueryAT.STOP_RUNNING: {
      return {
        ...state,
        running: RunningType.NONE,
      }
    }

    case QueryAT.TOGGLE_RUNNING: {
      if (action.payload !== undefined) {
        return {
          ...state,
          running: action.payload,
        }
      }
      if (state.running !== RunningType.NONE) {
        return {
          ...state,
          running: RunningType.NONE,
        }
      }
      return {
        ...state,
        running: RunningType.QUERY,
      }
    }

    case QueryAT.SET_TABLES: {
      return {
        ...state,
        tables: action.payload.tables,
      }
    }

    case QueryAT.SET_COLUMNS: {
      const { columns } = action.payload
      const categorizedColumns = columns.reduce(
        (acc, column) => {
          acc[column.table_name] = [...(acc[column.table_name] || []), column]
          return acc
        },
        {} as Record<string, InformationSchemaColumn[]>,
      )
      return {
        ...state,
        columns: categorizedColumns,
      }
    }

    case QueryAT.SET_QUERIES_TO_RUN: {
      return {
        ...state,
        queriesToRun: action.payload,
      }
    }

    default:
      return state
  }
}

export default query
