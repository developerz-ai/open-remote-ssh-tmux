# Server installation script

# Fork: this file is written for one connect only, and has been read in full by now.
Remove-Item -LiteralPath $PSCommandPath -Force -ea si

$TMP_DIR="$env:TEMP\$([System.IO.Path]::GetRandomFileName())"
$ProgressPreference = "SilentlyContinue"

# Quote a runtime value for a *nested* PowerShell parse (the `powershell -c "…"`
# below re-parses the argument string it is handed). Same rule as
# src/common/shellQuote.ts's escapePowerShellArg: wrap in '…', double every '.
# Needed because $SERVER_DATA_DIR derives from the user-configurable
# `remote.SSH.serverInstallPath`, and a Windows path may legally contain `'`
# or `$` - either would escape the nested `'…'` and inject a command.
function psQuote($value) { "'" + ($value -replace "'", "''") + "'" }

# Every placeholder below is substituted as an *already single-quoted*
# PowerShell literal (serverSetup.ts's escapePowerShellArg), hence no quotes:
# in a double-quoted PowerShell string `$(…)` is a subexpression that gets
# evaluated and `"` ends the string, so splicing a user-configurable setting
# (serverInstallPath / serverDownloadUrlTemplate / serverBinaryName) into one
# was remote code execution at connect time.
$DISTRO_VERSION=%%DISTRO_VERSION%%
$DISTRO_COMMIT=%%DISTRO_COMMIT%%
$DISTRO_QUALITY=%%DISTRO_QUALITY%%
$DISTRO_VSCODIUM_RELEASE=%%DISTRO_VSCODIUM_RELEASE%%

$SERVER_APP_NAME=%%SERVER_APP_NAME%%
$SERVER_INITIAL_EXTENSIONS=%%SERVER_INITIAL_EXTENSIONS%%
$SERVER_LISTEN_FLAG="%%SERVER_LISTEN_FLAG%%"
$SERVER_DATA_DIR=%%SERVER_DATA_DIR%%
$SERVER_DATA_DIR_FLAG="%%SERVER_DATA_DIR_FLAG%%"
$SERVER_DIR="$SERVER_DATA_DIR\bin\$DISTRO_COMMIT"
$SERVER_SCRIPT="$SERVER_DIR\bin\$SERVER_APP_NAME.cmd"
$SERVER_LOGFILE="$SERVER_DATA_DIR\.$DISTRO_COMMIT.log"
$SERVER_PIDFILE="$SERVER_DATA_DIR\.$DISTRO_COMMIT.pid"
$SERVER_TOKENFILE="$SERVER_DATA_DIR\.$DISTRO_COMMIT.token"
# Fork: `=""`, not a bare `=`, which takes its value from the next line's assignment:
# $LISTENING_ON was "win32", so a server that never came up passed for one listening there.
$SERVER_ARCH=""
$SERVER_CONNECTION_TOKEN=""
$SERVER_DOWNLOAD_URL=%%SERVER_DOWNLOAD_URL%%
$SERVER_VALIDATION_FLAG="%%SERVER_VALIDATION_FLAG%%"

$LISTENING_ON=""
$OS_RELEASE_ID=""
$ARCH=""
$PLATFORM="win32"

function printInstallResults($code) {
  "%%SCRIPT_ID%%: start"
  "exitCode==$code=="
  "listeningOn==$LISTENING_ON=="
  "connectionToken==$SERVER_CONNECTION_TOKEN=="
  "logFile==$SERVER_LOGFILE=="
  "osReleaseId==$OS_RELEASE_ID=="
  "arch==$ARCH=="
  "platform==$PLATFORM=="
  "tmpDir==$TMP_DIR=="
%%ENV_VAR_LINES%%
  "%%SCRIPT_ID%%: end"
}

# $TMP_DIR is a freshly generated, never-before-seen path under %TEMP% (used
# for the --socket-path flag) - unlike the .sh variant, which reuses an
# already-existing $XDG_RUNTIME_DIR/tmp, nothing else creates this directory.
try {
  New-Item -ItemType Directory -Force -Path $TMP_DIR -ea Stop | Out-Null
} catch {
  "Error creating temp directory - $($_.ToString())"
  printInstallResults 1
  exit 0
}

