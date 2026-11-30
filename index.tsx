import { Elysia } from "elysia";
import knex from "knex";
import crypto from "crypto";
import fs from "fs";
import path from "path";

interface ExamStatus {
  count: number;
  updated_at: string;
  status: "active" | "blocked";
  userid: number;
  username: string;
  name: string;
  class: string;
  source: "web" | "mobile";
  last_reason?: string;
}

interface AdminAccount {
  username: string;
  password: string;
  name?: string;
  class: string;
}

interface AdminSession {
  username: string;
  name: string;
  class: string;
  isSuperAdmin: boolean;
  iat: number;
}

const examStore = new Map<number, ExamStatus>();

const PORT = Number(process.env.APP_PORT || 3000);
const MAX_VIOLATION_COUNT = Number(process.env.MAX_VIOLATION_COUNT || 3);
const DB_CLIENT = process.env.DB_CLIENT || "pg";

const ADMIN_SECRET = process.env.ADMIN_SECRET || crypto.randomBytes(32).toString("hex");
const ADMIN_SESSION_MAX_AGE_MS = 86400 * 7 * 1000; // 7 days

function getAdminsFilePath(): string {
  if (process.env.ADMINS_FILE_PATH && fs.existsSync(process.env.ADMINS_FILE_PATH)) {
    return path.resolve(process.env.ADMINS_FILE_PATH);
  }
  const appDirFile = path.resolve((import.meta as any).dir || process.cwd(), "admins.json");
  if (fs.existsSync(appDirFile)) {
    return appDirFile;
  }
  const cwdFile = path.resolve(process.cwd(), "admins.json");
  if (fs.existsSync(cwdFile)) {
    return cwdFile;
  }
  const exampleFile = path.resolve((import.meta as any).dir || process.cwd(), "admins.example.json");
  if (fs.existsSync(exampleFile)) {
    return exampleFile;
  }
  return appDirFile;
}

function getAdminAccounts(): AdminAccount[] {
  try {
    const filePath = getAdminsFilePath();
    if (!fs.existsSync(filePath)) {
      return [];
    }
    const raw = fs.readFileSync(filePath, "utf-8");
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((item: any) => ({
      username: String(item.username || "").trim(),
      password: String(item.password || ""),
      name: item.name ? String(item.name).trim() : String(item.username || "").trim(),
      class: String(item.class || "").trim()
    }));
  } catch (error) {
    console.error("[Admins] Gagal membaca file akun admin:", error);
    return [];
  }
}

function normalizeClass(value?: string): string {
  return (value || "").trim().replace(/[_]+/g, " ").replace(/\s+/g, " ").toUpperCase();
}

function extractClassFromUsername(username?: string): string {
  const clean = (username || "").trim();
  if (!clean || !clean.includes("_")) return "";
  const parts = clean.split("_").map((p) => p.trim()).filter(Boolean);
  if (parts.length < 2) return "";
  return `${parts[0]} ${parts[1]}`.toUpperCase();
}

function isSuperAdminClass(classValue?: string): boolean {
  const normalized = normalizeClass(classValue);
  return normalized === "*" || normalized === "ALL";
}

function canAdminAccessClass(admin: AdminSession, studentClass?: string): boolean {
  if (admin.isSuperAdmin) return true;
  const adminClass = normalizeClass(admin.class);
  if (!adminClass) return false;
  return normalizeClass(studentClass) === adminClass;
}

function generateAdminToken(admin: AdminAccount): string {
  const session: AdminSession = {
    username: admin.username,
    name: admin.name || admin.username,
    class: isSuperAdminClass(admin.class) ? "*" : admin.class.trim(),
    isSuperAdmin: isSuperAdminClass(admin.class),
    iat: Date.now()
  };
  const data = JSON.stringify(session);
  const hmac = crypto.createHmac("sha256", ADMIN_SECRET).update(data).digest("hex");
  return `${Buffer.from(data).toString("base64url")}.${hmac}`;
}

