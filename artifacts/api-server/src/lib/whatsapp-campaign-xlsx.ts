import { inflateRawSync } from "node:zlib";

/** Lê a primeira planilha de um XLSX simples (telefone e nome). Sem dependência extra. */

function u16(buf: Buffer, offset: number): number {
  return buf.readUInt16LE(offset);
}

function u32(buf: Buffer, offset: number): number {
  return buf.readUInt32LE(offset);
}

function unzipEntries(buffer: Buffer): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  let offset = 0;
  while (offset + 30 <= buffer.length) {
    if (u32(buffer, offset) !== 0x04034b50) break;
    const method = u16(buffer, offset + 8);
    const compressed = u32(buffer, offset + 18);
    const nameLen = u16(buffer, offset + 26);
    const extraLen = u16(buffer, offset + 28);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const dataEnd = dataStart + compressed;
    if (dataEnd > buffer.length) break;
    const name = buffer.subarray(nameStart, nameStart + nameLen).toString("utf8");
    const payload = buffer.subarray(dataStart, dataEnd);
    let content: Buffer;
    if (method === 0) content = Buffer.from(payload);
    else if (method === 8) content = inflateRawSync(payload);
    else throw new Error("xlsx_unsupported");
    files.set(name.replace(/\\/g, "/"), content);
    offset = dataEnd;
  }
  if (files.size === 0) throw new Error("xlsx_invalid");
  return files;
}

function decodeXml(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function sharedStrings(xml: string): string[] {
  const items: string[] = [];
  const si = xml.match(/<si[\s\S]*?<\/si>/g) || [];
  for (const block of si) {
    const texts = [...block.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((match) => decodeXml(match[1] || ""));
    items.push(texts.join(""));
  }
  return items;
}

function colIndex(cellRef: string): number {
  const letters = (cellRef.match(/^[A-Z]+/i) || ["A"])[0].toUpperCase();
  let index = 0;
  for (const ch of letters) index = index * 26 + (ch.charCodeAt(0) - 64);
  return index - 1;
}

function sheetRows(xml: string, strings: string[]): string[][] {
  const rows: string[][] = [];
  const rowBlocks = xml.match(/<row[\s\S]*?<\/row>/g) || [];
  for (const rowXml of rowBlocks) {
    const cells: string[] = [];
    const cellBlocks = rowXml.match(/<c[\s\S]*?<\/c>/g) || [];
    for (const cellXml of cellBlocks) {
      const ref = (cellXml.match(/\sr="([A-Z]+[0-9]+)"/i) || [])[1] || "A1";
      const type = (cellXml.match(/\st="([^"]+)"/) || [])[1] || "";
      const valueMatch = cellXml.match(/<v[^>]*>([\s\S]*?)<\/v>/);
      const inlineMatch = cellXml.match(/<is[\s\S]*?<t[^>]*>([\s\S]*?)<\/t>/);
      let value = "";
      if (type === "s" && valueMatch) value = strings[Number(valueMatch[1])] || "";
      else if (type === "inlineStr" && inlineMatch) value = decodeXml(inlineMatch[1] || "");
      else if (valueMatch) value = decodeXml(valueMatch[1] || "");
      const index = colIndex(ref);
      while (cells.length < index) cells.push("");
      cells[index] = value.trim();
    }
    if (cells.some((cell) => cell)) rows.push(cells);
  }
  return rows;
}

export function parseCampaignXlsx(buffer: Buffer): string[][] {
  const files = unzipEntries(buffer);
  const sheetName = [...files.keys()].find((name) => /^xl\/worksheets\/sheet1\.xml$/i.test(name))
    || [...files.keys()].find((name) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(name));
  if (!sheetName) throw new Error("xlsx_no_sheet");
  const shared = files.get("xl/sharedStrings.xml");
  const strings = shared ? sharedStrings(shared.toString("utf8")) : [];
  return sheetRows(files.get(sheetName)!.toString("utf8"), strings);
}
