/**
 * A JPG or PNG receipt as a one-page PDF, made when it is opened (the original file is what is stored).
 * A JPG is embedded as it is. A PNG's pixels are embedded as they are too, except one with transparency, which is
 * placed on white. Returns null for what it cannot convert; the caller then shows the image itself.
 */
import zlib from 'node:zlib';

const MAX_PIXELS = 40_000_000;
const PAGE_WIDTH = 595; // A4, in points
const MAX_SIDE = 14_400; // the largest page PDF allows

interface PdfImage { width: number; height: number; dict: string; data: Buffer; orientation: number }

/** EXIF orientation (1–8) from a JPG's APP1 segment: how the camera says the picture should be turned. */
function exifOrientation(seg: Buffer): number {
  if (seg.length < 14 || seg.subarray(0, 6).toString('latin1') !== 'Exif\0\0') return 1;
  const tiff = seg.subarray(6);
  const le = tiff.subarray(0, 2).toString() === 'II';
  const u16 = (o: number) => (o + 2 <= tiff.length ? (le ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o)) : 0);
  const u32 = (o: number) => (o + 4 <= tiff.length ? (le ? tiff.readUInt32LE(o) : tiff.readUInt32BE(o)) : 0);
  const ifd = u32(4);
  for (let i = 0, n = Math.min(u16(ifd), 200); i < n; i++) {
    const entry = ifd + 2 + i * 12;
    if (u16(entry) === 0x0112) { const v = u16(entry + 8); return v >= 1 && v <= 8 ? v : 1; }
  }
  return 1;
}

function jpeg(b: Buffer): PdfImage | null {
  let orientation = 1;
  for (let at = 2; at + 4 <= b.length;) {
    if (b[at] !== 0xff) return null;
    const marker = b[at + 1]!;
    if (marker === 0xff) { at++; continue; }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { at += 2; continue; }
    if (marker === 0xd9 || marker === 0xda) return null;
    const length = b.readUInt16BE(at + 2);
    const seg = b.subarray(at + 4, at + 2 + length);
    if (marker === 0xe1 && orientation === 1) orientation = exifOrientation(seg);
    // Start of frame (every kind except the table markers C4, C8 and CC).
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (seg.length < 6) return null;
      const bits = seg[0]!, height = seg.readUInt16BE(1), width = seg.readUInt16BE(3), parts = seg[5]!;
      const space = parts === 1 ? '/DeviceGray' : parts === 3 ? '/DeviceRGB' : parts === 4 ? '/DeviceCMYK' : null;
      if (!space || !width || !height || bits !== 8) return null;
      const invert = parts === 4 ? ' /Decode [1 0 1 0 1 0 1 0]' : '';
      return { width, height, orientation, data: b, dict: `/ColorSpace ${space} /BitsPerComponent 8 /Filter /DCTDecode${invert}` };
    }
    at += 2 + length;
  }
  return null;
}

/** Undo PNG's per-line filters (8 bits per sample). */
function unfilter(raw: Buffer, stride: number, height: number, bpp: number): Buffer | null {
  if (raw.length < (stride + 1) * height) return null;
  const out = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const type = raw[y * (stride + 1)]!;
    if (type > 4) return null;
    for (let x = 0; x < stride; x++) {
      const left = x >= bpp ? out[y * stride + x - bpp]! : 0;
      const up = y ? out[(y - 1) * stride + x]! : 0;
      const corner = y && x >= bpp ? out[(y - 1) * stride + x - bpp]! : 0;
      let predict = 0;
      if (type === 1) predict = left;
      else if (type === 2) predict = up;
      else if (type === 3) predict = (left + up) >> 1;
      else if (type === 4) {
        const p = left + up - corner;
        const pa = Math.abs(p - left), pb = Math.abs(p - up), pc = Math.abs(p - corner);
        predict = pa <= pb && pa <= pc ? left : pb <= pc ? up : corner;
      }
      out[y * stride + x] = (raw[y * (stride + 1) + 1 + x]! + predict) & 0xff;
    }
  }
  return out;
}

