import type { Metadata } from "next";
import Header from "@/components/Header";
import Footer from "@/components/Footer";

export const metadata: Metadata = {
  title: "Terms of Service",
  description: "Terms governing use of the Utir service.",
};

export default function TermsPage() {
  return (
    <>
      <Header />

      <main className="mx-auto max-w-3xl px-6 py-16">
        {/* Draft banner */}
        <div className="mb-10 rounded-lg border border-line bg-surface px-5 py-4 text-sm text-fg-2">
          <strong className="text-fg">Draft — pending legal review.</strong>{" "}
          These terms are not yet in effect. Placeholders like{" "}
          <code className="font-mono text-xs bg-surface-2 px-1 py-0.5 rounded">
            [LEGAL ENTITY NAME]
          </code>{" "}
          and{" "}
          <code className="font-mono text-xs bg-surface-2 px-1 py-0.5 rounded">
            [GOVERNING LAW JURISDICTION]
          </code>{" "}
          must be filled in before publication.
        </div>

        <div className="prose-site">
          <h1 className="text-3xl font-semibold text-fg mb-2">Terms of Service</h1>
          <p>Last updated: [DATE]</p>

          <h2>Agreement</h2>
          <p>
            These Terms of Service (&ldquo;Terms&rdquo;) govern your access to
            and use of Utir, operated by{" "}
            <strong>[LEGAL ENTITY NAME]</strong> (&ldquo;we&rdquo;,
            &ldquo;our&rdquo;, &ldquo;us&rdquo;). By creating an account or
            using the service you agree to these Terms. If you do not agree,
            do not use the service.
          </p>

          <h2>The service</h2>
          <p>
            Utir lets you deploy web applications to hosted infrastructure and
            share access with invited users. We reserve the right to modify,
            suspend, or discontinue any part of the service at any time with
            reasonable notice.
          </p>

          <h2>Your account</h2>
          <p>
            You must be at least 16 years old to use the service. You are
            responsible for maintaining the security of your account credentials
            and for all activity that occurs under your account. Notify us
            immediately at <strong>[CONTACT EMAIL]</strong> if you suspect
            unauthorised access.
          </p>

          <h2>Acceptable use</h2>
          <p>You must not use Utir to:</p>
          <ul>
            <li>Deploy applications that are illegal under applicable law.</li>
            <li>Distribute malware, spam, or phishing content.</li>
            <li>
              Attempt to compromise the security or integrity of the platform
              or any other user&apos;s applications.
            </li>
            <li>
              Use the service in a way that imposes an unreasonable load on
              shared infrastructure.
            </li>
            <li>
              Scrape or extract data from other users&apos; applications without
              authorisation.
            </li>
          </ul>
          <p>
            We may suspend or terminate accounts that violate these rules
            without prior notice.
          </p>

          <h2>Your content</h2>
          <p>
            You retain ownership of the application code and data you deploy.
            By using the service you grant us a limited licence to host, build,
            and serve your application as necessary to provide the service.
            You represent that you have the rights to deploy your content and
            that it does not infringe any third-party intellectual property
            rights.
          </p>

          <h2>Payments and billing</h2>
          <p>
            Pricing and billing terms are described at{" "}
            <strong>[PRICING PAGE URL]</strong>. All fees are
            non-refundable unless required by applicable law. We may change
            pricing with <strong>[NOTICE PERIOD]</strong> notice.
          </p>

          <h2>Intellectual property</h2>
          <p>
            The Utir name, logo, and service (excluding your content) are owned
            by <strong>[LEGAL ENTITY NAME]</strong>. Nothing in these Terms
            grants you a right to use our trademarks or branding.
          </p>

          <h2>Disclaimer of warranties</h2>
          <p>
            THE SERVICE IS PROVIDED &ldquo;AS IS&rdquo; WITHOUT WARRANTY OF
            ANY KIND, EXPRESS OR IMPLIED, INCLUDING WARRANTIES OF
            MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE, OR
            NON-INFRINGEMENT. WE DO NOT WARRANT THAT THE SERVICE WILL BE
            UNINTERRUPTED, ERROR-FREE, OR SECURE.
          </p>

          <h2>Limitation of liability</h2>
          <p>
            TO THE MAXIMUM EXTENT PERMITTED BY APPLICABLE LAW, WE WILL NOT BE
            LIABLE FOR ANY INDIRECT, INCIDENTAL, SPECIAL, CONSEQUENTIAL, OR
            PUNITIVE DAMAGES, OR FOR ANY LOSS OF PROFITS, DATA, OR GOODWILL,
            ARISING OUT OF OR IN CONNECTION WITH THE SERVICE.
          </p>

          <h2>Indemnification</h2>
          <p>
            You agree to indemnify and hold us harmless from any claims,
            damages, or costs arising from your use of the service, your
            content, or your violation of these Terms.
          </p>

          <h2>Termination</h2>
          <p>
            You may delete your account at any time from your workspace
            settings. We may suspend or terminate your account for violations
            of these Terms. On termination your deployed applications will be
            deleted and your data removed in accordance with our{" "}
            <a href="/privacy">Privacy Policy</a>.
          </p>

          <h2>Governing law</h2>
          <p>
            These Terms are governed by the laws of{" "}
            <strong>[GOVERNING LAW JURISDICTION]</strong>. Any disputes will be
            resolved in the courts of{" "}
            <strong>[DISPUTE RESOLUTION VENUE]</strong>, and you consent to
            personal jurisdiction there.
          </p>

          <h2>Changes to these terms</h2>
          <p>
            We may update these Terms from time to time. Material changes will
            be communicated via email or a notice in the dashboard. Continued
            use of the service after the effective date of the changes
            constitutes acceptance of the revised Terms.
          </p>

          <h2>Contact</h2>
          <p>
            For questions about these Terms, email us at{" "}
            <strong>[CONTACT EMAIL]</strong>.
          </p>
        </div>
      </main>

      <Footer />
    </>
  );
}
