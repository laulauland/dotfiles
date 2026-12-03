-- Detached runner for the annotate binding in init.lua.
--
-- Run as: rex do runner.lua session_id=... block_id=... [server=...] [delay_ms=...]
--
-- `rex do` runs this script on the machine of the Rex app (where the clipboard
-- is), and its API calls go to the server that owns the pane. That can be a
-- remote host from `rex hosts`. The script:
--   1. Reads the selection that pane.copy put on the clipboard.
--   2. Opens a floating layer on the pane's server that runs tui.py there.
-- tui.py asks for the note and pastes "quote + note" into the pane itself, so
-- nothing has to pass back to this machine.

local TERMINAL = "com.superlogical.terminal"

local args = rex.args or {}
local session_id, block_id = args.session_id, args.block_id

local state_dir = (os.getenv("XDG_STATE_HOME") or (os.getenv("HOME") .. "/.local/state")) .. "/rex-annotate"

local function log(ret)
  rex.exec({ "mkdir", "-p", "-m", "700", state_dir })
  local f = io.open(state_dir .. "/runner.log", "a")
  if f then
    f:write(os.date("%Y-%m-%d %H:%M:%S "), tostring(block_id), " ", rex.json.encode(ret), "\n")
    f:close()
  end
  return ret
end

-- Find the server that has this pane: the hinted host, this server, or any host.
local function owner_api()
  local probe = { session_id = session_id, block_id = block_id, args = {} }
  local function try(api)
    pcall(api.call, "session.attach", { session_id = session_id })
    local ok, proc = pcall(api.call, TERMINAL .. ".process", probe)
    return ok and proc ~= nil
  end
  local candidates = {}
  if args.server and args.server ~= "" then
    candidates[#candidates + 1] = args.server
  end
  candidates[#candidates + 1] = false
  for _, label in ipairs(rex.servers()) do
    if label ~= args.server then
      candidates[#candidates + 1] = label
    end
  end
  for _, label in ipairs(candidates) do
    local ok, api = pcall(function()
      return label and rex.server(label) or rex
    end)
    if ok and api and try(api) then
      return api, label
    end
  end
  return nil
end

local function run()
  if not session_id or session_id == "" or not block_id or block_id == "" then
    return { ok = false, err = "session_id and block_id are required" }
  end

  local delay_ms = tonumber(args.delay_ms) or 0
  if delay_ms > 0 then
    rex.sleep(delay_ms / 1000)
  end

  local clip = rex.exec({ "/usr/bin/env", "LC_ALL=en_US.UTF-8", "pbpaste" }, { timeout = 2 })
  local excerpt = (clip.ok and clip.stdout or "")
  -- Terminal selections carry trailing spaces on each line and blank edges.
  excerpt = excerpt:gsub("[ \t]+\n", "\n"):gsub("[ \t]+$", ""):gsub("^\n+", ""):gsub("\n+$", "")
  if excerpt == "" then
    return { ok = false, err = "empty_selection" }
  end

  local api, host = owner_api()
  if not api then
    return { ok = false, err = "pane_not_found" }
  end

  -- $HOME differs per machine, so a shell finds tui.py and uv on the pane's host.
  local layer, lerr = api.call("session.new_layer", {
    session_id = session_id,
    bounds = { 0.15, 0.2, 0.7, 0.5 },
    focus = true,
    layout = {
      block = {
        flavor = TERMINAL .. ".shell",
        label = "Annotate",
        options = {
          interactive = false,
          command = {
            "sh",
            "-c",
            'exec uv run --script --quiet "$HOME/.config/rex/annotate/tui.py" "$@"',
            "annotate",
            session_id,
            block_id,
            excerpt,
          },
          exit = { on_completion = true, quick_exit_threshold_ms = 0 },
        },
      },
    },
  })
  if not layer then
    return { ok = false, host = host or "local", err = "new_layer failed: " .. tostring(lerr) }
  end
  return { ok = true, host = host or "local" }
end

local ok, ret = pcall(run)
if not ok then
  ret = { ok = false, err = tostring(ret) }
end
return log(ret)
