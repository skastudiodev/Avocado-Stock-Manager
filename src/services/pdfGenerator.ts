// ============================================================================
// Transfer Note PDF Generator — generates a clean, printable transfer note
// for stock transfers with line items formatted in transfer units (boxes or
// crates, never raw pcs for pack items), transport details, and a receiver
// acknowledgment block (signature, received quantity, short/damage remarks).
//
// The same document is re-printed after receipt so the operator can attach the
// signed copy: when the note has been confirmed, the received / short columns
// are filled in instead of left blank.
//
// Uses a hidden iframe in-page printing and HTML download without triggering
// external browser handlers.
// ============================================================================

import type { TransferNote, TransferNoteLine } from '../types/api'
import { fmtPcs, parseCount } from './conversions'

export interface TransferNotePDFData extends TransferNote {
  lines: TransferNoteLine[]
  from_branch_name?: string
  from_storage_name?: string
  to_branch_name?: string
  to_storage_name?: string
}

/** Formats line quantity in its actual transfer unit (Boxes / Crates / Pcs). */
function formatLineUnitQty(sentPcs: number, receivedPcs: number | null, line: Pick<TransferNoteLine, 'count_code' | 'pack_type'>): {
  qtyFormatted: string
  unitLabel: string
  pcsTotal: string
} {
  const countNum = parseCount(line.count_code)

  if (line.pack_type === 'BOX_4KG') {
    const boxes = countNum ? Math.round(sentPcs / countNum) : Math.round(sentPcs / 17)
    return {
      qtyFormatted: `${boxes} Box${boxes === 1 ? '' : 'es'}`,
      unitLabel: '4kg Box',
      pcsTotal: `(${fmtPcs(sentPcs)} pcs)`,
    }
  }

  if (line.pack_type === 'CRATE_10KG') {
    const per = countNum ? countNum * 2.5 : 42.5
    const crates = Math.round(sentPcs / per)
    return {
      qtyFormatted: `${crates} Crate${crates === 1 ? '' : 's'}`,
      unitLabel: '10kg Crate',
      pcsTotal: `(${fmtPcs(sentPcs)} pcs)`,
    }
  }

  // LOOSE_KG or REPACK_MIX — transferred directly in pcs
  return {
    qtyFormatted: `${fmtPcs(sentPcs)} Pcs`,
    unitLabel: 'Loose Pcs',
    pcsTotal: '',
  }
}

const STATUS_LABEL: Record<string, string> = {
  IN_TRANSIT: 'IN TRANSIT',
  ON_HOLD: 'RECEIVED — DIFFERENCE ON HOLD',
  COMPLETED: 'COMPLETED',
  CLOSED: 'CLOSED — DIFFERENCE SETTLED',
  CANCELLED: 'CANCELLED',
}

const DISPOSITION_LABEL: Record<string, string> = {
  RETURNED_TO_ORIGIN: 'Returned to origin',
  DAMAGE_IN_TRANSIT: 'Damaged in transit',
}

