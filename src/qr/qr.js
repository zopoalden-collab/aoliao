import QRCode from 'qrcode';
import jsQR from 'jsqr';

/**
 * Renders a high-contrast, ultra-crisp QR code onto a canvas element.
 * Uses deep obsidian modules on warm alabaster ivory for maximum camera compatibility
 * while staying cohesive with Àoliáo或's luxury aesthetic.
 */
export async function renderQrCanvas(canvas, data, size = 260) {
  await QRCode.toCanvas(canvas, data, {
    width: size,
    margin: 2,
    errorCorrectionLevel: 'M',
    color: {
      dark: '#100f0d',
      light: '#f5f0e6',
    },
  });
}

/**
 * Generates a PNG Data URL of a QR code (useful for sharing or testing).
 */
export async function renderQrDataUrl(data, size = 320) {
  return QRCode.toDataURL(data, {
    width: size,
    margin: 2,
    errorCorrectionLevel: 'M',
    color: {
      dark: '#100f0d',
      light: '#f5f0e6',
    },
  });
}

/**
 * Generates and downloads a bespoke luxury invitation card containing the user's QR code.
 */
export async function downloadQrCard({ uri, displayName, vaultCode }) {
  const width = 900;
  const height = 1180;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');

  // Obsidian matte background
  ctx.fillStyle = '#0c0c0b';
  ctx.fillRect(0, 0, width, height);

  // Subtle architectural double border in brushed champagne gold
  ctx.strokeStyle = 'rgba(201, 169, 110, 0.35)';
  ctx.lineWidth = 2;
  ctx.strokeRect(42, 42, width - 84, height - 84);
  ctx.strokeStyle = 'rgba(201, 169, 110, 0.14)';
  ctx.lineWidth = 1;
  ctx.strokeRect(56, 56, width - 112, height - 112);

  // Title
  ctx.fillStyle = '#c9a96e';
  ctx.textAlign = 'center';
  ctx.font = '600 58px Georgia, "Times New Roman", serif';
  ctx.fillText('Àoliáo或', width / 2, 152);

  ctx.fillStyle = '#8f897e';
  ctx.font = '500 20px system-ui, -apple-system, sans-serif';
  ctx.fillText('INVITACIÓN PRIVADA CIFRADA · E2EE', width / 2, 198);

  // QR Frame
  const qrSize = 520;
  const qrX = (width - qrSize) / 2;
  const qrY = 260;

  ctx.fillStyle = '#f5f0e6';
  roundRect(ctx, qrX - 28, qrY - 28, qrSize + 56, qrSize + 56, 20);
  ctx.fill();

  const qrCanvas = document.createElement('canvas');
  await renderQrCanvas(qrCanvas, uri, qrSize);
  ctx.drawImage(qrCanvas, qrX, qrY, qrSize, qrSize);

  // Contact identity metadata
  ctx.fillStyle = '#f3efe6';
  ctx.font = '600 40px system-ui, -apple-system, sans-serif';
  ctx.fillText(displayName, width / 2, 895);

  ctx.fillStyle = '#c9a96e';
  ctx.font = '500 28px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillText(vaultCode, width / 2, 950);

  ctx.fillStyle = '#7d786f';
  ctx.font = '400 22px system-ui, -apple-system, sans-serif';
  ctx.fillText('Escanea este código desde Àoliáo或 para iniciar', width / 2, 1028);
  ctx.fillText('un canal privado sin teléfono ni registro.', width / 2, 1062);

  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) return;
  const filename = `aoliao-${vaultCode.toLowerCase()}.png`;

  if (window.AoliaoNative?.shareFile) {
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result || '');
      const b64 = res.includes(',') ? res.split(',')[1] : res;
      window.AoliaoNative.shareFile(
        b64,
        filename,
        'image/png',
        `Invitación privada Àoliáo或 de ${displayName}`
      );
    };
    reader.readAsDataURL(blob);
    return 'shared';
  }

  const file = typeof File !== 'undefined' ? new File([blob], filename, { type: 'image/png' }) : null;
  if (file && navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({
        title: `Àoliáo或 — ${displayName}`,
        text: `Escanea mi código QR en Àoliáo或 (${vaultCode}) para chatear de forma privada.`,
        files: [file],
      });
      return 'shared';
    } catch {
      // User cancelled share; fall through silently
      return 'cancelled';
    }
  }

  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  return 'downloaded';
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

/**
 * Decodes a QR code from a video element frame onto a scratch canvas.
 */
export function scanVideoFrame(video, canvas) {
  if (!video || video.readyState < 2 || !video.videoWidth) return null;
  const maxDim = 640;
  const scale = Math.min(1, maxDim / Math.max(video.videoWidth, video.videoHeight));
  const w = Math.floor(video.videoWidth * scale);
  const h = Math.floor(video.videoHeight * scale);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(video, 0, 0, w, h);
  const imageData = ctx.getImageData(0, 0, w, h);
  const result = jsQR(imageData.data, w, h, { inversionAttempts: 'attemptBoth' });
  return result ? result.data : null;
}

/**
 * Decodes a QR code from an uploaded image file (PNG/JPG/WebP).
 */
export function scanImageFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('No se pudo leer la imagen.'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('Formato de imagen no válido.'));
      img.onload = () => {
        const canvas = document.createElement('canvas');
        const maxDim = 1200;
        const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
        const w = Math.max(1, Math.floor(img.width * scale));
        const h = Math.max(1, Math.floor(img.height * scale));
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0, w, h);
        const imageData = ctx.getImageData(0, 0, w, h);
        const decoded = jsQR(imageData.data, w, h, { inversionAttempts: 'attemptBoth' });
        if (decoded && decoded.data) {
          resolve(decoded.data);
        } else {
          reject(new Error('No se detectó ningún código QR válido en la imagen.'));
        }
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}
