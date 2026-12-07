-- Framework registry: detects the running framework (qbx, qb, esx, ox or none), holds the adapters and the
-- shared validators and view helpers. Server side only. Reads only: GetResourceState, GetConvar,
-- GetResourceMetadata and a few player natives. Adapters live in the other files of this folder.
McpFramework = McpFramework or {}
local F = McpFramework
local U = McpUtil

local adapters = {}
local inventories = {}

-- Detection order matters: qbx_core provides qb-core, so qb-core reports "started" on a Qbox server.
local ORDER = { 'qbx', 'qb', 'esx', 'ox' }
local RESOURCE_BY_NAME = { qbx = 'qbx_core', qb = 'qb-core', esx = 'es_extended', ox = 'ox_core' }
F.RESOURCE_BY_NAME = RESOURCE_BY_NAME

function F.register(adapter)
    if type(adapter) == 'table' and type(adapter.name) == 'string' then
        adapters[adapter.name] = adapter
    end
end

function F.registerInventory(adapter)
    if type(adapter) == 'table' and type(adapter.name) == 'string' then
        inventories[adapter.name] = adapter
    end
end

-- "none" has no character concept: every player counts as loaded and no framework writes exist.
local NONE = {
    name = 'none',
    handle = function() return true end,
    view = function() return {} end,
}

function F.adapter(name)
    if name == 'none' then return NONE end
    return adapters[name]
end

function F.inventoryAdapter(name)
    return inventories[name]
end

-- ---------------------------------------------------------------------------
-- Small helpers
-- ---------------------------------------------------------------------------

function F.clean(s, n)
    return U.cleanName(s, n)
end

local function isInt(n)
    return type(n) == 'number' and n == n and n ~= math.huge and n ~= -math.huge and n % 1 == 0
end

function F.toInt(v)
    local n = tonumber(v)
    if not n or n ~= n or n == math.huge or n == -math.huge then return nil end
    return math.tointeger(n)
end

function F.num(v)
    local n = tonumber(v)
    if not n or n ~= n or n == math.huge or n == -math.huge then return nil end
    return n
end

-- 0..100 number or nil.
function F.pct(v)
    local n = F.num(v)
    if not n then return nil end
    if n < 0 then return 0 end
    if n > 100 then return 100 end
    -- Frameworks drift values like 74.79999999999998. Two decimals are enough for a test.
    return math.floor(n * 100 + 0.5) / 100
end

function F.boolOrNil(v)
    if v == nil then return nil end
    return v == true
end

-- A function that came through an export (QBCore Functions, the xPlayer methods) is a callable table with a
-- __call metatable, not a Lua function. Both count.
function F.callable(v)
    if type(v) == 'function' then return true end
    if type(v) ~= 'table' then return false end
    local ok, mt = pcall(getmetatable, v)
    return ok and type(mt) == 'table' and mt.__call ~= nil
end

-- Returns fn t[key] or raises a clear error (used before every framework call).
function F.need(t, key, label)
    if type(t) ~= 'table' or not F.callable(t[key]) then
        error(label .. ' is not available in this framework version', 0)
    end
    return t[key]
end

-- ---------------------------------------------------------------------------
-- Core object cache. Cleared when a framework resource starts or stops.
-- An object that comes through an export is a copy taken at that moment. The cache only holds it for the player
-- lookup functions. Data that can change at runtime (jobs, gangs, items) is read fresh on every request.
-- ---------------------------------------------------------------------------

local coreCache = {}
F.coreCache = coreCache

function F.core(key, factory)
    local c = coreCache[key]
    if c ~= nil then return c end
    local ok, v = pcall(factory)
    if ok and v ~= nil then
        coreCache[key] = v
        return v
    end
    return nil, ok and 'returned nothing' or tostring(v)
end

function F.invalidate()
    for k in pairs(coreCache) do coreCache[k] = nil end
end

local WATCHED = {
    ['qbx_core'] = true, ['qb-core'] = true, ['es_extended'] = true, ['ox_core'] = true,
    ['ox_inventory'] = true, ['qb-inventory'] = true,
}

