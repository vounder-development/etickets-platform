import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';

export const ticketQR = (credential: string) =>
  QRCode.toDataURL(credential, { errorCorrectionLevel: 'M', margin: 3, width: 320 });

export async function ticketPDF(ticket: { eventTitle: string; ticketReference: string; accessType: string }, credential: string) {
  const qr = await QRCode.toBuffer(credential, { errorCorrectionLevel: 'M', margin: 3, width: 320 });
  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A5', margin: 42 });
    const chunks: Buffer[] = [];
    doc.on('data', chunk => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    doc.fontSize(26).text('eps');
    doc.moveDown().fontSize(20).text(ticket.eventTitle);
    doc.moveDown().fontSize(13).text(ticket.accessType);
    doc.moveDown().fontSize(11).text(ticket.ticketReference);
    doc.moveDown().image(qr, { width: 200, align: 'center' });
    doc.end();
  });
}
