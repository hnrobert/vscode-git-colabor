#!/usr/bin/env bash
# One-command remote dev loop for the Git Colabor extension.
#
# Why this exists: `--extensionDevelopmentPath` does NOT carry into a
# Remote-SSH window (the dev extension is never installed server-side), so
# F5 cannot test remote behavior. Instead: build + package the vsix, push it
# to the host, install it into the vscode-server with the server's own CLI,
# ask already-open windows to do a FULL reload (they watch a marker file and
# run "Developer: Reload Window" — package.json menu contributions only
# refresh on a window reload), and open/focus the remote window.
#
# Usage:
#   build-scripts/remote-dev.sh dev <host> [remote-dir]
#       One-shot demo: provision a demo repo (multi-committer history +
#       .git-coauthors, idempotent — default $HOME/git-colabor-demo on the
#       host) and run the full install below, then open it.
#   build-scripts/remote-dev.sh install <host> <remote-dir>
#       Full loop: build → package → upload → server-side install →
#       reload marker → open window. No defaults: pass both args.
#   build-scripts/remote-dev.sh logs <host>
#       Tail the newest remote extension-host log (the "dev console").
#   build-scripts/remote-dev.sh status <host>
#       Show whether the extension is installed on the server.
#
# The host alias must exist in ~/.ssh/config (used by ssh) and must be the
# same name Remote-SSH shows (used as ssh-remote+<host>).
#
# POSIX hosts AND Windows hosts (OpenSSH Server). The remote platform is
# detected once per run; every remote step has a PowerShell implementation
# for Windows, because its OpenSSH server runs commands in cmd.exe or
# PowerShell — no `sh` scripts, no `~`, no `cat`/`pgrep`/`python3` — and the
# extension's data dir there is %APPDATA%\git-colabor.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

usage() {
  echo "usage: $0 dev <host> [remote-dir]" >&2
  echo "       $0 install <host> <remote-dir>" >&2
  echo "       $0 logs <host>" >&2
  echo "       $0 status <host>" >&2
  exit 2
}

# ── remote platform ─────────────────────────────────────────────────────────

REMOTE_OS="" # posix | windows — detected once (see remote_os)

is_windows() { [ "$REMOTE_OS" = windows ]; }

# %OS% is expanded by cmd.exe, $OS by PowerShell and bash; every Windows
# process carries OS=Windows_NT, and no POSIX host exports a variable of
# that name.
remote_os() {
  if [ -z "$REMOTE_OS" ]; then
    case "$(ssh -o IdentitiesOnly=yes "$HOST" 'echo "[$OS][%OS%]"' 2>/dev/null)" in
      *Windows_NT*) REMOTE_OS=windows ;;
      *) REMOTE_OS=posix ;;
    esac
  fi
}

# ── Windows hosts: running PowerShell there ─────────────────────────────────

# Run a PowerShell script on the host. The script travels as an
# -EncodedCommand — one token of [A-Za-z0-9+/=] that cmd.exe, PowerShell and
# bash alike pass through untouched — so it needs no quoting in whatever
# shell the host defaults to. stdin is deliberately never used for a payload:
# Windows OpenSSH stalls on multi-Megabyte stdin streams (measured: up to
# ~1 MB gets through, more hangs forever), so files go over scp/SFTP.
# cmd.exe caps a command line at 8191 characters: keep every script compact.
WIN_PS_PREAMBLE='$ProgressPreference="SilentlyContinue";[Console]::OutputEncoding=[Text.Encoding]::UTF8;$ErrorActionPreference="Stop";'

win_ps() {
  local b64
  b64="$(printf '%s' "$WIN_PS_PREAMBLE$1" | iconv -f UTF-8 -t UTF-16LE | base64 | tr -d '\n')"
  if [ "${#b64}" -gt 7900 ]; then
    echo "internal error: remote script too long for a Windows command line (${#b64} chars)" >&2
    return 1
  fi
  # -OutputFormat Text: errors arrive as readable text, not CLIXML
  ssh -o IdentitiesOnly=yes "$HOST" "powershell.exe -NoProfile -NonInteractive -OutputFormat Text -EncodedCommand $b64"
}

