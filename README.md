# dotfiles

## 🔧Installation

install `zsh` first, and set `zsh` as your default shell

`chsh -s /bin/zsh`

then run:

`git clone git@github.com:kansetsu7/dotfiles.git ~/.dotfiles`

Scripts and configs expect the repo at `~/.dotfiles`. To keep it elsewhere,
symlink it, e.g. `ln -s proj/.dotfiles ~/.dotfiles`.

### Mac OS

`~/.dotfiles/install/mac_os.zsh`

### Docker (Alpine Linux)

`~/.dotfiles/install/docker.zsh`

