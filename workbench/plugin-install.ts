const version = '1.29.1';

export function pluginInstallInstruction(origin: string): string {
  const base = new URL('/downloads/beacon-dsh/', origin).href;
  return '请使用本机 Shell 安装 Beacon 插件 ' + version
    + '：Windows 下载并运行 ' + base + 'install-' + version + '.ps1'
    + '，macOS 下载并用 Bash 运行 ' + base + 'install-' + version + '.sh'
    + '。使用当前 DeepSeek Harness 的 DSH 命令和 Profile（默认 desktop），安装成功后告诉我重启 DeepSeek Harness。';
}
