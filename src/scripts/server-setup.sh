# Server installation script

# Fork: `bash -l` read the user's profile in this very shell. What that exported is wanted, but
# not what else it did: `set -o noclobber` left the token file empty, `errexit` or `failglob`
# ended the script half-way, and after `exec zsh` in it (the way to zsh where chsh is not
# allowed) this is not even bash. So a fresh one reads the rest. Only from these two: they have
# taken no more of their standard input than the line they are at, dash has.
[ -n "${BASH_VERSION-}${ZSH_VERSION-}" ] && command -v bash >/dev/null 2>&1 && exec bash --norc

# `xtrace`, from an exported SHELLOPTS, would put the connection token in the log.
set +euCfvx

TMP_DIR="${XDG_RUNTIME_DIR:-"/tmp"}"

DISTRO_VERSION="%%DISTRO_VERSION%%"
DISTRO_COMMIT="%%DISTRO_COMMIT%%"
DISTRO_QUALITY="%%DISTRO_QUALITY%%"
DISTRO_VSCODIUM_RELEASE="%%DISTRO_VSCODIUM_RELEASE%%"

# Unquoted: serverSetup.ts single-quotes this (`remote.SSH.serverBinaryName` is
# user-configurable, and bash evaluates `$( )`/backticks inside double quotes).
SERVER_APP_NAME=%%SERVER_APP_NAME%%
# The four *_FLAG/EXTENSIONS values below are arrays, not strings: they are
# expanded as `"${NAME[@]}"` when the server is launched, so each element stays
# exactly one argv entry. As plain strings they had to be expanded *unquoted*
# to word-split into separate flags, which also word-split (and glob-expanded)
# any path containing a space or a `*` — e.g. a `remote.SSH.serverInstallPath`
# of `/opt/my dir` started the server with `--server-data-dir=/opt/my` plus a
# stray `dir` positional. serverSetup.ts fills each slot with already-quoted
# array elements.
SERVER_INITIAL_EXTENSIONS=(%%SERVER_INITIAL_EXTENSIONS%%)
SERVER_LISTEN_FLAG=(%%SERVER_LISTEN_FLAG%%)
# Unquoted: serverSetup.ts's escapeCustomInstallPath already emits a fully
# shell-safe expression here (a single-quoted literal, optionally prefixed
# with a raw, still-expandable `$HOME`) — wrapping it in another layer of
# double quotes would turn its escaping single-quotes into literal
# characters in the resulting path instead of quoting them away.
SERVER_DATA_DIR=%%SERVER_DATA_DIR%%
SERVER_DATA_DIR_FLAG=(%%SERVER_DATA_DIR_FLAG%%)
SERVER_DIR="$SERVER_DATA_DIR/bin/$DISTRO_COMMIT"
SERVER_SCRIPT="$SERVER_DIR/bin/$SERVER_APP_NAME"
# Fork: in a server tree whose server would not start; the next connect installs it again.
FAILED_MARK="$SERVER_DIR/.failed"
# Fork: the tree being replaced, until the new one is in its place.
OLD_DIR="$SERVER_DATA_DIR/bin/.$DISTRO_COMMIT.old"
SERVER_LOGFILE="$SERVER_DATA_DIR/.$DISTRO_COMMIT.log"
SERVER_PIDFILE="$SERVER_DATA_DIR/.$DISTRO_COMMIT.pid"
SERVER_TOKENFILE="$SERVER_DATA_DIR/.$DISTRO_COMMIT.token"
SERVER_ARCH=
SERVER_CONNECTION_TOKEN=
SERVER_DOWNLOAD_URL=
SERVER_VALIDATION_FLAG=(%%SERVER_VALIDATION_FLAG%%)

LISTENING_ON=
OS_RELEASE_ID=
ARCH=
PLATFORM=

# Mimic output from logs of remote-ssh extension
print_install_results_and_exit() {
  echo "%%SCRIPT_ID%%: start"
  echo "exitCode==$1=="
  echo "listeningOn==$LISTENING_ON=="
  echo "connectionToken==$SERVER_CONNECTION_TOKEN=="
  echo "logFile==$SERVER_LOGFILE=="
  echo "osReleaseId==$OS_RELEASE_ID=="
  echo "arch==$ARCH=="
  echo "platform==$PLATFORM=="
  echo "tmpDir==$TMP_DIR=="
%%ENV_VAR_LINES%%
  echo "%%SCRIPT_ID%%: end"
  # Fork: see try_install_lock.
  [[ -z $LOCK_DIR ]] || rmdir -- "$LOCK_DIR"
  exit 0
}

