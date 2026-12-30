# Ticks "Allow WebRequest for listed URL" and adds one URL in MT5's Options, through window messages to
# one MT5 process. It never moves the mouse or types on the keyboard, and never reads another window.
# MT5 stores the URL encoded in common.ini, so writing the file by hand does not work (error 4014).

$script:MT5OptionsCommand = 32849       # Tools > Options
$script:MT5AllowWebRequestBox = 10322
$script:MT5WebRequestList = 10191
$script:MT5WizardButtons = @(12323, 12324, 12325)   # Back, Next, Finish

function Initialize-MT5WindowApi {
  if ($null -ne ('MarketLensMT5Window' -as [type])) { return }
  Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class MarketLensMT5Window {
  private delegate bool EnumProc(IntPtr window, IntPtr parameter);
  [DllImport("user32.dll")] private static extern bool EnumWindows(EnumProc callback, IntPtr parameter);
  [DllImport("user32.dll")] private static extern bool EnumChildWindows(IntPtr parent, EnumProc callback, IntPtr parameter);
  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr window, StringBuilder text, int length);
  [DllImport("user32.dll")] private static extern IntPtr SendMessageTimeout(IntPtr window, uint message, IntPtr wParam, IntPtr lParam, uint flags, uint timeout, out IntPtr result);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "SendMessageTimeoutW")] private static extern IntPtr SendTextTimeout(IntPtr window, uint message, IntPtr wParam, string text, uint flags, uint timeout, out IntPtr result);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "SendMessageTimeoutW")] private static extern IntPtr ReadTextTimeout(IntPtr window, uint message, IntPtr wParam, StringBuilder text, uint flags, uint timeout, out IntPtr result);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] public static extern int GetDlgCtrlID(IntPtr window);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
  public static IntPtr[] TopWindows(int processId) {
    var windows = new List<IntPtr>();
    EnumWindows((window, parameter) => {
      uint owner; GetWindowThreadProcessId(window, out owner);
      if (owner == (uint)processId && IsWindowVisible(window)) windows.Add(window);
      return true;
    }, IntPtr.Zero);
    return windows.ToArray();
  }
  public static IntPtr[] Children(IntPtr parent) {
    var windows = new List<IntPtr>();
    EnumChildWindows(parent, (window, parameter) => { windows.Add(window); return true; }, IntPtr.Zero);
    return windows.ToArray();
  }
  public static string ClassName(IntPtr window) {
    var text = new StringBuilder(256); GetClassName(window, text, text.Capacity); return text.ToString();
  }
  public static string Text(IntPtr window) {
    var text = new StringBuilder(1024); IntPtr result;
    ReadTextTimeout(window, 0x000D, (IntPtr)(text.Capacity - 1), text, 2, 3000, out result);
    return text.ToString();
  }
  public static long Send(IntPtr window, uint message, long wParam, long lParam) {
    IntPtr result; SendMessageTimeout(window, message, (IntPtr)wParam, (IntPtr)lParam, 2, 3000, out result);
    return result.ToInt64();
  }
  public static void SetText(IntPtr window, string text) {
    IntPtr result; SendTextTimeout(window, 0x000C, IntPtr.Zero, text, 2, 3000, out result);
  }
}
'@
}

function Get-MT5Dialogs {
  param([int]$ProcessId)
  return @([MarketLensMT5Window]::TopWindows($ProcessId) |
    Where-Object { [MarketLensMT5Window]::ClassName($_) -ceq '#32770' })
}

function Get-MT5Control {
  param([IntPtr]$Dialog, [int]$Id)
  return [MarketLensMT5Window]::Children($Dialog) |
    Where-Object { [MarketLensMT5Window]::GetDlgCtrlID($_) -eq $Id } | Select-Object -First 1
}

# The account wizard opens by itself in a terminal without an account and is a tabbed dialog like
# Options. Turning its pages is a step towards opening an account, so it is told apart by its buttons
# (the titles are translated) and only ever cancelled.
function Test-MT5WizardDialog {
  param([IntPtr]$Dialog)
  return @($script:MT5WizardButtons | Where-Object { Get-MT5Control -Dialog $Dialog -Id $_ }).Count -gt 0
}

function Test-MT5OptionsDialog {
  param([IntPtr]$Dialog)
  if (Test-MT5WizardDialog -Dialog $Dialog) { return $false }
  $tabs = @([MarketLensMT5Window]::Children($Dialog) |
    Where-Object { [MarketLensMT5Window]::ClassName($_) -ceq 'SysTabControl32' })
  return $tabs.Count -eq 1 -and [MarketLensMT5Window]::Send($tabs[0], 0x1304, 0, 0) -ge 8 -and
    $null -ne (Get-MT5Control -Dialog $Dialog -Id 1)
}

