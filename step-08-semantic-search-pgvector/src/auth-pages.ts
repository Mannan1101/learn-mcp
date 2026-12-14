function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

const SHARED_STYLES = `
  body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 24px; }
  .card { background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 28px; width: 100%; max-width: 460px; box-shadow: 0 20px 50px rgba(0,0,0,0.4); }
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
  .ok { background: #14532d; color: #bbf7d0; padding: 10px 12px; border-radius: 8px; font-size: 13px; margin-bottom: 14px; display: none; }
  .box { background: #0f172a; border: 1px solid #334155; border-radius: 8px; padding: 12px; font-size: 13px; margin-bottom: 16px; }
  .scope-list { margin: 8px 0 0; padding-left: 18px; color: #cbd5e1; }
  .links { margin-top: 14px; font-size: 13px; color: #94a3b8; text-align: center; }
  a { color: #60a5fa; text-decoration: none; }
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
    <p class="sub">Sign in or create an account to choose your company workspace.</p>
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
    <div class="links"><a href="/accept-invite">Have a company invitation? Accept here</a></div>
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
      const params = new URLSearchParams(window.location.search);
      const next = params.get("redirect");
      if (next && next.startsWith("/")) {
        window.location.href = next;
      } else if (window.location.search) {
        window.location.href = "/api/auth/oauth2/authorize" + window.location.search;
      } else {
        window.location.href = "/accept-invite";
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
    <p class="sub">Pick which company this token will represent. To switch later, reconnect your client.</p>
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
    <div class="links"><a href="/accept-invite">Accept a pending invitation</a></div>
  </div>
  <script>
    const errBox = document.getElementById("err");
    const orgSelect = document.getElementById("org-select");
    const approveBtn = document.getElementById("approve-btn");
    const oauthQuery = window.location.search.startsWith("?") ? window.location.search.slice(1) : "";

    async function loadOrgs() {
      const res = await fetch("/api/mcp/my-companies", { credentials: "include" });
      const data = await res.json().catch(() => ({}));
      const orgs = Array.isArray(data.companies) ? data.companies : [];
      const activeOrgId = data.activeOrganizationId || "";
      orgSelect.innerHTML = "";
      if (orgs.length > 0) {
        for (const org of orgs) {
          const opt = document.createElement("option");
          opt.value = org.id;
          opt.textContent = org.name + " [" + org.role + ", " + org.tier + "]";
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
      approveBtn.disabled = true;
      try {
        if (accept && orgSelect.value) {
          const selRes = await fetch("/api/mcp/select-company", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "include",
            body: JSON.stringify({ organizationId: orgSelect.value }),
          });
          if (!selRes.ok) {
            const selData = await selRes.json().catch(() => ({}));
            errBox.textContent = selData.error || "Could not select company.";
            errBox.style.display = "block";
            approveBtn.disabled = false;
            return;
          }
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
          approveBtn.disabled = false;
          return;
        }
        // Redirect directly to client callback (never back to /authorize) to avoid loops.
        window.location.href = nextUrl;
      } catch (e) {
        errBox.textContent = "Network error submitting consent.";
        errBox.style.display = "block";
        approveBtn.disabled = false;
      }
    }

    approveBtn.onclick = () => submitConsent(true);
    document.getElementById("deny-btn").onclick = () => submitConsent(false);
  </script>
</body>
</html>`;

  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

export function renderAcceptInvitePage(): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Accept Company Invitation — Stockroom MCP</title>
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <div class="card">
    <h1>Pending Company Invitations</h1>
    <p class="sub">Only a signed-in user whose verified email matches an invitation can accept it.</p>
    <div id="err" class="error"></div>
    <div id="ok" class="ok"></div>
    <div id="invites" class="box">Loading invitations...</div>
    <div class="links"><a href="/login">Back to Sign In</a></div>
  </div>
  <script>
    const errBox = document.getElementById("err");
    const okBox = document.getElementById("ok");
    const invitesBox = document.getElementById("invites");

    async function loadInvites() {
      const res = await fetch("/api/mcp/invitations", { credentials: "include" });
      if (res.status === 401) {
        window.location.href = "/login?redirect=" + encodeURIComponent(window.location.pathname + window.location.search);
        return;
      }
      const data = await res.json().catch(() => ({}));
      const list = Array.isArray(data.invitations) ? data.invitations : [];
      if (list.length === 0) {
        invitesBox.textContent = "No pending invitations found for your email (" + (data.email || "") + ").";
        return;
      }
      invitesBox.innerHTML = "";
      for (const inv of list) {
        const wrap = document.createElement("div");
        wrap.style.marginBottom = "10px";
        wrap.innerHTML = "<strong>" + inv.organizationName + "</strong> (" + inv.role + ") ";
        const btn = document.createElement("button");
        btn.textContent = "Accept Invitation";
        btn.style.marginTop = "6px";
        btn.onclick = async () => {
          errBox.style.display = "none";
          okBox.style.display = "none";
          const r = await fetch("/api/mcp/accept-invite", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "include",
            body: JSON.stringify({ invitationId: inv.id }),
          });
          const body = await r.json().catch(() => ({}));
          if (!r.ok) {
            errBox.textContent = body.error || "Could not accept invitation.";
            errBox.style.display = "block";
            return;
          }
          okBox.textContent = "Joined " + inv.organizationName + "! Reconnect your MCP client to choose it.";
          okBox.style.display = "block";
          loadInvites();
        };
        wrap.appendChild(btn);
        invitesBox.appendChild(wrap);
      }
    }
    loadInvites();
  </script>
</body>
</html>`;

  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}
