import { SscClient, PlatformUpdatingError, NameTakenError, listLeftOut } from "@ssc/client";
import type { DeployEvent } from "@ssc/client";

interface DeployFlags {
  github?: string;
  app?: string;
  name?: string;
}

function leftOutMessage(paths: string[]): string {
  return [
    "Not uploaded, because these files usually hold secrets:",
    ...listLeftOut(paths).map((p) => `  ${p}`),
    "Set the values your app needs as environment variables instead: npx @utir/ssc env set <app-id> NAME",
  ].join("\n");
}

export async function deploy(
  localPath: string | undefined,
  flags: DeployFlags,
): Promise<void> {
  if (!flags.github && !localPath) {
    console.error("Error: provide a local path or --github <url>");
    process.exit(1);
  }
  if (flags.github && localPath) {
    console.error("Error: --github and a local path are mutually exclusive");
    process.exit(1);
  }

  const client = new SscClient();
  let leftOutShown = false;
  const opts = {
    ...(flags.app ? { appId: flags.app } : {}),
    ...(flags.name ? { appName: flags.name } : {}),
    onSecretsLeftOut: (paths: string[]) => {
      if (!leftOutShown) console.error(leftOutMessage(paths)); // once, also when the upload is retried
      leftOutShown = true;
    },
  };

  /** Submit the deploy intake request, retrying once if platform is updating. */
  async function submitDeploy(): Promise<{ deployment_id: string; app_id: string }> {
    const submit = async () => {
      if (flags.github) {
        console.error(`Submitting GitHub URL: ${flags.github}`);
        return client.deployGithub(flags.github, opts);
      } else {
        console.error(`Zipping ${localPath} …`);
        return client.deployZip(localPath!, opts);
      }
    };

    try {
      return await submit();
    } catch (err) {
      if (err instanceof PlatformUpdatingError) {
        console.error(`Utir is updating, try again in a minute`);
        console.error(`Retrying in ${err.retryAfterSeconds}s…`);
        await new Promise<void>((r) => setTimeout(r, err.retryAfterSeconds * 1000));
        // Retry once — if it fails again, let the error propagate.
        return await submit();
      }
      throw err;
    }
  }

  let deploymentId: string;
  let appId: string;

  try {
    ({ deployment_id: deploymentId, app_id: appId } = await submitDeploy());
  } catch (err) {
    if (err instanceof NameTakenError && err.existingAppId) {
      console.error(`Error: ${err.message}`);
      console.error(`\n  npx @utir/ssc deploy . --app ${err.existingAppId}`);
    } else {
      console.error(
        `Error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    process.exit(1);
  }

  console.error(
    `Deployment started  id=${deploymentId}  app=${appId}`,
  );
  console.error("Streaming logs…\n");

  let failed = false;

  await client.watchDeployment(deploymentId, (event: DeployEvent) => {
    switch (event.type) {
      case "log":
        process.stderr.write(`  ${event.message}\n`);
        break;
      case "status":
        process.stderr.write(`\n[status] ${event.status}\n`);
        break;
      case "url":
        // Print the live URL to stdout so it can be captured/piped
        process.stdout.write(`${event.url}\n`);
        process.stderr.write(`\nApp URL: ${event.url}\n`);
        break;
      case "error":
        process.stderr.write(
          `\n[error] stage=${event.stage}\n  ${event.message}\n`,
        );
        failed = true;
        break;
      case "done":
        process.stderr.write("\nDone.\n");
        break;
    }
  });

  if (failed) {
    // Best-effort: fetch startup logs and print them so the user can diagnose the crash.
    try {
      const dep = await client.getDeployment(deploymentId);
      if (dep.app_startup_logs && dep.app_startup_logs.length > 0) {
        process.stderr.write("\nApp startup output:\n");
        for (const line of dep.app_startup_logs) {
          process.stderr.write(`  ${line}\n`);
        }
      }
    } catch { /* best-effort */ }
    process.exit(1);
  }
}
