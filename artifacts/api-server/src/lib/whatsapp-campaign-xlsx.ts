import { inflateRawSync } from "node:zlib";

/** Lê a primeira planilha de um XLSX (telefone e nome). Sem dependência extra. */

const NS = "(?:[A-Za-z_][\\w.-]*:)?";

function u16(buf: Buffer, offset: number): number {
  return buf.readUInt16LE(offset);
}

function u32(buf: Buffer, offset: number): number {
  return buf.readUInt32LE(offset);
}

function findEocd(buffer: Buffer): number {
  if (buffer.length < 22) return -1;
  const min = Math.max(0, buffer.length - 22 - 0xffff);
  for (let offset = buffer.length - 22; offset >= min; offset -= 1) {
    if (u32(buffer, offset) !== 0x06054b50) continue;
    const commentLen = u16(buffer, offset + 20);
    if (offset + 22 + commentLen === buffer.length) return offset;
  }
  return -1;
}

function zip64Extra(
  extra: Buffer,
  uncompressed32: number,
  compressed32: number,
  localOffset32: number,
): { uncompressed: number; compressed: number; localOffset: number } {
  let uncompressed = uncompressed32;
  let compressed = compressed32;
  let localOffset = localOffset32;
  let cursor = 0;
  while (cursor + 4 <= extra.length) {
    const id = extra.readUInt16LE(cursor);
    const size = extra.readUInt16LE(cursor + 2);
    const start = cursor + 4;
    const end = start + size;
    if (end > extra.length) break;
    if (id === 0x0001) {
      let field = start;
      if (uncompressed32 === 0xffffffff && field + 8 <= end) {
        uncompressed = Number(extra.readBigUInt64LE(field));
        field += 8;
      }
      if (compressed32 === 0xffffffff && field + 8 <= end) {
        compressed = Number(extra.readBigUInt64LE(field));
        field += 8;
      }
      if (localOffset32 === 0xffffffff && field + 8 <= end) {
        localOffset = Number(extra.readBigUInt64LE(field));
      }
      break;
    }
    cursor = end;
  }
  return { uncompressed, compressed, localOffset };
}

function inflateEntry(method: number, payload: Buffer): Buffer {
  if (method === 0) return Buffer.from(payload);
  if (method === 8) {
    try {
      return inflateRawSync(payload);
    } catch {
      throw new Error("xlsx_invalid");
    }
  }
  throw new Error("xlsx_unsupported");
}

function unzipFromCentralDirectory(buffer: Buffer, eocd: number): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  const entries = u16(buffer, eocd + 10);
  const cdSize = u32(buffer, eocd + 12);
  const cdOffset = u32(buffer, eocd + 16);
  if (cdOffset + cdSize > buffer.length) throw new Error("xlsx_invalid");
  let offset = cdOffset;
  for (let i = 0; i < entries; i += 1) {
    if (offset + 46 > buffer.length || u32(buffer, offset) !== 0x02014b50) throw new Error("xlsx_invalid");
    const flags = u16(buffer, offset + 8);
    const method = u16(buffer, offset + 10);
    const compressed32 = u32(buffer, offset + 20);
    const uncompressed32 = u32(buffer, offset + 24);
    const nameLen = u16(buffer, offset + 28);
    const extraLen = u16(buffer, offset + 30);
    const commentLen = u16(buffer, offset + 32);
    const localOffset32 = u32(buffer, offset + 42);
    const nameStart = offset + 46;
    const extraStart = nameStart + nameLen;
    const next = extraStart + extraLen + commentLen;
    if (next > buffer.length) throw new Error("xlsx_invalid");
    const name = buffer.subarray(nameStart, nameStart + nameLen).toString("utf8").replace(/\\/g, "/");
    const extra = buffer.subarray(extraStart, extraStart + extraLen);
    const sizes = zip64Extra(extra, uncompressed32, compressed32, localOffset32);
    offset = next;
    if (!name || name.endsWith("/")) continue;
    if (flags & 0x1) throw new Error("xlsx_unsupported");
    const local = sizes.localOffset;
    if (local + 30 > buffer.length || u32(buffer, local) !== 0x04034b50) throw new Error("xlsx_invalid");
    const localNameLen = u16(buffer, local + 26);
    const localExtraLen = u16(buffer, local + 28);
    const dataStart = local + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + sizes.compressed;
    if (dataEnd > buffer.length) throw new Error("xlsx_invalid");
    files.set(name, inflateEntry(method, buffer.subarray(dataStart, dataEnd)));
  }
  if (files.size === 0) throw new Error("xlsx_invalid");
  return files;
}

