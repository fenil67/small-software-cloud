# ssc — Utir CLI

Deploy and manage apps on [Utir](https://app.utir.dev) from your terminal.

## Install

```sh
npm install -g @utir/ssc
```

## Usage

```sh
# Save your API key
ssc login

# Deploy a local directory
ssc deploy ./my-app

# Deploy from GitHub
ssc deploy --github https://github.com/owner/repo

# Check deployment status
ssc status <deployment-id>

# Share an app with a team member
ssc share <app-id> user@example.com

# Revoke access
ssc unshare <app-id> user@example.com

# List who has access
ssc access <app-id>

# Delete an app (its data is kept for 7 days; contact support to restore it)
ssc destroy <app-id>
```

## Storage

Every app that runs a server gets 1 GB of storage at `/data`, and the `DATA_DIR` environment variable points to it. Files saved there are kept when you deploy again. Your app's `data/` folder is kept on that storage too, even if the app creates it while running. If your project already has a `data/` folder, its new files are copied in, but files already there are never overwritten. (A `data/` folder that contains code is left as it is.)

Static sites have no storage.

## Configuration

Set `SSC_API_KEY` in your environment, or run `ssc login` to save a key to `~/.config/ssc/config.json`.

## License

UNLICENSED — proprietary software.
