-- Switchable client failure traps. All off by default, edited through traps.json (client sees it with LoadResourceFile).
local cfg = json.decode(LoadResourceFile(GetCurrentResourceName(), 'traps.json') or '{}') or {}

-- A key press handler that errors while cliKey is set. F6 maps to +selftest_trapkey.
RegisterCommand('+selftest_trapkey', function()
    if cfg.cliKey then error('TRAP client error in a key press handler') end
    if cfg.cliKeyLate then SetTimeout(1500, function() error('TRAP client error 1.5 s after a key press') end) end
    print('[mcp_selftest] MARK trapkey down (armed=false)')
end, false)
RegisterCommand('-selftest_trapkey', function() end, false)
RegisterKeyMapping('+selftest_trapkey', 'MCP selftest trap key', 'keyboard', 'F6')

if cfg.cliWarn then print('^3[mcp_selftest] TRAP client warning') end

if cfg.cliThread3 then
    CreateThread(function() Wait(3000); error('TRAP client thread error after 3 s') end)
end
if cfg.cliThread8 then
    CreateThread(function() Wait(8000); error('TRAP client thread error after 8 s') end)
end
if cfg.cliTop then
    error('TRAP client top-level script error')
end
