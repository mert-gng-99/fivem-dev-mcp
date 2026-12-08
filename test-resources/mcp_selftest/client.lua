-- Event names and print prefixes follow the folder name, so a renamed copy does not answer the original's events.
local RES = GetCurrentResourceName()
print('[' .. RES .. '] client script loaded')

MCPTest.register('has ped', function()
    MCPTest.truthy(PlayerPedId() ~= 0)
end, { side = 'client' })

-- 1. Raw control loop: a script that polls E every frame (Wait(0) is required).
-- While selftest_place runs, E confirms the placement and gives no reward (one key, one action).
local placeOwnsE = false
CreateThread(function()
    while true do
        Wait(0)
        if IsControlJustPressed(0, 38) and not placeOwnsE then
            print('[' .. RES .. '] MARK E pressed')
            TriggerServerEvent(RES .. ':ePressed')
        end
    end
end)

-- 2. A key mapping command. "+" runs on key down, "-" on key up.
RegisterCommand('+selftest_key', function() print('[' .. RES .. '] MARK keymap down') end, false)
RegisterCommand('-selftest_key', function() print('[' .. RES .. '] MARK keymap up') end, false)
RegisterKeyMapping('+selftest_key', 'MCP selftest key', 'keyboard', 'F7')

-- 3. A NUI page with a button and a text box.
local uiOpen = false

local function setUi(open)
    uiOpen = open
    SetNuiFocus(open, open)
    SendNUIMessage({ action = open and 'open' or 'close' })
    print('[' .. RES .. '] MARK ui ' .. (open and 'opened' or 'closed'))
end

RegisterCommand('selftest_ui', function() setUi(not uiOpen) end, false)

RegisterNUICallback('buttonClicked', function(_, cb)
    local trapCfg = json.decode(LoadResourceFile(RES, 'traps.json') or '{}') or {}
    if trapCfg.cliNui then error('TRAP error in the NUI button callback') end
    print('[' .. RES .. '] MARK nui button clicked')
    cb({ ok = true })
end)

