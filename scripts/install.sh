#!/bin/sh
# Installs the `yap` command from a GitHub release. Run it again to upgrade the
# command; instances keep their own server and move with `yap upgrade`.
#
#   curl -fsSL https://github.com/yap-tools/yap-core/releases/latest/download/install.sh | bash
#
# Needs Linux or macOS, with Node 22+ and its npm. npm only installs the
# release's yap-cli.tgz by URL: no registry package, no npm account. It never
# uses sudo, never installs Node and never edits a shell profile.
#
#   YAP_VERSION=v0.10.0      install that release instead of the latest
#   YAP_INSTALL_PREFIX=dir   install under dir (the command lands in dir/bin)
#
# Everything is inside main, called on the last line, so a download that is cut
# off runs nothing.

main() {
  set -eu

  fail() {
    printf 'yap: %s\n' "$@" >&2
    exit 1
  }

  releases=https://github.com/yap-tools/yap-core/releases
  version=${YAP_VERSION:-latest}
  case $version in
    latest) url=$releases/latest/download/yap-cli.tgz ;;
    [0-9]*) url=$releases/download/v$version/yap-cli.tgz ;;
    *) url=$releases/download/$version/yap-cli.tgz ;;
  esac

  os=$(uname -s)
  case $os in
    Linux | Darwin) ;;
    *) fail "this script supports Linux and macOS. Elsewhere, with Node 22+: npm install -g $url" ;;
  esac

  need_node() {
    printf 'yap: Node 22 or newer, with npm, is needed: %s. Get it from one of:\n' "$1" >&2
    printf '  https://nodejs.org\n' >&2
    printf '  nvm: https://github.com/nvm-sh/nvm, then: nvm install 22\n' >&2
    if [ "$os" = Darwin ]; then
      printf '  Homebrew: brew install node@22 (then follow its note about PATH)\n' >&2
    else
      printf '  NodeSource (Debian, Ubuntu): https://github.com/nodesource/distributions\n' >&2
    fi
    printf 'Then run this again.\n' >&2
    exit 1
  }

  command -v node >/dev/null 2>&1 || need_node "node was not found"
  node_version=$(node --version) || node_version=unknown
  major=${node_version#v}
  major=${major%%.*}
  case $major in
    '' | *[!0-9]*) need_node "node --version says $node_version" ;;
  esac
  [ "$major" -ge 22 ] || need_node "this is $node_version"
  command -v npm >/dev/null 2>&1 || need_node "npm was not found"

  # True when files can be created in $1, or in the nearest parent that exists.
  writable() {
    dir=$1
    while [ ! -e "$dir" ]; do
      dir=${dir%/*}
      [ -n "$dir" ] || dir=/
    done
    [ -d "$dir" ] && [ -w "$dir" ] && [ -x "$dir" ]
  }

  prefix=${YAP_INSTALL_PREFIX:-}
  forced=$prefix
  if [ -n "$prefix" ]; then
    case $prefix in
      /*) ;;
      *) prefix=$PWD/$prefix ;;
    esac
    prefix=${prefix%/}
  else
    prefix=$(npm prefix -g) || fail "\`npm prefix -g\` failed"
    # The two places a global install writes to.
    if ! writable "$prefix/lib/node_modules" || ! writable "$prefix/bin"; then
      [ -n "${HOME:-}" ] || fail "$prefix is not writable and HOME is not set: set YAP_INSTALL_PREFIX"
      printf 'The global npm prefix (%s) is not writable: installing into ~/.local\n' "$prefix"
      prefix=$HOME/.local
      forced=$prefix
    fi
  fi
  bin=$prefix/bin

  printf 'Installing the yap command from %s\n' "$url"
  set -- --no-fund --no-audit --no-update-notifier --loglevel=error "$url"
  [ -z "$forced" ] || set -- --prefix "$prefix" "$@"
  npm install -g "$@" >/dev/null || fail "npm could not install $url (its error is above)"

  installed=$("$bin/yap" version) || fail "installed, but \`$bin/yap version\` failed"
  printf 'Installed yap %s at %s\n' "$installed" "$bin/yap"

  found=$(command -v yap) || found=
  case $found in
    '' | "$bin/yap" | "$bin//yap") ;;
    *) printf 'Note: the yap on your PATH is %s, not the one just installed.\n' "$found" ;;
  esac

  case :$PATH: in
    *:"$bin":* | *:"$bin"/:*) ;;
    *)
      # Escaped, so a double-quoted copy of the path is read back literally.
      literal() { printf '%s' "$1" | sed 's/[\\"$`]/\\&/g'; }
      shown=$(literal "$bin")
      if [ -n "${HOME:-}" ]; then
        case $bin in
          "$HOME"/*) shown="\$HOME/$(literal "${bin#"$HOME"/}")" ;;
        esac
      fi
      line="export PATH=\"$shown:\$PATH\""
      # shellcheck disable=SC2088 # the ~ is for the reader, not for the shell
      case ${SHELL:-} in
        */zsh) profile='~/.zshrc' ;;
        */bash)
          # macOS terminals start login shells, which skip .bashrc. They read
          # .profile only while there is no .bash_profile, so do not add one
          # beside it.
          if [ "$os" != Darwin ]; then
            profile='~/.bashrc'
          elif [ -f "${HOME:-}/.profile" ] && [ ! -f "${HOME:-}/.bash_profile" ]; then
            profile='~/.profile'
          else
            profile='~/.bash_profile'
          fi
          ;;
        */fish)
          profile='~/.config/fish/config.fish'
          line="fish_add_path \"$shown\""
          ;;
        *) profile='~/.profile' ;;
      esac
      printf '%s is not on your PATH. Add this line to %s, then open a new shell:\n' "$bin" "$profile"
      printf '  %s\n' "$line"
      ;;
  esac

  printf 'Next: yap create my-yap\n'
}

main "$@"
