// ---------------------------------------------------------------------------
// Sign-in pages for the OAuth flow.
//
// Claude and ChatGPT send the user here during the authorization code flow:
//   /login               — sign in (or create an account) with email+password
//   /select-organization — pick which company this connection is for
//   /consent             — approve the client (Claude / ChatGPT) for that company
//
// Each page is plain HTML with a small module script that uses the Better
// Auth client (loaded from esm.sh, pinned to the same versions the Worker
// uses). The `oauthProviderClient` plugin forwards the signed `oauth_query`
// from the page URL on every request, so the plugin can resume the
// authorization flow after sign-in / consent with no OAuth code in the
// pages themselves. The pages must keep the query string in the URL.
//
// The consent page is rendered server-side (see index.ts) after the signed
// query is verified, so the client name and redirect target shown there are
// the ones Better Auth signed, not ones a caller typed into the URL.
// ---------------------------------------------------------------------------

const CLIENT_SCRIPT = `
import { createAuthClient } from "https://esm.sh/better-auth@1.7.29/client";
import { oauthProviderClient } from "https://esm.sh/@better-auth/oauth-provider@1.7.29/client";
import { organizationClient } from "https://esm.sh/better-auth@1.7.29/client/plugins";

export const authClient = createAuthClient({
  baseURL: "/api/auth",
  plugins: [oauthProviderClient(), organizationClient()],
});
`;

const PAGE_STYLE = `
body { font-family: system-ui, -apple-system, sans-serif; max-width: 560px; margin: 48px auto; padding: 0 20px; color: #1a1a1a; line-height: 1.5; }
h1 { font-size: 22px; }
.card { border: 1px solid #ddd; border-radius: 10px; padding: 20px; margin: 16px 0; }
label { display: block; font-size: 14px; margin: 12px 0 4px; }
input[type="email"], input[type="password"], input[type="text"] { width: 100%; padding: 9px 10px; font-size: 15px; border: 1px solid #bbb; border-radius: 6px; box-sizing: border-box; }
button { margin-top: 16px; padding: 10px 18px; font-size: 15px; border: 0; border-radius: 6px; background: #2f6feb; color: #fff; cursor: pointer; }
button.secondary { background: #eee; color: #1a1a1a; }
button:disabled { opacity: 0.5; cursor: default; }
.error { color: #b3261e; margin-top: 12px; }
.muted { color: #666; font-size: 14px; }
.org { display: flex; justify-content: space-between; align-items: center; padding: 10px 0; border-bottom: 1px solid #eee; }
.org:last-child { border-bottom: 0; }
`;

function pageShell(title: string, body: string, script: string): string {
	return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} — Stockroom Notes</title>
<style>${PAGE_STYLE}</style></head>
<body>
<h1>${title}</h1>
${body}
<script type="module">
${CLIENT_SCRIPT}
${script}
</script>
</body>
</html>`;
}

// --- Login / sign-up -------------------------------------------------------

export function loginPage(): string {
	return pageShell(
		"Sign in to Stockroom Notes",
		`<p class="muted">Sign in to connect Claude or ChatGPT to your Stockroom notes. New here? Use the sign-up tab to create an account first — a personal company is created for you automatically.</p>
<div class="card">
  <div>
    <button id="tab-signin" type="button">Sign in</button>
    <button id="tab-signup" type="button" class="secondary">Create account</button>
  </div>
  <form id="form">
    <div id="name-row" style="display:none">
      <label for="name">Your name</label>
      <input id="name" type="text" autocomplete="name" placeholder="Ali">
    </div>
    <label for="email">Email</label>
    <input id="email" type="email" autocomplete="email" required placeholder="you@example.com">
    <label for="password">Password</label>
    <input id="password" type="password" autocomplete="current-password" required minlength="8">
    <button id="submit" type="submit">Sign in</button>
  </form>
  <p id="error" class="error" role="alert"></p>
  <p id="done" class="muted"></p>
</div>`,
		`
const form = document.getElementById("form");
const errorEl = document.getElementById("error");
const doneEl = document.getElementById("done");
const submitBtn = document.getElementById("submit");
const nameRow = document.getElementById("name-row");
const tabSignin = document.getElementById("tab-signin");
const tabSignup = document.getElementById("tab-signup");
let mode = "signin";

