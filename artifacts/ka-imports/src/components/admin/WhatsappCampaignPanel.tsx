import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  campaignAutoReplyChannelReady,
  campaignPreviewPayload,
  campaignScheduleBlocked,
  isCurrentPreviewRequest,
  type CampaignListFile,
} from "@/lib/whatsapp-campaign-preview";

type Channel = { key: string; label: string; ready: boolean; isDefault: boolean };
type CampaignRow = {
  id: string;
  name: string | null;
  status: string;
  instanceKey: string;
  scheduledAt: string | null;
  nextSendAt: string | null;
  pauseReason: string | null;
  sent: number;
  failed: number;
  pending: number;
  total: number;
};
type Preview = {
  total: number;
  valid: number;
  invalid: number;
  duplicates: number;
  rows: Array<{ raw: string; phone: string | null; name: string | null; ok: boolean; reason: string | null }>;
  contacts: Array<{ phone: string; name: string | null }>;
};
type Detail = {
  campaign: CampaignRow & {
    message: string;
    batchSize: number;
    batchIntervalMinutes: number;
    delayMinSeconds: number;
    delayMaxSeconds: number;
    windowStart: string;
    windowEnd: string;
    autoReplyEnabled: boolean;
    autoReplyMessage: string;
    autoReplyKeywords: string;
    repliesYes: number;
    repliesOther: number;
    autoReplySent: number;
    autoReplyFailed: number;
  };
  recipients: Array<{
    id: string;
    phone: string;
    name: string | null;
    status: string;
    lastError: string | null;
    sentAt: string | null;
    replyText: string | null;
    replyKind: string | null;
    autoReplyStatus: string | null;
    autoReplyError: string | null;
  }>;
};

const DEFAULT_YES_KEYWORDS = "sim, s, ss, quero, pode, manda, claro, quero sim, pode mandar, ok, 👍";

const REPLY_KIND_LABEL: Record<string, string> = {
  yes: "sim",
  other: "outra",
};

const AUTO_REPLY_STATUS_LABEL: Record<string, string> = {
  none: "—",
  pending: "aguardando envio",
  sending: "enviando",
  sent: "enviada",
  failed: "falhou",
  skipped: "não enviada",
  skipped_disabled: "aguardando ligar",
  waiting_text: "aguardando texto",
};

const STATUS_LABEL: Record<string, string> = {
  scheduled: "agendado",
  sending: "enviando",
  paused: "pausado",
  completed: "concluído",
  cancelled: "cancelado",
};

function authHeaders(): Record<string, string> {
  const token = sessionStorage.getItem("adminToken") || localStorage.getItem("adminToken") || "";
  return token
    ? { "Content-Type": "application/json", Authorization: `Bearer ${token}` }
    : { "Content-Type": "application/json" };
}

function formatWhen(value: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" });
}

