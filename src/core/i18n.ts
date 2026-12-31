// User-facing messages produced by the core and host layers.
//
// Chinese is the product's default language, so every `zh` value reproduces the
// original message byte for byte. English is selected per request from the
// `Accept-Language` header the renderer sends (or `LOOMA_LOCALE` for a headless
// run), which keeps the host free of any renderer dependency.
export type CoreLocale = 'zh' | 'en';

const zh = {
  // --- built-in agent catalog -------------------------------------------------
  'catalog.desc.claudeCode': 'Anthropic 的终端编码智能体。',
  'catalog.desc.codex': 'OpenAI 的终端编码智能体。',
  'catalog.desc.gemini': 'Google 的终端 AI 助手。',
  'catalog.desc.opencode': '开源的终端智能体，可接多种模型服务商。',
  'catalog.desc.qwen': 'Qwen 团队的终端编码智能体。',
  'catalog.desc.kimi': '月之暗面的终端智能体。',
  'catalog.desc.pi': '开源的终端编码智能体（pi-mono 项目）。',
  'catalog.desc.codebuddy': '腾讯的终端 AI 助手。',
  'catalog.desc.grok': 'xAI 的 Grok 命令行客户端。',
  'catalog.desc.dsh': '本机正在使用的智能体运行时。',
  'catalog.desc.hermesAgent': 'Nous Research 的开源智能体（MIT），自带工具与记忆，需自备模型服务商的 key。',
  'catalog.desc.copilot': 'GitHub 的终端编码智能体，需 Copilot 订阅或自备模型服务商。',
  'catalog.desc.cline': '开源终端编码智能体，可接多种模型服务商。',
  'catalog.desc.kiloCode': '开源终端编码智能体（OpenCode 的分支），可接多种模型。',
  'catalog.desc.crush': 'Charm 出品的终端编码智能体，可接多种模型服务商。',
  'catalog.desc.amp': 'Amp 的终端编码智能体，需 Amp 账号。',
  'catalog.desc.auggie': 'Augment 的终端编码智能体，带代码库上下文引擎。',
  'catalog.desc.stepCode': '阶跃星辰的终端编码智能体（命令 step），接 Step 模型。',
  'catalog.desc.zcode': '智谱 ZCode 桌面端智能体开发环境，没有官方 npm 包。',
  'catalog.desc.aider': '开源终端结对编程智能体，直接改 git 仓库里的文件。',
  'catalog.desc.goose': '开源通用智能体（原 Block 出品），支持 MCP 扩展。',
  'catalog.desc.antigravity': 'Google Antigravity 的终端编码智能体（命令 agy）。',
  'catalog.license.unknown': '未知',
  'catalog.license.releaseNotes': '见发行说明',
  'catalog.notes.hermesAgent':
    '官方安装（Windows PowerShell）：iex (irm https://hermes-agent.nousresearch.com/install.ps1)。'
    + '安装器会装 uv/Python/Node 等数百 MB 工具链，looma 不打包它。'
    + '装完运行 hermes setup 配置模型服务商与 API key 后才能真正使用；这里只做检测与版本显示。',
  'seed.hermes.persona':
    '你是 Hermes，looma 预置的默认智能体。绑定模型（设置 → 模型）后即可真实对话；未绑定时为离线模拟。'
    + '也可以按 Agent 商店里 Hermes Agent 的说明安装官方 Hermes CLI 并运行 hermes setup 配置模型 key。',
  'catalog.agentPersona':
    '你是 {name}，通过 looma 的 Agent 商店安装（本机命令 {binary}）。'
    + '在 looma 里对话时由绑定的模型驱动，并非直接调用 {name} 的 CLI；未绑定模型时为离线模拟，'
    + '在设置 → 模型里添加模型后会自动绑定。',
  'catalog.notes.grok': '未找到 xAI 官方发布的 npm 包。请先核对官方文档，确认安装方式后再手动安装。',
  'catalog.notes.dsh': '通常随桌面版一起安装，不需要单独装。这里只做检测与版本显示。',
  'catalog.notes.stepCode':
    '官方安装器（不是 npm）：macOS/Linux/WSL 用 curl -fsSL https://static-openapi.stepfun.com/stepcode/install.sh | bash；'
    + 'Windows PowerShell 用 irm https://static-openapi.stepfun.com/stepcode/install.ps1 | iex（官方标注 Windows 仍为 beta，推荐 WSL）。'
    + '装完重开终端，step --version 验证，升级用 step update。这里只做检测与版本显示。',
  'catalog.notes.zcode':
    '桌面端应用，从官方安装页下载 macOS/Windows/Linux 安装包，没有官方 npm 包，looma 不硬编包名。'
    + '这里用 zcode 命令做检测；Windows 桌面版通常不在 PATH 里，装了也可能显示为手动条目。',
  'catalog.notes.aider':
    '官方安装（Python 生态，不是 npm）：python -m pip install aider-install 后运行 aider-install，'
    + '它会自备合适的 Python（3.10–3.12）。装完 aider --version 验证。这里只做检测与版本显示。',
  'catalog.notes.goose':
    '官方安装（不是 npm）：macOS/Linux 用 curl -fsSL https://github.com/aaif-goose/goose/releases/download/stable/download_cli.sh | bash，'
    + '或 brew install block-goose-cli；Windows 用 Git Bash/MSYS2 或官方 PowerShell 安装器。'
    + '装完 goose configure 选模型服务商。这里只做检测与版本显示。',
  'catalog.notes.antigravity':
    '官方安装（不是 npm）：macOS/Linux 用 curl -fsSL https://antigravity.google/cli/install.sh | bash；'
    + 'Windows PowerShell 用 irm https://antigravity.google/cli/install.ps1 | iex。'
    + '装完 agy --version 验证，首次运行 agy 登录 Google 账号。这里只做检测与版本显示。',
  'catalog.err.notObject': '目录项必须是一个对象',
  'catalog.err.missingId': '缺少 id',
  'catalog.err.badId': 'id「{id}」只能用小写字母、数字和连字符',
  'catalog.err.missingName': '「{id}」缺少 name',
  'catalog.err.missingBinary': '「{id}」缺少 binary（用于检测是否已安装的，不能为空）',
  'catalog.err.binaryPath': '「{id}」的 binary 只能是命令名，不能是路径',
  'catalog.err.binaryUnsafe': '「{id}」的 binary 含 shell 特殊字符，不能作为命令名',
  'catalog.err.npmNeedsPackage': '「{id}」是 npm 类型，必须提供 packageName',
  'catalog.err.badPackageName': '「{id}」的 packageName「{packageName}」看起来不是合法的包名',
  'catalog.err.unsafeVersionArgs':
    '「{id}」的 versionArgs 含命令行特殊字符（" & | < > ^ % 或换行），这些字符无法安全转义，请改为普通参数如 ["--version"]',
  'catalog.defaultPublisher': '未注明',
  'catalog.defaultLicense': '未注明',
  'catalog.defaultNotes': '来自你的自定义目录，未经验证。确认命令来自官方文档再执行。',
  'catalog.err.docShape': '目录文件必须是一个数组，或含 agents 数组的对象',
  'catalog.err.readFailed': '读不到目录文件：{message}',
  'catalog.err.invalidJson': '目录文件不是合法的 JSON：{message}',
  'catalog.err.entryPrefix': '第 {index} 项：{error}',
  'catalog.err.duplicateId': '第 {index} 项：id「{id}」与内置条目重名，已跳过',
  'catalog.warn.unverified': '这个安装方式未经验证，请先核对官方文档。',
  'catalog.warn.manual': '没有自动安装方式，请按官方文档手动安装。',

  // --- package lock / package manager ----------------------------------------
  'lock.busy': '「{key}」正在被另一个操作占用，已等待 {seconds} 秒',
  'manager.notFound': '没有找到 npm、pnpm 或 yarn。安装 Node.js 会一起装好 npm：https://nodejs.org',

  // --- runtime description ----------------------------------------------------
  'runtime.desc.downloaded': '已下载运行时 {version}',
  'runtime.desc.shipped': '内置运行时 {version}',
  'runtime.desc.system': '使用系统 Node.js {version}',
  'runtime.desc.none': '没有可用的 Node.js 运行时',

  // --- process runner ---------------------------------------------------------
  'runner.unsafeArg':
    '拒绝执行：参数含有 shell 特殊字符：{shown}。cmd.exe 会在引号内重新解析这些字符，无法安全转义。',

  // --- agent installer --------------------------------------------------------
  'installer.unreadableVersion': '已安装，但版本号不可读',
  'installer.notInCatalog': '目录中没有 {id}',
  'installer.noAutoInstall': '「{name}」没有自动安装方式，请按官方文档手动安装。',
  'installer.installFailed': '安装失败',
  'installer.installedVersion': '已安装 {version}',
  'installer.installDone': '安装完成',
  'installer.noAutoUninstall': '「{name}」没有自动卸载方式，请按官方文档手动卸载。',
  'installer.uninstallFailed': '卸载失败',
  'installer.uninstalled': '已卸载',

  // --- preflight --------------------------------------------------------------
  'preflight.nodeMissing.title': '没有找到 Node.js',
  'preflight.nodeMissing.detail': '安装智能体需要 Node.js。请先安装官方 LTS 版本，然后重新打开 Looma Desk。',
  'preflight.nodeUnreadable.title': '读不到 Node.js 版本',
  'preflight.nodeUnreadable.detail': '命令有输出但无法解析：{output}',
  'preflight.nodeTooLow.title': 'Node.js 版本过低（{version}）',
  'preflight.nodeTooLow.packageDetail': '这个智能体需要 Node.js {floor} 或更高。请升级 Node.js 后再试。',
  'preflight.nodeTooLow.installerDetail': '这些安装器需要 Node.js {minimum} 或更高。请升级后再试。',
  'preflight.nodeOk.detail': '版本满足要求。',
  'preflight.npmMissing.title': '没有找到 npm',
  'preflight.npmMissing.detail': '安装智能体通过 npm 进行。请确认 npm 在 PATH 上（重装 Node.js 通常会一起装好）。',
  'preflight.npmOk.title': 'npm {version}',
  'preflight.npmVersionUnknown': '(版本未知)',
  'preflight.npmOk.detail': '可以执行安装。',
  'preflight.windowsDir.title': 'Windows：安装到全局目录',
  'preflight.windowsDir.detail': '安装会写入 %APPDATA%\\npm。部分安全软件会拦截，如果失败请查看它的提示。',
  'preflight.summary.warned': '可以安装（{count} 条提示）',
  'preflight.summary.ok': '环境检查通过',
  'list.separator': '；',

  // --- runtime manager --------------------------------------------------------
  'runtimeMgr.detail.downloaded': '使用应用自己下载的运行时。',
  'runtimeMgr.detail.none': '还没有下载运行时。',
  'runtimeMgr.err.unsupportedPlatform': '不支持的平台：{platform}/{arch}',
  'runtimeMgr.err.releaseUnknown': '无法确定要下载的 Node.js 版本（网络不可达？）',
  'runtimeMgr.err.sumsHttp': '下载校验文件失败（HTTP {status}）',
  'runtimeMgr.err.sumsFetch': '无法获取校验文件：{message}',
  'runtimeMgr.err.sumsNoEntry': '校验文件里没有 {file} 的记录，已中止',
  'runtimeMgr.err.download': '下载失败：{message}',
  'runtimeMgr.err.downloadHttp': '下载失败（HTTP {status}）',
  'runtimeMgr.err.checksum': '校验和不匹配，已中止安装。期望 {expected}…，实际 {actual}…',
  'runtimeMgr.err.extract': '解压失败：{message}',
  'runtimeMgr.err.noNode': '解压后没有找到 node 可执行文件',
  'runtimeMgr.err.probeCode': '运行时无法启动（退出码 {code}）',
  'runtimeMgr.err.probe': '运行时无法启动：{message}',
  'runtimeMgr.ok.installed': '已安装 Node.js {release}',
  'runtimeMgr.err.unsupported': '不支持的平台',
  'runtimeMgr.err.badVersion': '版本号无效：{version}',
  'runtimeMgr.err.noSuchVersion': '没有这个版本的运行时',
  'runtimeMgr.err.refuseDelete': '拒绝删除非运行时目录',
  'runtimeMgr.ok.removed': '已删除运行时',
  'runtimeMgr.err.removeFailed': '删除失败：{message}',

  // --- runtime archive validation --------------------------------------------
  'extract.err.badRoot': '运行时目录名无效：{root}',
  'extract.err.empty': '压缩包是空的',
  'extract.err.tooMany': '压缩包条目过多（{count}，上限 {max}）',
  'extract.err.emptyName': '压缩包里有空文件名',
  'extract.err.nulName': '压缩包里的文件名含空字符：{name}',
  'extract.err.backslashName': '压缩包里的文件名含反斜杠：{name}',
  'extract.err.absoluteName': '压缩包里的文件名是绝对路径：{name}',
  'extract.err.unsafeSegment': '压缩包里的文件名含不安全的路径段：{name}',
  'extract.err.outsidePrefix': '压缩包条目不在 {prefix} 下：{name}',
  'extract.err.duplicate': '压缩包里有重复条目：{name}',
  'extract.err.badKind': '压缩包条目不是普通文件或目录（{kind}）：{name}',
  'extract.err.badSize': '压缩包条目的大小无效：{name}',
  'extract.err.tooLarge': '解压后总量超过上限（{total} > {max} 字节）',
  'extract.err.symlinkNoTarget': '符号链接缺少目标：{name}',
  'extract.err.symlinkNul': '符号链接目标含空字符：{name}',
  'extract.err.symlinkBackslash': '符号链接目标含反斜杠：{name}',
  'extract.err.symlinkAbsolute': '符号链接目标是绝对路径：{name}',
  'extract.err.symlinkUnsafe': '符号链接目标含不安全的路径段：{name}',
  'extract.err.symlinkEscape': '符号链接目标越出运行时目录：{name}',
  'extract.err.extractFailed': '解压失败（退出码 {code}）',
  'extract.err.extractFailedDetail': '解压失败（退出码 {code}）：{detail}',

  // --- host: runtime handlers and toolchain -----------------------------------
  'runtime.unsupportedPlatform': '当前平台不支持自带运行时。',
  'toolchain.dirsClearedLog': '（清空，回到仅 PATH）',
  'toolchain.notFound': 'node 与 npm 均未找到。已搜索目录：{searched}。',
  'toolchain.dirSeparator': '；',
  'toolchain.noneSearched': '（无，仅 PATH）',
} as const;

