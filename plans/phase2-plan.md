# Avocado Stock Manager — Phase 2 Architecture Plan

## Executive Summary

Transform the current **local-first Electron app** (SQLite embedded in each client) into a **client-server architecture** where:
- **Server**: Node.js REST API (Fastify) + SQLite WAL, running 24/7 on your Linux laptop
- **Clients**: Electron apps (2-3 PCs) that talk to the server over HTTP
- **Auth**: JWT sessions, 3 roles (Admin / Operator / Viewer)
- **Business rules**: 3-day edit window for sales & wastage, role-based access

---

## 1. Server Architecture (New)

### 1.1 Tech Stack
| Layer | Choice | Rationale |
|-------|--------|-----------|
| HTTP Framework | **Fastify** | Low overhead, native TypeScript, fast JSON serialization |
| Database | **better-sqlite3 (WAL mode)** | Same engine as current app — zero schema migration |
| Auth | **JWT (HS256)** + bcrypt password hash | Stateless, works over LAN, no external deps |
| Process Manager | **PM2** (or systemd) | Auto-restart, logs, cluster mode if needed |
| Port | **3001** (configurable) | Non-privileged, easy firewall rule |

### 1.2 Project Structure (Server)
```
avocado-stock-server/
├── package.json
├── tsconfig.json
├── src/
│   ├── main.ts              # Fastify bootstrap
│   ├── config.ts            # ENV: PORT, JWT_SECRET, DB_PATH, CORS_ORIGIN
│   ├── db/
│   │   ├── database.ts      # Open SQLite, apply schema, WAL
│   │   ├── schema.sql       # COPY from electron/db/schema.sql + users table
│   │   ├── migrations/      # Future schema changes
│   │   └── backup.ts        # Auto-backup before mutations (reuse logic)
│   ├── routes/
│   │   ├── auth.ts          # POST /login, /register (admin only), /me
│   │   ├── users.ts         # Admin: CRUD users, assign roles
│   │   ├── masters.ts       # Brands, branches, storage, parties, counts, containers
│   │   ├── import.ts        # POST /import
│   │   ├── transfer.ts      # POST /transfer, /bulk, GET /history
│   │   ├── po.ts            # POST /dispatch, /receipt, GET /list, /lines, DELETE
│   │   ├── sale.ts          # POST /sale (multi-line), GET /list, PATCH /:id (3-day window)
│   │   ├── wastage.ts       # POST /wastage (multi-line), GET /list, PATCH /:id
│   │   ├── stock.ts         # GET /inventory, /availableContainers, /containerLines
│   │   ├── movements.ts     # GET /movements
│   │   ├── dashboard.ts     # GET /dashboard
│   │   └── backups.ts       # POST /backup, GET /backups
│   ├── middleware/
│   │   ├── auth.ts          # verify JWT, attach req.user
│   │   ├── roleGuard.ts     # requireRole('ADMIN' | 'OPERATOR' | 'VIEWER')
│   │   └── editWindow.ts    # enforce 3-day rule on sale/wastage PATCH/DELETE
│   ├── services/
│   │   ├── ledger.ts        # COPY from electron/db/ledger.ts (pure TS, no Electron deps)
│   │   ├── conversions.ts   # COPY from src/services/conversions.ts
│   │   └── excelExport.ts   # COPY from src/services/excelExport.ts
│   └── types/
│       └── inventory.ts     # COPY from src/types/inventory.ts + User, Role
└── ecosystem.config.js      # PM2 config
```

### 1.3 Database Changes
Add to `schema.sql`:
```sql
CREATE TABLE IF NOT EXISTS users (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  username   TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,          -- bcrypt
  role       TEXT NOT NULL CHECK (role IN ('ADMIN','OPERATOR','VIEWER')),
  full_name  TEXT,
  is_active  INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_login TEXT
);

-- Seed default admin (password = 'admin123' — change on first login)
INSERT OR IGNORE INTO users (username, password_hash, role, full_name)
VALUES ('admin', '$2b$10$...', 'ADMIN', 'System Administrator');
```