function defaultScheduleLocal(): string {
  const now = new Date();
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (type: string) => parts.find((part) => part.type === type)?.value || "00";
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}`;
}

async function fileToPayload(file: File): Promise<{ fileName: string; fileBase64: string }> {
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return { fileName: file.name, fileBase64: btoa(binary) };
}

export function WhatsappCampaignPanel() {
  const [channels, setChannels] = useState<Channel[]>([]);
  const [campaigns, setCampaigns] = useState<CampaignRow[]>([]);
  const [name, setName] = useState("");
  const [text, setText] = useState("");
  const [message, setMessage] = useState("");
  const [instanceKey, setInstanceKey] = useState("ka_bot");
  const [scheduledAtLocal, setScheduledAtLocal] = useState(defaultScheduleLocal);
  const [batchSize, setBatchSize] = useState("20");
  const [batchIntervalMinutes, setBatchIntervalMinutes] = useState("60");
  const [delayMinSeconds, setDelayMinSeconds] = useState("30");
  const [delayMaxSeconds, setDelayMaxSeconds] = useState("90");
  const [windowStart, setWindowStart] = useState("08:00");
  const [windowEnd, setWindowEnd] = useState("20:00");
  const [failureThreshold, setFailureThreshold] = useState("5");
  const [autoReplyEnabled, setAutoReplyEnabled] = useState(false);
  const [autoReplyMessage, setAutoReplyMessage] = useState("");
  const [autoReplyKeywords, setAutoReplyKeywords] = useState(DEFAULT_YES_KEYWORDS);
  const [detailAutoReplyEnabled, setDetailAutoReplyEnabled] = useState(false);
  const [detailAutoReplyMessage, setDetailAutoReplyMessage] = useState("");
  const [detailAutoReplyKeywords, setDetailAutoReplyKeywords] = useState(DEFAULT_YES_KEYWORDS);
  const [testPhone, setTestPhone] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [previewSource, setPreviewSource] = useState<Record<string, unknown> | null>(null);
  const [listFile, setListFile] = useState<CampaignListFile | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [error, setError] = useState("");
  const [listError, setListError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const previewSeqRef = useRef(0);
  const previewAbortRef = useRef<AbortController | null>(null);
  const listEpochRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  function invalidatePreview() {
    previewSeqRef.current += 1;
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    setPreview(null);
    setPreviewSource(null);
    setListError("");
  }

  const selectedChannel = useMemo(
    () => channels.find((channel) => channel.key === instanceKey) || channels.find((channel) => channel.isDefault),
    [channels, instanceKey],
  );

  async function load() {
    const res = await fetch("/api/admin/whatsapp/campaigns", { headers: authHeaders(), credentials: "include" });
    if (!res.ok) {
      setError(res.status === 404 ? "Disparos agendados não estão disponíveis nesta loja." : "Não foi possível carregar os disparos.");
      return;
    }
    const json = await res.json() as { campaigns: CampaignRow[]; channels: Channel[] };
    setCampaigns(json.campaigns || []);
    setChannels(json.channels || []);
    setInstanceKey((current) => {
      if ((json.channels || []).some((channel) => channel.key === current)) return current;
      const preferred = (json.channels || []).find((channel) => channel.isDefault && channel.ready)
        || (json.channels || []).find((channel) => channel.ready)
        || (json.channels || []).find((channel) => channel.isDefault);
      return preferred?.key || current;
    });
  }

  useEffect(() => {
    void load();
  }, []);

  async function runPreview(payload: Record<string, unknown>) {
    const seq = previewSeqRef.current + 1;
    previewSeqRef.current = seq;
    previewAbortRef.current?.abort();
    const controller = new AbortController();
    previewAbortRef.current = controller;
    setBusy(true);
    setError("");
    setListError("");
    setPreview(null);
    setPreviewSource(null);
    try {
      const res = await fetch("/api/admin/whatsapp/campaigns/preview", {
        method: "POST",
        headers: authHeaders(),
        credentials: "include",
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const json = await res.json() as Preview & { message?: string };
      if (!isCurrentPreviewRequest(seq, previewSeqRef.current)) return;
      if (!res.ok) {
        setListError(json.message || "Não foi possível ler a lista.");
        return;
      }
      setPreview(json);
      setPreviewSource(payload);
    } catch (err) {
      if (!isCurrentPreviewRequest(seq, previewSeqRef.current)) return;
      if (err instanceof DOMException && err.name === "AbortError") return;
      setListError("Não foi possível ler a lista.");
    } finally {
      if (isCurrentPreviewRequest(seq, previewSeqRef.current)) setBusy(false);
    }
  }

  async function sendTest() {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const res = await fetch("/api/admin/whatsapp/campaigns/test", {
        method: "POST",
        headers: authHeaders(),
        credentials: "include",
        body: JSON.stringify({ phone: testPhone, message, instanceKey, name: "Teste" }),
      });
      const json = await res.json() as { message?: string };
      if (!res.ok) {
        setError(json.message || "O teste não saiu.");
        return;
      }
      setNotice("Mensagem de teste enviada.");
    } finally {
      setBusy(false);
    }
  }

  async function schedule() {
    if (campaignScheduleBlocked(preview) || !preview || !previewSource) {
      setError("Confira a lista antes de agendar.");
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const res = await fetch("/api/admin/whatsapp/campaigns", {
        method: "POST",
        headers: authHeaders(),
        credentials: "include",
        body: JSON.stringify({
          name,
          message,
          instanceKey,
          scheduledAtLocal,
          ...previewSource,
          contacts: preview.contacts,
          batchSize: Number(batchSize),
          batchIntervalMinutes: Number(batchIntervalMinutes),
          delayMinSeconds: Number(delayMinSeconds),
          delayMaxSeconds: Number(delayMaxSeconds),
          windowStart,
          windowEnd,
          consecutiveFailureThreshold: Number(failureThreshold),
          autoReplyEnabled: campaignAutoReplyChannelReady(instanceKey) ? autoReplyEnabled : false,
          autoReplyMessage,
          autoReplyKeywords,
        }),
      });
      const json = await res.json() as { message?: string };
      if (!res.ok) {
        setError(json.message || "Não foi possível agendar.");
        return;
      }
      setNotice("Disparo agendado.");
      setPreview(null);
      setPreviewSource(null);
      setListFile(null);
      setListError("");
      setText("");
      await load();
    } finally {
      setBusy(false);
    }
  }

  async function openDetail(id: string) {
    const res = await fetch(`/api/admin/whatsapp/campaigns/${id}`, { headers: authHeaders(), credentials: "include" });
    if (!res.ok) {
      setError("Não foi possível abrir o disparo.");
      return;
    }
    const json = await res.json() as Detail;
    setDetail(json);
    setDetailAutoReplyEnabled(Boolean(json.campaign.autoReplyEnabled));
    setDetailAutoReplyMessage(json.campaign.autoReplyMessage || "");
    setDetailAutoReplyKeywords(json.campaign.autoReplyKeywords || DEFAULT_YES_KEYWORDS);
  }

  async function saveAutoReply(id: string) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const res = await fetch(`/api/admin/whatsapp/campaigns/${id}/auto-reply`, {
        method: "PATCH",
        headers: authHeaders(),
        credentials: "include",
        body: JSON.stringify({
          autoReplyEnabled: detailAutoReplyEnabled,
          autoReplyMessage: detailAutoReplyMessage,
          autoReplyKeywords: detailAutoReplyKeywords,
        }),
      });
      const json = await res.json() as Detail & { message?: string };
      if (!res.ok) {
        setError(json.message || "Não foi possível salvar a resposta automática.");
        return;
      }
      setDetail(json);
      setNotice("Resposta automática salva.");
    } finally {
      setBusy(false);
    }
  }

  async function mutate(id: string, action: "pause" | "resume" | "cancel") {
    setBusy(true);
    setError("");
    try {
      const res = await fetch(`/api/admin/whatsapp/campaigns/${id}/${action}`, {
        method: "POST",
        headers: authHeaders(),
        credentials: "include",
      });
      const json = await res.json() as Detail & { message?: string };
      if (!res.ok) {
        setError(json.message || "Não foi possível atualizar o disparo.");
        return;
      }
      setDetail(json);
      await load();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold">Disparos agendados</h2>
        <p className="text-sm text-muted-foreground mt-1">
          Envio de texto pela Z-API, com ritmo lento para proteger o número. Horário de Brasília.
        </p>
      </div>

      {error ? <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</div> : null}
      {notice ? <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-700">{notice}</div> : null}

      <section className="bg-white rounded-xl border border-border/60 p-4 space-y-4">
        <h3 className="font-semibold">Novo disparo</h3>
        <label className="block text-sm">
          Nome interno
          <input className="mt-1 w-full rounded-md border px-3 py-2" value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label className="block text-sm">
          Canal de envio
          <select className="mt-1 w-full rounded-md border px-3 py-2" value={instanceKey} onChange={(e) => setInstanceKey(e.target.value)}>
            {channels.map((channel) => (
              <option key={channel.key} value={channel.key}>
                {channel.label}{channel.ready ? "" : " — sem credencial"}
              </option>
            ))}
          </select>
        </label>
        {selectedChannel && !selectedChannel.ready ? (
          <p className="text-sm text-amber-700">
            Preencha no servidor `ZAPI_KA_BOT_INSTANCE_ID`, `ZAPI_KA_BOT_TOKEN` e `ZAPI_KA_BOT_CLIENT_TOKEN` (ou `ZAPI_CLIENT_TOKEN`) para o Ka bot.
          </p>
        ) : null}

        <label className="block text-sm">
          Lista de números
          <textarea
            className="mt-1 w-full min-h-32 rounded-md border px-3 py-2 font-mono text-sm"
            placeholder={"Cole um número por linha, ou telefone,nome"}
            value={text}
            disabled={busy}
            onChange={(e) => {
              listEpochRef.current += 1;
              setListFile(null);
              setText(e.target.value);
              invalidatePreview();
            }}
          />
        </label>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="outline" disabled={busy} onClick={() => void runPreview(campaignPreviewPayload(text, listFile))}>Conferir lista</Button>
          <Button type="button" variant="outline" disabled={busy} onClick={() => fileInputRef.current?.click()}>
            Carregar planilha (CSV ou XLSX)
          </Button>
          <input
            ref={fileInputRef}
            type="file"
            className="hidden"
            disabled={busy}
            accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (!file) return;
              const epoch = listEpochRef.current + 1;
              listEpochRef.current = epoch;
              invalidatePreview();
              void fileToPayload(file).then((payload) => {
                if (epoch !== listEpochRef.current) return;
                setListFile(payload);
                setText("");
                void runPreview(payload);
              }).catch(() => {
                if (epoch !== listEpochRef.current) return;
                setListError("Não foi possível ler o arquivo.");
              });
            }}
          />
        </div>
        {listFile ? <p className="text-sm">Arquivo carregado: {listFile.fileName}</p> : null}
        {listError ? <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{listError}</div> : null}
        {preview ? (
          <div className="rounded-lg bg-muted/40 p-3 text-sm space-y-2">
            <p>Total {preview.total} · válidos {preview.valid} · inválidos {preview.invalid} · duplicados {preview.duplicates}</p>
            <div className="max-h-40 overflow-auto">
              {preview.rows.filter((row) => !row.ok).slice(0, 30).map((row, index) => (
                <p key={`${row.raw}-${index}`} className="text-red-700">{row.raw || "(vazio)"} — {row.reason}</p>
              ))}
            </div>
          </div>
        ) : null}

        <label className="block text-sm">
          Mensagem (só texto, use {"{nome}"} se quiser)
          <textarea
            className="mt-1 w-full min-h-28 rounded-md border px-3 py-2"
            value={message}
            maxLength={4096}
            onChange={(e) => setMessage(e.target.value)}
          />
          <span className="text-xs text-muted-foreground">{message.length}/4096</span>
        </label>

        <div className="rounded-lg border border-border/60 p-3 space-y-3">
          <h4 className="font-medium">Resposta automática</h4>
          {campaignAutoReplyChannelReady(instanceKey) ? (
            <>
              <p className="text-sm text-muted-foreground">
                Se a pessoa responder com uma palavra de sim, o Ka bot manda o texto abaixo. Dá para preencher depois, mesmo com o disparo já agendado.
              </p>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={autoReplyEnabled} onChange={(e) => setAutoReplyEnabled(e.target.checked)} />
                Ligar resposta automática
              </label>
              <label className="block text-sm">
                Texto da resposta (use {"{nome}"} se quiser)
                <textarea
                  className="mt-1 w-full min-h-24 rounded-md border px-3 py-2"
                  value={autoReplyMessage}
                  maxLength={4096}
                  onChange={(e) => setAutoReplyMessage(e.target.value)}
                  placeholder="Cole aqui o link do grupo ou a segunda mensagem"
                />
              </label>
              <label className="block text-sm">
                Palavras que contam como sim
                <input
                  className="mt-1 w-full rounded-md border px-3 py-2"
                  value={autoReplyKeywords}
                  onChange={(e) => setAutoReplyKeywords(e.target.value)}
                />
              </label>
            </>
          ) : (
            <p className="text-sm text-amber-700">
              A resposta automática só funciona no canal Ka bot. Troque o canal para ligar essa opção.
            </p>
          )}
        </div>

        <div className="grid gap-3 md:grid-cols-2">
          <label className="block text-sm">
            Início (Brasília)
            <input type="datetime-local" className="mt-1 w-full rounded-md border px-3 py-2" value={scheduledAtLocal} onChange={(e) => setScheduledAtLocal(e.target.value)} />
          </label>
          <label className="block text-sm">
            Número do teste
            <input className="mt-1 w-full rounded-md border px-3 py-2" value={testPhone} onChange={(e) => setTestPhone(e.target.value)} />
          </label>
          <label className="block text-sm">
            Mensagens por lote
            <input className="mt-1 w-full rounded-md border px-3 py-2" value={batchSize} onChange={(e) => setBatchSize(e.target.value)} />
          </label>
          <label className="block text-sm">
            Intervalo do lote (minutos)
            <input className="mt-1 w-full rounded-md border px-3 py-2" value={batchIntervalMinutes} onChange={(e) => setBatchIntervalMinutes(e.target.value)} />
          </label>
          <label className="block text-sm">
            Atraso mínimo (segundos)
            <input className="mt-1 w-full rounded-md border px-3 py-2" value={delayMinSeconds} onChange={(e) => setDelayMinSeconds(e.target.value)} />
          </label>
          <label className="block text-sm">
            Atraso máximo (segundos)
            <input className="mt-1 w-full rounded-md border px-3 py-2" value={delayMaxSeconds} onChange={(e) => setDelayMaxSeconds(e.target.value)} />
          </label>
          <label className="block text-sm">
            Janela início
            <input type="time" className="mt-1 w-full rounded-md border px-3 py-2" value={windowStart} onChange={(e) => setWindowStart(e.target.value)} />
          </label>
          <label className="block text-sm">
            Janela fim
            <input type="time" className="mt-1 w-full rounded-md border px-3 py-2" value={windowEnd} onChange={(e) => setWindowEnd(e.target.value)} />
          </label>
          <label className="block text-sm">
            Pausar após falhas seguidas
            <input className="mt-1 w-full rounded-md border px-3 py-2" value={failureThreshold} onChange={(e) => setFailureThreshold(e.target.value)} />
          </label>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" disabled={busy} onClick={() => void sendTest()}>Enviar teste</Button>
          <Button type="button" disabled={busy || campaignScheduleBlocked(preview) || !previewSource} onClick={() => void schedule()}>Agendar disparo</Button>
        </div>
      </section>

      <section className="bg-white rounded-xl border border-border/60 p-4 space-y-3">
        <h3 className="font-semibold">Campanhas</h3>
        {campaigns.length === 0 ? <p className="text-sm text-muted-foreground">Nenhum disparo ainda.</p> : null}
        <div className="space-y-2">
          {campaigns.map((campaign) => (
            <button
              key={campaign.id}
              type="button"
              className="w-full text-left rounded-lg border px-3 py-2 hover:bg-muted/40"
              onClick={() => void openDetail(campaign.id)}
            >
              <div className="flex flex-wrap justify-between gap-2">
                <strong>{campaign.name || "Disparo"}</strong>
                <span>{STATUS_LABEL[campaign.status] || campaign.status}</span>
              </div>
              <p className="text-sm text-muted-foreground">
                Enviados {campaign.sent} · falhas {campaign.failed} · pendentes {campaign.pending} · próximo {formatWhen(campaign.nextSendAt)}
              </p>
              {campaign.pauseReason ? <p className="text-sm text-amber-700">{campaign.pauseReason}</p> : null}
            </button>
          ))}
        </div>
      </section>

      {detail ? (
        <section className="bg-white rounded-xl border border-border/60 p-4 space-y-3">
          <div className="flex flex-wrap justify-between gap-2">
            <h3 className="font-semibold">{detail.campaign.name || "Disparo"} · {STATUS_LABEL[detail.campaign.status] || detail.campaign.status}</h3>
            <div className="flex gap-2">
              {detail.campaign.status === "scheduled" || detail.campaign.status === "sending" ? (
                <Button type="button" variant="outline" disabled={busy} onClick={() => void mutate(detail.campaign.id, "pause")}>Pausar</Button>
              ) : null}
              {detail.campaign.status === "paused" ? (
                <Button type="button" variant="outline" disabled={busy} onClick={() => void mutate(detail.campaign.id, "resume")}>Retomar</Button>
              ) : null}
              {detail.campaign.status !== "completed" && detail.campaign.status !== "cancelled" ? (
                <Button type="button" variant="outline" disabled={busy} onClick={() => void mutate(detail.campaign.id, "cancel")}>Cancelar</Button>
              ) : null}
            </div>
          </div>
          {detail.campaign.pauseReason ? <p className="text-sm text-amber-700">{detail.campaign.pauseReason}</p> : null}
          <p className="text-sm whitespace-pre-wrap">{detail.campaign.message}</p>
          <p className="text-sm text-muted-foreground">
            Respostas sim {detail.campaign.repliesYes || 0} · outras {detail.campaign.repliesOther || 0} · automáticas enviadas {detail.campaign.autoReplySent || 0} · falhas da automática {detail.campaign.autoReplyFailed || 0}
          </p>
          <div className="rounded-lg border border-border/60 p-3 space-y-3">
            <h4 className="font-medium">Resposta automática</h4>
            {campaignAutoReplyChannelReady(detail.campaign.instanceKey) ? (
              <>
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={detailAutoReplyEnabled} onChange={(e) => setDetailAutoReplyEnabled(e.target.checked)} />
                  Ligar resposta automática
                </label>
                <label className="block text-sm">
                  Texto da resposta (use {"{nome}"} se quiser)
                  <textarea
                    className="mt-1 w-full min-h-24 rounded-md border px-3 py-2"
                    value={detailAutoReplyMessage}
                    maxLength={4096}
                    onChange={(e) => setDetailAutoReplyMessage(e.target.value)}
                  />
                </label>
                <label className="block text-sm">
                  Palavras que contam como sim
                  <input
                    className="mt-1 w-full rounded-md border px-3 py-2"
                    value={detailAutoReplyKeywords}
                    onChange={(e) => setDetailAutoReplyKeywords(e.target.value)}
                  />
                </label>
                <Button type="button" disabled={busy} onClick={() => void saveAutoReply(detail.campaign.id)}>Salvar resposta automática</Button>
              </>
            ) : (
              <p className="text-sm text-amber-700">
                A resposta automática só funciona no canal Ka bot. Este disparo saiu por outro canal.
              </p>
            )}
          </div>
          <div className="max-h-80 overflow-auto text-sm">
            <table className="w-full">
              <thead>
                <tr className="text-left text-muted-foreground">
                  <th className="py-1">Número</th>
                  <th>Nome</th>
                  <th>Status</th>
                  <th>Erro</th>
                  <th>Resposta</th>
                  <th>Automática</th>
                </tr>
              </thead>
              <tbody>
                {detail.recipients.map((row) => (
                  <tr key={row.id} className="border-t">
                    <td className="py-1">{row.phone}</td>
                    <td>{row.name || "—"}</td>
                    <td>{row.status}</td>
                    <td>{row.lastError || "—"}</td>
                    <td>{row.replyText ? `${REPLY_KIND_LABEL[row.replyKind || ""] || row.replyKind}: ${row.replyText}` : "—"}</td>
                    <td>{row.autoReplyStatus ? (AUTO_REPLY_STATUS_LABEL[row.autoReplyStatus] || row.autoReplyStatus) : "—"}{row.autoReplyError ? ` (${row.autoReplyError})` : ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}
    </div>
  );
}