# Per-install-path lock so two concurrent connects to the same remote can't
# race the download/extract of the same commit and corrupt it (parity with
# the .sh's flock-based lock at $SERVER_DATA_DIR). Fork: five minutes, as in the .sh, because
# the holder may be downloading the server; exit code 2 means "try again".
$INSTALL_MUTEX_NAME = "vscode-server-install-" + ($SERVER_DIR -replace '[\\/:]', '_')
$INSTALL_MUTEX = New-Object System.Threading.Mutex($false, $INSTALL_MUTEX_NAME)
$INSTALL_MUTEX_OWNED = $false
try {
  $INSTALL_MUTEX_OWNED = $INSTALL_MUTEX.WaitOne([TimeSpan]::FromSeconds(300))
} catch [System.Threading.AbandonedMutexException] {
  # A previous holder crashed/was killed while still owning the mutex; the OS
  # still grants us ownership here. Proceed - what that holder had not finished
  # is still in $STAGING_DIR, and is cleared below.
  $INSTALL_MUTEX_OWNED = $true
}
if(!$INSTALL_MUTEX_OWNED) {
  "Error another connection to this host has been installing the server for 5 minutes; try again when it is done"
  printInstallResults 2
  exit 0
}

# Check machine architecture
$ARCH=$env:PROCESSOR_ARCHITECTURE
# Use x64 version for ARM64, as it's not yet available.
if(($ARCH -eq "AMD64") -or ($ARCH -eq "IA64") -or ($ARCH -eq "ARM64")) {
  $SERVER_ARCH="x64"
}
else {
  "Error architecture not supported: $ARCH"
  printInstallResults 1
  exit 0
}

# Fork (upstream #356): same rule as commit_matches in the .sh.
function commitMatches($dir) {
  if(%%MODIFY_PRODUCT_JSON%% -or $SERVER_VALIDATION_FLAG -or ($DISTRO_COMMIT -notmatch '^[0-9a-f]{7,}$') -or !(Test-Path "$dir\product.json")) {
    return $True
  }
  $COMMIT = [regex]::Match((Get-Content -Raw "$dir\product.json"), '"commit"\s*:\s*"([0-9a-fA-F]{7,})"')
  return (!$COMMIT.Success -or ($COMMIT.Groups[1].Value -eq $DISTRO_COMMIT))
}

# Fork: the "Error ..." line is the reason the user is shown (serverSetup.ts).
function failInstall($message) {
  "Error $message"
  cd $SERVER_DATA_DIR
  Remove-Item -Recurse -Force -ea si $STAGING_DIR
  printInstallResults 1
  exit 0
}

# Fork: an installer was interrupted between the two moves below.
$OLD_DIR="$SERVER_DIR.old"
if(!(Test-Path $SERVER_DIR) -and (Test-Path $OLD_DIR)) {
  Move-Item $OLD_DIR $SERVER_DIR
}

