# Install a completed standalone build and register it in the current user's Start menu.
param([string]$InstallDirectory)

$ErrorActionPreference = 'Stop'
$source = (Get-Item -LiteralPath (Join-Path $PSScriptRoot '..\target\release\xitter-dl.exe')).FullName
$programs = [Environment]::GetFolderPath('Programs')
$shortcutPath = Join-Path $programs 'xitter-dl.lnk'
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($shortcutPath)

if (-not $InstallDirectory) {
    $previous = $shortcut.TargetPath
    if ($previous -and $previous -ne $source -and [IO.Path]::GetFileName($previous) -eq 'xitter-dl.exe') {
        $InstallDirectory = Split-Path -Parent $previous
    } else {
        $InstallDirectory = Join-Path $env:LOCALAPPDATA 'Programs\xitter-dl'
    }
}

$directory = [IO.Directory]::CreateDirectory($InstallDirectory).FullName
$installed = Join-Path $directory 'xitter-dl.exe'
$expected = (Get-FileHash -LiteralPath $source).Hash
if (-not [IO.File]::Exists($installed) -or (Get-FileHash -LiteralPath $installed).Hash -ne $expected) {
    $staged = Join-Path $directory ([IO.Path]::GetRandomFileName())
    try {
        [IO.File]::Copy($source, $staged)
        if ((Get-FileHash -LiteralPath $staged).Hash -ne $expected) {
            throw 'The staged copy did not match the release build.'
        }
        if ([IO.File]::Exists($installed)) {
            [IO.File]::Replace($staged, $installed, [System.Management.Automation.Language.NullString]::Value)
        } else {
            [IO.File]::Move($staged, $installed)
        }
    } finally {
        if ([IO.File]::Exists($staged)) { [IO.File]::Delete($staged) }
    }
}

$shortcut.TargetPath = $installed
$shortcut.WorkingDirectory = $directory
$shortcut.Arguments = ''
$shortcut.IconLocation = "$installed,0"
$shortcut.Description = 'xitter-dl bookmark library'
$shortcut.Save()
if ($shell.CreateShortcut($shortcutPath).TargetPath -ne $installed -or
    (Get-FileHash -LiteralPath $installed).Hash -ne $expected) {
    throw 'The Start menu installation could not be verified.'
}
Write-Output "Start menu shortcut verified: $installed"