function unzipSequential(buffer: Buffer): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  let offset = 0;
  while (offset + 30 <= buffer.length) {
    const signature = u32(buffer, offset);
    if (signature === 0x02014b50 || signature === 0x06054b50) break;
    if (signature !== 0x04034b50) break;
    const flags = u16(buffer, offset + 6);
    const method = u16(buffer, offset + 8);
    const compressed = u32(buffer, offset + 18);
    const nameLen = u16(buffer, offset + 26);
    const extraLen = u16(buffer, offset + 28);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLen + extraLen;
    if (dataStart > buffer.length) throw new Error("xlsx_invalid");
    const name = buffer.subarray(nameStart, nameStart + nameLen).toString("utf8").replace(/\\/g, "/");
    if (flags & 0x1) throw new Error("xlsx_unsupported");
    if (flags & 0x8) throw new Error("xlsx_invalid");
    const dataEnd = dataStart + compressed;
    if (dataEnd > buffer.length) throw new Error("xlsx_invalid");
    if (name && !name.endsWith("/")) files.set(name, inflateEntry(method, buffer.subarray(dataStart, dataEnd)));
    offset = dataEnd;
  }
  if (files.size === 0) throw new Error("xlsx_invalid");
  return files;
}

function unzipEntries(buffer: Buffer): Map<string, Buffer> {
  const eocd = findEocd(buffer);
  if (eocd >= 0) return unzipFromCentralDirectory(buffer, eocd);
  return unzipSequential(buffer);
}

function decodeXml(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&amp;/g, "&");
}

function xmlBlocks(xml: string, tag: string): string[] {
  const re = new RegExp(`<${NS}${tag}\\b[^>]*/>|<${NS}${tag}\\b[^>]*>[\\s\\S]*?</${NS}${tag}>`, "gi");
  return xml.match(re) || [];
}

function xmlAttr(tag: string, name: string): string {
  const match = tag.match(new RegExp(`\\s(?:${NS})?${name}\\s*=\\s*"([^"]*)"`, "i"))
    || tag.match(new RegExp(`\\s(?:${NS})?${name}\\s*=\\s*'([^']*)'`, "i"));
  return match?.[1] || "";
}

function xmlTexts(block: string): string {
  const withoutPhonetic = block.replace(new RegExp(`<${NS}rPh\\b[\\s\\S]*?</${NS}rPh>`, "gi"), "");
  const texts = [...withoutPhonetic.matchAll(new RegExp(`<${NS}t\\b[^>]*>([\\s\\S]*?)</${NS}t>`, "gi"))]
    .map((match) => decodeXml(match[1] || ""));
  return texts.join("");
}

