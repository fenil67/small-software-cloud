import type { Metadata } from "next";
import Header from "@/components/Header";
import Footer from "@/components/Footer";

export const metadata: Metadata = {
  title: "Docs",
  description: "CLI and MCP server reference for Utir — deploy, manage, and monitor private web apps from your terminal or AI agent.",
};

export default function DocsPage() {
  return (
    <>
      <Header />

      <main className="mx-auto max-w-3xl px-6 py-16 prose-site">
        <h1 className="text-3xl font-semibold text-fg mb-2">Documentation</h1>
        <p className="text-fg-2 mb-12 leading-relaxed">
          Deploy apps from your terminal with the CLI, or let your AI agent
          deploy them directly with the MCP server.
        </p>

        {/* ── CLI ── */}
        <section id="cli" className="mb-16">
          <h2>CLI — <code>@utir/ssc</code></h2>

          <h3>Installation</h3>
          <pre><code>npm install -g @utir/ssc</code></pre>

          <h3>Authentication</h3>
          <p>
            Generate an API key from your workspace settings, then run:
          </p>
          <pre><code>ssc login</code></pre>
          <p>Your key is saved to <code>~/.config/ssc/config.json</code>.</p>

          <h3>Commands</h3>

          <h4 className="text-sm font-semibold text-fg mt-6 mb-1">Deploy</h4>
          <pre><code>{`ssc deploy .
ssc deploy . --name my-app
ssc deploy . --app <app-id>       # redeploy an existing app
ssc deploy --github https://github.com/owner/repo`}</code></pre>
          <p>
            The first deploy prints an <code>app-id</code>. Pass{" "}
            <code>--app &lt;app-id&gt;</code> on every subsequent deploy to
            update the same app rather than create a new one.
          </p>

          <h4 className="text-sm font-semibold text-fg mt-6 mb-1">Logs</h4>
          <pre><code>{`ssc logs <app-id>                  # build log (latest deployment)
ssc logs <app-id> --runtime        # last 100 runtime log lines
ssc logs <app-id> --runtime -n 50  # last N lines (1–1000)
ssc logs <app-id> -f               # follow live (Ctrl-C to stop)
ssc logs <app-id> -f --platform    # include Fly platform messages
ssc logs <app-id> --timestamps     # prepend ISO timestamp`}</code></pre>

          <h4 className="text-sm font-semibold text-fg mt-6 mb-1">Access</h4>
          <pre><code>{`ssc share   <app-id> user@example.com  # grant access
ssc unshare <app-id> user@example.com  # revoke access
ssc access  <app-id>                   # list who has access`}</code></pre>

          <h4 className="text-sm font-semibold text-fg mt-6 mb-1">Environment variables</h4>
          <pre><code>{`ssc env list  <app-id>           # list variable names (never values)
ssc env set   <app-id> VAR_NAME  # set a value (prompted securely)
ssc env unset <app-id> VAR_NAME  # remove a variable`}</code></pre>

          <h4 className="text-sm font-semibold text-fg mt-6 mb-1">Other</h4>
          <pre><code>{`ssc status  <deployment-id>  # deployment status (JSON)
ssc destroy <app-id>         # delete an app (data is kept for 7 days)`}</code></pre>
        </section>

        {/* ── Storage ── */}
        <section id="storage" className="mb-16">
          <h2>Storage</h2>
          <p>
            Every app that runs a server gets 1 GB of storage at{" "}
            <code>/data</code>, and the <code>DATA_DIR</code> environment
            variable points to it. Files saved there are kept when you deploy
            again. Your app&apos;s <code>data/</code> folder is kept on that
            storage too, even if the app creates it while running. If your
            project already has a <code>data/</code> folder, its new files are
            copied in, but files already there are never overwritten. (A{" "}
            <code>data/</code> folder that contains code is left as it is.)
          </p>
          <p>
            Static sites have no storage. When you delete an app, its data is
            kept for 7 days; contact support to restore it.
          </p>
        </section>

        {/* ── MCP ── */}
        <section id="mcp" className="mb-16">
          <h2>MCP server — <code>@utir/ssc-mcp</code></h2>

          <h3>Installation</h3>
          <pre><code>npm install -g @utir/ssc-mcp</code></pre>

          <h3>Configuration</h3>
          <p>
            Add the server to your AI agent&apos;s MCP config (Claude Code,
            Cursor, etc.):
          </p>
          <pre><code>{`{
  "mcpServers": {
    "ssc": {
      "command": "npx",
      "args": ["@utir/ssc-mcp"],
      "env": {
        "SSC_API_KEY": "ssc_...",
        "SSC_API_URL": "https://api.utir.dev"
      }
    }
  }
}`}</code></pre>
          <p>
            Generate an API key from your workspace settings and paste it as{" "}
            <code>SSC_API_KEY</code>.
          </p>

          <h3>Tools</h3>

          <h4 className="text-sm font-semibold text-fg mt-6 mb-1">
            <code>deploy_app</code>
          </h4>
          <p>Deploy a local directory or a public GitHub repository.</p>
          <div className="overflow-x-auto">
            <table>
              <thead>
                <tr>
                  <th>Parameter</th>
                  <th>Type</th>
                  <th>Description</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td><code>local_path</code></td>
                  <td>string?</td>
                  <td>Absolute path to the local directory to zip and deploy</td>
                </tr>
                <tr>
                  <td><code>github_url</code></td>
                  <td>string?</td>
                  <td>Public GitHub HTTPS URL (e.g. https://github.com/owner/repo)</td>
                </tr>
                <tr>
                  <td><code>app_id</code></td>
                  <td>string?</td>
                  <td>Existing app ID for redeployment — omitting it creates a new app</td>
                </tr>
                <tr>
                  <td><code>app_name</code></td>
                  <td>string?</td>
                  <td>Human-readable name for a new app</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p>
            One of <code>local_path</code> or <code>github_url</code> is
            required. <strong>Always save the returned <code>app_id</code> and
            pass it on every subsequent deploy</strong> — omitting it creates a
            duplicate app.
          </p>
          <p>
            Files never uploaded: <code>.env</code>, <code>.env.*</code>,{" "}
            <code>*.key</code>, <code>*.pem</code>, <code>node_modules/</code>,{" "}
            <code>.git/</code>.
          </p>

          <h4 className="text-sm font-semibold text-fg mt-6 mb-1">
            <code>delete_app</code>
          </h4>
          <p>Deletes an app; requires confirming the app name. It goes offline right away, and its data is kept for 7 days.</p>
          <div className="overflow-x-auto">
            <table>
              <thead>
                <tr>
                  <th>Parameter</th>
                  <th>Type</th>
                  <th>Description</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td><code>app_id</code></td>
                  <td>string</td>
                  <td>The ID of the app to delete</td>
                </tr>
                <tr>
                  <td><code>confirm_name</code></td>
                  <td>string</td>
                  <td>The app&apos;s exact current name — must match exactly or the deletion is refused</td>
                </tr>
              </tbody>
            </table>
          </div>

          <h4 className="text-sm font-semibold text-fg mt-6 mb-1">
            <code>get_deployment_status</code>
          </h4>
          <p>Poll a deployment by ID.</p>
          <div className="overflow-x-auto">
            <table>
              <thead>
                <tr>
                  <th>Parameter</th>
                  <th>Type</th>
                  <th>Description</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td><code>deployment_id</code></td>
                  <td>string</td>
                  <td>Deployment ID returned by <code>deploy_app</code></td>
                </tr>
              </tbody>
            </table>
          </div>

          <h4 className="text-sm font-semibold text-fg mt-6 mb-1">
            <code>get_runtime_logs</code>
          </h4>
          <p>Fetch recent runtime log lines for an app.</p>
          <div className="overflow-x-auto">
            <table>
              <thead>
                <tr>
                  <th>Parameter</th>
                  <th>Type</th>
                  <th>Default</th>
                  <th>Description</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td><code>app_id</code></td>
                  <td>string</td>
                  <td>—</td>
                  <td>App ID</td>
                </tr>
                <tr>
                  <td><code>lines</code></td>
                  <td>number?</td>
                  <td>100</td>
                  <td>Number of lines to fetch (1–1000)</td>
                </tr>
                <tr>
                  <td><code>include_platform</code></td>
                  <td>boolean?</td>
                  <td>false</td>
                  <td>Include Fly platform messages alongside app output</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p>
            Log lines are wrapped between{" "}
            <code>
              === BEGIN/END UNTRUSTED APP LOG OUTPUT ===
            </code>{" "}
            delimiters to prevent prompt injection from app-controlled log
            content.
          </p>
        </section>

        {/* ── Rate limits ── */}
        <section className="mb-16">
          <h2>Rate limits</h2>
          <p>
            The MCP <code>deploy_app</code> tool enforces a per-process limit
            of 5 deploys per 10 minutes to prevent agent loops from running up
            costs. When the limit is hit, the tool returns an error with a
            reset time and instructions not to retry automatically.
          </p>
        </section>

        {/* ── Workspace limits ── */}
        <section className="mb-16">
          <h2>Limits</h2>
          <ul>
            <li>
              <strong>3 apps per workspace.</strong> Apps whose every deployment
              has failed do not count toward this limit — you can retry freely.
            </li>
            <li>
              <strong>30 deploys per day</strong> (rolling 24-hour window) per
              workspace.
            </li>
          </ul>
          <p>
            Need more? Email{" "}
            <a href="mailto:support@utir.dev">support@utir.dev</a> and we
            will raise the limits for your workspace.
          </p>
        </section>
      </main>

      <Footer />
    </>
  );
}