Also add `created_by_user_id` to `stock_movements` for audit trail:
```sql
ALTER TABLE stock_movements ADD COLUMN created_by_user_id INTEGER REFERENCES users(id);
```

Add `invoice_number` to `stock_movements` for sales/wastage:
```sql
ALTER TABLE stock_movements ADD COLUMN invoice_number TEXT;
```

### 1.4 API Contract (Key Endpoints)

#### Auth
| Method | Path | Auth | Role | Description |
|--------|------|------|------|-------------|
| POST | `/api/auth/login` | ❌ | — | `{username, password} → {token, user}` |
| GET | `/api/auth/me` | ✅ | Any | Current user profile |
| POST | `/api/auth/change-password` | ✅ | Any | `{old, new}` |

#### Users (Admin only)
| Method | Path | Auth | Role | Description |
|--------|------|------|------|-------------|
| GET | `/api/users` | ✅ | ADMIN | List all users |
| POST | `/api/users` | ✅ | ADMIN | Create user `{username, password, role, full_name}` |
| PATCH | `/api/users/:id` | ✅ | ADMIN | Update role, active status, full_name |
| DELETE | `/api/users/:id` | ✅ | ADMIN | Soft delete (is_active=0) |

#### Sales (Multi-line, GT/TWO_NO parties only, boxes/crates input)
| Method | Path | Auth | Role | Description |
|--------|------|------|------|-------------|
| POST | `/api/sales` | ✅ | OPERATOR, ADMIN | Create sale `{lines: [{inventory_id, qty_boxes, qty_crates, qty_pcs}], party_id, movement_date, invoice_number, notes}` |
| GET | `/api/sales` | ✅ | Any | Filtered list (party, date, branch, etc.) |
| PATCH | `/api/sales/:id` | ✅ | OPERATOR (owner, ≤3 days), ADMIN | Edit sale (reverses old line, applies new) |
| DELETE | `/api/sales/:id` | ✅ | OPERATOR (owner, ≤3 days), ADMIN | Void sale (restores stock) |

**Input**: For GT parties, quantity entered as `boxes_4kg` and/or `crates_10kg` (optional loose `pcs`). Server converts to pcs using count_code of the lot.

#### Wastage (Multi-line, optional invoice_no)
| Method | Path | Auth | Role | Description |
|--------|------|------|------|-------------|
| POST | `/api/wastage` | ✅ | OPERATOR, ADMIN | Create wastage `{lines: [{inventory_id, qty_pcs}], reason, movement_date, invoice_number, notes}` |
| GET | `/api/wastage` | ✅ | Any | Filtered list |
| PATCH | `/api/wastage/:id` | ✅ | OPERATOR (owner, ≤3 days), ADMIN | Edit wastage |
| DELETE | `/api/wastage/:id` | ✅ | OPERATOR (owner, ≤3 days), ADMIN | Void wastage |

#### Modern Trade PO/GRN (PCS ONLY)
- **Dispatch**: qty in **pcs** (no box conversion). Remove 4kg box input from UI.
- **GRN**: received_pcs, qc_loss_pcs, returned_pcs all in pcs (already the case).

#### Dashboard / Stock / Movements / Masters / Backups
- Mirror existing IPC handlers as REST GET/POST endpoints.
- Add `Authorization: Bearer <token>` header to all.

