import { db } from "./db"
import type {
  ListVariable,
  NotebookVariable,
  TimeRange,
  VariableOption,
} from "./notebook"
import { getNotebookGlobals } from "./notebookGlobals"
import { renameReference } from "../scenes/Editor/Notebook/variables/declareEntries"
import {
  isTimeVariableName,
  timeRangeToDeclareEntries,
} from "../scenes/Editor/Notebook/variables/timeRange"

export type StoredVariableOptions = {
  owner: string
  name: string
  options: VariableOption[]
  fetchedAt: number
  context?: string
  // Left out of rows stored before these were kept.
  columns?: string[]
  truncated?: boolean
  warnings?: string[]
  skippedNulls?: number
  // The last fetch failed: these are the values from before it.
  stale?: boolean
}

const BUFFER_OWNER_PREFIX = "buffer:"

export const GLOBAL_OPTIONS_OWNER = "global"

let globalOptionsTail: Promise<unknown> = Promise.resolve()

export const enqueueGlobalOptionsTask = <T>(
  task: () => Promise<T> | T,
): Promise<T> => {
  const result = globalOptionsTail.then(task)
  globalOptionsTail = result.catch(() => undefined)
  return result
}

export const notebookOptionsOwner = (bufferId: number): string =>
  `${BUFFER_OWNER_PREFIX}${bufferId}`

export const bufferIdFromOptionsOwner = (owner: string): number | null => {
  if (!owner.startsWith(BUFFER_OWNER_PREFIX)) return null
  const id = Number(owner.slice(BUFFER_OWNER_PREFIX.length))
  return Number.isInteger(id) ? id : null
}

export const isQueryListVariable = (
  variable: NotebookVariable,
): variable is ListVariable & { source: { type: "query" } } =>
  variable?.kind === "list" && variable.source?.type === "query"

export const ownerBufferExists = async (owner: string): Promise<boolean> => {
  const bufferId = bufferIdFromOptionsOwner(owner)
  return bufferId === null || (await db.buffers.get(bufferId)) !== undefined
}

const optionalString = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined

const findVariableIndex = (
  variables: NotebookVariable[],
  lowerName: string,
  fromEnd: boolean,
): number => {
  if (fromEnd) {
    for (let i = variables.length - 1; i >= 0; i -= 1) {
      if (variables[i].name.toLowerCase() === lowerName) return i
    }
    return -1
  }
  return variables.findIndex(
    (variable) => variable.name.toLowerCase() === lowerName,
  )
}

const resolveShadowGlobalIndex = (
  globals: NotebookVariable[],
  aliasName: string,
): number => {
  if (!aliasName.toLowerCase().startsWith("__global_")) return -1
  let candidate = aliasName.slice("__global_".length).toLowerCase()
  while (candidate.length > 0) {
    const index = findVariableIndex(globals, candidate, false)
    if (index >= 0) return index
    if (!candidate.endsWith("_")) return -1
    candidate = candidate.slice(0, -1)
  }
  return -1
}

type ShadowAlias = {
  alias: string
  original: string
  globalIndex: number
  shadowIndex: number
}

const declaredValueOf = (
  variable: NotebookVariable,
): string | null | undefined => {
  const kind = variable.kind ?? "expression"
  if (kind === "expression" || kind === "text") {
    const value = (variable as { value?: unknown }).value
    if (typeof value !== "string") return null
    return value.trim() === "" ? null : value
  }
  if (kind === "list") {
    const list = variable as ListVariable
    if (list.selected === "all") {
      if (list.all?.mode === "custom") {
        return list.all.value.trim() === "" ? null : list.all.value
      }
      return undefined
    }
    if (!Array.isArray(list.selected) || list.selected.length === 0) return null
    const values = list.selected.map((option) => option.value)
    return values.length === 1 ? values[0] : `(${values.join(", ")})`
  }
  return undefined
}