function zipFile(files: Map<string, Buffer>, path: string): Buffer | undefined {
  const wanted = path.replace(/\\/g, "/").replace(/^\//, "").toLowerCase();
  for (const [name, content] of files) {
    if (name.replace(/\\/g, "/").replace(/^\//, "").toLowerCase() === wanted) return content;
  }
  return undefined;
}

function sharedStrings(xml: string): string[] {
  return xmlBlocks(xml, "si").map((block) => xmlTexts(block));
}

function colIndex(cellRef: string): number {
  const letters = (cellRef.match(/^[A-Z]+/i) || ["A"])[0].toUpperCase();
  let index = 0;
  for (const ch of letters) index = index * 26 + (ch.charCodeAt(0) - 64);
  return index - 1;
}

function cellValue(cellXml: string, strings: string[]): string {
  const type = xmlAttr(cellXml, "t");
  const valueMatch = cellXml.match(new RegExp(`<${NS}v\\b[^>]*>([\\s\\S]*?)</${NS}v>`, "i"));
  const inline = xmlBlocks(cellXml, "is")[0] || "";
  if (type === "s" && valueMatch) return strings[Number(valueMatch[1])] || "";
  if (type === "inlineStr") return xmlTexts(inline || cellXml);
  if (type === "str" && valueMatch) return decodeXml(valueMatch[1] || "");
  if (inline) return xmlTexts(inline);
  if (valueMatch) return decodeXml(valueMatch[1] || "");
  return "";
}

function sheetRows(xml: string, strings: string[]): string[][] {
  const rows: string[][] = [];
  for (const rowXml of xmlBlocks(xml, "row")) {
    const cells: string[] = [];
    for (const cellXml of xmlBlocks(rowXml, "c")) {
      const ref = xmlAttr(cellXml, "r") || "A1";
      const value = cellValue(cellXml, strings).trim();
      const index = colIndex(ref);
      while (cells.length < index) cells.push("");
      cells[index] = value;
    }
    if (cells.some((cell) => cell)) rows.push(cells);
  }
  return rows;
}

function resolveSheetTarget(target: string): string {
  const clean = target.replace(/\\/g, "/");
  if (clean.startsWith("/")) return clean.slice(1);
  if (/^xl\//i.test(clean)) return clean;
  return `xl/${clean.replace(/^\.\//, "")}`;
}

function firstSheetPath(files: Map<string, Buffer>): string {
  const workbook = zipFile(files, "xl/workbook.xml");
  const rels = zipFile(files, "xl/_rels/workbook.xml.rels");
  if (workbook && rels) {
    const relXml = rels.toString("utf8");
    const relsById = new Map<string, { target: string; type: string }>();
    for (const rel of xmlBlocks(relXml, "Relationship")) {
      const id = xmlAttr(rel, "Id") || xmlAttr(rel, "id");
      const target = xmlAttr(rel, "Target");
      const type = xmlAttr(rel, "Type");
      if (id && target) relsById.set(id, { target, type });
    }
    for (const sheet of xmlBlocks(workbook.toString("utf8"), "sheet")) {
      const relId = xmlAttr(sheet, "id");
      const rel = relsById.get(relId);
      if (!rel) continue;
      if (rel.type && !/worksheet/i.test(rel.type)) continue;
      const path = resolveSheetTarget(rel.target);
      if (zipFile(files, path)) return path;
    }
  }
  const fallback = [...files.keys()].find((name) => /^xl\/worksheets\/sheet1\.xml$/i.test(name.replace(/\\/g, "/")))
    || [...files.keys()].find((name) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(name.replace(/\\/g, "/")));
  if (!fallback) throw new Error("xlsx_no_sheet");
  return fallback;
}

export function campaignXlsxErrorMessage(code: string): string | null {
  if (code === "xlsx_empty" || code === "list_empty") {
    return "A lista não tem números para conferir. Confira a planilha ou cole os telefones.";
  }
  if (code === "xlsx_no_sheet") {
    return "Não achei a primeira aba da planilha. Salve o arquivo de novo como .xlsx.";
  }
  if (code === "xlsx_unsupported") {
    return "Este XLSX usa um formato que o leitor não abre. Salve de novo como .xlsx ou envie um CSV.";
  }
  if (code.startsWith("xlsx_")) {
    return "Não foi possível ler o arquivo XLSX. Envie de novo o .xlsx ou um CSV.";
  }
  return null;
}

export function parseCampaignXlsx(buffer: Buffer): string[][] {
  const files = unzipEntries(buffer);
  const sheetName = firstSheetPath(files);
  const sheet = zipFile(files, sheetName);
  if (!sheet) throw new Error("xlsx_no_sheet");
  const shared = zipFile(files, "xl/sharedStrings.xml");
  const strings = shared ? sharedStrings(shared.toString("utf8")) : [];
  const rows = sheetRows(sheet.toString("utf8"), strings);
  if (rows.length === 0) throw new Error("xlsx_empty");
  return rows;
}
