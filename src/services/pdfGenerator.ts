// ============================================================================
// Transfer Note PDF Generator — generates a clean, printable PDF document
// for stock transfer notes with line items formatted in transfer units
// (boxes or crates, never raw pcs for pack items), transport details, and
// blank acknowledgment sections (receiver signature, received qty, remarks).
// Uses hidden iframe in-page printing and HTML file download without triggering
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
function formatLineUnitQty(line: TransferNoteLine): { qtyFormatted: string; unitLabel: string; pcsTotal: string } {
  const countNum = parseCount(line.count_code)

  if (line.pack_type === 'BOX_4KG') {
    const boxes = countNum ? Math.round(line.sent_pcs / countNum) : Math.round(line.sent_pcs / 17)
    return {
      qtyFormatted: `${boxes} Box${boxes === 1 ? '' : 'es'}`,
      unitLabel: '4kg Box',
      pcsTotal: `(${fmtPcs(line.sent_pcs)} pcs)`,
    }
  }

  if (line.pack_type === 'CRATE_10KG') {
    const per = countNum ? countNum * 2.5 : 42.5
    const crates = Math.round(line.sent_pcs / per)
    return {
      qtyFormatted: `${crates} Crate${crates === 1 ? '' : 's'}`,
      unitLabel: '10kg Crate',
      pcsTotal: `(${fmtPcs(line.sent_pcs)} pcs)`,
    }
  }

  // LOOSE_KG or REPACK_MIX — transferred directly in pcs
  return {
    qtyFormatted: `${fmtPcs(line.sent_pcs)} Pcs`,
    unitLabel: 'Loose Pcs',
    pcsTotal: '',
  }
}

