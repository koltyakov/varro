import { randomBytes } from 'node:crypto';

export type AboutViewData = {
  name: string;
  description: string;
  logoUri: string;
  varroVersion: string;
  cliVersion: string;
  installMethod: string;
  installedOn: string;
  binary: string;
  serverVersion: string;
  serverUrl: string;
  serverProcessId: string;
  ownership: string;
  serverStatus: string;
  healthy: boolean;
  loading?: boolean;
  activeAgents: string;
  serverStartedOn: string;
  vscodeClients: string;
  otherClients: string;
  /** The shared OpenCode service registered by terminal or desktop clients, if any. */
  otherServers: string;
  /** Present when that service is older than the installed OpenCode CLI. */
  outdatedServerNotice?: string;
  outdatedServerKey?: string;
  databaseLocation: string;
  databaseSize: string;
  databaseReusable: string;
  databaseAge: string;
  databaseProjects: string;
  databaseSessions: string;
  databaseNote: string;
  autoUpdate: boolean;
  vscodeVersion: string;
  nodeVersion: string;
  platform: string;
  updateTitle?: string;
  updateNotice?: string;
  diagnostics?: string;
};

export function renderAboutHtml(data: AboutViewData, cspSource: string): string {
  const nonce = randomBytes(16).toString('base64');
  const statusLabel = data.loading
    ? 'Loading details...'
    : data.healthy
      ? 'System ready'
      : 'Needs attention';
  const statusClass = data.loading ? 'loading' : data.healthy ? 'healthy' : 'unhealthy';
  const otherClientsHidden = Number(data.otherClients) > 0 ? '' : ' hidden';

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${escapeHtmlAttribute(cspSource)}; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';" />
  <title>About ${escapeHtml(data.name)}</title>
  <style nonce="${nonce}">
    :root {
      color-scheme: light dark;
      --about-border: var(--vscode-contrastBorder, color-mix(in srgb, var(--vscode-foreground) 12%, transparent));
      --about-surface: color-mix(in srgb, var(--vscode-foreground) 3%, var(--vscode-editor-background));
      --about-inset: color-mix(in srgb, var(--vscode-foreground) 5%, var(--vscode-editor-background));
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      color: var(--vscode-foreground);
      background: var(--vscode-editor-background);
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
      line-height: 1.5;
    }
    main { width: min(820px, 100%); margin: 0 auto; padding: 48px 44px 40px; }
    .hero { display: grid; grid-template-columns: 1fr auto; gap: 44px; align-items: center; padding-bottom: 34px; }
    h1, .hero-version { font-size: clamp(26px, 3.5vw, 32px); font-weight: 650; line-height: 1.15; letter-spacing: -.025em; }
    h1 { display: inline; margin: 0; }
    .hero-version { color: var(--vscode-descriptionForeground); font-weight: 400; white-space: nowrap; }
    .description { max-width: 570px; margin: 16px 0 0; color: var(--vscode-descriptionForeground); font-size: 15px; line-height: 1.6; }
    .brand-mark { display: flex; justify-content: center; min-width: 92px; }
    .brand-mark img { display: block; width: 82px; height: 82px; }
    .status-bar {
      display: flex;
      gap: 20px;
      align-items: center;
      justify-content: space-between;
      padding: 16px 20px;
      border: 1px solid var(--about-border);
      border-radius: 10px;
      background: var(--about-surface);
    }
    .status { display: flex; align-items: center; gap: 10px; font-weight: 600; }
    .status-dot { flex-shrink: 0; width: 8px; height: 8px; border-radius: 50%; background: var(--vscode-testing-iconFailed); }
    .healthy .status-dot { background: var(--vscode-testing-iconPassed); }
    .loading .status-dot { background: var(--vscode-descriptionForeground); }
    .status-detail { color: var(--vscode-descriptionForeground); font-size: 12px; text-align: right; }
    .notice { margin-top: 16px; padding: 14px 20px; border: 1px solid var(--vscode-contrastBorder, var(--vscode-notificationsWarningIcon-foreground)); border-radius: 10px; background: var(--vscode-textBlockQuote-background); }
    .notice strong { display: block; margin-bottom: 3px; }
    .notice span { color: var(--vscode-descriptionForeground); }
    .notice-with-action { display: flex; gap: 16px; align-items: center; justify-content: space-between; }
    .notice-with-action[hidden] { display: none; }
    .notice-with-action button { flex-shrink: 0; }
    .cards { display: grid; gap: 16px; margin: 16px 0; }
    .card { min-width: 0; padding: 20px; border: 1px solid var(--about-border); border-radius: 10px; background: var(--about-surface); }
    .card-heading { display: flex; align-items: center; justify-content: space-between; gap: 16px; margin-bottom: 16px; padding-bottom: 14px; border-bottom: 1px solid var(--about-border); }
    .card h2 { margin: 0; font-size: 14px; font-weight: 600; }
    .database-note { margin: 14px 0 0; color: var(--vscode-descriptionForeground); font-size: 12px; }
    #diagnostics-result { display: block; margin-top: 8px; color: var(--vscode-descriptionForeground); font-size: 12px; }
    #diagnostics-result:empty { display: none; }
    .card-version { display: inline-flex; align-items: center; justify-content: center; min-height: 24px; padding: 0 8px; border: 1px solid var(--about-border); border-radius: 6px; background: var(--about-inset); color: var(--vscode-foreground); font-family: var(--vscode-editor-font-family); font-size: 11px; font-weight: 500; line-height: 1; }
    dl { display: grid; grid-template-columns: 120px minmax(0, 1fr); gap: 12px 18px; margin: 0; }
    dt { color: var(--vscode-descriptionForeground); }
    dd { min-width: 0; margin: 0; overflow-wrap: anywhere; }
    code { padding: 0; color: inherit; background: transparent; font-family: var(--vscode-editor-font-family); font-size: 12px; }
    .runtime { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); border: 1px solid var(--about-border); border-radius: 10px; background: var(--about-surface); }
    .runtime-item { min-width: 0; padding: 16px 20px; overflow-wrap: anywhere; }
    .runtime-item + .runtime-item { border-left: 1px solid var(--about-border); }
    .runtime-label { display: block; margin-bottom: 6px; color: var(--vscode-descriptionForeground); font-size: 12px; }
    footer { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; justify-content: space-between; margin-top: 32px; }
    .links { display: flex; flex-wrap: wrap; gap: 7px; }
    a { color: var(--vscode-textLink-foreground); text-decoration: none; }
    a:hover { color: var(--vscode-textLink-activeForeground); text-decoration: underline; }
    .links a {
      display: inline-flex;
      gap: 6px;
      align-items: center;
      min-height: 30px;
      padding: 5px 10px;
      border: 1px solid var(--about-border);
      border-radius: 6px;
      color: var(--vscode-descriptionForeground);
      background: transparent;
      font-size: 12px;
      font-weight: 500;
    }
    .links svg { width: 13px; height: 13px; fill: none; stroke: currentColor; stroke-linecap: round; stroke-linejoin: round; stroke-width: 1.7; }
    .links a:hover {
      border-color: var(--vscode-focusBorder);
      color: var(--vscode-textLink-activeForeground);
      background: var(--vscode-list-hoverBackground);
      text-decoration: none;
    }
    .links a:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 2px; }
    button {
      display: inline-flex;
      gap: 6px;
      align-items: center;
      padding: 4px 0;
      border: 0;
      color: var(--vscode-descriptionForeground);
      background: transparent;
      font: inherit;
      font-size: 12px;
      cursor: pointer;
    }
    button svg { width: 14px; height: 14px; fill: none; stroke: currentColor; stroke-linecap: round; stroke-linejoin: round; stroke-width: 1.5; }
    button:hover { color: var(--vscode-textLink-activeForeground); text-decoration: underline; }
    button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 2px; }
    @media (max-width: 660px) {
      main { padding: 32px 20px; }
      .hero { grid-template-columns: 1fr; gap: 28px; }
      .brand-mark { justify-content: flex-start; }
      .brand-mark img { width: 70px; height: 70px; }
      .runtime { grid-template-columns: 1fr; }
      .runtime-item + .runtime-item { border-left: 0; border-top: 1px solid var(--about-border); }
      .status-bar { align-items: flex-start; flex-direction: column; gap: 8px; }
      .status-detail { text-align: left; }
    }
    @media (max-width: 420px) {
      main { padding: 24px 16px; }
      dl { grid-template-columns: minmax(0, 1fr); gap: 4px; }
      dd + dt { margin-top: 10px; }
    }
  </style>