const matchesStoredContext = (
  variable: NotebookVariable,
  globals: NotebookVariable[],
  localsAbove: NotebookVariable[],
  timeRange: TimeRange | undefined,
  isGlobal: boolean,
  context: string | undefined,
): boolean => {
  if (!isQueryListVariable(variable)) return false
  if (context === undefined) return true
  let parsed: unknown
  try {
    parsed = JSON.parse(context)
  } catch {
    return false
  }
  if (!parsed || typeof parsed !== "object") return false
  const { source, sort, entries } = parsed as {
    source?: {
      type?: unknown
      query?: unknown
      labelColumn?: unknown
      regex?: unknown
    }
    sort?: unknown
    entries?: unknown
  }
  if (!source || typeof source !== "object") return false
  if (
    source.type !== variable.source.type ||
    source.query !== variable.source.query ||
    optionalString(source.labelColumn) !==
      optionalString(variable.source.labelColumn) ||
    optionalString(source.regex) !== optionalString(variable.source.regex) ||
    sort !== (variable.sort ?? "none")
  ) {
    return false
  }
  if (!Array.isArray(entries)) return true
  const above = isGlobal ? globals : [...globals, ...localsAbove]
  const aliases: ShadowAlias[] = []
  const applyAliases = (expected: string, targetIndex: number): string => {
    let rewritten = expected
    for (const { alias, original, globalIndex, shadowIndex } of aliases) {
      if (globalIndex < targetIndex && targetIndex <= shadowIndex) {
        rewritten = renameReference(rewritten, original, alias)
      }
    }
    return rewritten
  }
  const timeEntries = timeRange ? timeRangeToDeclareEntries(timeRange) : []
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") return false
    const { name, value } = entry as { name?: unknown; value?: unknown }
    if (typeof name !== "string" || typeof value !== "string") return false
    const lower = name.toLowerCase()
    if (isTimeVariableName(name)) {
      if (isGlobal) continue
      if (timeRange) {
        const expected = timeEntries.find(
          (item) => item.name.toLowerCase() === lower,
        )?.value
        if (expected !== value) return false
        continue
      }
    }
    const upstreamIndex = findVariableIndex(above, lower, true)
    if (upstreamIndex < 0) {
      if (isGlobal || !lower.startsWith("__global_")) return false
      const globalIndex = resolveShadowGlobalIndex(globals, name)
      if (globalIndex < 0) return false
      const shadowedGlobal = globals[globalIndex]
      const localShadowOffset = findVariableIndex(
        localsAbove,
        shadowedGlobal.name.toLowerCase(),
        true,
      )
      if (localShadowOffset < 0) return false
      const expected = declaredValueOf(shadowedGlobal)
      if (
        expected !== undefined &&
        (expected === null || applyAliases(expected, globalIndex) !== value)
      ) {
        return false
      }
      aliases.push({
        alias: name,
        original: shadowedGlobal.name,
        globalIndex,
        shadowIndex: globals.length + localShadowOffset,
      })
      continue
    }
    const expected = declaredValueOf(above[upstreamIndex])
    if (
      expected !== undefined &&
      (expected === null || applyAliases(expected, upstreamIndex) !== value)
    ) {
      return false
    }
  }
  return true
}

const findLastQueryListIndex = (
  variables: NotebookVariable[],
  name: string,
): number => {
  for (let i = variables.length - 1; i >= 0; i -= 1) {
    if (variables[i].name === name && isQueryListVariable(variables[i]))
      return i
  }
  return -1
}

export const ownerMatchesStoredOptions = async (
  row: StoredVariableOptions,
): Promise<boolean> => {
  const bufferId = bufferIdFromOptionsOwner(row.owner)
  if (bufferId !== null) {
    const buffer = await db.buffers.get(bufferId)
    const settings = buffer?.notebookViewState?.settings
    const locals = settings?.variables
    if (!Array.isArray(locals)) return false
    const index = findLastQueryListIndex(locals, row.name)
    if (index < 0) return false
    const globals = (await getNotebookGlobals())?.variables ?? []
    return matchesStoredContext(
      locals[index],
      globals,
      locals.slice(0, index),
      settings?.timeRange,
      false,
      row.context,
    )
  }
  if (row.owner === GLOBAL_OPTIONS_OWNER) {
    const globals = (await getNotebookGlobals())?.variables
    if (!Array.isArray(globals)) return false
    const index = findLastQueryListIndex(globals, row.name)
    if (index < 0) return false
    return matchesStoredContext(
      globals[index],
      globals.slice(0, index),
      [],
      undefined,
      true,
      row.context,
    )
  }
  return false
}

export const loadStoredOptions = (
  owner: string,
): Promise<StoredVariableOptions[]> =>
  db.notebook_options.where("owner").equals(owner).toArray()

export const saveStoredOptions = async (
  row: StoredVariableOptions,
): Promise<void> => {
  await db.notebook_options.put(row)
}

export const saveStoredOptionsIfOwnerExists = (
  row: StoredVariableOptions,
): Promise<void> => {
  const save = () =>
    db.transaction(
      "rw",
      db.buffers,
      db.notebook_globals,
      db.notebook_options,
      async () => {
        if (!(await ownerMatchesStoredOptions(row))) return
        const existing = await db.notebook_options.get([row.owner, row.name])
        if (
          existing &&
          existing.context === row.context &&
          existing.fetchedAt > row.fetchedAt
        ) {
          return
        }
        await db.notebook_options.put(row)
      },
    )
  return row.owner === GLOBAL_OPTIONS_OWNER
    ? enqueueGlobalOptionsTask(save)
    : save()
}

export const deleteStoredOptions = async (
  owner: string,
  names: string[],
): Promise<void> => {
  if (names.length === 0) return
  await db.notebook_options.bulkDelete(names.map((name) => [owner, name]))
}

export const deleteAllStoredOptions = async (owner: string): Promise<void> => {
  await db.notebook_options.where("owner").equals(owner).delete()
}

export const copyStoredOptions = (
  fromOwner: string,
  toOwner: string,
): Promise<void> =>
  db.transaction("rw", db.notebook_options, async () => {
    const rows = await loadStoredOptions(fromOwner)
    await db.notebook_options.bulkPut(
      rows.map((row) => ({ ...row, owner: toOwner })),
    )
  })
