# Load the GitHub token from the Windows user environment into the current
# PowerShell process. Dot-source this file when an already-running OpenCode
# session has not inherited a newly-set environment variable:
#
#   . .\scripts\use-github-token.ps1
#
# Never print the token.

$token = [Environment]::GetEnvironmentVariable('GH_TOKEN', 'User')
if (-not $token) {
  $token = [Environment]::GetEnvironmentVariable('GITHUB_TOKEN', 'User')
}
if (-not $token) {
  throw 'No GitHub token found in the user environment. Run .\scripts\set-github-token.ps1 first.'
}

$env:GH_TOKEN = $token
$env:GITHUB_TOKEN = $token
Write-Host 'GitHub token loaded into this PowerShell process.'