</head>
<body>
  <main>
    <header class="hero">
      <div>
        <div class="hero-title">
          <h1>${escapeHtml(data.name)}</h1>
          <span class="hero-version">(${escapeHtml(data.varroVersion)})</span>
        </div>
        <p class="description">${escapeHtml(data.description)}</p>
      </div>
      <div class="brand-mark">
        <img src="${escapeHtmlAttribute(data.logoUri)}" alt="Varro" />
      </div>
    </header>

    <section id="server-status" class="status-bar ${statusClass}" aria-label="Server status">
      <div class="status"><span class="status-dot"></span><span data-about-field="statusLabel">${statusLabel}</span></div>
      <div class="status-detail" data-about-field="serverStatus">${escapeHtml(data.serverStatus)}</div>
    </section>
    <section id="update-notice" class="notice"${data.updateNotice ? '' : ' hidden'}><strong data-about-field="updateTitle">${escapeHtml(data.updateTitle ?? 'OpenCode update available')}</strong><span data-about-field="updateNotice">${escapeHtml(data.updateNotice ?? '')}</span></section>
    <section id="outdated-server-notice" class="notice notice-with-action" aria-label="Outdated OpenCode server"${data.outdatedServerNotice ? '' : ' hidden'}><div><strong>Outdated OpenCode server detected</strong><span data-about-field="outdatedServerNotice">${escapeHtml(data.outdatedServerNotice ?? '')}</span></div><button id="stop-outdated-server" type="button">Stop server</button></section>

    <div class="cards">
      <section class="card">
        <div class="card-heading"><h2>OpenCode CLI</h2><span class="card-version" data-about-field="cliVersion">${escapeHtml(data.cliVersion)}</span></div>
        <dl>
          <dt>Installed via</dt><dd data-about-field="installMethod">${escapeHtml(data.installMethod)}</dd>
          <dt title="Estimated from the CLI file creation date. Reinstalling or copying the file may change this date.">Installed on</dt><dd data-about-field="installedOn">${escapeHtml(data.installedOn)}</dd>
          <dt>Binary</dt><dd><code data-about-field="binary">${escapeHtml(data.binary)}</code></dd>
          <dt>Auto updates</dt><dd data-about-field="autoUpdate">${data.autoUpdate ? 'Enabled' : 'Disabled'}</dd>
        </dl>
      </section>
      <section class="card">
        <div class="card-heading"><h2>OpenCode server</h2><span class="card-version" data-about-field="serverVersion">${escapeHtml(data.serverVersion)}</span></div>
        <dl>
          <dt>Endpoint</dt><dd><code data-about-field="serverUrl">${escapeHtml(data.serverUrl)}</code></dd>
          <dt>PID</dt><dd><code data-about-field="serverProcessId">${escapeHtml(data.serverProcessId)}</code></dd>
          <dt>Ownership</dt><dd data-about-field="ownership">${escapeHtml(data.ownership)}</dd>
          <dt>Started on</dt><dd data-about-field="serverStartedOn">${escapeHtml(data.serverStartedOn)}</dd>
          <dt>Active sessions</dt><dd data-about-field="activeAgents">${escapeHtml(data.activeAgents)}</dd>
          <dt title="Local VS Code extension-host processes with open server connections, including compatible editors. Multiple sockets from one process count once. Remote or hidden clients make the count unknown.">VS Code clients</dt><dd data-about-field="vscodeClients">${escapeHtml(data.vscodeClients)}</dd>
          <dt data-other-clients${otherClientsHidden} title="Other local client processes with open server connections. Multiple sockets from one process count once. Remote or hidden clients make the count unknown.">Other clients</dt><dd data-other-clients${otherClientsHidden} data-about-field="otherClients">${escapeHtml(data.otherClients)}</dd>
        </dl>
      </section>
      <section class="card" aria-label="OpenCode database">
        <div class="card-heading"><h2>OpenCode database</h2><button id="compact-database" type="button">Compact database...</button></div>
        <dl>
          <dt>Location</dt><dd><code data-about-field="databaseLocation">${escapeHtml(data.databaseLocation)}</code></dd>
          <dt>Size</dt><dd data-about-field="databaseSize">${escapeHtml(data.databaseSize)}</dd>
          <dt title="SQLite pages freed by deletion and available for reuse. Compact the database to return this space to disk.">Reusable space</dt><dd data-about-field="databaseReusable">${escapeHtml(data.databaseReusable)}</dd>
          <dt title="Age of the oldest remaining stored session, including retained V1 history. Not the database file creation date.">History age</dt><dd data-about-field="databaseAge">${escapeHtml(data.databaseAge)}</dd>
          <dt>Projects</dt><dd data-about-field="databaseProjects">${escapeHtml(data.databaseProjects)}</dd>
          <dt>Sessions</dt><dd data-about-field="databaseSessions">${escapeHtml(data.databaseSessions)}</dd>
          <dt title="The shared OpenCode service started by terminal or desktop clients. It uses this database too.">Other servers</dt><dd data-about-field="otherServers">${escapeHtml(data.otherServers)}</dd>
        </dl>
        <p class="database-note" data-about-field="databaseNote">${escapeHtml(data.databaseNote)}</p>
      </section>
    </div>

    <section class="runtime" aria-label="Runtime">
      <div class="runtime-item"><span class="runtime-label">VS Code</span><code>${escapeHtml(data.vscodeVersion)}</code></div>
      <div class="runtime-item"><span class="runtime-label">Node</span><code>${escapeHtml(data.nodeVersion)}</code></div>
      <div class="runtime-item"><span class="runtime-label">Platform</span><code>${escapeHtml(data.platform)}</code></div>
    </section>

    <footer>
      <nav class="links" aria-label="Varro links">
        <a href="https://github.com/koltyakov/varro"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 13.5c-3 .9-3-1.5-4-2m8 4v-2.3c0-.7-.2-1.2-.5-1.5 1.8-.2 3.7-.9 3.7-4A3.1 3.1 0 0 0 12.4 5c.1-.5.1-1.3-.3-2.1 0 0-.7-.2-2.4.9a8.2 8.2 0 0 0-4.4 0c-1.7-1.1-2.4-.9-2.4-.9C2.5 3.7 2.5 4.5 2.6 5a3.1 3.1 0 0 0-.8 2.2c0 3.1 1.9 3.8 3.7 4-.3.3-.5.7-.5 1.4v2.9" /></svg>GitHub</a>
        <a href="https://marketplace.visualstudio.com/items?itemName=koltyakov.varro"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 5.5h10l-.7 8H3.7l-.7-8Z" /><path d="M6 6V4a2 2 0 0 1 4 0v2" /></svg>Marketplace</a>
        <a href="https://open-vsx.org/extension/koltyakov/varro"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m8 1.8 5.3 3.1v6.2L8 14.2l-5.3-3.1V4.9L8 1.8Z" /><path d="m2.7 4.9 5.3 3 5.3-3M8 7.9v6.3" /></svg>Open VSX</a>
      </nav>
      <button id="copy-diagnostics" type="button"><svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5" y="5" width="8" height="8" rx="1" /><path d="M3 11H2.5A1.5 1.5 0 0 1 1 9.5v-7A1.5 1.5 0 0 1 2.5 1h7A1.5 1.5 0 0 1 11 2.5V3" /></svg><span>Copy diagnostics</span></button>
    </footer>
    <span id="diagnostics-result" role="status" aria-live="polite"></span>
  </main>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    document.getElementById('compact-database').addEventListener('click', () => vscode.postMessage({ action: 'compactDatabase' }));
    let outdatedServerKey;
    document.getElementById('stop-outdated-server').addEventListener('click', () => {
      if (outdatedServerKey) vscode.postMessage({ action: 'stopOutdatedServer', key: outdatedServerKey });
    });
    const refresh = () => {
      if (!document.hidden) vscode.postMessage({ action: 'refresh' });
    };
    let refreshTimer;
    const updatePolling = () => {
      clearInterval(refreshTimer);
      if (!document.hidden) {
        refresh();
        refreshTimer = setInterval(refresh, 5000);
      }
    };
    document.addEventListener('visibilitychange', updatePolling);
    window.addEventListener('pagehide', () => clearInterval(refreshTimer));
    const copyButton = document.getElementById('copy-diagnostics');
    copyButton.addEventListener('click', () => {
      vscode.postMessage({ action: 'copyDiagnostics', includePaths: false });
    });
    window.addEventListener('message', (event) => {
      if (event.data?.type === 'about-update') {
        const data = event.data.data;
        const fields = {
          ...data,
          statusLabel: data.loading ? 'Loading details...' : data.healthy ? 'System ready' : 'Needs attention',
          autoUpdate: data.autoUpdate ? 'Enabled' : 'Disabled',
          updateTitle: data.updateTitle ?? 'OpenCode update available',
          updateNotice: data.updateNotice ?? '',
          outdatedServerNotice: data.outdatedServerNotice ?? '',
        };
        document.querySelectorAll('[data-about-field]').forEach((element) => {
          element.textContent = fields[element.dataset.aboutField];
        });
        const status = document.getElementById('server-status');
        status.classList.toggle('loading', Boolean(data.loading));
        status.classList.toggle('healthy', !data.loading && data.healthy);
        status.classList.toggle('unhealthy', !data.loading && !data.healthy);
        document.getElementById('update-notice').hidden = !data.updateNotice;
        outdatedServerKey = data.outdatedServerKey;
        document.getElementById('outdated-server-notice').hidden = !data.outdatedServerNotice;
        document.querySelectorAll('[data-other-clients]').forEach((element) => {
          element.hidden = !(Number(data.otherClients) > 0);
        });
      }
      if (event.data?.type === 'diagnostics-result' && typeof event.data.text === 'string') {
        document.getElementById('diagnostics-result').textContent = event.data.text;
      }
    });
    updatePolling();
  </script>
</body>
</html>`;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function escapeHtmlAttribute(value: string): string {
  return escapeHtml(value).replaceAll('`', '&#96;');
}
