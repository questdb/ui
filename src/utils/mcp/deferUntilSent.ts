import type { UserActionDigestSource } from "../../providers/AIConversationProvider/userActionDigest"
import type { Permissions } from "../tools/permissions"
import type { DispatchContext } from "./dispatchMCPTool"

type Told = (sent: boolean) => void

// The permissions a call sees: a chat's turn caps them to its ceiling.
type PermissionsLimit = (live: Permissions) => Permissions

const samePermissions = (a: Permissions, b: Permissions) =>
  a.grantSchemaAccess === b.grantSchemaAccess &&
  a.read === b.read &&
  a.write === b.write

// The permissions each agent was last told it has, by the chat it works in;
// an agent that names no chat (MCP mode) is told the live ones. A change is
// news to an agent once its calls see it: a Read grant during a turn started
// without Read is told by the first call of a turn that can read. Once a result
// may have shown a change, what the agent believes is unknown (null) until a
// sent notice settles it, also when the user undoes the change.
export const createPermissionsNoticeState = (initial: Permissions) => {
  let captures = 0
  const told = new Map<
    string | undefined,
    { at: number; seen: Permissions | null }
  >()
  return {
    of: (conversationId: string | undefined, limit: PermissionsLimit) => ({
      capture(seen: Permissions): { due: boolean; finish: Told } {
        const at = ++captures
        const last = told.get(conversationId) ?? { at: 0, seen: limit(initial) }
        const due = last.seen === null || !samePermissions(seen, last.seen)
        if (due) told.set(conversationId, { at: last.at, seen: null })
        return {
          due,
          finish(sent) {
            if (due && sent && at > (told.get(conversationId)?.at ?? 0)) {
              told.set(conversationId, { at, seen })
            }
          },
        }
      },
    }),
  }
}

export type PermissionsNoticeState = ReturnType<
  typeof createPermissionsNoticeState
>

// One call's dispatch context. What the call's result tells the agent, its
// notebook reads, the permission notice and the user's actions, counts only
// once that result is sent: settle(true). A result that is dropped (Stop, a
// bridge cancel, a deadline, a revoked permission) settles false and commits
// none of it. The next result that is sent then carries the notice and the
// actions, and the stale-edit guard does not trust a read the agent never got.
// Likewise a suggested query shows only once the agent is told it does.
export const deferUntilSent = (
  ctx: Omit<DispatchContext, "permissions"> & {
    getPermissions: () => Permissions
  },
  sources: {
    permissionsNotice: ReturnType<PermissionsNoticeState["of"]>
    userActions: UserActionDigestSource
    // After reconnect the bridge can have cancelled the request while offline.
    // A successful replay write alone cannot vouch for a notebook revision or
    // a permission notice.
    isOriginalConnection: () => boolean
  },
): { ctx: DispatchContext; settle: (sent: boolean) => void } => {
  const { getPermissions, onSuggestedQuery, ...dispatch } = ctx
  const pending: Told[] = []
  return {
    ctx: {
      ...dispatch,
      ...(onSuggestedQuery && {
        onSuggestedQuery: (sql: string) => {
          pending.push((sent) => {
            if (sent) onSuggestedQuery(sql)
          })
        },
      }),
      freshness: {
        ...ctx.freshness,
        recordRead: (bufferId, seq, readAtGeneration) => {
          pending.push((sent) => {
            if (sent && sources.isOriginalConnection()) {
              ctx.freshness.recordRead(bufferId, seq, readAtGeneration)
            }
          })
        },
      },
      permissions: {
        get: getPermissions,
        consumeDirty: () => {
          const notice = sources.permissionsNotice.capture(getPermissions())
          pending.push((sent) =>
            notice.finish(sent && sources.isOriginalConnection()),
          )
          return notice.due
        },
      },
      metaToolContext: {
        ...ctx.metaToolContext,
        consumeDigest: () => {
          const capture = sources.userActions.capture()
          if (capture) pending.push(capture.finish)
          return capture?.digest ?? null
        },
      },
    },
    settle: (sent) => {
      for (const told of pending.splice(0)) told(sent)
    },
  }
}