# Capture a remote script's output. Windows PowerShell ends every line with
# CRLF and bash strips only the LF, so without this a CR would ride invisible
# at the end of every parsed value — a server path, a file size, an answer.
win_capture() { win_ps "$1" | tr -d '\r'; }

# The content of a PowerShell single-quoted string (' is doubled). Split and
# join in plain assignments, for the same reason as fill(): with
# `${var//\'/\'\'}` bash 5 yields O''Brien but bash 3.2 yields O\'\'Brien.
ps_lit() {
  local s="$1" out="" q="'"
  while :; do
    case "$s" in
      *"$q"*)
        out="$out${s%%"$q"*}''"
        s="${s#*"$q"}"
        ;;
      *)
        break
        ;;
    esac
  done
  printf '%s' "$out$s"
}

# fill <template> NAME value [NAME value…] — replace __NAME__ placeholders,
# substituting every value VERBATIM.
#
# Deliberately not `${var//__NAME__/$value}`: bash 5 treats backslashes in
# that replacement as escapes, which silently turned the probe's regular
# expression `^\\\\\.\\pipe\\` into an invalid `^\\\.\pipe\` on its way to
# the host. Splitting on the placeholder and joining in plain assignments
# touches no backslash, and two checks turn any slip into an explicit LOCAL
# error instead of a broken script sent to the host: every NAME must exist
# in the original template, and every value must survive the whole run
# intact (a later placeholder cannot rewrite an earlier value).
fill() {
  local tpl="$1" s="$1" key val rest out i n next
  shift
  n=$#
  i=1
  while [ "$i" -lt "$n" ]; do
    next=$((i + 1))
    key="__${!i}__"
    val="${!next}"
    case "$tpl" in
      *"$key"*) ;;
      *)
        echo "internal error: the template has no $key placeholder" >&2
        return 1
        ;;
    esac
    rest="$s"
    out=""
    while :; do
      case "$rest" in
        *"$key"*)
          out="$out${rest%%"$key"*}$val"
          rest="${rest#*"$key"}"
          ;;
        *)
          break
          ;;
      esac
    done
    s="$out$rest"
    i=$((i + 2))
  done
  i=1
  while [ "$i" -lt "$n" ]; do
    next=$((i + 1))
    val="${!next}"
    if [ -n "$val" ]; then
      case "$s" in
        *"$val"*) ;;
        *)
          echo "internal error: __${!i}__ was not substituted verbatim" >&2
          return 1
          ;;
      esac
    fi
    i=$((i + 2))
  done
  printf '%s' "$s"
}

# The PowerShell scripts below are read into variables straight from their
# here-documents (`read -r -d ''`, which just reads to EOF). NOT with
# `$(cat <<'PS' …)`: bash 3.2 — the /bin/bash every macOS ships with — cannot
# parse a here-document holding parentheses or backticks inside a command
# substitution, and would read the PowerShell as shell.
# The vscode-server directory: the one matching the local VS Code commit
# when present, else the newest. Both layouts Remote-SSH has used on Windows
# are searched — the CLI's cli\servers\Stable-<commit>\server and the older
# bin\<commit>.
read -r -d '' WIN_FIND_SERVER <<'PS' || true
$root = Join-Path $env:USERPROFILE ".vscode-server"
$want = "__COMMIT__"
$cands = @(Get-ChildItem (Join-Path $root "cli\servers") -Directory -ErrorAction SilentlyContinue | ForEach-Object { Join-Path $_.FullName "server" })
$cands += @(Get-ChildItem (Join-Path $root "bin") -Directory -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName })
$best = $null; $bestTime = [datetime]::MinValue
foreach ($c in $cands) {
  if (-not ((Test-Path (Join-Path $c "node.exe")) -and (Test-Path (Join-Path $c "out\server-main.js")))) { continue }
  if ($c -like "*$want*") { $best = $c; break }
  $t = (Get-Item $c).LastWriteTime
  if ($t -gt $bestTime) { $best = $c; $bestTime = $t }
}
if (-not $best) { [Console]::Error.WriteLine("no vscode-server found on host"); exit 1 }
$best
PS

