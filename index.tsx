import { Elysia } from "elysia";
import knex from "knex";
import crypto from "crypto";

interface ExamStatus {
  count: number;
  updated_at: string;
  status: "active" | "blocked";
  userid: number;
  username: string;
  name: string;
  class: string;
}

const examStore = new Map<number, ExamStatus>();

const PORT = Number(process.env.APP_PORT || 3000);
const MAX_VIOLATION_COUNT = Number(process.env.MAX_VIOLATION_COUNT || 3);
const DB_CLIENT = process.env.DB_CLIENT || "pg";

const ADMIN_USER = process.env.ADMIN_USER || "admin";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "admin26";
const ADMIN_SECRET = process.env.ADMIN_SECRET || crypto.randomBytes(32).toString("hex");

function generateAdminToken(): string {
  const data = `admin:${Date.now()}`;
  const hmac = crypto.createHmac("sha256", ADMIN_SECRET).update(data).digest("hex");
  return `${Buffer.from(data).toString("base64url")}.${hmac}`;
}

function verifyAdminToken(token?: string): boolean {
  if (!token || !token.includes(".")) return false;
  try {
    const [payloadB64, hmac] = token.split(".");
    const data = Buffer.from(payloadB64, "base64url").toString("utf-8");
    const expectedHmac = crypto.createHmac("sha256", ADMIN_SECRET).update(data).digest("hex");
    if (crypto.timingSafeEqual(Buffer.from(hmac), Buffer.from(expectedHmac))) {
      return true;
    }
  } catch {}
  return false;
}

const db = knex({
  client: DB_CLIENT,
  connection: process.env.DATABASE_URL ?? {
    host: process.env.DB_HOST || "127.0.0.1",
    port: Number(process.env.DB_PORT || 3306),
    database: process.env.DB_NAME || "db_name",
    user: process.env.DB_USER || "root",
    password: process.env.DB_PASSWORD || "",
  },
  pool: { min: 2, max: 10 }
});


async function resolveSessionToUser(sessionId: string) {
  try {
    const user = await db("mdl_sessions as s")
      .join("mdl_user as u", "s.userid", "u.id")
      .where("s.sid", sessionId)
      .andWhere("s.userid", ">", 0)
      .select("u.id", "u.username", "u.firstname", "u.lastname")
      .first();

    return user || null;
  } catch { return null; }
}

const app = new Elysia({ prefix: "/locker" });

app.post("/exam/leave-event", async ({ cookie, body }) => {

  const token = cookie.MoodleSession?.value as string;

  if (!token) {
    return new Response("Unauthorized", {
      status: 401
    });
  }

  const { name = "", class: className = "", username = "", userid: rawUserid = 0, check_only = false } = (body || {}) as any;

  const user = await resolveSessionToUser(token);
  const userid = Number(user?.id || rawUserid) || 0;
  const resolvedUsername = user?.username || username || token;
  const resolvedName = (user?.firstname && user?.lastname) ? `${user.firstname} ${user.lastname}` : name;

  if (check_only) {
    if (userid > 0 && examStore.has(userid)) {
      const examData = examStore.get(userid)!;
      if (examData.status === "blocked") {
        return { count: examData.count, remaining: 0, blocked: true };
      }
    }
    return { count: 0, remaining: MAX_VIOLATION_COUNT, blocked: false };
  }

  if (userid <= 0) {
    return { count: 0, remaining: MAX_VIOLATION_COUNT, blocked: false };
  }

  const examData = examStore.get(userid) || { count: 0, updated_at: "", status: "active", userid: 0, username: "", name: "", class: "" };
  const count = examData.count + 1;

  examStore.set(userid, {
    count,
    updated_at: Date.now().toString(),
    status: count >= MAX_VIOLATION_COUNT ? "blocked" : "active",
    userid,
    username: resolvedUsername,
    name: resolvedName,
    class: className || examData.class || ""
  });

  return {
    count,
    remaining: Math.max(0, MAX_VIOLATION_COUNT - count),
    blocked: count >= MAX_VIOLATION_COUNT
  };

});

