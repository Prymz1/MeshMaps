param(
    [Parameter(Mandatory=$true)][string]$Version,
    [Parameter(Mandatory=$true)][string]$Notes,
    [switch]$NoPush
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$CleanVer = $Version.Trim().TrimStart("v", "V")
if ($CleanVer -notmatch '^\d+\.\d+\.\d+$') {
    throw "Version must be semantic MAJOR.MINOR.PATCH (e.g. 3.6.1). Got: $Version"
}
$TagName = "v$CleanVer"

Push-Location $Root
try {
    $Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText((Join-Path $Root "VERSION"), "$CleanVer`n", $Utf8NoBom)
    [System.IO.File]::WriteAllText((Join-Path $Root "bridge\VERSION"), "$CleanVer`n", $Utf8NoBom)

    $VenvPy = Join-Path $Root ".venv\Scripts\python.exe"
    $PyBin = if (Test-Path $VenvPy) { $VenvPy } else { "python" }
    $SyncScript = Join-Path $Root "scripts\sync_wiki.py"
    if (Test-Path $SyncScript) {
        & $PyBin $SyncScript --in-place
        if ($LASTEXITCODE -ne 0) { throw "sync_wiki.py --in-place failed." }
    }

    git add VERSION bridge/VERSION wiki
    $Diff = @(git diff --cached --name-only)
    if ($Diff.Count -gt 0) {
        git commit -m "Release $TagName"
        if ($LASTEXITCODE -ne 0) { throw "git commit failed." }
    }

    $ExistingTag = ((git tag -l $TagName) -join "").Trim()
    if ($ExistingTag -eq $TagName) {
        git tag -d $TagName | Out-Null
    }

    $NotesFile = Join-Path $env:TEMP "mm_tag_notes_$CleanVer.txt"
    [System.IO.File]::WriteAllText($NotesFile, $Notes.Trim(), $Utf8NoBom)
    git tag -a $TagName -F $NotesFile
    if ($LASTEXITCODE -ne 0) { throw "git tag failed." }
    Remove-Item $NotesFile -Force -ErrorAction SilentlyContinue

    Write-Host "[OK] Created annotated release tag $TagName" -ForegroundColor Green
    if (-not $NoPush) {
        $Branch = (git rev-parse --abbrev-ref HEAD).Trim()
        git push origin $Branch
        if ($LASTEXITCODE -ne 0) { throw "git push branch failed." }
        git push origin $TagName --force
        if ($LASTEXITCODE -ne 0) { throw "git push tag failed." }
        Write-Host "[PUSHED] $Branch and tag $TagName are live on origin!" -ForegroundColor Green
    }
} finally {
    Pop-Location
}
