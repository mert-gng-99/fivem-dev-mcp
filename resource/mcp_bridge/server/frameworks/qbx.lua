-- Qbox (qbx_core) adapter. Uses the qbx_core exports directly and never the QBCore compatibility layer.
-- The source must always be an integer number: a string would be read as a citizenid and cause a database lookup.
local F = McpFramework

local A = { name = 'qbx', resource = 'qbx_core' }

local function intSrc(src)
    local n = F.toInt(src)
    if not n then error('player id must be an integer', 0) end
    return n
end

local function call(label, fn, ...)
    local r = table.pack(pcall(fn, ...))
    if not r[1] then error('qbx_core ' .. label .. ' failed: ' .. F.clean(r[2], 160), 0) end
    return table.unpack(r, 2, r.n)
end

function A.handle(src)
    local n = intSrc(src)
    local p = call('GetPlayer', function() return exports.qbx_core:GetPlayer(n) end)
    if type(p) == 'table' and type(p.PlayerData) == 'table' then return p end
    return nil
end

function A.accounts(_, h)
    return F.qbData(h).accounts
end

function A.view(src, h)
    local d = F.qbData(h)
    -- The state bag holds the live hunger, thirst and stress values.
    local okS, state = pcall(function() return Player(intSrc(src)).state end)
    return {
        name = d.name, charId = d.charId, job = d.job, gang = d.gang,
        accounts = d.accounts, status = F.statusFrom(d.meta, okS and state or nil),
    }
end

-- Grade keys are integers on Qbox. A table crossing the export boundary may also hold string keys.
local function grade(grades, g)
    if type(grades) ~= 'table' then return nil end
    local v = grades[g]
    if v == nil then v = grades[tostring(g)] end
    return v
end

-- onDuty (true or false) is set after the job with the SetJobDuty export.
A.jobDuty = true

function A.setJob(src, _, job, g, onDuty)
    local n = intSrc(src)
    local def = call('GetJob', function() return exports.qbx_core:GetJob(job) end)
    if type(def) ~= 'table' then return false, 'invalid_job' end
    if grade(def.grades, g) == nil then return false, 'invalid_grade' end
    local ok = call('SetJob', function() return exports.qbx_core:SetJob(n, job, g) end)
    if not ok then return false, 'rejected' end
    if type(onDuty) == 'boolean' then
        call('SetJobDuty', function() return exports.qbx_core:SetJobDuty(n, onDuty) end)
    end
    return true
end

function A.setGang(src, _, gang, g)
    local n = intSrc(src)
    local def = call('GetGang', function() return exports.qbx_core:GetGang(gang) end)
    if type(def) ~= 'table' then return false, 'invalid_gang' end
    if grade(def.grades, g) == nil then return false, 'invalid_grade' end
    local ok = call('SetGang', function() return exports.qbx_core:SetGang(n, gang, g) end)
    if ok then return true end
    return false, 'rejected'
end

function A.money(src, _, mode, moneyType, amount, reason)
    local n = intSrc(src)
    local ok
    if mode == 'add' then
        ok = call('AddMoney', function() return exports.qbx_core:AddMoney(n, moneyType, amount, reason) end)
    else
        ok = call('RemoveMoney', function() return exports.qbx_core:RemoveMoney(n, moneyType, amount, reason) end)
    end
    if ok then return true end
    return false, 'rejected'
end

function A.jobs()
    local defs = call('GetJobs', function() return exports.qbx_core:GetJobs() end)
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

-- items() is nil on purpose: the catalog comes from the inventory adapter (ox_inventory Items).

F.register(A)
