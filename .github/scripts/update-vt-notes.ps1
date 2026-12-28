#Requires -Version 7.0
[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidatePattern('^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$')]
    [string]$Tag,

    [Parameter(Mandatory)]
    [string]$ArtifactsDir,

    [Parameter(Mandatory)]
    [ValidatePattern('^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$')]
    [string]$Repository,

    [string]$VtApiKey = $env:VT_API_KEY,

    [ValidateRange(0, 120)]
    [int]$MinRequestIntervalSeconds = 16,

    [ValidateRange(0, 5)]
    [int]$MaxRetries = 3
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if (-not (Test-Path -LiteralPath $ArtifactsDir -PathType Container)) {
    throw "Artifacts directory does not exist: '$ArtifactsDir'."
}

$assets = @(
    Get-ChildItem -LiteralPath $ArtifactsDir -File |
        Where-Object { $_.Extension -in @('.zip', '.vsix') } |
        Sort-Object Name
)

if ($assets.Count -eq 0) {
    throw "Zero release archives (.zip / .vsix) found in '$ArtifactsDir'."
}

$script:lastVtRequestUtc = $null

function Wait-VtRateLimit {
    if ($MinRequestIntervalSeconds -le 0 -or $null -eq $script:lastVtRequestUtc) {
        return
    }

    $elapsed = ([DateTimeOffset]::UtcNow - $script:lastVtRequestUtc).TotalSeconds
    $remaining = [double]$MinRequestIntervalSeconds - $elapsed
    if ($remaining -gt 0.05) {
        Start-Sleep -Milliseconds ([int][math]::Ceiling($remaining * 1000))
    }
}

function Get-VtRetryDelaySeconds {
    param(
        [Parameter(Mandatory)][System.Net.Http.HttpResponseMessage]$Response,
        [Parameter(Mandatory)][int]$Attempt
    )

    if ($null -ne $Response.Headers.RetryAfter) {
        if ($Response.Headers.RetryAfter.Delta.HasValue) {
            $deltaSec = [int][math]::Ceiling($Response.Headers.RetryAfter.Delta.Value.TotalSeconds)
            if ($deltaSec -gt 0) {
                return [math]::Min($deltaSec, 120)
            }
        }
        elseif ($Response.Headers.RetryAfter.Date.HasValue) {
            $deltaSec = [int][math]::Ceiling(($Response.Headers.RetryAfter.Date.Value - [DateTimeOffset]::UtcNow).TotalSeconds)
            if ($deltaSec -gt 0) {
                return [math]::Min($deltaSec, 120)
            }
        }
    }

    if ([int]$Response.StatusCode -eq 429) {
        return [math]::Min(65 * $Attempt, 180)
    }

    return [math]::Min(15 * $Attempt, 60)
}

function Invoke-VtRequestWithRetry {
    param(
        [Parameter(Mandatory)][scriptblock]$SendOnce,
        [Parameter(Mandatory)][string]$OperationLabel
    )

    for ($attempt = 1; $attempt -le ($MaxRetries + 1); $attempt++) {
        Wait-VtRateLimit
        $script:lastVtRequestUtc = [DateTimeOffset]::UtcNow
        $response = & $SendOnce
        $statusCode = [int]$response.StatusCode

        $isRetryable = ($statusCode -eq 429) -or ($statusCode -ge 500 -and $statusCode -le 599)
        if (-not $isRetryable -or $attempt -gt $MaxRetries) {
            return $response
        }

        $delaySec = Get-VtRetryDelaySeconds -Response $response -Attempt $attempt
        $reason = $response.ReasonPhrase
        $response.Dispose()
        Write-Host "VirusTotal $OperationLabel returned HTTP $statusCode ($reason); waiting ${delaySec}s before retry $attempt/$MaxRetries..."
        Start-Sleep -Seconds $delaySec
    }
}

function Get-SafeVtErrorDetail {
    param(
        [Parameter(Mandatory)][System.Net.Http.HttpResponseMessage]$Response,
        [Parameter(Mandatory)][string]$SecretToScrub
    )

    try {
        $raw = $Response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
        if ([string]::IsNullOrWhiteSpace($raw)) {
            return ''
        }
        $compact = ($raw -replace '\s+', ' ').Trim()
        if (-not [string]::IsNullOrEmpty($SecretToScrub)) {
            $compact = $compact.Replace($SecretToScrub, '[REDACTED]')
        }
        if ($compact.Length -gt 400) {
            $compact = $compact.Substring(0, 400) + '...'
        }
        return " Body: $compact"
    }
    catch {
        return ''
    }
}

$rows = [System.Collections.Generic.List[pscustomobject]]::new()
$hasVtLinks = -not [string]::IsNullOrWhiteSpace($VtApiKey)

$scanTargets = [System.Collections.Generic.List[pscustomobject]]::new()
foreach ($asset in $assets) {
    $scanTargets.Add([pscustomobject]@{
        UploadName   = $asset.Name
        DisplayLabel = "``$($asset.Name)``"
        FullName     = $asset.FullName
        Length       = $asset.Length
    })
}