### 1.5 3-Day Edit Window Enforcement (Server-Side)
```typescript
// middleware/editWindow.ts
const EDIT_WINDOW_DAYS = 3;

export function enforceEditWindow(req: FastifyRequest, res: FastifyReply, next: () => void) {
  const movement = await getMovementById(req.params.id);
  if (!movement) return res.code(404).send({ error: 'Not found' });

  const createdAt = new Date(movement.created_at);
  const now = new Date();
  const diffDays = (now.getTime() - createdAt.getTime()) / (1000 * 60 * 60 * 24);

  const user = req.user!;
  const isOwner = movement.created_by_user_id === user.id;
  const isAdmin = user.role === 'ADMIN';

  if (diffDays > EDIT_WINDOW_DAYS && !isAdmin) {
    return res.code(403).send({ error: 'Edit window expired (3 days). Only admin can modify.' });
  }
  if (!isOwner && !isAdmin) {
    return res.code(403).send({ error: 'You can only edit your own records.' });
  }
  next();
}
```
Apply to `PATCH/DELETE /api/sales/:id` and `PATCH/DELETE /api/wastage/:id`.

---

## 2. Client Architecture (Electron App Updates)

### 2.1 New Project Structure (Client)
```
avocado-stock-client/
├── package.json
├── src/
│   ├── main.ts              # Electron bootstrap (unchanged)
│   ├── preload.ts           # Expose window.api.http (replaces IPC)
│   ├── renderer/
│   │   ├── App.tsx          # Updated tabs + login gate
│   │   ├── components/
│   │   │   ├── LoginScreen.tsx
│   │   │   ├── DashboardSummary.tsx       # UX improvements
│   │   │   ├── ImportContainerForm.tsx    # Minor: preview before submit
│   │   │   ├── TransferForm.tsx           # Unchanged
│   │   │   ├── ModernTradeGrnForm.tsx     # PCS-only dispatch input
│   │   │   ├── SalesForm.tsx              # NEW: GT/TWO_NO only, multi-line, invoice_no, boxes/crates
│   │   │   ├── WastageForm.tsx            # NEW: multi-line, invoice_no optional
│   │   │   ├── UsersManagement.tsx        # NEW: Admin only
│   │   │   └── ui.tsx                     # Shared UI primitives
│   │   ├── services/
│   │   │   ├── httpClient.ts    # fetch wrapper with JWT, mirrors old window.api
│   │   │   ├── authStore.ts     # Zustand/Context: token, user, login/logout
│   │   │   ├── ledgerService.ts # Same, but calls httpClient
│   │   │   └── conversions.ts   # Same (pure TS)
│   │   ├── types/
│   │   │   └── api.ts         # Extended with User, Role, SaleInputMulti, etc.
│   │   └── lib/
│   │       └── config.ts      # Server URL (saved in localStorage/electron-store)
```

