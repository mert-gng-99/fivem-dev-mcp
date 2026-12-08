-- mcp_bridge client: /world requests (teleport, waypoint, camera aim, entity list, test spawns, target key hold).
-- Requests are only honoured when they arrive from the server (net event). A local TriggerEvent from another
-- resource has GetInvokingResource() ~= nil and is ignored. Every spec is validated again here, no code or free text
-- travels to this file. The only console commands run here are built from numbers (tp, tpm) or come from a fixed
-- allow list (+playerTarget, playerTarget, +ox_target and their release parts).

local U = McpUtil
local L = U.WORLD_LIMITS

local function reply(reqId, body)
    TriggerServerEvent('mcp_bridge:result', reqId, body)
end

-- Calls a native that may throw or be missing on this build. Returns its first values, or nil.
local function try(fn, ...)
    local ok, a, b, c = pcall(fn, ...)
    if ok then return a, b, c end
    return nil
end

local function nt(v) return U.nativeTrue(v) end

-- Signed 32-bit hash, the same form GetEntityModel returns.
local function sgn(h)
    h = math.tointeger(h) or 0
    h = h & 0xFFFFFFFF
    if h >= 0x80000000 then h = h - 0x100000000 end
    return h
end

local function hashOf(model)
    if type(model) == 'string' then return sgn(GetHashKey(model)) end
    return sgn(model)
end

local function vec(v) return { x = v.x, y = v.y, z = v.z } end

local function dist3(a, b)
    local dx, dy, dz = a.x - b.x, a.y - b.y, a.z - b.z
    return math.sqrt(dx * dx + dy * dy + dz * dz)
end

local function dist2(a, x, y)
    local dx, dy = a.x - x, a.y - y
    return math.sqrt(dx * dx + dy * dy)
end

local function wrap180(a) return (a + 180.0) % 360.0 - 180.0 end

local worldActive = false
local spawned = {}      -- spawnId -> { handle, kind, model, hash }
local nextSpawn = 0     -- spawns since this resource started
local names = {}        -- hash -> model name seen in requests
local hold = nil        -- the running target key hold: { id, command, release, released, done }

local function fail(out, code, message)
    out.ok = false
    out.error = code
    out.message = message
end

-- The stored handle of a spawn, or nil. A handle is only trusted as long as it points at the entity this file made:
-- the same entity type, the same model and, for a networked spawn, the same network id. When the entity went away and
-- the game gave the handle slot to another entity, the check fails and the entry is dropped without touching it.
local function liveHandle(id)
    local s = spawned[id]
    if not s then return nil end
    local e = s.handle
    local same = nt(DoesEntityExist(e))
        and try(GetEntityType, e) == s.etype
        and sgn(try(GetEntityModel, e) or 0) == s.hash
    if same and s.netId then same = try(NetworkGetNetworkIdFromEntity, e) == s.netId end
    if not same then
        spawned[id] = nil
        return nil
    end
    return e
end

