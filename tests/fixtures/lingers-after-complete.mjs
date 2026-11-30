// 假 CLI：先输出一整段可解析 JSON（但还留着 stdout 不放），然后一直活着。
// 用来验证 runCli 早退收树之后「调用方拿到结果时子进程已经退出」——
// 否则调用方紧接着去删认证副本，会被还活着的 CLI 占住（Windows 上就是删不掉）。
process.stdout.write('{"status": "SUCCESS", "num_turns": 0, "usage": {"total_tokens": 0}}\n');
setInterval(() => {}, 1000);
