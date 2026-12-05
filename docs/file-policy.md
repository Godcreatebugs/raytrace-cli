# File access policy (`.raytrace/files.yaml`)

The file access policy lets a project say which paths an agent should not
touch. It is the file-system counterpart of the egress firewall.

**This build is warn-only.** A matching `deny` rule is shown in the dashboard
and in `raytrace report`, but it does not block the operation. Enforcement in
local sandboxes (mounts, hooks, gVisor checks) is a separate piece of work.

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

## Limits

- **Warn-only.** No operation is blocked in this build.
- **Recorded operations only.** A violation needs a recorded file target, a
  tool argument that names a path, a snapshot change, or a command that names
  a path. A program that builds a path at runtime and never exposes it to
  those witnesses may not be reported.
- **Command extraction is best-effort.** Shell commands are tokenized and
  obvious paths are checked, including a path glued to a redirect
  (`echo key>>~/.ssh/authorized_keys`), a file curl reads with `@`
  (`curl -d @~/.ssh/id_rsa`, `-F file=@...`) and an option or variable value
  (`--git-dir=/path`, `KUBECONFIG=~/.kube/config`). It is a reporting aid,
  not a sandbox.
- **Cloud sandboxes.** The hosted runtime may apply its own policy checks. This
  build's dashboard/report path reads the local policy for local sandboxes;
  it does not send the policy to a cloud sandbox for runtime enforcement.
- **Deny is a label here.** `deny` means "this is a violation worth showing
  prominently", not "the sandbox refused it".
