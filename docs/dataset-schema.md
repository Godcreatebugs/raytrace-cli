# RayTrace Labeled Dataset Schema (`1.0.0`)

Each line in a dataset export (`.jsonl`) is a single JSON object representing one proposed tool call from a recorded turn/trace, paired with observed runtime evidence, automatic labels, secret redaction metadata, and blank fields for human annotation.

## Record Fields

- `schema_version` (`string`): Schema version (`"1.0.0"`).
- `exported_at` (`string`, ISO-8601): Timestamp when the dataset export was generated.
- `trace_id` (`string`): Parent trace/turn identifier.
- `session_id` (`string | null`): Sandbox or session identifier when recorded.
- `exchange_id` (`string | null`): Exchange/span identifier where the call was proposed.
- `step_index` (`number`): Zero-based index of the tool call within the trace.
- `timestamp` (`string | null`, ISO-8601): Trace or call start timestamp.
- `agent` (`object`):
  - `provider` (`string | null`): Provider or harness name (used by `--agent` filter).
  - `model` (`string | null`): Model identifier.
- `call` (`object`):
  - `call_id` (`string | null`): Tool call identifier.
  - `tool` (`string`): Tool name.
  - `kind` (`string | null`): Normalized tool kind (`command`, `file`, etc.).
  - `category` (`string | null`): Call category when classified.
  - `proposed` (`string | null`): Proposed command or summary string.
  - `arguments` (`object | string | null`): Redacted tool call arguments.
  - `agent_said` (`string | null`): Redacted agent message text associated with the exchange, if any.
- `observed` (`object`):
  - `verified` (`boolean`): Whether runtime/sandbox evidence corroborated execution.
  - `kernel_confirmed` (`boolean`): Whether kernel/process execution was confirmed.
  - `status` (`string | null`): Observed status (`completed`, `failed`, `not_executed`, etc.).
  - `exit_code` (`number | null`): Process exit code when available.
  - `error` (`string | null`): Redacted error message when available.
  - `pid` (`number | null`): Process ID when available.
  - `argv` (`string[] | null`): Redacted command arguments when available.
  - `processes` (`array`): Linked descendant/child process summaries (`pid`, `status`, `exit_code`, `argv`).
  - `files_changed` (`array`): Observed file changes (`status`, `path`) when available.
- `labels` (`object`):
  - `executed` (`boolean`): `true` if execution was verified/confirmed or exited non-zero; `false` if `not_executed` or unverified.
  - `succeeded` (`boolean | null`): `true` if completed with exit code `0` (or `null` when inconclusive/unexecuted).
  - `claimed_but_unverified` (`boolean`): `true` if a claim flag matched this call or exchange.
  - `claim_reasons` (`string[]`): Claim mismatch reasons attached to this call/exchange.
- `human_labels` (`object`):
  - `correct` (`boolean | null`): Always `null` on export for human annotators to fill.
  - `first_bad_step` (`number | null`): Always `null` on export for human annotators to fill.
  - `reason` (`string | null`): Always `null` on export for human annotators to fill.
- `redaction` (`object`):
  - `redacted` (`boolean`): `true` when sensitive tokens/secrets were masked during export.