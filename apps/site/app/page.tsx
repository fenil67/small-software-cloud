import type { Metadata } from "next";
import Link from "next/link";
import Header from "@/components/Header";
import Footer from "@/components/Footer";
import { SignUpLink } from "@/components/CookieConsent";

export const metadata: Metadata = {
  title: "Utir — Live private web apps in one command",
  description:
    "Turn the app you or your AI built into a live private web app — deployed in one command, shared only with the people you invite.",
};

const APP_URL = process.env.NEXT_PUBLIC_APP_URL ?? "https://app.utir.dev";

const steps = [
  {
    num: "01",
    title: "Build your app",
    body: "Write it yourself or let your AI agent build it. Any language, any framework — if it listens on a port, Utir can host it.",
  },
  {
    num: "02",
    title: "Deploy with one command",
    body: (
      <>
        Run{" "}
        <code className="font-mono text-sm bg-surface-2 px-1.5 py-0.5 rounded">
          npx @utir/ssc deploy .
        </code>{" "}
        from your terminal, or call{" "}
        <code className="font-mono text-sm bg-surface-2 px-1.5 py-0.5 rounded">
          deploy_app
        </code>{" "}
        from the{" "}
        <code className="font-mono text-sm bg-surface-2 px-1.5 py-0.5 rounded">
          @utir/ssc-mcp
        </code>{" "}
        server inside Claude or Cursor. Utir builds, deploys, and gives you a live URL in under a minute.
      </>
    ),
  },
  {
    num: "03",
    title: "Share with your team",
    body: "Invite people by email. Only invited users can access the app — everyone else sees a login wall. Revoke access any time.",
  },
];

const forWho = [
  {
    heading: "AI agents",
    text: "Claude, Cursor, and other agents that build tools and need a live URL to test or share them.",
  },
  {
    heading: "Developers",
    text: "Ship internal tools, prototypes, and staging environments without maintaining your own infrastructure.",
  },
  {
    heading: "Teams",
    text: "Share apps with colleagues. Workspace-scoped access means your apps stay private to your organisation.",
  },
];