# Fork: the "Error ..." line printed last is the reason the user is shown (serverSetup.ts).
# Exit code 1 is final; 2 means "try again", which keeps a reconnecting window retrying.
fail_install() {
  echo "Error $2"
  # $FAILED_MARK: without a new server, the one that is there gets another chance.
  [[ -z $STAGING_DIR ]] || rm -rf -- "$STAGING_DIR" "$FAILED_MARK"
  print_install_results_and_exit "$1"
}

# Fork: a read-only or full home is reported as such, with a way out.
STAGING_DIR=
LOCK_DIR=
SERVER_REPLACED=
if ! MKDIR_ERROR="$(mkdir -p -- "$SERVER_DATA_DIR/bin" 2>&1)"; then
  fail_install 1 "creating server install directory: $MKDIR_ERROR (remote.SSH.serverInstallPath can name another directory)"
fi

# Check if platform is supported
if ! command -v uname; then
  echo "Error 'uname' command not found, could not get platform/arch data."
  print_install_results_and_exit 1
fi

KERNEL="$(uname -s)"
case $KERNEL in
  Darwin)
    PLATFORM="darwin"
    ;;
  Linux)
    PLATFORM="linux"
    ;;
  FreeBSD)
    PLATFORM="freebsd"
    ;;
  DragonFly)
    PLATFORM="dragonfly"
    ;;
  "")
    echo "Error uname -s yields empty result"
    print_install_results_and_exit 1
    ;;
  *)
    echo "Error platform not supported: $KERNEL"
    print_install_results_and_exit 1
    ;;
esac

# Check machine architecture
ARCH="$(uname -m)"
case $ARCH in
  x86_64 | amd64)
    SERVER_ARCH="x64"
    ;;
  armv7l | armv8l)
    SERVER_ARCH="armhf"
    ;;
  arm64 | aarch64)
    SERVER_ARCH="arm64"
    # Fork: 32-bit Raspberry Pi OS boots a 64-bit kernel; its userland cannot run arm64.
    if [[ "$(getconf LONG_BIT 2>/dev/null)" == 32 ]]; then
      SERVER_ARCH="armhf"
    fi
    ;;
  ppc64le)
    SERVER_ARCH="ppc64le"
    ;;
  riscv64)
    SERVER_ARCH="riscv64"
    ;;
  loongarch64)
    SERVER_ARCH="loong64"
    ;;
  s390x)
    SERVER_ARCH="s390x"
    ;;
  *)
    echo "Error architecture not supported: $ARCH"
    print_install_results_and_exit 1
    ;;
esac

# https://www.freedesktop.org/software/systemd/man/os-release.html
OS_RELEASE_ID="$(grep -i '^ID=' /etc/os-release 2>/dev/null | sed 's/^ID=//gi' | sed 's/"//g')"
if [[ -z $OS_RELEASE_ID ]]; then
  OS_RELEASE_ID="$(grep -i '^ID=' /usr/lib/os-release 2>/dev/null | sed 's/^ID=//gi' | sed 's/"//g')"
  if [[ -z $OS_RELEASE_ID ]]; then
    OS_RELEASE_ID="unknown"
  fi
fi

# adjust platform for vscodium download, if needed
# Fork: every musl system needs the alpine build (postmarketOS, Void musl), whatever its ID.
if [[ $OS_RELEASE_ID = alpine ]] || { [[ $PLATFORM = linux ]] && ldd --version 2>&1 | grep -qi musl; }; then
  PLATFORM=alpine
fi

# The download URL template is substituted as an already single-quoted
# literal (serverSetup.ts) — unquoted here so that quoting is used as-is
# instead of being nested inside another pair of double quotes.
SERVER_DOWNLOAD_URL="$(echo %%SERVER_DOWNLOAD_URL_TEMPLATE%% | sed "s/\${quality}/$DISTRO_QUALITY/g" | sed "s/\${version}/$DISTRO_VERSION/g" | sed "s/\${commit}/$DISTRO_COMMIT/g" | sed "s/\${os}/$PLATFORM/g" | sed "s/\${arch}/$SERVER_ARCH/g" | sed "s/\${release}/$DISTRO_VSCODIUM_RELEASE/g")"

