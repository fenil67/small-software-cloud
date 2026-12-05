import Link from "next/link";

const APP_URL = process.env.NEXT_PUBLIC_APP_URL ?? "#";

export default function Header() {
  return (
    <header className="sticky top-0 z-50 border-b border-line bg-bg/90 backdrop-blur-sm">
      <div className="mx-auto max-w-5xl px-6 h-14 flex items-center justify-between">
        <Link
          href="/"
          className="text-fg font-semibold text-base tracking-tight"
          aria-label="Utir home"
        >
          Utir
        </Link>

        <nav aria-label="Site navigation">
          <ul className="flex items-center gap-6 text-sm text-fg-2">
            <li>
              <Link href="/docs" className="hover:text-fg transition-colors">
                Docs
              </Link>
            </li>
            <li>
              <Link href="/security" className="hover:text-fg transition-colors">
                Security
              </Link>
            </li>
            <li>
              <a
                href={APP_URL}
                className="ml-2 px-3 py-1.5 rounded-md bg-accent text-accent-fg text-sm font-medium hover:opacity-90 transition-opacity"
              >
                Sign in
              </a>
            </li>
          </ul>
        </nav>
      </div>
    </header>
  );
}
