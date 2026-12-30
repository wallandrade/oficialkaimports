import assert from "node:assert/strict";
import test from "node:test";
import { deflateRawSync } from "node:zlib";
import { parseCampaignTable, previewCampaignContacts } from "./whatsapp-campaign-core";
import { parseCampaignXlsx } from "./whatsapp-campaign-xlsx";

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let i = 0; i < 8; i += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

type ZipEntry = { name: string; content: string; deflate?: boolean; dataDescriptor?: boolean };

function buildZip(entries: ZipEntry[]): Buffer {
  const chunks: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const raw = Buffer.from(entry.content, "utf8");
    const data = entry.deflate ? deflateRawSync(raw) : raw;
    const nameBuf = Buffer.from(entry.name, "utf8");
    const crc = crc32(raw);
    const method = entry.deflate ? 8 : 0;
    const flags = entry.dataDescriptor ? 0x8 : 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(entry.dataDescriptor ? 0 : crc, 14);
    local.writeUInt32LE(entry.dataDescriptor ? 0 : data.length, 18);
    local.writeUInt32LE(entry.dataDescriptor ? 0 : raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const descriptor = entry.dataDescriptor
      ? (() => {
        const buf = Buffer.alloc(16);
        buf.writeUInt32LE(0x08074b50, 0);
        buf.writeUInt32LE(crc, 4);
        buf.writeUInt32LE(data.length, 8);
        buf.writeUInt32LE(raw.length, 12);
        return buf;
      })()
      : Buffer.alloc(0);
    const localFull = Buffer.concat([local, nameBuf, data, descriptor]);
    chunks.push(localFull);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(Buffer.concat([central, nameBuf]));
    offset += localFull.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(centrals.length, 8);
  end.writeUInt16LE(centrals.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, centralBuf, end]);
}

function storedZip(files: Record<string, string>): Buffer {
  return buildZip(Object.entries(files).map(([name, content]) => ({ name, content })));
}

test("xlsx com telefone e nome entra na prévia", () => {
  const sheet = `<?xml version="1.0"?><worksheet><sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>telefone</t></is></c><c r="B1" t="inlineStr"><is><t>nome</t></is></c></row>
    <row r="2"><c r="A2" t="inlineStr"><is><t>21980666452</t></is></c><c r="B2" t="inlineStr"><is><t>Ka</t></is></c></row>
  </sheetData></worksheet>`;
  const zip = storedZip({ "xl/worksheets/sheet1.xml": sheet });
  const preview = previewCampaignContacts(parseCampaignTable(parseCampaignXlsx(zip)));
  assert.equal(preview.valid, 1);
  assert.equal(preview.contacts[0]?.phone, "5521980666452");
  assert.equal(preview.contacts[0]?.name, "Ka");
});

test("xlsx com prefixo de namespace, t=str e shared strings lê os números", () => {
  const sheet = `<x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheetData><x:row r="1"><x:c r="A1" s="1" t="s"><x:v>0</x:v></x:c><x:c r="B1" t="s"><x:v>1</x:v></x:c></x:row><x:row r="2"><x:c r="A2" t="str"><x:v>5521980666452</x:v></x:c><x:c r="B2" t="s"><x:v>2</x:v></x:c></x:row><x:row r="3"><x:c r="A3" t="str"><x:v>5511988887777</x:v></x:c><x:c r="B3"/></x:row></x:sheetData></x:worksheet>`;
  const shared = `<x:sst xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:si><x:t>Número</x:t></x:si><x:si><x:t>Código curto do país</x:t></x:si><x:si><x:r><x:t>B</x:t></x:r><x:r><x:t>R</x:t></x:r></x:si></x:sst>`;
  const zip = buildZip([
    { name: "xl/worksheets/sheet1.xml", content: sheet, deflate: true },
    { name: "xl/sharedStrings.xml", content: shared, deflate: true },
  ]);
  const preview = previewCampaignContacts(parseCampaignTable(parseCampaignXlsx(zip)));
  assert.equal(preview.total, 2);
  assert.equal(preview.valid, 2);
  assert.equal(preview.contacts[0]?.phone, "5521980666452");
  assert.equal(preview.contacts[1]?.phone, "5511988887777");
});

test("xlsx lê número, inlineStr rico e a primeira aba do workbook", () => {
  const workbook = `<x:workbook xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><x:sheets><x:sheet name="Lista" sheetId="2" r:id="rId2"/></x:sheets></x:workbook>`;
  const rels = `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/></Relationships>`;
  const sheet = `<worksheet><sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><r><t>tele</t></r><r><t>fone</t></r></is></c></row>
    <row r="2"><c r="A2"><v>21980666452</v></c><c r="B2"/></row>
  </sheetData></worksheet>`;
  const decoy = `<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>000</t></is></c></row></sheetData></worksheet>`;
  const zip = storedZip({
    "xl/workbook.xml": workbook,
    "xl/_rels/workbook.xml.rels": rels,
    "xl/worksheets/sheet1.xml": decoy,
    "xl/worksheets/sheet2.xml": sheet,
  });
  const preview = previewCampaignContacts(parseCampaignTable(parseCampaignXlsx(zip)));
  assert.equal(preview.valid, 1);
  assert.equal(preview.contacts[0]?.phone, "5521980666452");
});

test("xlsx com data descriptor no zip ainda abre a planilha", () => {
  const sheet = `<worksheet><sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>21980666452</t></is></c></row>
  </sheetData></worksheet>`;
  const zip = buildZip([{ name: "xl/worksheets/sheet1.xml", content: sheet, deflate: true, dataDescriptor: true }]);
  const preview = previewCampaignContacts(parseCampaignTable(parseCampaignXlsx(zip)));
  assert.equal(preview.valid, 1);
  assert.equal(preview.contacts[0]?.phone, "5521980666452");
});

test("xlsx sem linhas devolve erro em vez de lista vazia", () => {
  const sheet = `<worksheet><sheetData></sheetData></worksheet>`;
  const zip = storedZip({ "xl/worksheets/sheet1.xml": sheet });
  assert.throws(() => parseCampaignXlsx(zip), /xlsx_empty/);
});
