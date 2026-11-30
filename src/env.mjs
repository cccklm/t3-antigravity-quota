// 给 CLI 的环境变量：白名单式重建，而不是从当前进程删几个。
//
// 两条经验（都在本机实测过，记录在 README 的「实测记录」里）：
// 1) 白名单必须留下代理变量。完全不带代理时 agy 1.5.16 的 /usage 会卡到 60 秒都不返回；
//    只带 HTTPS_PROXY（或它的小写形式）就 6 秒正常返回。代理里可能有凭据，所以这里只透传、
//    绝不打印值，日志/状态里只出现变量名。
// 2) HOME/USERPROFILE 只影响一部分路径。CLI 的「数据目录」还会用 USERPROFILE 之外的
//    TEMP/TMP/APPDATA/LOCALAPPDATA 来找，所以这些也必须指到项目 data 下，否则会写 C:。
//    PyInstaller 单文件解包用 Windows 的 TEMP，T3 自己也提示过会解包约 1 GB，不设就会落在 C:。

const PRESERVE = new Set([
  // 系统与可执行环境
  "PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "COMSPEC", "DRIVERDATA",
  "PROCESSOR_ARCHITECTURE", "PROCESSOR_IDENTIFIER", "NUMBER_OF_PROCESSORS", "OS", "LANG", "LC_ALL",
  "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "COMMONPROGRAMFILES", "PROGRAMW6432",
  // 网络与证书：CLI 要访问 Google 端点的额度接口，缺代理会直接卡死；企业证书也在这里
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "NODE_USE_ENV_PROXY",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "NODE_EXTRA_CA_CERTS",
]);

// 这些绝不交给 CLI：T3/MCP 的鉴权变量、其它模型的 API key、会改变 CLI 数据目录的变量、
// 以及所有「看起来像账号或密钥」的东西。DROP 优先于 PRESERVE。
const DROP = new RegExp(
  "^(" +
    [
      "AGY_ACP_\\w*", // 指向 T3 的 ACP 网关/项目
      "T3_ACP_\\w*", "T3_\\w*", "T3X_\\w*", "DSH_\\w*", "MAGPIE_\\w*", "ELECTRON_RUN_AS_NODE",
      "GEMINI_API_KEY", "GEMINI_HOME", "GOOGLE_\\w*", "GCLOUD_\\w*", "CLOUDSDK_\\w*", "GOOGLE_APPLICATION_CREDENTIALS",
      "GEMINI_\\w*", "VERTEX_\\w*", "ANTHROPIC_\\w*", "OPENAI_\\w*",
      "USERNAME", "USERDOMAIN", "LOGONSERVER", "HOMEDRIVE", "HOMEPATH", "HOMESHARE",
      "\\w*(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_KEY|APIKEY)\\w*",
    ].join("|") +
    ")$",
  "i",
);

/** 只要系统类变量；返回新对象，不改 process.env。 */
export function baseEnv(base = process.env) {
  const env = {};
  for (const [k, v] of Object.entries(base ?? {})) {
    if (typeof v !== "string") continue;
    if (DROP.test(k)) continue;
    if (PRESERVE.has(k.toUpperCase())) env[k] = v;
  }
  return env;
}

/** 环境里带了哪些网络相关变量（只给名字，用于 status/排查）。 */
export function describeNetworkEnv(env) {
  return Object.keys(env).filter((k) => /^(https?|all|no)_proxy$|^node_use_env_proxy$|^ssl_cert_file$|^node_extra_ca_certs$|^requests_ca_bundle$/i.test(k));
}

/**
 * CLI 的实际环境。
 * home: D: 沙箱里的 HOME/USERPROFILE
 * dirs: { temp, appData, localAppData, cache } 之类的 D: 目录（都由 sandbox 推导）
 */
export function cliEnv({ base = process.env, home, dirs = {} }) {
  const env = baseEnv(base);
  env.HOME = home;
  env.USERPROFILE = home; // Windows 上 CLI 解析 home 的另一个入口
  if (dirs.temp) {
    // 子进程解包、临时文件、崩溃转储都落这里；不设就会落到 C:\Users\<用户>\AppData\Local\Temp。
    env.TEMP = dirs.temp;
    env.TMP = dirs.temp;
  }
  if (dirs.appData) env.APPDATA = dirs.appData; // Configure/缓存目录的另一半
  if (dirs.localAppData) env.LOCALAPPDATA = dirs.localAppData; // 同上；两者要一起设，只设一个仍会写 C:
  env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "1"; // 只读沙箱里的令牌文件，不碰系统钥匙串里的默认账号
  env.AGY_CLI_DISABLE_AUTO_UPDATE = "true"; // 读额度不能顺手升级到未经测试的版本
  env.BROWSER = "false";
  env.SSH_CONNECTION = "127.0.0.1 0 127.0.0.1 0"; // 登录失效时走无浏览器路径，而不是弹窗
  return env;
}

/** 本进程自己 spawn 的系统工具（powershell/icacls）只需要这些，也不需要代理。 */
export function toolEnv(base = process.env) {
  const env = {};
  for (const k of ["PATH", "Path", "PATHEXT", "SystemRoot", "WINDIR", "COMSPEC", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA"]) {
    if (typeof base?.[k] === "string") env[k] = base[k];
  }
  return env;
}

export const __internals = { PRESERVE, DROP };
