import { describe, expect, it } from 'vitest';
import { recoveryPdf, recoveryTxt, wordsFromRecoveryFile } from './recoveryFile';

const WORDS = 'cabelo diamante cidade bateria capuz cozinha coco corda caderno elefante café dedo';
const DATE = new Date(2026, 10, 24, 15, 0);
const bytes = (text: string) => new TextEncoder().encode(text);

describe('arquivo da frase de recuperação', () => {
  it('lê de volta a frase do TXT gerado', () => {
    const txt = recoveryTxt(WORDS, DATE);
    expect(txt).toContain('12. dedo');
    expect(wordsFromRecoveryFile(bytes(txt))).toBe(WORDS);
  });

  it('lê de volta a frase do PDF gerado, inclusive com acento', () => {
    const pdf = recoveryPdf(WORDS, DATE);
    const text = String.fromCharCode(...pdf);
    expect(text.startsWith('%PDF-1.4')).toBe(true);
    expect(text).toContain('(11. caf\\351) Tj');
    expect(wordsFromRecoveryFile(pdf)).toBe(WORDS);
  });

  it('aponta offsets corretos na tabela xref do PDF', () => {
    const text = String.fromCharCode(...recoveryPdf(WORDS, DATE));
    const start = Number(text.match(/startxref\n(\d+)/)![1]);
    expect(text.slice(start, start + 4)).toBe('xref');
    const offsets = [...text.matchAll(/^(\d{10}) 00000 n $/gm)].map(m => Number(m[1]));
    offsets.forEach((o, i) => expect(text.slice(o).startsWith(`${i + 1} 0 obj`)).toBe(true));
  });

  it('aceita um TXT só com as 12 palavras', () => {
    expect(wordsFromRecoveryFile(bytes(`  ${WORDS.toUpperCase()}\n`))).toBe(WORDS);
  });

  it('recusa arquivos sem uma frase de 12 palavras', () => {
    expect(wordsFromRecoveryFile(bytes('nota qualquer'))).toBeNull();
    expect(wordsFromRecoveryFile(bytes('%PDF-1.4 sem marca'))).toBeNull();
  });
});
