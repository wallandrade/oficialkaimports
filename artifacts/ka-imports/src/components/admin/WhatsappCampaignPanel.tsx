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
    consecutiveFailureThreshold: number;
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

const STATUS_BADGE: Record<string, { pill: string; dot: string }> = {
  scheduled: { pill: "border-sky-200 bg-sky-100 text-sky-800", dot: "bg-sky-500" },
  sending: { pill: "border-emerald-200 bg-emerald-100 text-emerald-800", dot: "bg-emerald-500 animate-pulse" },
  paused: { pill: "border-amber-200 bg-amber-100 text-amber-800", dot: "bg-amber-500" },
  completed: { pill: "border-slate-200 bg-slate-100 text-slate-600", dot: "bg-slate-400" },
  cancelled: { pill: "border-red-200 bg-red-100 text-red-700", dot: "bg-red-500" },
};

function StatusBadge({ status }: { status: string }) {
  const badge = STATUS_BADGE[status] || STATUS_BADGE.completed;
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-semibold ${badge.pill}`}>
      <span className={`h-2 w-2 rounded-full ${badge.dot}`} />
      {STATUS_LABEL[status] || status}
    </span>
  );
}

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
  const [showFinished, setShowFinished] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editWasSending, setEditWasSending] = useState(false);
  const [editName, setEditName] = useState("");
  const [editMessage, setEditMessage] = useState("");
  const [editBatchSize, setEditBatchSize] = useState("20");
  const [editBatchIntervalMinutes, setEditBatchIntervalMinutes] = useState("60");
  const [editDelayMinSeconds, setEditDelayMinSeconds] = useState("30");
  const [editDelayMaxSeconds, setEditDelayMaxSeconds] = useState("90");
  const [editWindowStart, setEditWindowStart] = useState("08:00");
  const [editWindowEnd, setEditWindowEnd] = useState("20:00");
  const [editFailureThreshold, setEditFailureThreshold] = useState("5");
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
    setEditing(false);
    setEditWasSending(false);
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

  async function beginEdit() {
    if (!detail) return;
    const campaign = detail.campaign;
    const wasSending = campaign.status === "sending";
    if (wasSending) {
      const ok = await mutate(campaign.id, "pause");
      if (!ok) return;
    }
    setEditName(campaign.name || "");
    setEditMessage(campaign.message);
    setEditBatchSize(String(campaign.batchSize));
    setEditBatchIntervalMinutes(String(campaign.batchIntervalMinutes));
    setEditDelayMinSeconds(String(campaign.delayMinSeconds));
    setEditDelayMaxSeconds(String(campaign.delayMaxSeconds));
    setEditWindowStart(campaign.windowStart);
    setEditWindowEnd(campaign.windowEnd);
    setEditFailureThreshold(String(campaign.consecutiveFailureThreshold));
    setEditWasSending(wasSending);
    setEditing(true);
  }

  async function cancelEdit() {
    const id = detail?.campaign.id;
    const resume = editWasSending;
    setEditing(false);
    setEditWasSending(false);
    if (resume && id) await mutate(id, "resume");
  }

  async function saveEdit() {
    if (!detail) return;
    const id = detail.campaign.id;
    const resume = editWasSending;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const res = await fetch(`/api/admin/whatsapp/campaigns/${id}`, {
        method: "PATCH",
        headers: authHeaders(),
        credentials: "include",
        body: JSON.stringify({
          name: editName,
          message: editMessage,
          batchSize: Number(editBatchSize),
          batchIntervalMinutes: Number(editBatchIntervalMinutes),
          delayMinSeconds: Number(editDelayMinSeconds),
          delayMaxSeconds: Number(editDelayMaxSeconds),
          windowStart: editWindowStart,
          windowEnd: editWindowEnd,
          consecutiveFailureThreshold: Number(editFailureThreshold),
        }),
      });
      const json = await res.json() as Detail & { message?: string };
      if (!res.ok) {
        setError(json.message || "Não foi possível salvar as alterações.");
        return;
      }
      setDetail(json);
      await load();
      setEditing(false);
      setEditWasSending(false);
      if (resume) {
        await mutate(id, "resume");
        setNotice("Disparo atualizado e retomado de onde parou. Quem já recebeu não recebe de novo.");
      } else {
        setNotice("Disparo atualizado. A mudança vale pra quem ainda está pendente.");
      }
    } finally {
      setBusy(false);
    }
  }

  async function mutate(id: string, action: "pause" | "resume" | "cancel"): Promise<boolean> {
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
        return false;
      }
      setDetail(json);
      await load();
      return true;
    } finally {
      setBusy(false);
    }
  }

  const campaignGroups = [
    { key: "active", title: "Em andamento", rows: campaigns.filter((c) => c.status === "sending" || c.status === "scheduled") },
    { key: "paused", title: "Pausadas", rows: campaigns.filter((c) => c.status === "paused") },
    { key: "finished", title: "Encerradas", rows: campaigns.filter((c) => c.status === "completed" || c.status === "cancelled") },
  ];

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
            O canal escolhido ainda não tem credencial da Z-API no servidor.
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
                Se a pessoa responder com uma palavra de sim, o canal escolhido manda o texto abaixo. Dá para preencher depois, mesmo com o disparo já agendado.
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
              A resposta automática funciona no Ka bot e no canal Principal. Troque o canal para ligar essa opção.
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
        {campaignGroups.map((group) => {
          if (group.rows.length === 0) return null;
          const isFinished = group.key === "finished";
          if (isFinished && !showFinished) {
            return (
              <button
                key={group.key}
                type="button"
                className="w-full text-left text-sm font-medium text-muted-foreground py-1"
                onClick={() => setShowFinished(true)}
              >
                {group.title} ({group.rows.length}) — mostrar
              </button>
            );
          }
          return (
            <div key={group.key} className="space-y-2">
              <div className="flex items-center justify-between">
                <h4 className="text-sm font-semibold text-muted-foreground">{group.title} ({group.rows.length})</h4>
                {isFinished ? (
                  <button type="button" className="text-sm text-muted-foreground" onClick={() => setShowFinished(false)}>
                    ocultar
                  </button>
                ) : null}
              </div>
              {group.rows.map((campaign) => (
                <button
                  key={campaign.id}
                  type="button"
                  className={`w-full text-left rounded-lg border px-3 py-2 hover:bg-muted/40 ${campaign.status === "cancelled" ? "opacity-60" : campaign.status === "completed" ? "opacity-75" : ""}`}
                  onClick={() => void openDetail(campaign.id)}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <strong className={campaign.status === "cancelled" ? "line-through" : ""}>{campaign.name || "Disparo"}</strong>
                    <StatusBadge status={campaign.status} />
                  </div>
                  <p className="text-sm text-muted-foreground">
                    Enviados {campaign.sent} · falhas {campaign.failed} · pendentes {campaign.pending} · próximo {formatWhen(campaign.nextSendAt)}
                  </p>
                  {campaign.pauseReason ? <p className="text-sm text-amber-700">{campaign.pauseReason}</p> : null}
                </button>
              ))}
            </div>
          );
        })}
      </section>

      {detail ? (
        <section className="bg-white rounded-xl border border-border/60 p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-semibold flex items-center gap-2">
              {detail.campaign.name || "Disparo"}
              <StatusBadge status={detail.campaign.status} />
            </h3>
            {!editing ? (
              <div className="flex gap-2">
                {detail.campaign.status === "scheduled" || detail.campaign.status === "sending" || detail.campaign.status === "paused" ? (
                  <Button type="button" variant="outline" disabled={busy} onClick={() => void beginEdit()}>Editar</Button>
                ) : null}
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
            ) : null}
          </div>
          {detail.campaign.pauseReason ? <p className="text-sm text-amber-700">{detail.campaign.pauseReason}</p> : null}
          {editing ? (
            <div className="rounded-lg border border-border/60 p-3 space-y-3">
              <h4 className="font-medium">Editar disparo</h4>
              <p className="text-sm text-muted-foreground">
                Quem já recebeu não recebe de novo: a edição vale só pra quem ainda está pendente.
                {editWasSending ? " O disparo foi pausado pra editar e retoma sozinho quando você salvar." : ""}
              </p>
              <label className="block text-sm">
                Nome interno
                <input className="mt-1 w-full rounded-md border px-3 py-2" value={editName} onChange={(e) => setEditName(e.target.value)} />
              </label>
              <label className="block text-sm">
                Mensagem (só texto, use {"{nome}"} se quiser)
                <textarea
                  className="mt-1 w-full min-h-28 rounded-md border px-3 py-2"
                  value={editMessage}
                  maxLength={4096}
                  onChange={(e) => setEditMessage(e.target.value)}
                />
                <span className="text-xs text-muted-foreground">{editMessage.length}/4096</span>
              </label>
              <div className="grid gap-3 md:grid-cols-2">
                <label className="block text-sm">
                  Mensagens por lote
                  <input className="mt-1 w-full rounded-md border px-3 py-2" value={editBatchSize} onChange={(e) => setEditBatchSize(e.target.value)} />
                </label>
                <label className="block text-sm">
                  Intervalo do lote (minutos)
                  <input className="mt-1 w-full rounded-md border px-3 py-2" value={editBatchIntervalMinutes} onChange={(e) => setEditBatchIntervalMinutes(e.target.value)} />
                </label>
                <label className="block text-sm">
                  Atraso mínimo (segundos)
                  <input className="mt-1 w-full rounded-md border px-3 py-2" value={editDelayMinSeconds} onChange={(e) => setEditDelayMinSeconds(e.target.value)} />
                </label>
                <label className="block text-sm">
                  Atraso máximo (segundos)
                  <input className="mt-1 w-full rounded-md border px-3 py-2" value={editDelayMaxSeconds} onChange={(e) => setEditDelayMaxSeconds(e.target.value)} />
                </label>
                <label className="block text-sm">
                  Janela início
                  <input type="time" className="mt-1 w-full rounded-md border px-3 py-2" value={editWindowStart} onChange={(e) => setEditWindowStart(e.target.value)} />
                </label>
                <label className="block text-sm">
                  Janela fim
                  <input type="time" className="mt-1 w-full rounded-md border px-3 py-2" value={editWindowEnd} onChange={(e) => setEditWindowEnd(e.target.value)} />
                </label>
                <label className="block text-sm">
                  Pausar após falhas seguidas
                  <input className="mt-1 w-full rounded-md border px-3 py-2" value={editFailureThreshold} onChange={(e) => setEditFailureThreshold(e.target.value)} />
                </label>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button type="button" disabled={busy} onClick={() => void saveEdit()}>Salvar alterações</Button>
                <Button type="button" variant="outline" disabled={busy} onClick={() => void cancelEdit()}>Cancelar edição</Button>
              </div>
            </div>
          ) : (
            <p className="text-sm whitespace-pre-wrap">{detail.campaign.message}</p>
          )}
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
                A resposta automática funciona no Ka bot e no canal Principal. Este disparo saiu por outro canal.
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
