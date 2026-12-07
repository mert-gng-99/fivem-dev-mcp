-- Switchable failure traps for testing the restart verdicts. All off by default.
-- Edit traps.json between restarts. Nothing here touches money, items or the player.
local cfg = json.decode(LoadResourceFile(GetCurrentResourceName(), 'traps.json') or '{}') or {}

if cfg.warn3 then
    for i = 1, 3 do print('^3[mcp_selftest] TRAP warning ' .. i) end
end

if cfg.noNewline then
    Citizen.Trace('[mcp_selftest] TRAP no trailing newline')
end

-- Bounded busy wait on the start, blocks the server thread for that long. Keep it at 12000 or less.
if tonumber(cfg.slowMs) and cfg.slowMs > 0 then
    local t = GetGameTimer() + math.min(cfg.slowMs, 12000)
    while GetGameTimer() < t do end
end

-- Top-level Wait: the rest of this file waits, the start itself is not delayed.
if tonumber(cfg.waitMs) and cfg.waitMs > 0 then Wait(math.min(cfg.waitMs, 12000)) end

if cfg.thread3 then
    CreateThread(function() Wait(3000); error('TRAP thread error after 3 s') end)
end
if cfg.thread8 then
    CreateThread(function() Wait(8000); error('TRAP thread error after 8 s') end)
end
if cfg.stopErr then
    AddEventHandler('onResourceStop', function(name)
        if name == GetCurrentResourceName() then error('TRAP error in onResourceStop of the old instance') end
    end)
end
if cfg.topError then
    error('TRAP top-level script error')
end

-- A bounded burst of log lines to overflow the bridge event ring (5000). Capped at 9000.
if tonumber(cfg.floodN) and cfg.floodN > 0 then
    for i = 1, math.min(cfg.floodN, 9000) do print('[mcp_selftest] TRAP flood ' .. i) end
end

-- A colored warning that ends without a newline, so the log file joins it with the next line.
if cfg.warnNoNl then
    Citizen.Trace('^3[mcp_selftest] TRAP warning without a trailing newline')
end
