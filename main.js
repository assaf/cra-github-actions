// GitHub Actions live folder: what your repositories are doing right now.
//
// Each repository contributes its running runs and its latest finished run — the folder is
// a live view, not a run history. GitHub has no account-wide Actions view that a signed-in
// page can read, so the folder walks your repositories and reads each repo's /actions
// page. That page embeds the latest 25 runs as JSON in a react-app.embeddedData script
// (payload.allWorkflowRunsRoute.workflowRuns). Repos without workflows redirect to
// /actions/new and contribute nothing.
//
// The plugin host keeps `state` as strings only, so the repo lists live in `state.repos`
// and `state.probed` as comma-separated names and the numbers as decimal strings.
//
// Discovery is spread over refreshes: each one probes one page of the repository list (30
// names) for repos not scanned yet, so no single invocation runs past the 30-second
// budget. `state.done` is "1" once every page has been probed; after REPROBE_AFTER seconds
// the scan starts over to pick up new repositories.

const presentation = {
    folderTitle: "GitHub Actions", menuTitle: "GitHub Actions", icon: "icon.svg",
    filters: [
        {id: "running", title: "Running", enabledByDefault: true},
        {id: "passed", title: "Passed", enabledByDefault: true},
        {id: "failed", title: "Failed", enabledByDefault: true}
    ],
    groups: {title: "Repositories", description: "This list is generated based on your repositories' workflow runs."},
    defaultRefreshInterval: 60,
    refreshIntervals: [30, 60, 120, 300, 900],
    statusMessages: {
        notSignedIn: "Not signed in to GitHub", rateLimited: "GitHub rate limit exceeded",
        unexpectedPage: "Failed to update: unexpected GitHub response", network: "Failed to update: GitHub can’t be reached"
    }
};

const PER_PAGE = 30;
const REPROBE_AFTER = 600; // seconds before the repo-list scan runs again
const REQUEST_BUDGET = 190; // of the plugin host's 200 requests per invocation
const PROBE_CHUNK = 8; // repos probed per refresh during discovery: each fetch takes a moment, keep the invocation short

let currentState = {};
function fail(code) { throw Object.assign(new Error(code), {state: currentState}); }
function matches(pattern, text) { return [...text.matchAll(pattern)]; }
function attribute(name, tag) { return new RegExp('(?:^|\\s)' + name + '="([^"]*)"').exec(tag)?.[1] ?? null; }
function entities(text) {
    const names = {lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " "};
    return text.replace(/&(lt|gt|quot|apos|nbsp);/g, (_, name) => names[name])
        .replace(/&#(x?)([0-9a-fA-F]+);/g, (original, hex, digits) => {
            const value = parseInt(digits, hex ? 16 : 10);
            return value >= 0 && value <= 0x10ffff && !(value >= 0xd800 && value <= 0xdfff)
                ? String.fromCodePoint(value) : original;
        }).replace(/&amp;/g, "&");
}
function plain(text) { return entities(text.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim(); }
function seconds(value) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}
function list(value) { return typeof value === "string" && value ? value.split(",") : []; }