// Check blocked — accept username OR userid
app.get("/api/check-blocked", async ({ query }) => {
  const username = query.username;
  const rawUserid = query.userid;

  if (rawUserid) {
    const userid = Number(rawUserid);
    if (userid > 0 && examStore.has(userid)) {
      const val = examStore.get(userid)!;
      if (val.status === "blocked") return { blocked: true, count: val.count };
    }
    return { blocked: false };
  }

  if (username) {
    const check = username.toLowerCase();
    for (const [key, val] of examStore.entries()) {
      if (val.status !== "blocked") continue;
      const stored = (val.username || "").toLowerCase();
      const storedName = (val.name || "").toLowerCase();
      if (stored === check || storedName === check ||
        stored.includes(check) || check.includes(stored)) {
        return { blocked: true, count: val.count };
      }
    }
    try {
      const user = await db("mdl_user")
        .whereRaw("LOWER(username) = ?", [username.toLowerCase()])
        .select("id")
        .first();

      if (user) {
        const userid = user.id;
        if (examStore.has(userid)) {
          const val = examStore.get(userid)!;
          if (val.status === "blocked") return { blocked: true, count: val.count };
        }
      }
    } catch { }
  }

  return { blocked: false };
});

const adminHtml = `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Moodle Exam Lock - Admin Dashboard</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Outfit:wght@300;400;500;600;700&display=swap" rel="stylesheet">
  <style>
    :root {
      --bg-dark: #090d16;
      --border-color: rgba(255, 255, 255, 0.1);
      --text-main: #f3f4f6;
      --text-muted: #9ca3af;
      --primary: #6366f1;
      --primary-hover: #4f46e5;
      --danger: #ef4444;
      --danger-hover: #dc2626;
      --success: #10b981;
      --warning: #f59e0b;
    }
    
    * {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
    }
    
    body {
      font-family: 'Outfit', sans-serif;
      background-color: var(--bg-dark);
      background-image: 
        radial-gradient(at 0% 0%, rgba(99, 102, 241, 0.08) 0px, transparent 50%),
        radial-gradient(at 100% 100%, rgba(239, 68, 68, 0.04) 0px, transparent 50%);
      color: var(--text-main);
      min-height: 100vh;
      padding: 1.5rem 1rem;
      display: flex;
      flex-direction: column;
      align-items: center;
    }

    .container {
      width: 100%;
      max-width: 1200px;
    }

    header {
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      gap: 0.25rem;
      margin-bottom: 2rem;
      width: 100%;
    }

    h1 {
      font-size: 1.6rem;
      font-weight: 700;
      color: #fff;
    }

    .subtitle {
      font-size: 0.85rem;
      color: var(--text-muted);
    }

    .filters-container {
      display: flex;
      flex-wrap: wrap;
      gap: 1rem;
      margin-bottom: 1.5rem;
      width: 100%;
    }

    .filter-group {
      display: flex;
      flex-direction: column;
      gap: 0.35rem;
      flex: 1;
      min-width: 140px;
    }

    .filter-group label {
      font-size: 0.8rem;
      color: var(--text-muted);
      text-transform: uppercase;
      letter-spacing: 0.05em;
      font-weight: 500;
    }

    .filter-group select {
      background: rgba(255, 255, 255, 0.05);
      border: 1px solid var(--border-color);
      color: var(--text-main);
      padding: 0.5rem;
      border-radius: 6px;
      font-family: inherit;
      font-size: 0.9rem;
      outline: none;
      cursor: pointer;
      transition: border-color 0.2s ease;
    }

    .filter-group select:focus {
      border-color: var(--primary);
    }

    .records-grid {
      display: grid;
      grid-template-columns: 1fr;
      gap: 1rem;
      width: 100%;
    }

    .record-card {
      background: rgba(255, 255, 255, 0.02);
      border: 1px solid var(--border-color);
      border-radius: 12px;
      padding: 1.25rem;
      display: flex;
      flex-direction: column;
      gap: 0.75rem;
      transition: border-color 0.2s ease;
    }

    .record-card:hover {
      border-color: rgba(255, 255, 255, 0.15);
    }

    .card-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      border-bottom: 1px solid var(--border-color);
      padding-bottom: 0.5rem;
    }

    .card-body {
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
    }

    .card-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-size: 0.9rem;
    }

    .row-label {
      color: var(--text-muted);
      font-size: 0.8rem;
      text-transform: uppercase;
      letter-spacing: 0.05em;
    }

    .card-footer {
      margin-top: 0.5rem;
      display: flex;
      justify-content: flex-end;
    }

    .empty-state-container {
      grid-column: 1 / -1;
      width: 100%;
    }

    .student-name {
      font-weight: 600;
      color: #fff;
    }

    .student-username {
      font-family: monospace;
      background: rgba(255, 255, 255, 0.05);
      padding: 0.15rem 0.35rem;
      border-radius: 4px;
      font-size: 0.85rem;
    }

    .student-class {
      color: var(--text-muted);
    }

    .count-text {
      font-weight: 600;
    }

    .count-warning {
      color: var(--warning);
    }

    .count-danger {
      color: var(--danger);
    }

    /* Solid Amber Reset Log Button */
    .btn-delete {
      background: var(--warning);
      border: none;
      color: #090d16;
      padding: 0.45rem 0.9rem;
      border-radius: 6px;
      font-size: 0.85rem;
      font-weight: 600;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      font-family: inherit;
      transition: background-color 0.15s ease, transform 0.1s ease;
    }

    .btn-delete:hover {
      background: #d97706;
      transform: translateY(-1px);
    }

    .btn-delete:active {
      transform: translateY(0);
    }

    .empty-state {
      padding: 4rem 2rem;
      text-align: center;
      color: var(--text-muted);
    }

    .empty-icon {
      font-size: 2.5rem;
      margin-bottom: 1rem;
      opacity: 0.4;
    }

    /* Toast Notification */
    .toast-container {
      position: fixed;
      bottom: 2rem;
      right: 2rem;
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
      z-index: 1000;
    }

    .toast {
      background: rgba(17, 24, 39, 0.95);
      border-left: 4px solid var(--primary);
      border-top: 1px solid var(--border-color);
      border-right: 1px solid var(--border-color);
      border-bottom: 1px solid var(--border-color);
      color: var(--text-main);
      padding: 0.85rem 1.25rem;
      border-radius: 8px;
      box-shadow: 0 10px 15px -3px rgba(0, 0, 0, 0.3);
      display: flex;
      align-items: center;
      gap: 0.75rem;
      min-width: 240px;
      transform: translateY(100px);
      opacity: 0;
      animation: slideIn 0.3s forwards ease-out;
    }

    .toast.toast-success {
      border-left-color: var(--success);
    }

    .toast.toast-error {
      border-left-color: var(--danger);
    }

    @keyframes slideIn {
      to {
        transform: translateY(0);
        opacity: 1;
      }
    }

    .toast.fade-out {
      animation: fadeOut 0.3s forwards ease-in;
    }

    @keyframes fadeOut {
      to {
        transform: translateY(20px);
        opacity: 0;
      }
    }

    .btn-logout {
      background: rgba(255, 255, 255, 0.05);
      border: 1px solid var(--border-color);
      color: var(--text-muted);
      padding: 0.45rem 0.85rem;
      border-radius: 6px;
      font-size: 0.85rem;
      font-weight: 500;
      text-decoration: none;
      display: inline-flex;
      align-items: center;
      gap: 0.4rem;
      transition: all 0.2s ease;
    }

    .btn-logout:hover {
      background: rgba(239, 68, 68, 0.15);
      border-color: var(--danger);
      color: #fff;
    }

    /* Desktop View Overrides */
    @media (min-width: 769px) {
      body {
        padding: 3rem 2rem;
      }

      header {
        flex-direction: row;
        justify-content: space-between;
        align-items: center;
        margin-bottom: 2.5rem;
      }

      h1 {
        font-size: 1.8rem;
      }

      .subtitle {
        font-size: 0.9rem;
      }

      .records-grid {
        grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
        gap: 1.5rem;
      }
    }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <div>
        <h1>Dashboard Ujian Moodle</h1>
        <p class="subtitle">Monitoring status kecurangan & log keluar ujian secara real-time</p>
      </div>
      <div>
        <a href="/locker/admin/logout" class="btn-logout">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>
          Keluar
        </a>
      </div>
    </header>

    <!-- Filters Section -->
    <div class="filters-container">
      <div class="filter-group">
        <label for="filter-class">Filter Kelas</label>
        <select id="filter-class" onchange="applyFilters()">
          <option value="">Semua Kelas</option>
        </select>
      </div>
      <div class="filter-group">
        <label for="filter-status">Filter Status</label>
        <select id="filter-status" onchange="applyFilters()">
          <option value="">Semua Status</option>
          <option value="active">Aktif</option>
          <option value="blocked">Terblokir</option>
        </select>
      </div>
    </div>

    <!-- Cards Grid -->
    <div class="records-grid" id="records-grid">
      <!-- Cards will be dynamically rendered here -->
    </div>
  </div>

  <div class="toast-container" id="toast-container"></div>

  <script>
    let allRecords = [];

    function showToast(message, type = 'success') {
      const container = document.getElementById('toast-container');
      const toast = document.createElement('div');
      toast.className = 'toast toast-' + type;
      
      const icon = type === 'success' ? '✓' : '✗';
      toast.innerHTML = '<span>' + icon + '</span> <span>' + message + '</span>';
      
      container.appendChild(toast);

      setTimeout(() => {
        toast.classList.add('fade-out');
        toast.addEventListener('animationend', () => {
          toast.remove();
        });
      }, 3000);
    }

    async function deleteRecord(userid) {
      if (!confirm('Reset log ini?')) return;
      try {
        const response = await fetch('/locker/admin/api/records?userid=' + userid, { method: 'DELETE' });
        if (response.ok) { refreshData(); } else { alert('Gagal reset.'); }
      } catch (err) { console.error(err); alert('Error.'); }
    }

    async function refreshData() {
      try {
        const response = await fetch('/locker/admin/api/records');
        if (!response.ok) throw new Error('Failed to fetch');
        allRecords = await response.json();
        
        updateClassFilterOptions();
        applyFilters();
      } catch (err) {
        console.error(err);
      }
    }

    function updateClassFilterOptions() {
      const select = document.getElementById('filter-class');
      const currentSelection = select.value;
      
      const classes = new Set();
      allRecords.forEach(r => {
        if (r.class) classes.add(r.class);
      });
      
      select.innerHTML = '<option value="">Semua Kelas</option>';
      
      Array.from(classes).sort().forEach(c => {
        const opt = document.createElement('option');
        opt.value = c;
        opt.innerText = c;
        if (c === currentSelection) {
          opt.selected = true;
        }
        select.appendChild(opt);
      });
    }

    function applyFilters() {
      const selectedClass = document.getElementById('filter-class').value;
      const selectedStatus = document.getElementById('filter-status').value;
      
      const filtered = allRecords.filter(record => {
        const matchClass = !selectedClass || record.class === selectedClass;
        const matchStatus = !selectedStatus || record.status === selectedStatus;
        return matchClass && matchStatus;
      });
      
      renderData(filtered);
    }

    function renderData(records) {
      const grid = document.getElementById('records-grid');
      grid.innerHTML = '';

      if (records.length === 0) {
        grid.innerHTML = '<div class="empty-state-container">' +
          '<div class="empty-state">' +
            '<div class="empty-icon">📁</div>' +
            '<div>Tidak ada sesi aktif saat ini</div>' +
          '</div>' +
        '</div>';
      } else {
        records.forEach((record, index) => {
          const card = document.createElement('div');
          card.className = 'record-card';
          
          let countClass = '';
          if (record.count >= 3) countClass = 'count-danger';
          else if (record.count > 0) countClass = 'count-warning';

          card.innerHTML = '<div class="card-header">' +
              '<span class="student-name">' + (record.name || '-') + '</span>' +
            '</div>' +
            '<div class="card-body">' +
              '<div class="card-row">' +
                '<span class="row-label">Kelas</span>' +
                '<span class="student-class">' + (record.class || '-') + '</span>' +
              '</div>' +
              '<div class="card-row">' +
                '<span class="row-label">Username</span>' +
                '<span class="student-username">' + (record.username || '-') + '</span>' +
              '</div>' +
              '<div class="card-row">' +
                '<span class="row-label">Keluar Tab</span>' +
                '<span class="count-text ' + countClass + '">' + record.count + ' kali</span>' +
              '</div>' +
            '</div>' +
            '<div class="card-footer">' +
              '<button class="btn-delete">' +
                '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"/></svg>' +
                ' Reset Log' +
              '</button>' +
            '</div>';

          card.querySelector('.btn-delete').addEventListener('click', function() {
            deleteRecord(record.userid);
          });

          grid.appendChild(card);
        });
      }
    }

    // Initial load
    refreshData();
    // Auto-refresh every 3 seconds
    setInterval(refreshData, 3000);
  </script>
</body>
</html>`;

