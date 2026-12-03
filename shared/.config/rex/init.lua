-- ctrl-hjkl moves between Rex blocks, but passes through to (n)vim so it can
-- move between its own splits first. Nvim calls `rex focus` at its edge (see
-- nvim/plugin/navigation.lua). Same idea as paul-enz/vim-rex-navigator.
local vim_names = { vim = true, nvim = true, view = true, vimdiff = true }

local function in_vim()
	local ok, proc = pcall(rex.block.call, "com.superlogical.terminal", "process")
	local fg = ok and proc and proc.foreground
	return fg ~= nil and (vim_names[fg.name] or vim_names[fg.argv0]) == true
end

for key, direction in pairs({ ["ctrl+h"] = "left", ["ctrl+j"] = "down", ["ctrl+k"] = "up", ["ctrl+l"] = "right" }) do
	rex.bind(key, function(ctx)
		if in_vim() then
			return false
		end
		rex.call("session.focus_direction", { session_id = ctx.session_id, direction = direction })
		return true
	end)
end

-- Annotate: select text in a pane, press ctrl+space then a, write a note in the
-- floating prompt, press Enter. The quote and the note are pasted into the
-- pane's input (Claude Code shows it as pasted text). Nothing is submitted.
-- Works for panes on remote hosts too (e.g. gondor): the prompt runs there.
-- See annotate/runner.lua and annotate/tui.py.
do
	local config_dir = (os.getenv("XDG_CONFIG_HOME") or (os.getenv("HOME") .. "/.config")) .. "/rex"
	local rex_bin = "rex"
	for _, path in ipairs({
		os.getenv("HOME")
			.. "/Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex",
		"/usr/bin/rex",
	}) do
		local f = io.open(path, "r")
		if f then
			f:close()
			rex_bin = path
			break
		end
	end

	rex.action({
		name = "annotate_selection",
		title = "Annotate: Paste Selection with a Note into This Pane",
		run = function(ctx)
			if not ctx.block_id or ctx.block_id == "" then
				return
			end
			rex.client.queue("pane.copy")
			-- Detached so the key handler returns at once. The runner logs to
			-- ~/.local/state/rex-annotate/runner.log.
			rex.exec.start({
				rex_bin,
				"do",
				config_dir .. "/annotate/runner.lua",
				"session_id=" .. tostring(ctx.session_id),
				"block_id=" .. ctx.block_id,
				"server=" .. (type(ctx.server) == "string" and ctx.server or ""),
				"delay_ms=120",
			}, { detach = true })
		end,
	})
	rex.bind("ctrl+space>a", "annotate_selection")
end

-- rq: task queue palette actions (Queue: Tasks…, Groups…, Add Command…)
-- Loaded only on machines that have the rq checkout.
do
	local rq_actions = os.getenv("HOME") .. "/code/laulauland/rq/rq_actions.lua"
	local f = io.open(rq_actions, "r")
	if f then
		f:close()
		dofile(rq_actions)
	end
end
