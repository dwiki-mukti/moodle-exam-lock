import { Elysia } from "elysia";
import knex from "knex";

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

app.get("/admin", () => {
  return new Response(adminHtml, {
    headers: {
      "Content-Type": "text/html; charset=utf-8"
    }
  });
});

app.get("/admin/api/records", () => {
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

app.delete("/admin/api/records", ({ query }) => {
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