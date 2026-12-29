const SITE_URL = "https://utir.dev";
const INLINE = "font-medium text-fg underline underline-offset-3";

const link = (path: string, text: string, className?: string) => (
  <a href={`${SITE_URL}/${path}`} target="_blank" rel="noopener noreferrer" className={className}>{text}</a>
);

/** The label of the checkbox that every user has to tick. */
export function AgreeLabel() {
  return <>I agree to the {link("terms", "Terms", INLINE)} and {link("privacy", "Privacy Policy", INLINE)}</>;
}

/** Small links under the sign-in and sign-up forms and at the end of Settings. */
export function LegalLinks() {
  return (
    <p className="mt-4 flex justify-center gap-4 text-xs text-fg-3">
      {link("terms", "Terms", "hover:text-fg")}
      {link("privacy", "Privacy", "hover:text-fg")}
    </p>
  );
}
