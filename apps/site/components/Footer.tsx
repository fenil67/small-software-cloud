import Link from "next/link";
import { Logo } from "@/components/brand/Logo";

export default function Footer() {
  return (
    <footer className="border-t border-line mt-auto">
      <div className="mx-auto max-w-5xl px-6 py-8 flex flex-col sm:flex-row items-center justify-between gap-4 text-sm text-fg-3">
        <span className="flex items-center gap-2">
          <Logo height={20} />
          <span>© {new Date().getFullYear()}</span>
        </span>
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
            <li>
              <a href="mailto:support@utir.dev" className="hover:text-fg transition-colors">
                Help: support@utir.dev
              </a>
            </li>
          </ul>
        </nav>
      </div>
    </footer>
  );
}
