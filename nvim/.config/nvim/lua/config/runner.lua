-- Runner pane: a terminal pane next to nvim that receives commands and lines.
-- Inside tmux this delegates to vim-tmux-runner; otherwise it drives Rex.
-- Once tmux is gone, drop the `in_tmux()` branches and the plugin.
local M = {}

-- Same as VTR's default: clear the input line, then the screen.
local CLEAR = "\21\12"

local runner = nil

local function in_tmux()
  return vim.env.TMUX ~= nil and vim.env.TMUX ~= ""
end

local function notify(message)
  vim.notify("Runner: " .. message, vim.log.levels.ERROR)
end

local function rex(...)
  if not vim.env.REX_BLOCK or vim.fn.executable("rex") == 0 then
    notify("not inside tmux or Rex")
    return nil
  end
  local result = vim.system({ "rex", ... }, { text = true }):wait()
  if result.code ~= 0 then
    return nil, vim.trim(result.stderr)
  end
  return result.stdout
end

local function rex_json(...)
  local out, err = rex(...)
  if not out then
    return nil, err
  end
  return vim.json.decode(out)
end

local function runner_alive()
  return runner ~= nil and rex("block", "inspect", runner, "--json") ~= nil
end

local function send_raw(text)
  local _, err = rex("send", "-b", runner, "--", text)
  if err then
    notify(err)
  end
end

-- Other panes in nvim's own tab, in layout order.
local function sibling_panes()
  local own = vim.env.REX_BLOCK
  local listing, err = rex_json("block", "ls", "--json")
  if not listing then
    return nil, err
  end
  local window
  for _, block in ipairs(listing.blocks) do
    if block.block_id == own then
      window = block.window_id
    end
  end
  return vim.tbl_filter(function(block)
    return block.window_id == window and block.block_id ~= own
  end, listing.blocks)
end

local function describe(block)
  local process = rex_json("block", "call", "-b", block.block_id, "process")
  local foreground = process and process.foreground or {}
  local program = vim.fs.basename(foreground.argv0 or foreground.name or block.label):gsub("^%-", "")
  return ("%s  %s"):format(program, vim.fn.fnamemodify(foreground.cwd or "", ":~"))
end

function M.open(opts)
  opts = opts or {}
  if in_tmux() then
    vim.fn.execute(("VtrOpenRunner {'orientation': 'v', 'percentage': %d, 'cmd': '%s'}"):format(
      opts.ratio or 20, opts.cmd or ""))
    return
  end
  if runner_alive() then
    return
  end
  local split, err = rex_json("split", "-b", vim.env.REX_BLOCK or "", "--split=below",
    "--ratio", tostring(opts.ratio or 20), "--focus=false", "-c", vim.fn.getcwd(), "--json")
  if not split then
    if err then
      notify(err)
    end
    return
  end
  runner = split.block_ids[1]
  if opts.cmd then
    send_raw(opts.cmd .. "\r")
  end
end

function M.send(command)
  if in_tmux() then
    vim.fn.VtrSendCommand(command, 1)
    return
  end
  M.open()
  if runner then
    send_raw(CLEAR .. command .. "\r")
  end
end

function M.send_lines(first, last)
  if in_tmux() then
    vim.cmd(("%d,%dVtrSendLinesToRunner"):format(first, last))
    return
  end
  if not runner_alive() then
    runner = nil
    notify("no pane attached")
    return
  end
  local lines = {}
  for _, line in ipairs(vim.api.nvim_buf_get_lines(0, first - 1, last, false)) do
    local stripped = line:gsub("^%s+", "")
    if stripped ~= "" then
      table.insert(lines, stripped .. "\r")
    end
  end
  if #lines > 0 then
    send_raw(table.concat(lines))
  end
end

function M.attach()
  if in_tmux() then
    vim.fn.system({ "tmux", "display-panes" })
    vim.cmd("VtrAttachToPane")
    return
  end
  local panes, err = sibling_panes()
  if not panes then
    if err then
      notify(err)
    end
    return
  end
  if #panes == 0 then
    notify("no other pane in this tab")
    return
  end
  local function attach(block)
    if block then
      runner = block.block_id
      vim.notify("Runner pane set to: " .. describe(block))
    end
  end
  if #panes == 1 then
    attach(panes[1])
  else
    vim.ui.select(panes, { prompt = "Runner pane:", format_item = describe }, attach)
  end
end

function M.unset()
  if in_tmux() then
    vim.cmd("VtrUnsetRunnerPane")
  end
  runner = nil
end

function M.kill()
  if in_tmux() then
    vim.cmd("VtrKillRunner")
    return
  end
  if not runner_alive() then
    runner = nil
    notify("no pane attached")
    return
  end
  rex("block", "close", runner)
  runner = nil
end

return M
