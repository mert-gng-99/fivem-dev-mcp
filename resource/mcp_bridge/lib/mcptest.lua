-- Test helper for resources under test. Add to the target fxmanifest:
--   shared_script '@mcp_bridge/lib/mcptest.lua'
-- then in any script of that resource:
--   MCPTest.register('adds', function() MCPTest.eq(1 + 1, 2) end)
--   MCPTest.register('client only', function() ... end, { side = 'client' })
-- The bridge calls exports[resource]:mcp_tests() on each side.
MCPTest = MCPTest or {}
local T = MCPTest

T._tests = T._tests or {}
T._exported = T._exported or false

local function isServer()
    return IsDuplicityVersion()
end

function T.side()
    return isServer() and 'server' or 'client'
end

function T.wait(ms)
    Wait(ms or 0)
end

local function deepEq(a, b, seen)
    if a == b then return true end
    if type(a) ~= 'table' or type(b) ~= 'table' then return false end
    seen = seen or {}
    if seen[a] == b then return true end
    seen[a] = b
    for k, v in pairs(a) do
        if not deepEq(v, b[k], seen) then return false end
    end
    for k in pairs(b) do
        if a[k] == nil then return false end
    end
    return true
end

local function show(v)
    local ok, s = pcall(function()
        if type(v) == 'table' then return json.encode(v) end
        return tostring(v)
    end)
    return ok and s or tostring(v)
end

function T.eq(a, b, msg)
    if not deepEq(a, b) then
        error((msg and (msg .. ': ') or '') .. 'expected ' .. show(b) .. ' got ' .. show(a), 2)
    end
end

function T.neq(a, b, msg)
    if deepEq(a, b) then
        error((msg and (msg .. ': ') or '') .. 'expected values to differ, both ' .. show(a), 2)
    end
end

function T.truthy(v, msg)
    if not v then
        error(msg or ('expected truthy, got ' .. show(v)), 2)
    end
end

function T.falsy(v, msg)
    if v then
        error(msg or ('expected falsy, got ' .. show(v)), 2)
    end
end

-- opts.side: 'server' | 'client' (default: runs on both sides)
function T.register(name, fn, opts)
    T._tests[#T._tests + 1] = { name = tostring(name), fn = fn, side = opts and opts.side or nil }
end

function T.run()
    local results = {}
    local mySide = T.side()
    for _, t in ipairs(T._tests) do
        if t.side == nil or t.side == mySide then
            local t0 = GetGameTimer()
            local ok, err = pcall(t.fn)
            local ms = GetGameTimer() - t0
            local r = { name = t.name, pass = ok and true or false, ms = ms }
            if not ok then r.error = tostring(err) end
            results[#results + 1] = r
        end
    end
    return results
end

if not T._exported then
    T._exported = true
    exports('mcp_tests', function()
        return T.run()
    end)
end
