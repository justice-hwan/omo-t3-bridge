# OmO T3 Bridge

An unofficial adapter that runs OmO in T3 Code through the Pi RPC driver. A coordinator can schedule a dependency graph of real T3 subagents. Open a child thread to follow its work, or request a local DAG panel to see the whole run.

[한국어 안내](README.ko.md) · [Privacy and reporting](SECURITY.md) · [MIT License](LICENSE)

## What it does

- `mass ulw` uses T3-managed child threads. Independent tasks can run together. A dependent task starts after its prerequisites have been verified.
- `dag ulw` also asks for a file link. The panel shows dependencies, pending prerequisites, the longest chain by node count, execution overlap, retries and how long parent confirmation took. The panel uses the host file preview and needs no web server.
- `native mass-ulw` keeps OmO's own workflow backend. Its jobs are separate from T3-managed tasks.
- `omo_features` lists the installed tool, command and skill inventory. `omo_t3_workflow` plans, saves and runs graphs and supports review, cancellation and selective retries.

## Try it

Use a disposable workspace for the first run. Real delegation uses the selected account and can consume model quota.

> mass ulw. Plan two independent checks and a final verification that depends on both. Show the plan only. Do not save or start tasks.

> dag ulw. In this empty directory, have one child write the sum of the odd integers from 1 to 10 to odds.txt and another write the even sum to evens.txt. After both finish, have a third child read the files and verify the total is 55.

> Show the DAG for the last run in this thread. Do not start a new run.

## Requirements

The reference environment used macOS, Bun 1.4, Python 3.10 or newer and OmO 5.1.107. The integration depends on the Pi extension and delegated-task APIs supplied by T3 Code. Other versions and platforms need their own checks.

1. Install and sign into OmO separately. The wrapper starts the existing executable at `$HOME/.local/bin/omo`.
2. Ensure `bun` is in the PATH used by the T3 process. Desktop apps can have a different PATH from a terminal.
3. Build from the repository root. The unit tests use synthetic jobs and temporary homes. They do not need a model login.

```sh
bun install --frozen-lockfile --ignore-scripts
bun run check
bun run build
python3 -B tests/installer.py
```

## Install and configure

The following macOS example installs only an absent bridge file. It checks the bundle against the local build digest. Review the source before running it.

```sh
mkdir -p "$HOME/.local/bin"
digest="$(shasum -a 256 dist/omo-t3-bridge.ts | awk '{print $1}')"
python3 -B install-bridge.py --if-missing "$digest"
"$HOME/.local/bin/omo-t3-bridge.ts" --version
```

In T3 Code, add a Pi provider. Use the following fields and leave the original OmO provider intact.

| Field | Value |
| --- | --- |
| Instance ID | `omo_bridge` |
| Driver | `pi` |
| Display name | `OmO Bridge` |
| Binary path | The absolute path printed by `printf '%s\n' "$HOME/.local/bin/omo-t3-bridge.ts"` |
| Model | A model available to your own OmO account |

The instance ID is used to verify the parent and child provider. The host must pass its Pi MCP extension and thread ID. This package does not install those host components, change provider settings or supply credentials.

Open a **new thread** with the provider. Ask for `omo_features` with action `status`. Check the selected model and T3 tool availability before running a small graph. A version check alone cannot verify delegation.

## Run a coordinator

Start the request with `coordinator:` or `코디네이터로` in an OmO Bridge thread. The parent plans the work, delegates to T3 child threads, and adds a separate local reviewer after all workers pass. Defaults are local execution, the parent model and four concurrent workers.

> Coordinator: plan only. Identify the files and checks needed for a login form change.

> Coordinator: in this empty folder write the sum of 1 through 100 to sum.txt. Have a separate worker read it. The final reviewer should recalculate using the arithmetic series formula.

> Coordinator status

The status request reads local journals and groups runs by project. It includes recent run summaries. Manage each run from its own parent. Steer an active worker from there, or amend the graph after active assignments finish. Request the DAG to see device and workspace aliases in the local panel.

### Optional machines and role models