function Set-MT5AllowedWebRequestUrl {
  param([Parameter(Mandatory = $true)][int]$ProcessId, [Parameter(Mandatory = $true)][string]$Url)
  Initialize-MT5WindowApi
  $post = { param($window, $message, $wParam, $lParam) $null = [MarketLensMT5Window]::PostMessage($window, $message, [IntPtr]$wParam, [IntPtr]$lParam) }
  $main = [MarketLensMT5Window]::TopWindows($ProcessId) |
    Where-Object { [MarketLensMT5Window]::ClassName($_) -clike 'MetaQuotes::MetaTrader*' } | Select-Object -First 1
  if ($null -eq $main) { throw 'MT5_OPTIONS_MAIN_WINDOW_MISSING' }

  foreach ($attempt in 1..10) {
    $open = @(Get-MT5Dialogs -ProcessId $ProcessId)
    if ($open.Count -eq 0) { break }
    foreach ($dialog in $open) { & $post $dialog 0x0111 2 0 }      # Cancel
    Start-Sleep -Milliseconds 500
  }
  if (@(Get-MT5Dialogs -ProcessId $ProcessId).Count -ne 0) { throw 'MT5_OPTIONS_BLOCKED_BY_DIALOG' }

  & $post $main 0x0111 $script:MT5OptionsCommand 0
  $options = $null
  foreach ($attempt in 1..40) {
    Start-Sleep -Milliseconds 150
    $options = Get-MT5Dialogs -ProcessId $ProcessId |
      Where-Object { Test-MT5OptionsDialog -Dialog $_ } | Select-Object -First 1
    if ($null -ne $options) { break }
  }
  if ($null -eq $options) { throw 'MT5_OPTIONS_DID_NOT_OPEN' }

  try {
    $tabs = [MarketLensMT5Window]::Children($options) |
      Where-Object { [MarketLensMT5Window]::ClassName($_) -ceq 'SysTabControl32' } | Select-Object -First 1
    $box = $null
    foreach ($page in 0..([MarketLensMT5Window]::Send($tabs, 0x1304, 0, 0) - 1)) {
      $null = [MarketLensMT5Window]::Send($options, 0x0465, $page, 0)   # PSM_SETCURSEL
      Start-Sleep -Milliseconds 200
      $box = Get-MT5Control -Dialog $options -Id $script:MT5AllowWebRequestBox
      if ($null -ne $box -and [MarketLensMT5Window]::IsWindowVisible($box)) { break }
      $box = $null
    }
    if ($null -eq $box) { throw 'MT5_OPTIONS_WEBREQUEST_PAGE_MISSING' }
    if ([MarketLensMT5Window]::Send($box, 0x00F0, 0, 0) -ne 1) {
      & $post $box 0x00F5 0 0
      Start-Sleep -Milliseconds 300
    }
    if ([MarketLensMT5Window]::Send($box, 0x00F0, 0, 0) -ne 1) { throw 'MT5_OPTIONS_WEBREQUEST_NOT_TICKED' }

    $list = Get-MT5Control -Dialog $options -Id $script:MT5WebRequestList
    if ($null -eq $list) { throw 'MT5_OPTIONS_WEBREQUEST_LIST_MISSING' }
    # The last row is the empty "add" row; a double-click opens its editor.
    $rows = [MarketLensMT5Window]::Send($list, 0x1004, 0, 0)
    $point = 40 -bor ((8 + 17 * [Math]::Max(0, $rows - 1)) -shl 16)
    foreach ($message in 0x0201, 0x0202, 0x0203, 0x0202) { & $post $list $message ([int]($message -ne 0x0202)) $point }
    $editor = $null
    foreach ($attempt in 1..20) {
      Start-Sleep -Milliseconds 100
      $editor = [MarketLensMT5Window]::Children($list) | Where-Object {
        [MarketLensMT5Window]::ClassName($_) -ceq 'Edit' -and [MarketLensMT5Window]::IsWindowVisible($_)
      } | Select-Object -First 1
      if ($null -ne $editor) { break }
    }
    if ($null -eq $editor) { throw 'MT5_OPTIONS_WEBREQUEST_EDITOR_MISSING' }
    [MarketLensMT5Window]::SetText($editor, $Url)
    if ([MarketLensMT5Window]::Text($editor) -cne $Url) { throw 'MT5_OPTIONS_WEBREQUEST_TEXT_REJECTED' }
    & $post $editor 0x0100 0x0D 0x1C0001     # Enter
    Start-Sleep -Milliseconds 500
    if ([MarketLensMT5Window]::Send($list, 0x1004, 0, 0) -le $rows) { throw 'MT5_OPTIONS_WEBREQUEST_ROW_NOT_ADDED' }
    & $post (Get-MT5Control -Dialog $options -Id 1) 0x00F5 0 0           # OK
    Start-Sleep -Milliseconds 800
  } catch {
    & $post $options 0x0111 2 0
    throw
  }
}