# Fork (upstream #356): the install directory is named after the client's commit, but a
# download URL without ${commit} in it can deliver another build, which the server then
# refuses to serve - for ever, since it counts as installed. A commit unknown on either side
# passes (Code-OSS builds have none), and so does everything when remote.SSH.serverValidation
# is "force" or "skip".
commit_matches() {
  local commit
  if %%MODIFY_PRODUCT_JSON%% || (( ${#SERVER_VALIDATION_FLAG[@]} > 0 )) || [[ ! $DISTRO_COMMIT =~ ^[0-9a-fA-F]{7,}$ ]]; then
    return 0
  fi
  commit="$(sed -n 's/.*"commit"[[:space:]]*:[[:space:]]*"\([0-9a-fA-F]\{7,\}\)".*/\1/p' "$1/product.json" 2>/dev/null | head -n 1)"
  [[ -z $commit || $commit == "$DISTRO_COMMIT" ]]
}

server_is_installed() {
  [[ -f $SERVER_SCRIPT && ! -e $FAILED_MARK ]] && commit_matches "$SERVER_DIR"
}

# Fork: the file that is missing in the server tree $1, if any: the launcher, or one it starts.
# A full disk leaves them empty.
missing_file() {
  local file
  if [[ ! -s "$1/bin/$SERVER_APP_NAME" ]]; then
    echo "bin/$SERVER_APP_NAME"
    return
  elif [[ ! -x "$1/bin/$SERVER_APP_NAME" ]]; then
    echo "executable bin/$SERVER_APP_NAME"
    return
  fi
  grep -oE '\$ROOT/(node|out/[A-Za-z0-9._/-]+\.js)' "$1/bin/$SERVER_APP_NAME" | while read -r file; do
    file="${file#\$ROOT/}"
    if [[ ! -s "$1/$file" ]]; then
      echo "$file"
      break
    fi
  done
}

download_with() {
  case $1 in
    wget)
      wget --tries=3 --timeout=10 --no-verbose -O "$2" -- "$SERVER_DOWNLOAD_URL"
      ;;
    curl)
      # Fork: --speed-*: --connect-timeout alone let a stalled transfer hold the lock for ever.
      # Two minutes, because a scanning proxy sends nothing until it has the whole file.
      curl --fail --retry 3 --retry-max-time 120 --connect-timeout 10 --speed-limit 1 --speed-time 120 --location --show-error --silent --output "$2" -- "$SERVER_DOWNLOAD_URL"
      ;;
    fetch)
      fetch --retry --timeout=10 --quiet --output="$2" -- "$SERVER_DOWNLOAD_URL"
      ;;
  esac
}

# Fork: whether pid $1 is our server. /proc first, because BusyBox ps has neither -p nor -A
# (upstream #348) and some images have no ps: the server then looked dead on every reconnect,
# and a second one was started. Matching whole arguments, a reused pid cannot pass for it. Known
# by its token file, not by $SERVER_SCRIPT, which may be a launcher that starts another program.
is_server_process() {
  local arg has_token='' has_start=''
  if [[ -r /proc/self/cmdline ]]; then
    while IFS= read -r -d '' arg; do
      if [[ $arg == "$SERVER_TOKENFILE" ]]; then
        has_token=yes
      elif [[ $arg == --start-server ]]; then
        has_start=yes
      fi
    done 2>/dev/null <"/proc/$1/cmdline"
    [[ -n $has_token && -n $has_start ]]
  else
    # -ww: some versions cut the line at 80 columns, before the token file.
    [[ "$(ps -ww -o args= -p "$1" 2>/dev/null)" == *--start-server*"$SERVER_TOKENFILE"* ]]
  fi
}

# Fork: the pid of a running server, for when the pid file does not have it. With /proc, only the
# one that writes the log: the address is read from there, and an older server, whose files were
# deleted under it, has the same arguments.
find_server_process() {
  local pid args
  if [[ -r /proc/self/cmdline ]]; then
    for pid in /proc/[0-9]*; do
      if is_server_process "${pid#/proc/}" && [[ $pid/fd/1 -ef $SERVER_LOGFILE ]]; then
        echo "${pid#/proc/}"
        return
      fi
    done
  else
    ps -ww -A -o pid= -o args= 2>/dev/null | while read -r pid args; do
      if [[ $args == *--start-server*"$SERVER_TOKENFILE"* ]]; then
        echo "$pid"
        break
      fi
    done
  fi
}

