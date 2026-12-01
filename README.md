# valet-agent

Run queue, provider bridging, fallbacks and slash commands.

A [valet](https://github.com/valethq/valet-core) plugin. Imports `@valethq/sdk` only.

## `agent@1`

This plugin provides the `agent@1` scope for model discovery, session state, cancellation, interaction responses, forks, moves and compaction. `valet-ui` exposes these operations through routes in its own namespace. Run-specific cancellation is also available through core's `POST /api/core/runs/:id/cancel`.

Provider interaction requests, responses and expirations are stored in the session transcript. A pending request expires when its provider turn ends or is interrupted. Scope consumers can use `state` to discover pending requests and `respond` to answer them.

For local development, check out the matching SDK source in the sibling `valet-core` directory and run `bun install --frozen-lockfile`. [Valet Core source](https://github.com/pyhuee/valet-core/tree/3f6f15d0ecf1dbbc6b7a052c8988e74db095a27c)

`subject` is the authenticated request subject a trusted consumer delegates. The provider combines it with the consumer's stamped plugin id for the ACL check, and writes `store.as()` messages for its principal.

A message may carry `meta.delivery` (`"queue"` or `"interrupt"`) to override the configured `queueMode` for that message. The `POST /api/core/sessions/:id/messages` route takes it as a first-class `delivery` field. Compaction holds the session's queue, so a message sent mid-compact waits instead of sharing the harness session.

The plugin's own routes (`/models`, `/sessions/:id/{state,fork,move}`) still answer; `agent@1` is the supported path.

## Tools for providers

Valet's `tools@1` tools reach every provider through a `ToolSurface` (SDK `ToolSurface`). Agent providers get it in `open()` as `opts.tools`; model providers get the tool specs in each request. The surface is bound to the session: `list()` and `call()` follow the run that is active. `valet-agent` filters the list by the run's role and by `exposedTools`, and runs the `tool.call` gate inside `call()`, so providers never enforce policy. How a provider exposes its surface is the provider's choice; agent providers can mount it as an MCP server on their own route with the SDK's `toolEndpoint` helper.

Config: `exposedTools` (array of tool names). Unset exposes everything the run's role allows.

## Sessions

- **Model catalog.** `GET /models` merges every provider's `listModels()` with the `models` rows in this plugin's config (11.1): overrides of a listed model (`name`, `contextWindow`, `maxOutputTokens`, `efforts`, `defaultEffort`, `fast`), `show` to keep a model in or out of pickers, `{ "id": "*", "show": false }` to make a provider's list an allowlist, and `custom: true` rows for models the provider doesn't list. Each entry carries `show`, `custom` and the provider's own values as `base`.
- **Model options.** A model ref is `{ provider, model, effort?, fast? }`. Runs pass the options to the provider only when the catalog says the model takes them. Refs from before options (`claude-opus-5-5-high`, `swe-2-medium-lightning`) are read as model plus options, and rewritten in sessions and projects once at boot. `/model [provider:]model [effort] [fast|standard]` and the subagent tool's `model` take the same words.
- **Settings** are this plugin's config (12.1): `defaultModel`, `models`, `queueMode`, `subagentWakeGroupSeconds`, `presentConfine`, `presentRoots`, `exposedTools`. The UI edits them through core; there is no settings panel.
- **Subagents.** The `subagent` tool (`agent:subagent`, owner by default; a policy grant can widen it) takes `tasks`, an array of up to 8 `{ prompt, title?, stage?, session?, model? }`, and `yieldMs`. Each new task becomes a child session (`parentSessionId` = the calling chat, `settings.agent.parentRunId` = the calling run, `settings.agent.stage`) in the same project and runs one turn with the caller's run role. With no `stage` every task runs at once. Tasks sharing a stage number run together and a stage starts only after the one before it has finished (stages need not be contiguous). The call waits up to `yieldMs` (default 90s, max 240s, so a harness never sees a long silent tool call). If every child has ended it returns each reply plus its session id. If not, the children carry on in the background, detached from the call, and the call returns at once with the replies of those that have ended and the session ids of the rest. Each child that ends after that wakes the lead chat: valet-agent posts a `system` message holding a `valet-agent/subagent-end@1` part (type `wakes`, 9.4) with the child's status and reply (cut at 8000 characters; `session_view` has the rest), which starts a run if the chat is idle, under the role of the principal behind the call. Children that end close together share one message. The `subagentWakeGroupSeconds` setting (default 15; 0 wakes for every child on its own) sets how long: the first child to end starts a timer of that many seconds, each further one that ends while it runs adds that many seconds again, and the message is posted when the timer runs out, or at once when no child of the call is left running. A child that ends after that starts a new group. Stopping the call during the wait cancels the children; once they are in the background, stopping valet cancels them and nothing is posted. A call with no known principal behind it has nobody to wake, so it waits for the replies however long they take. Pass an id as a task's `session` to send that child a follow-up. Nesting stops at 3 levels. A later stage does not see earlier replies; the model does, and can pass them on in the next call.
- **Fork.** `POST /plugins/valet-agent/sessions/:id/fork` with an optional `{ messageId }`, or `/fork [messageId]` in the chat. Copies the chat up to and including that message (default: the latest) into a new session in the same project. Copies never start runs.
- **Move.** `POST /plugins/valet-agent/sessions/:id/move` with `{ projectId }`, or `/move <project name or id>`. The SDK can't change a session's project, so this copies the chat into a new session in the target project and deletes the original. The moved session gets a new id, and runs, channel bindings and child links stay behind. Refused while a turn is running.
- A harness session that starts fresh in a chat with earlier turns (fork, move, reseed) gets the transcript since the last valet summary in its first prompt.
