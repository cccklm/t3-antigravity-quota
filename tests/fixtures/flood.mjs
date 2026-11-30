// 假 CLI：一直往 stdout 灌数据，用来验证输出上限。
const chunk = "x".repeat(8192);
setInterval(() => process.stdout.write(chunk), 5);