# The demo repo (idempotent), same content as the POSIX version. __DIR__ is
# a PowerShell expression for the directory. Reports the directory it used
# on the last line.
read -r -d '' WIN_DEMO_REPO <<'PS' || true
$dir = __DIR__
if (Test-Path (Join-Path $dir ".git")) { "demo already provisioned: $dir"; "demo_dir=$dir"; exit 0 }
$git = (Get-Command git -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
if (-not $git) {
  foreach ($c in @("$env:ProgramFiles\Git\cmd\git.exe", "${env:ProgramFiles(x86)}\Git\cmd\git.exe", "$env:LOCALAPPDATA\Programs\Git\cmd\git.exe")) {
    if (Test-Path $c) { $git = $c; break }
  }
}
if (-not $git) { [Console]::Error.WriteLine("git not found on the host — the demo repo needs Git for Windows"); exit 1 }
New-Item -ItemType Directory -Force $dir | Out-Null
& $git -C $dir init -q
if ($LASTEXITCODE) { exit 1 }
function commit($n, $e, $m) {
  & $git -C $dir -c "user.name=$n" -c "user.email=$e" commit -q --allow-empty -m $m
  if ($LASTEXITCODE) { exit 1 }
}
commit "Alice Example" "alice@example.com" "initial commit"
commit "Bob Pair" "bob@example.com" "feature: co-author flow"
commit "Alice Example" "alice@example.com" "fix: trailer sync"
commit "Carol Import" "carol@example.com" "docs: demo history"
$catalogue = '{', '  "coauthors": {', '    "jd": { "name": "Jamie Doe", "email": "jamie@example.com" },', '    "rk": { "name": "Richard Kotze", "email": "rkotze@example.com" }', '  }', '}' -join "`n"
[IO.File]::WriteAllText((Join-Path $dir ".git-coauthors"), $catalogue + "`n")
& $git -C $dir add .git-coauthors
if ($LASTEXITCODE) { exit 1 }
commit "Alice Example" "alice@example.com" "add co-author catalogue"
"demo created: $dir (5 commits / 3 committers / .git-coauthors)"
"demo_dir=$dir"
PS

# Install + verify + "is a window connected", in ONE round trip. The window
# probe shares the logic of host_has_window below and reports on the last
# line; everything before is the server CLI's own output. The upload is
# checked first: an incomplete vsix would otherwise fail inside the CLI.
read -r -d '' WIN_INSTALL <<'PS' || true
$server = '__SERVER__'
$vsix = Join-Path $env:USERPROFILE "git-colabor-dev.vsix"
if (-not (Test-Path $vsix)) { [Console]::Error.WriteLine("ERROR: the vsix did not arrive on the host"); exit 1 }
$size = (Get-Item $vsix).Length
if ([string]$size -ne "__SIZE__") { [Console]::Error.WriteLine("ERROR: the vsix arrived incomplete — $size of __SIZE__ bytes"); exit 1 }
$node = Join-Path $server "node.exe"
$main = Join-Path $server "out\server-main.js"
& $node $main --install-extension $vsix --force
if ($LASTEXITCODE) { exit 1 }
Remove-Item $vsix -ErrorAction SilentlyContinue
$list = & $node $main --list-extensions --show-versions
if (-not ($list -match "hnrobert\.vscode-git-colabor@")) { [Console]::Error.WriteLine("ERROR: extension not found in server list"); exit 1 }
__PROBE_WINDOW__
PS

# Is a window connected? A live askpass pipe proves it — each extension host
# starts one — and its descriptor file names the pipe and the pid. A running
# vscode-server is the fallback (same as the POSIX pgrep): it lives only
# while a client is connected. Ends with "have_window=0" or "have_window=1".
read -r -d '' WIN_PROBE_WINDOW <<'PS' || true
$data = Join-Path $env:APPDATA "git-colabor"
# .NET lists pipes WITH their \\.\pipe\ prefix: bare names are compared on both sides
try { $names = @([IO.Directory]::GetFiles("\\.\pipe\") | ForEach-Object { $_ -replace "^\\\\\.\\pipe\\", "" }) } catch { $names = @() }
$live = $false
foreach ($f in (Get-ChildItem $data -Filter "session-*.json" -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 5)) {
  try { $j = Get-Content $f.FullName -Raw | ConvertFrom-Json } catch { continue }
  if (-not $j.pid -or -not (Get-Process -Id $j.pid -ErrorAction SilentlyContinue)) { continue }
  $name = ([string]$j.socketPath) -replace "^\\\\\.\\pipe\\", ""
  if ($name -and ($names -contains $name)) { $live = $true; break }
}
if (-not $live) {
  $running = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match "vscode-server.*server-main" }
  if ($running) { $live = $true }
}
"have_window=$([int]$live)"
PS

# Ask already-open windows on the host to pick up the new build: the
# extension polls <dataDir>/dev-reload. The marker carries the sha256 of the
# NEW package.json (canonical JSON) — when the running extension compares it
# against the manifest VS Code registered for its window and they match
# (code-only deploy: commands/menus unchanged), it restarts just the
# extension host; a mismatch (new commands/menus) needs a full window reload. (Windows running a build from before this mechanism
# need one last manual "Developer: Reload Window".)
read -r -d '' WIN_MARKER <<'PS' || true
$data = if ($env:APPDATA) { $env:APPDATA } else { Join-Path $env:USERPROFILE "AppData\Roaming" }
$dir = Join-Path $data "git-colabor"
New-Item -ItemType Directory -Force $dir | Out-Null
[IO.File]::WriteAllText((Join-Path $dir "dev-reload"), "__HASH__")
PS

read -r -d '' WIN_LIST_EXTENSIONS <<'PS' || true
$server = '__SERVER__'
& (Join-Path $server "node.exe") (Join-Path $server "out\server-main.js") --list-extensions --show-versions
PS

# The extension's own output-channel log — the server persists it as
# exthost<N>\HNRobert.vscode-git-colabor\Git Colabor.log — newest first;
# the extension host's log is the fallback. Searched across ALL session
# directories: the newest one is usually just a server-CLI run
# (remoteCLI.log only), not the session a window is attached to.
read -r -d '' WIN_LOGS <<'PS' || true
$logs = Join-Path $env:USERPROFILE ".vscode-server\data\logs"
$file = Get-ChildItem $logs -Recurse -Depth 4 -Filter "Git Colabor.log" -ErrorAction SilentlyContinue | Where-Object { $_.FullName -match "HNRobert\.vscode-git-colabor" } | Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not $file) { $file = Get-ChildItem $logs -Recurse -Depth 4 -Filter "remoteexthost.log" -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1 }
if (-not $file) { [Console]::Error.WriteLine("no extension-host log under $logs"); exit 1 }
"==> $($file.FullName)"
# -Encoding UTF8: the log has no BOM, and Windows PowerShell would otherwise read it in the ANSI code page
Get-Content -LiteralPath $file.FullName -Encoding UTF8 -Tail 60 -Wait
PS

# ── remote steps ────────────────────────────────────────────────────────────

# Locate the vscode-server install on the host. Prefer the server matching
# the local VS Code commit (extensions are shared across commits, but the
# running server is the one that matters), else the newest.
remote_server_dir() {
  if is_windows; then
    win_capture "$(fill "$WIN_FIND_SERVER" COMMIT "$WANT_COMMIT")"
    return
  fi
  local want_commit="$WANT_COMMIT"
  ssh -o IdentitiesOnly=yes "$HOST" "
    s=\$(ls -d ~/.vscode-server/cli/servers/Stable-$want_commit/server 2>/dev/null | head -1)
    [ -n \"\$s\" ] || s=\$(ls -d ~/.vscode-server/cli/servers/Stable-*/server 2>/dev/null | sort -V | tail -1)
    [ -n \"\$s\" ] || { echo 'no vscode-server found on host' >&2; exit 1; }
    echo \"\$s\"
  "
}

# sha256 of a package.json as CANONICAL JSON — the form the running extension
# hashes the manifest VS Code registered for its window (src/devReload.ts).
# Not the raw file: after a reinstall the file on disk is already the NEW one,
# so hashing it made every deploy look code-only and new menus never reached
# an open window.
manifest_hash() {
  node -e 'process.stdout.write(JSON.stringify(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))))' "$1" \
    | shasum -a 256 | cut -d' ' -f1
}

# (marker rationale: see WIN_MARKER above)
touch_reload_marker() {
  local hash
  hash="$(manifest_hash "$ROOT/package.json")"
  if is_windows; then
    win_ps "$(fill "$WIN_MARKER" HASH "$hash")"
    return
  fi
  ssh -o IdentitiesOnly=yes "$HOST" "mkdir -p \"\$HOME/.config/git-colabor\" && printf '%s' '$hash' > \"\$HOME/.config/git-colabor/dev-reload\""
}

# Provision the demo repo on the host (idempotent): a short history with
# several committers (so identity auto-import has candidates the moment the
# window opens) plus a .git-coauthors catalogue. With no REMOTE_DIR the host
# default is used and reported back in REMOTE_DIR.
setup_demo_repo() {
  local out
  if is_windows; then
    local dir_expr
    if [ -n "$REMOTE_DIR" ]; then dir_expr="'$(ps_lit "$REMOTE_DIR")'"
    else dir_expr='(Join-Path $env:USERPROFILE "git-colabor-demo")'; fi
    out="$(win_capture "$(fill "$WIN_DEMO_REPO" DIR "$dir_expr")")"
    # the host's own message; the directory it reports is parsed below
    printf '%s\n' "$out" | grep -v '^demo_dir=' || true
    REMOTE_DIR="$(printf '%s\n' "$out" | sed -n 's/^demo_dir=//p' | tail -1)"
    [ -n "$REMOTE_DIR" ] || { echo "could not determine the demo directory on $HOST" >&2; exit 1; }
    return
  fi
  ssh -o IdentitiesOnly=yes "$HOST" '
    set -e
    dir="'"$REMOTE_DIR"'"
    if [ -d "$dir/.git" ]; then
      echo "demo already provisioned: $dir"
      exit 0
    fi
    mkdir -p "$dir" && cd "$dir"
    git init -q
    c() { git -c user.name="$1" -c user.email="$2" commit -q --allow-empty -m "$3"; }
    c "Alice Example" alice@example.com "initial commit"
    c "Bob Pair" bob@example.com "feature: co-author flow"
    c "Alice Example" alice@example.com "fix: trailer sync"
    c "Carol Import" carol@example.com "docs: demo history"
    cat > .git-coauthors <<"EOF"
{
  "coauthors": {
    "jd": { "name": "Jamie Doe", "email": "jamie@example.com" },
    "rk": { "name": "Richard Kotze", "email": "rkotze@example.com" }
  }
}
EOF
    git add .git-coauthors
    git -c user.name="Alice Example" -c user.email=alice@example.com commit -q -m "add co-author catalogue"
    echo "demo created: $dir (5 commits / 3 committers / .git-coauthors)"
  '
}

# Is a VS Code window with our extension already connected to this host?
# A live askpass socket proves it (each window's extension host starts one;
# dead hosts/windows leave stale files but the connect fails). When the
# probe is silent (mid-reload, stale sweep, no python3), a running
# vscode-server process still proves a connected window; only when BOTH are
# silent do we open one.
host_has_window() {
  if is_windows; then
    [ "$(win_capture "$WIN_PROBE_WINDOW")" = "have_window=1" ]
    return
  fi
  ssh -o IdentitiesOnly=yes "$HOST" 'python3 - <<"PY" 2>/dev/null
import glob, json, os, socket, sys
files = sorted(glob.glob(os.path.expanduser("~/.config/git-colabor/session-*.json")), key=os.path.getmtime, reverse=True)
for f in files[:5]:
    try:
        d = json.load(open(f))
    except Exception:
        continue
    try:
        s = socket.socket(socket.AF_UNIX)
        s.settimeout(1)
        s.connect(d["socketPath"])
        s.close()
        sys.exit(0)
    except Exception:
        continue
sys.exit(1)
PY'
  # fallback: a running vscode-server means some window is connected — the
  # session-file probe above can miss (mid-reload, stale sweep, no python3)
  ssh -o IdentitiesOnly=yes "$HOST" 'pgrep -f "vscode-server.*server-main" >/dev/null 2>&1'
}

do_install() {
  echo "==> build + package"
  (cd "$ROOT" && pnpm build >/dev/null && pnpm package >/dev/null)
  VSIX="$(ls -t "$ROOT"/vscode-git-colabor-*.vsix | head -1)"
  VSIX_NAME="$(basename "$VSIX")"
  VSIX_SIZE="$(wc -c < "$VSIX" | tr -d ' ')"
  echo "    packaged: $VSIX_NAME ($VSIX_SIZE bytes)"

  echo "==> upload to $HOST"
  if is_windows; then
    # Over the SFTP subsystem: binary-safe, with real flow control (stdin is
    # no option on Windows OpenSSH — see the note above win_ps). A relative
    # remote path keeps spaces in the profile directory out of the picture;
    # the install step checks the size before trusting the file.
    scp -o IdentitiesOnly=yes -q "$VSIX" "$HOST:git-colabor-dev.vsix" < /dev/null
    echo "    $VSIX_SIZE bytes over SFTP"
  else
    # scp's SFTP subsystem may be unavailable on the host (NAS etc.), so push
    # the file through plain ssh stdin instead.
    # \$HOME so the path expands on the host, not locally (remote $HOME may
    # differ, and a literal ~ would not expand inside the quoted command).
    REMOTE_VSIX="\$HOME/git-colabor-dev.vsix"
    ssh -o IdentitiesOnly=yes "$HOST" "cat > $REMOTE_VSIX" < "$VSIX"
  fi

  echo "==> install into vscode-server on $HOST"
  SERVER="$(remote_server_dir)"
  if is_windows; then
    # install, verification and the window probe in one round trip — each
    # ssh session is a handshake over a rate-limited tunnel
    local out have_window
    out="$(win_capture "$(fill "$WIN_INSTALL" SERVER "$(ps_lit "$SERVER")" SIZE "$VSIX_SIZE" PROBE_WINDOW "$WIN_PROBE_WINDOW")")"
    # the server CLI's own lines, indented; the probe's answer is parsed below
    printf '%s\n' "$out" | grep -v '^have_window=' | sed 's/^/    /' || true
    have_window="$(printf '%s\n' "$out" | sed -n 's/^have_window=//p' | tail -1)"
    [ "$have_window" = 0 ] || [ "$have_window" = 1 ] || { echo "    ERROR: no answer from the install step" >&2; exit 1; }
    echo "==> verify"
    echo "    installed server-side ✓"
    # Decide BEFORE touching the reload marker: the marker reloads windows,
    # and a reloading extension host tears its askpass session down before the
    # new one lands — checking after would see zero live sessions and open a
    # DUPLICATE window.
    echo "==> check for a connected window"
    if [ "$have_window" = 1 ]; then
      HAVE_WINDOW=1
      echo "    a window is already connected — the reload marker will update it"
    else
      HAVE_WINDOW=0
      echo "    no connected window found — will open one"
    fi
  else
    ssh -o IdentitiesOnly=yes "$HOST" "\"$SERVER/node\" \"$SERVER/out/server-main.js\" --install-extension \"$REMOTE_VSIX\" --force"
    ssh -o IdentitiesOnly=yes "$HOST" "rm -f $REMOTE_VSIX"

    echo "==> verify"
    if ssh -o IdentitiesOnly=yes "$HOST" "\"$SERVER/node\" \"$SERVER/out/server-main.js\" --list-extensions --show-versions" | grep -F "hnrobert.vscode-git-colabor@"; then
      echo "    installed server-side ✓"
    else
      echo "    ERROR: extension not found in server list" >&2
      exit 1
    fi

    # Decide BEFORE touching the reload marker: the marker reloads windows,
    # and a reloading extension host tears its askpass session down before the
    # new one lands — checking after would see zero live sessions and open a
    # DUPLICATE window.
    echo "==> check for a connected window"
    if host_has_window; then
      HAVE_WINDOW=1
      echo "    a window is already connected — the reload marker will update it"
    else
      HAVE_WINDOW=0
      echo "    no connected window found — will open one"
    fi
  fi

  echo "==> ask open windows for a full reload"
  touch_reload_marker

  echo "==> open remote window"
  if [ "$HAVE_WINDOW" = 1 ]; then
    echo "    not opening another (existing window reloaded above)"
  else
    code --remote "ssh-remote+$HOST" "$REMOTE_DIR"
  fi
  echo "
Done. Windows on $HOST watch the dev-reload marker and reload themselves
within ~2s (windows still running a pre-marker build need one last manual
'Developer: Reload Window'). Live logs: $0 logs $HOST"
}

# ── entry point ─────────────────────────────────────────────────────────────

main() {
  COMMAND="${1:-}"
  HOST="${2:-}"
  # validate the invocation first; the arguments are resolved below, once the
  # platform is known (`dev` without a directory may have to ask the host)
  case "$COMMAND" in
    dev|logs|status) [ -n "$HOST" ] || usage ;;
    install) [ -n "$HOST" ] && [ -n "${3:-}" ] || usage ;;
    *) usage ;;
  esac

  WANT_COMMIT="$(code --version | sed -n 2p)"
  case "$WANT_COMMIT" in
    *[!0-9a-f]*|'') echo "cannot determine the local VS Code commit (is 'code' on PATH?)" >&2; exit 1 ;;
  esac
  remote_os

  # the default demo directory is the host's to name (on Windows the
  # provisioning script reports it back instead)
  case "$COMMAND" in
    dev)
      REMOTE_DIR="${3:-}"
      if [ -z "$REMOTE_DIR" ] && ! is_windows; then
        REMOTE_DIR="$(ssh -o IdentitiesOnly=yes "$HOST" 'echo "$HOME/git-colabor-demo"')"
      fi
      ;;
    install) REMOTE_DIR="${3:-}" ;;
  esac

  case "$COMMAND" in
    dev)
      echo "==> provision demo repo"
      setup_demo_repo # on Windows, sets REMOTE_DIR when none was given
      do_install
      ;;

    install)
      do_install
      ;;

    logs)
      if is_windows; then win_ps "$WIN_LOGS"; return; fi
      ssh -o IdentitiesOnly=yes "$HOST" 'LOGS=$(ls -td ~/.vscode-server/data/logs/*/ 2>/dev/null | head -1); find "$LOGS" -path "*exthost*" -name "*.log" 2>/dev/null | head -3 | xargs -r tail -f'
      ;;

    status)
      SERVER="$(remote_server_dir)"
      echo "server: $HOST:$SERVER"
      if is_windows; then
        local listed
        if ! listed="$(win_capture "$(fill "$WIN_LIST_EXTENSIONS" SERVER "$(ps_lit "$SERVER")")")"; then
          echo "ERROR: could not list the extensions of $SERVER on $HOST" >&2
          exit 1
        fi
        printf '%s\n' "$listed" | grep -i "vscode-git-colabor" || echo "(git-colabor not installed on $HOST)"
      else
        ssh -o IdentitiesOnly=yes "$HOST" "\"$SERVER/node\" \"$SERVER/out/server-main.js\" --list-extensions --show-versions" | grep -i "vscode-git-colabor" || echo "(git-colabor not installed on $HOST)"
      fi
      ;;
  esac
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
fi
