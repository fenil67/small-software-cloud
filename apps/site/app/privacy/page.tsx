import type { Metadata } from "next";
import Header from "@/components/Header";
import Footer from "@/components/Footer";

export const metadata: Metadata = {
  title: "Privacy Policy",
  description: "How Utir collects, uses, and protects your information.",
};

export default function PrivacyPage() {
  return (
    <>
      <Header />

      <main className="mx-auto max-w-3xl px-6 py-16">
        {/* Draft banner */}
        <div className="mb-10 rounded-lg border border-line bg-surface px-5 py-4 text-sm text-fg-2">
          <strong className="text-fg">Draft — pending legal review.</strong>{" "}
          This policy is not yet in effect. Placeholders like{" "}
          <code className="font-mono text-xs bg-surface-2 px-1 py-0.5 rounded">
            [DATE]
          </code>{" "}
          must be filled in before publication.
        </div>

        <div className="prose-site">
          <h1 className="text-3xl font-semibold text-fg mb-2">Privacy Policy</h1>
          <p>Last updated: [DATE]</p>

          <h2>Who we are</h2>
          <p>
            Utir is a service operated by <strong>Utir</strong>{" "}
            (&ldquo;we&rdquo;, &ldquo;our&rdquo;, &ldquo;us&rdquo;).
          </p>
          <p>
            For privacy enquiries, contact us at{" "}
            <a href="mailto:privacy@utir.dev">privacy@utir.dev</a>.
          </p>

          <h2>Information we collect</h2>
          <h3>Account information</h3>
          <p>
            When you sign up we collect your name, email address, and (if you
            use OAuth) the identifier provided by Google or GitHub. This is
            managed by Clerk, our identity provider.
          </p>

          <h3>Deployment content</h3>
          <p>
            When you deploy an app we store the zip archive you upload, the
            resulting container image, and any environment variables you set.
            We do not read the contents of your application code except as
            required to build and run it.
          </p>

          <h3>Usage data</h3>
          <p>
            We log deployment events, build output, and runtime log lines to
            operate the service, detect abuse, and help you debug problems.
            Logs are retained for <strong>30 days</strong> and then
            deleted.
          </p>

          <h3>Cookies</h3>
          <p>
            The dashboard uses cookies set by Clerk for authentication. We do
            not use advertising or tracking cookies. The marketing site (this
            site) sets no cookies.
          </p>

          <h2>How we use your information</h2>
          <ul>
            <li>To provide, operate, and improve the service.</li>
            <li>To send transactional emails (invite notifications, billing receipts).</li>
            <li>To detect and prevent abuse and policy violations.</li>
            <li>To comply with legal obligations.</li>
          </ul>

          <h2>Sharing your information</h2>
          <p>
            We do not sell your personal data. We share data only with the
            sub-processors listed below, to the extent necessary to operate the
            service.
          </p>

          <table>
            <thead>
              <tr>
                <th>Sub-processor</th>
                <th>Purpose</th>
                <th>Location</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>Clerk</td>
                <td>Authentication and user management</td>
                <td>United States</td>
              </tr>
              <tr>
                <td>Fly.io</td>
                <td>Application hosting and container execution</td>
                <td>United States and EU</td>
              </tr>
              <tr>
                <td>Railway</td>
                <td>Hosts the Utir API, dashboard and database (account, workspace and app data)</td>
                <td>United States</td>
              </tr>
              <tr>
                <td>Resend</td>
                <td>Transactional email delivery</td>
                <td>United States</td>
              </tr>
            </tbody>
          </table>

          <h2>Data retention</h2>
          <p>
            We keep account data while your account is active. When you delete
            an app, we immediately shut down and remove its running machine on
            our hosting provider. When you delete a workspace, we also revoke
            all its API keys, remove everyone&apos;s access to its apps, and
            cancel any pending invitations. Build and runtime logs are deleted
            automatically after 30 days. We keep a record that the app or
            workspace existed (its name, deployment history, revoked keys and
            an activity log) for security, abuse prevention and audit purposes.
            To have these records erased as well, email{" "}
            <a href="mailto:privacy@utir.dev">privacy@utir.dev</a> and we will
            do so within 30 days, unless we are required to keep them.
          </p>

          <h2>Your rights</h2>
          <p>
            Depending on where you are located, you may have rights to access,
            correct, delete, or port your personal data, or to restrict or
            object to its processing. To exercise these rights, email us at{" "}
            <a href="mailto:privacy@utir.dev">privacy@utir.dev</a>.
          </p>
          <p>
            If you are located in the European Economic Area, you also have the
            right to lodge a complaint with your local supervisory authority.
          </p>

          <h2>Security</h2>
          <p>
            We apply technical and organisational measures to protect your data,
            including those described on our{" "}
            <a href="/security">Security page</a>. No method of transmission
            over the internet is 100% secure; we cannot guarantee absolute
            security.
          </p>

          <h2>Children</h2>
          <p>
            Utir is not directed at children under 16. We do not knowingly
            collect personal data from children. If you believe we have
            inadvertently collected such data, please contact us.
          </p>

          <h2>Changes to this policy</h2>
          <p>
            We will post any material changes on this page and, where
            appropriate, notify you by email. Continued use of the service
            after changes take effect constitutes acceptance of the revised
            policy.
          </p>
        </div>
      </main>

      <Footer />
    </>
  );
}
