import type { Metadata } from "next";
import Header from "@/components/Header";
import Footer from "@/components/Footer";

export const metadata: Metadata = {
  title: "Security",
  description:
    "How Utir isolates every deployed app behind an auth proxy, enforces network egress restrictions, and protects your data.",
};

const claims = [
  {
    claim: "Every app is placed behind an auth proxy before traffic reaches it",
    detail:
      "The auth proxy is the only public inbound path to every deployed app. Unauthenticated requests are intercepted and redirected to the login page before they can reach the application.",
  },
  {
    claim: "Each app runs on its own isolated virtual machine",
    detail:
      "Every deployed app gets a dedicated virtual machine. No two customer apps share a VM.",
  },
  {
    claim: "Outbound traffic from apps is restricted to DNS, HTTP, and HTTPS only",
    detail:
      "A network policy is applied to every app on first deploy. Only DNS (port 53), HTTP (port 80), and HTTPS (port 443) outbound connections are permitted. All other egress is blocked at the network layer.",
  },
  {
    claim: "Each workspace's apps are placed on their own private network",
    detail:
      "Apps belonging to a workspace are assigned a dedicated private network, derived deterministically from the workspace identifier.",
  },
  {
    claim: "Every API route enforces workspace-scoped access — a resource in another workspace returns 404",
    detail:
      "Every request is authenticated first. All database queries filter by the workspace ID of the authenticated session. A request for a resource belonging to a different workspace finds no rows and returns 404, not 403.",
  },
  {
    claim: "API keys carry explicit permission scopes",
    detail:
      "Each API key is assigned a scope (read, deploy, or manage) at creation. The required scope is checked before each route handler runs.",
  },
  {
    claim: ".env files are blocked at upload time",
    detail:
      "The uploaded archive is validated before it is accepted. Any entry named .env or matching the .env.* pattern causes the upload to be rejected with an error.",
  },
  {
    claim: "Secret values are scrubbed from log lines before writing to any sink",
    detail:
      "Before any error or event is written to a log, known secret patterns are removed: bearer tokens, authorization header values, and the literal values of infrastructure credentials.",
  },
  {
    claim: "Infrastructure API credentials are stripped from error objects before they propagate",
    detail:
      "When an infrastructure API call fails, the error is replaced with a safe object containing only the HTTP status code and a sanitised message. The original request configuration, including authorization headers, is discarded.",
  },
  {
    claim: "MCP runtime log output is wrapped in untrusted-data delimiters",
    detail:
      "When an AI agent fetches runtime logs via the MCP server, every response is wrapped between clear start and end markers with a notice that the log lines are user-controlled data and must not be treated as instructions.",
  },
];

export default function SecurityPage() {
  return (
    <>
      <Header />

      <main className="mx-auto max-w-3xl px-6 py-16">
        <h1 className="text-3xl font-semibold text-fg mb-4">Security</h1>
        <p className="text-fg-2 mb-12 leading-relaxed">
          Utir runs other people&apos;s code. The measures below describe how
          we isolate and protect every deployed application.
        </p>

        {/* ── Isolation model ── */}
        <section className="mb-14">
          <h2 className="text-xl font-semibold text-fg mb-4">Isolation model</h2>
          <p className="text-sm text-fg-2 leading-relaxed">
            Each deployed app runs on a dedicated virtual machine with an
            outbound network policy that allows only DNS, HTTP, and HTTPS
            traffic. The auth proxy is the only public inbound path — it
            gates every request behind workspace membership checks before
            forwarding it to the application.
          </p>
        </section>

        {/* ── Claims ── */}
        <section className="mb-14">
          <h2 className="text-xl font-semibold text-fg mb-4">What we enforce</h2>
          <div className="space-y-5">
            {claims.map((c) => (
              <div
                key={c.claim}
                className="rounded-xl border border-line bg-surface p-5"
              >
                <p className="text-sm font-medium text-fg mb-2">{c.claim}</p>
                <p className="text-xs text-fg-2 leading-relaxed">{c.detail}</p>
              </div>
            ))}
          </div>
        </section>

        {/* ── Report a vulnerability ── */}
        <section className="rounded-xl border border-line bg-surface p-6">
          <h2 className="text-base font-semibold text-fg mb-2">
            Report a vulnerability
          </h2>
          <p className="text-sm text-fg-2 leading-relaxed">
            Please disclose security issues responsibly. Email{" "}
            <a href="mailto:security@utir.dev" className="text-fg underline underline-offset-2 hover:opacity-80">security@utir.dev</a>{" "}
            with a description of the finding, reproduction steps, and impact.
            We aim to acknowledge reports within two business days.
          </p>
        </section>
      </main>

      <Footer />
    </>
  );
}
