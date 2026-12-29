import { crc32, deflateSync, inflateSync } from 'node:zlib';
import type { EvalDocument } from './types.js';

// Five rows of three pixels per glyph. Each tag is physically rendered into the image.
// The fixture worker recognizes only this typeface, without a transcript or answer key.
const font: Record<string, number[]> = {
  ' ': [0,0,0,0,0], L: [4,4,4,4,7], O: [2,5,5,5,2], T: [7,2,2,2,2], V: [5,5,5,5,2],
  0: [7,5,5,5,7], 1: [2,6,2,2,7], 2: [7,1,7,4,7], 3: [7,1,7,1,7], 4: [5,5,7,1,1],
  5: [7,4,7,1,7], 6: [7,4,7,5,7], 7: [7,1,2,2,2], 8: [7,5,7,5,7], 9: [7,5,7,1,7],
};
const glyphs = new Map(Object.entries(font).map(([letter, rows]) => [rows.join(','), letter]));
const unit = 6, width = 16 * 4 * unit, height = 7 * unit;
function raster(text: string) {
  if (text.length > 16) throw new Error('Oversize tag');
  const image = Buffer.alloc(width * height, 255);
  [...text].forEach((letter, i) => font[letter]!.forEach((row, y) => {
    for (let x = 0; x < 3; x++) {
      if (!(row & (4 >> x))) continue;
      for (let j = 0; j < unit; j++) {
        const start = ((y + 1) * unit + j) * width + (4 * i + x + 1) * unit;
        image.fill(0, start, start + unit);
      }
    }
  }));
  return image;
}

function u32(n: number) {
  const data = Buffer.alloc(4);
  data.writeUInt32BE(n);
  return data;
}
function chunk(type: string, data: Buffer) {
  const body = Buffer.concat([Buffer.from(type), data]);
  return Buffer.concat([u32(data.length), body, u32(crc32(body))]);
}
function png(image: Buffer) {
  const rows = Array.from({ length: height }, (_, y) =>
    Buffer.concat([Buffer.of(0), image.subarray(y * width, (y + 1) * width)]));
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.concat([u32(width), u32(height), Buffer.of(8, 0, 0, 0, 0)])),
    chunk('IDAT', deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function stream(data: Buffer, dict = '', compress = false) {
  const bytes = compress ? deflateSync(data) : data;
  return `<< ${dict} ${compress ? '/Filter /FlateDecode ' : ''}/Length ${bytes.length} >>\nstream\n` +
    bytes.toString('latin1') + '\nendstream';
}
function pdf(text: string, scan: boolean, flate: boolean) {
  const drawing = scan ? `q ${width} 0 0 ${height} 45 680 cm /Tag Do Q` :
    'BT /F1 10 Tf 45 680 Td (' + text.replace(/[()\\]/g, '\\$&') + ') Tj ET';
  const resource = scan ? '/XObject << /Tag 5 0 R >>' : '/Font << /F1 5 0 R >>';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << ${resource} >> /Contents 4 0 R >>`,
    stream(Buffer.from(drawing, 'ascii'), '', flate),
    scan ? stream(raster(text), `/Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceGray /BitsPerComponent 8`, true)
      : '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let body = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n';
  const rows = ['0000000000 65535 f '];
  objects.forEach((object, i) => {
    rows.push(String(body.length).padStart(10, '0') + ' 00000 n ');
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
  });
  return Buffer.from(body + `xref\n0 ${rows.length}\n${rows.join('\n')}\ntrailer\n<< /Size ${rows.length} /Root 1 0 R >>\nstartxref\n${body.length}\n%%EOF\n`, 'latin1');
}

export function binary(doc: EvalDocument) {
  const image = doc.file === 'scan-png';
  return {
    bytes: image ? png(raster(doc.text)) : pdf(doc.text, doc.file === 'scan-pdf', doc.file === 'flate'),
    filename: doc.id + (image ? '.png' : '.pdf'),
    mimeType: image ? 'image/png' : 'application/pdf',
  };
}

export function readTag(file: Buffer, mimeType: string) {
  const isPng = mimeType === 'image/png';
  const marker = isPng ? 'IDAT' : '/Subtype /Image';
  const pos = file.indexOf(marker);
  if (pos < 4 || (!isPng && mimeType !== 'application/pdf')) throw new Error('Unknown scan');
  const start = isPng ? pos + 4 : file.indexOf('stream\n', pos) + 7;
  const stride = width + Number(isPng);
  const pixels = inflateSync(file.subarray(start), { maxOutputLength: stride * height });
  if (pixels.length !== stride * height) throw new Error('Invalid raster');
  let text = '';
  for (let i = 0; i < 16; i++) {
    const rows: number[] = [];
    for (let y = 1; y <= 5; y++) {
      let mask = 0;
      for (let x = 1; x <= 3; x++) {
        const offset = (y * unit + 3) * stride + (i * 4 + x) * unit + 3 + Number(isPng);
        if (pixels[offset]! < 128) mask |= 8 >> x;
      }
      rows.push(mask);
    }
    const glyph = glyphs.get(rows.join(','));
    if (!glyph) throw new Error('Unrecognized glyph');
    text += glyph;
  }
  if (!/^LOT \d{4} \d{3} V$/.test(text.trim())) throw new Error('Invalid tag');
  return text.trim();
}
