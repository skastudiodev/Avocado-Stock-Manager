Here is the complete end-to-end blueprint for **Avocado Stock Manager**, combining every requirement from our discussion into a clear architecture and a ready-to-paste specification for VS Code.

---

### 1. System Architecture & Tech Stack

* **Desktop Runtime:** Electron + React + TypeScript + Tailwind CSS (packaged as a Windows `.exe` via `electron-builder`).
* **Database:** SQLite (`better-sqlite3` or Prisma) stored in a local data folder with automatic timestamped backups before major changes or imports.
* **Reporting & Export:** Live multi-filter dashboard + 1-click `.xlsx` export via `xlsx` (`SheetJS`) or `exceljs`.
* **Operator Model:** Designed for a single Mumbai head-office operator coordinating imports, inter-branch and cold-storage/warehouse transfers, Modern Trade PO/GRN/QC/Mix-count returns, General Trade / 2 No. market sales, and ripening/damage wastage.

---

### 2. Core Data Model & Business Math

#### A. Single Base Unit (`pcs`) & Count Range (`10`–`38` + `MIX`)

* **Internal Ledger Unit:** Every stock movement is converted to **Pieces (`pcs`)** so opening stock, receipts, transfers, dispatches, returns, sales, and wastage always reconcile.
* **Count Sizes:** Configurable master list seeded with `10` through `38` (e.g., `10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30, 32, 34, 36, 38`, plus support for any custom count size) and a special **`MIX`** bucket.
* **Piece Conversion Formulas (for any count $C$):**
* **4 kg Box:** $\text{pcs} = \text{boxes} \times C$
* **10 kg Crate:** $\text{pcs} = \text{crates} \times C \times 2.5$
* **Loose / Repacked / Mix (`MIX`):** Stored directly in `pcs` (with optional approximate kg and notes).


* **Alternate Unit Readouts:** Displays `pcs` alongside equivalent `4kg Boxes` and `10kg Crates` across stock tables and reports.

#### B. Brand & Container Tracking

* **Brand Master:** Tracks brand names (e.g., `Macadore` or any import/supplier brand) and aggregates how many containers/shipments each brand has received, total incoming volume, and remaining stock.
* **Container / Shipment ID:** Unique identifier per incoming shipment/container (with duplicate-ID protection/warning) so multiple shipments from the same brand remain separated across branches, storage locations, and downstream transactions.

#### C. Multi-Branch & Storage / Cold Storage Hierarchy

* **Location Granularity:** Every stock balance and movement is tied to:
`[Brand] + [Container ID] + [Branch (e.g., Mumbai, Delhi, Bangalore, Hyderabad)] + [Storage Location (Cold Storage / Warehouse inside that branch)] + [Count Code (10..38 or MIX)] + [Pack Type]`
* **Transfers:** Move stock between branches or between cold storage/warehouse locations inside a branch while preserving `brand`, `container_id`, and `count_code` (or `MIX`).

#### D. Modern Trade PO, QC Loss, & `MIX` Return Loop

1. **PO Dispatch:** Deducts dispatched pieces by `count_code` from a specific `Brand + Container + Branch + Storage Location` into an active MT PO / in-transit tracking state.
2. **GRN Reconciliation:** When receiving is confirmed:
* **Accepted (`received_pcs`):** Finalized as delivered against the PO.
* **QC Tested (`qc_loss_pcs`):** Deducted permanently as QC loss so stock tallies.
* **Returned (`returned_pcs`):** Because pieces packed into plastic containers/punnets lose count distinction once mixed/unlabelled, returned pieces are automatically booked back into the **same Container ID, Branch, and Storage Location** under **`count_code = "MIX"`** (`pack_type = REPACK_MIX`).


3. **`MIX` Disposition:** `MIX` stock can be allocated to mixed-count POs, sold into the **2 No. (discount/secondary) market** before over-ripening, or written off as wastage.

#### E. Smart Sales & Wastage Entry

* **Party-to-Branch Auto-Detection:** Selecting a `Party Name` automatically fills their branch from the Party Master or most recent sales history (with manual override allowed).
* **Filtered Container Dropdown:** Once the branch (and optional storage location) is selected, the Container ID dropdown shows **only** containers with available stock (`> 0 pcs`) in that branch—displaying available `pcs` and count details.
* **Sales Channels & Units:** Supports General Trade in `4kg Boxes` or `10kg Crates` (plus rare `Loose Kg` sales), Modern Trade sales, and `2 No.` market sales.
* **Wastage Entry:** Dedicated write-off log (`Ripening`, `Damaged/Spoiled`, `Transit`, `QC`) deducting `pcs` from the exact container, branch, storage location, and count/MIX bucket.

---

### 3. Suggested Project Folder Structure & SQLite Tables

```text
avocado-stock-manager/
├── electron/
│   ├── main.ts
│   ├── preload.ts
│   └── db/
│       ├── database.ts
│       ├── schema.sql
│       └── backup.ts
├── src/
│   ├── types/
│   │   └── inventory.ts
│   ├── services/
│   │   ├── conversions.ts
│   │   ├── ledgerService.ts
│   │   └── excelExport.ts
│   ├── components/
│   │   ├── DashboardSummary.tsx
│   │   ├── ImportContainerForm.tsx
│   │   ├── TransferForm.tsx
│   │   ├── ModernTradeGrnForm.tsx
│   │   ├── SalesWastageForm.tsx
│   │   └── MastersAndBackups.tsx
│   └── App.tsx
└── package.json

```

**Core SQLite Tables:**