AddEventHandler('onResourceStart', function(name)
    if WATCHED[name] then F.invalidate() end
end)
AddEventHandler('onResourceStop', function(name)
    if WATCHED[name] then F.invalidate() end
end)
-- The frameworks announce runtime changes to their shared object with these events.
AddEventHandler('QBCore:Server:UpdateObject', function() F.invalidate() end)
AddEventHandler('esx:jobsRefreshed', function() F.invalidate() end)

-- ---------------------------------------------------------------------------
-- Detection
-- ---------------------------------------------------------------------------

local function started(resource)
    local ok, st = pcall(GetResourceState, resource)
    return ok and st == 'started'
end
F.started = started

local function pickInventory(name, ready)
    local ox = started('ox_inventory')
    if name == 'qb' then
        if started('qb-inventory') then return 'qb-inventory' end
        if ox then return 'ox_inventory' end
    elseif name == 'esx' then
        if ox then return 'ox_inventory' end
        -- With Config.CustomInventory set (qs, codem and the like) ESX never fills ESX.Items and its xPlayer
        -- inventory methods do not reach the real inventory, so the built-in adapter must not be used.
        local esx = adapters.esx
        if ready and not (esx and esx.customInventory and esx.customInventory()) then return 'esx' end
    else
        if ox then return 'ox_inventory' end
    end
    return nil
end

function F.detect()
    local raw = ''
    local okC, c = pcall(GetConvar, 'mcp_bridge_framework', 'auto')
    if okC and type(c) == 'string' then raw = c:lower():gsub('^%s+', ''):gsub('%s+$', '') end

    local name, forced, warning
    if raw == '' or raw == 'auto' then
        forced = false
    elseif raw == 'none' or RESOURCE_BY_NAME[raw] then
        name, forced = raw, true
    else
        forced = false
        warning = 'invalid mcp_bridge_framework value, using auto'
    end

    if not name then
        for _, n in ipairs(ORDER) do
            if started(RESOURCE_BY_NAME[n]) then name = n break end
        end
        name = name or 'none'
    end

    local resource = RESOURCE_BY_NAME[name]
    local ready = name == 'none' or started(resource)
    if forced and not ready then
        warning = ('forced %s but %s is not started'):format(name, resource)
    end

    local version
    if resource and ready then
        local okV, v = pcall(GetResourceMetadata, resource, 'version', 0)
        if okV and type(v) == 'string' and v ~= '' then version = F.clean(v, 32) end
    end

    return {
        name = name,
        resource = resource,
        version = version,
        ready = ready,
        forced = forced,
        inventory = pickInventory(name, ready),
        warning = warning,
    }
end

-- ---------------------------------------------------------------------------
-- Base view: identity and position read straight from natives
-- ---------------------------------------------------------------------------

local ID_TYPES = { 'license', 'license2', 'fivem', 'discord' }

local function round2(v)
    local n = F.num(v) or 0
    return math.floor(n * 100 + 0.5) / 100
end

function F.baseView(src)
    local s = tostring(src)
    local ids = {}
    for _, t in ipairs(ID_TYPES) do
        local ok, v = pcall(GetPlayerIdentifierByType, s, t)
        if ok and type(v) == 'string' and v ~= '' then ids[t] = F.clean(v, 80) end
    end
    local okN, pname = pcall(GetPlayerName, s)
    local accountName = F.clean((okN and pname) or '?', 64)

    local coords
    local okP, ped = pcall(GetPlayerPed, s)
    if okP and type(ped) == 'number' and ped ~= 0 then
        local okE, exists = pcall(DoesEntityExist, ped)
        if okE and exists then
            local okC, c = pcall(GetEntityCoords, ped)
            local okH, h = pcall(GetEntityHeading, ped)
            -- Without OneSync (or before the ped streams in) the server sees 0,0,0.
            if okC and c and not (c.x == 0 and c.y == 0 and c.z == 0) then
                coords = { x = round2(c.x), y = round2(c.y), z = round2(c.z), heading = round2(okH and F.num(h) or 0) }
            end
        end
    end
    return { source = src, accountName = accountName, ids = ids, coords = coords }
end

-- ---------------------------------------------------------------------------
-- Validators (return value, or nil plus a message)
-- ---------------------------------------------------------------------------

local function nameOk(s, pat, max)
    return type(s) == 'string' and #s >= 1 and #s <= max and s:match(pat) ~= nil
end

