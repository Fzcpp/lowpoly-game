[CmdletBinding()]
param(
  [switch]$Remove,
  [switch]$NoValidate
)

$ErrorActionPreference = 'Stop'

if ($Remove) {
  [Environment]::SetEnvironmentVariable('GH_TOKEN', $null, 'User')
  [Environment]::SetEnvironmentVariable('GITHUB_TOKEN', $null, 'User')
  Remove-Item Env:\GH_TOKEN -ErrorAction SilentlyContinue
  Remove-Item Env:\GITHUB_TOKEN -ErrorAction SilentlyContinue
  Write-Host 'GitHub token removed from the user environment.'
  return
}

Write-Host 'Paste a GitHub personal access token. Input is hidden.'
$secure = Read-Host -AsSecureString 'GitHub token'
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try {
  $token = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
} finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
}
$token = $token.Trim()

if ($token -notmatch '^(ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})$') {
  throw 'This does not look like a GitHub classic or fine-grained personal access token.'
}

if (-not $NoValidate) {
  $headers = @{
    Authorization          = "Bearer $token"
    'User-Agent'           = 'lowpoly-game-agent'
    'X-GitHub-Api-Version' = '2022-11-28'
  }
  try {
    $user = Invoke-RestMethod -Uri 'https://api.github.com/user' -Headers $headers -TimeoutSec 30
    Write-Host "Verified GitHub account: $($user.login)"
  } catch {
    throw 'GitHub rejected the token; nothing was saved.'
  }
}

[Environment]::SetEnvironmentVariable('GH_TOKEN', $token, 'User')
[Environment]::SetEnvironmentVariable('GITHUB_TOKEN', $token, 'User')
$env:GH_TOKEN = $token
$env:GITHUB_TOKEN = $token

Write-Host @'
Saved GH_TOKEN and GITHUB_TOKEN to the Windows user environment.
- OpenCode shells that are already running may not inherit it: use `. .\scripts\use-github-token.ps1` in the same command.
- New OpenCode sessions inherit it after the app/service restarts.
- Never commit, paste, screenshot, or print the token.
'@