* `brands` (`id`, `name`, `created_at`)
* `branches` (`id`, `name`, `code`)
* `storage_locations` (`id`, `branch_id`, `name`, `type` — e.g., `COLD_STORAGE`, `WAREHOUSE`)
* `count_sizes` (`code` — e.g., `10`..`38`, `MIX`, `is_mix`, `sort_order`)
* `parties` (`id`, `name`, `channel` — `MT`, `GT`, `TWO_NO`, `default_branch_id`, `last_branch_id`)
* `containers` (`id`, `container_code` UNIQUE, `brand_id`, `arrival_date`, `notes`)
* `mt_purchase_orders` (`id`, `po_number`, `party_id`, `container_id`, `branch_id`, `storage_location_id`, `count_code`, `dispatched_pcs`, `received_pcs`, `qc_loss_pcs`, `returned_pcs`, `status`, `created_at`)
* `stock_movements` (`id`, `movement_type` — `IMPORT`, `TRANSFER`, `MT_DISPATCH`, `MT_GRN_QC`, `MT_GRN_RETURN_MIX`, `SALE`, `WASTAGE`, `container_id`, `from_branch_id`, `from_storage_id`, `to_branch_id`, `to_storage_id`, `party_id`, `po_id`, `count_code`, `pack_type`, `pack_qty`, `loose_kg`, `delta_pcs`, `reason`, `movement_date`, `created_at`)

---

### 4. Phased Build Plan in VS Code

1. **Phase 1 — Database & Conversion Engine:** Initialize the Electron + React + TypeScript project, create `schema.sql` with automatic backups, and build `conversions.ts` (`4kg Box`, `10kg Crate`, `10`–`38` counts, `MIX`, and alternate unit helpers).
2. **Phase 2 — Import, Transfer & Wastage:** Build `ImportContainerForm.tsx`, `TransferForm.tsx`, and `SalesWastageForm.tsx` with party-to-branch auto-detection and branch-filtered container dropdowns.
3. **Phase 3 — Modern Trade PO & `MIX` Return Loop:** Build `ModernTradeGrnForm.tsx` so dispatches reconcile into received `pcs`, `QC` loss, and `MIX` returns tied to the original container, branch, and storage location.
4. **Phase 4 — Filterable Summary Dashboard & Excel Export:** Build `DashboardSummary.tsx` with multi-facet filtering (Brand, Container ID, Party, Branch, Storage Location, Count Code, Date Range) and `.xlsx` export, followed by packaging a Windows `.exe`.

---

### 5. Complete Copy-Paste Prompt for VS Code (Gemini)

```text
Build a Windows desktop stock management application ("Avocado Stock Manager") using Electron, React, TypeScript, Tailwind CSS, and SQLite (better-sqlite3) for a single head-office operator in Mumbai managing imported avocados across multiple Indian branches and cold storage/warehouse locations.

Core domain & business rules:
1. Base accounting unit is always pieces (pcs). Supported count sizes span 10 to 38 (seeded as 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30, 32, 34, 36, 38, plus configurable/extensible for any custom count), plus a special "MIX" count for unlabelled Modern Trade returns.
2. Conversions to pieces for any count C:
   - 4kg Box (BOX_4KG): pcs = boxes * C
   - 10kg Crate (CRATE_10KG): pcs = crates * C * 2.5
   - Loose / Mix / Repacked (LOOSE_KG / REPACK_MIX): stored directly in pcs (with optional kg and notes).
   - Provide helper functions to display equivalent 4kg Boxes and 10kg Crates alongside pieces.
3. Brand & Container tracking:
   - Maintain a Brand master and attach a Brand to every import/container receipt so reports show how many containers/shipments each brand has received, total incoming stock, and current balance.
   - Require a unique Container ID / Number per shipment (with a clear warning on duplicates) so multiple shipments from the same brand remain distinct and traceable.
4. Multi-branch & storage/cold storage tracking:
   - Every stock balance and movement tracks: brand_id, container_id, branch_id, storage_location_id (cold storage or warehouse inside that branch), count_code (10..38 or MIX), pack_type, and quantity_pcs.
   - Support transfers between branches and between cold storage/warehouse locations inside a branch while keeping brand, container_id, and count_code intact.
5. Modern Trade PO, QC loss, and MIX return workflow:
   - Dispatch pieces by count_code from a specific container, branch, and storage location against a Modern Trade PO.
   - Reconcile GRN with received_pcs, qc_loss_pcs (written off permanently as QC loss), and returned_pcs (automatically added back to the same container_id, branch_id, and storage_location_id under count_code = "MIX" as unlabelled/mixed return stock).
   - Allow MIX stock to be allocated to mixed POs, sold in the "2 No." discount market, or written off as wastage.
6. Sales & Wastage entry:
   - Selecting a Party auto-detects the Branch from the party's default or most recent sales history (with manual override allowed).
   - Container dropdown filters to ONLY containers with available stock (> 0 pcs) in that branch (and selected storage location), showing available pcs and count breakdown.
   - Support General Trade sales in boxes/crates (plus rare loose kg sales), Modern Trade sales, "2 No." market sales, and Wastage/Ripening write-offs with a wastage reason.
7. Summary & Filter View + Excel Export:
   - Filter stock and movements by Brand, Container ID, Party, Branch, Storage Location, Count Code, Channel, and Date Range.
   - Export filtered views to .xlsx using SheetJS (xlsx) and include automatic local SQLite backups before major changes.

Start by creating the project folder structure, SQLite schema (schema.sql), TypeScript types, and the piece-conversion & ledger calculation service.

```