/** Builds a printable HTML document for the Transfer Note. */
export function generateTransferNoteHTML(note: TransferNotePDFData): string {
  const confirmed = note.received_at != null && note.status !== 'IN_TRANSIT'

  const linesHtml = note.lines
    .map((l, i) => {
      const sent = formatLineUnitQty(l.sent_pcs, null, l)
      const received = confirmed
        ? formatLineUnitQty(l.received_pcs ?? 0, l.received_pcs ?? 0, l)
        : { qtyFormatted: '[ &nbsp; &nbsp; &nbsp; &nbsp; ]', unitLabel: '', pcsTotal: '' }

      const shortQty = l.sent_pcs - (l.received_pcs ?? 0)
      const settled = (l.returned_pcs ?? 0) + (l.damaged_pcs ?? 0)
      const shortCell = confirmed
        ? shortQty <= 0
          ? `<b style="color:#15803d">OK ✓</b>`
          : `<span style="color:#b45309;font-weight:700">${fmtPcs(shortQty)} pcs short</span><br><span style="font-size:10px;font-weight:600;color:#475569">${
            (l.returned_pcs ?? 0) > 0 ? `${fmtPcs(l.returned_pcs)} pcs returned` : ''
          }${(l.returned_pcs ?? 0) > 0 && (l.damaged_pcs ?? 0) > 0 ? ' · ' : ''}${
            (l.damaged_pcs ?? 0) > 0 ? `${fmtPcs(l.damaged_pcs)} pcs damaged` : ''
          }${settled < shortQty ? `<br><b>${fmtPcs(shortQty - settled)} pcs ON HOLD</b>` : ''}`
        : `<span style="color:#94a3b8">[ &nbsp; ]</span>`

      return `
        <tr>
          <td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0; font-size: 13px; font-weight: 500;">${i + 1}</td>
          <td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0; font-size: 13px; font-weight: 600;">${l.brand_name ?? '—'}</td>
          <td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0; font-size: 12px; font-family: monospace;">${l.container_code ?? '—'}</td>
          <td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0; font-size: 13px; font-weight: 600;">${l.count_code}</td>
          <td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0; font-size: 13px;">${sent.unitLabel}</td>
          <td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0; font-size: 14px; font-weight: 700; text-align: right;">${sent.qtyFormatted} <span style="font-size: 11px; font-weight: normal; color: #64748b;">${sent.pcsTotal}</span></td>
          <td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0; font-size: 13px; text-align: center;">${received.qtyFormatted} <span style="font-size: 11px; font-weight: normal; color: #64748b;">${received.pcsTotal}</span></td>
          <td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0; font-size: 12px; text-align: center;">${shortCell}</td>
        </tr>
      `
    })
    .join('')

  const totalSent = note.lines.reduce((s, l) => s + l.sent_pcs, 0)
  const totalReceived = note.lines.reduce((s, l) => s + (l.received_pcs ?? 0), 0)
  const totalHold = note.lines.reduce((s, l) => s + (l.hold_pcs ?? 0), 0)
  const totalReturned = note.lines.reduce((s, l) => s + (l.returned_pcs ?? 0), 0)
  const totalDamaged = note.lines.reduce((s, l) => s + (l.damaged_pcs ?? 0), 0)

  return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Transfer Note - ${note.note_no}</title>
  <style>
    @media print {
      body { margin: 0; padding: 20px; font-family: 'Segoe UI', system-ui, sans-serif; color: #0f172a; }
      .no-print { display: none !important; }
    }
    body { font-family: 'Segoe UI', system-ui, sans-serif; color: #0f172a; padding: 30px; max-width: 840px; margin: 0 auto; background: #ffffff; }
    .header { border-bottom: 3px solid #2d6a26; padding-bottom: 16px; margin-bottom: 20px; display: flex; justify-content: space-between; align-items: flex-start; }
    .title { font-size: 22px; font-weight: 900; color: #2d6a26; letter-spacing: -0.5px; }
    .subtitle { font-size: 12px; color: #64748b; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; margin-top: 2px; }
    .status { display:inline-block; margin-top:6px; padding:3px 10px; border-radius:999px; font-size:11px; font-weight:800; letter-spacing:.4px; background:#e3f5dd; color:#2d6a26; }
    .status.hold { background:#fef3c7; color:#92400e; }
    .status.cancel { background:#fee2e2; color:#991b1b; }
    .meta-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 20px; background: #f8fafc; padding: 16px; border-radius: 8px; border: 1px solid #e2e8f0; margin-bottom: 20px; }
    .meta-item { font-size: 13px; }
    .meta-label { font-size: 11px; font-weight: 700; text-transform: uppercase; color: #64748b; margin-bottom: 3px; }
    .meta-value { font-weight: 600; color: #0f172a; }
    table { width: 100%; border-collapse: collapse; margin-bottom: 18px; }
    th { background: #e3f5dd; color: #2d6a26; text-align: left; padding: 10px 12px; font-size: 11px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.5px; border-bottom: 2px solid #9fd994; }
    tfoot td { padding: 9px 12px; font-size: 12px; font-weight: 800; border-top: 2px solid #cbd5e1; background:#f8fafc; }
    .ack-section { border: 2px dashed #cbd5e1; border-radius: 8px; padding: 18px; margin-top: 22px; background: #fafafa; }
    .ack-title { font-size: 13px; font-weight: 800; text-transform: uppercase; color: #475569; margin-bottom: 14px; letter-spacing: 0.5px; }
    .ack-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 26px; }
    .sig-line { border-bottom: 1.5px solid #64748b; height: 40px; margin-top: 8px; }
    .sig-filled { border:0; height:auto; padding-top:10px; font-size:13px; font-weight:700; color:#0f172a; }
    .checks { display:flex; gap:22px; margin-top:14px; font-size:12px; font-weight:600; color:#475569; }
    .box { display:inline-block; width:14px; height:14px; border:1.5px solid #64748b; border-radius:3px; vertical-align:middle; margin-right:6px; text-align:center; line-height:13px; }
    .notes-box { margin-top: 14px; font-size: 12px; color: #475569; background: #ffffff; border: 1px solid #e2e8f0; padding: 10px; border-radius: 6px; }
    .footer { margin-top: 32px; text-align: center; font-size: 11px; color: #94a3b8; border-top: 1px solid #e2e8f0; padding-top: 12px; }
  </style>
</head>
<body>
  <div class="header">
    <div>
      <div class="title">🥑 AVOCADO STOCK MANAGER</div>
      <div class="subtitle">Stock Transfer Note (Inter-Branch)</div>
      <div class="status ${note.status === 'ON_HOLD' ? 'hold' : note.status === 'CANCELLED' ? 'cancel' : ''}">
        ${STATUS_LABEL[note.status] ?? note.status}
      </div>
    </div>
    <div style="text-align: right;">
      <div style="font-size: 18px; font-weight: 800; font-family: monospace; color: #2d6a26;">${note.note_no}</div>
      <div style="font-size: 12px; color: #64748b;">Date: <b>${note.movement_date}</b></div>
      <div style="font-size: 11px; color: #94a3b8;">Issued: ${note.created_at}</div>
    </div>
  </div>

  <div class="meta-grid">
    <div class="meta-item">
      <div class="meta-label">From (Dispatch Location)</div>
      <div class="meta-value">${note.from_branch_name ?? 'Source Branch'}</div>
      <div style="font-size: 12px; color: #64748b;">${note.from_storage_name ?? ''}</div>
    </div>
    <div class="meta-item">
      <div class="meta-label">To (Destination Location)</div>
      <div class="meta-value">${note.to_branch_name ?? 'Destination Branch'}</div>
      <div style="font-size: 12px; color: #64748b;">${note.to_storage_name ?? ''}</div>
    </div>
    <div class="meta-item">
      <div class="meta-label">Vehicle Details</div>
      <div class="meta-value">${note.vehicle_no ? note.vehicle_no : '____________________'}</div>
    </div>
    <div class="meta-item">
      <div class="meta-label">Driver / Transporter</div>
      <div class="meta-value">${note.driver_name ? note.driver_name : '____________________'}</div>
    </div>
  </div>

  <table>
    <thead>
      <tr>
        <th style="width: 34px;">#</th>
        <th>Brand</th>
        <th>Container / Lot</th>
        <th>Count</th>
        <th>Pack Unit</th>
        <th style="text-align: right;">Dispatched</th>
        <th style="text-align: center; width: 130px;">Received Qty</th>
        <th style="text-align: center; width: 120px;">Short / Status</th>
      </tr>
    </thead>
    <tbody>
      ${linesHtml}
    </tbody>
    <tfoot>
      <tr>
        <td colspan="5">Total dispatched: <b>${fmtPcs(totalSent)} pcs</b></td>
        <td style="text-align:right;">${fmtPcs(totalSent)} pcs</td>
        <td style="text-align:center;">${confirmed ? `${fmtPcs(totalReceived)} pcs` : '—'}</td>
        <td style="text-align:center;">${confirmed ? (totalHold > 0 ? `<span style="color:#b45309">${fmtPcs(totalHold)} pcs on hold</span>` : '<span style="color:#15803d">No difference</span>') : '—'}</td>
      </tr>
    </tfoot>
  </table>

  ${note.notes ? `<div class="notes-box"><b>Dispatch notes:</b> ${note.notes}</div>` : ''}
  ${note.received_notes ? `<div class="notes-box"><b>Receiver remarks:</b> ${note.received_notes}</div>` : ''}
  ${note.cancel_reason ? `<div class="notes-box" style="border-color:#fecaca;color:#991b1b"><b>Cancel reason:</b> ${note.cancel_reason}</div>` : ''}

  <div class="ack-section">
    <div class="ack-title">Receiver Acknowledgment & Receipt Stamp</div>
    <div class="checks">
      <span><span class="box">${confirmed && note.all_ok === 1 ? '✓' : ''}</span>Received correctly — everything as per this note</span>
      <span><span class="box">${confirmed && note.all_ok !== 1 ? '✓' : ''}</span>Received with a difference (enter received qty against each line)</span>
    </div>
    <div class="ack-grid" style="margin-top:14px;">
      <div>
        <div style="font-size: 12px; font-weight: 600; color: #475569;">Received By (Full Name):</div>
        ${note.received_by_name
          ? `<div class="sig-line sig-filled">${note.received_by_name}</div>`
          : `<div class="sig-line"></div>`}
      </div>
      <div>
        <div style="font-size: 12px; font-weight: 600; color: #475569;">Receiver Signature & Date:</div>
        ${note.received_at
          ? `<div class="sig-line sig-filled">Signed ${note.received_at}</div>`
          : `<div class="sig-line"></div>`}
      </div>
    </div>
    <div style="margin-top: 14px; font-size: 11px; color: #64748b; text-align: center;">
      Verify every box / crate against this note, tick the box that applies, sign, and send back a clear photo of this copy.
      Anything short stays on hold until it is returned to the origin or written off as transit damage.
    </div>
  </div>

  <div class="footer">
    Transfer note ${note.note_no} • Generated via Avocado Stock Manager
  </div>
</body>
</html>
  `
}

/** Opens a printable Transfer Note using a hidden iframe (no window.open). */
export function downloadTransferNotePDF(note: TransferNotePDFData) {
  const html = generateTransferNoteHTML(note)

  // Create or reuse hidden iframe
  let iframe = document.getElementById('print-iframe') as HTMLIFrameElement
  if (!iframe) {
    iframe = document.createElement('iframe')
    iframe.id = 'print-iframe'
    iframe.style.position = 'fixed'
    iframe.style.right = '0'
    iframe.style.bottom = '0'
    iframe.style.width = '0'
    iframe.style.height = '0'
    iframe.style.border = '0'
    document.body.appendChild(iframe)
  }

  const doc = iframe.contentWindow?.document
  if (doc) {
    doc.open()
    doc.write(html)
    doc.close()
    setTimeout(() => {
      iframe.contentWindow?.focus()
      iframe.contentWindow?.print()
    }, 250)
  }
}

/** Download the transfer note as a standalone .html file (offline copy). */
export function saveTransferNoteHTML(note: TransferNotePDFData) {
  const html = generateTransferNoteHTML(note)
  const blob = new Blob([html], { type: 'text/html' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `${note.note_no}.html`
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 2000)
}
