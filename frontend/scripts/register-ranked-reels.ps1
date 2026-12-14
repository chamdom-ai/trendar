<#
.SYNOPSIS
순위 릴스 단발 작업자(ranked_reel_worker.py)를 Windows 작업 스케줄러에 수동 등록한다.

.DESCRIPTION
- 기본 작업 경로: \chamdom\trendar-ranked-reels
- 트리거: 6시간 간격 반복(단발 실행 진입점)
- 설정: StartWhenAvailable(놓친 실행 가능 시 시작), MultipleInstances=IgnoreNew(중복 실행 금지)
- 보안: REEL_WORKER_TOKEN·공급자 API 키는 인자에 넣지 않고 실행 계정의 환경변수만 사용한다.
- 비용 정책: 기본 비활성(--allow-billing 없음, 자동 결제·충전 없음).
- -WhatIf로 관리자 권한이나 실제 작업 등록 없이 트리거·설정·동작 정의를 검사할 수 있다.
#>
[CmdletBinding(SupportsShouldProcess = $true, ConfirmImpact = 'Medium')]
param(
    [Parameter()]
    [ValidateNotNullOrEmpty()]
    [string]$TaskName = 'trendar-ranked-reels',

    [Parameter()]
    [ValidatePattern('^\\.*\\$')]
    [string]$TaskPath = '\chamdom\',

    [Parameter()]
    [ValidateRange(1, 24)]
    [int]$IntervalHours = 6,

    [Parameter()]
    [ValidateNotNullOrEmpty()]
    [string]$PythonExe = 'python',

    [Parameter()]
    [string]$RepoRoot = '',

    [Parameter()]
    [string]$ApiBase = $env:REEL_API_BASE,

    [Parameter()]
    [switch]$AllowBilling,

    [Parameter()]
    [switch]$PassThru
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if (-not $RepoRoot) {
    $RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
}

$workerScript = Join-Path $RepoRoot 'frontend\scripts\ranked_reel_worker.py'
if (-not (Test-Path -LiteralPath $workerScript -PathType Leaf)) {
    throw "작업자 스크립트를 찾지 못했습니다: $workerScript"
}

$python = (Get-Command $PythonExe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$pythonWindowless = Join-Path (Split-Path $python) 'pythonw.exe'
if ((Split-Path $python -Leaf) -notin @('python.exe', 'pythonw.exe') -or
    -not (Test-Path -LiteralPath $pythonWindowless -PathType Leaf) -or
    -not (Test-Path -LiteralPath (Join-Path (Split-Path $python) 'python.exe') -PathType Leaf)) {
    throw "python.exe 및 pythonw.exe가 설치된 Python을 지정하세요."
}
$launcher = Join-Path (Split-Path $workerScript) 'ranked_reel_hidden.pyw'
if (-not (Test-Path -LiteralPath $launcher -PathType Leaf)) {
    throw "예약 실행기를 찾지 못했습니다: $launcher"
}
$argList = @("`"$launcher`"", 'run')
if ($ApiBase) {
    $argList += @('--api-base', "`"$ApiBase`"")
}
if ($AllowBilling) {
    $argList += '--allow-billing'
}
$arguments = $argList -join ' '

$startAt = (Get-Date).Date.AddMinutes(5)
if ($startAt -le (Get-Date)) {
    $startAt = (Get-Date).AddMinutes(5)
}

$action = New-ScheduledTaskAction -Execute $pythonWindowless -Argument $arguments -WorkingDirectory $RepoRoot
$trigger = New-ScheduledTaskTrigger -Once -At $startAt -RepetitionInterval (New-TimeSpan -Hours $IntervalHours)
$settings = New-ScheduledTaskSettingsSet `
    -StartWhenAvailable `
    -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit (New-TimeSpan -Hours 2)

$description = 'Trendar 순위 릴스 단발 작업자(6시간 주기, StartWhenAvailable, 중복 실행 금지, 기본 비용 비활성)'

$definition = [pscustomobject]@{
    TaskPath           = $TaskPath
    TaskName           = $TaskName
    IntervalHours      = $IntervalHours
    StartWhenAvailable = [bool]$settings.StartWhenAvailable
    MultipleInstances  = [string]$settings.MultipleInstances
    Execute            = [string]$action.Execute
    Arguments          = [string]$action.Arguments
    WorkingDirectory   = [string]$action.WorkingDirectory
    BillingEnabled     = [bool]$AllowBilling
    Trigger            = $trigger
    Settings           = $settings
    Action             = $action
}

if ($PSCmdlet.ShouldProcess("$TaskPath$TaskName", "Windows 작업 스케줄러 등록 (${IntervalHours}시간 간격, StartWhenAvailable, MultipleInstances=IgnoreNew)")) {
    Register-ScheduledTask `
        -TaskName $TaskName `
        -TaskPath $TaskPath `
        -Action $action `
        -Trigger $trigger `
        -Settings $settings `
        -Description $description `
        -Force | Out-Null
}

if ($PassThru -or $WhatIfPreference) {
    $definition
}
