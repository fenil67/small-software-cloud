import { SscClient } from "@ssc/client";

export async function share(appId: string, email: string): Promise<void> {
  const client = new SscClient();
  try {
    const { email_status } = await client.shareApp(appId, email);
    console.log(`Access granted to ${email}. They get in the next time they sign in with this email.`);
    if (email_status === "no_valid_app_url") {
      console.log("No invitation email was sent: the app has no working link. Deploy it again, then send them the link.");
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
