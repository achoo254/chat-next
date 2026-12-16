/**
 * The PowerShell that starts a supervisor loop (`wscript.exe <vbs>`) on
 * Windows, detached from the terminal that asked for it.
 *
 * Normally through WMI (Win32_Process.Create), so the loop's parent is the
 * WMI service and a closing terminal does not take it along. WMI starts it in
 * the caller's logon session, though: a command run over SSH lands it in
 * session 0, where the agent cannot show anything on the desktop, its
 * shortcut is refused, and a terminal process left running in the owner's
 * desktop session cannot open it to check who it is. So from session 0, while
 * the same user has a desktop session (an explorer.exe of theirs), the loop is
 * started through a one-off scheduled task that runs only in that interactive
 * session (no password, no admin), then the task is removed. Without such a
 * session, or when the task does not run, WMI as before.
 */

/** Task Scheduler's "has not run yet" result. */
const TASK_NOT_RUN = 267011;
/** Its "is running" result: wscript is starting the loop in the desktop session, which counts as started. */
const TASK_RUNNING = 267009;

/** A PowerShell single-quoted literal. */
function psQuote(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

/** The `-Command` script that starts `wscript.exe "<vbs>"` detached, in the owner's desktop session when it has to. */
export function detachedLaunchScript(vbs: string): string {
  const line = psQuote(`wscript.exe "${vbs}"`);
  const arg = psQuote(`"${vbs}"`);
  return [
    "$ErrorActionPreference = 'Stop'",
    "$desk = $null",
    "if ([Diagnostics.Process]::GetCurrentProcess().SessionId -eq 0) {",
    "  $me = $env:USERNAME",
    "  try {",
    "    $desk = Get-CimInstance Win32_Process -Filter \"Name='explorer.exe'\" | Where-Object { $_.SessionId -gt 0 -and ($o = Invoke-CimMethod -InputObject $_ -MethodName GetOwner).User -eq $me -and $o.Domain -eq $env:USERDOMAIN } | Select-Object -First 1",
    "  } catch {",
    "  }",
    "  if ($desk) {",
    "    $name = 'tunelo-start-' + [guid]::NewGuid().ToString('N')",
    "    try {",
    `      $a = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument ${arg}`,
    "      $p = New-ScheduledTaskPrincipal -UserId \"$env:USERDOMAIN\\$me\" -LogonType Interactive",
    "      $s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries",
    "      Register-ScheduledTask -TaskName $name -Action $a -Principal $p -Settings $s -Force | Out-Null",
    "      Start-ScheduledTask -TaskName $name",
    `      $r = ${TASK_NOT_RUN}`,
    "      for ($i = 0; $i -lt 100; $i++) {",
    "        Start-Sleep -Milliseconds 100",
    "        $r = (Get-ScheduledTaskInfo -TaskName $name).LastTaskResult",
    `        if ($r -ne ${TASK_NOT_RUN}) { break }`,
    "      }",
    `      if ($r -eq 0 -or $r -eq ${TASK_RUNNING}) { exit 0 }`,
    "    } catch {",
    "    } finally {",
    "      Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction SilentlyContinue",
    "    }",
    "  }",
    "}",
    `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${line} }`,
    "exit $r.ReturnValue",
  ].join("\n");
}
