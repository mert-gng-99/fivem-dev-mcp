-- ox_core adapter. Jobs are groups here and there are no gangs. Methods of the player object are reached through
-- exports.ox_core:CallPlayer. Cash is the ox_inventory "money" item and the bank is a character account.
-- Bank balance reads are low confidence: any failure becomes null plus a warning. Bank writes are not supported.
local F = McpFramework

local A = { name = 'ox', resource = 'ox_core' }

local function call(label, fn, ...)
    local r = table.pack(pcall(fn, ...))
    if not r[1] then error('ox_core ' .. label .. ' failed: ' .. F.clean(r[2], 160), 0) end
    return table.unpack(r, 2, r.n)
end

local function intSrc(src)
    local n = F.toInt(src)
    if not n then error('player id must be an integer', 0) end
    return n
end

-- Method call on the player object.
local function callP(src, method, ...)
    local n = intSrc(src)
    local args = table.pack(...)
    return call('CallPlayer ' .. method, function()
        return exports.ox_core:CallPlayer(n, method, table.unpack(args, 1, args.n))
    end)
end

function A.handle(src)
    local n = intSrc(src)
    local p = call('GetPlayer', function() return exports.ox_core:GetPlayer(n) end)
    -- A player object exists before a character is chosen, so charId decides.
    if type(p) == 'table' and p.charId ~= nil then return p end
    return nil
end

local function group(name)
    local ok, g = pcall(function() return GlobalState['group.' .. name] end)
    if ok and type(g) == 'table' then return g end
    return nil
end

local function cash(src)
    if not F.started('ox_inventory') then return nil end
    local n = call('ox_inventory GetItemCount', function() return exports.ox_inventory:GetItemCount(src, 'money') end)
    return F.num(n)
end

local function bank(h)
    local acc = call('GetCharacterAccount', function() return exports.ox_core:GetCharacterAccount(h.charId) end)
    if type(acc) ~= 'table' or acc.accountId == nil then error('no character account', 0) end
    return F.num(call('account balance', function()
        return exports.ox_core:CallAccount(acc.accountId, 'get', 'balance')
    end))
end

function A.accounts(src, h, warn)
    local map = {}
    local okC, c = pcall(cash, src)
    if okC then map.cash = c end
    local okB, b = pcall(bank, h)
    if okB and b ~= nil then
        map.bank = b
    elseif warn then
        warn('bank balance unavailable')
    end
    return F.accounts(map)
end

function A.view(src, h, warn)
    local out = {}
    local first = callP(src, 'get', 'firstName')
    local last = callP(src, 'get', 'lastName')
    local full = tostring(first or '') .. ' ' .. tostring(last or '')
    if full == ' ' then full = tostring(callP(src, 'get', 'name') or '') end
    out.name = F.clean(full, 64)
    out.charId = F.clean(tostring(h.charId), 80)
    if h.stateId ~= nil then out.stateId = F.clean(h.stateId, 80) end

    -- The export returns one array { name, grade } (ox_core's own OxPlayer wrapper unpacks it). Two plain values are
    -- accepted too.
    local okJ, r1, r2 = pcall(callP, src, 'getGroupByType', 'job')
    local jname, jgrade
    if okJ then
        if type(r1) == 'table' then jname, jgrade = r1[1], r1[2] else jname, jgrade = r1, r2 end
    end
    if okJ and type(jname) == 'string' then
        local g = group(jname)
        local grade = F.toInt(jgrade) or 0
        local okA, active = pcall(callP, src, 'get', 'activeGroup')
        local duty
        if okA then duty = active == jname end
        out.job = {
            name = F.clean(jname, 64),
            label = F.clean(g and g.label or jname, 64),
            grade = grade,
            gradeLabel = g and type(g.grades) == 'table' and g.grades[grade] ~= nil and F.clean(g.grades[grade], 64) or nil,
            onDuty = duty,
        }
    end

    out.accounts = A.accounts(src, h, warn)

    local status = {}
    for _, key in ipairs({ 'hunger', 'thirst', 'stress' }) do
        local ok, v = pcall(callP, src, 'getStatus', key)
        if ok then status[key] = F.pct(v) end
    end
    local okS, state = pcall(function() return Player(intSrc(src)).state end)
    if okS and state then
        local ok, dead = pcall(function() return state.isDead end)
        if ok then status.isDead = F.boolOrNil(dead) end
    end
    if next(status) ~= nil then out.status = status end
    return out
end

-- Jobs are groups of type "job". Grade 0 would remove the character from the group, so grades start at 1.
function A.setJob(src, _, job, grade)
    local g = group(job)
    if not g then return false, 'invalid_job' end
    local grades = type(g.grades) == 'table' and g.grades or {}
    if grade < 1 or grades[grade] == nil then return false, 'invalid_grade' end
    callP(src, 'setGroup', job, grade)
    local now = callP(src, 'getGroup', job)
    if F.toInt(now) == grade then return true end
    return false, 'rejected'
end

-- setGang is nil: ox_core has no gangs.

-- Only cash can be written, through the ox_inventory money item.
function A.moneySupported(moneyType)
    return moneyType == 'cash' and F.started('ox_inventory')
end

function A.money(src, _, mode, _, amount)
    local n = intSrc(src)
    local ok, resp
    if mode == 'add' then
        ok, resp = call('ox_inventory AddItem', function() return exports.ox_inventory:AddItem(n, 'money', amount) end)
    else
        ok, resp = call('ox_inventory RemoveItem', function() return exports.ox_inventory:RemoveItem(n, 'money', amount) end)
    end
    if ok then return true end
    if type(resp) == 'string' and resp:match('^[a-z_]+$') and #resp <= 40 then return false, resp end
    return false, 'rejected'
end

function A.jobs()
    local names = call('GetGroupsByType', function() return exports.ox_core:GetGroupsByType('job') end)
    local list = {}
    for k, v in pairs(type(names) == 'table' and names or {}) do
        local n = type(v) == 'string' and v or (type(k) == 'string' and k or nil)
        if n then list[#list + 1] = n end
    end
    local out = {}
    for _, name in ipairs(list) do
        local g = group(name)
        if g then
            local grades = {}
            for i, label in pairs(type(g.grades) == 'table' and g.grades or {}) do
                local n = F.toInt(i)
                if n then grades[#grades + 1] = { grade = n, name = tostring(label), label = label } end
            end
            out[#out + 1] = { name = name, label = g.label, grades = grades }
        end
    end
    return out
end

-- items() is nil: the catalog comes from ox_inventory.

F.register(A)
