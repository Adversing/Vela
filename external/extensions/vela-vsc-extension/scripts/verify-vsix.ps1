param(
    [Parameter(Mandatory = $true)]
    [string]$VsixPath
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$extensionRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$velaRoot = (Resolve-Path -LiteralPath (Join-Path $extensionRoot '../../..')).Path
$lspDist = (Resolve-Path -LiteralPath (Join-Path $velaRoot 'external/vela-lsp/dist')).Path
$archivePath = (Resolve-Path -LiteralPath $VsixPath).Path
$archive = [System.IO.Compression.ZipFile]::OpenRead($archivePath)

function Assert-Bytes([string]$EntryName, [byte[]]$Expected) {
    $entry = $archive.GetEntry($EntryName)
    if ($null -eq $entry) {
        throw "Missing VSIX entry: $EntryName"
    }
    $stream = $entry.Open()
    $buffer = New-Object System.IO.MemoryStream
    try {
        $stream.CopyTo($buffer)
        if ([Convert]::ToBase64String($buffer.ToArray()) -cne [Convert]::ToBase64String($Expected)) {
            throw "VSIX bytes differ from validated sources: $EntryName"
        }
    } finally {
        $buffer.Dispose()
        $stream.Dispose()
    }
}

function Assert-Inventory([string]$Prefix, [string[]]$ExpectedNames) {
    $actualNames = @($archive.Entries | Where-Object {
        $_.FullName.StartsWith($Prefix, [StringComparison]::Ordinal) -and -not $_.FullName.EndsWith('/')
    } | ForEach-Object { $_.FullName })
    $difference = Compare-Object -ReferenceObject @($ExpectedNames | Sort-Object) -DifferenceObject @($actualNames | Sort-Object)
    if ($difference) {
        throw "Unexpected VSIX inventory under ${Prefix}: $($difference | Out-String)"
    }
}

function Get-FileSha256([string]$Path) {
    $stream = [System.IO.File]::OpenRead($Path)
    try {
        $sha256 = [System.Security.Cryptography.SHA256]::Create()
        try {
            return [BitConverter]::ToString($sha256.ComputeHash($stream)).Replace('-', '')
        } finally {
            $sha256.Dispose()
        }
    } finally {
        $stream.Dispose()
    }
}

try {
    if ($archive.GetEntry('extension/docs/stdlib.md')) {
        throw 'The obsolete external Markdown fallback must not ship.'
    }
    if ($archive.GetEntry('extension/src/codegen/cpu_compat.py')) {
        throw 'The removed legacy CPU compatibility module must not ship.'
    }

    $counts = @{}
    foreach ($group in @(
        @{ Name = 'compiler'; Root = (Join-Path $velaRoot 'src'); Prefix = 'extension/src/'; Filter = '*.py' },
        @{ Name = 'stdlib'; Root = (Join-Path $velaRoot 'stdlib'); Prefix = 'extension/stdlib/'; Filter = '*.vl' },
        @{ Name = 'extension'; Root = (Join-Path $extensionRoot 'dist'); Prefix = 'extension/dist/'; Filter = '*.js' },
        @{ Name = 'LSP'; Root = $lspDist; Prefix = 'extension/ext/vela-lsp/dist/'; Filter = '*.js' }
    )) {
        $entryNames = @()
        $files = @(Get-ChildItem -LiteralPath $group.Root -Filter $group.Filter -File -Recurse)
        foreach ($file in $files) {
            $relativeName = $file.FullName.Substring($group.Root.Length + 1).Replace('\', '/')
            if ($group.Name -eq 'LSP' -and $relativeName.StartsWith('test/')) {
                continue
            }
            $entryName = $group.Prefix + $relativeName
            $expectedBytes = [System.IO.File]::ReadAllBytes($file.FullName)
            if ($group.Name -eq 'LSP') {
                # prepare-lsp removes only tsc's source-map trailer from the
                # validated sibling build; the rest must match byte for byte.
                $javascript = [System.Text.Encoding]::UTF8.GetString($expectedBytes)
                $javascript = [regex]::Replace($javascript, '\r?\n//# sourceMappingURL=.*?\.js\.map\s*$', "`n")
                $expectedBytes = [System.Text.Encoding]::UTF8.GetBytes($javascript)
            }
            Assert-Bytes $entryName $expectedBytes
            $entryNames += $entryName
        }
        Assert-Inventory $group.Prefix $entryNames
        $counts[$group.Name] = $entryNames.Count
    }
    Assert-Bytes 'extension/ext/vela-lsp/package.json' ([System.IO.File]::ReadAllBytes((Join-Path $velaRoot 'external/vela-lsp/package.json')))
    $archiveHash = Get-FileSha256 $archivePath
    Write-Output "VSIX source parity passed: $($counts['compiler']) compiler, $($counts['stdlib']) stdlib, $($counts['LSP']) LSP and $($counts['extension']) extension files; no legacy CPU module or external Markdown payload."
    Write-Output "VSIX SHA256: $archiveHash"
} finally {
    $archive.Dispose()
}
