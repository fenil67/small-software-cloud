import Link from "next/link";

export default function Footer() {
  return (
    <footer className="border-t border-line mt-auto">
      <div className="mx-auto max-w-5xl px-6 py-8 flex flex-col sm:flex-row items-center justify-between gap-4 text-sm text-fg-3">
        <span>© {new Date().getFullYear()} Utir</span>
        <nav aria-label="Footer navigation">
          <ul className="flex items-center gap-6">
            <li>
              <Link href="/privacy" className="hover:text-fg transition-colors">
                Privacy
              </Link>
            </li>
            <li>
              <Link href="/terms" className="hover:text-fg transition-colors">
                Terms
              </Link>
            </li>
            <li>
              <Link href="/security" className="hover:text-fg transition-colors">
                Security
              </Link>
            </li>
          </ul>
        </nav>
      </div>
    </footer>
  );
}
