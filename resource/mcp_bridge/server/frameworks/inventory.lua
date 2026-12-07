-- Inventory adapters: ox_inventory, qb-inventory and the ESX built-in inventory.
-- Interface (all functions take the server id and the framework handle, and run in pcall at the route):
--   list(src, h)                            -> array of normalized items
--   add(src, h, item, count, meta, reason)  -> success, reason
--   remove(src, h, item, count, reason)     -> success, reason
--   catalog()                               -> map name -> { label, weight } or nil
--   exists(name)                            -> boolean or nil (nil = unknown)
local F = McpFramework

local REASON_PATTERN = '^[a-z_]+$'

-- Calls fn in pcall and raises a short readable error when it throws.
local function guarded(label, fn, ...)
    local r = table.pack(pcall(fn, ...))
    if not r[1] then
        error(label .. ' failed: ' .. F.clean(r[2], 160), 0)
    end
    return table.unpack(r, 2, r.n)
end

-- ox_inventory reason string passed through only when it looks like a plain code.
local function oxReason(resp)
    if type(resp) == 'string' and #resp >= 1 and #resp <= 40 and resp:match(REASON_PATTERN) then
        return resp
    end
    return 'rejected'
end

-- ---------------------------------------------------------------------------
-- ox_inventory
-- ---------------------------------------------------------------------------

local ox = { name = 'ox_inventory' }

