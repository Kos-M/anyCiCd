# Changelog

## Unreleased

### Changed: hook startup, environment and timeout (#6)

- **The server checks its hooks at startup.** Every configured hook must exist, be a file, have a type that can be started and be executable on POSIX. Before, a bad hook showed up as a 500 on the first webhook. Now the server prints the problems and exits with code 1.
- **Hooks must be inside `exec/`.** The check follows links. A link that leads out of the folder is refused. This is new. A hook kept elsewhere stops the server from starting. Set `ANYCICD_EXEC_DIR` to use another folder.
- **Hooks no longer get the server's environment.** They get `PATH`, `HOME`, the proxy variables, the `LC_*` locale variables and the other basics of the platform, plus `ANYCICD_PAYLOAD_FILE` and `ANYCICD_EVENT`. `SECRET` is never passed. A hook that read another variable (for example one set in `.env`) must have it listed in the new `ANYCICD_HOOK_ENV`.
- **A hook is killed after 300 seconds.** Set `ANYCICD_HOOK_TIMEOUT` (in seconds) to change this. `0` turns the limit off. A hook that runs out of time makes the route answer 500 with status code 124. Only the hook's own process is killed.
- `exec/on_repo_push.sh` and `exec/example_deploy.sh` read the payload from `ANYCICD_PAYLOAD_FILE` and no longer use `$1`.

### Changed: hook payload delivery (#6)

- The payload is now written to a temporary file (mode 0600, in a private folder, deleted when the hook exits). Its path is in `ANYCICD_PAYLOAD_FILE`. The event name, such as `repo_push`, is in `ANYCICD_EVENT`. Use the file for large payloads. It also removes the argument size limit that broke the launch for big issue bodies.
- **Hooks get no stdin.** Before, they inherited the server's stdin. The payload contains text that anyone can write. It is not put on stdin.
- **Windows `.exe` hooks no longer get the payload as the first argument.** POSIX keeps `$1` for one release with a deprecation warning (it is left out above 100 KB). Windows does not. A 2.1.0 `.exe` hook that reads `argv[1]` breaks and must read `ANYCICD_PAYLOAD_FILE` instead.
- **New:** Windows hooks can be `.bat`, `.cmd` and `.ps1` as well as `.exe` and `.com`. They are started by file type from a fixed list, never through a shell string. Other types are refused. Batch hooks must not expand the payload with `%...%`. See the README.
- If the payload file cannot be written (for example, the disk is full or the temp folder is not writable), the hook is not run. The error is logged and the route returns its usual JSON failure response. If the file cannot be removed after the hook ends, a warning is logged and the hook's exit code is kept.

### Changed: event header must match the route

- A request whose `X-GitHub-Event` or `X-Gitea-Event` header does not match the route it was sent to now gets `400` and the hook does not run. For example a `delete` event sent to `/api/repo/push`. **If you pointed a "send me everything" webhook at one route such as `/api/repo/push`, the other events will start showing as failed deliveries.** Select only the matching event in the webhook settings, or add one webhook per route.
- This only catches a webhook pointed at the wrong URL. The event header is not covered by the signature, so it is not replay protection.
- A `ping` event returns `200` and does not run the hook, so a newly created GitHub webhook shows as delivered.
- `/api/repo/create` still runs for a `repository` event whose `action` is `created`, and `/api/repo/delete` for `deleted`. GitHub and Gitea use that event when the repository itself is created or deleted. Branch and tag creates and deletes stay on the `create` and `delete` events. Other actions, such as `renamed`, do not run these hooks.
- A request without an event header still runs the route as before. GitLab requests are not checked by event name.

### Fixed

- Form-encoded webhooks (`application/x-www-form-urlencoded`, `payload=<json>`) now reach the hook as JSON instead of raw bytes. GitHub signs the form body and Gitea signs the JSON payload inside it. Both are accepted. A Gitea form payload reaches the hook exactly as it was signed, in `ANYCICD_PAYLOAD_FILE` (and `$1` on POSIX).
- A signed Gitea webhook ran its hook twice, because Gitea sends the signature in two headers. It now runs once.
- `sample.env` spelled the issue milestone hooks `issues_milistone` and `issues_demilistone`. The server reads `issues_milestone` and `issues_demilestone`, so those hooks never ran and the routes answered `500`. If you copied the old names into your `.env`, rename them.

## 2.1.0

### Security

- **Fixed command injection in webhook hook execution** (#5). Hooks were run through a shell with the JSON payload wrapped in single quotes. A `'` in any payload field (commit message, branch name, issue title, comment, label) broke out of the quotes and ran as shell commands. Anyone able to push a commit or open an issue on the watched repository could run arbitrary commands on the server. Hooks now run directly, without a shell, and get the payload as a single argument. Thanks to @aroh3006 for reporting and fixing this. **All users should upgrade.**
- Updated dependencies to clear every production advisory reported by `yarn audit`, including a critical IP spoofing issue in `proxy-addr` and denial-of-service issues in `path-to-regexp`, `body-parser`, `compression` and `qs` (#9, #13, #14).

### Changed: hook requirements

- Each hook is run directly, not through a shell. On Linux/macOS it must be **executable** (`chmod +x exec/your_hook.sh`) and start with a **shebang** line such as `#!/bin/bash`. This was already required before, but is now documented.
- The payload is still passed as the first argument (`$1`).
- Hook output still goes to the server console.
- **Windows:** hooks currently need to be `.exe`. Node.js refuses to run `.bat`/`.cmd` files without a shell. Safe batch and PowerShell support is planned in #6.
- `exec/example_deploy.sh` is now committed as executable.

### CI and releases

- Every pull request runs format, lint and typecheck checks, the test suite on Linux, Windows and macOS with Node 22/24/26, a build and smoke test of the packaged binary, dependency review and CodeQL (#7).
- New end-to-end webhook tests cover signature verification for GitHub, Gitea and GitLab, routing, and hook execution (#7).
- Releases are built and tested by CI, and published with a `SHA256SUMS` file and a build provenance attestation. Verify a download with `gh attestation verify <zip> --repo Kos-M/anyCiCd`.
