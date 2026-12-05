# Commit ONLY one game's gitlink in the hub repo, then push. Parallel sessions
# may have staged work for other games; a pathspec commit leaves those alone.
#
#   .\scripts\commit-game.ps1 metro-dash "更新地铁疾跑"
#
# For changes inside a game itself, commit in that game repo with explicit
# paths, then call this script to bump the hub gitlink.

param(
  [Parameter(Mandatory = $true)][string]$GameId,
  [Parameter(Mandatory = $true)][string]$Message,
  [string]$Repo = (Get-Location).Path
)

$ErrorActionPreference = 'Stop'
if ($GameId -notmatch '^[a-z0-9]+(?:-[a-z0-9]+)*$') {
  throw "Invalid game id: $GameId"
}

Push-Location $Repo
try {
  $path = Join-Path 'games' $GameId
  if (-not (Test-Path $path)) {
    throw "games/$GameId does not exist"
  }

  & git add -- $path
  & git commit -m $Message -- $path
  if ($LASTEXITCODE -ne 0) {
    throw "git commit failed with exit code $LASTEXITCODE"
  }
} finally {
  Pop-Location
}

& (Join-Path $PSScriptRoot 'git-push.ps1') -Repo $Repo