function ox.list(src)
    local inv = guarded('ox_inventory GetInventoryItems', function()
        return exports.ox_inventory:GetInventoryItems(src)
    end)
    local out = {}
    if type(inv) ~= 'table' then return out end
    for _, it in pairs(inv) do
        if type(it) == 'table' then
            local e = F.itemEntry(it.name, it.label, it.count, it.slot, it.metadata)
            if e and e.count > 0 then out[#out + 1] = e end
        end
    end
    return out
end

local function oxCount(src, item)
    return F.toInt(guarded('ox_inventory GetItemCount', function()
        return exports.ox_inventory:GetItemCount(src, item)
    end)) or 0
end

function ox.add(src, _, item, count, meta)
    local can = guarded('ox_inventory CanCarryItem', function()
        return exports.ox_inventory:CanCarryItem(src, item, count, meta)
    end)
    if can == false then return false, 'inventory_full' end
    local ok, resp = guarded('ox_inventory AddItem', function()
        return exports.ox_inventory:AddItem(src, item, count, meta)
    end)
    if ok then return true end
    return false, oxReason(resp)
end

function ox.remove(src, _, item, count)
    if oxCount(src, item) < count then return false, 'not_enough' end
    local ok, resp = guarded('ox_inventory RemoveItem', function()
        return exports.ox_inventory:RemoveItem(src, item, count)
    end)
    if ok then return true end
    return false, oxReason(resp)
end

function ox.catalog()
    local items = guarded('ox_inventory Items', function() return exports.ox_inventory:Items() end)
    if type(items) ~= 'table' then error('ox_inventory Items returned no table', 0) end
    return items
end

function ox.exists(name)
    local def = guarded('ox_inventory Items', function() return exports.ox_inventory:Items(name) end)
    return def ~= nil
end

-- ---------------------------------------------------------------------------
-- qb-inventory (items live in Player.PlayerData.items; fields amount and info)
-- Item names are lowercased first: AddItem stores the name exactly as given (so 'WATER' would make a slot that
-- matches no definition) and GetItemCount compares names exactly.
-- ---------------------------------------------------------------------------

local qbi = { name = 'qb-inventory' }

function qbi.list(_, h)
    local out = {}
    local items = type(h) == 'table' and type(h.PlayerData) == 'table' and h.PlayerData.items or nil
    if type(items) ~= 'table' then return out end
    for _, it in pairs(items) do
        if type(it) == 'table' then
            local e = F.itemEntry(it.name, it.label, it.amount, it.slot, it.info)
            if e and e.count > 0 then out[#out + 1] = e end
        end
    end
    return out
end

local function qbCount(src, item)
    local n = guarded('qb-inventory GetItemCount', function()
        return exports['qb-inventory']:GetItemCount(src, item)
    end)
    return F.toInt(n) or 0
end

function qbi.add(src, _, item, count, meta, reason)
    item = item:lower()
    -- CanAddItem (qb-inventory 2.x) answers false, 'weight' or 'slots' when the item does not fit. Older copies may
    -- lack it, then AddItem decides alone.
    local okC, can, why = pcall(function() return exports['qb-inventory']:CanAddItem(src, item, count) end)
    if okC and can == false and (why == 'weight' or why == 'slots') then return false, 'inventory_full' end
    local ok = guarded('qb-inventory AddItem', function()
        return exports['qb-inventory']:AddItem(src, item, count, false, meta, reason)
    end)
    if ok then return true end
    return false, 'rejected'
end

-- Slots holding item, lowest first, with their amounts. Read from the handle taken for this request.
local function qbSlots(h, item)
    local out = {}
    local items = type(h) == 'table' and type(h.PlayerData) == 'table' and h.PlayerData.items or nil
    if type(items) ~= 'table' then return out end
    for key, it in pairs(items) do
        if type(it) == 'table' and type(it.name) == 'string' and it.name:lower() == item then
            local slot = F.toInt(it.slot) or F.toInt(key)
            local amount = F.toInt(it.amount) or 0
            if slot and amount > 0 then out[#out + 1] = { slot = slot, amount = amount } end
        end
    end
    table.sort(out, function(a, b) return a.slot < b.slot end)
    return out
end

-- RemoveItem without a slot only takes from the first slot that holds the item, so unique items spread over
-- several slots would fail. Remove slot by slot instead.
function qbi.remove(src, h, item, count, reason)
    item = item:lower()
    if qbCount(src, item) < count then return false, 'not_enough' end
    local slots = qbSlots(h, item)
    if #slots == 0 then
        -- No slot data on the handle: one call, qb-inventory picks the slot.
        local ok = guarded('qb-inventory RemoveItem', function()
            return exports['qb-inventory']:RemoveItem(src, item, count, false, reason)
        end)
        if ok then return true end
        return false, 'rejected'
    end
    local left = count
    for _, s in ipairs(slots) do
        if left <= 0 then break end
        local take = math.min(left, s.amount)
        local ok = guarded('qb-inventory RemoveItem', function()
            return exports['qb-inventory']:RemoveItem(src, item, take, s.slot, reason)
        end)
        if not ok then return false, left < count and 'partial' or 'rejected' end
        left = left - take
    end
    if left == 0 then return true end
    return false, left < count and 'partial' or 'not_enough'
end

-- catalog is nil: the framework items() is used (QB.Shared.Items).

-- ---------------------------------------------------------------------------
-- ESX built-in inventory (xPlayer methods)
-- ---------------------------------------------------------------------------

local esxi = { name = 'esx' }

local function xcall(h, method, ...)
    local f = F.need(h, method, 'xPlayer.' .. method)
    return guarded('xPlayer.' .. method, f, ...)
end

local function xCount(h, item)
    local it = xcall(h, 'getInventoryItem', item)
    if type(it) == 'table' then return F.toInt(it.count) or 0 end
    return 0
end

function esxi.list(_, h)
    local inv = xcall(h, 'getInventory')
    local out = {}
    if type(inv) ~= 'table' then return out end
    -- Array shape (default inventory) and slot-indexed shape both iterate with pairs.
    for _, it in pairs(inv) do
        if type(it) == 'table' then
            local e = F.itemEntry(it.name, it.label, it.count, it.slot, it.metadata)
            if e and e.count > 0 then out[#out + 1] = e end
        end
    end
    return out
end

function esxi.add(_, h, item, count, meta)
    -- xPlayer.addInventoryItem takes (itemName, count) only, so metadata would be dropped while the call succeeds.
    if type(meta) == 'table' and next(meta) ~= nil then return false, 'unsupported_metadata' end
    -- canCarryItem answers false for an unknown item, which would read as inventory_full.
    local esx = F.adapter('esx')
    if esx and esx.itemExists then
        local okE, known = pcall(esx.itemExists, item)
        if okE and known == false then return false, 'invalid_item' end
    end
    if F.callable(h.canCarryItem) then
        local can = xcall(h, 'canCarryItem', item, count)
        if can == false then return false, 'inventory_full' end
    end
    local before = xCount(h, item)
    xcall(h, 'addInventoryItem', item, count)
    if xCount(h, item) - before == count then return true end
    return false, 'rejected'
end

function esxi.remove(_, h, item, count)
    local before = xCount(h, item)
    if before < count then return false, 'not_enough' end
    xcall(h, 'removeInventoryItem', item, count)
    if before - xCount(h, item) == count then return true end
    return false, 'rejected'
end

F.registerInventory(ox)
F.registerInventory(qbi)
F.registerInventory(esxi)
