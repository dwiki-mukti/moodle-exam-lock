Browser
    │
    │  POST /exam/leave-event
    ▼
Nginx
    │
    ├────────────► Moodle
    │
    └────────────► Elysia (:3001)
                       │
                       ▼
                    Redis



TODO: Add midleware for endpoint submit login moodle
Browser
   │
   │ POST /login/index.php
   ▼
Nginx
   │
   ├──► Elysia (auth middleware check)
   │         │
   │         ├── Redis check (blocked / active)
   │         └── allow / reject
   │
   └──► Moodle (login lanjut)