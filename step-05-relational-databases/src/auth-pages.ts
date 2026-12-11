function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

const SHARED_STYLES = `
  body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 24px; }
  .card { background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 28px; width: 100%; max-width: 440px; box-shadow: 0 20px 50px rgba(0,0,0,0.4); }
  h1 { margin: 0 0 8px; font-size: 20px; color: #f8fafc; }
  p.sub { margin: 0 0 20px; color: #94a3b8; font-size: 14px; line-height: 1.5; }
  label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 6px; color: #cbd5e1; }
  input, select { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; font-size: 14px; margin-bottom: 14px; }
  button { width: 100%; padding: 11px 14px; border-radius: 8px; border: 0; font-size: 14px; font-weight: 600; cursor: pointer; background: #3b82f6; color: white; }
  button.secondary { background: #334155; color: #e2e8f0; margin-top: 8px; }
  .tabs { display: flex; gap: 8px; margin-bottom: 18px; }
  .tab { flex: 1; padding: 8px; border-radius: 8px; background: #0f172a; color: #94a3b8; border: 1px solid #334155; cursor: pointer; font-weight: 600; }
  .tab.active { background: #3b82f6; color: white; border-color: #3b82f6; }
  .error { background: #7f1d1d; color: #fecaca; padding: 10px 12px; border-radius: 8px; font-size: 13px; margin-bottom: 14px; display: none; }
  .box { background: #0f172a; border: 1px solid #334155; border-radius: 8px; padding: 12px; font-size: 13px; margin-bottom: 16px; }
  .scope-list { margin: 8px 0 0; padding-left: 18px; color: #cbd5e1; }
`;

export function renderLoginPage(): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Sign in — Stockroom MCP</title>
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <div class="card">
    <h1>Stockroom MCP Sign In</h1>
    <p class="sub">Sign in or create an account to authorize your AI client.</p>
    <div class="tabs">
      <button type="button" class="tab active" id="tab-signin">Sign In</button>
      <button type="button" class="tab" id="tab-signup">Create Account</button>
    </div>
    <div id="err" class="error"></div>
    <form id="auth-form">
      <div id="name-wrap" style="display:none">
        <label for="name">Full Name</label>
        <input id="name" name="name" type="text" placeholder="Ayesha Khan" />
      </div>
      <label for="email">Work Email</label>
      <input id="email" name="email" type="email" required placeholder="ayesha@stockroom.example" />
      <label for="password">Password</label>
      <input id="password" name="password" type="password" required minlength="8" placeholder="At least 8 characters" />
      <button type="submit" id="submit-btn">Sign In</button>
    </form>
  </div>
  <script>
    let mode = "signin";
    const tabIn = document.getElementById("tab-signin");
    const tabUp = document.getElementById("tab-signup");
    const nameWrap = document.getElementById("name-wrap");
    const submitBtn = document.getElementById("submit-btn");
    const errBox = document.getElementById("err");

    function setMode(next) {
      mode = next;
      tabIn.classList.toggle("active", mode === "signin");
      tabUp.classList.toggle("active", mode === "signup");
      nameWrap.style.display = mode === "signup" ? "block" : "none";
      submitBtn.textContent = mode === "signup" ? "Create Account & Continue" : "Sign In";
      errBox.style.display = "none";
    }
    tabIn.onclick = () => setMode("signin");
    tabUp.onclick = () => setMode("signup");

    document.getElementById("auth-form").onsubmit = async (e) => {
      e.preventDefault();
      errBox.style.display = "none";
      const email = document.getElementById("email").value.trim();
      const password = document.getElementById("password").value;
      const name = document.getElementById("name").value.trim();
      const endpoint = mode === "signup" ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email";
      const payload = mode === "signup" ? { name: name || email.split("@")[0], email, password } : { email, password };

      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        errBox.textContent = data.message || data.error || "Authentication failed.";
        errBox.style.display = "block";
        return;
      }
      if (window.location.search) {
        window.location.href = "/api/auth/oauth2/authorize" + window.location.search;
      } else {
        window.location.href = "/";
      }
    };
  </script>
</body>
</html>`;

  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

export function renderConsentPage(requestUrl: URL): Response {
  const clientId = escapeHtml(requestUrl.searchParams.get("client_id") ?? "MCP Client");
  const rawScopes = (requestUrl.searchParams.get("scope") ?? "openid profile email")
    .split(/\s+/)
    .filter(Boolean);
  const scopeItems = rawScopes
    .map((scope) => `<li><code>${escapeHtml(scope)}</code></li>`)
    .join("");

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Authorize Access — Stockroom MCP</title>
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <div class="card">
    <h1>Authorize MCP Client</h1>
    <p class="sub">Choose which company workspace to connect and review requested permissions.</p>
    <div id="err" class="error"></div>
    <div class="box">
      <div><strong>Client:</strong> <code>${clientId}</code></div>
      <div style="margin-top:8px"><strong>Requested scopes:</strong></div>
      <ul class="scope-list">${scopeItems}</ul>
    </div>
    <label for="org-select">Company (Tenant)</label>
    <select id="org-select">
      <option value="">Loading companies...</option>
    </select>
    <button type="button" id="approve-btn">Approve &amp; Connect</button>
    <button type="button" class="secondary" id="deny-btn">Deny</button>
  </div>
  <script>
    const errBox = document.getElementById("err");
    const orgSelect = document.getElementById("org-select");
    const oauthQuery = window.location.search.startsWith("?") ? window.location.search.slice(1) : "";

    async function loadOrgs() {
      const [orgsRes, sessionRes] = await Promise.all([
        fetch("/api/auth/organization/list", { credentials: "include" }),
        fetch("/api/auth/get-session", { credentials: "include" }),
      ]);
      const orgs = await orgsRes.json().catch(() => []);
      const sessionData = await sessionRes.json().catch(() => ({}));
      const activeOrgId = sessionData?.session?.activeOrganizationId || "";
      orgSelect.innerHTML = "";
      if (Array.isArray(orgs) && orgs.length > 0) {
        for (const org of orgs) {
          const opt = document.createElement("option");
          opt.value = org.id;
          opt.textContent = org.name + " (" + org.slug + ")";
          if (org.id === activeOrgId) opt.selected = true;
          orgSelect.appendChild(opt);
        }
      } else {
        const opt = document.createElement("option");
        opt.value = "";
        opt.textContent = "Default personal company";
        orgSelect.appendChild(opt);
      }
    }
    loadOrgs();

    async function submitConsent(accept) {
      errBox.style.display = "none";
      if (accept && orgSelect.value) {
        await fetch("/api/auth/organization/set-active", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify({ organizationId: orgSelect.value }),
        });
      }
      const res = await fetch("/api/auth/oauth2/consent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ accept, oauth_query: oauthQuery }),
      });
      const data = await res.json().catch(() => ({}));
      const nextUrl = data.url || data.uri;
      if (!res.ok || !nextUrl) {
        errBox.textContent = data.error_description || data.message || "Failed to process consent.";
        errBox.style.display = "block";
        return;
      }
      window.location.href = nextUrl;
    }

    document.getElementById("approve-btn").onclick = () => submitConsent(true);
    document.getElementById("deny-btn").onclick = () => submitConsent(false);
  </script>
</body>
</html>`;

  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}