function F.validJob(s) return nameOk(s, '^[%w_%-]+$', 64) end
function F.validItem(s) return nameOk(s, '^[%w_%-%.]+$', 64) end
function F.validMoneyType(s) return nameOk(s, '^[%w_]+$', 32) end

-- Integer in lo..hi. A nil value yields the default, or an error when there is none.
function F.validInt(v, lo, hi, default, label)
    if v == nil then
        if default ~= nil then return default end
        return nil, label .. ' is required'
    end
    if not isInt(v) or v < lo or v > hi then
        return nil, ('%s must be an integer from %d to %d'):format(label, lo, hi)
    end
    return math.tointeger(v) or v
end

function F.validAmount(v) return F.validInt(v, 1, 1000000000, nil, 'amount') end
function F.validCount(v) return F.validInt(v, 1, 10000, 1, 'amount') end
function F.validGrade(v) return F.validInt(v, 0, 100, 0, 'grade') end
function F.validLimit(v) return F.validInt(v, 1, 1000, 50, 'limit') end

function F.validReason(v)
    if v == nil then return 'mcp_bridge' end
    -- # counts bytes. The MCP server checks the same byte limit before it sends the request.
    if type(v) ~= 'string' or #v > 100 then return nil, 'reason must be a string of at most 100 bytes (UTF-8)' end
    local r = F.clean(v, 100)
    if r == '' then return 'mcp_bridge' end
    return r
end

function F.validQuery(v)
    if v == nil then return nil end
    if type(v) ~= 'string' or #v > 64 then return nil, 'query must be a string of at most 64 characters' end
    if v == '' then return nil end
    return v:lower()
end

local function depthOk(t, d)
    if d > 3 then return false end
    for _, v in pairs(t) do
        if type(v) == 'table' and not depthOk(v, d + 1) then return false end
    end
    return true
end

-- JSON object, depth <= 3, encoded size <= 2048 bytes.
function F.validMetadata(m)
    if m == nil then return nil end
    if type(m) ~= 'table' or #m > 0 then return nil, 'metadata must be a JSON object' end
    if not depthOk(m, 1) then return nil, 'metadata is nested deeper than 3 levels' end
    local ok, enc = pcall(json.encode, m)
    if not ok or type(enc) ~= 'string' then return nil, 'metadata is not encodable' end
    if #enc > 2048 then return nil, 'metadata is larger than 2048 bytes' end
    return m
end

-- ---------------------------------------------------------------------------
-- Normalizers shared by the adapters
-- ---------------------------------------------------------------------------