# Check if server script is already installed
if(!(Test-Path $SERVER_SCRIPT) -or !(commitMatches $SERVER_DIR)) {
  # Fork: as in the .sh, everything happens beside $SERVER_DIR, and moves there only when it is
  # complete and of the right commit: an interrupted extraction counted as installed on every
  # later connect (upstream #323), and a server that works is not given up for one that does not.
  $STAGING_DIR="$SERVER_DIR.installing"
  Remove-Item -Recurse -Force -ea si $STAGING_DIR
  try {
    ni -it d $STAGING_DIR -f -ea Stop | Out-Null
    cd $STAGING_DIR -ea Stop
  } catch {
    "Error creating server install directory - $($_.ToString())"
    printInstallResults 1
    exit 0
  }

  $REQUEST_ARGUMENTS = @{
    Uri="$SERVER_DOWNLOAD_URL"
    OutFile="vscode-server.tar.gz"
    UseBasicParsing=$True
  }

  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

  try {
    # No -TimeoutSec: the previous 20s cap bounded the whole ~50MB transfer
    # (not just connect), so it aborted valid downloads on slower links.
    Invoke-RestMethod @REQUEST_ARGUMENTS
  } catch {
    # Fork: the address stays out of the log and the dialog, a mirror's credential may be in it.
    failInstall "downloading the server - $($_.ToString().Replace($SERVER_DOWNLOAD_URL, 'the server')) (see remote.SSH.serverDownloadUrlTemplate)"
  }

  if(!(Test-Path "vscode-server.tar.gz")) {
    failInstall "downloading the server (see remote.SSH.serverDownloadUrlTemplate)"
  }

  tar -xf vscode-server.tar.gz --strip-components 1

  if($LASTEXITCODE -ne 0) {
    failInstall "extracting the downloaded server - it is not a complete server archive, or the disk is full"
  }

  del vscode-server.tar.gz

  if(!(Test-Path "$STAGING_DIR\bin\$SERVER_APP_NAME.cmd")) {
    failInstall "server contents are corrupted: no bin\$SERVER_APP_NAME.cmd in the downloaded archive"
  }

  if(!(commitMatches $STAGING_DIR)) {
    failInstall "the downloaded server is not the one for commit $DISTRO_COMMIT, which this client needs (see remote.SSH.serverDownloadUrlTemplate and remote.SSH.serverValidation)"
  }

  cd $SERVER_DATA_DIR
  # Moving the old directory out of the way is all or nothing, where deleting it stops half-way
  # at the first file in use. Both moves are tried for 15 seconds, because a virus scanner may
  # still have the new files open.
  Remove-Item -Recurse -Force -ea si $OLD_DIR
  for($I = 1; ; $I++) {
    try {
      if(Test-Path $SERVER_DIR) {
        Move-Item $SERVER_DIR $OLD_DIR -ea Stop
      }
      Move-Item $STAGING_DIR $SERVER_DIR -ea Stop
      break
    } catch {
      if($I -ge 30) {
        # The old one back, if it was only the new one that would not move.
        if(!(Test-Path $SERVER_DIR) -and (Test-Path $OLD_DIR)) {
          Move-Item $OLD_DIR $SERVER_DIR
        }
        failInstall "moving the server to $SERVER_DIR - $($_.ToString()) (is a server still running from there?)"
      }
      sleep -Milliseconds 500
    }
  }
  Remove-Item -Recurse -Force -ea si $OLD_DIR
}
else {
  "Server script already installed in $SERVER_SCRIPT"
}

cd $SERVER_DIR

# Modify the commit in the remote server to match the local value
if(%%MODIFY_PRODUCT_JSON%%) {
  echo "Will modify product.json on remote to match the commit value"
  (Get-Content -Raw "$SERVER_DIR\product.json") -replace '"commit": "[0-9a-f]+",', ('"commit": "' + $DISTRO_COMMIT + '",') |
  Set-Content -NoNewLine "$SERVER_DIR\product.json"
}

# Try to find if server is already running
if(Get-Process node -ErrorAction SilentlyContinue | Where-Object Path -Like "$SERVER_DIR\*") {
  echo "Server script is already running $SERVER_SCRIPT"
}
else {
  if(Test-Path $SERVER_LOGFILE) {
    del -Force $SERVER_LOGFILE
  }
  # Fork: held open by the last moments of the previous server, whose address is in it.
  if(Test-Path $SERVER_LOGFILE) {
    "Error the previous server is still shutting down ($SERVER_LOGFILE is in use)"
    printInstallResults 2
    exit 0
  }
  if(Test-Path $SERVER_PIDFILE) {
    del -Force $SERVER_PIDFILE
  }
  if(Test-Path $SERVER_TOKENFILE) {
    del -Force $SERVER_TOKENFILE
  }

  # Fork: made here, as in the .sh: this script comes in a command line, which is no place for it.
  $TOKEN_BYTES = New-Object byte[] 16
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($TOKEN_BYTES)
  $SERVER_CONNECTION_TOKEN = -join ($TOKEN_BYTES | ForEach-Object { $_.ToString("x2") })
  # Fork: for this user only, as with the .sh: a custom install path may be open to others. Where
  # that cannot be done (no ACLs on FAT), the server still has to start, as it always did.
  try {
    [System.IO.File]::WriteAllText($SERVER_TOKENFILE, "")
    icacls $SERVER_TOKENFILE /inheritance:r /grant:r "*$([System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value):F" > $null
    if($LASTEXITCODE -ne 0) {
      throw "icacls exit code $LASTEXITCODE"
    }
    [System.IO.File]::WriteAllLines($SERVER_TOKENFILE, $SERVER_CONNECTION_TOKEN)
  } catch {
    "Warning: other users may be able to read $SERVER_TOKENFILE - $($_.ToString())"
    Remove-Item -Force -ea si $SERVER_TOKENFILE
    [System.IO.File]::WriteAllLines($SERVER_TOKENFILE, $SERVER_CONNECTION_TOKEN)
  }

  # psQuote (not a bare '…') on the two paths: they are built from
  # $SERVER_DATA_DIR, so a `'` in the configured install path would otherwise
  # close the quote inside the nested `powershell -c` string below.
  $SCRIPT_ARGUMENTS="--start-server --host=127.0.0.1 $SERVER_LISTEN_FLAG $SERVER_DATA_DIR_FLAG $SERVER_VALIDATION_FLAG $SERVER_INITIAL_EXTENSIONS --connection-token-file $(psQuote $SERVER_TOKENFILE) --telemetry-level off --enable-remote-auto-shutdown --accept-server-license-terms *> $(psQuote $SERVER_LOGFILE)"

  $START_ARGUMENTS = @{
    FilePath = "powershell.exe"
    WindowStyle = "hidden"
    ArgumentList = @(
      # `& <quoted path>` (call operator + psQuote'd path), not a bare token -
      # otherwise a space in $SERVER_SCRIPT (e.g. "C:\Users\John Doe\...")
      # makes the nested powershell -c parser split it into two commands,
      # which fails "not recognized" while this outer script still reports
      # success (Start-Process only checks that powershell.exe itself launched).
      # psQuote rather than a literal '…' so a `'` in the path can't break out.
      "-ExecutionPolicy", "Unrestricted", "-NoLogo", "-NoProfile", "-NonInteractive", "-c", "& $(psQuote $SERVER_SCRIPT) $SCRIPT_ARGUMENTS"
    )
    PassThru = $True
  }

  $SERVER_ID = (start @START_ARGUMENTS).ID

  if(!$SERVER_ID) {
    "Error starting powershell.exe to run the server"
    printInstallResults 1
    exit 0
  }

  [System.IO.File]::WriteAllLines($SERVER_PIDFILE, $SERVER_ID)
}

