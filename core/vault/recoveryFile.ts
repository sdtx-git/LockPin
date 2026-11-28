const TITLE = 'LockPin — Frase de recuperação';
const WARNING = [
  'Quem tiver estas palavras abre o vault sem a senha mestra.',
  'Guarde impresso ou num pendrive, fora do computador.',
];
const PDF_KEY = 'LockPinRecovery';
const WORD_COUNT = 12;

function stamp(date: Date): string {
  return date.toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
}

function normalize(text: string): string {
  return text.trim().toLowerCase().split(/\s+/).join(' ');
}

function isPhrase(text: string): boolean {
  const words = normalize(text).split(' ');
  return words.length === WORD_COUNT && words.every(w => /^\p{L}+$/u.test(w));
}

export function recoveryTxt(words: string, date = new Date()): string {
  const list = words.split(' ').map((w, i) => `${String(i + 1).padStart(2, ' ')}. ${w}`);
  return [TITLE, `Gerada em ${stamp(date)}`, '', ...WARNING, '', ...list, '', `Frase: ${words}`, ''].join('\r\n');
}

function pdfText(text: string): string {
  let out = '';
  for (const ch of text) {
    if (ch === '(' || ch === ')' || ch === '\\') out += `\\${ch}`;
    else if (ch === '—') out += '\\227';
    else {
      const code = ch.charCodeAt(0);
      out += code < 128 ? ch : code < 256 ? `\\${code.toString(8)}` : '?';
    }
  }
  return out;
}

function hex(text: string): string {
  return [...new TextEncoder().encode(text)].map(b => b.toString(16).padStart(2, '0')).join('');
}

export function recoveryPdf(words: string, date = new Date()): Uint8Array {
  const line = (font: string, size: number, x: number, y: number, text: string) =>
    `BT /${font} ${size} Tf ${x} ${y} Td (${pdfText(text)}) Tj ET`;
  const grid = words.split(' ').map((w, i) =>
    line('F3', 14, 56 + (i % 3) * 170, 640 - Math.floor(i / 3) * 32, `${String(i + 1).padStart(2, ' ')}. ${w}`));
  const content = [
    line('F2', 20, 56, 770, TITLE),
    line('F1', 10, 56, 748, `Gerada em ${stamp(date)}`),
    line('F1', 11, 56, 712, WARNING[0]),
    line('F1', 11, 56, 696, WARNING[1]),
    ...grid,
  ].join('\n');
  const font = (name: string) => `<< /Type /Font /Subtype /Type1 /BaseFont /${name} /Encoding /WinAnsiEncoding >>`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R /F2 5 0 R /F3 6 0 R >> >> /Contents 7 0 R >>',
    font('Helvetica'),
    font('Helvetica-Bold'),
    font('Courier'),
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    `<< /Title <feff${[...TITLE].map(c => c.charCodeAt(0).toString(16).padStart(4, '0')).join('')}> /Producer (LockPin) /${PDF_KEY} <${hex(words)}> >>`,
  ];
  let body = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((obj, i) => {
    offsets.push(body.length);
    body += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  body += offsets.map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 8 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Uint8Array.from(body, c => c.charCodeAt(0));
}

export function wordsFromRecoveryFile(bytes: Uint8Array): string | null {
  const latin = Array.from(bytes, b => String.fromCharCode(b)).join('');
  if (latin.startsWith('%PDF')) {
    const match = latin.match(new RegExp(`/${PDF_KEY}\\s*<([0-9A-Fa-f]+)>`));
    if (!match) return null;
    const raw = Uint8Array.from(match[1].match(/../g) ?? [], h => parseInt(h, 16));
    const words = new TextDecoder().decode(raw);
    return isPhrase(words) ? normalize(words) : null;
  }
  const text = new TextDecoder().decode(bytes);
  const labeled = text.match(/^\s*Frase:\s*(.+)$/m)?.[1];
  if (labeled && isPhrase(labeled)) return normalize(labeled);
  return isPhrase(text) ? normalize(text) : null;
}
