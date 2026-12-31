import type { Metadata } from "next";
import Link from "next/link";
import Header from "@/components/Header";
import Footer from "@/components/Footer";
import { SignUpLink } from "@/components/CookieConsent";
import AppPage from "@/components/home/AppPage";
import DoorStory from "@/components/home/DoorStory";
import ExampleApps from "@/components/home/ExampleApps";
import "@/components/home/home.css";

export const metadata: Metadata = {
  title: "Utir: private hosting for the apps you build with AI",
  description:
    "Put the app you built online behind a sign-in. Add people by email and only they can open it. Free during the beta.",
};

const APP_URL = process.env.NEXT_PUBLIC_APP_URL ?? "https://app.utir.dev";
const REQUEST_URL = `${APP_URL}/request-access`;

const facts = [
  {
    title: "You see why it broke",
    text: "The build log says why a deploy failed. The runtime log says what happened after that. Paste either one back to your AI and keep going.",
  },
  {
    title: "Keys stay out of sight",
    text: "Passwords and API keys go in as variables. The page shows their names, never their values.",
  },
  {
    title: "Files stay where they are",
    text: "An app that runs a server gets 1 GB of storage at /data. It is still there after the next deploy.",
  },
  {
    title: "A wrong click is not the end",
    text: "Delete an app and its data is kept for 7 days.",
  },
];

const requests = [
  "Put this online with Utir.",
  "Let sam@example.com open it.",
  "The page is blank. Look at the logs and fix it.",
];

const comparison = [
  ["Who can open it", "Anyone who gets the link", "Whoever you build a sign-in for", "The people on your list"],
  ["What a guest needs", "Only the link", "An account you set up for them", "An email address"],
  ["Taking one person off", "You change the link for everyone", "Depends on what you built", "Press Remove"],
  ["What you run yourself", "Nothing", "The server, the sign-in, certificates and updates", "Nothing"],
];

const protections = [
  {
    title: "Every request is checked",
    text: "Utir looks at your list before a request reaches the app, not only when somebody signs in.",
  },
  { title: "Every app has a machine of its own", text: "No two apps share a virtual machine." },
  {
    title: "Apps can’t call just anywhere",
    text: "Outbound traffic is limited to a short list of ports. Everything else is blocked.",
  },
  {
    title: "Common secret files stay behind",
    text: "When you deploy a folder, .env files and common key files such as .pem and .key are left out.",
  },
];

const questions = [
  {
    q: "Isn’t a secret link enough?",
    a: "Until somebody forwards it. Whoever has a public link can open the app. On Utir, a forwarded link shows the sign-in page.",
  },
  {
    q: "Why not rent a small server?",
    a: "You can, and your app will run there. You also set up the sign-in, the emails with codes, the certificates, the logs and the updates, and keep them working. Utir does that part.",
  },
  {
    q: "My AI tool can publish apps itself. Why Utir?",
    a: "If that does what you need, use it. Utir takes an app made with any tool, runs its server code and keeps its files, and your guests need nothing but an email address.",
  },
  {
    q: "Do my guests need an account?",
    a: "No. They type the email address you added and get a six-digit code.",
  },
  {
    q: "What can it run?",
    a: "Node.js, static sites, and Python apps made with Flask or FastAPI as they are. Anything else that serves HTTP works with a Dockerfile. WebSockets work too.",
  },
  {
    q: "Can I take my app somewhere else later?",
    a: "Yes. It stays a normal app that runs anywhere. Keep your own copy of the code, as you would with any host.",
  },
  {
    q: "What should I not put on it?",
    a: "This is a beta. Leave out health records, payment card data, government ID numbers and anything where a failure could hurt someone.",
  },
  { q: "What does it cost?", a: "Nothing during the beta." },
  {
    q: "Who can join?",
    a: "People who are 18 or older and live in the United States or India. You ask for access with a short form.",
  },
];

const SECTION = "mx-auto max-w-5xl px-6 py-24 sm:py-32";
const H2 = "text-4xl sm:text-5xl font-semibold tracking-tight text-balance text-fg";
const LEAD = "mt-5 max-w-xl text-lg text-fg-2 leading-relaxed";
const LINK = "text-fg underline decoration-fg-3 underline-offset-4 hover:decoration-fg";