const loginHtml = `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Login Admin - Moodle Exam Lock</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Outfit:wght@300;400;500;600;700&display=swap" rel="stylesheet">
  <style>
    :root {
      --bg-dark: #090d16;
      --border-color: rgba(255, 255, 255, 0.1);
      --text-main: #f3f4f6;
      --text-muted: #9ca3af;
      --primary: #6366f1;
      --primary-hover: #4f46e5;
      --danger: #ef4444;
    }
    * {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
    }
    body {
      font-family: 'Outfit', sans-serif;
      background-color: var(--bg-dark);
      background-image: 
        radial-gradient(at 20% 20%, rgba(99, 102, 241, 0.12) 0px, transparent 50%),
        radial-gradient(at 80% 80%, rgba(239, 68, 68, 0.08) 0px, transparent 50%);
      color: var(--text-main);
      min-height: 100vh;
      display: flex;
      justify-content: center;
      align-items: center;
      padding: 1.5rem;
    }
    .login-card {
      width: 100%;
      max-width: 380px;
      background: rgba(255, 255, 255, 0.03);
      border: 1px solid var(--border-color);
      backdrop-filter: blur(12px);
      border-radius: 16px;
      padding: 2.25rem 2rem;
      box-shadow: 0 20px 40px rgba(0, 0, 0, 0.4);
    }
    .login-header {
      text-align: center;
      margin-bottom: 1.75rem;
    }
    .login-icon {
      font-size: 2.25rem;
      margin-bottom: 0.75rem;
      display: inline-block;
    }
    .login-title {
      font-size: 1.5rem;
      font-weight: 700;
      color: #fff;
    }
    .login-subtitle {
      font-size: 0.85rem;
      color: var(--text-muted);
      margin-top: 0.25rem;
    }
    .form-group {
      display: flex;
      flex-direction: column;
      gap: 0.4rem;
      margin-bottom: 1.25rem;
    }
    .form-group label {
      font-size: 0.8rem;
      font-weight: 500;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--text-muted);
    }
    .form-group input {
      background: rgba(255, 255, 255, 0.05);
      border: 1px solid var(--border-color);
      color: #fff;
      padding: 0.75rem 1rem;
      border-radius: 8px;
      font-size: 0.95rem;
      font-family: inherit;
      outline: none;
      transition: all 0.2s ease;
    }
    .form-group input:focus {
      border-color: var(--primary);
      box-shadow: 0 0 0 2px rgba(99, 102, 241, 0.25);
    }
    .btn-submit {
      width: 100%;
      background: var(--primary);
      color: #fff;
      border: none;
      padding: 0.8rem;
      border-radius: 8px;
      font-size: 0.95rem;
      font-weight: 600;
      font-family: inherit;
      cursor: pointer;
      margin-top: 0.5rem;
      transition: all 0.2s ease;
    }
    .btn-submit:hover {
      background: var(--primary-hover);
      transform: translateY(-1px);
    }
    .btn-submit:active {
      transform: translateY(0);
    }
    .alert-error {
      background: rgba(239, 68, 68, 0.15);
      border: 1px solid var(--danger);
      color: #fca5a5;
      padding: 0.65rem 0.9rem;
      border-radius: 8px;
      font-size: 0.85rem;
      margin-bottom: 1.25rem;
      display: none;
      align-items: center;
      gap: 0.5rem;
    }
  </style>
</head>
<body>
  <div class="login-card">
    <div class="login-header">
      <div class="login-icon">🔒</div>
      <h1 class="login-title">Admin Login</h1>
      <p class="login-subtitle">Moodle Exam Lock Dashboard</p>
    </div>

    <div id="error-alert" class="alert-error">
      <span>⚠️</span> <span id="error-message">Username atau password salah.</span>
    </div>

    <form id="login-form" onsubmit="handleLogin(event)">
      <div class="form-group">
        <label for="username">Username</label>
        <input type="text" id="username" name="username" required autocomplete="username" autofocus placeholder="admin">
      </div>
      <div class="form-group">
        <label for="password">Password</label>
        <input type="password" id="password" name="password" required autocomplete="current-password" placeholder="••••••••">
      </div>
      <button type="submit" class="btn-submit" id="btn-submit">Masuk</button>
    </form>
  </div>

  <script>
    async function handleLogin(e) {
      e.preventDefault();
      const btn = document.getElementById('btn-submit');
      const errBox = document.getElementById('error-alert');
      const errMsg = document.getElementById('error-message');
      
      const username = document.getElementById('username').value.trim();
      const password = document.getElementById('password').value;

      btn.disabled = true;
      btn.innerText = 'Memproses...';
      errBox.style.display = 'none';

      try {
        const res = await fetch('/locker/admin/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username, password })
        });

        const data = await res.json();
        if (res.ok && data.success) {
          window.location.href = '/locker/admin';
        } else {
          errMsg.innerText = data.message || 'Username atau password salah';
          errBox.style.display = 'flex';
          btn.disabled = false;
          btn.innerText = 'Masuk';
        }
      } catch (err) {
        errMsg.innerText = 'Terjadi kesalahan koneksi.';
        errBox.style.display = 'flex';
        btn.disabled = false;
        btn.innerText = 'Masuk';
      }
    }
  </script>
</body>
</html>`;

