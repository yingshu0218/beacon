#!/bin/bash
set -euo pipefail

download_package() (
  local stage
  stage=$(mktemp "$package_dir/.beacon-dsh.XXXXXX")
  trap 'if [[ -f "$stage" ]]; then unlink "$stage"; fi' EXIT

  curl -q -fsS --proto '=https' --connect-timeout 10 --max-time 60 \
    "$download_url" -o "$stage"
  if ! package_matches "$stage"; then
    printf '%s\n' 'Beacon 插件安装包校验失败。' >&2
    return 1
  fi
  mv -f "$stage" "$package"
)

package_matches() {
  local checksum
  checksum=$(shasum -a 256 < "$1") && [[ ${checksum%% *} == "$expected_checksum" ]]
}

main() {
  local version=1.30.0
  local expected_checksum=9775d22e43f6f67b445345d4ff65ba31c3cbb21ff6ed68d103964f5641da8c69
  local cli=${BEACON_DSH_CLI:-'/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'}
  local profile=${BEACON_DSH_PROFILE:-desktop}
  local package_dir=${BEACON_DSH_PACKAGE_DIR:-"$HOME/.dsh/beacon/packages"}
  local filename="beacon-dsh-plugin-$version.tgz"
  local download_url="https://test.fpigeon.fun/downloads/beacon-dsh/$filename"
  local package="$package_dir/$filename"

  if [[ ! -x "$cli" ]]; then
    printf '找不到 DeepSeek Harness 命令行：%s\n' "$cli" >&2
    return 1
  fi
  if [[ $package_dir != /* ]]; then
    printf '%s\n' 'Beacon 插件安装包目录必须使用绝对路径。' >&2
    return 1
  fi

  umask 077
  mkdir -p "$package_dir"
  if [[ ! -f "$package" ]] || ! package_matches "$package"; then
    download_package
  fi

  "$cli" plugin --profile "$profile" add "$package"
  printf 'Beacon DSH 插件 %s 已安装。请重启 DeepSeek Harness。\n' "$version"
}

main
