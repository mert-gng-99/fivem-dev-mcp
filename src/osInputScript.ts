// The PowerShell helper that sends real keyboard and mouse input to the FiveM window. It runs as one persistent child
// of the MCP server and talks JSON lines on stdin/stdout (protocol: see osInput.ts).
//
// Safety rules enforced inside the script itself, whatever Node asks for:
// - the game window is found by process name ^FiveM_(b\d+_)?GTAProcess$ with a main window;
// - before EVERY key-down, click and character, GetForegroundWindow must be that window and its process id must match
//   (checked inside the same native call that sends the input);
// - only scancodes of the allowlist are sent; Alt (0x38), the Windows keys (0x5B, 0x5C), Apps (0x5D), F4 (0x3E), F12
//   (0x58) and Esc with Ctrl are refused;
// - a press made only of Shift or Ctrl (Sticky Keys) and Ctrl+Shift (keyboard layout switch) are refused;
// - a click is refused within 2 pixels of the client edge, its absolute coordinates are computed here from the screen
//   point, and every mouse event carries its own position and is only sent while the game window is in front and is
//   the top-level window under that point;
// - every pressed key gets its key-up in a finally block, even when focus moved meanwhile (a stuck key is worse);
// - SetForegroundWindow is only used on an explicit focus request and never with a synthetic Alt key. Node only asks
//   for that when allowOsInput is on and the call passed via "os" and bringToFront true.
// The helper is never started while allowOsInput is off.
import { KEY_TABLE } from './keys.js';

/** "scan:ext" pairs the script may send (the keys of KEY_TABLE that have a scancode). */
export const OS_ALLOWED: ReadonlyArray<{ scan: number; ext: boolean }> = Object.values(KEY_TABLE)
  .filter((d) => d.scan !== undefined)
  .map((d) => ({ scan: d.scan!, ext: d.extended === true }));

/** Scancodes that are never sent. */
export const OS_REFUSED_SCANS: readonly number[] = [0x38, 0x5b, 0x5c, 0x5d, 0x3e, 0x58];

const CSHARP = String.raw`
using System;
using System.Runtime.InteropServices;
public static class G {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential)] public struct PT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] public struct MI { public int dx, dy; public uint data, flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] public struct KI { public ushort vk, scan; public uint flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Explicit)] public struct U { [FieldOffset(0)] public MI mi; [FieldOffset(0)] public KI ki; }
  [StructLayout(LayoutKind.Sequential)] public struct IN { public uint type; public U u; }
  [DllImport("user32.dll")] static extern uint SendInput(uint n, IN[] a, int size);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref PT p);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool f);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int i);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(PT p);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint f);
  public static bool Fg(IntPtr h, uint pid) {
    IntPtr f = GetForegroundWindow();
    if (f != h) return false;
    uint p; GetWindowThreadProcessId(f, out p);
    return p == pid;
  }
  // The top-level window under a screen point is the game window.
  public static bool Under(IntPtr h, int x, int y) {
    PT p; p.X = x; p.Y = y;
    IntPtr w = WindowFromPoint(p);
    if (w == IntPtr.Zero) return false;
    return GetAncestor(w, 2) == h;
  }
  // A mouse event that carries its own absolute position (MOVE|ABSOLUTE|VIRTUALDESK plus the button flag), so it lands
  // at nx,ny wherever the cursor was. -2 = another window under the point (nothing sent).
  public static int MouseAt(IntPtr h, uint pid, int sx, int sy, int nx, int ny, uint button, bool check) {
    if (check && !Under(h, sx, sy)) return -2;
    return Mouse(h, pid, nx, ny, 0xC001u | button, check);
  }
  // -1 = not foreground (nothing sent), 0 = SendInput returned 0 (blocked), 1 = sent. check=false only for releases.
  static int Go(IntPtr h, uint pid, IN[] a, bool check) {
    if (check && !Fg(h, pid)) return -1;
    uint n = SendInput((uint)a.Length, a, Marshal.SizeOf(typeof(IN)));
    return n == (uint)a.Length ? 1 : 0;
  }
  public static int Key(IntPtr h, uint pid, ushort scan, bool ext, bool up, bool check) {
    IN[] a = new IN[1]; a[0].type = 1; a[0].u.ki.scan = scan;
    a[0].u.ki.flags = 8u | (ext ? 1u : 0u) | (up ? 2u : 0u);
    return Go(h, pid, a, check);
  }
  public static int Uni(IntPtr h, uint pid, char c, bool up, bool check) {
    IN[] a = new IN[1]; a[0].type = 1; a[0].u.ki.scan = (ushort)c;
    a[0].u.ki.flags = 4u | (up ? 2u : 0u);
    return Go(h, pid, a, check);
  }
  public static int Mouse(IntPtr h, uint pid, int x, int y, uint flags, bool check) {
    IN[] a = new IN[1]; a[0].type = 0; a[0].u.mi.dx = x; a[0].u.mi.dy = y; a[0].u.mi.flags = flags;
    return Go(h, pid, a, check);
  }
}
`;