RegisterNUICallback('textSubmitted', function(data, cb)
    local text = tostring(data and data.text)
    local codes = {}
    for _, cp in utf8.codes(text) do codes[#codes + 1] = ('%X'):format(cp) end
    print('[' .. RES .. '] MARK nui text=' .. text)
    print('[' .. RES .. '] MARK nui codepoints=' .. table.concat(codes, ' '))
    cb({ ok = true })
end)

RegisterNUICallback('claimReward', function(_, cb)
    print('[' .. RES .. '] MARK nui claim clicked')
    TriggerServerEvent(RES .. ':claim')
    cb({ ok = true })
end)

RegisterNUICallback('close', function(_, cb)
    setUi(false)
    cb({ ok = true })
end)

AddEventHandler('onResourceStop', function(name)
    if name == GetCurrentResourceName() and uiOpen then SetNuiFocus(false, false) end
end)

-- 4. The server answers an E press with this event.
RegisterNetEvent(RES .. ':reply', function(info)
    print('[' .. RES .. '] MARK client got reply ' .. tostring(info.label))
end)

-- 5. Reward / denial notifications from the server.
local function rewardText(info)
    return ('%s x%d +$%d'):format(info.item, info.count, info.cash)
end

MCPTest.register('reward text', function()
    MCPTest.eq(rewardText({ item = 'water_bottle', count = 1, cash = 50 }), 'water_bottle x1 +$50')
end, { side = 'client' })

RegisterNetEvent(RES .. ':reward', function(info)
    print('[' .. RES .. '] MARK reward received: ' .. rewardText(info))
    SendNUIMessage({ action = 'reward', text = 'Ödül alındı: ' .. rewardText(info) })
end)

RegisterNetEvent(RES .. ':denied', function(why)
    print('[' .. RES .. '] MARK reward denied: ' .. tostring(why))
    SendNUIMessage({ action = 'reward', text = 'Ödül verilmedi: ' .. tostring(why) })
end)

-- ---------------------------------------------------------------------------
-- 6. Target, menus and placement fixtures for the teleport, world, look_at and target tools.
--    Everything this block creates is deleted on stop and by selftest_cleanup. Nothing here gives money or items.
-- ---------------------------------------------------------------------------

local FIX = { ped = vector4(190.0, -935.0, 30.69, 140.0), bench = vector4(196.0, -931.0, 30.69, 90.0) } -- Legion Square
local made = {}   -- every entity this resource creates
local targetPed = nil
local benchObj = nil
local placing = nil

local function groundAt(x, y, z)
    RequestCollisionAtCoord(x, y, z)
    for _ = 1, 30 do
        local found, g = GetGroundZFor_3dCoord(x, y, z + 2.0, false)
        if found then return g end
        Wait(50)
    end
    return z
end

local function loadModel(name)
    local h = GetHashKey(name)
    RequestModel(h)
    local t = GetGameTimer() + 3000
    while not HasModelLoaded(h) and GetGameTimer() < t do Wait(10) end
    return HasModelLoaded(h) and h
end

local function wrapDeg(h)
    return (h % 360.0 + 360.0) % 360.0
end

MCPTest.register('place math', function()
    MCPTest.eq(wrapDeg(-15.0), 345.0)
    MCPTest.eq(wrapDeg(375.0), 15.0)
    MCPTest.eq(wrapDeg(90.0), 90.0)
end, { side = 'client' })

local function started(name) return GetResourceState(name) == 'started' end

RegisterNetEvent(RES .. ':targetTalk', function()
    print('[' .. RES .. '] MARK target talk picked')
end)

RegisterCommand('selftest_target_spawn', function()
    if targetPed and DoesEntityExist(targetPed) then
        print('[' .. RES .. '] MARK target ped already there')
        return
    end
    local h = loadModel('a_m_y_business_01')
    if not h then print('[' .. RES .. '] MARK target model failed'); return end
    local x, y = FIX.ped.x, FIX.ped.y
    local z = groundAt(x, y, FIX.ped.z)
    local ped = CreatePed(4, h, x, y, z, FIX.ped.w, false, true)
    SetModelAsNoLongerNeeded(h)
    FreezeEntityPosition(ped, true)
    SetEntityInvincible(ped, true)
    SetBlockingOfNonTemporaryEvents(ped, true)
    made[#made + 1] = ped
    targetPed = ped
    if started('ox_target') then
        exports.ox_target:addLocalEntity(ped, {
            { name = 'st_talk', label = 'Selftest talk', event = RES .. ':targetTalk' },
            { name = 'st_server', label = 'Selftest server', serverEvent = RES .. ':targetServer' },
        })
    elseif started('qb-target') then
        exports['qb-target']:AddTargetEntity(ped, {
            options = {
                { num = 1, type = 'client', event = RES .. ':targetTalk', icon = 'fas fa-comment', label = 'Selftest talk' },
                { num = 2, type = 'server', event = RES .. ':targetServer', icon = 'fas fa-server', label = 'Selftest server' },
            },
            distance = 2.5,
        })
    end
    local c = GetEntityCoords(ped)
    print(('[' .. RES .. '] MARK target ped at %.3f %.3f %.3f'):format(c.x, c.y, c.z))
end, false)

-- Menus. qb-menu: a main menu with a sub menu. ox_lib: a context menu with a sub menu, and a list menu.
RegisterNetEvent(RES .. ':menuPick', function(data)
    print('[' .. RES .. '] MARK menu pick ' .. tostring(data and data.which))
end)

local function mainMenu()
    exports['qb-menu']:openMenu({
        { header = 'Selftest menu', isMenuHeader = true },
        { header = 'Open sub menu', txt = 'goes deeper', params = { event = RES .. ':subMenu' } },
        { header = 'Main pick', params = { event = RES .. ':menuPick', args = { which = 'main' } } },
    })
end

RegisterNetEvent(RES .. ':mainMenu', mainMenu)

RegisterNetEvent(RES .. ':subMenu', function()
    exports['qb-menu']:openMenu({
        { header = 'Selftest sub menu', isMenuHeader = true },
        { header = 'Sub pick', params = { event = RES .. ':menuPick', args = { which = 'sub' } } },
        { header = 'Back', params = { event = RES .. ':mainMenu' } },
    })
end)

RegisterCommand('selftest_menu', function()
    if not started('qb-menu') then print('[' .. RES .. '] MARK menu qb-menu not started'); return end
    mainMenu()
end, false)

RegisterCommand('selftest_context', function()
    if not started('ox_lib') then print('[' .. RES .. '] MARK context ox_lib not started'); return end
    exports.ox_lib:registerContext({
        id = 'st_ctx',
        title = 'Selftest context',
        options = {
            { title = 'Context sub', menu = 'st_ctx_sub' },
            { title = 'Context pick', event = RES .. ':menuPick', args = { which = 'context' } },
        },
    })
    exports.ox_lib:registerContext({
        id = 'st_ctx_sub',
        title = 'Selftest context sub',
        menu = 'st_ctx',
        options = {
            { title = 'Context sub pick', event = RES .. ':menuPick', args = { which = 'context_sub' } },
        },
    })
    exports.ox_lib:showContext('st_ctx')
end, false)

RegisterCommand('selftest_listmenu', function()
    if not started('ox_lib') then print('[' .. RES .. '] MARK list ox_lib not started'); return end
    exports.ox_lib:registerMenu({
        id = 'st_list',
        title = 'Selftest list',
        options = { { label = 'List one' }, { label = 'List two' } },
    }, function(sel)
        print('[' .. RES .. '] MARK list pick ' .. tostring(sel))
    end)
    exports.ox_lib:showMenu('st_list')
end, false)

-- A fixed prop at a known place, to compare with world list. A second call moves the same bench.
RegisterCommand('selftest_fixedprop', function()
    local x, y = FIX.bench.x, FIX.bench.y
    local z = groundAt(x, y, FIX.bench.z)
    if benchObj and DoesEntityExist(benchObj) then
        SetEntityCoordsNoOffset(benchObj, x, y, z, false, false, false)
    else
        local h = loadModel('prop_bench_01a')
        if not h then print('[' .. RES .. '] MARK fixedprop model failed'); return end
        benchObj = CreateObjectNoOffset(h, x, y, z, false, false, false)
        SetModelAsNoLongerNeeded(h)
        made[#made + 1] = benchObj
    end
    SetEntityHeading(benchObj, FIX.bench.w)
    FreezeEntityPosition(benchObj, true)
    local c = GetEntityCoords(benchObj)
    print(('[' .. RES .. '] MARK fixedprop at %.3f %.3f %.3f %.3f'):format(c.x, c.y, c.z, GetEntityHeading(benchObj)))
end, false)

-- Placement mode: the preview follows the camera ray. LEFT and RIGHT turn it, E confirms, BACKSPACE cancels.
RegisterCommand('selftest_place', function()
    if placing then print('[' .. RES .. '] MARK place already running'); return end
    local h = loadModel('prop_roadcone02a')
    if not h then print('[' .. RES .. '] MARK place model failed'); return end
    local p = GetEntityCoords(PlayerPedId())
    -- Made below the player, so the new prop never pushes the player up before its collision is off.
    local obj = CreateObjectNoOffset(h, p.x, p.y, p.z - 10.0, false, false, false)
    SetModelAsNoLongerNeeded(h)
    SetEntityCollision(obj, false, false)
    SetEntityAlpha(obj, 180, false)
    placing = obj
    placeOwnsE = true
    made[#made + 1] = obj
    print('[' .. RES .. '] MARK place started')
    CreateThread(function()
        local heading = 0.0
        local deadline = GetGameTimer() + 60000
        while placing == obj and GetGameTimer() < deadline do
            Wait(0)
            local cam = GetGameplayCamCoord()
            local rot = GetGameplayCamRot(2)
            local rx, rz = math.rad(rot.x), math.rad(rot.z)
            local fx, fy, fz = -math.sin(rz) * math.cos(rx), math.cos(rz) * math.cos(rx), math.sin(rx)
            local ray = StartExpensiveSynchronousShapeTestLosProbe(cam.x, cam.y, cam.z, cam.x + fx * 20.0, cam.y + fy * 20.0, cam.z + fz * 20.0, 1 | 16, obj, 4)
            local _, hit, coords = GetShapeTestResult(ray)
            if hit == 1 then
                SetEntityCoordsNoOffset(obj, coords.x, coords.y, coords.z, false, false, false)
                PlaceObjectOnGroundProperly(obj)
            end
            -- Like most placement scripts: the arrow controls are disabled for the game and read as disabled controls,
            -- so a phone or HUD script that disables them too does not break the turn.
            DisableControlAction(0, 174, true)
            DisableControlAction(0, 175, true)
            if IsDisabledControlJustPressed(0, 174) then heading = wrapDeg(heading - 15.0) end
            if IsDisabledControlJustPressed(0, 175) then heading = wrapDeg(heading + 15.0) end
            SetEntityHeading(obj, heading)
            if IsControlJustPressed(0, 38) then
                ResetEntityAlpha(obj)
                SetEntityCollision(obj, true, true)
                FreezeEntityPosition(obj, true)
                local c = GetEntityCoords(obj)
                print(('[' .. RES .. '] MARK place confirmed %.3f %.3f %.3f %.3f'):format(c.x, c.y, c.z, GetEntityHeading(obj)))
                placing = nil
            elseif IsControlJustPressed(0, 177) then
                DeleteEntity(obj)
                print('[' .. RES .. '] MARK place cancelled')
                placing = nil
            end
        end
        if placing == obj then
            DeleteEntity(obj)
            placing = nil
            print('[' .. RES .. '] MARK place timed out')
        end
        -- One more frame, so the E loop does not see the confirming press as a fresh one.
        Wait(0)
        placeOwnsE = false
    end)
end, false)

local function cleanup()
    if targetPed then
        pcall(function()
            if started('ox_target') then exports.ox_target:removeLocalEntity(targetPed)
            elseif started('qb-target') then exports['qb-target']:RemoveTargetEntity(targetPed) end
        end)
    end
    placing = nil
    local n = 0
    for _, e in ipairs(made) do
        if DoesEntityExist(e) then
            SetEntityAsMissionEntity(e, true, true)
            DeleteEntity(e)
            n = n + 1
        end
    end
    made = {}
    targetPed, benchObj = nil, nil
    print('[' .. RES .. '] MARK cleanup ' .. n)
end

RegisterCommand('selftest_cleanup', cleanup, false)

AddEventHandler('onResourceStop', function(name)
    if name == GetCurrentResourceName() then cleanup() end
end)
