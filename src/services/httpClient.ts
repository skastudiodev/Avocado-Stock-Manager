// ============================================================================
// HTTP API client — mirrors the old window.api IPC interface so components
// barely need to change. Uses fetch with JWT auth, reads server URL from config.
// ============================================================================

import { getServerUrl, getToken, setToken, clearToken } from './authStore';
import type { PartyImportResult, PartyImportRow } from '../types/api';

type RequestInitEx = RequestInit & { params?: Record<string, string | number | boolean | null | undefined> };

class HttpClient {
  private baseUrl = '';

  async init() {
    const url = await getServerUrl();
    if (!url) throw new Error('Server URL not configured');
    this.baseUrl = url;
  }

  private async request<T>(path: string, init: RequestInitEx = {}): Promise<T> {
    if (!this.baseUrl) await this.init();

    const { params, headers, ...rest } = init;
    const url = new URL(`${this.baseUrl}${path}`);
    if (params) {
      Object.entries(params).forEach(([k, v]) => {
        if (v !== null && v !== undefined && v !== '') url.searchParams.set(k, String(v));
      });
    }

    const token = await getToken();
    const res = await fetch(url.toString(), {
      ...rest,
      headers: {
        ...(rest.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
    });

    // If 401, clear token and throw
    if (res.status === 401) {
      clearToken();
      throw new Error('Session expired. Please log in again.');
    }

    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(err.error || `HTTP ${res.status}`);
    }
    return res.json();
  }

  private async requestBlob(path: string): Promise<Blob> {
    if (!this.baseUrl) await this.init();

    const token = await getToken();
    const res = await fetch(`${this.baseUrl}${path}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });

    if (res.status === 401) {
      clearToken();
      throw new Error('Session expired. Please log in again.');
    }

    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(err.error || `HTTP ${res.status}`);
    }
    return res.blob();
  }

  // ---- Auth ----
  login(username: string, password: string) {
    return this.request<{ ok: true; data: { token: string; user: any } }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    });
  }

  me() {
    return this.request<{ ok: true; data: any }>('/api/auth/me');
  }

  changePassword(oldPassword: string, newPassword: string) {
    return this.request<{ ok: true; data: { message: string } }>('/api/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({ oldPassword, newPassword }),
    });
  }

  // ---- Masters ----
  brands = {
    list: () => this.request<{ ok: true; data: any[] }>('/api/masters/brands'),
    upsert: (input: any) => this.request<{ ok: true; data: any }>('/api/masters/brands', { method: 'POST', body: JSON.stringify(input) }),
    remove: (id: number) => this.request<{ ok: true }>(`/api/masters/brands/${id}`, { method: 'DELETE' }),
  };

  branches = {
    list: () => this.request<{ ok: true; data: any[] }>('/api/masters/branches'),
    upsert: (input: any) => this.request<{ ok: true; data: any }>('/api/masters/branches', { method: 'POST', body: JSON.stringify(input) }),
    remove: (id: number) => this.request<{ ok: true }>(`/api/masters/branches/${id}`, { method: 'DELETE' }),
  };

  storage = {
    list: (branchId: number | null) => this.request<{ ok: true; data: any[] }>('/api/masters/storage', { params: { branchId } }),
    upsert: (input: any) => this.request<{ ok: true; data: any }>('/api/masters/storage', { method: 'POST', body: JSON.stringify(input) }),
    remove: (id: number) => this.request<{ ok: true }>(`/api/masters/storage/${id}`, { method: 'DELETE' }),
  };

  parties = {
    list: () => this.request<{ ok: true; data: any[] }>('/api/masters/parties'),
    upsert: (input: any) => this.request<{ ok: true; data: any }>('/api/masters/parties', { method: 'POST', body: JSON.stringify(input) }),
    import: (parties: PartyImportRow[]) =>
      this.request<{ ok: true; data: PartyImportResult }>(
        '/api/masters/parties/import',
        { method: 'POST', body: JSON.stringify({ parties }) },
      ),
    remove: (id: number) => this.request<{ ok: true }>(`/api/masters/parties/${id}`, { method: 'DELETE' }),
    branchHint: (partyId: number) => this.request<{ ok: true; data: any }>(`/api/masters/parties/${partyId}/branch-hint`),
    branches: (partyId: number) => this.request<{ ok: true; data: number[] }>(`/api/masters/parties/${partyId}/branches`),
    gtTwoNo: () => this.request<{ ok: true; data: any[] }>('/api/masters/parties/gt-two-no'),
  };

  counts = {
    list: () => this.request<{ ok: true; data: any[] }>('/api/masters/counts'),
    add: (code: string) => this.request<{ ok: true; data: any }>('/api/masters/counts', { method: 'POST', body: JSON.stringify({ code }) }),
    remove: (code: string) => this.request<{ ok: true }>(`/api/masters/counts/${code}`, { method: 'DELETE' }),
  };

  containers = {
    list: () => this.request<{ ok: true; data: any[] }>('/api/masters/containers'),
    codeStatus: (code: string) => this.request<{ ok: true; data: any }>('/api/masters/containers/code-status', { params: { code } }),
  };

  // ---- Import ----
  import = (input: any) => this.request<{ ok: true; data: any }>('/api/import', { method: 'POST', body: JSON.stringify(input) });
  importReceipts = {
    list: (filters: { search?: string; limit?: number } = {}) =>
      this.request<{ ok: true; data: any[] }>('/api/import/receipts', { params: filters }),
    detail: (id: string) => this.request<{ ok: true; data: any }>(`/api/import/receipts/${encodeURIComponent(id)}`),
    update: (id: string, input: any) => this.request<{ ok: true; data: any }>(`/api/import/receipts/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(input) }),
    delete: (id: string) => this.request<{ ok: true; data: any }>(`/api/import/receipts/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  };

  // ---- Transfer ----
  transfer = {
    record: (input: any) => this.request<{ ok: true; data: any }>('/api/transfer', { method: 'POST', body: JSON.stringify(input) }),
    bulk: (input: any) => this.request<{ ok: true; data: any }>('/api/transfer/bulk', { method: 'POST', body: JSON.stringify(input) }),
    history: () => this.request<{ ok: true; data: any[] }>('/api/transfer/history'),
    // Transfer notes
    createNote: (input: any) => this.request<{ ok: true; data: any }>('/api/transfer/note', { method: 'POST', body: JSON.stringify(input) }),
    confirmNote: (input: any) => this.request<{ ok: true; data: any }>(`/api/transfer/note/${input.note_id}/confirm`, { method: 'POST', body: JSON.stringify(input) }),
    completeNote: (note_id: number, received_by_name?: string | null, movement_date?: string) => this.request<{ ok: true; data: any }>(`/api/transfer/note/${note_id}/complete`, { method: 'POST', body: JSON.stringify({ received_by_name: received_by_name ?? null, movement_date }) }),
    resolveHold: (note_id: number, input: any) => this.request<{ ok: true; data: any }>(`/api/transfer/note/${note_id}/resolve-hold`, { method: 'POST', body: JSON.stringify(input) }),
    updateNote: (note_id: number, input: any) => this.request<{ ok: true; data: any }>(`/api/transfer/note/${note_id}`, { method: 'PATCH', body: JSON.stringify(input) }),
    cancelNote: (note_id: number, reason?: string | null) => this.request<{ ok: true; data: any }>(`/api/transfer/note/${note_id}${reason ? `?reason=${encodeURIComponent(reason)}` : ''}`, { method: 'DELETE' }),
    listNotes: (filters: any = {}) => this.request<{ ok: true; data: any[] }>('/api/transfer/notes', { params: filters }),
    notesSummary: () => this.request<{ ok: true; data: any }>('/api/transfer/notes/summary'),
    getNote: (note_id: number) => this.request<{ ok: true; data: any }>(`/api/transfer/note/${note_id}`),
    deletePhoto: (photo_id: number) => this.request<{ ok: true }>(`/api/transfer/note/photo/${photo_id}`, { method: 'DELETE' }),
    uploadPhoto: (note_id: number, formData: FormData) => this.request<{ ok: true; data: any }>(`/api/transfer/note/${note_id}/photo`, {
      method: 'POST',
      body: formData,
    }),
    getPhoto: async (note_id: number, filename: string) =>
      URL.createObjectURL(await httpClient.requestBlob(
        `/api/transfer/note/${note_id}/photo/${encodeURIComponent(filename)}`,
      )),
  };

  // ---- PO ----
  po = {
    dispatch: (input: any) => this.request<{ ok: true; data: any }>('/api/po/dispatch', { method: 'POST', body: JSON.stringify(input) }),
    receipt: (input: any) => this.request<{ ok: true; data: any }>('/api/po/receipt', { method: 'POST', body: JSON.stringify(input) }),
    receiving: (input: any) => this.request<{ ok: true; data: any }>('/api/po/receiving', { method: 'POST', body: JSON.stringify(input) }),
    grn: (input: any) => this.request<{ ok: true; data: any }>('/api/po/grn', { method: 'POST', body: JSON.stringify(input) }),
    resolveGrnDifference: (poId: number, input: any) => this.request<{ ok: true; data: any }>(`/api/po/${poId}/grn/difference`, { method: 'POST', body: JSON.stringify(input) }),
    list: (filters: any = {}) => this.request<{ ok: true; data: any[] }>('/api/po/list', { params: filters }),
    lines: (poId: number) => this.request<{ ok: true; data: any[] }>(`/api/po/${poId}/lines`),
    update: (poId: number, input: any) => this.request<{ ok: true; data: any }>(`/api/po/${poId}`, { method: 'PATCH', body: JSON.stringify(input) }),
    updateReceiving: (poId: number, input: any) => this.request<{ ok: true; data: any }>(`/api/po/${poId}/receiving`, { method: 'PATCH', body: JSON.stringify(input) }),
    deleteReceiving: (poId: number) => this.request<{ ok: true; data: any }>(`/api/po/${poId}/receiving`, { method: 'DELETE' }),
    updateReceipt: (poId: number, input: any) => this.request<{ ok: true; data: any }>(`/api/po/${poId}/receipt`, { method: 'PATCH', body: JSON.stringify(input) }),
    deleteReceipt: (poId: number) => this.request<{ ok: true; data: any }>(`/api/po/${poId}/receipt`, { method: 'DELETE' }),
    delete: (poId: number) => this.request<{ ok: true; data: any }>(`/api/po/${poId}`, { method: 'DELETE' }),
  };

  // ---- Sales (multi-line) ----
  sales = {
    create: (input: any) => this.request<{ ok: true; data: any }>('/api/sales', { method: 'POST', body: JSON.stringify(input) }),
    legacy: (input: any) => this.request<{ ok: true; data: any }>('/api/sales/legacy', { method: 'POST', body: JSON.stringify(input) }),
    list: (filters: { search?: string; limit?: number; party_id?: number; branch_id?: number; date_from?: string; date_to?: string } = {}) =>
      this.request<{ ok: true; data: any[] }>('/api/sales', { params: filters }),
    detail: (id: string) => this.request<{ ok: true; data: any }>(`/api/sales/${encodeURIComponent(id)}`),
    update: (id: string, input: any) => this.request<{ ok: true; data: any }>(`/api/sales/${id}`, { method: 'PATCH', body: JSON.stringify(input) }),
    delete: (id: string) => this.request<{ ok: true; data: any }>(`/api/sales/${id}`, { method: 'DELETE' }),
  };

  // ---- Wastage (multi-line) ----
  wastage = {
    create: (input: any) => this.request<{ ok: true; data: any }>('/api/wastage', { method: 'POST', body: JSON.stringify(input) }),
    legacy: (input: any) => this.request<{ ok: true; data: any }>('/api/wastage/legacy', { method: 'POST', body: JSON.stringify(input) }),
    list: (filters: any = {}) => this.request<{ ok: true; data: any[] }>('/api/wastage', { params: filters }),
    detail: (id: string) => this.request<{ ok: true; data: any }>(`/api/wastage/${encodeURIComponent(id)}`),
    update: (id: string, input: any) => this.request<{ ok: true; data: any }>(`/api/wastage/${id}`, { method: 'PATCH', body: JSON.stringify(input) }),
    delete: (id: string) => this.request<{ ok: true; data: any }>(`/api/wastage/${id}`, { method: 'DELETE' }),
  };

  // ---- Stock ----
  stock = {
    inventory: (filters: any = {}) => this.request<{ ok: true; data: any[] }>('/api/stock/inventory', { params: filters }),
    availableContainers: (branchId: number, storageId: number | null) =>
      this.request<{ ok: true; data: any[] }>('/api/stock/available-containers', { params: { branchId, storageId } }),
    containerLines: (containerId: number, branchId: number, storageId: number | null) =>
      this.request<{ ok: true; data: any[] }>('/api/stock/container-lines', { params: { containerId, branchId, storageId } }),
    mixConvert: (input: any) => this.request<{ ok: true; data: any }>('/api/stock/mix-convert', { method: 'POST', body: JSON.stringify(input) }),
  };

  // ---- Dashboard ----
  dashboard = {
    get: (filters: any = {}) => this.request<{ ok: true; data: any }>('/api/dashboard', { params: filters }),
  };

  // ---- Movements ----
  movements = {
    list: (filters: any = {}) => this.request<{ ok: true; data: any[] }>('/api/movements', { params: filters }),
  };

  // ---- Backups ----
  backups = {
    create: (tag: string) => this.request<{ ok: true; data: any }>('/api/backups', { method: 'POST', body: JSON.stringify({ tag }) }),
    list: () => this.request<{ ok: true; data: any[] }>('/api/backups'),
  };

  // ---- Reconcile ----
  reconcile = {
    run: () => this.request<{ ok: true; data: any }>('/api/reconcile'),
  };

  // ---- Users (Admin) ----
  users = {
    list: () => this.request<{ ok: true; data: any[] }>('/api/users'),
    create: (input: any) => this.request<{ ok: true; data: any }>('/api/users', { method: 'POST', body: JSON.stringify(input) }),
    update: (id: number, input: any) => this.request<{ ok: true; data: any }>(`/api/users/${id}`, { method: 'PATCH', body: JSON.stringify(input) }),
    delete: (id: number) => this.request<{ ok: true; data: any }>(`/api/users/${id}`, { method: 'DELETE' }),
    hardDelete: (id: number) => this.request<{ ok: true; data: any }>(`/api/users/${id}/hard`, { method: 'DELETE' }),
  };
}

export const httpClient = new HttpClient();

// ============================================================================
// Backward-compatible window.api shape — every method resolves to
// { ok: true, data } | { ok: false, error } (never rejects), matching the
// old IPC IpcResult<T> envelope so existing component code keeps working.
// ============================================================================

interface IpcResult<T = unknown> {
  ok: boolean
  data?: T
  error?: string
}

function apiCall<T>(p: Promise<{ ok: true; data: T }>): Promise<IpcResult<T>> {
  return p
    .then((r) => ({ ok: true, data: r.data }))
    .catch((e) => ({ ok: false, error: e instanceof Error ? e.message : String(e) }))
}

function apiCallNoData(p: Promise<unknown>): Promise<IpcResult> {
  return p
    .then(() => ({ ok: true }))
    .catch((e) => ({ ok: false, error: e instanceof Error ? e.message : String(e) }))
}

export const legacyApi: any = {
  brands: {
    list: () => apiCall(httpClient.brands.list()),
    upsert: (input: any) => apiCall(httpClient.brands.upsert(input)),
    remove: (id: number) => apiCallNoData(httpClient.brands.remove(id)),
  },
  branches: {
    list: () => apiCall(httpClient.branches.list()),
    upsert: (input: any) => apiCall(httpClient.branches.upsert(input)),
    remove: (id: number) => apiCallNoData(httpClient.branches.remove(id)),
  },
  storage: {
    list: (branchId: number | null) => apiCall(httpClient.storage.list(branchId)),
    upsert: (input: any) => apiCall(httpClient.storage.upsert(input)),
    remove: (id: number) => apiCallNoData(httpClient.storage.remove(id)),
  },
  parties: {
    list: () => apiCall(httpClient.parties.list()),
    upsert: (input: any) => apiCall(httpClient.parties.upsert(input)),
    import: (parties: PartyImportRow[]) =>
      apiCall(httpClient.parties.import(parties)),
    remove: (id: number) => apiCallNoData(httpClient.parties.remove(id)),
    branchHint: (partyId: number) => apiCall(httpClient.parties.branchHint(partyId)),
    branches: (partyId: number) => apiCall(httpClient.parties.branches(partyId)),
  },
  counts: {
    list: () => apiCall(httpClient.counts.list()),
    add: (code: string) => apiCall(httpClient.counts.add(code)),
    remove: (code: string) => apiCallNoData(httpClient.counts.remove(code)),
  },
  containers: {
    list: () => apiCall(httpClient.containers.list()),
    codeStatus: (code: string) => apiCall(httpClient.containers.codeStatus(code)),
  },
  stock: {
    import: (input: any) => apiCall(httpClient.import(input)),
    transfer: (input: any) => apiCall(httpClient.transfer.record(input)),
    bulkTransfer: (input: any) => apiCall(httpClient.transfer.bulk(input)),
    transferHistory: () => apiCall(httpClient.transfer.history()),
    // Transfer notes
    createTransferNote: (input: any) => apiCall(httpClient.transfer.createNote(input)),
    confirmTransferNote: (input: any) => apiCall(httpClient.transfer.confirmNote(input)),
    completeTransferNote: (note_id: number, received_by_name?: string | null) => apiCall(httpClient.transfer.completeNote(note_id, received_by_name)),
    resolveTransferHold: (note_id: number, input: any) => apiCall(httpClient.transfer.resolveHold(note_id, input)),
    updateTransferNote: (note_id: number, input: any) => apiCall(httpClient.transfer.updateNote(note_id, input)),
    cancelTransferNote: (note_id: number, reason?: string | null) => apiCall(httpClient.transfer.cancelNote(note_id, reason)),
    listTransferNotes: (filters: any = {}) => apiCall(httpClient.transfer.listNotes(filters)),
    transferHoldSummary: () => apiCall(httpClient.transfer.notesSummary()),
    getTransferNote: (note_id: number) => apiCall(httpClient.transfer.getNote(note_id)),
    uploadTransferNotePhoto: (params: any) => {
      const { note_id, filename, content_type, size_bytes, base64 } = params;
      // Convert base64 to blob for multipart upload
      const byteChars = atob(base64);
      const byteArrays = [];
      for (let offset = 0; offset < byteChars.length; offset += 512) {
        const slice = byteChars.slice(offset, offset + 512);
        const byteNumbers = new Array(slice.length);
        for (let i = 0; i < slice.length; i++) byteNumbers[i] = slice.charCodeAt(i);
        byteArrays.push(new Uint8Array(byteNumbers));
      }
      const blob = new Blob(byteArrays, { type: content_type });
      const formData = new FormData();
      formData.append('photo', blob, filename);
      return apiCall(httpClient.transfer.uploadPhoto(note_id, formData));
    },
    getPhoto: (note_id: number, filename: string) => httpClient.transfer.getPhoto(note_id, filename),
    deleteTransferNotePhoto: (photo_id: number) => apiCallNoData(httpClient.transfer.deletePhoto(photo_id)),
    sale: (input: any) => apiCall(httpClient.sales.legacy(input)),
    wastage: (input: any) => apiCall(httpClient.wastage.legacy(input)),
    inventory: (filters: any = {}) => apiCall(httpClient.stock.inventory(filters)),
    availableContainers: (branchId: number, storageId: number | null) =>
      apiCall(httpClient.stock.availableContainers(branchId, storageId)),
    containerLines: (containerId: number, branchId: number, storageId: number | null) =>
      apiCall(httpClient.stock.containerLines(containerId, branchId, storageId)),
  },
  po: {
    dispatch: (input: any) => apiCall(httpClient.po.dispatch(input)),
    receipt: (input: any) => apiCall(httpClient.po.receipt(input)),
    receiving: (input: any) => apiCall(httpClient.po.receiving(input)),
    grn: (input: any) => apiCall(httpClient.po.grn(input)),
    resolveGrnDifference: (poId: number, input: any) => apiCall(httpClient.po.resolveGrnDifference(poId, input)),
    list: (filters: any = {}) => apiCall(httpClient.po.list(filters)),
    lines: (poId: number) => apiCall(httpClient.po.lines(poId)),
    update: (poId: number, input: any) => apiCall(httpClient.po.update(poId, input)),
    updateReceiving: (poId: number, input: any) => apiCall(httpClient.po.updateReceiving(poId, input)),
    deleteReceiving: (poId: number) => apiCallNoData(httpClient.po.deleteReceiving(poId)),
    delete: (poId: number) => apiCall(httpClient.po.delete(poId)),
  },
  movements: {
    list: (filters: any = {}) => apiCall(httpClient.movements.list(filters)),
  },
  dashboard: {
    get: (filters: any = {}) => apiCall(httpClient.dashboard.get(filters)),
  },
  backups: {
    create: (tag: string) => apiCall(httpClient.backups.create(tag)),
    list: () => apiCall(httpClient.backups.list()),
  },
  app: {
    info: () => Promise.resolve({ ok: true, data: { db_path: 'server' } }),
  },
  reconcile: {
    run: () => apiCall(httpClient.reconcile.run()),
  },
};
