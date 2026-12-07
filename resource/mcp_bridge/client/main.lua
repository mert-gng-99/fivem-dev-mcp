-- mcp_bridge client: runs exec/test requests sent by the bridge server and reports back.
-- Requests are only honoured when they arrive from the server (net events). A local TriggerEvent from another
-- resource has GetInvokingResource() ~= nil and is ignored, so no client script can run code through these handlers.

local U = McpUtil

local function reply(reqId, payload)
    TriggerServerEvent('mcp_bridge:result', reqId, payload)
end

local function report(kind, text, level, resource, state)
    TriggerServerEvent('mcp_bridge:clientEvent', {
        kind = kind,
        text = text,
        level = level,
        resource = resource,
        state = state,
    })
end

RegisterNetEvent('mcp_bridge:exec', function(reqId, code, timeoutMs)
    if GetInvokingResource() ~= nil then return end
    if type(reqId) ~= 'string' or type(code) ~= 'string' then return end
    -- The same time limit as on the server: a busy loop is stopped instead of freezing the game.
    U.runChunk(code, { timeoutMs = tonumber(timeoutMs) or 5000 }, function(payload)
        if not payload.ok then
            report('client_error', 'exec failed: ' .. tostring(payload.message), 'error', 'mcp_bridge')
        end
        reply(reqId, payload)
    end)
end)

RegisterNetEvent('mcp_bridge:test', function(reqId, resource)
    if GetInvokingResource() ~= nil then return end
    if type(reqId) ~= 'string' or type(resource) ~= 'string' then return end
    CreateThread(function()
        local results, reason = U.collectTests(resource)
        if results then
            reply(reqId, { ok = true, results = results })
        elseif reason == 'resource_not_started' then
            reply(reqId, { ok = false, error = 'resource_not_started' })
        elseif reason == 'no_tests' then
            reply(reqId, { ok = true, results = {} })
        else
            reply(reqId, { ok = false, error = 'lua_error', message = tostring(reason) })
        end
    end)
end)

local inputActive = false

local function callOk(fn, ...)
    local ok, a, b = pcall(fn, ...)
    if ok then return true, a, b end
    return false
end

RegisterNetEvent('mcp_bridge:input', function(reqId, spec)
    if GetInvokingResource() ~= nil then return end
    if type(reqId) ~= 'string' or type(spec) ~= 'table' then return end
    local clean = U.validateInputSpec(spec)
    if not clean then
        return reply(reqId, { ok = false, error = 'bad_request', message = 'invalid input spec' })
    end
    if inputActive then
        return reply(reqId, { ok = false, error = 'input_busy', message = 'an input request is already running' })
    end
    inputActive = true
    CreateThread(function()
        local startedAt = GetGameTimer()
        local out = { ok = true, kind = clean.kind, frames = 0 }
        local ranOk, runErr = pcall(function()
            local okN, nui = callOk(IsNuiFocused)
            -- IsNuiFocused returns the number 1 (not true) on some builds, so compare through U.nativeTrue.
            out.nuiFocused = okN and U.nativeTrue(nui) or false
            local okP, pause = callOk(IsPauseMenuActive)
            out.pauseMenu = okP and U.nativeTrue(pause) or false
            if clean.kind == 'probe' then
                local okS, w, h = callOk(GetActiveScreenResolution)
                if okS and tonumber(w) and tonumber(h) then out.screen = { w = w, h = h } end
            elseif clean.kind == 'control' then
                local endAt = GetGameTimer() + clean.holdMs
                local seen = {}
                for i, c in ipairs(clean.controls) do
                    seen[i] = { control = c, pressed = false, justPressed = false, disabledJustPressed = false, justReleased = false }
                end
                local frames = 0
                repeat
                    for _, c in ipairs(clean.controls) do SetControlNormal(0, c, 1.0) end
                    Wait(0)
                    frames = frames + 1
                    for i, c in ipairs(clean.controls) do
                        local r = seen[i]
                        if U.nativeTrue(IsControlPressed(0, c)) or U.nativeTrue(IsDisabledControlPressed(0, c)) then r.pressed = true end
                        if U.nativeTrue(IsControlJustPressed(0, c)) then r.justPressed = true end
                        if U.nativeTrue(IsDisabledControlJustPressed(0, c)) then r.disabledJustPressed = true end
                    end
                until GetGameTimer() >= endAt or frames >= 240
                Wait(0)
                for i, c in ipairs(clean.controls) do
                    if U.nativeTrue(IsControlJustReleased(0, c)) or U.nativeTrue(IsDisabledControlJustReleased(0, c)) then seen[i].justReleased = true end
                end
                out.frames = frames
                out.seen = seen
            else
                local name = clean.command
                local bare = (name:gsub('^%+', ''))
                local registered
                local okR, list = callOk(GetRegisteredCommands)
                if okR and type(list) == 'table' then
                    -- RegisterCommand('+x') and RegisterKeyMapping('+x') list the name with its '+'. Accept the exact
                    -- name and, for older builds that list it without the sign, the bare name.
                    registered = U.commandListed(list, name)
                    if name:sub(1, 1) == '+' then
                        out.releaseRegistered = U.commandListed(list, '-' .. bare)
                    end
                end
                out.registered = registered
                if registered == false then
                    out.ok = false
                    out.error = 'command_unknown'
                    out.message = 'command is not registered on the client'
                elseif name:sub(1, 1) == '+' then
                    -- The matching '-' command runs on every path, also after an error in the hold.
                    local holdOk, holdErr = pcall(function()
                        local started = pcall(ExecuteCommand, name)
                        local endAt = GetGameTimer() + clean.holdMs
                        local frames = 0
                        while started and GetGameTimer() < endAt and frames < 240 do
                            Wait(math.max(0, math.min(50, endAt - GetGameTimer())))
                            frames = frames + 1
                        end
                    end)
                    pcall(ExecuteCommand, '-' .. bare)
                    if not holdOk then error(holdErr, 0) end
                else
                    pcall(ExecuteCommand, name)
                end
            end
            if clean.kind ~= 'probe' and out.ok then
                -- SetNuiFocus takes effect a frame later: read the flag again after two frames.
                Wait(0)
                Wait(0)
                local okA, nuiA = callOk(IsNuiFocused)
                out.nuiFocusedAfter = okA and U.nativeTrue(nuiA) or false
            end
        end)
        if not ranOk then
            out.ok = false
            out.error = 'lua_error'
            out.message = tostring(runErr)
        end
        out.durationMs = math.max(0, GetGameTimer() - startedAt)
        inputActive = false
        reply(reqId, out)
    end)
end)

AddEventHandler('onClientResourceStart', function(name)
    report('resource', nil, 'info', name, 'start')
end)

AddEventHandler('onClientResourceStop', function(name)
    report('resource', nil, 'info', name, 'stop')
end)

-- Other client scripts can forward their own errors:
--   exports.mcp_bridge:reportError('something broke', 'my_resource')
exports('reportError', function(text, resource)
    report('client_error', tostring(text), 'error', resource and tostring(resource) or nil)
end)
