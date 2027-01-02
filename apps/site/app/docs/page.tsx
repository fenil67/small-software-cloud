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

      <main className="mx-auto w-full max-w-3xl px-6 py-16 prose-site">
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
            Create an API key in the dashboard, under API keys, then run:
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
ssc env unset <app-id> VAR_NAME  # remove a variable
ssc env apply <app-id>           # restart the app so changes take effect`}</code></pre>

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
        <section id="mcp" className="mb-16 scroll-mt-20">
          <h2>MCP server — <code>@utir/ssc-mcp</code></h2>
          <p>
            It runs on your computer over stdio. You need Node.js 20 or newer
            and a Utir API key (create one in the dashboard, under API keys).
          </p>

          <h3>Setup</h3>
          <p>
            Add this to your AI app&apos;s MCP config and replace{" "}
            <code>YOUR_UTIR_API_KEY</code> with your key. Keep the file private
            and never commit it.
          </p>
          <pre><code>{`{
  "mcpServers": {
    "utir": {
      "command": "npx",
      "args": ["-y", "@utir/ssc-mcp"],
      "env": {
        "SSC_API_KEY": "YOUR_UTIR_API_KEY",
        "SSC_API_URL": "https://api.utir.dev"
      }
    }
  }
}`}</code></pre>
          <ul>
            <li>
              <strong>Claude Desktop:</strong> open Settings → Developer → Edit
              Config, add it to <code>claude_desktop_config.json</code>, then
              restart Claude Desktop.
            </li>
            <li>
              <strong>Cursor:</strong> add it to <code>~/.cursor/mcp.json</code>.
            </li>
            <li>
              <strong>Gemini CLI:</strong> add it to{" "}
              <code>~/.gemini/settings.json</code>.
            </li>
            <li>
              <strong>ChatGPT:</strong> not supported. ChatGPT needs a remote
              MCP server over HTTPS, and this one is local (stdio).
            </li>
          </ul>

          <h3>Tools</h3>
          <div className="overflow-x-auto">
            <table>
              <thead>
                <tr>
                  <th>Tool</th>
                  <th>What it does</th>
                  <th>Key scope</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td><code>list_apps</code></td>
                  <td>List apps: name, id, URL and status</td>
                  <td>any</td>
                </tr>
                <tr>
                  <td><code>deploy_app</code></td>
                  <td>Deploy a local directory or public GitHub URL and wait for the result</td>
                  <td><code>deploy</code></td>
                </tr>
                <tr>
                  <td><code>get_deployment_status</code></td>
                  <td>Show the status of a deployment, and why it failed</td>
                  <td>any</td>
                </tr>
                <tr>
                  <td><code>get_runtime_logs</code></td>
                  <td>Show recent log lines from a running app</td>
                  <td>any</td>
                </tr>
                <tr>
                  <td><code>share_app</code></td>
                  <td>Give one person access by email (the agent must confirm the email with you first)</td>
                  <td><code>manage</code></td>
                </tr>
                <tr>
                  <td><code>unshare_app</code></td>
                  <td>Remove one person&apos;s access by email</td>
                  <td><code>manage</code></td>
                </tr>
                <tr>
                  <td><code>list_access</code></td>
                  <td>List who an app is shared with</td>
                  <td><code>manage</code></td>
                </tr>
                <tr>
                  <td><code>env_list</code></td>
                  <td>List environment variable names, never secret values</td>
                  <td>any</td>
                </tr>
                <tr>
                  <td><code>env_unset</code></td>
                  <td>Remove an environment variable</td>
                  <td><code>manage</code></td>
                </tr>
                <tr>
                  <td><code>env_apply</code></td>
                  <td>Restart the app so variable changes take effect</td>
                  <td><code>manage</code></td>
                </tr>
                <tr>
                  <td><code>delete_app</code></td>
                  <td>Delete an app (needs its exact name). Its data is kept for 7 days; contact support to restore it</td>
                  <td><code>manage</code></td>
                </tr>
              </tbody>
            </table>
          </div>
          <p>
            The CLI and the MCP server never upload files that usually hold
            secrets, whatever <code>.gitignore</code> says: for example{" "}
            <code>.env</code>, <code>*.key</code>, <code>*.pem</code>,{" "}
            <code>id_rsa</code> and <code>service-account.json</code>. They tell
            you which files they left out. <code>node_modules/</code> and{" "}
            <code>.git/</code> are not uploaded either.
          </p>

          <h3>Setting environment variables</h3>
          <p>
            There is no tool for setting a value, on purpose: anything you type
            into an AI chat is sent to the AI provider. Never paste a secret
            into the chat. Set it in your own terminal instead, where{" "}
            <code>APP</code> is the app id from <code>list_apps</code>:
          </p>
          <pre><code>{`npx @utir/ssc login              # once, to save your API key
npx @utir/ssc env set APP NAME   # asks for the value in a hidden prompt
npx @utir/ssc env apply APP      # restarts the app with the new value`}</code></pre>
          <p>
            Or use the app&apos;s page in the{" "}
            <a href="https://app.utir.dev">dashboard</a>.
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
              has failed do not count toward this limit, so you can retry freely.
              One exception: an app that was built but crashed on startup does
              count until you deploy it successfully or delete it.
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