### 2.2 HTTP Client (`httpClient.ts`)
```typescript
// Mirrors the old window.api shape so components barely change
class HttpClient {
  private baseUrl: string;
  private token: string | null = null;

  setToken(t: string) { this.token = t; }
  clearToken() { this.token = null; }

  private async req<T>(path: string, init: RequestInit = {}): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
        ...init.headers,
      },
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(err.error || `HTTP ${res.status}`);
    }
    return res.json();
  }

  // ---- Auth ----
  login(username: string, password: string) { return this.req('/api/auth/login', { method: 'POST', body: JSON.stringify({ username, password }) }); }
  me() { return this.req('/api/auth/me'); }

  // ---- Masters ----
  brands = { list: () => this.req('/api/masters/brands'), ... };
  parties = { list: () => this.req('/api/masters/parties'), ... };
  // ... etc for all masters

  // ---- Stock ----
  stock = {
    import: (input) => this.req('/api/import', { method: 'POST', body: JSON.stringify(input) }),
    inventory: (filters) => this.req('/api/stock/inventory?' + new URLSearchParams(filters)),
    availableContainers: (branchId, storageId) => this.req(`/api/stock/availableContainers?branchId=${branchId}&storageId=${storageId || ''}`),
    containerLines: (containerId, branchId, storageId) => this.req(`/api/stock/containerLines?...`),
  };

  // ---- Sales (NEW multi-line) ----
  sales = {
    create: (input) => this.req('/api/sales', { method: 'POST', body: JSON.stringify(input) }),
    list: (filters) => this.req('/api/sales?' + new URLSearchParams(filters)),
    update: (id, input) => this.req(`/api/sales/${id}`, { method: 'PATCH', body: JSON.stringify(input) }),
    delete: (id) => this.req(`/api/sales/${id}`, { method: 'DELETE' }),
  };

  // ---- Wastage (NEW multi-line) ----
  wastage = {
    create: (input) => this.req('/api/wastage', { method: 'POST', body: JSON.stringify(input) }),
    list: (filters) => this.req('/api/wastage?' + new URLSearchParams(filters)),
    update: (id, input) => this.req(`/api/wastage/${id}`, { method: 'PATCH', body: JSON.stringify(input) }),
    delete: (id) => this.req(`/api/wastage/${id}`, { method: 'DELETE' }),
  };

  // ---- PO ----
  po = { dispatch, receipt, list, lines, delete: ... };

  // ---- Transfer ----
  transfer = { record: ..., bulk: ..., history: ... };

  // ---- Dashboard ----
  dashboard = { get: (filters) => this.req('/api/dashboard?' + new URLSearchParams(filters)) };

  // ---- Movements ----
  movements = { list: (filters) => this.req('/api/movements?' + new URLSearchParams(filters)) };

  // ---- Backups ----
  backups = { create: (tag) => this.req('/api/backups', { method: 'POST', body: JSON.stringify({ tag }) }), list: () => this.req('/api/backups') };
}
```

### 2.3 Auth Store (`authStore.ts`)
```typescript
import { create } from 'zustand';
import { persist } from 'zustand/middleware';

interface User {
  id: number;
  username: string;
  role: 'ADMIN' | 'OPERATOR' | 'VIEWER';
  full_name: string;
}

interface AuthState {
  token: string | null;
  user: User | null;
  login: (username: string, password: string) => Promise<void>;
  logout: () => void;
  hasRole: (...roles: User['role'][]) => boolean;
}

export const useAuth = create<AuthState>()(
  persist(
    (set, get) => ({
      token: null,
      user: null,
      async login(username, password) {
        const { token, user } = await httpClient.login(username, password);
        httpClient.setToken(token);
        set({ token, user });
      },
      logout() {
        httpClient.clearToken();
        set({ token: null, user: null });
      },
      hasRole(...roles) {
        return get().user ? roles.includes(get().user!.role) : false;
      },
    }),
    { name: 'avocado-auth', partialize: (s) => ({ token: s.token, user: s.user }) }
  )
);
```

### 2.4 Role-Based UI Gating
```tsx
// In App.tsx
const { user, hasRole } = useAuth();

const TABS = [
  { id: 'dashboard', label: 'Dashboard', icon: '📊', roles: ['ADMIN', 'OPERATOR', 'VIEWER'] },
  { id: 'import', label: 'Container Import', icon: '🚢', roles: ['ADMIN', 'OPERATOR'] },
  { id: 'transfer', label: 'Transfers', icon: '🔄', roles: ['ADMIN', 'OPERATOR'] },
  { id: 'po', label: 'Modern Trade PO/GRN', icon: '🛒', roles: ['ADMIN', 'OPERATOR'] },
  { id: 'sales', label: 'Sales', icon: '💵', roles: ['ADMIN', 'OPERATOR'] },        // NEW
  { id: 'wastage', label: 'Wastage', icon: '🗑', roles: ['ADMIN', 'OPERATOR'] },    // NEW
  { id: 'users', label: 'Users', icon: '👥', roles: ['ADMIN'] },                    // NEW
  { id: 'masters', label: 'Masters & Backups', icon: '⚙️', roles: ['ADMIN'] },
].filter((t) => t.roles.includes(user?.role ?? ''));
```

