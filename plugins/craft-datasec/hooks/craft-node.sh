#!/usr/bin/env bash
# Find a working Node interpreter and exec the Craft hook with it.
#
# The hook manifests name `node` bare, which resolves against whatever PATH the
# Host process happened to have. A GUI-launched Host can carry shim directories
# (volta, fnm, nvm) whose folders exist but hold nothing, or resolve a Node older
# than the bundles' target (`node >= 23`). This shim probes candidates with a
# version check instead of trusting PATH order, remembers the winner for a day,
# and fails with one clear stderr line when nothing works.
#
# Same problem Anthropic's own security-guidance plugin solves with
# hooks/sg-python.sh; this is the Node variant, sized to the Node reality:
# `node -p process.versions.node` is a single probe, and there are no
# multi-word commands or Store aliases to filter out.
#
# Invocation from a hooks manifest (shell form, Git Bash on Windows):
#   bash "${CLAUDE_PLUGIN_ROOT}/hooks/craft-node.sh" \
#        "${CLAUDE_PLUGIN_ROOT}/dist/plugin/craft-codex-hook.cjs" --member context --host claude
# Everything after the shim path is passed through to Node.
#
# CRAFT_NODE_BIN wins outright when it names a working Node — the escape hatch
# for a machine that wants a specific install without editing the manifest.
set -u

CRAFT_TARGET=""
case "${1:-}" in
    ""|-*) echo "craft-node: expected the bundle path as the first argument" >&2; exit 1 ;;
    *) CRAFT_TARGET="$1" ;;
esac

# Git Bash hands script paths in POSIX form (`/d/...`); a Windows node.exe
# would read that as `D:\d\...`. Convert the target before exec, same fix as
# sg-python.sh applies for Python.
if command -v cygpath >/dev/null 2>&1; then
    CRAFT_TARGET=$(cygpath -w "$CRAFT_TARGET" 2>/dev/null || printf '%s' "$CRAFT_TARGET")
    set -- "$CRAFT_TARGET" "${@:2}"
fi

# A probe the shim can call as a function (test harnesses inject one).
craft_probe() {
    # Prints nothing and exits 0 iff the interpreter reports a version that can
    # load the bundle AND can read it. stdout is discarded too: a name that
    # resolves to a non-Node stub (Windows' WSL node alias prints a UTF-16
    # install notice on stdout) must not leak its banner into the hook's output.
    #
    # The bundle imports `node:sqlite` statically at its top level, and that
    # module only loads without a flag from 22.13 and from 23.4 on. Node
    # 22.5-22.12 and 23.0-23.3 have the module but still need
    # --experimental-sqlite, so accepting them would pass the probe and then
    # crash the hook on its first import.
    local version major minor
    version=$("$1" -p process.versions.node 2>/dev/null) || return 1
    case "$version" in
        [0-9]*) ;;
        *) return 1 ;;
    esac
    major="${version%%.*}"
    minor="${version#*.}"; minor="${minor%%.*}"
    case "$major" in
        ''|*[!0-9]*) return 1 ;;
    esac
    case "$minor" in
        ''|*[!0-9]*) return 1 ;;
    esac
    if [ "$major" -ge 24 ]; then
        return 0
    fi
    if [ "$major" -eq 23 ] && [ "$minor" -ge 4 ]; then
        return 0
    fi
    if [ "$major" -eq 22 ] && [ "$minor" -ge 13 ]; then
        return 0
    fi
    return 1
}

craft_readable() {
    # The interpreter must see the bundle through its own eyes: a shim that
    # answers `-e` fine can still fail on the script (path-form mismatch).
    [ -r "$CRAFT_TARGET" ]
}

craft_failed=""
craft_found=""
craft_found_version=""
seen_version=""

