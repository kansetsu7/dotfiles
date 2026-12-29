# Migrating from iTerm2 + tmux to Rex

Status: this Mac and local `e3` are set up. See [Order](#order) for what is left.
Written 2026-12-29 against Rex 1.0.1.

## Goal

Rex runs on each Mac **and inside each dev container**. The four places become
four hosts in one Rex window, and tmux is no longer needed.

| Place | Today | After (Rex host) |
| --- | --- | --- |
| Local Mac | iTerm2 + tmux | This Mac |
| Local docker-dev | `e3` → tmux | `e3` |
| Remote Mac | ssh + tmux | `code-review-agent` (already works) |
| Remote docker-dev | ssh → docker → tmux | `e3-remote` |

What survives what:

| Event | Result |
| --- | --- |
| Quit Rex, close the lid, lose the network | Programs in the containers and on the remote Mac keep running |
| Container restarts or is recreated | Sessions, tabs, panes and folders come back; running programs don't |
| Pi / Claude after a container restart | Not resumed automatically: Rex turns that off for servers running as root. Resume them by hand |

A plain `docker exec -it e3 zsh` pane is not enough: new splits would open a Mac
shell, not a container shell.

## Step 1: docker-dev (e3 only)

e2 is shared with the team, so leave it alone.

### `src/build/edit/e3/rex-start` (new)

```sh
#!/bin/sh
set -e
umask 077
mkdir -p "$XDG_RUNTIME_DIR" /var/empty /root/.config/rex-ssh
[ -f /root/.config/rex-ssh/host_key ] || ssh-keygen -q -t ed25519 -N '' -f /root/.config/rex-ssh/host_key
exec rex server run
```

### `src/build/edit/e3/rex-sshd` (new)

```sh
#!/bin/sh
exec /usr/sbin/sshd -i \
  -h /root/.config/rex-ssh/host_key \
  -o AuthorizedKeysFile=/root/.config/rex-ssh/authorized_keys \
  -o PasswordAuthentication=no
```

### `src/build/edit/e3/Dockerfile` (append)

```dockerfile
RUN curl -fsSL https://pkgs.superlogical.com/rex/install.sh | sh -s -- --tarball
COPY --chmod=755 rex-start rex-sshd /usr/local/bin/
```

### `edit/e3/compose.yml` (add to the `edit` service, not `yolo`)

```yaml
    container_name: e3
    init: true
    restart: unless-stopped
    command: rex-start
    environment:            # merge into the existing block
      XDG_RUNTIME_DIR: /run/user/0
      COLORTERM: truecolor  # tmux-docker.conf sets this today
```

### `edit/e3/start.sh` (replace the last line)

```sh
docker compose up -d edit
```

### Why these settings

**`init: true`** runs a tiny init process as PID 1, with Rex under it. It cleans
up finished background processes (zombies) and passes on the stop signal, so
Rex can save its sessions on `docker stop`.

**`restart: unless-stopped`** starts the container again if it crashes or Colima
restarts, unless you stopped it yourself. Today `e3` lives and dies with one
terminal (`run -it --rm`); now it is a background service. Colima itself still
has to be running.

**`XDG_RUNTIME_DIR`** decides where Rex puts its control socket. It does not
change any mounts. `yolo` does not mount `~/.ssh` or the Docker socket today,
and still won't. The problem is indirect:

1. `edit` and `yolo` both mount the `e3-home` volume at `/root`.
2. By default Rex puts its socket in `/root/.local/state/rex/run/`, so `yolo`
   sees it too.
3. Anything that can open that socket can run commands **inside `edit`**, which
   does have your SSH keys and the Docker socket.

`/run/user/0` is private to each container, so `yolo` can't reach the socket.
Both cases were tested: with the default path a second container could open a
session in the first; with this setting it could not.

This closes only that route. `yolo` can still write to `e3-home` and
`~/.dotfiles`, for example `.zshrc`, which `edit` later runs. That is already
true today and is a separate decision.

## Step 2: connect the containers

`~/.ssh/configs/rex.conf` (already included by `~/.ssh/config`). No port is opened.

```sshconfig
Host e3
  User root
  RequestTTY no
  StrictHostKeyChecking accept-new
  ProxyCommand /opt/homebrew/bin/docker exec -i e3 rex-sshd

Host e3-remote
  User root
  RequestTTY no
  StrictHostKeyChecking accept-new
  ProxyCommand ssh -T code-review-agent@100.64.0.33 /opt/homebrew/bin/docker exec -i e3 rex-sshd
```

Authorize this Mac's key once per container (it is stored in `e3-home`):

```sh
cat ~/.ssh/id_ed25519.pub | docker exec -i e3 \
  sh -c 'umask 077; cat >> /root/.config/rex-ssh/authorized_keys'

cat ~/.ssh/id_ed25519.pub | ssh -T code-review-agent@100.64.0.33 \
  "/opt/homebrew/bin/docker exec -i e3 sh -c 'umask 077; cat >> /root/.config/rex-ssh/authorized_keys'"
```

Add the hosts. The socket path is required because of `XDG_RUNTIME_DIR`:

```sh
rex hosts add e3 ssh://e3/run/user/0/rex/server.sock
rex hosts add e3-remote ssh://e3-remote/run/user/0/rex/server.sock
rex hosts remove review-agent   # duplicate of code-review-agent
rex hosts check
```

If the app doesn't list them, use **Add Remote Host…** with the same addresses.

## Step 3: working style

**Advice: adopt Rex's own style and drop the tmux prefix.** Rex shortcuts use
`Cmd`, which terminal programs never see, so nothing clashes with nvim or the
shell and no prefix is needed.

### How Rex organizes work

Host → **session** (one project) → **tab** (one activity) → **pane** (things you
watch together).

Your tmux had one `work` session with 7 windows mixing four projects. In Rex:

| Session (host `e3`) | Tabs |
| --- | --- |
| `nerv_hk` | `dev` (split: nvim, pi, rails console), `servers` (split: rails, js, …) |
| `code-review-agent` | `dev` (split: nvim, pi) |
| `amoeba` | `dev` |
| `dotfiles` | `dev` |

- Keep splitting for work you use together. nvim + pi + rails console belong in
  one tab, as in tmux:

  ```text
  ┌──────────────┬──────────┐
  │ nvim         │ pi       │
  ├──────────────┤          │
  │ rails (,rc)  │          │
  └──────────────┴──────────┘
  ```

- Zoom (`Shift-Cmd-Enter`) when one pane needs the whole tab.
- Use a new tab for things you only check now and then, such as servers and logs.
- Use a floating pane for short jobs such as lazygit or lazydocker.
- Local Mac, `e3` and `e3-remote` are hosts in the same window, each with its own
  sessions. Switch with `Cmd-K`; start one on a chosen host with `Opt-Cmd-N`.

### Keys to learn

| Task | tmux today | Rex default |
| --- | --- | --- |
| Switch project | – | `Cmd-K` (sessions), `Cmd-P` (go to anything) |
| New session / on a chosen host | – | `Cmd-N` / `Opt-Cmd-N` |
| New tab | `` ` c `` | `Cmd-T` |
| Tab by number / next | `` ` 1 `` / `` ` space `` | `Cmd-1`…`9` / `Ctrl-Tab` |
| Split right / down / best fit | `` ` \ `` / `` ` - `` | `Cmd-D` / `Shift-Cmd-D` / `Cmd-Enter` |
| Move between panes | `Ctrl-h/j/k/l` | `Opt-Cmd-arrows`, or `Cmd-[` / `Cmd-]` |
| Back to the previous place | `` ` ` `` / `` ` l `` | `Opt-Cmd-[` |
| Zoom | `` ` m `` | `Shift-Cmd-Enter` |
| Float a pane | – | `Opt-Cmd-Enter` |
| Copy mode (`v`, `y`, `/` work) | `` ` v `` | `Shift-Cmd-C` |
| Previous prompt | – | `Cmd-Up` |
| Sidebar / activity | – | `Cmd-/` / `Cmd-.` |
| Everything else | – | `Shift-Cmd-P` |

`Ctrl-h/j/k/l` still moves across nvim splits and panes, as in tmux:

- Rex (`rex/.config/rex/init.lua`) moves focus, or passes the key to the program
  if the pane runs nvim, fzf, tmux, docker or ssh.
- nvim (`lua/config/navigate.lua`) hands focus back to Rex at the edge of its
  splits, and stays put while its pane is zoomed.
- As in tmux, `Ctrl-l` in a shell moves right; it does not clear the screen.

### Config: only what Rex has no key for

The `rex` stow package adds `Ctrl-h/j/k/l` (above), `Ctrl-Cmd-arrows` to resize
and `Ctrl-Cmd-=` to balance. Both install scripts stow it.
Each Rex server reads its own copy; run `rex config reload` on that machine
after a change. Use the defaults for two weeks before adding more.

### Layout helper (replaces `tx`, tmuxinator `work`, `start_all_server`)

Example for `zsh/.zshrc_configs/docker/.zshrc_helper`; adjust the commands:

```zsh
work() {
  local dir=/proj/nerv_hk s w b
  s=$(rex new nerv_hk -c $dir --window edit --json | jq -r .session_id)
  rex window new -s $s agent -c $dir --focus=false --json > /dev/null
  w=$(rex window new -s $s servers -c $dir --focus=false --json)
  b=$(jq -r '.block_ids[0]' <<< $w)
  rex split -s $s -b $b --split=below -c $dir --focus=false --json > /dev/null
  rex send -s $s -b $b 'rc' && rex send-key -s $s -b $b enter
}
```

You rarely need it: sessions persist, so a layout is built once.

### Removing tmux

Pairing is not its only user, but everything else has a replacement:

| Uses tmux | Action |
| --- | --- |
| `pairh`, `pairg`, `docker-attach` | Delete |
| `tx`, `start_all_server`, `t` / `work` / `deploy` aliases, `tmuxinator/work.yml` | Delete (see helper above) |
| `FZF_TMUX=1` in `.zshrc` | Delete; fzf already ignores it outside tmux |
| `tmux` calls in `sc()` | Delete; already skipped outside tmux |
| nvim runner: `<leader>ar/kr/ur/sl/rc`, `:RedoMigration` and vim-test (`<leader>t*`) | **Done** in `lua/config/runner.lua`: uses tmux inside tmux, Rex otherwise. When tmux goes, delete its `in_tmux()` branches, the `"vtr"` strategy in `keymaps.lua` and the `vim-tmux-runner` plugin |
| nvim `nvim-tmux-navigation` | **Done** for `Ctrl-h/j/k/l` in `lua/config/navigate.lua`. When tmux goes, delete its tmux branch, the plugin, and the `Ctrl-\\` and `Ctrl-Space` maps |
| `install/docker.zsh`, `install/mac_os.zsh` | Remove the `tmux` stow entry and the tpm block; remove `tmux` from the Mac `brew install` |

The tmux binary stays in the e3 image because it comes from the shared e2
`Dockerfile`. It is harmless there.

### Agents (optional)

`rex skill setup` teaches Claude Code and Pi to open tabs and read panes. It
edits `~/.claude/settings.json`, which is stowed, so expect a diff in this repo.
Preview with `rex skill setup --dry-run`.

## Step 4: Rex app settings

- Font: Hack Nerd Font Mono, 18 pt. Import the iTerm2 colours under Themes.
- Terminal → Permissions → **Clipboard read access**: allow, or pasting in nvim
  may prompt or hang.

Rex saves these in macOS preferences (`com.superlogical.rex`), not in
`init.lua`, so stow does not carry them. They belong to the app, so they apply to
every host shown in it; set them again only on a Mac where you use the app itself.

## Order

- [x] 1. Apply step 4 and use Rex for the local and remote Mac.
- [x] 2. Add the `rex` stow package, with `Ctrl-h/j/k/l` moving across nvim
      splits and Rex panes, and learn the default keys.
- [x] 3. Apply steps 1 and 2 to local `e3`.
      After each container start, open one pane first and enter the GPG
      passphrase; until then every new shell asks for it.
- [x] 4. Rewrite the nvim runner shortcuts for Rex (works in tmux too until then).
- [ ] 5. Remote Mac: update dotfiles; switch docker-dev from `master` to
      `feature/docker-dev-e3` (e3 doesn't exist on `master`); create the empty
      `development-cache-amoeba` and `development-cache-angel` volumes, run e3's
      `1-build.sh` and `2-config.sh`, start `e3`, then do step 2 for `e3-remote`.
- [ ] 6. After two good weeks, remove tmux from dotfiles and uninstall iTerm2.
- [ ] 7. **Final: tutorial on Rex sessions, tabs and splits**, given by the agent
      once everything above is done. Hands-on, using the real setup:
  - when to use a host, session, tab, split or floating pane
  - building the daily `nerv_hk` layout: nvim + pi + rails console
  - moving between, resizing, zooming and rearranging panes
  - working on the local Mac, `e3` and `e3-remote` at the same time
  - seeing which agent needs attention, and what survives a disconnect or restart
  - the nvim runner shortcuts in Rex

To go back before order step 6: run `docker rm -f e3`, revert the e3 changes,
rebuild, and run `e3`.

## Tested and not tested

Tested locally in throwaway containers built from `abagile/edit3`:

- Rex installs and runs, using the scripts and compose settings above
- Connecting from this Mac through `docker exec`, with the real `~/.ssh/config`
- Sessions restored after a restart and after recreating the container
- The `yolo` socket problem and its fix
- The layout helper's `rex` commands
- The nvim runner shortcuts on this Mac, in both Rex and tmux
- `Ctrl-h/j/k/l` on this Mac (Rex and tmux) and inside `e3`
- The real `e3`: connects from Rex, and `yolo` cannot reach its socket
- The finished local setup, checked by hand in the app

Not tested:

- The full `e3-remote` connection (only that Docker answers over SSH)
- Pasting images. Locally the existing `socat` bridge should still work; on the
  remote it would read the remote Mac's clipboard, not yours

## References

- [What's Rex](https://www.superlogical.com/rex/docs/what-is-rex)
- [Session restore](https://www.superlogical.com/rex/docs/features/session-restore)
- [Remote access](https://www.superlogical.com/rex/docs/linux/remote-access)
- [Installing on Linux, including Alpine](https://www.superlogical.com/rex/docs/linux/installation)
- [Mac actions and default keys](https://www.superlogical.com/rex/docs/reference/mac-actions)