export default function LandingPage() {
  return (
    <div className="always-dark flex flex-col flex-1">
      <Header />

      <main>
        <DoorStory requestUrl={REQUEST_URL} />

        {/* ── The dashboard ──────────────────────────────────────────────── */}
        <section id="details" className={`${SECTION} scroll-mt-14`}>
          <h2 className={H2}>One page for each app</h2>
          <p className={LEAD}>
            The guest list, the logs and the settings are in one place. This is
            what you see after a deploy.
          </p>
          <div className="mt-14">
            <AppPage />
          </div>
          <dl className="mt-16 grid gap-x-12 gap-y-10 sm:grid-cols-2">
            {facts.map((f) => (
              <div key={f.title}>
                <dt className="text-lg font-semibold text-fg">{f.title}</dt>
                <dd className="mt-2 max-w-md text-fg-2 leading-relaxed">{f.text}</dd>
              </div>
            ))}
          </dl>
        </section>

        {/* ── Two ways to deploy ─────────────────────────────────────────── */}
        <section className="border-t border-line">
          <div className={SECTION}>
            <h2 className={H2}>Two ways to put an app online</h2>
            <div className="mt-14 grid gap-16 md:grid-cols-2 md:gap-12">
              <div className="min-w-0">
                <h3 className="text-xl font-semibold text-fg">Ask your AI</h3>
                <p className="mt-2 text-fg-2 leading-relaxed">
                  Add the Utir tool to Claude Desktop, Cursor or Gemini CLI once.
                  After that, plain words are enough.
                </p>
                <ul className="mt-8 grid justify-items-start gap-3">
                  {requests.map((r) => (
                    <li key={r} className="rounded-2xl rounded-bl-md bg-surface-2 px-4 py-2.5 text-fg">
                      {r}
                    </li>
                  ))}
                </ul>
                <p className="mt-8">
                  <Link href="/docs#mcp" className={LINK}>Set up the Utir tool</Link>
                </p>
              </div>
              <div className="min-w-0">
                <h3 className="text-xl font-semibold text-fg">Run one command</h3>
                <p className="mt-2 text-fg-2 leading-relaxed">
                  From the folder of your app. Node.js, Flask, FastAPI and
                  static sites need no setup files, and a Dockerfile covers the
                  rest.
                </p>
                <pre
                  className="mt-8 overflow-x-auto rounded-xl border border-line bg-surface px-5 py-4 text-sm font-mono leading-loose"
                  aria-label="What the command prints"
                >
                  <code>
                    <span className="text-fg">npx @utir/ssc deploy .</span>
                    {"\n"}
                    <span className="text-fg-2">
                      {"Zipping . …\nDeployment started\nStreaming logs…\nApp URL: your private link\n"}
                    </span>
                    <span className="text-green">Done.</span>
                  </code>
                </pre>
                <p className="mt-8">
                  <Link href="/docs" className={LINK}>Read the docs</Link>
                </p>
              </div>
            </div>
          </div>
        </section>

        {/* ── Examples ───────────────────────────────────────────────────── */}
        <section className="border-t border-line">
          <div className={SECTION}>
            <h2 className={H2}>Made for small apps</h2>
            <p className={LEAD}>
              The kind that a few people need and nobody else should see. Three
              examples:
            </p>
            <ExampleApps />
          </div>
        </section>

        {/* ── Comparison ─────────────────────────────────────────────────── */}
        <section className="border-t border-line">
          <div className={SECTION}>
            <h2 className={H2}>Other ways to show someone your app</h2>
            <table className="compare mt-14">
              <thead>
                <tr>
                  <td />
                  <th scope="col">A public link</th>
                  <th scope="col">Your own server</th>
                  <th scope="col">Utir</th>
                </tr>
              </thead>
              <tbody>
                {comparison.map(([row, link, server, utir]) => (
                  <tr key={row}>
                    <th scope="row">{row}</th>
                    <td data-label="A public link">{link}</td>
                    <td data-label="Your own server">{server}</td>
                    <td data-label="Utir">{utir}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        {/* ── Security ───────────────────────────────────────────────────── */}
        <section className="border-t border-line">
          <div className={`${SECTION} grid gap-14 md:grid-cols-[1fr_1.2fr]`}>
            <div>
              <h2 className={H2}>What holds the door</h2>
              <p className="mt-6">
                <Link href="/security" className={LINK}>Read the full list</Link>
              </p>
              <div className="closed-door" aria-hidden="true" />
            </div>
            <dl className="grid content-start gap-9">
              {protections.map((p) => (
                <div key={p.title}>
                  <dt className="text-lg font-semibold text-fg">{p.title}</dt>
                  <dd className="mt-2 text-fg-2 leading-relaxed">{p.text}</dd>
                </div>
              ))}
            </dl>
          </div>
        </section>

        {/* ── Questions ──────────────────────────────────────────────────── */}
        <section className="border-t border-line">
          <div className={`${SECTION} grid gap-14 md:grid-cols-[1fr_1.2fr]`}>
            <h2 className={H2}>Questions people ask</h2>
            <div>
              {questions.map(({ q, a }) => (
                <details key={q} className="question border-b border-line">
                  <summary className="flex cursor-pointer items-center justify-between gap-6 py-5 text-lg font-medium text-fg">
                    {q}
                  </summary>
                  <p className="pb-6 pr-10 text-fg-2 leading-relaxed">{a}</p>
                </details>
              ))}
            </div>
          </div>
        </section>

        {/* ── CTA ────────────────────────────────────────────────────────── */}
        <section className="last-door relative border-t border-line">
          <div className={`${SECTION} relative`}>
            <h2 className={`${H2} max-w-md`}>Put your app behind the door.</h2>
            <p className={LEAD}>Tell us what you want to build. The beta is free.</p>
            <p className="mt-9">
              <SignUpLink href={REQUEST_URL} className="button">
                Request beta access
              </SignUpLink>
            </p>
          </div>
        </section>
      </main>

      <Footer />
    </div>
  );
}