function setMode(next) {
  mode = next;
  nameRow.style.display = next === "signup" ? "" : "none";
  submitBtn.textContent = next === "signup" ? "Create account" : "Sign in";
  tabSignin.className = next === "signin" ? "" : "secondary";
  tabSignup.className = next === "signup" ? "" : "secondary";
  document.getElementById("password").autocomplete = next === "signup" ? "new-password" : "current-password";
}
tabSignin.addEventListener("click", () => setMode("signin"));
tabSignup.addEventListener("click", () => setMode("signup"));

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  errorEl.textContent = "";
  submitBtn.disabled = true;
  const email = document.getElementById("email").value;
  const password = document.getElementById("password").value;
  try {
    const result = mode === "signup"
      ? await authClient.signUp.email({ email, password, name: document.getElementById("name").value || email.split("@")[0] })
      : await authClient.signIn.email({ email, password });
    if (result.error) throw new Error(result.error.message || "Sign-in failed.");
    // When this page was reached from an OAuth authorization request, the
    // client plugin forwards the signed query and Better Auth resumes the
    // flow (the client navigates to the next step itself). A direct visit
    // has nowhere to go, so say so plainly.
    if (new URLSearchParams(location.search).has("sig")) {
      doneEl.textContent = "Signed in — continuing…";
    } else {
      doneEl.textContent = "Signed in. You can now add this server as a connector in Claude or ChatGPT and sign in there.";
    }
  } catch (err) {
    errorEl.textContent = err.message || String(err);
    submitBtn.disabled = false;
  }
});
`,
	);
}

// --- Choose a company ------------------------------------------------------

export function selectOrganizationPage(): string {
	return pageShell(
		"Choose a company",
		`<p class="muted">Pick the company this connection is for. Your notes and the admin tools will use this company only — the choice is recorded in the sign-in, and the tools never take a company as input.</p>
<div class="card">
  <div id="orgs"><p class="muted">Loading your companies…</p></div>
  <p id="error" class="error" role="alert"></p>
</div>
<div class="card">
  <h2 style="font-size:16px;margin:0">Or create a company</h2>
  <form id="create-form">
    <label for="org-name">Company name</label>
    <input id="org-name" type="text" required placeholder="Karachi Foods">
    <button type="submit">Create company and continue</button>
  </form>
  <p id="create-error" class="error" role="alert"></p>
</div>`,
		`
const orgsEl = document.getElementById("orgs");
const errorEl = document.getElementById("error");

async function load() {
  const { data, error } = await authClient.organization.list();
  if (error) { errorEl.textContent = error.message || "Could not load your companies."; return; }
  if (!data || data.length === 0) {
    orgsEl.innerHTML = "<p class=\\"muted\\">You do not belong to a company yet — create one below.</p>";
    return;
  }
  orgsEl.innerHTML = "";
  for (const org of data) {
    const row = document.createElement("div");
    row.className = "org";
    const name = document.createElement("span");
    name.textContent = org.name;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = "Use this company";
    btn.addEventListener("click", () => choose(org.id));
    row.append(name, btn);
    orgsEl.appendChild(row);
  }
}

async function choose(organizationId) {
  errorEl.textContent = "";
  const { error } = await authClient.organization.setActive({ organizationId });
  if (error) { errorEl.textContent = error.message || "Could not select that company."; return; }
  const { error: contError } = await authClient.oauth2.continue({ postLogin: true });
  if (contError) errorEl.textContent = contError.message || "Could not continue.";
}

document.getElementById("create-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const name = document.getElementById("org-name").value.trim();
  const errEl = document.getElementById("create-error");
  errEl.textContent = "";
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || ("company-" + Date.now());
  const { data, error } = await authClient.organization.create({ name, slug });
  if (error) { errEl.textContent = error.message || "Could not create the company."; return; }
  await choose(data.id);
});

load();
`,
	);
}

// --- Consent ---------------------------------------------------------------
// Rendered server-side with the verified client details (see index.ts).

export function consentPage(opts: {
	clientName: string;
	redirectHost: string;
	scopes: string[];
}): string {
	const safe = (s: string) =>
		s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
	const scopes = opts.scopes.length > 0 ? opts.scopes.join(", ") : "(no scopes)";
	return pageShell(
		"Allow access?",
		`<div class="card">
  <p><strong>${safe(opts.clientName)}</strong> is asking to connect to your Stockroom notes.</p>
  <p class="muted">It will send you back to <strong>${safe(opts.redirectHost)}</strong> after you decide. The name above is what the client calls itself — it is not a verification.</p>
  <p class="muted">Scopes requested: <strong>${safe(scopes)}</strong></p>
  <button id="allow" type="button">Allow</button>
  <button id="deny" type="button" class="secondary">Deny</button>
  <p id="error" class="error" role="alert"></p>
</div>`,
		`
const errorEl = document.getElementById("error");
async function decide(accept) {
  errorEl.textContent = "";
  const { error } = await authClient.oauth2.consent({ accept });
  if (error) errorEl.textContent = error.message || "Could not record your choice.";
}
document.getElementById("allow").addEventListener("click", () => decide(true));
document.getElementById("deny").addEventListener("click", () => decide(false));
`,
	);
}