function verifyAdminToken(token?: string): AdminSession | null {
  if (!token || !token.includes(".")) return null;
  try {
    const [payloadB64, hmac] = token.split(".");
    if (!payloadB64 || !hmac) return null;
    const data = Buffer.from(payloadB64, "base64url").toString("utf-8");
    const expectedHmac = crypto.createHmac("sha256", ADMIN_SECRET).update(data).digest("hex");
    const hmacBuf = Buffer.from(hmac);
    const expectedBuf = Buffer.from(expectedHmac);
    if (hmacBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(hmacBuf, expectedBuf)) {
      return null;
    }

    const session = JSON.parse(data) as AdminSession;
    if (!session?.username || typeof session.iat !== "number") return null;
    if (Date.now() - session.iat > ADMIN_SESSION_MAX_AGE_MS) return null;

    const matched = getAdminAccounts().find((acc) => acc.username === session.username);
    if (!matched) return null;

    const isSuper = isSuperAdminClass(matched.class);
    return {
      username: matched.username,
      name: matched.name || matched.username,
      class: isSuper ? "*" : matched.class.trim(),
      isSuperAdmin: isSuper,
      iat: session.iat
    };
  } catch {
    return null;
  }
}

const dbConnection = process.env.DATABASE_URL ?? {
  host: process.env.DB_HOST || "127.0.0.1",
  port: Number(process.env.DB_PORT || 3306),
  database: process.env.DB_NAME || "db_name",
  user: process.env.DB_USER || "root",
  password: process.env.DB_PASSWORD || "",
  ...(DB_CLIENT === "pg" ? { connectionTimeoutMillis: 2000 } : { connectTimeout: 2000 })
};

const db = knex({
  client: DB_CLIENT,
  connection: dbConnection,
  pool: { min: 0, max: 10 },
  acquireConnectionTimeout: 3000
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
  } catch {
    return null;
  }
}

async function resolveWsTokenToUser(wsToken: string) {
  try {
    const now = Math.floor(Date.now() / 1000);
    const user = await db("mdl_external_tokens as t")
      .join("mdl_user as u", "t.userid", "u.id")
      .where("t.token", wsToken)
      .andWhere("t.userid", ">", 0)
      .andWhere(function () {
        this.where("t.validuntil", 0).orWhereNull("t.validuntil").orWhere("t.validuntil", ">", now);
      })
      .select("u.id", "u.username", "u.firstname", "u.lastname")
      .first();

    return user || null;
  } catch {
    return null;
  }
}

async function resolveUserById(userId: number) {
  try {
    const user = await db("mdl_user")
      .where("id", userId)
      .andWhere("deleted", 0)
      .select("id", "username", "firstname", "lastname")
      .first();
    return user || null;
  } catch {
    return null;
  }
}

function getCorsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get("origin");
  return {
    "Access-Control-Allow-Origin": origin || "*",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Moodle-Token",
    "Access-Control-Allow-Credentials": "true",
    "Vary": "Origin"
  };
}

function extractWsToken(request: Request, body: any): string {
  const authHeader = request.headers.get("authorization") || "";
  if (authHeader.toLowerCase().startsWith("bearer ")) {
    const bearer = authHeader.slice(7).trim();
    if (bearer) return bearer;
  }

  const headerToken = (request.headers.get("x-moodle-token") || "").trim();
  if (headerToken) return headerToken;

  const bodyToken = typeof body?.token === "string" ? body.token.trim() : "";
  return bodyToken;
}

const app = new Elysia({ prefix: "/locker" })
  .onRequest(({ request, set }) => {
    const cors = getCorsHeaders(request);
    for (const [k, v] of Object.entries(cors)) {
      set.headers[k] = v;
    }

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }
  })
  .onAfterHandle(({ request, set, response }) => {
    const cors = getCorsHeaders(request);
    if (response instanceof Response) {
      for (const [k, v] of Object.entries(cors)) {
        if (!response.headers.has(k)) {
          response.headers.set(k, v);
        }
      }
      return response;
    }
    for (const [k, v] of Object.entries(cors)) {
      set.headers[k] = v;
    }
  });