/** Builds a printable HTML document for the Transfer Note. */
export function generateTransferNoteHTML(note: TransferNotePDFData): string {
  const linesHtml = note.lines
    .map((l, i) => {
      const u = formatLineUnitQty(l)
      return `
        <tr>
          <td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0; font-size: 13px; font-weight: 500;">${i + 1}</td>
          <td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0; font-size: 13px; font-weight: 600;">${l.brand_name ?? '—'}</td>
          <td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0; font-size: 12px; font-family: monospace;">${l.container_code ?? '—'}</td>
          <td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0; font-size: 13px; font-weight: 600;">${l.count_code}</td>
          <td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0; font-size: 13px;">${u.unitLabel}</td>
          <td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0; font-size: 14px; font-weight: 700; text-align: right;">${u.qtyFormatted} <span style="font-size: 11px; font-weight: normal; color: #64748b;">${u.pcsTotal}</span></td>
          <td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0; font-size: 13px; text-align: center; color: #94a3b8;">[ &nbsp; &nbsp; &nbsp; &nbsp; &nbsp; ]</td>
        </tr>
      `
    })
    .join('')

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
    body { font-family: 'Segoe UI', system-ui, sans-serif; color: #0f172a; padding: 30px; max-width: 800px; margin: 0 auto; background: #ffffff; }
    .header { border-bottom: 3px solid #2d6a26; padding-bottom: 16px; margin-bottom: 24px; display: flex; justify-content: space-between; align-items: flex-start; }
    .title { font-size: 22px; font-weight: 900; color: #2d6a26; letter-spacing: -0.5px; }
    .subtitle { font-size: 12px; color: #64748b; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; margin-top: 2px; }
    .meta-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 20px; background: #f8fafc; padding: 16px; border-radius: 8px; border: 1px solid #e2e8f0; margin-bottom: 24px; }
    .meta-item { font-size: 13px; }
    .meta-label { font-size: 11px; font-weight: 700; text-transform: uppercase; color: #64748b; margin-bottom: 3px; }
    .meta-value { font-weight: 600; color: #0f172a; }
    table { width: 100%; border-collapse: collapse; margin-bottom: 30px; }
    th { background: #e3f5dd; color: #2d6a26; text-align: left; padding: 10px 12px; font-size: 11px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.5px; border-bottom: 2px solid #9fd994; }
    .ack-section { border: 2px dashed #cbd5e1; border-radius: 8px; padding: 20px; margin-top: 30px; background: #fafafa; }
    .ack-title { font-size: 13px; font-weight: 800; text-transform: uppercase; color: #475569; margin-bottom: 16px; letter-spacing: 0.5px; }
    .ack-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 30px; }
    .sig-line { border-bottom: 1.5px solid #64748b; height: 40px; margin-top: 10px; }
    .notes-box { margin-top: 16px; font-size: 12px; color: #475569; background: #ffffff; border: 1px solid #e2e8f0; padding: 10px; border-radius: 6px; }
    .footer { margin-top: 40px; text-align: center; font-size: 11px; color: #94a3b8; border-top: 1px solid #e2e8f0; padding-top: 12px; }
  </style>
</head>
<body>
  <div class="header">
    <div>
      <div class="title">🥑 AVOCADO STOCK MANAGER</div>
      <div class="subtitle">STOCK TRANSFER NOTE (INTER-BRANCH)</div>
    </div>
    <div style="text-align: right;">
      <div style="font-size: 18px; font-weight: 800; font-family: monospace; color: #2d6a26;">${note.note_no}</div>
      <div style="font-size: 12px; color: #64748b;">Date: <b>${note.movement_date}</b></div>
    </div>
  </div>

  <div class="meta-grid">
    <div>
      <div class="meta-label">FROM (DISPATCH LOCATION)</div>
      <div class="meta-value">${note.from_branch_name ?? 'Source Branch'}</div>
      <div style="font-size: 12px; color: #64748b;">${note.from_storage_name ?? ''}</div>
    </div>
    <div>
      <div class="meta-label">TO (DESTINATION LOCATION)</div>
      <div class="meta-value">${note.to_branch_name ?? 'Destination Branch'}</div>
      <div style="font-size: 12px; color: #64748b;">${note.to_storage_name ?? ''}</div>
    </div>
    <div>
      <div class="meta-label">VEHICLE DETAILS</div>
      <div class="meta-value">${note.vehicle_no ? note.vehicle_no : '____________________'}</div>
    </div>
    <div>
      <div class="meta-label">DRIVER / TRANSPORTER</div>
      <div class="meta-value">${note.driver_name ? note.driver_name : '____________________'}</div>
    </div>
  </div>

  <table>
    <thead>
      <tr>
        <th style="width: 40px;">#</th>
        <th>Brand</th>
        <th>Container / Lot</th>
        <th>Count</th>
        <th>Pack Unit</th>
        <th style="text-align: right;">Dispatched Qty</th>
        <th style="text-align: center; width: 120px;">Received Qty</th>
      </tr>
    </thead>
    <tbody>
      ${linesHtml}
    </tbody>
  </table>

  ${note.notes ? `<div class="notes-box"><b>Notes:</b> ${note.notes}</div>` : ''}

  <div class="ack-section">
    <div class="ack-title">RECEIVER ACKNOWLEDGMENT & RECEIPT STAMP</div>
    <div class="ack-grid">
      <div>
        <div style="font-size: 12px; font-weight: 600; color: #475569;">Received By (Full Name):</div>
        <div class="sig-line"></div>
      </div>
      <div>
        <div style="font-size: 12px; font-weight: 600; color: #475569;">Receiver Signature & Date:</div>
        <div class="sig-line"></div>
      </div>
    </div>
    <div style="margin-top: 16px; font-size: 11px; color: #64748b; text-align: center;">
      Please verify box/crate counts upon receipt, sign this note, and upload a clear photo/scan back to the system to complete the transfer.
    </div>
  </div>

  <div class="footer">
    Generated via Avocado Stock Manager • Open-Source Stock System
  </div>
</body>
</html>
  `
}

/** Opens printable Transfer Note directly using a hidden iframe in the app window (no window.open). */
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
