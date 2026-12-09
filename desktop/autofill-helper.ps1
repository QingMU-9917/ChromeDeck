# Chrome Account Workspace - Native Windows UI Automation Autofill Helper
# Communicates via UTF-8 JSON lines over stdin/stdout. Secrets never touch disk or CLI args.
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class CawUiaWin32 {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder sb, int max);

  public static IntPtr FindChromeWindow(HashSet<uint> pids) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      uint pid;
      GetWindowThreadProcessId(h, out pid);
      if (!pids.Contains(pid)) return true;
      var cls = new StringBuilder(128);
      GetClassName(h, cls, 128);
      if (cls.ToString() != "Chrome_WidgetWin_1") return true;
      var txt = new StringBuilder(256);
      GetWindowText(h, txt, 256);
      if (txt.Length == 0) return true;
      found = h;
      return false;
    }, IntPtr.Zero);
    return found;
  }

  public static string GetTitle(IntPtr hWnd) {
    var sb = new StringBuilder(512);
    GetWindowText(hWnd, sb, 512);
    return sb.ToString();
  }
}
"@

$script:HwndCache = @{}
$script:EditCond = New-Object System.Windows.Automation.PropertyCondition(
  [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
  [System.Windows.Automation.ControlType]::Edit
)
$script:BtnCond = New-Object System.Windows.Automation.PropertyCondition(
  [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
  [System.Windows.Automation.ControlType]::Button
)

function Get-ProfileHwnd([string]$profileDir) {
  if ([string]::IsNullOrWhiteSpace($profileDir)) { return [IntPtr]::Zero }
  $key = $profileDir.TrimEnd('\').ToLowerInvariant()
  if ($script:HwndCache.ContainsKey($key)) {
    $cached = [IntPtr]$script:HwndCache[$key]
    if ($cached -ne [IntPtr]::Zero -and [CawUiaWin32]::IsWindow($cached) -and [CawUiaWin32]::IsWindowVisible($cached)) {
      return $cached
    }
    $script:HwndCache.Remove($key)
  }

  $escaped = [Regex]::Escape($profileDir.TrimEnd('\'))
  $procs = @(Get-CimInstance -ClassName Win32_Process -Filter "Name='chrome.exe'" -ErrorAction SilentlyContinue | Where-Object {
    $_.CommandLine -match ('--user-data-dir=("?)' + $escaped + '(\\|"|\s|$)')
  })
  if ($procs.Count -eq 0) { return [IntPtr]::Zero }

  $pidSet = New-Object 'System.Collections.Generic.HashSet[uint32]'
  foreach ($p in $procs) { [void]$pidSet.Add([uint32]$p.ProcessId) }
  $hwnd = [CawUiaWin32]::FindChromeWindow($pidSet)
  if ($hwnd -ne [IntPtr]::Zero) {
    $script:HwndCache[$key] = $hwnd.ToInt64()
  }
  return $hwnd
}

function Is-AddressBar($el) {
  $autoId = [string]$el.Current.AutomationId
  $name = [string]$el.Current.Name
  if ($autoId -eq 'view_1012') { return $true }
  if ($name -match '^(地址和搜索栏|Address and search bar|アドレス検索バー)$') { return $true }
  return $false
}

function Get-ChromeEditsAndButtons([IntPtr]$hwnd, [bool]$retryWake) {
  $root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
  $allEdits = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $script:EditCond)

  # First query on a fresh Chrome window wakes up Chromium's lazy accessibility tree; retry once briefly if only address bar appeared.
  if ($retryWake -and $allEdits.Count -le 1) {
    Start-Sleep -Milliseconds 320
    $allEdits = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $script:EditCond)
  }

  $url = ""
  $pageEdits = New-Object 'System.Collections.Generic.List[object]'
  for ($i = 0; $i -lt $allEdits.Count; $i++) {
    $e = $allEdits[$i]
    $val = ""
    $vp = $null
    try {
      if ($e.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
        $val = [string]$vp.Current.Value
      }
    } catch {}

    if (Is-AddressBar $e) {
      if (-not $url -and $val) { $url = $val }
      continue
    }

    # Skip offscreen / disabled inputs
    try {
      if ($e.Current.IsOffscreen -or -not $e.Current.IsEnabled) { continue }
    } catch { continue }

    $pageEdits.Add(@{
      element = $e
      meta = @{
        index = $pageEdits.Count
        name = [string]$e.Current.Name
        autoId = [string]$e.Current.AutomationId
        isPassword = [bool]$e.Current.IsPassword
        focused = [bool]$e.Current.HasKeyboardFocus
        value = if ($e.Current.IsPassword) { if ($val) { "***" } else { "" } } else { $val }
      }
    })
  }

  $allBtns = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $script:BtnCond)
  $pageBtns = New-Object 'System.Collections.Generic.List[object]'
  for ($i = 0; $i -lt $allBtns.Count; $i++) {
    $b = $allBtns[$i]
    try {
      if ($b.Current.IsOffscreen -or -not $b.Current.IsEnabled) { continue }
      $bName = ([string]$b.Current.Name).Trim()
      if (-not $bName) { continue }
      $pageBtns.Add(@{
        element = $b
        meta = @{
          index = $pageBtns.Count
          name = $bName
          autoId = [string]$b.Current.AutomationId
        }
      })
    } catch {}
  }

  return @{
    url = $url
    title = [CawUiaWin32]::GetTitle($hwnd)
    edits = $pageEdits
    buttons = $pageBtns
  }
}

function Write-Reply($obj) {
  $json = $obj | ConvertTo-Json -Depth 6 -Compress
  [Console]::Out.WriteLine($json)
  [Console]::Out.Flush()
}

Write-Reply @{ ready = $true }

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ([string]::IsNullOrWhiteSpace($line)) { continue }

  $reqId = ""
  try {
    $req = $line | ConvertFrom-Json
    $reqId = [string]$req.id
    $cmd = [string]$req.cmd

    if ($cmd -eq 'ping') {
      Write-Reply @{ id = $reqId; ok = $true; value = @{ pong = $true } }
      continue
    }
    if ($cmd -eq 'quit') {
      Write-Reply @{ id = $reqId; ok = $true; value = @{ bye = $true } }
      break
    }

    $profileDir = [string]$req.profileDir
    $hwnd = Get-ProfileHwnd $profileDir
    if ($hwnd -eq [IntPtr]::Zero) {
      Write-Reply @{ id = $reqId; ok = $true; value = @{ found = $false; url = ""; title = ""; edits = @(); buttons = @() } }
      continue
    }

    if ($cmd -eq 'inspect') {
      $snap = Get-ChromeEditsAndButtons $hwnd ([bool]$req.retryWake)
      Write-Reply @{
        id = $reqId
        ok = $true
        value = @{
          found = $true
          hwnd = $hwnd.ToInt64()
          url = $snap.url
          title = $snap.title
          edits = @($snap.edits | ForEach-Object { $_.meta })
          buttons = @($snap.buttons | ForEach-Object { $_.meta })
        }
      }
      continue
    }

    if ($cmd -eq 'fill') {
      if ([CawUiaWin32]::IsIconic($hwnd)) { [void][CawUiaWin32]::ShowWindow($hwnd, 9) }
      $snap = Get-ChromeEditsAndButtons $hwnd $true
      $editIdx = [int]$req.editIndex
      if ($editIdx -lt 0 -or $editIdx -ge $snap.edits.Count) {
        Write-Reply @{ id = $reqId; ok = $false; error = "页面上未找到对应的输入框，请先确认网页已加载完成。" }
        continue
      }

      $targetEntry = $snap.edits[$editIdx]
      $targetEl = $targetEntry.element
      $valToSet = [string]$req.value

      $vp = $null
      if (-not $targetEl.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
        Write-Reply @{ id = $reqId; ok = $false; error = "该输入框不支持自动写入，请点「复制」后手动粘贴。" }
        continue
      }

      try { $targetEl.SetFocus() } catch {}
      $vp.SetValue($valToSet)

      $submitted = $false
      $btnIdx = if ($null -ne $req.submitButtonIndex) { [int]$req.submitButtonIndex } else { -1 }
      if ($btnIdx -ge 0 -and $btnIdx -lt $snap.buttons.Count) {
        Start-Sleep -Milliseconds 140
        $btnEl = $snap.buttons[$btnIdx].element
        $inv = $null
        if ($btnEl.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$inv)) {
          $inv.Invoke()
          $submitted = $true
        }
      }

      Write-Reply @{
        id = $reqId
        ok = $true
        value = @{
          filled = $true
          submitted = $submitted
          targetName = [string]$targetEntry.meta.name
          url = $snap.url
        }
      }
      continue
    }

    if ($cmd -eq 'click_button') {
      if ([CawUiaWin32]::IsIconic($hwnd)) { [void][CawUiaWin32]::ShowWindow($hwnd, 9) }
      $snap = Get-ChromeEditsAndButtons $hwnd $true
      $btnIdx = if ($null -ne $req.buttonIndex) { [int]$req.buttonIndex } else { -1 }
      if ($btnIdx -lt 0 -or $btnIdx -ge $snap.buttons.Count) {
        Write-Reply @{ id = $reqId; ok = $false; error = "页面上未找到目标按钮。" }
        continue
      }
      $btnEntry = $snap.buttons[$btnIdx]
      $btnEl = $btnEntry.element
      $inv = $null
      $clicked = $false
      if ($btnEl.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$inv)) {
        $inv.Invoke()
        $clicked = $true
      }
      Write-Reply @{
        id = $reqId
        ok = $true
        value = @{
          clicked = $clicked
          targetName = [string]$btnEntry.meta.name
          url = $snap.url
        }
      }
      continue
    }

    Write-Reply @{ id = $reqId; ok = $false; error = "未知指令：$cmd" }
  } catch {
    Write-Reply @{ id = $reqId; ok = $false; error = $_.Exception.Message }
  }
}