craft_try() {
    [ -n "$craft_found" ] && return 0
    command -v "$1" >/dev/null 2>&1 || { craft_failed="${craft_failed:+$craft_failed, }$1 (not found)"; return 0; }
    if ! craft_probe "$1"; then
        # Name the version that was rejected: "probe failed" alone leaves the
        # operator guessing between a missing binary and a too-old Node.
        seen_version=$("$1" -p process.versions.node 2>/dev/null) || seen_version=""
        case "$seen_version" in
            [0-9]*) craft_failed="${craft_failed:+$craft_failed, }$1 (Node $seen_version; needs 23.4+ for node:sqlite)" ;;
            *) craft_failed="${craft_failed:+$craft_failed, }$1 (probe failed)" ;;
        esac
        return 0
    fi
    if ! craft_readable; then
        craft_failed="${craft_failed:+$craft_failed, }$1 (cannot read $CRAFT_TARGET)"
        return 0
    fi
    craft_found="$1"
    # Remember the real executable, never the PATH name: `node` can be a shim
    # that later resolves elsewhere, and the memo checks `-f` before use.
    if [ "${craft_found#*/*}" = "" ] || command -v cygpath >/dev/null 2>&1; then
        resolved=$(command -v "$1" 2>/dev/null) || resolved=""
        case "$resolved" in
            */*) [ -f "$resolved" ] && craft_found="$resolved" ;;
        esac
    fi
    craft_found_version=$("$1" -p process.versions.node 2>/dev/null)
    return 0
}
# craft_found_version is recorded so a failed search can name the version it
# rejected; the acceptance check itself lives in craft_probe.

# Where a resolved absolute Node may be remembered for the day. The entry is
# honoured only while PATH is unchanged and the remembered interpreter still
# passes the probe, so a different session or an updated plugin re-runs the
# search.
craft_memo=""
case "${OSTYPE:-}" in
    msys*|cygwin*)
        if [ -n "${CLAUDE_CONFIG_DIR:-}" ]; then craft_memo="$CLAUDE_CONFIG_DIR/craft"; fi
        [ -n "$craft_memo" ] || craft_memo="${USERPROFILE:-${HOME:-}}/.claude/craft"
        craft_memo="$craft_memo/launcher-node"
        ;;
esac

craft_recall() {
    [ -n "$craft_memo" ] && [ -r "$craft_memo" ] || return 1
    local tag saved path exe end age
    { IFS= read -r tag && IFS= read -r saved && IFS= read -r path &&
      IFS= read -r exe && IFS= read -r end; } 2>/dev/null < "$craft_memo" || return 1
    [ "$tag" = "craft-launcher-node 1" ] && [ "$end" = "end" ] || return 1
    case "$saved" in ""|*[!0-9]*) return 1 ;; esac
    age=$(( $(date +%s) - 10#$saved ))
    [ "$age" -ge 0 ] && [ "$age" -lt 86400 ] || return 1
    [ "$path" = "$PATH" ] || return 1
    [ -f "$exe" ] && [ -x "$exe" ] || return 1
    if command -v cygpath >/dev/null 2>&1; then exe=$(cygpath -u "$exe" 2>/dev/null || printf '%s' "$exe"); fi
    # The remembered interpreter is probed again on every use, so a changed
    # or removed Node costs one probe, never a day of broken hooks.
    craft_probe "$exe" && craft_readable || return 1
    craft_found="$exe"
    return 0
}

craft_remember() {
    [ -n "$craft_memo" ] || return 0
    [ -d "${craft_memo%/*}" ] || mkdir -p "${craft_memo%/*}" 2>/dev/null || return 0
    { printf '%s\n' "craft-launcher-node 1" "$(date +%s)" "$PATH" "$(cygpath -w "$craft_found" 2>/dev/null || printf '%s' "$craft_found")" "end"; } \
        2>/dev/null > "$craft_memo" || true
}

# Probe-only mode: report what the probe thinks of one interpreter and exit,
# without running the bundle. It makes the acceptance rule testable on its own
# and lets an operator ask the shim what it will do before installing a hook.
if [ "${CRAFT_NODE_PROBE_ONLY:-}" = "1" ]; then
    candidate="${CRAFT_NODE_BIN:-node}"
    # craft_try always succeeds as a function; the outcome is whether it found
    # an interpreter, not its exit status.
    craft_try "$candidate"
    if [ -z "$craft_found" ]; then
        echo "rejected: ${craft_failed:-no detail}" >&2
        exit 1
    fi
    echo "accepted: $candidate ($craft_found_version)"
    exit 0
fi

if craft_recall; then
    # Not exec'd: a broken remembered interpreter must not fail every hook for
    # a day, so a failure empties the entry and the next hook searches again.
    # The interpreter's exit code must survive that cleanup: the hook manifest
    # sets `onFailure: block`, and a swallowed code would let a failed redaction
    # through as if it had succeeded.
    "$craft_found" "$@" || { rc=$?; : > "$craft_memo" 2>/dev/null || true; exit "$rc"; }
    exit $?
fi

# 1. Explicit override.
if [ -n "${CRAFT_NODE_BIN:-}" ]; then
    craft_try "$CRAFT_NODE_BIN"
    if [ -z "$craft_found" ]; then
        # Name the reason the override was rejected: an operator who set
        # CRAFT_NODE_BIN needs to know the interpreter's version, not just that
        # some probe failed.
        echo "craft-node: CRAFT_NODE_BIN=$CRAFT_NODE_BIN did not pass the probe (${craft_failed:-no detail})" >&2
    fi
fi

# 2. Whatever `node` resolves to on this PATH — usually right, and one probe.
if [ -z "$craft_found" ]; then
    craft_try node
fi

# 3. Known locations, PATH-independent. Version managers first (they own the
#    machine's intended Node), then system installs, Windows before POSIX.
if [ -z "$craft_found" ]; then
    for candidate in \
        "${USERPROFILE:-}/.volta/bin/node.exe" \
        "${APPDATA:-}/fnm/aliases/default/node.exe" \
        "${USERPROFILE:-}/.fnm/aliases/default/node.exe" \
        "${LOCALAPPDATA:-}/fnm/node-versions/default/installation/node.exe" \
        "/c/Program Files/nodejs/node.exe" \
        "/usr/local/bin/node" "/opt/homebrew/bin/node" "/usr/bin/node"
    do
        # The candidate is already expanded, so there is nothing to filter on
        # variable names here; an empty expansion simply fails the file test.
        [ -f "$candidate" ] && craft_try "$candidate"
        [ -n "$craft_found" ] && break
    done
fi

if [ -n "$craft_found" ]; then
    craft_remember
    exec "$craft_found" "$@"
fi

echo "craft-node: no usable Node >= 23 found for the Craft hook." >&2
echo "  tried: ${craft_failed:-nothing on PATH}" >&2
echo "  fix: install Node >= 23, or point CRAFT_NODE_BIN at a node executable." >&2
exit 1
