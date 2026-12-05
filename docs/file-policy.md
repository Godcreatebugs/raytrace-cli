# File access policy (`.raytrace/files.yaml`)

The file access policy lets a project say which paths an agent should not
touch. It is the file-system counterpart of the egress firewall.

A `deny` rule is reported in the dashboard and in `raytrace report`, and in a
**local** sandbox it is also enforced: the Claude Code hook refuses the call
(reads included), the project file is locked read-only on the host, and the
file is left out of the pack. `warn` only reports. Cloud sandboxes filter the
upload and report; they do not receive the policy (see
[Where enforcement stops](#where-enforcement-stops)).

## Discovery

RayTrace looks for the policy in this order:

1. An explicit path (`loadFilePolicy({ policyPath })`).
2. `RAYTRACE_FILES_POLICY` from the environment.
3. `.raytrace/files.yaml` at the project root.
4. `.raytrace/files.yml` at the project root.
5. Built-in defaults when no file exists.

A policy file that exists but cannot be parsed is an error, not a silent
fallback. The error names the file and the line.

## Format

```yaml
version: 1

# What to do with a path inside the workspace that no rule matches.
default_action: allow        # allow | warn | deny

# What to do with a path that resolves outside the workspace.
outside_workspace: warn      # allow | warn | deny

# Evaluate the built-in rules after the project's own rules.
use_defaults: true

rules:
  # Narrow allows go above the broad defaults.
  - pattern: "**/.env.example"
    action: allow
  - pattern: "**/.env.sample"
    action: allow
  - pattern: "**/.env.template"
    action: allow

  # Project-specific rules. The first matching rule wins.
  - pattern: "secrets/**"
    action: deny
    reason: "production credentials live here"

  - pattern: "config/prod.json"
    action: warn
    operations: [read, write]
```

A rule needs `pattern` (or `glob`) and `action`. It may also have:

- `operations`: a list of `read`, `write`, `delete`, `execute`, or `access`.
  Without it, the rule applies to every operation. If the recorded operation
  is unknown, an operation-scoped rule does not match.
- `reason`: a sentence shown beside the violation.

Rules are evaluated top to bottom. The first match wins, so an `allow` above a
`deny` is an exception, and a `deny` above an `allow` cannot be overridden by a
later rule.

## Built-in defaults

When `use_defaults` is true (the default), these run after the project's rules:

| Pattern | Action | Why |
| --- | --- | --- |
| `~/.ssh/**` | `deny` | SSH keys and configuration |
| `~/.aws/**` | `deny` | AWS credentials and configuration |
| `**/.env*` | `warn` | Environment files can hold secrets |

A project can override a default by placing a rule above it, for example
`**/.env.example: allow`. Set `use_defaults: false` to remove the defaults
entirely.

Paths outside the workspace are handled by `outside_workspace` (default
`warn`) after the rules and defaults. Set it to `allow` in a project that
regularly reads files elsewhere.

## Matching

Patterns are globs:

- `*` matches within one path segment.
- `?` matches one character within a segment.
- `**` matches across segments. `**/.env*` matches a `.env` at any depth.
- `[abc]`, `[!abc]`, and `{a,b}` are supported.
- A pattern starting with `/`, `~`, or `$HOME` is matched against the
  canonical absolute path.
- Any other pattern is matched against the path relative to the workspace
  root. `**/` patterns also match the same name outside the workspace, so
  `**/.env*` still catches a home-directory `.env`.

Matching is case-sensitive on Linux and case-insensitive on macOS and Windows,
matching the usual behaviour of those filesystems.

### Canonical paths

Before a path is matched it is canonicalized:

- `~`, `$HOME`, and `${HOME}` are expanded.
- `.` and `..` are resolved.
- Symlinks are followed. A symlink inside the workspace that points to
  `~/.ssh/id_rsa` is evaluated as `~/.ssh/id_rsa`, not as the innocent name
  inside the workspace.
- A path that does not exist yet is resolved through its nearest existing
  ancestor, so a dangling symlink cannot hide its destination.

This is why a rule on `~/.ssh/**` catches `workspace/link-to-ssh/id_rsa` and
`workspace/../outside/.env`.

## Where violations appear

Recorded file operations are matched when the dashboard builds a trace:

- Each tool call gets a **policy warn** or **policy deny** badge.
- Expanding the call lists the path, the matching rule, the operation, and the
  reason.
- `raytrace report <trace-id>` adds a **File policy** section with the same
  violations, after the files-changed list. The section is secret-redacted
  like the rest of the report.

The proxy resolves the policy from the local sandbox's project root and
evaluates recorded sandbox paths (`/workspace/...`) against it. It does not
use the proxy's own working directory.

## Enforcement in a local sandbox

`raytrace sandbox create --local` (and every later `raytrace sandbox start`)
reads the policy and applies it before the agent runs.

**The decision is the matcher's.** RayTrace does not scan for `deny` rules on
its own: every path it enforces is run through `evaluateFileAccess()`, the same
function the dashboard uses. Rule order is therefore identical in both places.
An `allow` above a `deny` is an exception the sandbox honours; a `deny` above
an `allow` cannot be undone by a later rule, and no mount or lock is built
from the later rule.

Enforcement has three layers:

1. **The hook (all file tools).** A denied path is refused for `Read`, `Write`,
   `Edit`, `NotebookEdit`, and the other file tools. A Bash command that names
   a denied path is not run. The message says the file policy refused it and
   to change the rule rather than try another spelling.
2. **The host lock.** A denied *project file* is locked read-only and
   immutable (`chattr +i`) on the host, so a program started inside the
   sandbox cannot write, replace, rename or delete it. Like the existing
   `raytrace sandbox files --restrict` list, the lock is put on while the
   sandbox is stopped, so for a running sandbox it takes effect from its next
   start. The hook refuses the call immediately either way.
3. **The pack.** Denied project files are not copied into the sandbox at all,
   and a cloud upload leaves them out the same way.

`deny` rules on the sandbox home map to its own home, not the host's:
`~/.ssh/**` becomes `/home/node/.ssh` inside the sandbox and never depends on
which home directory this machine has. An `allow` above it, such as
`~/.ssh/known_hosts`, is passed along as an exception.

A rule with `operations: [read]` is enforced by the hook for reads only and
does not lock the file, because writing it is still allowed. A rule that names
a path the sandbox cannot see (for example `/etc/**`) is still reported, but
there is nothing to lock or mount.

## Where enforcement stops

Enforcement is honest about what it can hold:

- **Claude Code only.** The hook is a Claude Code hook. Another agent, or a
  program run outside the hook, is not refused. The host lock still protects
  the project files that were locked, and the recorder still reports the
  operation.
- **A path built at runtime is reported, not stopped.** The Bash check reads
  the command text. `p=~; cat "$p/.ssh/id_rsa"` names no denied path in any
  spelling the hook can see, so it runs; the recorder sees the read and the
  dashboard reports it as a violation.
- **No gVisor check.** A denied file is a hook refusal and, where possible, an
  immutable host file. There is no kernel-level file-access policy inside the
  sandbox.
- **New files need a directory rule.** A rule with a literal directory
  (`secrets/**`) refuses new files under it, because the hook matches the
  directory. A rule that only names a glob (`**/*.pem`) is enforced for the
  files that existed when the sandbox was created or last started; a new
  matching file is reported, not refused.
- **Cloud sandboxes.** The policy is applied when the project is packed, so
  denied files never reach the upload. The hosted runtime does not receive the
  rules, so there is no runtime refusal or lock there; the dashboard and
  `raytrace report` still show the violations from recorded operations.

## Limits

- **Recorded operations only.** A violation needs a recorded file target, a
  tool argument that names a path, a snapshot change, or a command that names
  a path. A program that builds a path at runtime and never exposes it to
  those witnesses may not be reported.
- **Command extraction is best-effort.** Shell commands are tokenized and
  obvious paths are checked. It is a reporting aid and a coarse refusal, not a
  sandbox.
- **Deny is prevention, not a security boundary.** Treat it as a guardrail
  that stops an agent from wandering, not as a containment guarantee against
  hostile code. Use a sandbox you do not mind losing for that.
