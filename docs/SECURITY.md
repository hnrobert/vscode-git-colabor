# Security Model

What Git Colabor protects, how, and — just as important — what it does **not** protect against. Design context: [ARCHITECTURE.md](ARCHITECTURE.md).

## 1. Assets & adversaries

**Assets (in order of sensitivity):**

1. SSH private keys (referenced in place — never copied)
2. HTTPS passwords / personal access tokens (VS Code secret storage or session memory → vscode.git's credential-provider hook — §3.1)
3. Key passphrases (session memory ↔ `ssh-add`, via the askpass bridge)
4. Repo identity state and backups (integrity, not confidentiality)
5. The audit trail (integrity)

**Adversaries the design targets:**

| Adversary | Mitigation |
| --- | --- |
| Another *user* on a shared machine (different OS account) reading key material | no tool-owned key copies exist; `0600` state / audit / identities.json; `0700` data dir; `0600` askpass socket & session file; passphrases are never on disk at all |
| Any local observer seeing passphrases in the process list (`ps`) | Passphrases never touch `argv`: they travel over the askpass socket or an ssh tty prompt, never as CLI arguments |
| Secrets leaking into logs / the audit trail | Logger keeps a process-global redaction set; the audit log records **fingerprints only** — key bodies and passphrases are never written (asserted by an e2e test) |
| Injection through repo paths / author names | Every `git` / `ssh-add` / `ssh-keygen` call uses argument arrays, never a shell string |

**Out of scope (see §6):** malware already running as *your* user, other users of your VS Code profile, and network adversaries — this is a local-machine trust model.

## 2. Private key storage (reference mode)

- Keys are **referenced, never copied**: `identity add --key <path>` records the absolute source path plus its fingerprint; the file is never modified, moved, or deleted by the tool, and no second copy exists anywhere.
- Usability is checked at `use` time (`ssh-keygen -lf` must parse it). A broken reference — moved, renamed, rotated, or deleted source — **degrades to a key-less apply**: name/email still switch, `core.sshCommand` is not written, the agent load is skipped, and a `key-missing` warning surfaces. The identity keeps its key reference for when the file returns.
- Encryption status is probed at import with `ssh-keygen -y -P "" -f <key>` — its "incorrect passphrase" line on stderr is the verdict, and the call is time-bounded (Windows' inbox ssh-keygen prints that line and then never exits):
  - encrypted key → `encrypted-key` warning (unlocks via the extension session or an ssh-agent);
  - unencrypted key → `unencrypted-key` warning.
- Keys are **never auto-loaded** into ssh-agent. `identity use` only reports agent presence; the explicit `identity agent <id>` command loads (tree right-click "Load Key into ssh-agent"), `--remove` unloads, `--verify` proves a session passphrase correct without any agent write.
- `identity logout` removes the key from `ssh-agent` only — the file itself belongs to the user and is never touched; deleting it is the user's call.

## 3. Passphrase handling

The invariant: **a passphrase is never a command-line argument, never a logged string, and never persisted to disk by this tool** — it lives in the extension host's memory for the session (window close / reload / Remote-SSH reconnect drops it and re-prompts) or in ssh-agent's own care once you load it there.

Resolution order when loading a key (each step falls through on failure):

1. plain `ssh-add <key>` (agent or unencrypted key)
2. macOS Keychain (`ssh-add --apple-use-keychain`, when supported)
3. **askpass bridge** (extension session — §4; also reachable from the integrated terminal via session-file discovery)
4. interactive tty prompt (`stty -echo` on POSIX)

Pure-CLI context (no extension session): the tool does not store or forward passphrases at all. Either the key is already in ssh-agent, or every push prompts on the tty — `identity use` prints an `agent-reminder` pointing at `ssh-add <key>`.

### 3.1 HTTPS credentials

The token for an `https` remote is the user's call, asked when it is entered (*Add / Change HTTPS Auth Credentials…*):

| Choice | Where the token lives | Survives reload |
| --- | --- | --- |
| **Remember** | VS Code `SecretStorage` — encrypted by the OS keychain (Electron safeStorage: Keychain / DPAPI / keyring); stored on the **client** machine even in a Remote-SSH window; not synced | yes |
| **Session only** | the window's memory, like passphrases | no — typed again at the next push |
| **Never store** | nowhere; typed at every prompt | no |

The username, host and choice are not secret and always survive. Whatever the choice, the token is **never** written to `identities.json`, a git config, `~/.git-credentials` or a remote URL, never appears on `argv`, and is never logged. It reaches git only as the answer to vscode.git's credential-provider hook — in memory, inside VS Code — for the **active** identity and only for the recorded host; any other prompt falls through to VS Code's own.

git's own `credential.helper`s are taken out of the loop for the identity's host while it is active — the window's env config resets the helper list for that URL — so no helper, keychain or otherwise, receives the token from these pushes. They stay in effect for every other host.

GPG commit signing never touches a passphrase either: the tool only records *which* key to sign with (`user.signingKey` = the key's fingerprint) and lists secret keys via `gpg --list-secret-keys --with-colons` (public metadata only). Unlocking stays with git → `gpg.program` → gpg-agent / pinentry.

## 4. The askpass bridge protocol

How `ssh-add` obtains an extension-stored passphrase ([ARCHITECTURE.md §4](ARCHITECTURE.md#4-the-askpass-bridge-passphrase-channel) for the sequence diagram):

- **Endpoint:** a UNIX-domain socket at `<dataDir>/askpass-<sessionId>.sock`. The data dir is `0700`, the socket `0600` — only your OS user can connect. On Windows the endpoint is a named pipe (`\\.\pipe\git-colabor-askpass-<sessionId>`) instead — Node has no filesystem sockets there, so no file mode exists: access comes from the pipe's OS security descriptor (Windows' default grants the creating user, administrators and SYSTEM full control, and Everyone read access), and the token below gates every response.
- **Authentication:** every request carries a token generated per extension session (`randomBytes(32).toString('hex')`), compared with `node:crypto.timingSafeEqual` after a length check. A wrong token gets no error message — the connection simply closes without a response.
- **Request shape:** exactly one JSON line `{"token":"…","fingerprint":"…"}`. Only the first request per connection is handled. The response is the raw passphrase bytes; unknown fingerprint → silent close (the helper falls through to the next strategy instead of hanging).
- **Discovery:** the socket endpoint is exported via `<dataDir>/session-<pid>.json` (`0600`) so a `git colabor` you run in the integrated terminal can use the bridge. Treat that file like a capability: its reader can *ask the extension for passphrases it already knows*, nothing more.
- **Lifecycle:** the socket is unlinked on extension deactivate; stale sockets from crashed sessions are unlinked before listen. A named pipe leaves no file — it exists exactly as long as the extension host serving it.

What the token+socket protects against: *other OS users* connecting to the socket — by file mode on POSIX; on Windows by the pipe's security descriptor, with the token as the gate for any connection that does get through. What it cannot protect against: code running as your user (it can read the session file and query the bridge like any helper) — see §6.

## 5. Audit & logging

- Audit entries record: timestamp, action, identity id/name, **key fingerprint** (never the key body), repo, host, OS user, session source (`cli`/`ext`), result. The log is JSONL, mode `0600`, appended atomically; append failures never fail the user's command.
- The CLI logger maintains a `redactable` set (passphrase strings etc.); every logged message passes through `redact()` replacing occurrences with `[redacted]`.
- The extension logs to the "Git Colabor" output channel; passphrases never enter extension logs because they only ever exist inside session memory and socket writes.
- **Regression tests pin these properties:** a unit suite covers logger redaction, and an e2e test (`git-colabor/tests/e2e`) asserts the audit log never contains the passphrase or the key body after a full add → use → logout cycle.

## 6. Explicit non-guarantees

Honest boundaries:

1. **Same-user malware.** Anything running as your OS user can read `0600` files (keys, identities.json, session file) and query the askpass socket. No local tool can defend against this; don't treat the data dir as a vault.
2. **No encrypt-at-rest for imported keys** yet (§2).
3. **Audit log integrity** is mode-bit protection only — no signing or tamper-evidence. An attacker with your UID can edit history.
4. **ssh-agent residency:** once you load a key into ssh-agent (the manual `identity agent` path), the decrypted key lives in the agent's memory until removed — that is ssh-agent's trust model, not this tool's.
5. **`--json` output goes to stdout** like any CLI; if you pipe it into shared logs, that's your channel to secure. The envelope never contains key material or passphrases.
6. **Remembered HTTPS tokens** are protected by VS Code's secret storage — its OS-keychain trust model, not this tool's (§3.1).
7. **Host keys are trust-on-first-use.** The askpass-forced ssh command sets `StrictHostKeyChecking=accept-new`: the first connection to an unknown host records its key without asking (the helper cannot answer that question, and must not), exactly as an accepted "yes" would have. A CHANGED host key is still refused by ssh. On a network you do not trust, check `known_hosts` after first contact.
8. **The Windows agent relay widens nothing.** Git for Windows' ssh cannot open the ssh-agent service's pipe, so on Windows the extension runs `src/agent/agent-relay.pl` under Git's perl and carries ssh's agent connections to the host, which talks to the service (ARCHITECTURE §4). The relay listens on `<dataDir>/agent.sock` (mode `0600`, inside the `0700` data dir) and its channel to the host is the pair of pipes it was spawned with — so the set of processes that can ask the agent to sign is exactly the set that could already open the service's pipe: your own user's. Same-user malware is out of scope (§6.1) either way. The relay holds no key material and makes no decisions; it forwards bytes.

## 7. Reporting

Found a security issue? Please open a private security advisory on [github.com/hnrobert/vscode-git-colabor](https://github.com/hnrobert/vscode-git-colabor/security/advisories) rather than a public issue.
