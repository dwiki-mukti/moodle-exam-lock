# 🔒 Moodle Exam Lock

Sistem monitoring dan proteksi kecurangan ujian Moodle secara *real-time* berbasis **Nginx Sub-Filter Injection**, **Elysia.js (Bun)**, dan **Knex Query Builder** (mendukung **MariaDB**, **MySQL**, dan **PostgreSQL**).

Sistem ini bekerja tanpa perlu memodifikasi *source code* inti Moodle. Nginx secara otomatis menginjeksi skrip proteksi ke halaman kuis dan login Moodle, mendeteksi saat siswa berpindah/meninggalkan tab ujian, serta memblokir akses login bagi siswa yang melanggar batas toleransi.

---

## 🏗️ Arsitektur & Alur Kerja

```
                      ┌───────────────────────────────────────────────┐
                      │                 Browser Siswa                 │
                      └───────┬───────────────────────────────▲───────┘
                              │                               │
                              │ 1. Buka Ujian / Login         │ Injeksi Script
                              ▼                               │ (sub_filter)
                      ┌───────────────────────────────────────┴───────┐
                      │                 Nginx Proxy                   │
                      └───────┬───────────────────────────────┬───────┘
                              │                               │
           2. Request Moodle  │                               │ 3. Event Tab / Check
              (PHP-FPM)       ▼                               ▼    (Proxy Pass)
                      ┌───────────────┐               ┌───────────────┐
                      │  Moodle LMS   │               │ Elysia Server │
                      │   (PHP 8.3)   │               │   (Port 3000) │
                      └───────┬───────┘               └───────┬───────┘
                              │                               │
                              │ Validasi Sesi & User Data     │
                              └───────────────► ◄─────────────┘
                                              │
                                       ┌──────▼──────┐
                                       │ MariaDB /   │
                                       │ PostgreSQL  │
                                       │  (Database) │
                                       └─────────────┘
```

### Cara Kerja:
1. **Deteksi Perpindahan Tab (`visibilitychange`)**:
   Saat siswa membuka modul kuis (`/mod/*`), Nginx menginjeksi JavaScript yang memantau perpindahan tab/jendela. Jika siswa berpindah tab, event dikirim ke endpoint `/locker/exam/leave-event`.
2. **Validasi Sesi**:
   Backend Elysia membaca *cookie* `MoodleSession` dan mencocokkannya langsung ke tabel database (`mdl_sessions` & `mdl_user`) menggunakan Knex query builder untuk mendapatkan identitas siswa secara akurat.
3. **Auto Logout & Blokir**:
   Jika pelanggaran mencapai batas (`MAX_VIOLATION_COUNT`, default: 3 kali), siswa otomatis di-logout dari ujian dan statusnya ditandai sebagai `blocked`.
4. **Pencegahan Login Ulang**:
   Pada halaman `/login/index.php`, skrip yang terinjeksi akan memvalidasi username ke `/locker/api/check-blocked`. Siswa yang berstatus `blocked` tidak dapat login kembali sebelum di-reset oleh admin.
5. **Dashboard Admin**:
   Pengawas/Admin dapat memantau log pelanggaran secara langsung melalui `/locker/admin` dan melakukan reset log per siswa.

---

## ✨ Fitur Utama

- ⚡ **Zero Core Modification**: Tidak perlu mengubah file PHP Moodle, instalasi murni di level Nginx dan API proxy.
- 🗄️ **Multi-Database Support (Knex)**: Mendukung MariaDB & MySQL (`mysql2`) serta PostgreSQL (`pg`).
- ⏱️ **Real-time Monitoring**: Dashboard admin otomatis memperbarui data sesi ujian setiap 3 detik.
- 🎯 **Akurasi Tinggi**: Menggunakan *cookie session* langsung ke database Moodle untuk mencegah manipulasi ID siswa dari sisi klien.
- 🔍 **Filter Fleksibel**: Filter daftar siswa berdasarkan Kelas dan Status (Aktif / Terblokir) pada dashboard.
- 🔄 **One-Click Reset**: Tombol reset log interaktif untuk membuka blokir siswa secara instan.
- ⚙️ **Konfigurasi Mudah**: Seluruh parameter database, port, dan batas pelanggaran dapat diatur melalui file `.env`.
- 🐳 **Docker Ready**: Dilengkapi `Dockerfile` dan `docker-compose.yml` untuk deployment instan.

---

## 📋 Prasyarat

