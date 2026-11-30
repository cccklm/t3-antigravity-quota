// 假 CLI：正常退出，stdout/stderr 各写一点。
process.stdout.write('{"ok":true}\n');
process.stderr.write('warn\n');
process.exit(0);
