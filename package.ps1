[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$projectRoot = $PSScriptRoot
$manifestPath = Join-Path $projectRoot 'manifest.json'

if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
    throw "manifest.json bulunamadı: $manifestPath"
}

$manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
if ($manifest.manifest_version -ne 3) {
    throw 'Yalnızca Manifest V3 uzantıları destekleniyor.'
}
if ($manifest.name -ne 'MangaLens TR') {
    throw "Beklenmeyen uzantı adı: $($manifest.name)"
}

$version = [string]$manifest.version
if ($version -notmatch '^\d+\.\d+\.\d+$') {
    throw "Geçersiz manifest sürümü: $version"
}

$requiredFiles = @(
    'manifest.json',
    'assets\icon16.png',
    'assets\icon48.png',
    'assets\icon128.png',
    'popup\popup.html',
    'popup\popup.js',
    'popup\ui.js',
    'options\settings.html',
    'options\settings.js',
    'src\i18n.js',
    'src\i18n-strings-all.js',
    'src\keys.js',
    'popup\style.css',
    'src\background.js',
    'src\content.js',
    'src\providers.js',
    'src\page-background.js',
    'src\page-content.js',
    'src\page\offscreen.html',
    'src\page\offscreen.mjs',
    'src\page\layout.mjs',
    'src\page\store.mjs',
    'src\page\lib\geometry.mjs',
    'src\page\lib\rtdetr.mjs',
    'src\page\lib\ppocr.mjs',
    'src\page\lib\db.mjs',
    'src\page\queue.js',
    'src\page\models\detector_int8.onnx',
    'src\page\models\ppocrv5_det.onnx',
    'src\page\models\detector-v4-s_int8.onnx',
    'src\page\vendor\ort.all.bundle.min.mjs',
    'src\page\vendor\ort-wasm-simd-threaded.jsep.mjs',
    'src\page\vendor\ort-wasm-simd-threaded.jsep.wasm',
    'src\page\licenses\ONNXRuntime-MIT.txt',
    'src\page\licenses\ONNXRuntime-ThirdPartyNotices.txt',
    'src\page\licenses\PaddleOCR-Apache-2.0.txt',
    'src\page\licenses\MODELS.md'
)

foreach ($relativePath in $requiredFiles) {
    $fullPath = Join-Path $projectRoot $relativePath
    if (-not (Test-Path -LiteralPath $fullPath -PathType Leaf)) {
        throw "Gerekli uzantı dosyası bulunamadı: $relativePath"
    }
}

$node = Get-Command 'node.exe' -ErrorAction SilentlyContinue
if (-not $node) {
    throw 'JavaScript sözdizimi doğrulaması için Node.js bulunamadı.'
}
foreach ($relativePath in $requiredFiles | Where-Object { $_ -match '\.m?js$' -and $_ -notlike 'src\page\vendor\*' }) {
    & $node.Source --check (Join-Path $projectRoot $relativePath)
    if ($LASTEXITCODE -ne 0) {
        throw "JavaScript sözdizimi doğrulaması başarısız: $relativePath"
    }
}

$packageName = "MangaLensTR-$version.zip"
$distDir = Join-Path $projectRoot 'dist'
$releaseDir = Join-Path $projectRoot 'release'
$packagePath = Join-Path $releaseDir $packageName
$shaPath = "$packagePath.sha256"
if ((Test-Path -LiteralPath $packagePath) -or (Test-Path -LiteralPath $shaPath)) {
    throw "Önceki paket korunuyor; aynı sürümün üzerine yazılmaz: $packagePath"
}

foreach ($readmePath in @('README.md', 'README.tr.md')) {
    $readme = Get-Content -LiteralPath (Join-Path $projectRoot $readmePath) -Raw -Encoding UTF8
    if ($readme -notmatch [regex]::Escape($packageName)) {
        throw "$readmePath paket adıyla eşleşmiyor: $packageName"
    }
}

& $node.Source --test (Get-ChildItem -LiteralPath (Join-Path $projectRoot 'tests') -File | Where-Object { $_.Name -match '\.test\.(js|mjs)$' } | ForEach-Object FullName)
if ($LASTEXITCODE -ne 0) { throw 'Sürüm testleri başarısız; paket oluşturulmadı.' }

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
if (-not (Test-Path -LiteralPath $releaseDir)) { New-Item -ItemType Directory -Path $releaseDir | Out-Null }
$temporaryPackage = Join-Path $releaseDir ('.' + [guid]::NewGuid() + '.zip.tmp')
$temporarySha = "$temporaryPackage.sha256.tmp"
try {
    $archive = [System.IO.Compression.ZipFile]::Open($temporaryPackage, [System.IO.Compression.ZipArchiveMode]::Create)
    try {
        foreach ($relativePath in $requiredFiles) {
            $sourcePath = Join-Path $projectRoot $relativePath
            $entry = $relativePath.Replace('\', '/')
            [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $sourcePath, $entry, [System.IO.Compression.CompressionLevel]::Optimal) | Out-Null
        }
    } finally { $archive.Dispose() }
    $archive = [System.IO.Compression.ZipFile]::OpenRead($temporaryPackage)
    try {
        $expected = $requiredFiles | ForEach-Object { $_.Replace('\', '/') } | Sort-Object
        $actual = $archive.Entries.FullName | Sort-Object
        if ($archive.Entries.Count -ne $requiredFiles.Count -or (Compare-Object $expected $actual -CaseSensitive)) {
            throw 'ZIP içeriği beklenen uzantı dosyalarıyla eşleşmiyor.'
        }
    } finally { $archive.Dispose() }

    # Refresh only the generated unpacked extension paths after validating the archive.
    if (-not (Test-Path -LiteralPath $distDir)) { New-Item -ItemType Directory -Path $distDir | Out-Null }
    $resolvedDist = Get-Item -LiteralPath $distDir -Force
    if (-not $resolvedDist.PSIsContainer -or $resolvedDist.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw "Beklenmeyen dist klasörü: $distDir"
    }
    foreach ($stale in @('manifest.json', 'assets', 'popup', 'options', 'src')) {
        $stalePath = Join-Path $distDir $stale
        if (Test-Path -LiteralPath $stalePath) {
            $resolvedStale = Get-Item -LiteralPath $stalePath -Force
            if ($resolvedStale.FullName -ne (Join-Path $resolvedDist.FullName $stale) -or $resolvedStale.Attributes -band [IO.FileAttributes]::ReparsePoint) {
                throw "Beklenmeyen dist yolu: $stalePath"
            }
            Remove-Item -LiteralPath $resolvedStale.FullName -Recurse -Force
        }
    }
    [System.IO.Compression.ZipFile]::ExtractToDirectory($temporaryPackage, $distDir)

    (Get-FileHash -LiteralPath $temporaryPackage -Algorithm SHA256).Hash.ToLowerInvariant() + "  $packageName" | Set-Content -LiteralPath $temporarySha -Encoding ASCII
    [IO.File]::Move($temporarySha, $shaPath)
    try { [IO.File]::Move($temporaryPackage, $packagePath) }
    catch { Remove-Item -LiteralPath $shaPath -Force; throw }
}
finally {
    foreach ($temporary in @($temporaryPackage, $temporarySha)) {
        if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force }
    }
}

Write-Host "ZIP paketi oluşturuldu: $packagePath" -ForegroundColor Green