app.get("/admin", ({ cookie }) => {
  const token = cookie.admin_session?.value as string;
  if (!verifyAdminToken(token)) {
    return new Response(loginHtml, {
      headers: {
        "Content-Type": "text/html; charset=utf-8"
      }
    });
  }
  return new Response(adminHtml, {
    headers: {
      "Content-Type": "text/html; charset=utf-8"
    }
  });
});

app.post("/admin/login", async ({ body, cookie }) => {
  const { username = "", password = "" } = (body || {}) as any;
  if (username === ADMIN_USER && password === ADMIN_PASSWORD) {
    const token = generateAdminToken();
    cookie.admin_session.set({
      value: token,
      httpOnly: true,
      path: "/",
      maxAge: 86400 * 7 // 7 days
    });
    return { success: true };
  }
  return new Response(JSON.stringify({ success: false, message: "Username atau password salah" }), {
    status: 401,
    headers: { "Content-Type": "application/json" }
  });
});

app.get("/admin/logout", ({ cookie }) => {
  cookie.admin_session.remove();
  return new Response(null, {
    status: 302,
    headers: { Location: "/locker/admin" }
  });
});

app.get("/admin/api/records", ({ cookie }) => {
  const token = cookie.admin_session?.value as string;
  if (!verifyAdminToken(token)) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" }
    });
  }

  const records = [];
  for (const [userid, val] of examStore.entries()) {
    records.push({
      key: userid,
      userid,
      count: val.count,
      updated_at: val.updated_at,
      status: val.status,
      name: val.name,
      class: val.class,
      username: val.username
    });
  }
  records.sort((a, b) => Number(b.updated_at) - Number(a.updated_at));
  return records;
});

app.delete("/admin/api/records", ({ query, cookie }) => {
  const token = cookie.admin_session?.value as string;
  if (!verifyAdminToken(token)) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" }
    });
  }

  const userid = Number(query.userid) || 0;
  if (userid > 0 && examStore.has(userid)) {
    examStore.delete(userid);
    return { success: true };
  }
  return new Response("Not Found", { status: 404 });
});

// TODO: endpoint login. Check then forward to moodle

app.listen(PORT, () => {
  console.log(`Server is running at http://localhost:${PORT}`);
});