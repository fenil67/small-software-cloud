/** A drawing of an app's page in the dashboard (apps/web), with made-up content. One picture for screen readers. */
const CARD = "rounded-xl border border-line bg-surface";
const SMALL = "rounded-md border border-line px-2 py-0.5 text-xs text-fg-2";

const deployments = [
  { version: "v3", when: "2 hours ago", ok: true, latest: true },
  { version: "v2", when: "yesterday", ok: false },
  { version: "v1", when: "yesterday", ok: true },
];
const logs = [
  ["9:41:02", "Server listening on port 8080"],
  ["9:41:17", "GET / 200"],
  ["9:42:31", "POST /count 201"],
  ["9:44:05", "GET /count/today 200"],
];
const people = [
  { email: "you@example.com" },
  { email: "maya@example.com" },
  { email: "sam@example.com", pending: true },
];
const variables = ["DATABASE_URL", "MAIL_API_KEY"];

export default function AppPage() {
  return (
    <div
      role="img"
      aria-label="The page of an app in the Utir dashboard: deployments and logs on the left, who can open it and environment variables on the right."
      className="app-page rounded-2xl border border-line bg-bg p-4 sm:p-7 text-[13px] text-fg"
    >
      <div aria-hidden="true">
        <div className="flex items-start justify-between gap-4 mb-6">
          <div>
            <p className="text-fg-3 mb-3">Apps / <span className="text-fg">stock-count</span></p>
            <p className="flex items-center gap-3 whitespace-nowrap text-xl sm:text-2xl font-semibold tracking-tight">
              stock-count
              <span className="flex items-center gap-1.5 rounded-full bg-surface-2 px-2.5 py-0.5 text-[13px] font-normal tracking-normal text-green">
                <span className="size-2 rounded-full bg-green" /> Live
              </span>
            </p>
            <p className="text-fg-3 mt-2">Storage: 1 GB at /data</p>
          </div>
          <span className="shrink-0 rounded-[10px] bg-accent px-4 py-2 font-medium text-accent-fg">Open app</span>
        </div>

        <div className="grid gap-6 md:grid-cols-[1.5fr_1fr] items-start">
          <div className="grid gap-4 min-w-0">
            <p className="text-[15px] font-semibold">Deployments</p>
            <div className="grid gap-0.5">
              {deployments.map((d) => (
                <div key={d.version} className={`${CARD} px-4 py-3`}>
                  <div className="flex items-center gap-2.5">
                    <span className={`size-2 rounded-full ${d.ok ? "bg-green" : "bg-[#ff6961]"}`} />
                    <span className="font-medium">
                      {d.version}
                      {d.latest && <span className="ml-1.5 text-[11px] font-normal text-fg-3">latest</span>}
                    </span>
                    <span className="flex-1" />
                    <span className={SMALL}>View logs</span>
                    <span className="hidden sm:inline text-xs text-fg-3">{d.when}</span>
                  </div>
                  {!d.ok && <p className="mt-2.5 rounded-lg border border-line bg-bg px-3 py-2.5 font-medium text-[#ff6961]">Build failed</p>}
                </div>
              ))}
            </div>
            <div className={`${CARD} overflow-hidden`}>
              <p className="flex gap-5 border-b border-line px-4">
                <span className="border-b-2 border-fg py-2.5 font-semibold">Runtime</span>
                <span className="py-2.5 text-fg-3">Build</span>
              </p>
              <div className="px-4 py-3 font-mono text-xs leading-relaxed">
                {logs.map(([time, line]) => (
                  <p key={time} className="flex gap-3 whitespace-nowrap">
                    <span className="text-fg-3">{time}</span>
                    <span className="truncate">{line}</span>
                  </p>
                ))}
              </div>
            </div>
          </div>

          <div className="grid gap-4 min-w-0">
            <div className={`${CARD} grid gap-4 p-4`}>
              <p className="text-sm font-semibold">Who can open it</p>
              <div className="grid gap-3">
                {people.map(({ email, pending }) => (
                  <div key={email} className="flex items-center gap-2">
                    <span className={`grid size-7 shrink-0 place-items-center rounded-full text-xs font-semibold text-fg-2 ${pending ? "border border-dashed border-fg-3" : "bg-surface-2"}`}>
                      {pending ? "?" : email[0].toUpperCase()}
                    </span>
                    <span className="min-w-0 flex-1 truncate">
                      {email}
                      {pending && <span className="block text-[11px] text-fg-3">Invite pending</span>}
                    </span>
                    <span className={SMALL}>Remove</span>
                  </div>
                ))}
              </div>
              <div className="flex gap-2">
                <span className="flex-1 rounded-lg border border-line bg-bg px-2.5 py-2 text-fg-3">Email address</span>
                <span className="rounded-lg bg-accent px-3.5 py-2 font-medium text-accent-fg">Add</span>
              </div>
            </div>
            <div className={`${CARD} grid gap-3 p-4`}>
              <p className="flex items-center justify-between text-sm font-semibold">
                Environment variables <span className={`${SMALL} font-normal`}>Add variable</span>
              </p>
              {variables.map((name) => (
                <p key={name} className="flex items-center gap-2">
                  <span className="flex-1 truncate font-mono text-xs">{name}</span>
                  <span className={SMALL}>Replace</span>
                  <span className={SMALL}>Remove</span>
                </p>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