if(Test-Path $SERVER_TOKENFILE) {
  $SERVER_CONNECTION_TOKEN="$(cat $SERVER_TOKENFILE)"
}
else {
  "Error server token file not found $SERVER_TOKENFILE"
  printInstallResults 1
  exit 0
}

$SELECT_ARGUMENTS = @{
  Path = $SERVER_LOGFILE
  Pattern = "Extension host agent listening on (\S.*)"
}

# Fork: a minute (parity with the .sh). The log is looked for on every round: it is created by
# a second PowerShell, which on a busy host took longer to start than the half second it was
# given (upstream #390).
$WAIT_STARTED = Get-Date
while($True) {
  # Before the log is read: what a server writes just before it ends must not be missed.
  $SERVER_EXITED = $SERVER_ID -and !(gps -Id $SERVER_ID -ea si)

  if(Test-Path $SERVER_LOGFILE) {
    $GROUPS = (Select-String @SELECT_ARGUMENTS).Matches.Groups

    if($GROUPS) {
      $LISTENING_ON = $GROUPS[1].Value.Trim()
      break
    }
  }

  $WAITED = ((Get-Date) - $WAIT_STARTED).TotalSeconds
  # Not at once: a launcher may leave the server in the background, whose address then has 17
  # seconds to appear, as ever.
  if($SERVER_EXITED -and ($WAITED -ge 17)) {
    $REASON = (Select-String -ea si -Path $SERVER_LOGFILE -Pattern 'error|not found|denied|cannot' | Select-Object -First 1).Line
    "Error server did not start successfully: $REASON (see $SERVER_LOGFILE on the remote host; if its files are damaged, delete $SERVER_DIR there and reconnect)"
    printInstallResults 1
    exit 0
  }

  if($WAITED -ge 60) {
    $REASON = "$(Get-Content -ea si -Tail 1 $SERVER_LOGFILE) (last line of $SERVER_LOGFILE on the remote host)"
    # As in the .sh: one just started may only be slow; one that was running before is not.
    if($SERVER_ID) {
      "Error server has not finished starting after a minute: $REASON"
      printInstallResults 2
    }
    else {
      "Error server is running but not listening, end it there and reconnect: $REASON"
      printInstallResults 1
    }
    exit 0
  }

  sleep -Milliseconds 500
}

# Fork: held until here, not only for the install: windows connecting together each found no
# server yet and started one, replacing the token of the one before. An early exit above
# releases it too: the next in line gets it as abandoned.
$INSTALL_MUTEX.ReleaseMutex()

# Finish server setup
printInstallResults 0

if($SERVER_ID) {
  while($True) {
    if(!(gps -Id $SERVER_ID)) {
      "server died, exit"
      exit 0
    }

    sleep 30
  }
}