On the parent machine, create `$HOME/.t3/omo-bridge-coordinator.json` as a regular, owner-only file with mode `0600`. Without it, jobs stay local and inherit the parent model. Replace placeholders with values from T3 linked environments, projects and the OmO model catalog. Remove unused entries and keep credentials and paths out of this file.

```json
{
  "machines": {
    "local": { "slots": 12 },
    "laptop": {
      "environmentId": "linked-environment-id",
      "slots": 4,
      "projects": { "scratch": "disposable-project-id", "app": "application-project-id" }
    }
  },
  "useRoleModels": true,
  "roleModels": {
    "implementation": "provider/code-model",
    "research": "provider/research-model",
    "test": "provider/test-model",
    "review": "provider/review-model"
  }
}
```

> Coordinator: balance two independent arithmetic checks across local and laptop. Use no files or network. Recompute both results locally.

- Each linked T3 destination needs `omo_bridge` and the assigned model. Automatic placement weighs reachable machines, resource pressure and remaining slots within this graph. Pinned machines and models have no silent substitute. Slots are per graph.
- In `omo_t3_workflow`, `definition.coordinator` requires `verify` with an independent acceptance check. `project` groups runs for reporting. `devices` lists approved aliases. Set `roleModels: false` to inherit the parent model. A user-selected node model takes precedence. Leave one of the 256 nodes for the automatic reviewer.
- A node's `device` defaults to `local`. Choose an alias or `auto` for distributed work. `workspace` names a mapped T3 project. Omitting it on a remote machine requires a mapped `scratch` project for self-contained read-only checks. Remote edits require a different mapped workspace and a full Git `baseCommit`. Use the same pin across a workspace. Workers are instructed to check HEAD before edits. A different reported hash blocks acceptance.
- Declare exclusive relative paths in `writes` for editing tasks. Overlapping declarations in a workspace block dispatch. These instructions rely on worker cooperation. T3 and OmO enforce runtime permissions. There is no remote worktree creation, file synchronization or automatic merge.
- For one scalar output set the node's `resultType` to `sha256`, `integer` or `boolean`. The bridge validates and forwards the marked result separately from the evidence. Ambiguous or missing values require review. Ordinary response text and tool logs are excluded.
- After a T3 wake, the bridge checks the actual run and model, completed tool activity, a short evidence line and the final marker. A reviewer can request one evidence-backed correction of a specific local shared implementation. Only its dependent local read-only checks and the final reviewer repeat with it. Additional affected writers or remote dependencies block automatic rework. Set `maxRework: 0` to disable it. Uncertain submissions are never replayed automatically.

The OmO binary, bridge, private policy and journals are separate. Changing the policy during a run stops new dispatches. Restore the original policy to continue or use a fresh graph. Check compatibility after OmO upgrades as described below.

## Behavior and limits

- Plain `mass ulw` defaults to 12 concurrent tasks. The schema accepts 1–64 concurrent tasks and up to 256 nodes. Provider limits, quota and available resources still apply.
- The coordinator waits for T3 completion notifications. It verifies each child, run, model and final marker before releasing successors. Review unresolved receipts before retrying.
- Workers use the parent model by default. A category provides task guidance. Shared workspaces are the default, so assign distinct output files to concurrent writers.
- The panel refreshes on workflow transitions when T3 rereads the file. Completion delivery, verification and rendering take time. The file does not poll. A chat embed or an external file viewer may remain static.
- For a previously completed run, ask for its DAG in the same parent thread. Tool counts and execution times can be unavailable for jobs finished before the panel was enabled. Native terminal menus may still require the OmO CLI.
- State is local. Read [SECURITY.md](SECURITY.md) before sharing logs, screenshots or generated files.

## Maintenance

`python3 -B install-bridge.py --help` lists the digest-checked update and restore options. The installer preserves the previous bundle on replacement. After upgrading OmO or T3, check the tool inventory and try a small graph again.

`support/install-lsp.sh` is optional. It uses Node.js 20 or newer, npm and Python to install a separate TypeScript language server for the bridge. The main build does not install it.

Before sharing any changes, stage the intended source files, run `bun run check:public` from a Git checkout, and review the diff and history. The source ZIP has no Git metadata.

This repository contains bridge code and synthetic tests. OmO, T3 Code and their installed extensions are separate projects.
