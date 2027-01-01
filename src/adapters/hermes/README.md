# Hermes runtime adapter

This package maps the Hermes gateway's session wire to the provider-neutral
`ServerRuntime` boundary. It is the worked V1 adapter, not a transport template
for other harnesses.

Read the [runtime adapter authoring guide](../../../../docs/development/runtime-adapter-authoring.md)
for shared obligations. [`UPSTREAM.md`](UPSTREAM.md) records the pinned MIT
sources and attribution. [`TURN-LIFECYCLE.md`](TURN-LIFECYCLE.md) defines the
native `/api/ws` turn boundaries and their mapping to the gateway-owned turn vocabulary.
The ACP layer translates that vocabulary to the browser.

The adapter speaks only the Hermes gateway (`hermes gateway run` with its
Webapp listener). A listener whose first frame, `gateway.ready`, lacks
`session_authority: true`, such as the standalone dashboard, is refused and the
runtime reports itself unavailable.

## Package map

- `adapter.ts` composes normalized workspace, turn, command, rewind, interaction,
  content, and capability operations. It creates Sessions as `acp`, sets a new
  Session's edit policy to `session`, and resolves guest invitations.
- `dashboard-client.ts` owns validated HTTP reads and the REST writes: rename,
  archive and delete, each fenced on the revision and execution generation
  Hermes' `mutation-snapshot` route reports.
- `vendor/hermes-shared/` is a byte-identical copy of the `JsonRpcGatewayClient`
  and its companions from upstream `apps/shared` at the pinned commit. It owns
  correlation, per-call timeouts, heartbeat, socket generations, and
  server-to-client request routing. See `vendor/hermes-shared/UPSTREAM.md`.
- `gateway.ts` wraps the vendored client with the token dial (the token
  re-read on every dial), eager dial and jittered redial, 20 s heal grace, a
  4401 latch that holds until the token changes, bounded wire decoding,
  three-way error classification, and the `gateway.ready` check that refuses a
  listener without `session_authority: true`. It also tracks `replay_epoch`
  across dials.
- `gateway-socket.ts` enforces the 8 MiB frame guard and supplies the
  socket factory used by `gateway.ts`.
- `http.ts` provides bounded REST helpers for all non-WebSocket Hermes calls.
- `attachment-registry.ts` keeps one entry per durable Session: whether this
  socket has resumed it, and the numbers Hermes gave it (`revision`,
  `executionGeneration`, `subscriptionId`, and the replay cursor
  `lastSequence` in `replayEpoch`), refreshed from every resume answer, event
  and write receipt. It rebinds after a heal and retries a failed rebind on
  backoff, invalidates a binding Hermes rejects, drops a binding whose resume
  finds no record (the Session is gone), clears on restart, and applies
  running-aware warm-idle release with `session.detach`.
- `run-native.ts` holds the native writes of a turn (`prompt.submit`, the
  rewind of Edit and Retry, `session.interrupt`, `session.redirect`, fenced
  `session.mutate`, `session.events.since` replay, `session.transcript`,
  `subagent.interrupt`, `process.list`/`process.kill`), the typed outcomes, and
  the Hermes rejection-code table used to classify turn errors.
- `run.ts` converts native execution frames into ordered gateway-owned turn
  events: the single attach path, per-Session contiguity and catch-up,
  discovery by open-turn ring scan, one turn outcome, the settlement watcher,
  and the failure catalogue. A turn is followed by the `admission_id` its send
  was answered with.
- `run-children.ts` reports the child Sessions a turn delegates to: each is
  announced from `subagent.start` on the parent's stream under Hermes' stored
  child id, its messages are read from `session.transcript` on a short
  interval while it works and once more after it completes, and it stops
  alone through `subagent.interrupt`. `child-sessions.ts` keeps what was
  announced, because nothing in a parent's stored rows names its children,
  so history and `childHistory` can replay them.
