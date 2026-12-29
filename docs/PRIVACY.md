# Privacy policy

Looma Desk is a local-first desktop application. It does not include telemetry,
analytics or crash reporting, and it does not create a user account. Your agents,
conversations, skills, memories, tasks, settings and stored credentials live in your
user-data folder (`%APPDATA%\Looma Desk\` on Windows) and are not uploaded by the
application.

Looma Desk does not transfer personal information to other networked systems unless
specifically requested by the user or the person installing or operating it, with the
single background exception described under "Update check" below.

## When data leaves the machine

- **Model providers you configure.** Prompts, conversation history, tool results and
  anything else in the selected context are sent to the OpenAI/Anthropic-compatible
  endpoint you add in **Models**. That provider's own privacy policy applies. API keys
  are stored locally, sealed with the operating-system keystore where available.
- **Update check.** After a packaged build starts, it sends HTTPS requests to
  `https://github.com/Alex663028/looma-desk/releases/latest` (and, only if that
  cannot answer, the GitHub Releases API) to see whether a newer release exists. The request carries no account identifier or local data
  beyond ordinary HTTPS metadata (IP address and a `looma-desk-update-check`
  User-Agent). It never downloads or installs anything by itself: if a newer release
  exists, the status bar flags it and **Settings → About / Update** lets you download
  it in-client (verified against the release's `SHA256SUMS.txt`) and install it only
  after your explicit confirmation. Turn the launch check off in Settings, or set
  `LOOMA_DISABLE_UPDATE_CHECK=1` before launch to disable it completely.
- **Agent Store / optional runtimes.** Installing or updating an external agent CLI or
  its private runtime is an explicit action; the download comes from the source named
  in the catalog. The Hermes Agent catalog entry is manual: looma downloads
  nothing for it, and the Hermes agent seeded on first launch is a local,
  unbound roster entry that sends nothing anywhere until you bind a model.
- **MCP tool servers.** An MCP server is an external process you register with its own
  command and manifest. Its network behaviour is governed by that server, not by Looma
  Desk.
- **Remote access.** The phone/remote TLS gateway is off until you start it. Pairing a
  device exchanges public keys and signed requests between your own devices; nothing
  is sent to a third-party relay.
- **Exports.** Data export and memory export write files only where you ask them to.

## Data you control

- Removing a provider, device, memory or plugin in the interface removes the local
  record; credentials are released when no provider references them.
- Uninstalling the app does not delete your data folder by default, so you can decide
  whether to keep or remove it.

## Contact

Privacy questions can be raised through the repository's issue tracker at
<https://github.com/Alex663028/looma-desk/issues>.
