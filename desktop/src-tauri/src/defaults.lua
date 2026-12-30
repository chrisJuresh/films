-- Loaded into mpv by the desktop app. Sets each group of options in DEFAULTS, unless
-- the user's own mpv config sets one of them. (On the command line, ours would win.)
local theirs = {}
local config = io.open(mp.find_config_file("mpv.conf") or "")
if config then
    for line in config:lines() do
        local name = line:match("^[^%w#]*([%w-]+)")
        if name then theirs[(name:gsub("^no%-", ""))] = true end
    end
    config:close()
end

-- Comparing with mpv's default also catches options set elsewhere, e.g. in an include.
local function untouched(name)
    return not theirs[name]
        and mp.get_property(name) == mp.get_property("option-info/" .. name .. "/default-value")
end

for _, group in ipairs(DEFAULTS) do
    local free = true
    for name in pairs(group) do free = free and untouched(name) end
    if free then
        for name, value in pairs(group) do mp.set_property(name, value) end
    end
end