- [Bun](https://bun.sh/) (v1.0.0 atau lebih baru) atau Docker / Docker Compose
- **Nginx** (dengan modul `http_sub_module`, aktif secara default pada instalasi standar Nginx)
- **MariaDB / MySQL / PostgreSQL** (Database server yang digunakan oleh Moodle)
- **Moodle LMS** (PHP 8.x / PHP-FPM)

---

## 🚀 Instalasi & Menjalankan

### 1. Clone & Pasang Dependensi

```bash
git clone https://github.com/dwiki-mukti/moodle-exam-lock.git
cd moodle-exam-lock
bun install
```

### 2. Konfigurasi Environment Variables

Salin file template `.env.example` ke `.env`:

```bash
cp .env.example .env
```

Sesuaikan isinya dengan konfigurasi database Moodle dan server Anda:

```env
# Application / Container Configuration
APP_NAME=stmj_moodle_lock
APP_PORT=3000

# Konfigurasi Database MariaDB / MySQL via Knex
# DB_CLIENT: 'mysql2' (default MariaDB/MySQL) atau 'pg' (PostgreSQL)
DB_CLIENT=mysql2
DB_HOST=127.0.0.1
DB_PORT=3306
DB_NAME=moodle
DB_USER=root
DB_PASSWORD=your_password_here

# (Opsional) Connection string lengkap:
# DATABASE_URL=mysql://root:password@127.0.0.1:3306/moodle

# Batas toleransi keluar tab sebelum akun diblokir
MAX_VIOLATION_COUNT=3
```

### 3. Menjalankan Server Backend

**Opsi A: Menggunakan Bun Langsung**
```bash
# Mode Pengembangan:
bun dev

# Mode Produksi:
bun start
```

**Opsi B: Menggunakan Docker Compose**
```bash
docker compose up -d --build
```

---

## 🌐 Konfigurasi Nginx

Gunakan file konfigurasi [moodle.conf](file:///Users/kurikulum/Documents/code/moodle/moodle.conf) sebagai referensi server block Nginx Anda.

Poin penting konfigurasi Nginx:

1. **Injeksi Event Detector pada Modul Ujian (`/mod/quiz/attempt.php` & `/mod/quiz/summary.php`)**:
   ```nginx
   location ~ ^/mod/quiz/(attempt|summary)\.php$ {
       include snippets/fastcgi-php.conf;
       fastcgi_pass unix:/run/php/php8.3-fpm.sock;
       fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name;
       include fastcgi_params;

       sub_filter '</head>' '<script>
       /* Skrip deteksi tab switch & auto logout */
       ...
       </script></head>';
   }
   ```

2. **Injeksi Login Guard pada Halaman Login (`/login/index.php`)**:
   ```nginx
   location = /login/index.php {
       sub_filter '</head>' '<script>
       /* Skrip pencegah login siswa terblokir */
       ...
       </script></head>';
       include snippets/fastcgi-php.conf;
       fastcgi_pass unix:/run/php/php8.3-fpm.sock;
       fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name;
       include fastcgi_params;
   }
   ```

3. **Proxy Endpoint ke Backend Elysia**:
   ```nginx
   location /locker/ {
       proxy_pass http://127.0.0.1:3000;
       proxy_set_header Host $host;
       proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
       proxy_set_header Cookie $http_cookie;
   }
   ```

Setelah konfigurasi Nginx diperbarui, uji dan muat ulang:
```bash
sudo nginx -t
sudo nginx -s reload
```

---

## 🔌 Dokumentasi Endpoint

| Method | Endpoint | Keterangan |
|---|---|---|
| `POST` | `/locker/exam/leave-event` | Mencatat pelanggaran siswa (web via cookie `MoodleSession` -> `mdl_sessions`, atau mobile app via `Authorization: Bearer <wstoken>` / `X-Moodle-Token` -> `mdl_external_tokens`). Kelas siswa otomatis diekstrak dari 2 segmen pertama username yang dipisah `_` (mis. `XII_RPL1_12345` -> `XII RPL1`). |
| `GET` | `/locker/api/check-blocked` | Mengecek status blokir user berdasarkan query parameter `username` atau `userid`. |
| `GET` | `/locker/admin` | Tampilan web dashboard monitoring ujian untuk pengawas/admin. |
| `POST` | `/locker/admin/login` | Login admin menggunakan daftar akun di `admins.json` (mendukung banyak admin per kelas dan superadmin `class: "*"`). |
| `GET` | `/locker/admin/api/me` | Mengambil profil & kelas yang dikelola admin yang sedang login. |
| `GET` | `/locker/admin/api/records` | Mengambil daftar log pelanggaran siswa dalam format JSON (otomatis difilter sesuai kelas admin, kecuali superadmin `class: "*"`). |
| `DELETE` | `/locker/admin/api/records?userid={id}` | Mereset catatan log & membuka blokir siswa berdasarkan `userid` (hanya diizinkan untuk siswa di kelas admin yang bersangkutan). |

### 👥 Konfigurasi Multi-Admin (`admins.json`)

Salin `admins.example.json` ke `admins.json` lalu sesuaikan akun admin/pengawas per kelas:

```json
[
  {
    "username": "superadmin",
    "password": "superadmin26",
    "name": "Super Admin",
    "class": "*"
  },
  {
    "username": "admin_xii_rpl1",
    "password": "password123",
    "name": "Pengawas XII RPL1",
    "class": "XII RPL1"
  }
]
```

- Gunakan `"class": "*"` untuk **Super Admin** yang dapat melihat dan mereset semua kelas.
- Gunakan nama kelas spesifik (misalnya `"XII RPL1"`, sesuai 2 segmen pertama username siswa `XII_RPL1_...` yang digabung spasi) agar admin hanya dapat melihat dan mereset pelanggaran siswa di kelas tersebut.

---

## 📁 Struktur Direktori

```
.
├── index.tsx         # Backend utama Elysia.js + Admin UI Dashboard
├── nginx.conf        # Template konfigurasi server block Nginx
├── package.json      # Dependensi proyek
├── bun.lock          # Lockfile dependensi Bun
├── .env.example      # Template konfigurasi environment variables
├── .env              # File konfigurasi lokal (tidak di-commit)
├── .gitignore        # Daftar file yang diabaikan oleh Git
└── README.md         # Dokumentasi proyek
```

---

## 📄 Lisensi

Proyek ini dibuat untuk keperluan monitoring integritas ujian LMS Moodle. Bebas digunakan dan dimodifikasi sesuai kebutuhan institusi.