- `fork.ts` forks a Session through `session.mutate` `branch`, for the fork
  action and for a typed `/branch` or `/fork`, which never reaches the slash
  worker.
- `history.ts` converts authoritative native history and strips native context
  envelopes and filesystem details. A summary carrier becomes the compaction
  its turn showed. It names a message a gateway send made by its admission id.
- `interactions.ts` handles Hermes' `clarify.request` and `approval.request`
  events and the `prompts` a resume answer lists: it validates them, presents
  normalized pending requests, and answers with `clarify.respond` or
  `approval.respond` on the prompt's execution generation. `clarify.settled` and
  `approval.settled` expire pending requests. A `connection.request` card is
  asked as an approval when a yes or no is all it needs, else declined at once.
  The prompts Hermes still sends
  as server-to-client requests (`sudo`, `secret`, `vault.*`) are held, never
  answered.
- `guest-setup.ts` runs a guest invitation's setup turn (the instruction sent
  once as a hidden message), reads what an invited Session's stored rows say of
  its setup, and conceals that turn's frames from every viewer.
- `slash-commands.ts` validates and bounds the native command catalog.
- `tool-data.ts` is the single tool projection owner: `run.ts` and `history.ts`
  both read a tool call through `projectHermesToolCall` and its outcome through
  `projectHermesToolOutcome`, so a live turn and a refreshed transcript cannot
  disagree about a tool's public name, arguments, error state, result, or
  artifacts. `media-artifacts.ts` remains the artifact authority behind it.
- `content.ts` and `workspace.ts` normalize their corresponding provider
  surfaces. `content.ts` stages an image with `image.attach_bytes` (the send
  carries it as `attachments`) and a file with `file.attach`; `workspace.ts`
  changes model and effort with `session.mutate` `model` and `reasoning`.

Colocated and integration tests cover the package's observable behavior.
`core/session-coordinator.test.ts` protects provider-neutral execution
semantics; adapter tests protect Hermes mapping and transport mechanics.

## Hermes-specific traps

- A live Session id equals its stored id, and that id is public. The numbers
  Hermes gives a Session (revision, execution generation, subscription id) and
  the socket generation are adapter-private; a write presents the Session's
  current revision and execution generation, and a rejection of a stale one
  returns the current numbers. Only model and effort writes are sent again once
  on them; a fork, a rewind and every other write are not.
- One WebSocket multiplexes many Sessions. Releasing a Session attachment must
  not close the shared connection.
- `session.detach` releases this socket's viewer of an idle Session; it frees
  nothing. Hermes marks an idle `acp` row ended, keeps listing it, and reopens
  it on its next turn, so an end mark means idle, not gone. A Session no turn
  ever reached is deleted over REST instead, by `session/delete` and by the
  gateway's discard of a Session it created and nobody prompted.
- A row with no message, no title, not pinned, not archived and not held by this
  process is a never-used Session: it is left out of list and search. A sweep,
  at most once per idle window (`sessionIdleMs`) per Agent and over a small cap
  of rows a run, deletes the leftovers that are provably this gateway's: created
  as `acp`, carrying the `client` label set at create, empty, untitled and idle
  longer than the window. A titled, pinned, archived, running, pending or
  attached Session, and every `aos-invite:` Session, is never hidden or deleted
  by it.
- HTTP history is authoritative. WebSocket replay (`session.events.since` with
  `last_sequence` and `replay_epoch`) restores timely incremental output but
  cannot replace reconciliation; a changed epoch or a truncated page resets the
  view.
- A message a gateway send wrote is identified by the send's `admission_id`,
  live and in history, so a compaction that rewrites row ids does not change
  it. A row without an admission id (written before the move to the gateway)
  keeps its row-id identity.
- `session.redirect` implements active-turn steering. Both `redirected` and
  `queued` are accepted results and must not be replayed.
- Hermes persists an accepted redirect immediately, as a plain user row whose
  `api_content` carries the interrupted-response scaffold. A from-start resume
  therefore drops the journal acknowledgements that history already carried,
  counted in acceptance order, so the correction is announced once.