read_listening_on() {
  LISTENING_ON="$(grep -E 'Extension host agent listening on .+' "$SERVER_LOGFILE" 2>/dev/null | sed 's/Extension host agent listening on //')"
}

# Fork: a server we cannot reach is no use to us: its token or log was deleted under it (the
# usual "delete ~/.vscodium-server" remedy), its socket went with the login session's
# directory, or its files were just replaced. Other windows may still be on it, so it is left
# to its own auto-shutdown and a new one is started.
server_is_reusable() {
  [[ -n $SERVER_PID && -z $SERVER_REPLACED && -s $SERVER_TOKENFILE && -f $SERVER_LOGFILE ]] || return 1
  read_listening_on
  [[ $LISTENING_ON != /* || -S $LISTENING_ON ]]
}

# Sets SERVER_PID, to nothing when no server runs.
find_running_server() {
  SERVER_PID="$(cat -- "$SERVER_PIDFILE" 2>/dev/null)"
  if ! [[ $SERVER_PID =~ ^[0-9]+$ ]]; then
    # No pid file, or garbage in it: that must not be trusted to mean "not
    # running" - that false negative would spawn a duplicate server and
    # delete the token file out from under the still-live instance.
    SERVER_PID="$(find_server_process)"
  elif ! is_server_process "$SERVER_PID"; then
    # Perhaps a launcher that has left the server in the background. Not looked for with ps: it
    # may find an older server, and the address in the log is that of the one that is gone.
    SERVER_PID="$([[ ! -r /proc/self/cmdline ]] || find_server_process)"
  fi
  [[ -n $SERVER_PID ]]
}

# Read the token back like the address, so that the two belong together even when hosts without
# a lock start two servers.
finish_with_running_server() {
  SERVER_CONNECTION_TOKEN="$(cat -- "$SERVER_TOKENFILE")"
  print_install_results_and_exit 0
}

# Fork: the usual reconnect: a server that is up needs no install, and so no lock either.
finish_if_server_is_up() {
  if [[ -f $SERVER_SCRIPT ]] && commit_matches "$SERVER_DIR" && find_running_server && server_is_reusable && [[ -n $LISTENING_ON ]]; then
    echo "Server script is already running $SERVER_SCRIPT"
    finish_with_running_server
  fi
}

# Per-user lock (inside $SERVER_DATA_DIR, not the world-writable $TMP_DIR) so
# another local user can't block/DoS this install by pre-creating a shared
# lock file path they own.
LOCKFILE="$SERVER_DATA_DIR/.server_install.lock"

# Fork: try for the lock on fd 9 without waiting: 0 when taken, 1 when another installer holds
# it. BusyBox flock has no `-w` (upstream #315), and macOS has no flock at all but does have
# perl, whose flock() locks the same open file. With neither (FreeBSD), or on a file system that
# cannot lock (some NFS mounts), a directory does it: it has to be removed again, below.
try_install_lock() {
  local result=2
  if command -v flock >/dev/null 2>&1; then
    flock -n -x 9
    result=$?
  elif command -v perl >/dev/null 2>&1; then
    perl -e 'use Fcntl ":flock"; open(my $lock, ">&=", 9) or exit 2; flock($lock, LOCK_EX | LOCK_NB) or exit($!{EWOULDBLOCK} ? 1 : 2);'
    result=$?
  fi
  if (( result > 1 )); then
    mkdir -- "$LOCKFILE.d" 2>/dev/null || return 1
    LOCK_DIR="$LOCKFILE.d"
    result=0
  fi
  return $result
}

# Fork: fd 9 instead of `{FD}`, which needs bash 4.1 - macOS ships 3.2 (upstream #326).
# The lock on it goes when this shell exits, however it exits: nothing that outlives the script
# inherits fd 9 (see the server start below).
#
# Who holds it writes its pid into the file. The holder may be downloading the server for the
# window next to this one, which takes minutes on a slow link; 30 seconds, for everybody,
# failed every other window. But a lock without a living holder is not waited for any longer
# than that: up to 1.5.1 the server inherited it, and kept it for its whole life when the
# installer was killed. The file is then replaced, and with it the lock.
lock_holder() {
  head -n 1 -- "$LOCKFILE" 2>/dev/null
}

lock_holder_lives() {
  local holder
  holder="$(lock_holder)"
  [[ $holder =~ ^[0-9]+$ ]] && kill -0 "$holder" 2>/dev/null
}

while true; do
  finish_if_server_is_up
  if ! exec 9<>"$LOCKFILE"; then
    echo "Warning: cannot open $LOCKFILE, skipping install lock" >&2
    break
  fi
  if try_install_lock; then
    # The pid goes in through fd 9: when it cannot be read back, the file was replaced (below)
    # since fd 9 was opened, and the lock on it is worth nothing. A directory has no such doubt.
    if [[ -n $LOCK_DIR ]]; then
      echo $$ > "$LOCKFILE"
      break
    elif ! echo $$ >&9 || [[ $(lock_holder) == "$$" ]]; then
      break
    fi
  fi

  if (( SECONDS >= 300 )); then
    rmdir -- "$LOCKFILE.stale" 2>/dev/null
    fail_install 2 "another connection to this host has been installing the server for 5 minutes (it holds $LOCKFILE); try again when it is done"
  elif (( SECONDS >= 30 )) && ! lock_holder_lives && mkdir -- "$LOCKFILE.stale" 2>/dev/null; then
    # One window at a time, and looked at again: by now another one may have replaced the lock,
    # and taken it a moment ago.
    sleep 1
    if ! lock_holder_lives; then
      echo "Warning: $LOCKFILE is held by no installer, replacing it" >&2
      rm -rf -- "$LOCKFILE" "$LOCKFILE.d"
    fi
    rmdir -- "$LOCKFILE.stale"
    continue
  fi
  if (( SECONDS < 10 )); then
    sleep 0.2 || sleep 1
  else
    sleep 1
  fi
done

# Fork: an installer was interrupted between the two moves below.
if [[ ! -e $SERVER_DIR && -d $OLD_DIR ]]; then
  mv -- "$OLD_DIR" "$SERVER_DIR"
fi

# Check if server script is already installed
if ! server_is_installed; then
  case "$PLATFORM" in
    darwin | linux | alpine | freebsd )
      ;;
    *)
      echo "Error '$PLATFORM' needs manual installation of remote extension host"
      print_install_results_and_exit 1
      ;;
  esac

  # Fork: download and extract beside $SERVER_DIR, and move the result there only when it is
  # complete. Extracting in place, a full disk, a truncated archive or a reboot left a partial
  # tree that counted as installed on every later connect (upstream #323). The pid keeps two
  # installers apart on hosts that cannot lock, and tells a dead installer's leftovers.
  ls -A -- "$SERVER_DATA_DIR/bin" | while read -r LEFTOVER; do
    if [[ $LEFTOVER == ".$DISTRO_COMMIT.installing."* ]] && ! kill -0 "${LEFTOVER##*.}" 2>/dev/null; then
      rm -rf -- "${SERVER_DATA_DIR:?}/bin/$LEFTOVER"
    fi
  done
  STAGING_DIR="$SERVER_DATA_DIR/bin/.$DISTRO_COMMIT.installing.$$"
  SERVER_ARCHIVE="$STAGING_DIR/vscode-server.tar.gz"
  if ! MKDIR_ERROR="$(mkdir -p -- "$STAGING_DIR/server" 2>&1)"; then
    fail_install 1 "creating server install directory: $MKDIR_ERROR"
  fi

  # Fork: when one tool fails, try the next: a BusyBox wget may lack TLS, and a proxy may be
  # configured for curl only.
  DOWNLOADED=
  DOWNLOAD_ERROR="no tool to download it (install wget or curl)"
  for DOWNLOAD_TOOL in wget curl fetch; do
    if command -v "$DOWNLOAD_TOOL" >/dev/null 2>&1; then
      if DOWNLOAD_ERROR="$(download_with "$DOWNLOAD_TOOL" "$SERVER_ARCHIVE" 2>&1)"; then
        DOWNLOADED=yes
        break
      fi
      # Fork: the address stays out of the log and the dialog, a mirror's credential may be in it.
      DOWNLOAD_ERROR="${DOWNLOAD_ERROR//"$SERVER_DOWNLOAD_URL"/the server}"
      echo "$DOWNLOAD_ERROR" >&2
    fi
  done
  if [[ -z $DOWNLOADED ]]; then
    fail_install 1 "downloading the server: ${DOWNLOAD_ERROR##*$'\n'} (see remote.SSH.serverDownloadUrlTemplate)"
  fi

  # Fork: -o, or root would keep the archive's owner - an ordinary user's uid on this host.
  if ! TAR_ERROR="$(tar -xof "$SERVER_ARCHIVE" -C "$STAGING_DIR/server" --strip-components 1 2>&1)"; then
    echo "$TAR_ERROR" >&2
    if head -c 512 "$SERVER_ARCHIVE" | grep -qiE '<(!doctype|html)'; then
      TAR_ERROR="it is a web page, not a server archive (a proxy or login page?)"
    fi
    fail_install 1 "extracting the downloaded server: $(echo "$TAR_ERROR" | grep -m 1 .)"
  fi

  MISSING_FILE="$(missing_file "$STAGING_DIR/server")"
  if [[ -n $MISSING_FILE ]]; then
    fail_install 1 "server contents are corrupted: no $MISSING_FILE in the downloaded archive"
  fi

  if ! commit_matches "$STAGING_DIR/server"; then
    fail_install 1 "the downloaded server is not the one for commit $DISTRO_COMMIT, which this client needs (see remote.SSH.serverDownloadUrlTemplate and remote.SSH.serverValidation)"
  fi

  # Where the lock file cannot be opened, another installer may have finished first.
  if ! server_is_installed; then
    # The old tree is set aside, and only deleted when the new one is in its place.
    rm -rf -- "$OLD_DIR"
    if ! MOVE_ERROR="$({ [[ ! -e $SERVER_DIR ]] || mv -- "$SERVER_DIR" "$OLD_DIR"; } 2>&1 && mv -- "$STAGING_DIR/server" "$SERVER_DIR" 2>&1)"; then
      [[ -e $SERVER_DIR || ! -e $OLD_DIR ]] || mv -- "$OLD_DIR" "$SERVER_DIR"
      fail_install 1 "moving the server to $SERVER_DIR: $MOVE_ERROR"
    fi
    SERVER_REPLACED=yes
  fi
  rm -rf -- "$OLD_DIR" "$STAGING_DIR"
  STAGING_DIR=
else
  echo "Server script already installed in $SERVER_SCRIPT"
fi

# Modify the commit in the remote server to match the local value
if %%MODIFY_PRODUCT_JSON%%; then
  if command -v sed >/dev/null 2>&1; then
    echo "Will modify product.json on remote to match the commit value"
    # `sed -i -E` is GNU-only: BSD/macOS sed treats the arg after `-i` as a
    # mandatory backup-suffix, so `-E` is swallowed as the suffix and the
    # regex flag is lost (or the whole invocation errors out) — this made
    # `serverValidation: 'force'` silently no-op on macOS remotes. Portable
    # form: write to a temp file, then `mv` it into place.
    PRODUCT_JSON="$SERVER_DIR/product.json"
    PRODUCT_JSON_TMP="$PRODUCT_JSON.tmp"
    if sed -E 's/"commit": "[0-9a-f]+",/"commit": "'"$DISTRO_COMMIT"'",/' "$PRODUCT_JSON" > "$PRODUCT_JSON_TMP"; then
      mv -- "$PRODUCT_JSON_TMP" "$PRODUCT_JSON"
    else
      echo "Error modifying product.json"
      rm -f -- "$PRODUCT_JSON_TMP"
    fi
  else
    echo "Cannot find the 'sed' command, make sure it is installed to modify product.json with the matching commit."
  fi
fi

# Try to find if server is already running
SERVER_STARTED=
if ! { find_running_server && server_is_reusable; }; then
  if [[ -f "$SERVER_LOGFILE" ]]; then
    rm -- "$SERVER_LOGFILE"
  fi
  if [[ -f "$SERVER_TOKENFILE" ]]; then
    rm -- "$SERVER_TOKENFILE"
  fi

  touch -- "$SERVER_TOKENFILE"
  chmod 600 -- "$SERVER_TOKENFILE"
  # Fork: made here, not in serverSetup.ts: this script travels as a command argument, which
  # every user of the host can read with ps while it runs.
  # head and tr, not od, which small BusyBox builds lack. 4096 bytes hold some 256 hex digits.
  SERVER_CONNECTION_TOKEN="$(head -c 4096 /dev/urandom | LC_ALL=C tr -dc '0-9a-f')"
  SERVER_CONNECTION_TOKEN="${SERVER_CONNECTION_TOKEN:0:32}"
  if (( ${#SERVER_CONNECTION_TOKEN} != 32 )); then
    SERVER_CONNECTION_TOKEN=
    fail_install 1 "creating the server connection token: cannot read random data (that takes head, tr and /dev/urandom)"
  fi
  if ! echo "$SERVER_CONNECTION_TOKEN" > "$SERVER_TOKENFILE"; then
    fail_install 1 "writing $SERVER_TOKENFILE (is the disk full?)"
  fi

  # Fork: 9>&-: a server that inherits the install lock keeps it for its whole life if this
  # script is killed, and every later connect waits for it.
  "$SERVER_SCRIPT" --start-server --host=127.0.0.1 "${SERVER_LISTEN_FLAG[@]}" "${SERVER_DATA_DIR_FLAG[@]}" "${SERVER_VALIDATION_FLAG[@]}" "${SERVER_INITIAL_EXTENSIONS[@]}" --connection-token-file "$SERVER_TOKENFILE" --telemetry-level off --enable-remote-auto-shutdown --accept-server-license-terms &> "$SERVER_LOGFILE" 9>&- &
  SERVER_PID=$!
  echo "$SERVER_PID" > "$SERVER_PIDFILE"
  SERVER_STARTED=yes
else
  echo "Server script is already running $SERVER_SCRIPT"
fi

# Fork: a minute, where 17 seconds were too short for a small or busy machine. The log is looked
# for on every round: the background launch may not have created it yet (upstream #390).
SERVER_WAIT_STARTED=$SECONDS
SERVER_ALIVE=yes
while true; do
  # Fork: a server that failed is not waited for. Exit status 0 is no failure: a launcher may
  # leave the server in the background, whose address then has 17 seconds to appear, as ever.
  if [[ -n $SERVER_ALIVE ]] && ! kill -0 "$SERVER_PID" 2>/dev/null; then
    SERVER_ALIVE=
    wait "$SERVER_PID" 2>/dev/null
    SERVER_STATUS=$?
  fi
  read_listening_on
  if [[ -n $LISTENING_ON ]]; then
    break
  fi
  SERVER_WAITED=$(( SECONDS - SERVER_WAIT_STARTED ))
  if [[ -z $SERVER_ALIVE ]] && (( SERVER_STATUS != 0 || SERVER_WAITED >= 17 )); then
    SERVER_ERROR="$(grep -iE -m 1 'error|not found|denied|cannot|no space' "$SERVER_LOGFILE" 2>/dev/null)"
    # Fork: its files may be damaged; 1.5.1 took a half-extracted server for an installed one.
    [[ -z $SERVER_STARTED ]] || touch -- "$FAILED_MARK"
    fail_install 1 "server did not start successfully: ${SERVER_ERROR:-see $SERVER_LOGFILE on the remote host} (the next connect installs it again)"
  fi
  if (( SERVER_WAITED >= 60 )); then
    SERVER_ERROR="$(grep . "$SERVER_LOGFILE" 2>/dev/null | tail -n 1) (last line of $SERVER_LOGFILE on the remote host)"
    # Fork: one just started may only be slow, and will be found when a reconnecting window
    # tries again. One that was running before and still has no address will never have one.
    if [[ -n $SERVER_STARTED ]]; then
      fail_install 2 "server has not finished starting after a minute: $SERVER_ERROR"
    fi
    fail_install 1 "server (process $SERVER_PID) is running but not listening, end it there and reconnect: $SERVER_ERROR"
  fi
  sleep 0.5 || sleep 1
done

# Fork: the launcher has left the server in the background: that is the one to look for.
if ! is_server_process "$SERVER_PID"; then
  find_server_process > "$SERVER_PIDFILE"
fi

# Finish server setup
finish_with_running_server
