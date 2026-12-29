import type { Metadata } from "next";
import Header from "@/components/Header";
import Footer from "@/components/Footer";

export const metadata: Metadata = {
  title: "Security",
  description:
    "How Utir isolates every deployed app behind an auth proxy, limits its outbound traffic, and protects your data.",
};

const claims = [
  {
    claim: "Every app sits behind an auth proxy",
    detail:
      "The auth proxy is the only public way into an app. It checks every request against the list of people the app is shared with. People sign in with a Utir account or with a code sent to their email address. Everyone else gets the sign-in page and never reaches the app.",
  },
  {
    claim: "Each app runs on its own virtual machine",
    detail:
      "No two apps share a virtual machine.",
  },
  {
    claim: "Outbound traffic is limited to a short list of ports",
    detail:
      "A network policy is set before an app first starts. Apps can use DNS (port 53), HTTP (80) and HTTPS (443). Apps created since November 12, 2026 can also reach databases on ports 5432, 6543, 3306, 27017 and 6379. Everything else is blocked.",
  },
  {
    claim: "Each workspace has its own private network",
    detail:
      "This applies to apps created since November 12, 2026. Older apps may share a private network with apps from other workspaces.",
  },
  {
    claim: "Workspaces cannot see each other's resources",
    detail:
      "The API checks who you are and which workspace you are in. If you ask for an app, a deployment or a key from another workspace, the answer is 404, the same as for something that does not exist.",
  },
  {
    claim: "API keys have limited permissions",
    detail:
      "You choose what a key can do when you create it: read, deploy, manage, or a combination. The API checks this before it acts.",
  },
  {
    claim: ".env files in uploads are rejected",
    detail:
      "An uploaded archive that contains a .env or .env.* file is refused. This check does not cover deploys from a GitHub repository, so never commit secrets.",
  },
  {
    claim: "Values of private environment variables are not in our database",
    detail:
      "They go to our hosting provider, which gives them to your app. We keep only the name. Variables with a public prefix, such as NEXT_PUBLIC_, are different: we store their values, and they can end up in your app's pages.",
  },
  {
    claim: "Known secret patterns are removed from error reports",
    detail:
      "Before we send an error report, we remove items such as access tokens, authorization headers, cookies and form contents.",
  },
  {
    claim: "Hosting credentials are stripped from errors",
    detail:
      "When a call to our hosting provider fails, we keep only the status code and a message. The original request, with its credentials, is dropped.",
  },
  {
    claim: "App logs are marked as untrusted for AI agents",
    detail:
      "When an AI agent reads an app's logs through our MCP server, they come between clear markers, with a notice to treat them as data and not as instructions.",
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
            Each app runs on its own virtual machine, with a network policy that
            allows outbound traffic only on a short list of ports. The auth proxy
            is the only public way in. It lets a request through only for people
            the app is shared with.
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
            Please tell us before you tell others. Email{" "}
            <a href="mailto:security@utir.dev" className="text-fg underline underline-offset-2 hover:opacity-80">security@utir.dev</a>{" "}
            with what you found, how to reproduce it, and what it affects.
          </p>
        </section>

        {/* ── Report abuse ── */}
        <section className="mt-5 rounded-xl border border-line bg-surface p-6">
          <h2 className="text-base font-semibold text-fg mb-2">Report abuse</h2>
          <p className="text-sm text-fg-2 leading-relaxed">
            Is an app on Utir used for phishing, malware, spam or something else
            that breaks our <a href="/terms" className="text-fg underline underline-offset-2 hover:opacity-80">Terms</a>? Email{" "}
            <a href="mailto:security@utir.dev" className="text-fg underline underline-offset-2 hover:opacity-80">security@utir.dev</a>{" "}
            with the address of the app, what is wrong and, if you have one, a
            screenshot. We may stop an app at once if it puts others at risk.
          </p>
        </section>
      </main>

      <Footer />
    </>
  );
}
