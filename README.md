# GitHub Actions live folder for Cra

A [Cra](https://crabrowser.app) live-folder plugin that shows what your GitHub repositories are doing right now: runs that are in progress, and each repository's latest finished run.

```
🟡 expense — chore(deps): aligned cloc script…    deployment-checks · running · 4m 12s
🟢 epical — Upgraded dependencies                  deployment-checks · passed · 20m 7s
🔴 zoehong — Deploy                                 Deploy · failed · 28s
```

One row per repository (plus any running runs on top), in GitHub's run colors: yellow running, green passed, red failed. The row title leads with the repository; the subtitle names the workflow, the outcome and how long it took. Folder filters toggle **Running**, **Passed** and **Failed**; the **Repositories** submenu hides a repo.

## Install

1. Zip the three files (`zip -j cra-github-actions-plugin.zip manifest.json main.js icon.svg` — the archive must have them at its root), then **Settings ▸ Plugins** in Cra → **Add Plugin…** → pick the zip. Alternatively copy the folder to `~/Library/Application Support/Cra/LiveFolderPlugins/assaf.github-actions/` and click **Reload Plugins**.
2. Command palette → **New GitHub Actions Live Folder**, or sidebar **Live Folders ▸ GitHub Actions**.

It uses your signed-in GitHub session in the moment's Space profile — no token. Refreshes every 60 s by default.

## How it works

GitHub has no account-wide Actions page a signed-in page can read, so the plugin walks your repositories (`github.com/<you>?page=N&tab=repositories`) and reads each repo's `/actions` page, whose `react-app.embeddedData` script carries the latest 25 runs as JSON (`payload.allWorkflowRunsRoute.workflowRuns`). Repos without workflows redirect to `/actions/new` and are skipped.

Discovery is spread over refreshes so no invocation nears the plugin host's 30 s budget: each refresh probes up to 8 repos from one page of the repository list, caches which repos have runs in `state.repos`, and rescans every 10 minutes. A repo's page lists runs newest first; the plugin keeps its running runs and the first finished one.

## Notes

- Cra remembers live items whose tab you closed (`hiddenItems`) and will not show them again until restored from the Archive or the folder is recreated. If the folder looks empty, delete it and add it again.
- All plugin state is strings (the host's `state` is `[String: String]`), and a snapshot always carries `items`, `actions`, `preservedGroups` and `state` — all required by Cra's decoder.

## Files

- `manifest.json` — plugin id `assaf.github-actions`, session origin `https://github.com`
- `main.js` — `describe()`, `refresh()`, `signIn()`, `pageChanged()`
- `icon.svg` — template icon
