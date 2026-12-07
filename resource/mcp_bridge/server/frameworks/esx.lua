-- ESX Legacy (es_extended) adapter. Core object from exports.es_extended:getSharedObject().
-- Reads the ESX.Jobs table directly: the ESX job helper functions can block while jobs load. ESX has no gangs.
-- Writes are confirmed with a re-read because several ESX versions return nothing.
-- The shared object is a copy taken when the export is called. ESX.RefreshJobs and ESX.RefreshItems replace
-- ESX.Jobs and ESX.Items later, so job and item data come from a fresh copy on every request (fresh()), never
-- from the cached one.
local F = McpFramework

local A = { name = 'esx', resource = 'es_extended' }

local function core()
    local c, err = F.core('es_extended', function() return exports.es_extended:getSharedObject() end)
    if type(c) ~= 'table' then
        error('es_extended getSharedObject failed: ' .. F.clean(err or 'no table', 120), 0)
    end
    return c
end

-- Uncached shared object for data that changes at runtime (ESX.Jobs, ESX.Items, the config).
local function fresh()
    local ok, c = pcall(function() return exports.es_extended:getSharedObject() end)
    if not ok or type(c) ~= 'table' then
        error('es_extended getSharedObject failed: ' .. F.clean(ok and 'no table' or c, 120), 0)
    end
    return c
end

local function call(label, fn, ...)
    local r = table.pack(pcall(fn, ...))
    if not r[1] then error(label .. ' failed: ' .. F.clean(r[2], 160), 0) end
    return table.unpack(r, 2, r.n)
end

local function x(h, method, ...)
    return call('xPlayer.' .. method, F.need(h, method, 'xPlayer.' .. method), ...)
end

function A.handle(src)
    local ESX = core()
    local get = F.need(ESX, 'GetPlayerFromId', 'ESX.GetPlayerFromId')
    local p = call('GetPlayerFromId', get, src)
    if type(p) == 'table' then return p end
    return nil
end

-- ESX names the cash account "money"; the bridge calls it "cash".
local function esxAccount(moneyType)
    if moneyType == 'cash' then return 'money' end
    return moneyType
end

function A.accounts(_, h)
    local list = x(h, 'getAccounts')
    local map = {}
    for _, a in pairs(type(list) == 'table' and list or {}) do
        if type(a) == 'table' and type(a.name) == 'string' then
            map[a.name == 'money' and 'cash' or a.name] = a.money
        end
    end
    return F.accounts(map)
end

local function balance(h, moneyType)
    local acc = x(h, 'getAccount', esxAccount(moneyType))
    return type(acc) == 'table' and F.num(acc.money) or nil
end

local function statusFromEsx(h)
    local raw = x(h, 'get', 'status')
    if type(raw) ~= 'table' then return nil end
    local s = {}
    for _, e in pairs(raw) do
        if type(e) == 'table' and (e.name == 'hunger' or e.name == 'thirst') then
            s[e.name] = F.pct(e.percent)
        end
    end
    if next(s) == nil then return nil end
    return s
end

function A.view(_, h, warn)
    local out = {}
    local name = x(h, 'getName')
    out.name = F.clean(name or '', 64)
    local id = x(h, 'getIdentifier')
    if id ~= nil then out.charId = F.clean(id, 80) end

    local j = x(h, 'getJob')
    if type(j) == 'table' and j.name ~= nil then
        out.job = {
            name = F.clean(j.name, 64),
            label = F.clean(j.label or j.name, 64),
            grade = F.toInt(j.grade) or 0,
            gradeLabel = j.grade_label ~= nil and F.clean(j.grade_label, 64) or nil,
            onDuty = F.boolOrNil(j.onDuty),
        }
    end

    local okA, accounts = pcall(A.accounts, nil, h)
    if okA then out.accounts = accounts else warn('accounts unavailable') end

    local okS, status = pcall(statusFromEsx, h)
    if okS then out.status = status end
    return out
end

-- ESX Legacy takes onDuty as the third setJob argument. Older versions ignore it.
A.jobDuty = true

function A.setJob(_, h, job, grade, onDuty)
    local ESX = fresh()
    local def = type(ESX.Jobs) == 'table' and ESX.Jobs[job] or nil
    if type(def) ~= 'table' then return false, 'invalid_job' end
    if type(def.grades) ~= 'table' or def.grades[tostring(grade)] == nil then return false, 'invalid_grade' end
    -- Without onDuty ESX resets duty to Config.DefaultJobDuty, so pass the current value through unless one was asked for.
    local cur = x(h, 'getJob')
    local duty = type(cur) == 'table' and cur.onDuty or nil
    if type(onDuty) == 'boolean' then duty = onDuty end
    if type(duty) == 'boolean' then
        x(h, 'setJob', job, grade, duty)
    else
        x(h, 'setJob', job, grade)
    end
    local j = x(h, 'getJob')
    if type(j) == 'table' and j.name == job and F.toInt(j.grade) == grade then return true end
    return false, 'rejected'
end

-- setGang is nil: ESX has no gangs.

function A.money(_, h, mode, moneyType, amount, reason)
    local before = balance(h, moneyType)
    if before == nil then return false, 'invalid_account' end
    local account = esxAccount(moneyType)
    if mode == 'add' then
        x(h, 'addAccountMoney', account, amount, reason)
    else
        x(h, 'removeAccountMoney', account, amount, reason)
    end
    local after = balance(h, moneyType)
    local want = mode == 'add' and before + amount or before - amount
    if after ~= nil and after == want then return true end
    return false, 'rejected'
end

function A.jobs()
    local ESX = fresh()
    local out = {}
    for name, j in pairs(type(ESX.Jobs) == 'table' and ESX.Jobs or {}) do
        if type(name) == 'string' and type(j) == 'table' then
            local grades = {}
            for key, g in pairs(type(j.grades) == 'table' and j.grades or {}) do
                local n = F.toInt(type(g) == 'table' and g.grade or key)
                if n and type(g) == 'table' then
                    grades[#grades + 1] = { grade = n, name = g.name, label = g.label }
                end
            end
            out[#out + 1] = { name = name, label = j.label, grades = grades }
        end
    end
    return out
end

function A.items()
    local ESX = fresh()
    if type(ESX.Items) ~= 'table' then error('ESX.Items is not available', 0) end
    return ESX.Items
end

-- nil (unknown) when ESX.Items is empty: with Config.CustomInventory ESX never fills it.
function A.itemExists(name)
    local items = A.items()
    if next(items) == nil then return nil end
    return items[name] ~= nil
end

-- true when es_extended runs with Config.CustomInventory set. Unknown counts as false.
function A.customInventory()
    local ok, v = pcall(function()
        local ESX = core()
        local cfg
        if F.callable(ESX.GetConfig) then cfg = ESX.GetConfig() end
        if type(cfg) ~= 'table' then cfg = ESX.Config end
        return type(cfg) == 'table' and cfg.CustomInventory or nil
    end)
    return ok and v ~= nil and v ~= false
end

F.register(A)