// GET a github.com page through the folder's browser session. A login redirect, SSO page
// or rate-limit answer throws the matching error code; a 404 is `null`.
function read(url) {
    const response = cra.session.fetch(url, {headers: {Accept: "text/html"}});
    const body = response.body ?? "";
    const path = (response.url ?? url).replace(/^https?:\/\/[^/]+/, "").split(/[?#]/)[0];
    if (response.status === 0) fail("network");
    if (/^\/(login|session|signup)(\/|$)/.test(path) || /^\/(enterprises|orgs)\/[^/]+\/sso(\/|$)/.test(path)) fail("notSignedIn");
    if (response.status === 401 || (response.status < 5000 && /<form\b[^>]*action="\/session"/.test(body))) fail("notSignedIn");
    if (response.status === 429 || (response.status === 403 && /rate limit/i.test(body))) fail("rateLimited");
    if (response.status === 404) return null;
    if (response.status < 200 || response.status >= 300) fail("unexpectedPage");
    return {url: response.url ?? url, path, body};
}

function login(html) {
    for (const m of matches(/<meta\b[^>]*>/g, html)) {
        const name = attribute("name", m[0]);
        if (name === "octolytics-actor-login" || name === "user-login") return entities(attribute("content", m[0]) ?? "");
    }
    return null;
}

// `owner/name` for every repository on the (profile) repository list page. The list is
// the logged-in viewer's own, so the owner is the viewer's login.
function repositoryNames(html, owner) {
    return [...new Set(matches(/itemprop="name codeRepository"[^>]*>\s*([^<]+?)\s*</g, html)
        .map(m => owner + "/" + entities(m[1]).trim()).filter(Boolean))];
}

// Every JSON payload a GitHub page embeds (react-app data, layout JSON, ...).
function payloads(html) {
    const out = [];
    for (const m of matches(/<script[^>]*type="application\/json"[^>]*>([\s\S]*?)<\/script>/g, html)) {
        try { out.push(JSON.parse(m[1])); } catch (_) { /* not JSON */ }
    }
    return out;
}

// The run state as one word, from GitHub's WORKFLOW_RUN_STATUS_* / _CONCLUSION_* enums: a
// status other than COMPLETED is running; once completed, a success, skipped or neutral
// conclusion passed it and anything else failed it.
function stateOf(state) {
    const status = String(state?.status ?? "");
    const conclusion = String(state?.conclusion ?? "").replace(/^WORKFLOW_RUN_CONCLUSION_/, "").toLowerCase();
    if (!status.endsWith("COMPLETED")) return "running";
    return conclusion === "success" || conclusion === "skipped" || conclusion === "neutral" ? "passed" : "failed";
}

// Status dots lead every title, in GitHub's own colors (yellow in progress, green success,
// red failure): sidebar rows hide their subtitle when the list is compact, so the outcome
// has to read from the title alone. The row text is plain, so color comes as an emoji dot.
const MARKS = {running: "🟡 ", passed: "🟢 ", failed: "🔴 "};

function runItem(run, repo) {
    const id = String(run.id ?? "");
    const url = typeof run.runUrl === "string" && run.runUrl.startsWith("https://github.com/")
        ? run.runUrl : "https://github.com/" + repo + "/actions/runs/" + id;
    // `title` is the run's display title; `titleHtml` is a {value} HTML variant (older pages).
    const titleHtml = typeof run.titleHtml === "string" ? run.titleHtml : run.titleHtml?.value;
    const title = plain(String(run.title ?? titleHtml ?? run.workflowName ?? run.name ?? "Workflow run"));
    if (!title) return null;
    const state = stateOf(run.state);
    const workflow = plain(String(run.workflowName ?? run.name ?? "workflow"));
    const timing = run.timing?.text ? " · " + String(run.timing.text) : "";
    const created = seconds(run.createdAt?.timestamp ?? run.createdAt);
    // `repo` is `owner/name`; the row reads as "🟢 epical — <run title>".
    const name = repo.split("/").pop() || repo;
    return {
        id: url, url, title: MARKS[state] + name + " — " + title,
        subtitle: workflow + " · " + state + timing,
        group: repo, createdAt: created, updatedAt: created,
        _state: state, _created: created ?? 0
    };
}

// The repo's runs from its /actions page, or null when the answer is not the Actions page
// with runs (a repo without workflows lands on /actions/new).
function runsFromPage(body, repo) {
    for (const payload of payloads(body)) {
        const route = payload?.payload?.allWorkflowRunsRoute ?? payload?.payload?.workflowRunsRoute;
        if (Array.isArray(route?.workflowRuns)) {
            return route.workflowRuns.map(run => runItem(run, repo)).filter(Boolean);
        }
    }
    return null;
}

// Probe one page of the repository list for repos not scanned yet, at most `budget` fetches.
// Returns the updated string state: `repos` (with runs), `probed` (scanned), `page` (next
// page to visit) and `done` ("1" once every page is scanned).
function probeRepos(viewer, state, budget) {
    const probed = new Set(list(state.probed));
    const repos = new Set(list(state.repos));
    const page = Number(state.page ?? 1);
    const listPage = read("https://github.com/" + encodeURIComponent(viewer) + "?page=" + page + "&tab=repositories");
    const names = listPage ? repositoryNames(listPage.body, viewer) : [];
    if (!listPage || !names.length) return {...state, page: "1", done: "1"};
    let nextPage = page + 1;
    let done = names.length < PER_PAGE;
    let probedThisRun = 0;
    for (const repo of names) {
        if (probed.has(repo)) continue;
        if (budget.left <= 0 || probedThisRun >= PROBE_CHUNK) { nextPage = page; done = false; break; } // finish this page next refresh
        probed.add(repo);
        probedThisRun++;
        budget.left--;
        try {
            const response = read("https://github.com/" + repo + "/actions");
            if (response && runsFromPage(response.body, repo)) repos.add(repo);
            else if (!response || !response.path.endsWith("/actions/new")) probed.delete(repo); // not the actions page: retry later
        } catch (e) {
            probed.delete(repo);
            if (e.message === "notSignedIn" || e.message === "rateLimited") throw e;
        }
    }
    return {...state, repos: [...repos].join(","), probed: [...probed].join(","), page: String(nextPage), done: done ? "1" : ""};
}

function refresh(input) {
    currentState = {};
    for (const [key, value] of Object.entries(input.state ?? {})) currentState[key] = String(value);
    const budget = {left: REQUEST_BUDGET};
    const now = Math.floor(Date.now() / 1000);

    let viewer = currentState.login ?? null;
    if (!viewer) {
        const home = read("https://github.com/settings/repositories");
        if (!home) fail("unexpectedPage");
        viewer = login(home.body);
        if (!viewer) fail("notSignedIn");
        currentState.login = viewer;
    }

    let state = currentState;
    let failure;
    // A finished scan is trusted for REPROBE_AFTER seconds; after that the repo list is
    // walked again, starting from page 1, to pick up new repositories.
    const rescan = state.done === "1" && now - Number(state.scannedAt ?? 0) >= REPROBE_AFTER;
    if (rescan) state = {...state, probed: "", page: "1", done: ""};
    if (state.done !== "1") {
        try {
            state = probeRepos(viewer, state, budget);
            if (state.done === "1") state = {...state, scannedAt: String(now)};
        } catch (e) {
            if (e.message === "notSignedIn" || e.message === "rateLimited") fail(e.message);
        }
    }

    const filters = new Set(input.filters ?? []);
    const runs = [];
    for (const repo of list(state.repos)) {
        if (budget.left <= 0) break;
        budget.left--;
        try {
            const response = read("https://github.com/" + repo + "/actions");
            if (!response) continue;
            // The page lists a repo's runs newest first. Keep what is running now and the
            // last run that finished: the one that says how the latest push went.
            const all = runsFromPage(response.body, repo) ?? [];
            const finished = all.find(run => run._state !== "running");
            for (const run of all) {
                const keep = run._state === "running" || run === finished;
                if (keep && filters.has(run._state)) runs.push(run);
            }
        } catch (e) {
            if (e.message === "notSignedIn" || e.message === "rateLimited") { failure ??= e; break; }
        }
    }
    if (failure) fail(failure.message);

    // Running first, then the latest finished run: what matters when a deploy just went out.
    runs.sort((a, b) => {
        if ((a._state === "running") !== (b._state === "running")) return a._state === "running" ? -1 : 1;
        return b._created - a._created;
    });
    const items = runs.map(({_state, _created, ...item}) => item);
    return {items, actions: [], state, preservedGroups: input.groups ?? []};
}

function actionsPath(url) {
    return /^https:\/\/github\.com\/[^/?#]+\/[^/?#]+\/actions(?:[/?#]|$)/.test(url ?? "");
}

return {
    describe() { return presentation; }, refresh,
    pageChanged(input) {
        return {state: input.state ?? {}, refreshAfter: actionsPath(input.url) && !actionsPath(input.previousURL) ? [3] : [],
            checkSignIn: (input.url ?? "").startsWith("https://github.com/")};
    },
    signIn() {
        return {title: "Sign In to GitHub…", warning: "Sign back in to GitHub.",
            emptyText: "Your GitHub Actions runs will show up here automatically",
            failureText: "We’re having trouble connecting to GitHub; click here to see your repositories.",
            failureURL: "https://github.com/settings/repositories", instanceLabel: "GitHub",
            url: "https://github.com/login?return_to=https%3A%2F%2Fgithub.com%2Fsettings%2Frepositories"};
    }
};
