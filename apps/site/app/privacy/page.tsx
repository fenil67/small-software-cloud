import type { Metadata } from "next";
import Header from "@/components/Header";
import Footer from "@/components/Footer";

export const metadata: Metadata = {
  title: "Privacy Policy",
  description: "What Utir collects, why, who receives it, and how to have it deleted.",
};

const PRIVACY = <a href="mailto:privacy@utir.dev">privacy@utir.dev</a>;
const SUPPORT = <a href="mailto:support@utir.dev">support@utir.dev</a>;

export default function PrivacyPage() {
  return (
    <>
      <Header />

      <main className="mx-auto max-w-3xl px-6 py-16">
        <div className="prose-site">
          <h1 className="text-3xl font-semibold text-fg mb-2">Privacy Policy</h1>
          <p>Last updated: December 29, 2026</p>

          <h2>Who this is for</h2>
          <p>
            This policy covers utir.dev, the Utir dashboard, and people who open an
            app hosted on Utir. &ldquo;We&rdquo; and &ldquo;us&rdquo; mean Utir. For
            privacy questions, email {PRIVACY}.
          </p>
          <p>
            Utir is an invite-only beta for people aged 18 or older. Beta access is
            offered only to people living in the United States or India. Utir is not
            offered to people living in the European Union, the European Economic
            Area, the United Kingdom or Switzerland.
          </p>

          <h2>What we collect</h2>
          <h3>Your account</h3>
          <p>
            Your name, your email address and, if you sign in with Google or GitHub,
            the identifier they give us. Clerk manages sign-in for us. We also keep
            when you confirmed that you are 18 or older, when you accepted our Terms
            and this policy, and which version.
          </p>

          <h3>Beta access requests</h3>
          <p>
            When you ask for access we collect your name, email address, mobile
            number and its country, what you want to build, which AI tool you use
            and, if you tell us, your company or role. We also keep when you
            confirmed your age and accepted our terms, and whether you agreed to
            calls and texts.
          </p>
          <p>
            We use this to decide on access and to contact you about the beta. We
            call or text you only if you agreed to it on the form. We keep your
            request until you delete your Utir account or ask us to delete it.
          </p>

          <h3>Your code</h3>
          <p>
            We unpack the code you upload, or copy it from GitHub, to build your
            app, and delete that copy when the deploy ends. The built app, which
            contains your code, is stored at Fly.io, our hosting provider. We do not
            read your code except as needed to build, run and protect the service.
          </p>

          <h3>Environment variables</h3>
          <ul>
            <li>
              <strong>Private variables:</strong> we send the value to Fly.io, which
              gives it to your app. Our database keeps only the name, when it
              changed and who changed it.
            </li>
            <li>
              <strong>Public variables</strong> (names that start with{" "}
              <code>VITE_</code>, <code>REACT_APP_</code>, <code>NEXT_PUBLIC_</code>{" "}
              or <code>PUBLIC_</code>): we also store the value in our database,
              because it is needed to build your app. It can end up in the pages your
              app sends to browsers, so never put a secret in one.
            </li>
          </ul>

          <h3>Files your app saves</h3>
          <p>
            An app can have 1 GB of storage at <code>/data</code>. What is in it
            belongs to the app and is stored at Fly.io. It is destroyed together with
            the app.
          </p>

          <h3>Logs</h3>
          <p>
            We store build output and what your app prints while it runs. We delete
            these logs after <strong>30 days</strong>, or sooner when an app has more
            than 100 MB of them. When a deploy fails, its error message and up to 20
            lines of the app&apos;s output stay in the deployment history.
          </p>

          <h3>Activity log</h3>
          <p>We keep a log of actions, for security and to stop abuse. It holds:</p>
          <ul>
            <li>
              actions such as signing in, creating a workspace, deploying, sharing or
              deleting an app, changing members, keys or variables, and opening a
              shared app;
            </li>
            <li>
              who did it (email address and account), when, and details such as the
              email address you invited, the name of a key or variable, or the page
              that was opened;
            </li>
            <li>
              the IP address, only when an API key is refused and when someone uses an
              email code to open a shared app.
            </li>
          </ul>
          <p>
            This log has no end date. We keep it until someone asks us to delete
            their data.
          </p>

          <h2>If you open an app someone shared with you</h2>
          <p>You do not need a Utir account. When you open a shared app:</p>
          <ul>
            <li>
              we store your email address and send you a sign-in code. We store the
              code only in scrambled form;
            </li>
            <li>
              we record in the activity log that you asked for a code and signed in,
              or that you opened the app with your Utir account;
            </li>
            <li>your browser gets the shared-app cookies listed below;</li>
            <li>
              the app receives your email address with every request. If you use a Utir
              account, it also receives your Utir user ID. So the app&apos;s owner can
              see who opens it and what they do there. The owner also sees the list of
              people the app is shared with.
            </li>
          </ul>
          <p>
            The owner of an app is responsible for the data their app collects. Ask
            them what it does with your data. We host that data for them.
          </p>

          <h2>Cookies</h2>
          <p>We do not use advertising cookies.</p>
          <table>
            <thead>
              <tr>
                <th>Cookie</th>
                <th>What it does</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>
                  Clerk&apos;s cookies, such as <code>__session</code> and{" "}
                  <code>__client_uat</code>
                </td>
                <td>Dashboard: keep you signed in</td>
              </tr>
              <tr>
                <td><code>utir-theme</code></td>
                <td>Dashboard: remembers dark or light mode, for one year</td>
              </tr>
              <tr>
                <td><code>utir-consent</code></td>
                <td>utir.dev and dashboard: remembers your analytics choice, for one year</td>
              </tr>
              <tr>
                <td><code>utir-analytics</code></td>
                <td>
                  utir.dev and dashboard, only if you accept: a random visitor ID
                  (your Utir user ID once you sign in) and a session ID, for up to
                  one year
                </td>
              </tr>
              <tr>
                <td><code>__ssc_session</code></td>
                <td>
                  Shared apps: keeps you signed in to that app, for 30 days with an
                  email code or a shorter time with a Utir account
                </td>
              </tr>
              <tr>
                <td><code>__ssc_state</code></td>
                <td>Shared apps: protects the sign-in, for 30 minutes</td>
              </tr>
              <tr>
                <td><code>__ssc_verify_csrf</code></td>
                <td>Shared apps: protects the code form, for 15 minutes</td>
              </tr>
            </tbody>
          </table>
          <p>
            You can change your analytics choice at any time with &ldquo;Cookie
            settings&rdquo; in the footer. Declining deletes{" "}
            <code>utir-analytics</code>. A shared app can also set its own cookies;
            its owner is responsible for those.
          </p>

          <h2>Product analytics</h2>
          <p>
            We use PostHog to understand how Utir is used. We never send it names,
            email addresses, app or workspace names, app content, logs or environment
            variables, and we do not use session recording.
          </p>
          <ul>
            <li>
              <strong>This site:</strong> nothing unless you accept. Then the pages you
              view, clicks on the &ldquo;Request beta access&rdquo; links, the website
              that sent you here (domain only) and campaign tags in the link.
            </li>
            <li>
              <strong>Dashboard:</strong> which type of page you view, linked to your
              Utir user ID. If you accepted, it is also linked to your visits to this
              site. If you made no choice, analytics stores nothing in your browser. If
              you declined, your browser sends nothing.
            </li>
            <li>
              <strong>Our servers:</strong> account actions linked to your Utir user ID,
              whatever your cookie choice: signing up, creating a workspace, deploying
              (type of app, result, error code), sharing an app and opening an app
              shared with you. Your IP address is not included.
            </li>
          </ul>

          <h2>How we use your information</h2>
          <ul>
            <li>To run, protect and improve Utir.</li>
            <li>
              To send you emails about the service: sign-in codes, invitations and
              news about your beta request.
            </li>
            <li>To find and stop abuse.</li>
            <li>To follow the law.</li>
          </ul>

          <h2>Who receives your information</h2>
          <p>
            We do not sell your personal data. We share it with the providers below,
            so that they can run their part of the service, and when the law requires
            it. Apps and their storage run in the United States.
          </p>
          <table>
            <thead>
              <tr>
                <th>Provider</th>
                <th>What it does</th>
                <th>What it receives</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>Clerk</td>
                <td>Sign-in and accounts</td>
                <td>Your name, email address, sign-in method and workspaces</td>
              </tr>
              <tr>
                <td>Fly.io</td>
                <td>Builds and runs the apps</td>
                <td>
                  App code, environment variables, stored files, output and visits to
                  the apps
                </td>
              </tr>
              <tr>
                <td>Railway</td>
                <td>Runs our dashboard, API and database</td>
                <td>Everything we store, except what is only at another provider</td>
              </tr>
              <tr>
                <td>Resend</td>
                <td>Sends our emails</td>
                <td>Your email address and the content of the email</td>
              </tr>
              <tr>
                <td>PostHog</td>
                <td>Product analytics, in the United States</td>
                <td>
                  What is listed under &ldquo;Product analytics&rdquo;. When your
                  browser sends it, PostHog&apos;s servers also see your IP address.
                </td>
              </tr>
              <tr>
                <td>Sentry</td>
                <td>Error reports from the dashboard and API, and speed measurements of the dashboard</td>
                <td>
                  What went wrong, the page address and technical details of the
                  request, which can include an IP address. We remove passwords, keys,
                  cookies, form contents and email addresses from error reports.
                </td>
              </tr>
              <tr>
                <td>Cloudflare</td>
                <td>Hosts the utir.dev website</td>
                <td>Your IP address and the pages you ask for</td>
              </tr>
              <tr>
                <td>Discord</td>
                <td>Alerts for the Utir team</td>
                <td>
                  The type of problem, the app&apos;s name and technical details, which
                  can include a line of the app&apos;s output
                </td>
              </tr>
            </tbody>
          </table>

          <h2>What happens when you delete something</h2>
          <ul>
            <li>
              <strong>An app:</strong> it goes offline at once and nobody can open it.
              We keep it for <strong>7 days</strong>, so that {SUPPORT} can restore it
              if you ask. Then we destroy its machine and its storage.
            </li>
            <li>
              <strong>A workspace:</strong> its apps and their storage are destroyed
              right away and <strong>cannot be restored</strong>. Its API keys stop
              working, and everyone loses access to its apps.
            </li>
            <li>
              <strong>Your account:</strong> we delete your sign-in account, your user
              record, your memberships, your access to shared apps and your beta
              request, and your API keys stop working. A workspace where you are the
              only member is deleted as described above. Apps in a workspace you share
              with others stay with that workspace. If you are its only admin, make
              someone else admin first.
            </li>
          </ul>
          <p>After a deletion, these stay until you ask us to delete them:</p>
          <ul>
            <li>the activity log, including your email address in it;</li>
            <li>
              a record of the app or workspace: its name, deployment history, revoked
              keys, variable names and the values of public variables;
            </li>
            <li>
              records of emails and sign-in codes we sent you, and invitations other
              people sent to your email address;
            </li>
            <li>analytics data at PostHog that is linked to your user ID.</li>
          </ul>
          <p>
            To have these deleted too, email {PRIVACY}. We delete them unless the
            law requires us to keep them.
          </p>
          <p>
            Deleted data can stay in our database backups until those backups are
            replaced.
          </p>

          <h2>Your rights</h2>
          <p>
            You can ask us for a copy of your personal data, and ask us to correct or
            delete it. Depending on where you live, you may have more rights, such as
            objecting to how we use it. Email {PRIVACY}.
          </p>

          <h2>Security</h2>
          <p>
            Our <a href="/security">Security page</a> describes how we protect apps
            and data. No service is completely secure, and we cannot promise that
            ours is.
          </p>

          <h2>Children</h2>
          <p>
            Utir is not for anyone under 18, and we do not knowingly collect their
            data. If you think we have, email {PRIVACY}.
          </p>

          <h2>Changes to this policy</h2>
          <p>
            When we change this policy, we change the date at the top, and the
            dashboard asks you to accept the new version before you continue.
          </p>
        </div>
      </main>

      <Footer />
    </>
  );
}
