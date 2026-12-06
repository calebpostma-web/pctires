# patch-vin-gallery.ps1  (PC Tires, Dec 4 2026)
# /tech Scan VIN popup: adds a "Gallery" button so a VIN photo can be picked from the phone's photos.
# "Take Photo" is renamed "Camera" and works exactly as before. Same scan path for both.
#
# All-or-nothing: every anchor must be found exactly once before anything is written.
# Backup goes OUTSIDE the repo to C:\Users\Caleb\Documents\PCtires-quarantine.
# Find/replace text is base64 (UTF-8) so quotes survive PowerShell untouched.

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $MyInvocation.MyCommand.Path
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$bakDir = "C:\Users\Caleb\Documents\PCtires-quarantine\vin-gallery-backup-$stamp"
$utf8 = New-Object System.Text.UTF8Encoding($false)
function D([string]$s) { return $utf8.GetString([Convert]::FromBase64String($s)) }

$rows = @(
    'tech.html|gallery-input|ICAgIDxpbnB1dCB0eXBlPSJmaWxlIiBpZD0iY2FtSW5wdXQiIGFjY2VwdD0iaW1hZ2UvKiIgY2FwdHVyZT0iZW52aXJvbm1lbnQiIHN0eWxlPSJkaXNwbGF5Om5vbmUiIG9uY2hhbmdlPSJoYW5kbGVDYW1DYXB0dXJlKGV2ZW50KSI+|ICAgIDxpbnB1dCB0eXBlPSJmaWxlIiBpZD0iY2FtSW5wdXQiIGFjY2VwdD0iaW1hZ2UvKiIgY2FwdHVyZT0iZW52aXJvbm1lbnQiIHN0eWxlPSJkaXNwbGF5Om5vbmUiIG9uY2hhbmdlPSJoYW5kbGVDYW1DYXB0dXJlKGV2ZW50KSI+CiAgICA8aW5wdXQgdHlwZT0iZmlsZSIgaWQ9ImdhbElucHV0IiBhY2NlcHQ9ImltYWdlLyoiIHN0eWxlPSJkaXNwbGF5Om5vbmUiIG9uY2hhbmdlPSJoYW5kbGVDYW1DYXB0dXJlKGV2ZW50KSI+'
    'tech.html|gallery-button|ICAgICAgPGJ1dHRvbiBjbGFzcz0ibW9kYWwtYnRuIHByaW1hcnkiIG9uY2xpY2s9ImRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdjYW1JbnB1dCcpLmNsaWNrKCkiPlRha2UgUGhvdG88L2J1dHRvbj4=|ICAgICAgPGJ1dHRvbiBjbGFzcz0ibW9kYWwtYnRuIHNlY29uZGFyeSIgb25jbGljaz0iZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2dhbElucHV0JykuY2xpY2soKSI+R2FsbGVyeTwvYnV0dG9uPgogICAgICA8YnV0dG9uIGNsYXNzPSJtb2RhbC1idG4gcHJpbWFyeSIgb25jbGljaz0iZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2NhbUlucHV0JykuY2xpY2soKSI+Q2FtZXJhPC9idXR0b24+'
    'tech.html|reset-gallery|ICBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnY2FtSW5wdXQnKS52YWx1ZSA9ICcnOw==|ICBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnY2FtSW5wdXQnKS52YWx1ZSA9ICcnOwogIGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdnYWxJbnB1dCcpLnZhbHVlID0gJyc7'
    'tech.html|hint-html|PGRpdiBjbGFzcz0iY2FtLWhpbnQiPlRhcCBiZWxvdyB0byBvcGVuIGNhbWVyYTwvZGl2PgogICAgPC9kaXY+|PGRpdiBjbGFzcz0iY2FtLWhpbnQiPlRha2UgYSBwaG90bywgb3IgcGljayBvbmUgZnJvbSB5b3VyIGdhbGxlcnk8L2Rpdj4KICAgIDwvZGl2Pg=='
    'tech.html|hint-js|PGRpdiBjbGFzcz0iY2FtLWhpbnQiPlRhcCBiZWxvdyB0byBvcGVuIGNhbWVyYTwvZGl2Pic7|PGRpdiBjbGFzcz0iY2FtLWhpbnQiPlRha2UgYSBwaG90bywgb3IgcGljayBvbmUgZnJvbSB5b3VyIGdhbGxlcnk8L2Rpdj4nOw=='
)

$path = Join-Path $repo 'tech.html'
$orig = [IO.File]::ReadAllText($path, $utf8)
$text = $orig
foreach ($row in $rows) {
    $p = $row.Split('|')
    $find = D $p[2]; $rep = D $p[3]
    if ($text.Contains($rep)) { throw "$($p[1]): already applied - nothing written." }
    $n = ([regex]::Matches($text, [regex]::Escape($find))).Count
    if ($n -ne 1) { throw "$($p[1]): anchor found $n times (expected 1) - nothing written." }
}
foreach ($row in $rows) {
    $p = $row.Split('|')
    $text = $text.Replace((D $p[2]), (D $p[3]))
}
$delta = ($text.Split("`n").Count) - ($orig.Split("`n").Count)
if ($delta -ne 3) { throw "tech.html line change $delta (expected 3) - nothing written." }
if (-not $text.TrimEnd().EndsWith('</html>')) { throw "tech.html no longer ends with </html> - nothing written." }

New-Item -ItemType Directory -Force -Path $bakDir | Out-Null
Copy-Item $path (Join-Path $bakDir 'tech.html')
[IO.File]::WriteAllText($path, $text, $utf8)
Write-Host ""
Write-Host "tech.html patched: Gallery button added to Scan VIN." -ForegroundColor Green
Write-Host "Rollback: Copy-Item '$bakDir\tech.html' '$path'"