app.post("/exam/leave-event", async ({ cookie, body, request }) => {
  const sessionToken = (cookie.MoodleSession?.value as string) || "";
  const wsToken = extractWsToken(request, body);

  if (!sessionToken && !wsToken) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" }
    });
  }

  const {
    name = "",
    class: className = "",
    username = "",
    userid: rawUserid = 0,
    check_only = false,
    reason = ""
  } = (body || {}) as any;

  const source: "web" | "mobile" = wsToken && !sessionToken ? "mobile" : "web";
  let user = sessionToken
    ? await resolveSessionToUser(sessionToken)
    : await resolveWsTokenToUser(wsToken);

  if (!user && Number(rawUserid) > 0) {
    user = await resolveUserById(Number(rawUserid));
  }

  const userid = Number(user?.id || rawUserid) || 0;
  const resolvedUsername = user?.username || username || sessionToken || wsToken;
  const resolvedName =
    user?.firstname || user?.lastname
      ? `${user.firstname || ""} ${user.lastname || ""}`.trim()
      : name;
  const derivedClass = extractClassFromUsername(resolvedUsername) || extractClassFromUsername(resolvedName);

  if (check_only) {
    if (userid > 0 && examStore.has(userid)) {
      const examData = examStore.get(userid)!;
      if (examData.status === "blocked") {
        return {
          count: examData.count,
          remaining: 0,
          blocked: true,
          max_violation: MAX_VIOLATION_COUNT
        };
      }
      return {
        count: examData.count,
        remaining: Math.max(0, MAX_VIOLATION_COUNT - examData.count),
        blocked: false,
        max_violation: MAX_VIOLATION_COUNT
      };
    }
    return {
      count: 0,
      remaining: MAX_VIOLATION_COUNT,
      blocked: false,
      max_violation: MAX_VIOLATION_COUNT
    };
  }

  if (userid <= 0) {
    return {
      count: 0,
      remaining: MAX_VIOLATION_COUNT,
      blocked: false,
      max_violation: MAX_VIOLATION_COUNT
    };
  }

  const examData = examStore.get(userid) || {
    count: 0,
    updated_at: "",
    status: "active" as const,
    userid: 0,
    username: "",
    name: "",
    class: "",
    source
  };
  const count = examData.count + 1;
  const resolvedClass = derivedClass || normalizeClass(className) || examData.class || "";

  examStore.set(userid, {
    count,
    updated_at: Date.now().toString(),
    status: count >= MAX_VIOLATION_COUNT ? "blocked" : "active",
    userid,
    username: resolvedUsername,
    name: resolvedName || examData.name || "",
    class: resolvedClass,
    source,
    last_reason: typeof reason === "string" && reason ? reason : examData.last_reason
  });

  return {
    count,
    remaining: Math.max(0, MAX_VIOLATION_COUNT - count),
    blocked: count >= MAX_VIOLATION_COUNT,
    max_violation: MAX_VIOLATION_COUNT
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
      if (val.status === "blocked") {
        return { blocked: true, count: val.count, max_violation: MAX_VIOLATION_COUNT };
      }
    }
    return { blocked: false, max_violation: MAX_VIOLATION_COUNT };
  }

  if (username) {
    const check = username.trim().toLowerCase();
    for (const [, val] of examStore.entries()) {
      if (val.status !== "blocked") continue;
      const stored = (val.username || "").toLowerCase();
      const storedName = (val.name || "").toLowerCase();
      if (stored === check || storedName === check) {
        return { blocked: true, count: val.count, max_violation: MAX_VIOLATION_COUNT };
      }
    }
    try {
      const user = await db("mdl_user")
        .whereRaw("LOWER(username) = ?", [check])
        .select("id")
        .first();

      if (user) {
        const userid = user.id;
        if (examStore.has(userid)) {
          const val = examStore.get(userid)!;
          if (val.status === "blocked") {
            return { blocked: true, count: val.count, max_violation: MAX_VIOLATION_COUNT };
          }
        }
      }
    } catch { }
  }

  return { blocked: false, max_violation: MAX_VIOLATION_COUNT };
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

    .header-actions {
      display: flex;
      align-items: center;
      gap: 0.75rem;
      flex-wrap: wrap;
    }

    .admin-badge {
      display: inline-flex;
      align-items: center;
      gap: 0.4rem;
      padding: 0.4rem 0.75rem;
      border-radius: 6px;
      font-size: 0.82rem;
      font-weight: 500;
      background: rgba(99, 102, 241, 0.15);
      border: 1px solid rgba(99, 102, 241, 0.35);
      color: #c7d2fe;
    }

    .source-badge {
      font-size: 0.72rem;
      font-weight: 600;
      text-transform: uppercase;
      padding: 0.15rem 0.45rem;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.08);
      color: var(--text-muted);
    }

    .source-badge.source-mobile {
      background: rgba(16, 185, 129, 0.15);
      color: #6ee7b7;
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
        <p class="subtitle" id="dashboard-subtitle">Monitoring status kecurangan & log keluar ujian secara real-time</p>
      </div>
      <div class="header-actions">
        <span class="admin-badge" id="admin-badge">Memuat akun...</span>
        <a href="/locker/admin/logout" class="btn-logout">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>
          Keluar
        </a>
      </div>
    </header>

    <!-- Filters Section -->
    <div class="filters-container">
      <div class="filter-group" id="filter-class-group">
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
    let currentAdmin = { username: '', name: '', class: '', isSuperAdmin: false, maxViolationCount: 3 };

    function escapeHtml(value) {
      return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    function showToast(message, type = 'success') {
      const container = document.getElementById('toast-container');
      const toast = document.createElement('div');
      toast.className = 'toast toast-' + type;
      
      const icon = type === 'success' ? '✓' : '✗';
      toast.innerHTML = '<span>' + icon + '</span> <span>' + escapeHtml(message) + '</span>';
      
      container.appendChild(toast);

      setTimeout(() => {
        toast.classList.add('fade-out');
        toast.addEventListener('animationend', () => {
          toast.remove();
        });
      }, 3000);
    }

    async function loadAdminProfile() {
      try {
        const res = await fetch('/locker/admin/api/me');
        if (res.status === 401) {
          window.location.href = '/locker/admin';
          return;
        }
        if (!res.ok) return;
        currentAdmin = await res.json();

        const badge = document.getElementById('admin-badge');
        const subtitle = document.getElementById('dashboard-subtitle');
        const classFilterGroup = document.getElementById('filter-class-group');

        if (currentAdmin.isSuperAdmin) {
          badge.innerText = (currentAdmin.name || currentAdmin.username) + ' · Semua Kelas';
          subtitle.innerText = 'Monitoring pelanggaran ujian seluruh kelas secara real-time';
          classFilterGroup.style.display = 'flex';
        } else {
          badge.innerText = (currentAdmin.name || currentAdmin.username) + ' · Kelas ' + currentAdmin.class;
          subtitle.innerText = 'Monitoring pelanggaran ujian khusus kelas ' + currentAdmin.class + ' secara real-time';
          classFilterGroup.style.display = 'none';
        }
      } catch (err) {
        console.error(err);
      }
    }

    async function deleteRecord(userid) {
      if (!confirm('Reset log ini?')) return;
      try {
        const response = await fetch('/locker/admin/api/records?userid=' + encodeURIComponent(userid), { method: 'DELETE' });
        if (response.status === 401) {
          window.location.href = '/locker/admin';
          return;
        }
        if (response.ok) {
          showToast('Log pelanggaran berhasil direset.');
          refreshData();
        } else {
          const errData = await response.json().catch(() => ({}));
          showToast(errData.error || 'Gagal reset log.', 'error');
        }
      } catch (err) {
        console.error(err);
        showToast('Terjadi kesalahan koneksi.', 'error');
      }
    }

    async function refreshData() {
      try {
        const response = await fetch('/locker/admin/api/records');
        if (response.status === 401) {
          window.location.href = '/locker/admin';
          return;
        }
        if (!response.ok) throw new Error('Failed to fetch');
        allRecords = await response.json();
        
        if (currentAdmin.isSuperAdmin) {
          updateClassFilterOptions();
        }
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
      const selectedClass = currentAdmin.isSuperAdmin ? document.getElementById('filter-class').value : '';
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
            '<div>Tidak ada pelanggaran aktif saat ini</div>' +
          '</div>' +
        '</div>';
      } else {
        const maxCount = currentAdmin.maxViolationCount || 3;
        records.forEach((record) => {
          const card = document.createElement('div');
          card.className = 'record-card';
          
          let countClass = '';
          if (record.count >= maxCount) countClass = 'count-danger';
          else if (record.count > 0) countClass = 'count-warning';

          const sourceLabel = record.source === 'mobile' ? 'Mobile App' : 'Web';
          const sourceClass = record.source === 'mobile' ? 'source-badge source-mobile' : 'source-badge';

          card.innerHTML = '<div class="card-header">' +
              '<span class="student-name">' + escapeHtml(record.name || '-') + '</span>' +
              '<span class="' + sourceClass + '">' + sourceLabel + '</span>' +
            '</div>' +
            '<div class="card-body">' +
              '<div class="card-row">' +
                '<span class="row-label">Kelas</span>' +
                '<span class="student-class">' + escapeHtml(record.class || '-') + '</span>' +
              '</div>' +
              '<div class="card-row">' +
                '<span class="row-label">Username</span>' +
                '<span class="student-username">' + escapeHtml(record.username || '-') + '</span>' +
              '</div>' +
              '<div class="card-row">' +
                '<span class="row-label">Pelanggaran</span>' +
                '<span class="count-text ' + countClass + '">' + escapeHtml(record.count) + ' / ' + escapeHtml(maxCount) + ' kali</span>' +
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
    loadAdminProfile().then(() => refreshData());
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
  const trimmedUsername = String(username).trim();
  const rawPassword = String(password);

  const matchedAdmin = getAdminAccounts().find(
    (acc) => acc.username === trimmedUsername && acc.password === rawPassword
  );

  if (matchedAdmin) {
    const token = generateAdminToken(matchedAdmin);
    cookie.admin_session.set({
      value: token,
      httpOnly: true,
      path: "/",
      maxAge: 86400 * 7 // 7 days
    });
    return {
      success: true,
      admin: {
        username: matchedAdmin.username,
        name: matchedAdmin.name || matchedAdmin.username,
        class: isSuperAdminClass(matchedAdmin.class) ? "*" : matchedAdmin.class,
        isSuperAdmin: isSuperAdminClass(matchedAdmin.class)
      }
    };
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

app.get("/admin/api/me", ({ cookie }) => {
  const token = cookie.admin_session?.value as string;
  const admin = verifyAdminToken(token);
  if (!admin) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" }
    });
  }

  return {
    username: admin.username,
    name: admin.name,
    class: admin.class,
    isSuperAdmin: admin.isSuperAdmin,
    maxViolationCount: MAX_VIOLATION_COUNT
  };
});

app.get("/admin/api/records", ({ cookie }) => {
  const token = cookie.admin_session?.value as string;
  const admin = verifyAdminToken(token);
  if (!admin) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" }
    });
  }

  const records: Array<ExamStatus & { key: number; last_reason: string }> = [];
  for (const [userid, val] of examStore.entries()) {
    if (!canAdminAccessClass(admin, val.class)) {
      continue;
    }
    records.push({
      key: userid,
      userid,
      count: val.count,
      updated_at: val.updated_at,
      status: val.status,
      name: val.name,
      class: val.class,
      username: val.username,
      source: val.source,
      last_reason: val.last_reason || ""
    });
  }
  records.sort((a, b) => Number(b.updated_at) - Number(a.updated_at));
  return records;
});

app.delete("/admin/api/records", ({ query, cookie }) => {
  const token = cookie.admin_session?.value as string;
  const admin = verifyAdminToken(token);
  if (!admin) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" }
    });
  }

  const userid = Number(query.userid) || 0;
  if (userid > 0 && examStore.has(userid)) {
    const record = examStore.get(userid)!;
    if (!canAdminAccessClass(admin, record.class)) {
      return new Response(
        JSON.stringify({ error: "Forbidden: Anda hanya dapat mereset siswa di kelas yang Anda kelola." }),
        {
          status: 403,
          headers: { "Content-Type": "application/json" }
        }
      );
    }
    examStore.delete(userid);
    return { success: true };
  }
  return new Response(JSON.stringify({ error: "Not Found" }), {
    status: 404,
    headers: { "Content-Type": "application/json" }
  });
});

// TODO: endpoint login. Check then forward to moodle

app.listen(PORT, () => {
  console.log(`Server is running at http://localhost:${PORT}`);
});