if (-not $hasVtLinks) {
    Write-Output "::warning::VT_API_KEY secret is not configured; skipping automated VirusTotal upload for $($scanTargets.Count) asset(s) and rendering SHA-256 + provenance block."
    Write-Output "VirusTotal batch summary: processed=0, skipped=$($scanTargets.Count), failed=0."

    foreach ($target in $scanTargets) {
        $sha256 = (Get-FileHash -LiteralPath $target.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
        $rows.Add([pscustomobject]@{
            DisplayLabel = $target.DisplayLabel
            Sha256       = $sha256
            Url          = $null
        })
    }
}
else {
    $trimmedKey = $VtApiKey.Trim()
    $directUploadLimitBytes = 32MB
    $vtBaseUri = 'https://www.virustotal.com/api/v3'

    $handler = [System.Net.Http.SocketsHttpHandler]::new()
    $handler.AllowAutoRedirect = $false
    $client = [System.Net.Http.HttpClient]::new($handler)
    $client.Timeout = [TimeSpan]::FromMinutes(5)
    $client.DefaultRequestHeaders.Add('x-apikey', $trimmedKey)
    $client.DefaultRequestHeaders.Add('Accept', 'application/json')

    $processedCount = 0
    $skippedCount = 0
    $failedCount = 0

    try {
        foreach ($target in $scanTargets) {
            $sha256 = (Get-FileHash -LiteralPath $target.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
            $guiUrl = "https://www.virustotal.com/gui/file/$sha256"

            try {
                $lookupResponse = Invoke-VtRequestWithRetry -OperationLabel "lookup '$($target.UploadName)'" -SendOnce {
                    $client.GetAsync("$vtBaseUri/files/$sha256").GetAwaiter().GetResult()
                }
                try {
                    if ($lookupResponse.StatusCode -eq [System.Net.HttpStatusCode]::OK) {
                        Write-Host "Already indexed on VirusTotal: $($target.UploadName) ($sha256)"
                        $skippedCount++
                        $rows.Add([pscustomobject]@{
                            DisplayLabel = $target.DisplayLabel
                            Sha256       = $sha256
                            Url          = $guiUrl
                        })
                        continue
                    }

                    if ($lookupResponse.StatusCode -ne [System.Net.HttpStatusCode]::NotFound) {
                        $detail = Get-SafeVtErrorDetail -Response $lookupResponse -SecretToScrub $trimmedKey
                        throw "VirusTotal lookup for '$($target.UploadName)' returned HTTP $([int]$lookupResponse.StatusCode) ($($lookupResponse.ReasonPhrase)).$detail"
                    }
                }
                finally {
                    $lookupResponse.Dispose()
                }

                $uploadUrl = "$vtBaseUri/files"
                if ($target.Length -gt $directUploadLimitBytes) {
                    $urlResponse = Invoke-VtRequestWithRetry -OperationLabel "upload_url '$($target.UploadName)'" -SendOnce {
                        $client.GetAsync("$vtBaseUri/files/upload_url").GetAwaiter().GetResult()
                    }
                    try {
                        if (-not $urlResponse.IsSuccessStatusCode) {
                            $detail = Get-SafeVtErrorDetail -Response $urlResponse -SecretToScrub $trimmedKey
                            throw "VirusTotal large-file upload_url request failed for '$($target.UploadName)' with HTTP $([int]$urlResponse.StatusCode).$detail"
                        }
                        $urlPayload = $urlResponse.Content.ReadAsStringAsync().GetAwaiter().GetResult() | ConvertFrom-Json
                        $candidateUrl = [string]$urlPayload.data
                    }
                    finally {
                        $urlResponse.Dispose()
                    }

                    $parsedUri = $null
                    if (-not [Uri]::TryCreate($candidateUrl, [UriKind]::Absolute, [ref]$parsedUri) -or
                        $parsedUri.Scheme -notin @('https', 'http') -or
                        ($parsedUri.Host -ne 'www.virustotal.com' -and -not $parsedUri.Host.EndsWith('.virustotal.com', [StringComparison]::OrdinalIgnoreCase))) {
                        throw "Refusing unexpected VirusTotal upload_url host for '$($target.UploadName)'."
                    }
                    if ($parsedUri.Scheme -eq 'http') {
                        $builder = [UriBuilder]::new($parsedUri)
                        $builder.Scheme = 'https'
                        $builder.Port = -1
                        $uploadUrl = $builder.Uri.AbsoluteUri
                    }
                    else {
                        $uploadUrl = $parsedUri.AbsoluteUri
                    }
                }

                Write-Host "Uploading $($target.UploadName) ($([math]::Round($target.Length / 1KB, 1)) KB) to VirusTotal..."
                $postResponse = Invoke-VtRequestWithRetry -OperationLabel "upload '$($target.UploadName)'" -SendOnce {
                    $boundary = "----SptIdLensVt$([guid]::NewGuid().ToString('N'))"
                    $safeFileName = $target.UploadName -replace '["\r\n\\]', '_'
                    $fileStream = [System.IO.File]::OpenRead($target.FullName)
                    $multipart = [System.Net.Http.MultipartFormDataContent]::new($boundary)
                    try {
                        # Unquoted boundary + quoted Content-Disposition + buffered Content-Length for App Engine /_ah/upload compatibility
                        [void]$multipart.Headers.Remove('Content-Type')
                        [void]$multipart.Headers.TryAddWithoutValidation('Content-Type', "multipart/form-data; boundary=$boundary")

                        $streamContent = [System.Net.Http.StreamContent]::new($fileStream)
                        $streamContent.Headers.ContentType = [System.Net.Http.Headers.MediaTypeHeaderValue]::new('application/octet-stream')
                        [void]$streamContent.Headers.TryAddWithoutValidation('Content-Disposition', "form-data; name=`"file`"; filename=`"$safeFileName`"")
                        $multipart.Add($streamContent)
                        [void]$multipart.LoadIntoBufferAsync().GetAwaiter().GetResult()

                        $client.PostAsync($uploadUrl, $multipart).GetAwaiter().GetResult()
                    }
                    finally {
                        $multipart.Dispose()
                        $fileStream.Dispose()
                    }
                }
                try {
                    if (-not $postResponse.IsSuccessStatusCode) {
                        $detail = Get-SafeVtErrorDetail -Response $postResponse -SecretToScrub $trimmedKey
                        throw "VirusTotal upload for '$($target.UploadName)' returned HTTP $([int]$postResponse.StatusCode) ($($postResponse.ReasonPhrase)).$detail"
                    }
                }
                finally {
                    $postResponse.Dispose()
                }

                $processedCount++
                $rows.Add([pscustomobject]@{
                    DisplayLabel = $target.DisplayLabel
                    Sha256       = $sha256
                    Url          = $guiUrl
                })
            }
            catch {
                $failedCount++
                Write-Error "Failed processing '$($target.UploadName)' (sha256=$sha256): $($_.Exception.Message)" -ErrorAction Continue
            }
        }
    }
    finally {
        $client.Dispose()
        $handler.Dispose()
    }

    Write-Host "VirusTotal batch summary: processed=$processedCount, skipped=$skippedCount, failed=$failedCount."

    if ($failedCount -gt 0) {
        throw "VirusTotal submission failed for $failedCount of $($scanTargets.Count) release asset(s)."
    }
}

$startMarker = '<!-- virustotal-verification:start -->'
$endMarker = '<!-- virustotal-verification:end -->'

$sectionLines = [System.Collections.Generic.List[string]]::new()
$sectionLines.Add($startMarker)
$sectionLines.Add('### Build Provenance, VirusTotal & SHA-256 Verification')
$sectionLines.Add('')
if ($hasVtLinks) {
    $sectionLines.Add('| Asset | SHA-256 | VirusTotal |')
    $sectionLines.Add('| :--- | :--- | :--- |')
    foreach ($row in $rows) {
        $sectionLines.Add("| $($row.DisplayLabel) | ``$($row.Sha256)`` | [VirusTotal Report]($($row.Url)) |")
    }
}
else {
    $sectionLines.Add('| Asset | SHA-256 |')
    $sectionLines.Add('| :--- | :--- |')
    foreach ($row in $rows) {
        $sectionLines.Add("| $($row.DisplayLabel) | ``$($row.Sha256)`` |")
    }
}
$sectionLines.Add('')
$sectionLines.Add('Verify GitHub build provenance ([GitHub CLI](https://cli.github.com/)):')
$sectionLines.Add('```powershell')
foreach ($target in $scanTargets) {
    $sectionLines.Add("gh attestation verify $($target.UploadName) --repo $Repository")
}
$sectionLines.Add('```')
$sectionLines.Add($endMarker)
$vtBlock = ($sectionLines -join "`n")

$existingBody = ((& gh release view $Tag --repo $Repository --json body --jq '.body' | Out-String) -replace "`r`n", "`n").TrimEnd()
if ($LASTEXITCODE -ne 0) {
    throw "gh release view failed for tag '$Tag' on '$Repository' (exit $LASTEXITCODE)."
}

$pattern = "(?s)$([regex]::Escape($startMarker)).*?$([regex]::Escape($endMarker))"
if ($existingBody -match $pattern) {
    $updatedBody = [regex]::Replace($existingBody, $pattern, { param($_) $vtBlock })
}
elseif ([string]::IsNullOrWhiteSpace($existingBody)) {
    $updatedBody = "$vtBlock`n"
}
else {
    $updatedBody = "$existingBody`n`n$vtBlock`n"
}

$notesTempPath = Join-Path ([System.IO.Path]::GetTempPath()) "vt_release_notes_$([guid]::NewGuid().ToString('N')).md"
try {
    $utf8NoBom = [System.Text.UTF8Encoding]::new($false)
    [System.IO.File]::WriteAllText($notesTempPath, $updatedBody, $utf8NoBom)

    & gh release edit $Tag --repo $Repository --notes-file $notesTempPath
    if ($LASTEXITCODE -ne 0) {
        throw "gh release edit failed for tag '$Tag' on '$Repository' (exit $LASTEXITCODE)."
    }
}
finally {
    if (Test-Path -LiteralPath $notesTempPath) {
        Remove-Item -LiteralPath $notesTempPath -Force
    }
}