function png(b: Buffer): PdfImage | null {
  let width = 0, height = 0, depth = 0, color = 0, interlace = 0;
  let palette: Buffer | null = null;
  const idat: Buffer[] = [];
  for (let at = 8; at + 12 <= b.length;) {
    const length = b.readUInt32BE(at);
    const type = b.subarray(at + 4, at + 8).toString('latin1');
    const body = b.subarray(at + 8, at + 8 + length);
    if (type === 'IHDR' && body.length >= 13) {
      width = body.readUInt32BE(0); height = body.readUInt32BE(4); depth = body[8]!; color = body[9]!; interlace = body[12]!;
    } else if (type === 'PLTE') palette = body;
    else if (type === 'IDAT') idat.push(body);
    else if (type === 'IEND') break;
    at += 12 + length;
  }
  if (!width || !height || width * height > MAX_PIXELS || interlace || !idat.length) return null;
  const samples = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[color];
  if (!samples) return null;

  if (color === 0 || color === 2 || color === 3) {
    if (color === 3 && !palette) return null;
    const space = color === 0 ? '/DeviceGray' : color === 2 ? '/DeviceRGB' : `[/Indexed /DeviceRGB ${palette!.length / 3 - 1} <${palette!.toString('hex')}>]`;
    return {
      width, height, orientation: 1, data: Buffer.concat(idat),
      dict: `/ColorSpace ${space} /BitsPerComponent ${depth} /Filter /FlateDecode /DecodeParms << /Predictor 15 /Colors ${samples} /BitsPerComponent ${depth} /Columns ${width} >>`,
    };
  }

  if (depth !== 8) return null;
  const stride = width * samples;
  const pixels = unfilter(zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: (stride + 1) * height + 1 }), stride, height, samples);
  if (!pixels) return null;
  const colors = samples - 1;
  const flat = Buffer.alloc(width * height * colors);
  for (let i = 0, o = 0; i < pixels.length; i += samples) {
    const alpha = pixels[i + colors]!;
    for (let c = 0; c < colors; c++) flat[o++] = Math.round((pixels[i + c]! * alpha + 255 * (255 - alpha)) / 255);
  }
  return { width, height, orientation: 1, data: zlib.deflateSync(flat), dict: `/ColorSpace ${colors === 1 ? '/DeviceGray' : '/DeviceRGB'} /BitsPerComponent 8 /Filter /FlateDecode` };
}

/** Where the picture goes on the page, for each EXIF orientation (w, h: the page after turning). */
function placement(orientation: number, w: number, h: number): number[] {
  switch (orientation) {
    case 2: return [-w, 0, 0, h, w, 0];
    case 3: return [-w, 0, 0, -h, w, h];
    case 4: return [w, 0, 0, -h, 0, h];
    case 5: return [0, -h, -w, 0, w, h];
    case 6: return [0, -h, w, 0, 0, h];
    case 7: return [0, h, w, 0, 0, 0];
    case 8: return [0, h, -w, 0, w, 0];
    default: return [w, 0, 0, h, 0, 0];
  }
}

export function imageToPdf(buf: Buffer, mime: string): Buffer | null {
  let image: PdfImage | null = null;
  try {
    image = mime === 'image/jpeg' ? jpeg(buf) : mime === 'image/png' ? png(buf) : null;
  } catch {
    return null; // a damaged file
  }
  if (!image) return null;
  const turned = image.orientation >= 5;
  const shownW = turned ? image.height : image.width, shownH = turned ? image.width : image.height;
  const scale = Math.min(PAGE_WIDTH / shownW, MAX_SIDE / shownH);
  const w = Number((shownW * scale).toFixed(2)), h = Number((shownH * scale).toFixed(2));
  const draw = `q ${placement(image.orientation, w, h).join(' ')} cm /Im0 Do Q`;

  const objects: Buffer[][] = [
    [Buffer.from('<< /Type /Catalog /Pages 2 0 R >>')],
    [Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>')],
    [Buffer.from(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Resources << /XObject << /Im0 5 0 R >> >> /Contents 4 0 R >>`)],
    [Buffer.from(`<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`)],
    [Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height} ${image.dict} /Length ${image.data.length} >>\nstream\n`), image.data, Buffer.from('\nendstream')],
  ];
  const parts: Buffer[] = [Buffer.from('%PDF-1.5\n%\xff\xff\xff\xff\n', 'latin1')];
  let size = parts[0]!.length;
  const offsets: number[] = [];
  const push = (part: Buffer) => { parts.push(part); size += part.length; };
  objects.forEach((body, i) => {
    offsets.push(size);
    push(Buffer.from(`${i + 1} 0 obj\n`));
    body.forEach(push);
    push(Buffer.from('\nendobj\n'));
  });
  const xref = size;
  push(Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`));
  return Buffer.concat(parts);
}
