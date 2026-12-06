import { useEffect, useMemo, useState } from 'react';
import { checkInUrl, encodeQr, type QrCode, qrPath } from '../schema/index.ts';
import { useFormContext, useRuntime } from './context.ts';

export type IssuedTicket = { code: string; name?: string; number?: number };

const QUIET_ZONE = 4;
const SAMPLE: IssuedTicket = {
  code: '00000000-0000-4000-8000-000000000000.sample-ticket-preview00',
  number: 1,
};

/** Studio is served by the server that takes the form's responses, which may be another site's (`FormHost api`). */
function studioOrigin(endpoint: string | undefined): string {
  if (typeof window === 'undefined') return '';
  try {
    return new URL(endpoint ?? '/', window.location.href).origin;
  } catch {
    return window.location.origin;
  }
}

/** Draws the ticket as a PNG people can keep in their photos: QR, holder, form, number. */
function ticketImage(qr: QrCode, lines: { name?: string; title?: string; number?: number }) {
  const scale = 10;
  const qrSide = (qr.size + QUIET_ZONE * 2) * scale;
  const pad = 48;
  const width = qrSide + pad * 2;
  const height = qrSide + pad * 2 + 120;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = '#000000';
  qr.modules.forEach((row, y) => {
    row.forEach((dark, x) => {
      if (dark) {
        ctx.fillRect(pad + (x + QUIET_ZONE) * scale, pad + (y + QUIET_ZONE) * scale, scale, scale);
      }
    });
  });
  const font =
    'system-ui, -apple-system, "Segoe UI", "PingFang TC", "Noto Sans CJK TC", sans-serif';
  ctx.textAlign = 'center';
  let y = pad + qrSide + 28;
  if (lines.name) {
    ctx.font = `600 34px ${font}`;
    ctx.fillText(lines.name, width / 2, y, width - pad * 2);
    y += 44;
  }
  ctx.fillStyle = '#52525b';
  ctx.font = `24px ${font}`;
  const detail = [lines.title, lines.number ? `#${lines.number}` : undefined]
    .filter(Boolean)
    .join(' · ');
  if (detail) ctx.fillText(detail, width / 2, y, width - pad * 2);
  return canvas.toDataURL('image/png');
}

/** The entry ticket on the thank-you screen when the form sets `tickets`. */
export function EntryTicket({ ticket, title }: { ticket?: IssuedTicket; title?: string }) {
  const { formId, preview, endpoint } = useRuntime();
  const { messages } = useFormContext('EntryTicket');
  const shown = ticket ?? (preview ? SAMPLE : undefined);
  const qr = useMemo(() => {
    if (!shown) return null;
    return encodeQr(checkInUrl(studioOrigin(endpoint), formId ?? 'form', shown.code));
  }, [shown, formId, endpoint]);
  const [image, setImage] = useState<string | null>(null);
  useEffect(() => {
    if (!qr || !shown) return;
    try {
      setImage(ticketImage(qr, { name: shown.name, title, number: shown.number }));
    } catch {
      setImage(null);
    }
  }, [qr, shown, title]);
  if (!qr || !shown) return null;
  const side = qr.size + QUIET_ZONE * 2;
  return (
    <div className="of-ticket">
      <p className="of-ticket-label">{messages.ticketTitle}</p>
      <div className="of-ticket-card">
        <svg
          className="of-ticket-qr"
          viewBox={`0 0 ${side} ${side}`}
          role="img"
          aria-label={messages.ticketCode}
          shapeRendering="crispEdges"
        >
          <rect width={side} height={side} fill="#fff" />
          <path d={qrPath(qr, QUIET_ZONE)} fill="#000" />
        </svg>
        {(shown.name || title || shown.number) && (
          <div className="of-ticket-meta">
            {shown.name && <strong className="of-ticket-name">{shown.name}</strong>}
            <span className="of-ticket-detail">
              {[title, shown.number ? `#${shown.number}` : undefined].filter(Boolean).join(' · ')}
            </span>
          </div>
        )}
      </div>
      <p className="of-ticket-hint">{ticket ? messages.ticketHint : messages.ticketSample}</p>
      {image && (
        <a
          className="of-button of-ticket-save"
          href={image}
          download={`${formId ?? 'form'}-ticket${shown.number ? `-${shown.number}` : ''}.png`}
        >
          {messages.saveTicket}
        </a>
      )}
    </div>
  );
}