local function aliveCount()
    local n = 0
    local ids = {}
    for id in pairs(spawned) do ids[#ids + 1] = id end
    for _, id in ipairs(ids) do
        if liveHandle(id) then n = n + 1 end
    end
    return n
end

local function spawnIdOf(handle)
    for id, s in pairs(spawned) do
        if s.handle == handle then
            if liveHandle(id) == handle then return id end
            return nil
        end
    end
    return nil
end

-- The only place an entity is deleted. It only knows entities this file spawned, checked with liveHandle.
-- Returns 'deleted', 'gone' (no longer the entity this file made, nothing was touched) or 'failed'.
local function deleteSpawned(id)
    if not spawned[id] then return 'failed' end
    local e = liveHandle(id)
    if not e then return 'gone' end
    SetEntityAsMissionEntity(e, true, true)
    DeleteEntity(e)
    if nt(DoesEntityExist(e)) then return 'failed' end
    spawned[id] = nil
    return 'deleted'
end

-- ---------------------------------------------------------------------------
-- Entities
-- ---------------------------------------------------------------------------

local POOLS = { object = 'CObject', ped = 'CPed', vehicle = 'CVehicle' }
local SCAN_CAP = 5000

local function describe(e, kind, center)
    local c = GetEntityCoords(e)
    local h = sgn(GetEntityModel(e))
    local row = {
        type = kind,
        hash = h,
        hashHex = ('0x%08X'):format(h & 0xFFFFFFFF),
        coords = vec(c),
        heading = GetEntityHeading(e),
        distance = dist3(c, center),
    }
    if names[h] then row.model = names[h] end
    if nt(try(NetworkGetEntityIsNetworked, e)) then row.netId = try(NetworkGetNetworkIdFromEntity, e) end
    local script = try(GetEntityScript, e)
    if type(script) == 'string' and script ~= '' then row.script = script end
    row.mission = nt(try(IsEntityAMissionEntity, e))
    row.frozen = nt(try(IsEntityPositionFrozen, e))
    row.attached = nt(try(IsEntityAttached, e))
    row.visible = nt(try(IsEntityVisible, e))
    row.spawnId = spawnIdOf(e)
    return row
end

-- Entities of the wanted pools within radius of center, nearest first. hashSet: signed hash -> true, or nil for all.
local function scan(center, radius, types, hashSet, includePlayers)
    local own = PlayerPedId()
    local found = {}
    for _, t in ipairs(types) do
        local pool = try(GetGamePool, POOLS[t]) or {}
        local n = math.min(#pool, SCAN_CAP)
        for i = 1, n do
            if i % 500 == 0 then Wait(0) end
            local e = pool[i]
            local skip = e == own
            if not skip and t == 'ped' and not includePlayers and nt(try(IsPedAPlayer, e)) then skip = true end
            if not skip then
                local c = GetEntityCoords(e)
                local d = dist3(c, center)
                if d <= radius and (not hashSet or hashSet[sgn(GetEntityModel(e))]) then
                    found[#found + 1] = { e = e, type = t, d = d }
                end
            end
        end
    end
    table.sort(found, function(a, b) return a.d < b.d end)
    return found
end

-- ---------------------------------------------------------------------------
-- Camera
-- ---------------------------------------------------------------------------

-- The point to aim at, and the entity when the aim names one. nil + 'not_found' when it cannot be found.
local function resolveAim(aim, offsetZ)
    if aim.x ~= nil then return vector3(aim.x, aim.y, aim.z), nil end
    local e
    if aim.netId then
        if nt(try(NetworkDoesNetworkIdExist, aim.netId)) then e = try(NetToEnt, aim.netId) end
    elseif aim.spawnId then
        e = liveHandle(aim.spawnId)
    else
        local h = hashOf(aim.model)
        if type(aim.model) == 'string' then names[h] = aim.model end
        local found = scan(GetEntityCoords(PlayerPedId()), aim.radius, { 'object', 'ped', 'vehicle' }, { [h] = true }, false)
        e = found[1] and found[1].e
    end
    if not e or e == 0 or not nt(DoesEntityExist(e)) then return nil, 'not_found' end
    local mn, mx = GetModelDimensions(GetEntityModel(e))
    local p = GetOffsetFromEntityInWorldCoords(e, (mn.x + mx.x) / 2, (mn.y + mx.y) / 2, (mn.z + mx.z) / 2)
    return vector3(p.x, p.y, p.z + (offsetZ or 0.0)), e
end

local function camErrors(point)
    local cam = GetFinalRenderedCamCoord()
    local rot = GetFinalRenderedCamRot(2)
    local dx, dy, dz = point.x - cam.x, point.y - cam.y, point.z - cam.z
    local wantYaw = math.deg(math.atan(-dx, dy))
    local wantPitch = math.deg(math.atan(dz, math.sqrt(dx * dx + dy * dy)))
    return wrap180(wantYaw - rot.z), wantPitch - rot.x, cam, rot
end

-- The same ray qb-target casts: from the rendered camera through the screen centre, ignoring the player ped.
local function camRay(cam, rot, len)
    local rx, rz = math.rad(rot.x), math.rad(rot.z)
    local fx, fy, fz = -math.sin(rz) * math.cos(rx), math.cos(rz) * math.cos(rx), math.sin(rx)
    local handle = StartShapeTestLosProbe(cam.x, cam.y, cam.z, cam.x + fx * len, cam.y + fy * len, cam.z + fz * len, -1, PlayerPedId(), 4)
    local status, hit, endCoords, _, ent = 1, nil, nil, nil, nil
    for _ = 1, 30 do
        status, hit, endCoords, _, ent = GetShapeTestResult(handle)
        if status ~= 1 then break end
        Wait(0)
    end
    if status ~= 2 then return nil end
    return nt(hit), endCoords, ent
end

-- Set and read back relative pitch differ by a fixed offset that depends on the camera (live test: set 0, read -9,
-- set 10, read 1). A loop that adds the error to the read back value therefore never gets closer. The next pitch is
-- built on the last value this file set instead, and the measured error closes the gap in two or three frames.
local pitchCmd = nil

local function nudgeCamera(ey, ep, fresh)
    if fresh or not pitchCmd then pitchCmd = GetGameplayCamRelativePitch() end
    pitchCmd = math.max(-89.0, math.min(89.0, pitchCmd + ep))
    SetGameplayCamRelativeHeading(wrap180(GetGameplayCamRelativeHeading() + ey))
    SetGameplayCamRelativePitch(pitchCmd, 1.0)
end

-- Turns the gameplay camera toward the point (45 frames at most), then checks it with the ray.
local function aimCamera(point, entity, turnPed, rayLength)
    local ped = PlayerPedId()
    local before = { relHeading = GetGameplayCamRelativeHeading(), relPitch = GetGameplayCamRelativePitch() }
    if turnPed then
        local pc = GetEntityCoords(ped)
        SetEntityHeading(ped, math.deg(math.atan(-(point.x - pc.x), point.y - pc.y)) % 360.0)
    end
    local ey, ep, cam, rot
    for i = 1, 45 do
        ey, ep, cam, rot = camErrors(point)
        if math.abs(ey) < 0.75 and math.abs(ep) < 0.75 then break end
        nudgeCamera(ey, ep, i == 1)
        Wait(0)
    end
    ey, ep, cam, rot = camErrors(point)
    local aim = {
        point = vec(point), cam = vec(cam), yawError = ey, pitchError = ep,
        aimed = math.abs(ey) < 1.5 and math.abs(ep) < 1.5, before = before, hit = false,
    }
    local hit, endCoords, ent = camRay(cam, rot, rayLength or 20.0)
    if hit then
        aim.hit = true
        aim.endCoords = vec(endCoords)
        aim.hitDistance = dist3(cam, endCoords)
        if ent and ent ~= 0 and nt(DoesEntityExist(ent)) then
            local t = GetEntityType(ent)
            aim.hitType = t == 1 and 'ped' or t == 2 and 'vehicle' or t == 3 and 'object' or 'none'
            -- A map or building handle passes DoesEntityExist with type 0 and GetEntityModel throws on it.
            local model = t ~= 0 and try(GetEntityModel, ent) or nil
            if type(model) == 'number' then aim.hitHash = sgn(model) end
            if nt(try(NetworkGetEntityIsNetworked, ent)) then aim.hitNetId = try(NetworkGetNetworkIdFromEntity, ent) end
            aim.hitSpawnId = spawnIdOf(ent)
            if entity then aim.hitIsTarget = ent == entity end
            if aim.hitIsTarget then aim.aimed = true end
        end
    end
    aim.pedDistance = dist3(GetEntityCoords(PlayerPedId()), point)
    return aim
end

-- ---------------------------------------------------------------------------
-- Handlers. Each gets the validated spec and the reply table, and may set an error with fail().
-- ---------------------------------------------------------------------------

local HANDLERS = {}

HANDLERS.probe = function() end

HANDLERS.waypoint = function(spec, out)
    local function read()
        local blip = GetFirstBlipInfoId(8)
        if nt(DoesBlipExist(blip)) then
            local c = GetBlipInfoIdCoord(blip)
            return { exists = true, x = c.x, y = c.y }
        end
        return { exists = false }
    end
    if spec.op == 'set' then
        SetNewWaypoint(spec.x, spec.y)
        Wait(100)
    elseif spec.op == 'clear' then
        SetWaypointOff()
        Wait(100)
    end
    out.waypoint = read()
end

-- Moves the player with natives. Returns groundFound (or nil without a ground lookup), the final z, and whether the
-- vehicle moved along.
local function nativeMove(x, y, z, heading, ground, keep, from, budgetEnd)
    local ped = PlayerPedId()
    local veh = GetVehiclePedIsIn(ped, false)
    local driving = keep and veh ~= 0 and GetPedInVehicleSeat(veh, -1) == ped
    local ent = driving and veh or ped
    local function place(px, py, pz)
        if driving then
            SetEntityCoords(ent, px, py, pz, false, false, false, false)
        elseif keep then
            SetPedCoordsKeepVehicle(ped, px, py, pz)
        else
            SetEntityCoords(ped, px, py, pz, false, false, false, false)
        end
    end
    local found, finalZ = nil, z
    FreezeEntityPosition(ent, true)
    local okRun, err = pcall(function()
        local zProbe = z or 100.0
        RequestCollisionAtCoord(x, y, zProbe)
        NewLoadSceneStart(x, y, zProbe, x, y, zProbe, 50.0, 0)
        local t = GetGameTimer() + 1500
        while not nt(IsNewLoadSceneLoaded()) and GetGameTimer() < t do Wait(10) end
        NewLoadSceneStop()
        if not ground then
            place(x, y, z)
            local t2 = GetGameTimer() + 2000
            while not nt(HasCollisionLoadedAroundEntity(ent)) and GetGameTimer() < t2 do Wait(10) end
        else
            found = false
            for i = 0, 39 do
                -- The whole teleport stays inside its budget, well below the server timeout.
                if GetGameTimer() > budgetEnd then break end
                local zp = 950.0 - 25.0 * i
                place(x, y, zp)
                RequestCollisionAtCoord(x, y, zp)
                local t3 = GetGameTimer() + 300
                while not nt(HasCollisionLoadedAroundEntity(ent)) and GetGameTimer() < t3 do Wait(10) end
                local okG, gz = GetGroundZFor_3dCoord(x, y, zp, false)
                if nt(okG) and gz then
                    found = true
                    finalZ = gz
                    break
                end
            end
            if found then
                place(x, y, finalZ)
                if driving then SetVehicleOnGroundProperly(ent) end
            else
                place(from.x, from.y, from.z)
            end
        end
        if heading and (found ~= false) then SetEntityHeading(ent, heading) end
    end)
    FreezeEntityPosition(ent, false)
    Wait(0)
    Wait(0)
    if not okRun then error(err, 0) end
    return found, finalZ, driving
end

-- Longest time a teleport may take on the client. The server waits WORLD_TIMEOUT.teleport (30 s), so the reply
-- always arrives before the server gives up: command wait 8 s at most, then the native move until this budget ends.
local TELEPORT_BUDGET_MS = 24000

-- Waits until the moved entity has stopped, instead of a fixed half second. It ends once at least SETTLE_MIN_MS have
-- passed, the collision around the entity is loaded, the entity is not in the air and its position has not changed by
-- more than 5 cm for SETTLE_QUIET_MS. A fall, a push out of a building or a script that keeps moving the player holds
-- it up to SETTLE_MAX_MS, which is the old fixed wait.
local SETTLE_MIN_MS, SETTLE_QUIET_MS, SETTLE_MAX_MS = 300, 200, 500
local function waitSettled()
    local t0 = GetGameTimer()
    local veh = GetVehiclePedIsIn(PlayerPedId(), false)
    local ent = veh ~= 0 and veh or PlayerPedId()
    local last = GetEntityCoords(ent)
    local movedAt = t0
    while true do
        Wait(0)
        local now = GetGameTimer()
        local cur = GetEntityCoords(ent)
        if dist3(cur, last) > 0.05 then
            last = cur
            movedAt = now
        end
        local elapsed = now - t0
        if elapsed >= SETTLE_MAX_MS then return end
        if elapsed >= SETTLE_MIN_MS and now - movedAt >= SETTLE_QUIET_MS
            and nt(HasCollisionLoadedAroundEntity(ent)) and not nt(IsEntityInAir(ent)) then
            return
        end
    end
end

HANDLERS.teleport = function(spec, out)
    local budgetEnd = GetGameTimer() + TELEPORT_BUDGET_MS
    local ped = PlayerPedId()
    local from = GetEntityCoords(ped)
    local isWp = spec.mode == 'waypoint'
    local gx, gy, gz = spec.x, spec.y, spec.z
    if isWp then
        local blip = GetFirstBlipInfoId(8)
        if not nt(DoesBlipExist(blip)) then return fail(out, 'no_waypoint', 'no waypoint is set on the map') end
        local c = GetBlipInfoIdCoord(blip)
        gx, gy, gz = c.x, c.y, nil
    end
    local function reached()
        local p = GetEntityCoords(PlayerPedId())
        if isWp then return dist2(p, gx, gy) < 3.0 and not nt(IsScreenFadedOut()) end
        return dist3(p, { x = gx, y = gy, z = gz }) < 2.0
    end

    local method = spec.method or 'native'
    local fallbackFrom
    if method == 'command' then
        local text = 'tpm'
        if not isWp then
            text = ('tp %.3f %.3f %.3f'):format(gx, gy, gz)
            if spec.heading then text = text .. (' %.2f'):format(spec.heading) end
        end
        pcall(ExecuteCommand, text)
        local deadline = GetGameTimer() + (isWp and 8000 or 5000)
        local arrived = false
        while GetGameTimer() < deadline and not arrived do
            -- Every frame: the position is the signal, a fixed 100 ms step only added to the wait.
            Wait(0)
            arrived = reached()
        end
        if not arrived then
            fallbackFrom = 'command'
            method = 'native'
        end
    end

    local found, finalZ, kept
    if method == 'native' then
        local ground = spec.ground or gz == nil
        found, finalZ, kept = nativeMove(gx, gy, gz, spec.heading, ground, spec.keepVehicle ~= false, from, budgetEnd)
        if found == false then
            return fail(out, 'not_found', 'no ground found at that x,y: the player was put back')
        end
    end

    local ped2 = PlayerPedId()
    local to = GetEntityCoords(ped2)
    local goalZ = finalZ or gz or to.z
    local distance = isWp and dist2(to, gx, gy) or dist3(to, { x = gx, y = gy, z = goalZ })
    -- Read again after half a second: a point inside a building or under a surface makes the game push the ped out
    -- (live test: 11 to 30 m up), and a script may move the player right after the teleport.
    waitSettled()
    -- A z below the ground (or with no collision under it) lets the ped fall through the map. Live: "arrived" with
    -- distance 0.98 while z went 28, 9, -21, -63. Still going down fast after half a second: watch up to 1.5 s, and a
    -- drop of more than 6 m is a fall (a legitimate drop of 2 m lands within 0.7 s). Then put the player back.
    local falling = false
    do
        local veh2 = GetVehiclePedIsIn(PlayerPedId(), false)
        local ent2 = veh2 ~= 0 and veh2 or PlayerPedId()
        local v = GetEntityVelocity(ent2)
        local t4 = GetGameTimer() + 1000
        while v and v.z < -3.0 and GetGameTimer() < t4 do
            Wait(100)
            if to.z - GetEntityCoords(ent2).z > 6.0 then
                falling = true
                break
            end
            v = GetEntityVelocity(ent2)
        end
        if not falling and to.z - GetEntityCoords(ent2).z > 6.0 then falling = true end
        if falling then
            FreezeEntityPosition(ent2, true)
            SetEntityVelocity(ent2, 0.0, 0.0, 0.0)
            SetEntityCoords(ent2, from.x, from.y, from.z, false, false, false, false)
            RequestCollisionAtCoord(from.x, from.y, from.z)
            local t5 = GetGameTimer() + 2000
            while not nt(HasCollisionLoadedAroundEntity(ent2)) and GetGameTimer() < t5 do Wait(10) end
            FreezeEntityPosition(ent2, false)
            Wait(0)
        end
    end
    local settled = GetEntityCoords(PlayerPedId())
    local drift = isWp and dist2(settled, to.x, to.y) or dist3(settled, to)
    out.teleport = {
        method = method,
        fallbackFrom = fallbackFrom,
        from = vec(from),
        goal = { x = gx, y = gy, z = goalZ },
        to = vec(to),
        heading = GetEntityHeading(ped2),
        distance = distance,
        settled = vec(settled),
        drift = drift,
        arrived = not falling and distance < (isWp and 3.0 or 2.0) and drift < 2.0,
        falling = falling or nil,
        groundFound = found,
        inVehicle = GetVehiclePedIsIn(ped2, false) ~= 0,
        keptVehicle = kept == true,
    }
end

HANDLERS.look = function(spec, out)
    local point, entity = resolveAim(spec.aim, spec.offsetZ)
    if not point then return fail(out, 'not_found', 'the entity to look at was not found') end
    out.aim = aimCamera(point, entity, spec.turnPed, spec.rayLength)
end

HANDLERS.list = function(spec, out)
    local center = spec.x ~= nil and vector3(spec.x, spec.y, spec.z) or GetEntityCoords(PlayerPedId())
    local set
    if spec.models then
        set = {}
        for _, m in ipairs(spec.models) do
            local h = hashOf(m)
            set[h] = true
            if type(m) == 'string' then names[h] = m end
        end
    end
    local found = scan(center, spec.radius, spec.types, set, spec.includePlayers)
    out.total = #found
    local rows = {}
    for i = 1, math.min(#found, spec.limit) do
        local f = found[i]
        if nt(DoesEntityExist(f.e)) then rows[#rows + 1] = describe(f.e, f.type, center) end
    end
    out.entities = rows
end

HANDLERS.spawn = function(spec, out)
    if aliveCount() >= L.maxAlive or nextSpawn >= L.maxSpawnsPerStart then
        return fail(out, 'limit_reached', 'spawn limit reached: ' .. L.maxAlive .. ' alive, ' .. L.maxSpawnsPerStart .. ' per start')
    end
    local pc = GetEntityCoords(PlayerPedId())
    if dist3(pc, { x = spec.x, y = spec.y, z = spec.z }) > L.maxSpawnDistance then
        return fail(out, 'too_far', 'the spawn point is more than ' .. L.maxSpawnDistance .. ' m from the player')
    end
    local hash = hashOf(spec.model)
    if not nt(IsModelInCdimage(hash)) or not nt(IsModelValid(hash)) then
        return fail(out, 'model_not_loaded', 'the game does not know this model')
    end
    local isVeh, isPed = nt(IsModelAVehicle(hash)), nt(IsModelAPed(hash))
    if (spec.kind == 'vehicle' and not isVeh) or (spec.kind == 'ped' and not isPed) or (spec.kind == 'object' and (isVeh or isPed)) then
        return fail(out, 'bad_request', 'the model is not a ' .. spec.kind)
    end
    RequestModel(hash)
    local t = GetGameTimer() + 3000
    while not nt(HasModelLoaded(hash)) and GetGameTimer() < t do Wait(10) end
    if not nt(HasModelLoaded(hash)) then
        SetModelAsNoLongerNeeded(hash)
        return fail(out, 'model_not_loaded', 'the model did not load in 3 seconds')
    end
    local e
    local okMake, errMake = pcall(function()
        if spec.kind == 'object' then
            e = CreateObjectNoOffset(hash, spec.x, spec.y, spec.z, spec.networked, false, false)
            if e ~= 0 and spec.ground then PlaceObjectOnGroundProperly(e) end
        elseif spec.kind == 'ped' then
            e = CreatePed(4, hash, spec.x, spec.y, spec.z, spec.heading, spec.networked, true)
            if e ~= 0 then
                SetBlockingOfNonTemporaryEvents(e, true)
                SetEntityInvincible(e, true)
            end
        else
            e = CreateVehicle(hash, spec.x, spec.y, spec.z, spec.heading, spec.networked, false)
            if e ~= 0 and spec.ground then SetVehicleOnGroundProperly(e) end
        end
    end)
    SetModelAsNoLongerNeeded(hash)
    if not okMake then error(errMake, 0) end
    if not e or e == 0 or not nt(DoesEntityExist(e)) then
        return fail(out, 'lua_error', 'the game did not create the entity')
    end
    SetEntityHeading(e, spec.heading)
    FreezeEntityPosition(e, spec.freeze)
    nextSpawn = nextSpawn + 1
    local id = 'w' .. nextSpawn
    local name = type(spec.model) == 'string' and spec.model or nil
    if name then names[hash] = name end
    local s = { handle = e, kind = spec.kind, model = name, hash = hash, etype = GetEntityType(e) }
    if spec.networked then
        local nid = try(NetworkGetNetworkIdFromEntity, e)
        if type(nid) == 'number' and nid > 0 then s.netId = nid end
    end
    spawned[id] = s
    out.entity = describe(e, spec.kind, pc)
    out.spawnsLeft = L.maxSpawnsPerStart - nextSpawn
end

HANDLERS.delete = function(spec, out)
    local ids = {}
    if spec.all then
        for id in pairs(spawned) do ids[#ids + 1] = id end
    else
        ids[1] = spec.spawnId
    end
    local done, bad, gone = {}, {}, {}
    for _, id in ipairs(ids) do
        local r = deleteSpawned(id)
        if r == 'deleted' then done[#done + 1] = id elseif r == 'gone' then gone[#gone + 1] = id else bad[#bad + 1] = id end
    end
    out.deleted = done
    out.failed = bad
    out.gone = gone
end

-- ---------------------------------------------------------------------------
-- Target key hold (qb-target, ox_target)
-- ---------------------------------------------------------------------------

local RELEASE_COMMAND = { ['+playerTarget'] = '-playerTarget', ['+ox_target'] = '-ox_target' }

-- Runs the release part once. Safe to call again.
local function doRelease(h)
    if not h or h.released then return end
    h.released = true
    local relCmd = RELEASE_COMMAND[h.command]
    if relCmd then
        pcall(ExecuteCommand, relCmd)
    elseif h.command == 'playerTarget' then
        -- toggle mode: the same command again closes the target when it is still open
        local active = try(function() return exports['qb-target']:IsTargetActive() end)
        if nt(active) then
            local cmd = h.command
            pcall(ExecuteCommand, cmd)
        end
    end
end

local function startHold(spec, point)
    local h = { id = spec.holdId, command = spec.command, release = false, released = false, done = false }
    hold = h
    local deadline = GetGameTimer() + spec.holdMs
    CreateThread(function()
        while not h.release and GetGameTimer() < deadline do
            Wait(0)
            if point then
                local ey, ep = camErrors(point)
                if math.abs(ey) > 1.5 or math.abs(ep) > 1.5 then nudgeCamera(ey, ep, false) end
            end
        end
        doRelease(h)
        h.done = true
        if hold == h then hold = nil end
    end)
    return h
end

HANDLERS.targetOpen = function(spec, out)
    if GetResourceState(spec.res) ~= 'started' then
        return fail(out, 'target_unavailable', spec.res .. ' is not started')
    end
    local okC, list = pcall(GetRegisteredCommands)
    if okC and type(list) == 'table' and not U.commandListed(list, spec.command) then
        return fail(out, 'command_unknown', 'the key command is not registered on the client')
    end
    if hold then
        local old = hold
        old.release = true
        doRelease(old)
    end
    local point, entity, aim
    if spec.aim then
        point, entity = resolveAim(spec.aim, nil)
        if not point then return fail(out, 'not_found', 'the entity to aim at was not found') end
        aim = aimCamera(point, entity, false, 20.0)
    end
    local cmd = spec.command
    pcall(ExecuteCommand, cmd)
    startHold(spec, point)

    local success
    if spec.res == 'qb-target' then
        success = false
        local untilAt = GetGameTimer() + spec.waitMs
        while GetGameTimer() < untilAt and not success do
            -- Every frame: qb-target flips the flag within a frame or two of the aim, a 50 ms step only added to the wait.
            Wait(0)
            success = nt(try(function() return exports['qb-target']:IsTargetSuccess() end))
        end
    else
        Wait(300)
    end

    local focused = false
    -- qb-target said after waitMs that nothing is under the crosshair: no page opens, so waiting for NUI focus only costs 0.6 s.
    if spec.focus and not (spec.res == 'qb-target' and success == false) then
        local fc = spec.focusControl or (spec.res == 'qb-target' and 238 or 24)
        for _ = 1, 4 do
            SetControlNormal(0, fc, 1.0)
            Wait(0)
        end
        local t = GetGameTimer() + 600
        while not nt(IsNuiFocused()) and GetGameTimer() < t do Wait(20) end
        focused = nt(IsNuiFocused())
    end
    out.target = {
        res = spec.res, command = spec.command, holdId = spec.holdId, success = success, focused = focused,
        aim = aim, deadlineMs = spec.holdMs,
    }
end

-- ---------------------------------------------------------------------------
-- Event
-- ---------------------------------------------------------------------------

RegisterNetEvent('mcp_bridge:world', function(reqId, spec)
    if GetInvokingResource() ~= nil then return end
    if type(reqId) ~= 'string' or type(spec) ~= 'table' then return end
    local clean, vmsg = U.validateWorldSpec(spec)
    if not clean then
        return reply(reqId, { ok = false, error = 'bad_request', message = vmsg })
    end
    if clean.action == 'targetRelease' then
        -- Accepted during the hold thread run: the hold is not a request.
        CreateThread(function()
            local released = false
            local h = hold
            if h and h.id == clean.holdId then
                h.release = true
                local t = GetGameTimer() + 300
                while not h.done and GetGameTimer() < t do Wait(10) end
                released = h.released
            end
            reply(reqId, { ok = true, released = released, alive = aliveCount() })
        end)
        return
    end
    if worldActive then
        return reply(reqId, { ok = false, error = 'world_busy', message = 'a world request is already running' })
    end
    worldActive = true
    CreateThread(function()
        local out = { ok = true }
        local ranOk, runErr = pcall(HANDLERS[clean.action], clean, out)
        if not ranOk then
            fail(out, 'lua_error', tostring(runErr))
        end
        worldActive = false
        out.alive = aliveCount()
        out.spawnsLeft = L.maxSpawnsPerStart - nextSpawn
        reply(reqId, out)
    end)
end)

-- Release the target key and delete every entity this file spawned when mcp_bridge stops.
-- Live test: onClientResourceStop never fires for the stopping resource itself, onResourceStop does.
AddEventHandler('onResourceStop', function(name)
    if name ~= GetCurrentResourceName() then return end
    doRelease(hold)
    local ids = {}
    for id in pairs(spawned) do ids[#ids + 1] = id end
    for _, id in ipairs(ids) do pcall(deleteSpawned, id) end
end)
