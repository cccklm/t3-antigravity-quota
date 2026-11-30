// 假 CLI：打完 JSON 之后不退出，还一直占着 stdout（模拟 agy 1.5.16 的真实行为）。
// 用来验证 runCli 会凭「完整 JSON + 静默」提前收尾，而不是等到超时。
process.stdout.write('{"status": "SUCCESS", "num_turns": 0}\n');
setInterval(() => {}, 1000);
