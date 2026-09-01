# 🔒 Moodle Exam Lock

Sistem monitoring dan proteksi kecurangan ujian Moodle secara *real-time* berbasis **Nginx Sub-Filter Injection**, **Elysia.js (Bun)**, dan **PostgreSQL**.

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
                      │   (PHP 8.3)   │               │   (Port 3001) │
                      └───────┬───────┘               └───────┬───────┘
                              │                               │
                              │ Validasi Sesi & User Data     │
                              └───────────────► ◄─────────────┘
                                              │
                                       ┌──────▼──────┐
                                       │ PostgreSQL  │
                                       │  (Database) │
                                       └─────────────┘
```

### Cara Kerja:
1. **Deteksi Perpindahan Tab (`visibilitychange`)**:
   Saat siswa membuka modul kuis (`/mod/*`), Nginx menginjeksi JavaScript yang memantau perpindahan tab/jendela. Jika siswa berpindah tab, event dikirim ke endpoint `/exam/leave-event`.
2. **Validasi Sesi**:
   Backend Elysia membaca *cookie* `MoodleSession` dan mencocokkannya langsung ke tabel PostgreSQL (`mdl_sessions` & `mdl_user`) untuk mendapatkan identitas siswa secara akurat.
3. **Auto Logout & Blokir**:
   Jika pelanggaran mencapai batas (`MAX_VIOLATION_COUNT`, default: 3 kali), siswa otomatis di-logout dari ujian dan statusnya ditandai sebagai `blocked`.
4. **Pencegahan Login Ulang**:
   Pada halaman `/login/index.php`, skrip yang terinjeksi akan memvalidasi username ke `/api/check-blocked`. Siswa yang berstatus `blocked` tidak dapat login kembali sebelum di-reset oleh admin.
5. **Dashboard Admin**:
   Pengawas/Admin dapat memantau log pelanggaran secara langsung melalui `/admin` dan melakukan reset log per siswa.

---

## ✨ Fitur Utama

- ⚡ **Zero Core Modification**: Tidak perlu mengubah file PHP Moodle, instalasi murni di level Nginx dan API proxy.
- ⏱️ **Real-time Monitoring**: Dashboard admin otomatis memperbarui data sesi ujian setiap 3 detik.
- 🎯 **Akurasi Tinggi**: Menggunakan *cookie session* langsung ke database Moodle untuk mencegah manipulasi ID siswa dari sisi klien.
- 🔍 **Filter Fleksibel**: Filter daftar siswa berdasarkan Kelas dan Status (Aktif / Terblokir) pada dashboard.
- 🔄 **One-Click Reset**: Tombol reset log interaktif untuk membuka blokir siswa secara instan.
- ⚙️ **Konfigurasi Mudah**: Seluruh parameter database, port, dan batas pelanggaran dapat diatur melalui file `.env`.

---

## 📋 Prasyarat

- [Bun](https://bun.sh/) (v1.0.0 atau lebih baru)
- **Nginx** (dengan modul `http_sub_module`, aktif secara default pada instalasi standar Nginx)
- **PostgreSQL** (Database server yang digunakan oleh Moodle)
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
# Port aplikasi Elysia
PORT=3001

# Konfigurasi Database PostgreSQL Moodle
DB_HOST=127.0.0.1
DB_PORT=5432
DB_NAME=sipas
DB_USER=postgres
DB_PASSWORD=your_password_here

# (Opsional) Connection string lengkap:
# DATABASE_URL=postgres://postgres:password@127.0.0.1:5432/sipas

# Batas toleransi keluar tab sebelum akun diblokir
MAX_VIOLATION_COUNT=3
```

### 3. Menjalankan Server Backend

**Mode Pengembangan (Development):**
```bash
bun --watch index.tsx
```

**Mode Produksi (Production):**
```bash
bun run index.tsx
```

> 💡 *Tips:* Untuk menjalankan sebagai background service di server, Anda bisa menggunakan `systemd` atau process manager seperti PM2:
> ```bash
> pm2 start index.tsx --name "moodle-exam-lock" --interpreter bun
> ```

---

## 🌐 Konfigurasi Nginx

Gunakan file konfigurasi [moodle.conf](file:///Users/kurikulum/Documents/code/moodle/moodle.conf) sebagai referensi server block Nginx Anda.

Poin penting konfigurasi Nginx:

1. **Injeksi Event Detector pada Modul Ujian (`/mod/.*\.php`)**:
   ```nginx
   location ~ ^/mod/.*\.php$ {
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
   location ~ ^/(exam/leave-event|admin|api/check-blocked) {
       proxy_pass http://127.0.0.1:3001;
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
| `POST` | `/exam/leave-event` | Mencatat perpindahan tab siswa. Membaca sesi dari cookie `MoodleSession`. |
| `GET` | `/api/check-blocked` | Mengecek status blokir user berdasarkan query parameter `username` atau `userid`. |
| `GET` | `/admin` | Tampilan web dashboard monitoring ujian untuk pengawas/admin. |
| `GET` | `/admin/api/records` | Mengambil daftar semua log pelanggaran siswa aktif dalam format JSON. |
| `DELETE` | `/admin/api/records?userid={id}` | Mereset catatan log & membuka blokir siswa berdasarkan `userid`. |

---

## 📁 Struktur Direktori

```
.
├── index.tsx         # Backend utama Elysia.js + Admin UI Dashboard
├── moodle.conf       # Template konfigurasi server block Nginx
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