function psScript(): string {
  const allowed = OS_ALLOWED.map((k) => `'${k.scan}:${k.ext ? 1 : 0}'`).join(',');
  const refused = OS_REFUSED_SCANS.join(',');
  return String.raw`$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'${CSHARP}'@
[void][G]::SetProcessDPIAware()
$allowed = @(${allowed})
$refusedScans = @(${refused})
function Send-Json($o) { [Console]::Out.WriteLine(($o | ConvertTo-Json -Compress -Depth 6)); [Console]::Out.Flush() }
function Get-Game {
  Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -match '^FiveM_(b\d+_)?GTAProcess$' -and $_.MainWindowHandle -ne 0 } | Select-Object -First 1
}
function Refuse($why) { @{ ok = $false; error = 'refused'; detail = $why } }
function Win-Info($p) {
  $h = [IntPtr]$p.MainWindowHandle
  $r = New-Object G+RECT; [void][G]::GetClientRect($h, [ref]$r)
  $pt = New-Object G+PT; [void][G]::ClientToScreen($h, [ref]$pt)
  $dpi = 96; try { $dpi = [int][G]::GetDpiForWindow($h) } catch { }
  @{ ok = $true; hwnd = [string]$p.MainWindowHandle; pid = [int]$p.Id
     client = @{ x = $pt.X; y = $pt.Y; w = $r.R; h = $r.B }
     foreground = [bool][G]::Fg($h, [uint32]$p.Id); minimized = [bool][G]::IsIconic($h); dpi = $dpi
     virtual = @{ x = [G]::GetSystemMetrics(76); y = [G]::GetSystemMetrics(77); w = [G]::GetSystemMetrics(78); h = [G]::GetSystemMetrics(79) } }
}
function Op-Window { $g = Get-Game; if (-not $g) { return @{ ok = $false; error = 'window_not_found' } }; Win-Info $g }
function Op-Focus($q) {
  if ($q.focus -ne $true) { return Refuse 'focus not requested' }
  $g = Get-Game; if (-not $g) { return @{ ok = $false; error = 'window_not_found' } }
  $h = [IntPtr]$g.MainWindowHandle; $gp = [uint32]$g.Id
  if (-not [G]::Fg($h, $gp)) {
    if ([G]::IsIconic($h)) { [void][G]::ShowWindow($h, 9) }
    $fg = [G]::GetForegroundWindow(); $fp = [uint32]0
    $ft = [G]::GetWindowThreadProcessId($fg, [ref]$fp); $me = [G]::GetCurrentThreadId()
    $att = $false
    if ($ft -ne 0 -and $ft -ne $me) { $att = [G]::AttachThreadInput($me, $ft, $true) }
    try { [void][G]::BringWindowToTop($h); [void][G]::SetForegroundWindow($h) } finally { if ($att) { [void][G]::AttachThreadInput($me, $ft, $false) } }
    Start-Sleep -Milliseconds 150
    if (-not [G]::Fg($h, $gp)) { return @{ ok = $false; error = 'focus_failed' } }
  }
  Win-Info $g
}
function Op-Key($q) {
  $g = Get-Game; if (-not $g) { return @{ ok = $false; error = 'window_not_found' } }
  $h = [IntPtr]$g.MainWindowHandle; $gp = [uint32]$g.Id
  $keys = @($q.keys)
  $hold = [Math]::Min([Math]::Max([int]$q.holdMs, 0), 2000)
  if ($keys.Count -lt 1 -or $keys.Count -gt 4) { return Refuse 'key count' }
  $ctrl = $false; $esc = $false
  foreach ($k in $keys) {
    $s = [int]$k.scan; $tag = [string]$s + ':' + [string][int][bool]$k.ext
    if ($refusedScans -contains $s -or -not ($allowed -contains $tag)) { return Refuse 'scancode not allowed' }
    if ($s -eq 0x1D) { $ctrl = $true }
    if ($s -eq 0x01) { $esc = $true }
  }
  if ($ctrl -and $esc) { return Refuse 'ctrl+esc' }
  $mods = @($keys | Where-Object { [int]$_.scan -eq 0x2A -or [int]$_.scan -eq 0x1D })
  if ($mods.Count -eq $keys.Count) { return Refuse 'modifier only' }
  if ($ctrl -and (@($keys | Where-Object { [int]$_.scan -eq 0x2A }).Count -gt 0)) { return Refuse 'ctrl+shift' }
  if (-not [G]::Fg($h, $gp)) { return @{ ok = $false; error = 'not_foreground' } }
  $pressed = New-Object System.Collections.ArrayList
  $stopped = $false; $err = $null; $sw = [Diagnostics.Stopwatch]::StartNew()
  Send-Json @{ event = 'down'; scans = @($keys | ForEach-Object { [int]$_.scan }) }
  try {
    foreach ($k in $keys) {
      $r = [G]::Key($h, $gp, [uint16]$k.scan, [bool]$k.ext, $false, $true)
      if ($r -ne 1) { if ($r -eq -1) { $err = 'not_foreground' } else { $err = 'send_failed' }; break }
      [void]$pressed.Add($k)
    }
    if (-not $err) {
      while ($sw.ElapsedMilliseconds -lt $hold) {
        Start-Sleep -Milliseconds ([int][Math]::Max(1, [Math]::Min(20, $hold - $sw.ElapsedMilliseconds)))
        if (-not [G]::Fg($h, $gp)) { $stopped = $true; break }
      }
    }
  } finally {
    for ($i = $pressed.Count - 1; $i -ge 0; $i--) { $k = $pressed[$i]; [void][G]::Key($h, $gp, [uint16]$k.scan, [bool]$k.ext, $true, $false) }
    Send-Json @{ event = 'up'; scans = @($keys | ForEach-Object { [int]$_.scan }) }
  }
  if ($err) { return @{ ok = $false; error = $err } }
  @{ ok = $true; heldMs = [int]$sw.ElapsedMilliseconds; stoppedEarly = $stopped }
}
function Op-Click($q) {
  $g = Get-Game; if (-not $g) { return @{ ok = $false; error = 'window_not_found' } }
  $h = [IntPtr]$g.MainWindowHandle; $gp = [uint32]$g.Id
  $w = Win-Info $g; $c = $w.client; $v = $w.virtual
  $sx = [int]$q.sx; $sy = [int]$q.sy
  if ($sx -lt ($c.x + 2) -or $sy -lt ($c.y + 2) -or $sx -gt ($c.x + $c.w - 3) -or $sy -gt ($c.y + $c.h - 3)) { return Refuse 'point outside the game window' }
  $nx = [int][Math]::Round(($sx - $v.x) * 65535.0 / [Math]::Max(1, $v.w - 1)); $ny = [int][Math]::Round(($sy - $v.y) * 65535.0 / [Math]::Max(1, $v.h - 1))
  if (-not [G]::Fg($h, $gp)) { return @{ ok = $false; error = 'not_foreground' } }
  $right = ($q.button -eq 'right')
  if ($right) { $dn = [uint32]8; $upf = [uint32]16 } else { $dn = [uint32]2; $upf = [uint32]4 }
  $times = 1; if ($q.double -eq $true) { $times = 2 }
  $r = [G]::MouseAt($h, $gp, $sx, $sy, $nx, $ny, [uint32]0, $true)
  if ($r -ne 1) { if ($r -eq -1) { return @{ ok = $false; error = 'not_foreground' } }; if ($r -eq -2) { return @{ ok = $false; error = 'point_not_game' } }; return @{ ok = $false; error = 'send_failed' } }
  Start-Sleep -Milliseconds 30
  $btn = $false; $err = $null
  try {
    for ($i = 0; $i -lt $times; $i++) {
      Send-Json @{ event = 'down'; scans = @(); button = [string]$q.button }
      $r = [G]::MouseAt($h, $gp, $sx, $sy, $nx, $ny, $dn, $true)
      if ($r -ne 1) { if ($r -eq -1) { $err = 'not_foreground' } elseif ($r -eq -2) { $err = 'point_not_game' } else { $err = 'send_failed' }; Send-Json @{ event = 'up'; scans = @() }; break }
      $btn = $true
      Start-Sleep -Milliseconds 40
      [void][G]::MouseAt($h, $gp, $sx, $sy, $nx, $ny, $upf, $false); $btn = $false
      Send-Json @{ event = 'up'; scans = @() }
      Start-Sleep -Milliseconds 40
    }
  } finally {
    if ($btn) { [void][G]::MouseAt($h, $gp, $sx, $sy, $nx, $ny, $upf, $false); Send-Json @{ event = 'up'; scans = @() } }
  }
  if ($err) { return @{ ok = $false; error = $err } }
  @{ ok = $true }
}
function Op-Text($q) {
  $g = Get-Game; if (-not $g) { return @{ ok = $false; error = 'window_not_found' } }
  $h = [IntPtr]$g.MainWindowHandle; $gp = [uint32]$g.Id
  $text = [string]$q.text
  if ($text.Length -lt 1 -or $text.Length -gt 200) { return Refuse 'text length' }
  foreach ($ch in $text.ToCharArray()) { $n = [int]$ch; if ($n -lt 32 -or ($n -ge 127 -and $n -le 159)) { return Refuse 'text has a control character' } }
  if (-not [G]::Fg($h, $gp)) { return @{ ok = $false; error = 'not_foreground' } }
  $typed = 0; $err = $null
  foreach ($ch in $text.ToCharArray()) {
    $r = [G]::Uni($h, $gp, $ch, $false, $true)
    if ($r -ne 1) { if ($r -eq -1) { $err = 'not_foreground' } else { $err = 'send_failed' }; break }
    [void][G]::Uni($h, $gp, $ch, $true, $false)
    $typed++
    Start-Sleep -Milliseconds 15
  }
  if ($err) { return @{ ok = $false; error = $err; typed = $typed } }
  @{ ok = $true; typed = $typed }
}
function Op-ReleaseAll($q) {
  foreach ($k in @($q.keys)) {
    $s = [int]$k.scan
    if ($s -ge 1 -and $s -le 127) { [void][G]::Key([IntPtr]::Zero, [uint32]0, [uint16]$s, [bool]$k.ext, $true, $false) }
  }
  if ($q.buttons -eq $true) { foreach ($f in @(4, 16)) { [void][G]::Mouse([IntPtr]::Zero, [uint32]0, 0, 0, [uint32]$f, $false) } }
  @{ ok = $true }
}
Send-Json @{ event = 'ready' }
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ($line.Trim() -eq '') { continue }
  $id = 0
  try {
    $q = $line | ConvertFrom-Json
    $id = $q.id
    switch ($q.op) {
      'window' { $r = Op-Window }
      'focus' { $r = Op-Focus $q }
      'key' { $r = Op-Key $q }
      'click' { $r = Op-Click $q }
      'text' { $r = Op-Text $q }
      'releaseAll' { $r = Op-ReleaseAll $q }
      default { $r = Refuse 'unknown op' }
    }
    $r['id'] = $id
    Send-Json $r
  } catch {
    $m = [string]$_.Exception.Message; if ($m.Length -gt 200) { $m = $m.Substring(0, 200) }
    Send-Json @{ id = $id; ok = $false; error = 'send_failed'; detail = $m }
  }
}
`;
}

let cached: string | undefined;

/** The script without indentation and blank lines: the encoded form must stay well under the 32767 character command line limit. */
export function osScriptSource(): string {
  return (cached ??= psScript()
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '')
    .join('\n'));
}

/** UTF-16LE base64, the form -EncodedCommand wants. */
export function encodedOsScript(): string {
  return Buffer.from(osScriptSource(), 'utf16le').toString('base64');
}