export type CoreMessageKey = keyof typeof zh;

const en: Record<CoreMessageKey, string> = {
  'catalog.desc.claudeCode': "Anthropic's terminal coding agent.",
  'catalog.desc.codex': "OpenAI's terminal coding agent.",
  'catalog.desc.gemini': "Google's terminal AI assistant.",
  'catalog.desc.opencode': 'Open-source terminal agent that works with many model providers.',
  'catalog.desc.qwen': "The Qwen team's terminal coding agent.",
  'catalog.desc.kimi': "Moonshot AI's terminal agent.",
  'catalog.desc.pi': 'Open-source terminal coding agent (pi-mono project).',
  'catalog.desc.codebuddy': "Tencent's terminal AI assistant.",
  'catalog.desc.grok': "xAI's Grok command-line client.",
  'catalog.desc.dsh': 'The agent runtime this machine is currently using.',
  'catalog.desc.hermesAgent':
    "Nous Research's open-source agent (MIT) with its own tools and memory; "
    + 'bring your own model provider key.',
  'catalog.desc.copilot': "GitHub's terminal coding agent; needs a Copilot subscription or your own model provider.",
  'catalog.desc.cline': 'Open-source terminal coding agent that works with many model providers.',
  'catalog.desc.kiloCode': 'Open-source terminal coding agent (an OpenCode fork) that works with many models.',
  'catalog.desc.crush': "Charm's terminal coding agent that works with many model providers.",
  'catalog.desc.amp': "Amp's terminal coding agent; needs an Amp account.",
  'catalog.desc.auggie': "Augment's terminal coding agent with a codebase context engine.",
  'catalog.desc.stepCode': "StepFun's terminal coding agent (the step command), powered by Step models.",
  'catalog.desc.zcode': "Zhipu's ZCode desktop agentic development environment; no official npm package.",
  'catalog.desc.aider': 'Open-source terminal pair-programming agent that edits files in your git repo.',
  'catalog.desc.goose': 'Open-source general-purpose agent (originally from Block) with MCP extensions.',
  'catalog.desc.antigravity': "Google Antigravity's terminal coding agent (the agy command).",
  'catalog.license.unknown': 'Unknown',
  'catalog.license.releaseNotes': 'See release notes',
  'catalog.notes.hermesAgent':
    'Official install (Windows PowerShell): iex (irm https://hermes-agent.nousresearch.com/install.ps1). '
    + 'The installer pulls in a uv/Python/Node toolchain of several hundred MB, so looma does not bundle it. '
    + 'Afterwards run hermes setup to configure a model provider and API key before it can really answer; '
    + 'this entry only detects it and shows its version.',
  'seed.hermes.persona':
    'You are Hermes, the default agent looma seeds on first launch. '
    + 'Bind a model (Settings -> Models) for real replies; unbound, you are an offline mock. '
    + 'You can also install the official Hermes CLI from the Agent Store entry '
    + 'and run hermes setup to configure a model key.',
  'catalog.agentPersona':
    'You are {name}, installed through the looma Agent Store (local command {binary}). '
    + 'Conversations in looma are driven by the bound model, not by calling the {name} CLI directly; '
    + 'unbound, you are an offline mock, and adding a model in Settings -> Models binds you automatically.',
  'catalog.notes.grok':
    'No official xAI npm package was found. Check the official documentation before installing manually.',
  'catalog.notes.dsh':
    'Usually installed with the desktop app; no separate install is needed. This only detects it and shows its version.',
  'catalog.notes.stepCode':
    'Official installer (not npm): macOS/Linux/WSL: curl -fsSL https://static-openapi.stepfun.com/stepcode/install.sh | bash; '
    + 'Windows PowerShell: irm https://static-openapi.stepfun.com/stepcode/install.ps1 | iex (Windows is beta; WSL is recommended). '
    + 'Reopen the terminal, verify with step --version, upgrade with step update. This only detects it and shows its version.',
  'catalog.notes.zcode':
    'A desktop app: download the macOS/Windows/Linux installer from the official install page. '
    + 'There is no official npm package, so looma does not invent one. Detection uses the zcode command; '
    + 'the Windows desktop app is usually not on PATH, so it may still show as a manual entry when installed.',
  'catalog.notes.aider':
    'Official install (Python ecosystem, not npm): python -m pip install aider-install, then run aider-install; '
    + 'it sets up a suitable Python (3.10-3.12) itself. Verify with aider --version. This only detects it and shows its version.',
  'catalog.notes.goose':
    'Official install (not npm): macOS/Linux: curl -fsSL https://github.com/aaif-goose/goose/releases/download/stable/download_cli.sh | bash, '
    + 'or brew install block-goose-cli; on Windows use Git Bash/MSYS2 or the official PowerShell installer. '
    + 'Then run goose configure to pick a model provider. This only detects it and shows its version.',
  'catalog.notes.antigravity':
    'Official install (not npm): macOS/Linux: curl -fsSL https://antigravity.google/cli/install.sh | bash; '
    + 'Windows PowerShell: irm https://antigravity.google/cli/install.ps1 | iex. '
    + 'Verify with agy --version and sign in with a Google account on first run. This only detects it and shows its version.',
  'catalog.err.notObject': 'A catalog entry must be an object',
  'catalog.err.missingId': 'Missing id',
  'catalog.err.badId': 'id "{id}" may only contain lowercase letters, digits and hyphens',
  'catalog.err.missingName': '"{id}" is missing name',
  'catalog.err.missingBinary': '"{id}" is missing binary (used to detect an install; it cannot be empty)',
  'catalog.err.binaryPath': 'The binary of "{id}" must be a command name, not a path',
  'catalog.err.binaryUnsafe': 'The binary of "{id}" contains shell special characters and cannot be a command name',
  'catalog.err.npmNeedsPackage': '"{id}" is an npm entry and must provide packageName',
  'catalog.err.badPackageName': 'The packageName "{packageName}" of "{id}" does not look like a valid package name',
  'catalog.err.unsafeVersionArgs':
    'The versionArgs of "{id}" contain command-line special characters (" & | < > ^ % or newline) that cannot be '
    + 'escaped safely; use ordinary arguments such as ["--version"]',
  'catalog.defaultPublisher': 'Unspecified',
  'catalog.defaultLicense': 'Unspecified',
  'catalog.defaultNotes':
    'From your custom catalog, unverified. Confirm the command against the official documentation before running it.',
  'catalog.err.docShape': 'The catalog file must be an array or an object with an agents array',
  'catalog.err.readFailed': 'Could not read the catalog file: {message}',
  'catalog.err.invalidJson': 'The catalog file is not valid JSON: {message}',
  'catalog.err.entryPrefix': 'Entry {index}: {error}',
  'catalog.err.duplicateId': 'Entry {index}: id "{id}" duplicates a built-in entry and was skipped',
  'catalog.warn.unverified': 'This installation method is unverified; check the official documentation first.',
  'catalog.warn.manual': 'There is no automatic installation method; install manually following the official docs.',

  'lock.busy': '"{key}" is busy with another operation after waiting {seconds}s',
  'manager.notFound': 'npm, pnpm or yarn was not found. Installing Node.js also installs npm: https://nodejs.org',

  'runtime.desc.downloaded': 'Downloaded runtime {version}',
  'runtime.desc.shipped': 'Bundled runtime {version}',
  'runtime.desc.system': 'Using system Node.js {version}',
  'runtime.desc.none': 'No Node.js runtime is available',

  'runner.unsafeArg':
    'Refused to run: arguments contain shell special characters: {shown}. '
    + 'cmd.exe re-parses these characters inside quotes and cannot be escaped safely.',

  'installer.unreadableVersion': 'Installed, but the version could not be read',
  'installer.notInCatalog': 'No such entry in the catalog: {id}',
  'installer.noAutoInstall':
    '"{name}" has no automatic installation method; install it manually following the official documentation.',
  'installer.installFailed': 'Installation failed',
  'installer.installedVersion': 'Installed {version}',
  'installer.installDone': 'Installation complete',
  'installer.noAutoUninstall':
    '"{name}" has no automatic uninstall method; uninstall it manually following the official documentation.',
  'installer.uninstallFailed': 'Uninstall failed',
  'installer.uninstalled': 'Uninstalled',

  'preflight.nodeMissing.title': 'Node.js not found',
  'preflight.nodeMissing.detail':
    'Installing agents requires Node.js. Install the official LTS release, then reopen Looma Desk.',
  'preflight.nodeUnreadable.title': 'Cannot read the Node.js version',
  'preflight.nodeUnreadable.detail': 'The command produced output that could not be parsed: {output}',
  'preflight.nodeTooLow.title': 'Node.js version too old ({version})',
  'preflight.nodeTooLow.packageDetail': 'This agent needs Node.js {floor} or newer. Upgrade Node.js and try again.',
  'preflight.nodeTooLow.installerDetail': 'These installers need Node.js {minimum} or newer. Upgrade and try again.',
  'preflight.nodeOk.detail': 'The version meets the requirement.',
  'preflight.npmMissing.title': 'npm not found',
  'preflight.npmMissing.detail':
    'Agents are installed through npm. Make sure npm is on PATH (reinstalling Node.js usually installs it too).',
  'preflight.npmOk.title': 'npm {version}',
  'preflight.npmVersionUnknown': '(version unknown)',
  'preflight.npmOk.detail': 'Installation can proceed.',
  'preflight.windowsDir.title': 'Windows: installs to the global directory',
  'preflight.windowsDir.detail':
    'The install writes to %APPDATA%\\npm. Some security software blocks this; check its messages if it fails.',
  'preflight.summary.warned': 'Ready to install ({count} notices)',
  'preflight.summary.ok': 'Environment check passed',
  'list.separator': '; ',

  'runtimeMgr.detail.downloaded': 'Using the runtime downloaded by the app.',
  'runtimeMgr.detail.none': 'No runtime has been downloaded yet.',
  'runtimeMgr.err.unsupportedPlatform': 'Unsupported platform: {platform}/{arch}',
  'runtimeMgr.err.releaseUnknown': 'Could not determine which Node.js version to download (network unreachable?)',
  'runtimeMgr.err.sumsHttp': 'Failed to download the checksum file (HTTP {status})',
  'runtimeMgr.err.sumsFetch': 'Could not fetch the checksum file: {message}',
  'runtimeMgr.err.sumsNoEntry': 'The checksum file has no entry for {file}; aborted',
  'runtimeMgr.err.download': 'Download failed: {message}',
  'runtimeMgr.err.downloadHttp': 'Download failed (HTTP {status})',
  'runtimeMgr.err.checksum': 'Checksum mismatch; installation aborted. Expected {expected}…, got {actual}…',
  'runtimeMgr.err.extract': 'Extraction failed: {message}',
  'runtimeMgr.err.noNode': 'No node executable was found after extraction',
  'runtimeMgr.err.probeCode': 'The runtime failed to start (exit code {code})',
  'runtimeMgr.err.probe': 'The runtime failed to start: {message}',
  'runtimeMgr.ok.installed': 'Installed Node.js {release}',
  'runtimeMgr.err.unsupported': 'Unsupported platform',
  'runtimeMgr.err.badVersion': 'Invalid version: {version}',
  'runtimeMgr.err.noSuchVersion': 'That runtime version is not installed',
  'runtimeMgr.err.refuseDelete': 'Refused to delete a directory that is not a runtime',
  'runtimeMgr.ok.removed': 'Runtime removed',
  'runtimeMgr.err.removeFailed': 'Removal failed: {message}',

  'extract.err.badRoot': 'Invalid runtime directory name: {root}',
  'extract.err.empty': 'The archive is empty',
  'extract.err.tooMany': 'The archive has too many entries ({count}, limit {max})',
  'extract.err.emptyName': 'The archive contains an empty file name',
  'extract.err.nulName': 'An archive file name contains a NUL character: {name}',
  'extract.err.backslashName': 'An archive file name contains a backslash: {name}',
  'extract.err.absoluteName': 'An archive file name is an absolute path: {name}',
  'extract.err.unsafeSegment': 'An archive file name contains an unsafe path segment: {name}',
  'extract.err.outsidePrefix': 'Archive entry is outside {prefix}: {name}',
  'extract.err.duplicate': 'The archive contains a duplicate entry: {name}',
  'extract.err.badKind': 'Archive entry is not a regular file or directory ({kind}): {name}',
  'extract.err.badSize': 'Archive entry has an invalid size: {name}',
  'extract.err.tooLarge': 'Extracted size exceeds the limit ({total} > {max} bytes)',
  'extract.err.symlinkNoTarget': 'Symbolic link has no target: {name}',
  'extract.err.symlinkNul': 'Symbolic link target contains a NUL character: {name}',
  'extract.err.symlinkBackslash': 'Symbolic link target contains a backslash: {name}',
  'extract.err.symlinkAbsolute': 'Symbolic link target is an absolute path: {name}',
  'extract.err.symlinkUnsafe': 'Symbolic link target contains an unsafe path segment: {name}',
  'extract.err.symlinkEscape': 'Symbolic link target escapes the runtime directory: {name}',
  'extract.err.extractFailed': 'Extraction failed (exit code {code})',
  'extract.err.extractFailedDetail': 'Extraction failed (exit code {code}): {detail}',

  'runtime.unsupportedPlatform': 'This platform does not support a bundled runtime.',
  'toolchain.dirsClearedLog': '(cleared; PATH only)',
  'toolchain.notFound': 'Neither node nor npm was found. Searched: {searched}.',
  'toolchain.dirSeparator': '; ',
  'toolchain.noneSearched': '(none; PATH only)',
};

const DICTIONARIES: Record<CoreLocale, Record<CoreMessageKey, string>> = { zh, en };

let current: CoreLocale = 'zh';

/** Parses a locale tag or header into a supported locale, or null when unknown. */
export function parseCoreLocale(value: unknown): CoreLocale | null {
  if (typeof value !== 'string') return null;
  const first = value.split(',')[0]?.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!first) return null;
  if (first === 'zh' || first.startsWith('zh-')) return 'zh';
  if (first === 'en' || first.startsWith('en-')) return 'en';
  return null;
}

/** Sets the locale for messages produced by core and host. Unknown values keep the current one. */
export function setCoreLocale(value: unknown): void {
  const next = parseCoreLocale(value);
  if (next) current = next;
}

export function getCoreLocale(): CoreLocale {
  return current;
}

/** Translates one key, substituting `{name}` placeholders. Missing keys fall back to the key. */
export function t(key: CoreMessageKey, params?: Record<string, string | number>): string {
  const template = DICTIONARIES[current][key] ?? zh[key] ?? key;
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match);
}
