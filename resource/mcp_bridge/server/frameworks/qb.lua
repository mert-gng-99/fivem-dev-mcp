-- QBCore (qb-core) adapter. Core object from exports['qb-core']:GetCoreObject().
-- Grade keys in QB.Shared.Jobs and QB.Shared.Gangs are strings ('0', '1').
-- The core object is a copy taken when the export is called, so jobs, gangs and items added at runtime
-- (QBCore.Functions.AddJob, AddItem and the like) are missing from a cached copy. shared() reads them fresh
-- on every request.
local F = McpFramework

local A = { name = 'qb', resource = 'qb-core' }

local function core()
    local c, err = F.core('qb-core', function() return exports['qb-core']:GetCoreObject() end)
    if type(c) ~= 'table' then
        error('qb-core GetCoreObject failed: ' .. F.clean(err or 'no table', 120), 0)
    end
    return c
end

-- Fresh QB.Shared[key] ('Jobs', 'Gangs' or 'Items'). Prefers the small GetShared* exports of qb-core and falls back to
-- an uncached GetCoreObject on older copies.
local SHARED_EXPORT = { Jobs = 'GetSharedJobs', Gangs = 'GetSharedGangs', Items = 'GetSharedItems' }

local function shared(key)
    local ok, v = pcall(function() return exports['qb-core'][SHARED_EXPORT[key]](exports['qb-core']) end)
    if ok and type(v) == 'table' then return v end
    local okC, c = pcall(function() return exports['qb-core']:GetCoreObject({ 'Shared' }) end)
    if okC and type(c) == 'table' and type(c.Shared) == 'table' and type(c.Shared[key]) == 'table' then
        return c.Shared[key]
    end
    return nil
end

local function call(label, fn, ...)
    local r = table.pack(pcall(fn, ...))
    if not r[1] then error(label .. ' failed: ' .. F.clean(r[2], 160), 0) end
    return table.unpack(r, 2, r.n)
end

-- Loaded character handle or nil.
function A.handle(src)
    local QB = core()
    local getPlayer = F.need(QB.Functions, 'GetPlayer', 'QB.Functions.GetPlayer')
    local p = call('GetPlayer', getPlayer, src)
    if type(p) == 'table' and type(p.PlayerData) == 'table' then return p end
    return nil
end

function A.accounts(_, h)
    return F.qbData(h).accounts
end

function A.view(_, h)
    local d = F.qbData(h)
    return {
        name = d.name, charId = d.charId, job = d.job, gang = d.gang,
        accounts = d.accounts, status = F.statusFrom(d.meta, nil),
    }
end

-- Existing job/gang and a grade key lookup, or nil plus the reason.
local function gradeCheck(defs, name, grade, badName, badGrade)
    local def = type(defs) == 'table' and defs[name:lower()] or nil
    if type(def) ~= 'table' then return false, badName end
    if type(def.grades) ~= 'table' or def.grades[tostring(grade)] == nil then return false, badGrade end
    return true
end

-- SetJob turns duty on from the job definition. onDuty (true or false) sets it afterwards with SetJobDuty.
A.jobDuty = true

function A.setJob(_, h, job, grade, onDuty)
    local ok, reason = gradeCheck(shared('Jobs'), job, grade, 'invalid_job', 'invalid_grade')
    if not ok then return false, reason end
    local set = F.need(h.Functions, 'SetJob', 'Player.Functions.SetJob')
    if not call('SetJob', set, job, grade) then return false, 'rejected' end
    if type(onDuty) == 'boolean' then
        local duty = F.need(h.Functions, 'SetJobDuty', 'Player.Functions.SetJobDuty')
        call('SetJobDuty', duty, onDuty)
    end
    return true
end

function A.setGang(_, h, gang, grade)
    local ok, reason = gradeCheck(shared('Gangs'), gang, grade, 'invalid_gang', 'invalid_grade')
    if not ok then return false, reason end
    local set = F.need(h.Functions, 'SetGang', 'Player.Functions.SetGang')
    if call('SetGang', set, gang, grade) then return true end
    return false, 'rejected'
end

-- mode is 'add' or 'remove'
function A.money(_, h, mode, moneyType, amount, reason)
    local fname = mode == 'add' and 'AddMoney' or 'RemoveMoney'
    local fn = F.need(h.Functions, fname, 'Player.Functions.' .. fname)
    if call(fname, fn, moneyType, amount, reason) then return true end
    return false, 'rejected'
end

function A.jobs()
    local defs = shared('Jobs')
    local out = {}
    for name, j in pairs(type(defs) == 'table' and defs or {}) do
        if type(name) == 'string' and type(j) == 'table' then
            local grades = {}
            for key, g in pairs(type(j.grades) == 'table' and j.grades or {}) do
                local n = F.toInt(key)
                if n and type(g) == 'table' then grades[#grades + 1] = { grade = n, name = g.name } end
            end
            out[#out + 1] = { name = name, label = j.label, grades = grades }
        end
    end
    return out
end

function A.items()
    local items = shared('Items')
    if type(items) ~= 'table' then error('QB.Shared.Items is not available', 0) end
    return items
end

function A.itemExists(name)
    local items = A.items()
    return items[name] ~= nil or items[name:lower()] ~= nil
end

F.register(A)