### 2.5 First-Launch Server Setup
- On first run (no `serverUrl` in localStorage), show a **Server Setup modal**:
  - Input: `http://<linux-laptop-ip>:3001`
  - Button: "Test Connection" → calls `GET /api/auth/me` (will 401, but proves server reachable)
  - Save to `localStorage.setItem('serverUrl', ...)` and `httpClient.baseUrl = url`

---

## 3. UI Reworks (Client)

### 3.1 Dashboard — "Better for Easy"
| Change | Detail |
|--------|--------|
| Collapsible filter bar | Default **collapsed**; "Filters" button expands. Most users just want the totals. |
| Today's Summary strip | Top row: "Today: +X imports, -Y sales, -Z wastage, N transfers" (auto-refresh 30s). |
| Quick actions | Buttons: "New Import", "New Sale", "New Transfer", "New PO" — jump to form with today's date pre-filled. |
| Reduced columns in tables | Default view shows Brand, Container, Branch, Count, pcs. "Show boxes/crates" toggle. |
| Brand rollup stays | Keep — it's high value. |

### 3.2 Modern Trade PO/GRN — PCS Only
**File**: `ModernTradeGrnForm.tsx`
- **Remove** `lotUnit()` conversion for numeric counts.
- Dispatch qty input: **type="number", label="Dispatch pcs"**, min=1, max=available_pcs.
- Available column: keep showing "≈ boxes / crates" as **read-only hint**.
- GRN inputs (received, QC, returned) already in pcs — no change.

```tsx
// OLD (lines 168-172)
const lotUnit = (r: InventoryRow) => {
  const c = parseCount(r.count_code);
  return c ? { label: '4kg boxes', per: c } : { label: 'pcs', per: 1 };
};

// NEW
const lotUnit = (r: InventoryRow) => ({ label: 'pcs', per: 1 });

// Input field (line 369-379): change to
<Input
  type="number"
  min="1"
  max={lotMaxPcs(r)}  // r.qty_pcs
  placeholder={String(r.qty_pcs)}
  value={on ? (qtyVal === '' ? '' : qtyVal) : ''}
  disabled={!on}
  onChange={(e) => setQty(r.id, e.target.value)}
  className="w-24"
/>
<span className="w-14 shrink-0 text-[11px] text-slate-500">pcs</span>
```

### 3.3 Sales Page (NEW) — `SalesForm.tsx`
**Key differences from current `SalesWastageForm`:**
- **Party dropdown**: filter `channel === 'GT' || channel === 'TWO_NO'` only.
- **Multi-line**: same pattern as `TransferForm` — tick multiple lots, enter qty per line.
- **Invoice No field**: required text input.
- **Unit for GT**: boxes (4kg) and/or crates (10kg). MIX lots → pcs only.
- **Submit**: builds array of `{inventory_id, qty_pcs}` where `qty_pcs = boxes * count + crates * count * 2.5 + loose_pcs`.
- **3-day edit indicator**: show lock icon + tooltip on rows older than 3 days (unless admin).

```tsx
// SalesForm.tsx — qty input per lot
const lotUnit = (r: InventoryRow) => {
  const c = parseCount(r.count_code);
  if (!c) return { label: 'pcs', per: 1, boxes: false, crates: false };
  return { label: '4kg boxes / 10kg crates', per: c, boxes: true, crates: true };
};

// Render: if boxes+crates, show two number inputs; else single pcs input
```

### 3.4 Wastage Page (NEW) — `WastageForm.tsx`
- **No party dropdown** (wastage has no party).
- **Multi-line**: tick lots, enter qty_pcs per line.
- **Invoice No**: optional (for vendor credit notes etc.).
- **Reason dropdown**: required (RIPENING, DAMAGED, TRANSIT, QC, OTHER).
- **3-day edit indicator**: same as sales.