-- { [type] = number }, at most 20 keys, only keys that moneyType would accept.
function F.accounts(map)
    local out, keys = {}, {}
    if type(map) ~= 'table' then return out end
    for k, v in pairs(map) do
        if type(k) == 'string' and F.validMoneyType(k) and F.num(v) then keys[#keys + 1] = k end
    end
    table.sort(keys)
    for i = 1, math.min(#keys, 20) do out[keys[i]] = F.num(map[keys[i]]) end
    return out
end

-- Item metadata for output: safe, and dropped when the JSON is over 512 bytes. Returns meta, dropped.
function F.itemMeta(meta)
    if type(meta) ~= 'table' or next(meta) == nil then return nil, false end
    local safe = U.toSafe(meta)
    local ok, enc = pcall(json.encode, safe)
    if not ok or type(enc) ~= 'string' or #enc > 512 then return nil, true end
    return safe, false
end

-- One normalized item entry from raw fields, or nil when the name is unusable.
function F.itemEntry(name, label, count, slot, meta)
    if type(name) ~= 'string' or name == '' then return nil end
    local e = {
        name = F.clean(name, 64),
        label = F.clean(label or name, 64),
        count = F.toInt(count) or 0,
        slot = F.toInt(slot),
    }
    local m, dropped = F.itemMeta(meta)
    if m then e.metadata = m end
    if dropped then e.metadataDropped = true end
    return e
end

-- Sort by slot then name and cut to 300. Returns list, truncated.
function F.finishItems(items)
    table.sort(items, function(a, b)
        local sa, sb = a.slot or math.huge, b.slot or math.huge
        if sa ~= sb then return sa < sb end
        return a.name < b.name
    end)
    local truncated
    if #items > 300 then
        for i = #items, 301, -1 do items[i] = nil end
        truncated = true
    end
    return items, truncated
end

local function matches(q, name, label)
    if not q then return true end
    return name:lower():find(q, 1, true) ~= nil or label:lower():find(q, 1, true) ~= nil
end

-- map name -> def table (label, weight). Returns the sorted, filtered, limited catalog list.
function F.catalogItems(map, q, limit)
    local names = {}
    for name, def in pairs(map or {}) do
        if type(name) == 'string' and type(def) == 'table' then names[#names + 1] = name end
    end
    table.sort(names)
    local out = {}
    for _, name in ipairs(names) do
        local def = map[name]
        local label = F.clean(def.label or name, 64)
        if matches(q, name, label) then
            out[#out + 1] = { name = F.clean(name, 64), label = label, weight = F.num(def.weight) }
            if #out >= limit then break end
        end
    end
    return out
end

-- list of { name, label, grades = { { grade, name, label } } } from an adapter. Sorted, filtered, limited.
function F.jobList(list, q, limit)
    local jobs = {}
    for _, j in ipairs(list or {}) do
        if type(j) == 'table' and type(j.name) == 'string' then jobs[#jobs + 1] = j end
    end
    table.sort(jobs, function(a, b) return a.name < b.name end)
    local out = {}
    for _, j in ipairs(jobs) do
        local label = F.clean(j.label or j.name, 64)
        if matches(q, j.name, label) then
            local grades = {}
            for _, g in ipairs(j.grades or {}) do
                if type(g) == 'table' and F.toInt(g.grade) then
                    grades[#grades + 1] = {
                        grade = F.toInt(g.grade),
                        name = F.clean(g.name or '', 64),
                        label = g.label ~= nil and F.clean(g.label, 64) or nil,
                    }
                end
            end
            table.sort(grades, function(a, b) return a.grade < b.grade end)
            for i = #grades, 31, -1 do grades[i] = nil end
            out[#out + 1] = { name = F.clean(j.name, 64), label = label, grades = grades }
            if #out >= limit then break end
        end
    end
    return out
end

-- Shared PlayerData reader for qb-core and qbx_core (both keep the same PlayerData shape).
function F.qbData(h)
    local d = type(h) == 'table' and h.PlayerData or {}
    local ci = type(d.charinfo) == 'table' and d.charinfo or {}
    local out = {
        name = F.clean(tostring(ci.firstname or '') .. ' ' .. tostring(ci.lastname or ''), 64),
        charId = d.citizenid ~= nil and F.clean(d.citizenid, 80) or nil,
        accounts = F.accounts(d.money),
        meta = type(d.metadata) == 'table' and d.metadata or {},
    }
    local j = d.job
    if type(j) == 'table' and j.name ~= nil then
        local g = type(j.grade) == 'table' and j.grade or {}
        out.job = {
            name = F.clean(j.name, 64),
            label = F.clean(j.label or j.name, 64),
            grade = F.toInt(g.level) or 0,
            gradeLabel = g.name ~= nil and F.clean(g.name, 64) or nil,
            onDuty = F.boolOrNil(j.onduty),
        }
    end
    local gg = d.gang
    if type(gg) == 'table' and gg.name ~= nil then
        local g = type(gg.grade) == 'table' and gg.grade or {}
        out.gang = {
            name = F.clean(gg.name, 64),
            label = F.clean(gg.label or gg.name, 64),
            grade = F.toInt(g.level) or 0,
        }
    end
    return out
end

-- Status table from a metadata table, with an optional state bag read first.
function F.statusFrom(meta, state)
    local function pick(key, metaKey)
        local v
        if state ~= nil then
            local ok, r = pcall(function() return state[key] end)
            if ok then v = r end
        end
        if v == nil then v = meta[metaKey or key] end
        return v
    end
    local s = {
        hunger = F.pct(pick('hunger')),
        thirst = F.pct(pick('thirst')),
        stress = F.pct(pick('stress')),
        armor = F.pct(meta.armor),
        isDead = F.boolOrNil(pick('isDead', 'isdead')),
        inLastStand = F.boolOrNil(pick('inLastStand', 'inlaststand')),
    }
    if next(s) == nil then return nil end
    return s
end
