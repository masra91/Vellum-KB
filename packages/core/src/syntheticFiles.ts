import { crc32, deflateSync } from 'node:zlib';

/** Self-contained two-page PDF with physical byte offsets and a standard Type 1 font. */
export function berthSpec() {
  const page = (contents: number) =>
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ' +
    '/Resources << /Font << /F1 3 0 R >> >> /Contents ' +
    contents +
    ' 0 R >>';
  const stream = (number: number, heading: string, rows: string[]) => {
    const body = [
      '0.08 0.25 0.32 rg 54 655 504 2 re f',
      'BT /F1 11 Tf 54 720 Td (GLASS PIER     /     ENGINEERING NOTE 07) Tj',
      '/F1 26 Tf 0 -43 Td (' + heading + ') Tj',
      '/F1 14 Tf 0 -42 Td 28 TL',
      ...rows.map((line) => '(' + line + ') Tj T*'),
      'ET BT /F1 10 Tf 54 48 Td (FICTIONAL FIELD STUDY     /     PAGE ' + number + ' OF 2) Tj ET\n',
    ].join('\n');
    return '<< /Length ' + body.length + ' >>\nstream\n' + body + 'endstream';
  };
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [4 0 R 6 0 R] /Count 2 >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    page(5),
    stream(1, 'Glass Pier berth load specification', [
      'East berth / deck loading',
      'The deck design load is 18 kN per square metre.',
      'The reinforced ramp has a 36 tonne axle limit.',
      'The marked lane is 4.2 metres wide.',
    ]),
    page(7),
    stream(2, 'Mooring and shore power', [
      'East berth / bollard B1',
      'The mooring bollard has a rated working load of 220 kN.',
      'Shore power is capped at 1.8 MW during the trial.',
      'The wiring diagram identifies the 48 V control circuit.',
    ]),
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = ['0000000000 65535 f '];
  objects.forEach((body, i) => {
    offsets.push(String(pdf.length).padStart(10, '0') + ' 00000 n ');
    pdf += i + 1 + ' 0 obj\n' + body + '\nendobj\n';
  });
  const xref = pdf.length;
  pdf +=
    'xref\n0 ' +
    offsets.length +
    '\n' +
    offsets.join('\n') +
    '\ntrailer\n<< /Size ' +
    offsets.length +
    ' /Root 1 0 R >>\nstartxref\n' +
    xref +
    '\n%%EOF\n';
  return Buffer.from(pdf, 'ascii');
}

function uint32(n: number) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(n);
  return bytes;
}

function chunk(type: string, body: Buffer) {
  const content = Buffer.concat([Buffer.from(type), body]);
  return Buffer.concat([uint32(body.length), content, uint32(crc32(content))]);
}

/** Grayscale scan of a simple circuit, with a pixel label the worker can actually read. */
export function wiringScan(level = -1) {
  const width = 300,
    height = 144;
  const pixels = Buffer.alloc((width + 1) * height, 248);
  for (let y = 0; y < height; y++) pixels[y * (width + 1)] = 0; // PNG filter byte
  function ink(x: number, y: number, w: number, h: number) {
    for (let row = y; row < y + h; row++) {
      const from = row * (width + 1) + x + 1;
      pixels.fill(36, from, from + w);
    }
  }
  // B1   48 V
  const glyphs = [
    [14, 9, 14, 9, 14],
    [2, 6, 2, 2, 7],
    [0, 0, 0, 0, 0],
    [9, 9, 15, 1, 1],
    [15, 9, 15, 9, 15],
    [9, 9, 9, 9, 6],
  ];
  glyphs.forEach((glyph, i) =>
    glyph.forEach((mask, y) => {
      for (let x = 0; x < 4; x++) if (mask & (8 >> x)) ink(49 + i * 35 + x * 7, 22 + y * 7, 7, 7);
    }),
  );
  ink(34, 80, 110, 4);
  ink(156, 80, 110, 4);
  ink(140, 67, 4, 30);
  ink(156, 73, 4, 18);
  ink(34, 80, 4, 40);
  ink(262, 80, 4, 40);
  ink(34, 116, 232, 4);
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.concat([uint32(width), uint32(height), Buffer.from([8, 0, 0, 0, 0])])),
    chunk('IDAT', deflateSync(pixels, { level })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