### 3.5 Users Management Page (NEW) — `UsersManagement.tsx` (Admin only)
| Feature | Detail |
|---------|--------|
| List users | Table: Username, Full Name, Role, Active, Last Login, Actions |
| Create user | Modal: username, password, confirm, role (ADMIN/OPERATOR/VIEWER), full name |
| Edit user | Modal: change role, active toggle, full name, reset password |
| Delete user | Soft delete (is_active=0) — cannot delete self, cannot delete last ADMIN |

---

## 4. Deployment & Ops

### 4.1 Server (Linux Laptop)
```bash
# On the Linux laptop
git clone <repo>
cd avocado-stock-server
npm ci
npm run build          # tsc
# Create .env
echo "PORT=3001
JWT_SECRET=$(openssl rand -base64 32)
DB_PATH=/home/user/avocado-data/avocado-stock.db
CORS_ORIGIN=http://<client-lan-ip>:5173" > .env

# Run with PM2
npm i -g pm2
pm2 start ecosystem.config.js
pm2 save
pm2 startup  # follow instructions to enable on boot
```

**`ecosystem.config.js`**:
```js
module.exports = {
  apps: [{
    name: 'avocado-stock-api',
    script: 'dist/main.js',
    instances: 1,
    autorestart: true,
    watch: false,
    env: { NODE_ENV: 'production' },
    error_file: '/home/user/avocado-logs/err.log',
    out_file: '/home/user/avocado-logs/out.log',
  }],
};
```

### 4.2 Firewall (Linux)
```bash
sudo ufw allow from 192.168.1.0/24 to any port 3001  # adjust LAN subnet
sudo ufw enable
```

### 4.3 Client Build (Windows PCs)
```bash
# In avocado-stock-client
npm run build
npm run dist   # produces .exe in release/
```
- Install `.exe` on each PC.
- First launch → Server Setup modal → enter `http://<linux-laptop-lan-ip>:3001`.
- Login with `admin` / `admin123` → immediately change password in UI.

### 4.4 Backup Strategy (Server)
- **Before every mutation**: server creates timestamped `.sqlite` backup (reuses `backup.ts` logic).
- **Retention**: keep last 30 backups.
- **Off-site**: add a cron to rsync `/home/user/avocado-data/backups/` to another machine/NAS.

---

## 5. Migration Checklist (Data)

| Item | Action |
|------|--------|
| Existing SQLite DB | Copy `%APPDATA%/avocado-stock-manager/data/avocado-stock.db` → Linux laptop `/home/user/avocado-data/` |
| Run migrations | Server `openDatabase()` applies `ALTER TABLE` for `users`, `created_by_user_id`, `invoice_number` |
| Seed admin | First server start inserts default admin if none exists |
| Test login | Client connects, logs in, verifies all masters/data present |

---

## 6. Phase Breakdown & Dependencies

```mermaid
graph TD
  A[Phase 1: Server] --> B[Phase 2: Client HTTP + Auth]
  B --> C[Phase 3: UI Reworks]
  C --> D[Phase 4: Deploy & Test]
  
  A1[1a: Fastify + SQLite] --> A2[1b: Port IPC→REST]
  A2 --> A3[1c: Auth + Users]
  A3 --> A4[1d: User Mgmt API]
  A4 --> A5[1e: 3-Day Window Middleware]
  A5 --> A6[1f: invoice_no + Multi-line Sales/Wastage]
  A6 --> A7[1g: MT PCS-only constraint]
  
  B1[2a: Server URL Config] --> B2[2b: httpClient.ts]
  B2 --> B3[2c: Login Screen + AuthStore]
  B3 --> B4[2d: Role-based Nav Gating]
  B4 --> B5[2e: Split Sales/Wastage Tabs]
  
  C1[3a: Dashboard UX] --> C2[3b: MT PCS-only]
  C2 --> C3[3c: SalesForm Multi-line]
  C3 --> C4[3d: WastageForm Multi-line]
  C4 --> C5[3e: UsersManagement]
  C5 --> C6[3f: 3-Day UI Indicators]
  
  D1[4a: PM2 + Systemd] --> D2[4b: Multi-client Test]
  D2 --> D3[4c: Docs + README]
```

