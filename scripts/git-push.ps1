# Push through the user-level GitHub token without letting the token appear in
# process arguments, logs or a credential-manager prompt.
#
#   .\scripts\git-push.ps1
#   .\scripts\git-push.ps1 -Repo 'D:\Projects2027\lowpoly-game\games\metro-dash'
#
# Dot-sources use-github-token.ps1 itself, so it works in an already-running
# session that did not inherit the user environment variable.

param(
  [string]$Repo = (Get-Location).Path,
  [string]$Branch = 'main'
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'use-github-token.ps1')

$env:GIT_TERMINAL_PROMPT = '0'
# The helper body contains only a literal $GH_TOKEN reference; git expands it
# in a child shell, so no token value ever enters the command line.
$helper = '!f() { echo username=x-access-token; echo password=$GH_TOKEN; }; f'

Push-Location $Repo
try {
  & git -c credential.helper= -c "credential.helper=$helper" push origin $Branch
  if ($LASTEXITCODE -ne 0) {
    throw "git push failed with exit code $LASTEXITCODE"
  }
} finally {
  Pop-Location
}

Write-Host "Pushed $Branch."