export default function LandingPage() {
  return (
    <>
      <Header />

      <main>
        {/* ── Hero ───────────────────────────────────────────────────────── */}
        <section className="mx-auto max-w-5xl px-6 pt-24 pb-20 text-center">
          <h1 className="text-4xl sm:text-5xl md:text-6xl font-semibold tracking-tight text-fg leading-tight max-w-3xl mx-auto">
            Turn the app you or your AI built into a live private web&nbsp;app.
          </h1>
          <p className="mt-6 text-lg text-fg-2 max-w-xl mx-auto">
            Deploy any app with one command. Share it with your team. Only
            invited people can access it.
          </p>
          <div className="mt-10 flex flex-col sm:flex-row items-center justify-center gap-4">
            <SignUpLink
              href={`${APP_URL}/request-access`}
              className="px-6 py-3 rounded-lg bg-accent text-accent-fg font-medium text-base hover:opacity-90 transition-opacity"
            >
              Request beta access
            </SignUpLink>
            <Link
              href="/docs"
              className="px-6 py-3 rounded-lg border border-line text-fg text-base hover:border-fg-3 transition-colors"
            >
              Read the docs
            </Link>
          </div>
        </section>

        {/* ── Terminal preview ────────────────────────────────────────────── */}
        <section className="mx-auto max-w-2xl px-6 pb-20">
          <div
            className="rounded-xl border border-line bg-surface overflow-hidden"
            aria-label="Terminal showing deploy command"
          >
            <div className="flex items-center gap-1.5 px-4 py-3 border-b border-line">
              <span className="w-3 h-3 rounded-full bg-surface-2" aria-hidden="true" />
              <span className="w-3 h-3 rounded-full bg-surface-2" aria-hidden="true" />
              <span className="w-3 h-3 rounded-full bg-surface-2" aria-hidden="true" />
            </div>
            <pre className="px-5 py-4 text-sm font-mono text-fg leading-relaxed overflow-x-auto">
              <code>
                <span className="text-fg-3">$</span>{" "}
                <span>npx @utir/ssc deploy .</span>
                {"\n"}
                <span className="text-fg-2">  Zipping project…</span>
                {"\n"}
                <span className="text-fg-2">  Building image…</span>
                {"\n"}
                <span className="text-fg-2">  Deploying…</span>
                {"\n"}
                <span className="text-green">✓ Live — private link ready</span>
              </code>
            </pre>
          </div>
        </section>

        {/* ── How it works ────────────────────────────────────────────────── */}
        <section className="mx-auto max-w-5xl px-6 pb-24">
          <h2 className="text-2xl font-semibold text-fg text-center mb-12">
            How it works
          </h2>
          <ol className="grid grid-cols-1 sm:grid-cols-3 gap-8">
            {steps.map((s) => (
              <li key={s.num} className="flex flex-col gap-3">
                <span className="text-xs font-mono text-fg-3">{s.num}</span>
                <h3 className="text-base font-semibold text-fg">{s.title}</h3>
                <p className="text-sm text-fg-2 leading-relaxed">{s.body}</p>
              </li>
            ))}
          </ol>
        </section>

        {/* ── Who it's for ────────────────────────────────────────────────── */}
        <section className="border-t border-line">
          <div className="mx-auto max-w-5xl px-6 py-24">
            <h2 className="text-2xl font-semibold text-fg text-center mb-12">
              Built for you and your AI
            </h2>
            <ul className="grid grid-cols-1 sm:grid-cols-3 gap-8">
              {forWho.map((item) => (
                <li key={item.heading} className="flex flex-col gap-2">
                  <h3 className="text-base font-semibold text-fg">
                    {item.heading}
                  </h3>
                  <p className="text-sm text-fg-2 leading-relaxed">{item.text}</p>
                </li>
              ))}
            </ul>
          </div>
        </section>

        {/* ── Packages callout ────────────────────────────────────────────── */}
        <section className="border-t border-line">
          <div className="mx-auto max-w-5xl px-6 py-24">
            <h2 className="text-2xl font-semibold text-fg text-center mb-3">
              Two ways to deploy
            </h2>
            <p className="text-center text-fg-2 mb-12 max-w-lg mx-auto text-sm">
              From your terminal or directly from your AI agent — same API, same
              results.
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
              <div className="rounded-xl border border-line bg-surface p-6">
                <h3 className="font-semibold text-fg mb-1">CLI</h3>
                <p className="text-sm text-fg-3 mb-4">
                  <code className="font-mono">@utir/ssc</code>
                </p>
                <pre className="text-sm font-mono text-fg-2 bg-surface-2 rounded-lg p-3 overflow-x-auto">
                  <code>npm install -g @utir/ssc{"\n"}ssc deploy .</code>
                </pre>
                <Link
                  href="/docs"
                  className="mt-4 inline-block text-sm text-fg hover:underline underline-offset-2"
                >
                  CLI reference →
                </Link>
              </div>
              <div className="rounded-xl border border-line bg-surface p-6">
                <h3 className="font-semibold text-fg mb-1">MCP server</h3>
                <p className="text-sm text-fg-3 mb-4">
                  <code className="font-mono">@utir/ssc-mcp</code>
                </p>
                <pre className="text-sm font-mono text-fg-2 bg-surface-2 rounded-lg p-3 overflow-x-auto">
                  <code>
                    npm install -g @utir/ssc-mcp{"\n"}# add ssc-mcp to your AI{"\n"}# agent&apos;s MCP config
                  </code>
                </pre>
                <Link
                  href="/docs#mcp"
                  className="mt-4 inline-block text-sm text-fg hover:underline underline-offset-2"
                >
                  MCP quickstart →
                </Link>
              </div>
            </div>
          </div>
        </section>

        {/* ── CTA ─────────────────────────────────────────────────────────── */}
        <section className="border-t border-line">
          <div className="mx-auto max-w-5xl px-6 py-24 text-center">
            <h2 className="text-3xl font-semibold text-fg mb-4">
              Ready to ship?
            </h2>
            <p className="text-fg-2 mb-8 max-w-sm mx-auto text-sm">
              Create a workspace and deploy your first app in minutes.
            </p>
            <SignUpLink
              href={`${APP_URL}/request-access`}
              className="inline-block px-8 py-3 rounded-lg bg-accent text-accent-fg font-medium hover:opacity-90 transition-opacity"
            >
              Request beta access
            </SignUpLink>
          </div>
        </section>
      </main>

      <Footer />
    </>
  );
}
