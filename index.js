// index.js — prototype v1 (demo login only, NOT secure).
// The Worker /api/login endpoint returns a token with no password check.
// This file therefore also accepts any username locally if the Worker is
// unreachable, so the prototype can be previewed statically. Do not use a
// real password here. Real auth is a v2 job (see README.md).
"use strict";

const loginForm = document.getElementById("loginForm");
const usernameInput = document.getElementById("username");
const passwordInput = document.getElementById("password");
const errorDiv = document.getElementById("error");

const API_BASE = "https://cf-pages-worker-d1-app.thomasklai88.workers.dev";

// Redirect to the app if already logged in (demo).
if (localStorage.getItem("token")) {
  window.location.href = "app.html";
}

loginForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const username = usernameInput.value.trim();
  const password = passwordInput.value.trim();

  if (!username || !password) {
    errorDiv.textContent = "Please enter username and password.";
    return;
  }

  errorDiv.textContent = "Logging in (demo)…";

  // Try the Worker first; fall back to a local demo token so the prototype
  // works on a static preview with no Worker deployed.
  try {
    const res = await fetch(`${API_BASE}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password }),
    });
    if (res.ok) {
      const data = await res.json();
      if (data.token) {
        localStorage.setItem("token", data.token);
        localStorage.setItem("username", username);
        window.location.href = "app.html";
        return;
      }
    }
    throw new Error("Worker login unavailable");
  } catch (err) {
    // Demo fallback: local-only token. Labelled demo everywhere in the UI.
    localStorage.setItem("token", "demo-" + btoa(username + ":" + Date.now()));
    localStorage.setItem("username", username);
    window.location.href = "app.html";
  }
});

function logout() {
  localStorage.removeItem("token");
  localStorage.removeItem("username");
  window.location.href = "index.html";
}
