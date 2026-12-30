import type { Metadata } from "next";
import Header from "@/components/Header";
import Footer from "@/components/Footer";

export const metadata: Metadata = {
  title: "Terms of Service",
  description: "The rules for using Utir during the private beta.",
};

const HELLO = <a href="mailto:hello@utir.dev">hello@utir.dev</a>;
const PRIVACY = <a href="mailto:privacy@utir.dev">privacy@utir.dev</a>;
const SECURITY = <a href="mailto:security@utir.dev">security@utir.dev</a>;
const SUPPORT = <a href="mailto:support@utir.dev">support@utir.dev</a>;

export default function TermsPage() {
  return (
    <>
      <Header />

      <main className="mx-auto max-w-3xl px-6 py-16">
        <div className="prose-site">
          <h1 className="text-3xl font-semibold text-fg mb-2">Terms of Service</h1>
          <p>Last updated: December 29, 2026</p>

          <h2>Agreement</h2>
          <p>
            These Terms of Service (&ldquo;Terms&rdquo;) are the agreement between you
            and Utir (&ldquo;we&rdquo;, &ldquo;us&rdquo;). By creating an account or
            using the service you agree to them. If you do not agree, do not use the
            service.
          </p>

          <h2>Who can use Utir</h2>
          <p>
            You must be at least 18 years old. Beta access is offered only to people
            living in the United States or India. Utir is not offered to people
            living in the European Union, the European Economic Area, the United
            Kingdom or Switzerland.
          </p>

          <h2>The service</h2>
          <p>
            Utir puts your web app online and lets you share it with the people you
            invite. The service is a private beta: creating a workspace needs our
            approval. We may change, pause or end any part of it, and we tell you in
            advance when we can.
          </p>

          <h2>This is beta software</h2>
          <p>
            Utir may break, change or lose data.{" "}
            <strong>Keep your own copy of your code and your data.</strong> Do not use
            Utir for:
          </p>
          <ul>
            <li>health records;</li>
            <li>payment card data;</li>
            <li>government ID numbers;</li>
            <li>anything where a failure could hurt someone.</li>
          </ul>

          <h2>Price</h2>
          <p>
            The beta is free. There are no charges and we do not ask for a card. We
            will tell you before we start any paid plan, and we will never charge you
            unless you agree to it first.
          </p>

          <h2>Your account</h2>
          <p>
            Keep your sign-in and your API keys safe. You are responsible for what
            happens under your account. If you think someone else is using it, email{" "}
            {SECURITY} at once.
          </p>

          <h2>Acceptable use</h2>
          <p>You must not use Utir for:</p>
          <ul>
            <li>anything illegal;</li>
            <li>phishing, fake login pages or pretending to be someone else;</li>
            <li>malware or spam;</li>
            <li>crypto mining;</li>
            <li>
              attacking or scanning other systems, or trying to break the security of
              Utir or of another person&apos;s app;
            </li>
            <li>proxies or open relays;</li>
            <li>any sexual content involving minors;</li>
            <li>content that infringes copyright or other rights;</li>
            <li>
              collecting personal data without permission, or taking data from other
              people&apos;s apps without permission;
            </li>
            <li>putting an unreasonable load on systems shared with others.</li>
          </ul>
          <p>
            If an app breaks these rules or puts others at risk, we may stop it at
            once, and we may suspend or close the account behind it. We tell the owner
            when we can.
          </p>

          <h2>Report an app or a copyright problem</h2>
          <p>Email {SECURITY} and include:</p>
          <ul>
            <li>the address (URL) of the app;</li>
            <li>what is wrong, and a screenshot if you have one;</li>
            <li>how we can reach you;</li>
            <li>
              for copyright: the work that was copied, where it appears in the app, and
              a statement that you own the rights or act for the owner.
            </li>
          </ul>

          <h2>Your content</h2>
          <p>
            Your code and your data stay yours. You allow us to host, copy, build and
            serve them, only as needed to run and protect the service. You confirm
            that you have the rights to everything you deploy. You are responsible for
            the personal data your app collects and for telling its users about it.
          </p>

          <h2>Our name and software</h2>
          <p>
            The Utir name, logo and service, without your content, belong to us. These
            Terms do not give you the right to use our name or logo.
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

          <h2>Ending your account</h2>
          <p>
            You can delete an app, a workspace or your account at any time in the
            dashboard; your account is under Settings. A deleted app is kept for 7
            days, so it can be restored, and is then destroyed. When you delete a
            workspace, or an account that is the only member of one, its apps are
            destroyed right away. We may suspend or close your account if you break
            these Terms. The <a href="/privacy">Privacy Policy</a> says what is removed
            and what stays.
          </p>

          <h2>Governing law</h2>
          <p>
            These Terms are governed by the laws of{" "}
            <strong>the State of Illinois, United States</strong>. Any disputes will be
            resolved in the state and federal courts located in Cook County,
            Illinois, and you consent to personal jurisdiction there.
          </p>

          <h2>Changes to these terms</h2>
          <p>
            When we change these Terms, we change the date at the top, and the
            dashboard asks you to accept the new version before you continue.
          </p>

          <h2>Contact</h2>
          <p>
            Questions about these Terms: {HELLO}. Help with Utir: {SUPPORT}. Your
            personal data: {PRIVACY}.
          </p>
        </div>
      </main>

      <Footer />
    </>
  );
}