---

## 7. Files to Create / Modify (Summary)

### Server (New Repo: `avocado-stock-server/`)
| File | Status |
|------|--------|
| `package.json`, `tsconfig.json` | New |
| `src/main.ts` | New (Fastify bootstrap) |
| `src/config.ts` | New |
| `src/db/database.ts` | Adapted from `electron/db/database.ts` |
| `src/db/schema.sql` | **Copy + extend** (users, created_by_user_id, invoice_number) |
| `src/db/backup.ts` | **Copy** from `electron/db/backup.ts` |
| `src/routes/*.ts` | New (one per domain) |
| `src/middleware/auth.ts` | New |
| `src/middleware/roleGuard.ts` | New |
| `src/middleware/editWindow.ts` | New |
| `src/services/ledger.ts` | **Copy** from `electron/db/ledger.ts` (strip Electron imports) |
| `src/services/conversions.ts` | **Copy** from `src/services/conversions.ts` |
| `src/services/excelExport.ts` | **Copy** from `src/services/excelExport.ts` |
| `src/types/inventory.ts` | **Copy + extend** (User, Role, SaleInputMulti, WastageInputMulti) |
| `ecosystem.config.js` | New |

### Client (Existing `avocado-stock-manager/`)
| File | Action |
|------|--------|
| `src/preload.ts` | Replace IPC bridge with `window.api.http` (thin wrapper over fetch) |
| `src/main.tsx` | Add `AuthProvider` wrapper |
| `src/App.tsx` | Login gate, role-filtered tabs, split Sales/Wastage |
| `src/components/LoginScreen.tsx` | **New** |
| `src/components/SalesForm.tsx` | **New** (GT/TWO_NO, multi-line, invoice_no, boxes/crates) |
| `src/components/WastageForm.tsx` | **New** (multi-line, invoice_no optional) |
| `src/components/UsersManagement.tsx` | **New** (Admin only) |
| `src/components/DashboardSummary.tsx` | Modify: collapsible filters, today strip, quick actions |
| `src/components/ModernTradeGrnForm.tsx` | Modify: dispatch qty = pcs only |
| `src/services/httpClient.ts` | **New** (mirrors old `window.api` shape) |
| `src/services/authStore.ts` | **New** (Zustand + persist) |
| `src/services/ledgerService.ts` | Modify: call `httpClient` instead of `window.api` |
| `src/types/api.ts` | Extend with `User`, `Role`, multi-line payloads |
| `src/lib/config.ts` | **New** (server URL persistence) |

---

## 8. Open Decisions (Confirm Before Coding)

1. **Server repo**: Separate folder (`../avocado-stock-server/`) or monorepo? → **Separate** is cleaner for PM2 deploy.
2. **JWT expiry**: 24h access token + 7d refresh? → Start simple: **24h JWT only** (re-login daily).
3. **Password policy**: Min 8 chars, 1 upper, 1 number? → Enforce on create/change.
4. **Concurrent edit**: Two operators open same sale → last-write-wins (OK for 2-3 users). Add `version` field later if needed.
5. **HTTPS on LAN**: Self-signed cert or HTTP? → **HTTP** for LAN (simpler). Add `CORS_ORIGIN` for Vite dev.
6. **Electron auto-update**: `electron-updater` later? → Skip for v1; manual .exe install is fine.

---

## 9. Next Steps

1. **Confirm** the open decisions above.
2. I'll switch to **Code mode** and start with **Phase 1a: Server skeleton** (Fastify + SQLite + schema).
3. We'll iterate: server routes → client HTTP client → login → role gating → UI forms.

---

*This plan is ready for your review. Let me know if any section needs adjustment before we begin implementation.*