- A redirect can close one assistant generation and begin another without a
  second logical turn or `TurnStarted`.
- Every Session-scoped call carries the Session's id and its `profile`
  (`sessionParams`).
- Stop cancels each admission the turn follows with `prompt.cancel` when it
  knows them, so a Stop sent before the turn's first frame names no older
  execution, and sends `session.interrupt` with the execution generation
  otherwise. `session.redirect` carries that generation too. A stale one is
  refused; the adapter then reads the Session's status and settles as it shows.
  The coordinator remains `stopping` until a terminal event or authoritative
  idle result.
- A steer answered `stale_generation`, or `rejected` with `delivered: false`, is
  reported as not applied (the steer conflict). A plain `rejected` may follow
  delivery and is reported as uncertain. Neither ends or splits the turn.
- A recognized slash command may return output, prefill, alias, or submit work.
  Unknown slash text remains a prompt, and alias traversal is bounded. A command
  the catalog marks `slash_exec: false` is not offered unless the adapter runs it
  itself: `/branch` (a fork) and `/compress` with its alias `/compact`, which is
  `session.mutate` `compress`. A command Hermes refuses answers as an
  unsupported command, not as a failed turn.
- Edit and Retry are two writes: `session.mutate` `rewind` to the message, then
  a plain send. A refused rewind sends nothing. Commands do not combine with
  rewind. An Edit or Retry that brings no attachments of its own stages the replaced
  message's images again before
  the rewind and passes them on the send, and sends its files again by their
  reference lines; if staging fails, nothing is rewound. The turn handle reports
  what it re-sent (`resentAttachments`).
- After Hermes dies uncleanly, a resume answer lists a turn it lost as an
  `unknown` admission, which pauses the Session's queue. The adapter
  acknowledges it with `prompt.resolve_unknown` before it uses the Session.
- A question or approval arrives as an event on the Session's stream (and in
  the `prompts` of a resume answer, which lists the ones still open), and is
  answered with `clarify.respond` or `approval.respond`. A request AOS renders
  but cannot use (an unusable payload, the pending-request cap) is not
  answered, and the turn waits on it until Hermes ends it.
- `sudo`, `secret` and `vault.*` requests are held unrendered and unanswered:
  answering them with an error would cancel a prompt another Hermes renderer
  may be waiting on.
- A pending question or approval retains the Session. Its answer is a respond
  call, not a new Hermes prompt.
- A helper's own messages are never streamed: while it works they are re-read
  from `session.transcript` through its parent, which the read always names
  from the caller's own Session. A reload reads the helper's stored rows over
  REST, after checking that it is a helper of that Session.
- A guest invitation's Session is set up once, with the instruction sent as a
  hidden message before any guest message, and an invited Session is never
  deleted. One with no row is set up in place. "Set up" means the envelope is
  followed by a setup turn that completed; a setup that did not finish is
  rewound to before its envelope and redone in the same Session. A Session
  holding anything else (any user row another send's admission stored counts,
  whatever its text), or a compacted one, is never set up again. A setup
  another process left running is recognised from the resume answer's
  `pending[]`, whose text is the envelope, and concealed. Every one of these
  rules holds only in an invited Session (a local surface's, whose title, or
  its lineage's, is an `aos-invite:` key, `isInvitedSession`; a messaging
  platform's user can set any title): anywhere else a message that reads
  as the envelope is somebody's, and nothing of its turn is concealed. A
  title lookup Hermes answers `not_found` refuses the invite.
- Context usage: with a resident Hermes agent the breakdown's own window is
  used. Without one, the reading is the last occupancy measured from
  `session.usage` for that Session, else the breakdown's estimate against the
  window measured for that model. With no known window there is no reading.
- Native attachment/context envelopes and paths are parsed before normalized
  history is returned.
- Any lost native mutation acknowledgement is uncertain and is never retried
  automatically.
