import { useEffect, useMemo, useState } from "react";
import { AppLayout } from "@/components/layout/AppLayout";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";
import { AlertCircle, CheckCircle2, ImagePlus, Loader2, Search, ShieldAlert, ShoppingBag } from "lucide-react";
import { formatCurrency } from "@/lib/utils";
import { getCheckoutSecurityHeaders } from "@/lib/checkout-security";
import {
  canReship,
  insuranceCoversProblem,
  parseInsurancePlan,
  type InsuranceProblem,
} from "@/lib/checkout-insurance";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

type SupportOrderItem = {
  name: string;
  quantity: number;
  image?: string | null;
};

type SupportOrder = {
  id: string;
  orderNumber?: number | null;
  clientName: string;
  total: number;
  status: string;
  createdAt: string;
  products: SupportOrderItem[];
  isReshipChild?: boolean;
  includeInsurance?: boolean;
  insurancePlan?: string | null;
  insuranceClaimStatus?: string;
  insuranceReshipCount?: number;
};

type AddressChangePayload = {
  cep: string;
  street: string;
  number: string;
  complement?: string;
  neighborhood: string;
  city: string;
  state: string;
};

function digitsOnly(value: string): string {
  return value.replace(/\D/g, "");
}

function formatCpf(value: string): string {
  const digits = digitsOnly(value).slice(0, 11);
  return digits
    .replace(/(\d{3})(\d)/, "$1.$2")
    .replace(/(\d{3})(\d)/, "$1.$2")
    .replace(/(\d{3})(\d{1,2})$/, "$1-$2");
}

function formatDateBR(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "-";
  return date.toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" });
}

function formatCep(value: string): string {
  const digits = digitsOnly(value).slice(0, 8);
  if (digits.length <= 5) return digits;
  return `${digits.slice(0, 5)}-${digits.slice(5)}`;
}

export default function Support() {
  const [cpf, setCpf] = useState("");
  const [lookupLoading, setLookupLoading] = useState(false);
  const [orders, setOrders] = useState<SupportOrder[]>([]);
  const [selectedOrderId, setSelectedOrderId] = useState<string>("");
  const [trackingCode, setTrackingCode] = useState("");
  const [description, setDescription] = useState("");
  const [problemType, setProblemType] = useState<"missing_items" | "extravio" | "apreensao">("missing_items");
  const [insuranceChoice, setInsuranceChoice] = useState<"choose_reship" | "choose_refund">("choose_reship");
  const [imageData, setImageData] = useState<string | null>(null);
  const [wantsAddressChange, setWantsAddressChange] = useState(false);
  const [newAddress, setNewAddress] = useState<AddressChangePayload>({
    cep: "",
    street: "",
    number: "",
    complement: "",
    neighborhood: "",
    city: "",
    state: "",
  });
  const [cepLoading, setCepLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [ticketId, setTicketId] = useState<string | null>(null);

  const selectedOrder = useMemo(
    () => orders.find((order) => order.id === selectedOrderId) ?? null,
    [orders, selectedOrderId],
  );
  const selectedPlan = useMemo(
    () => parseInsurancePlan(selectedOrder?.includeInsurance, selectedOrder?.insurancePlan),
    [selectedOrder],
  );

  useEffect(() => {
    if (!selectedOrder) return;
    if (problemType !== "missing_items" && !insuranceCoversProblem(selectedPlan, problemType)) {
      setProblemType("missing_items");
    }
  }, [selectedOrder, selectedPlan, problemType]);

  const handleLookup = async () => {
    const cpfDigits = digitsOnly(cpf);
    if (cpfDigits.length !== 11) {
      toast.error("Informe um CPF valido.");
      return;
    }

    setLookupLoading(true);
    try {
      const res = await fetch(`${BASE}/api/support/orders-by-cpf`, {
        method: "POST",
        headers: await getCheckoutSecurityHeaders(),
        body: JSON.stringify({ cpf: cpfDigits }),
      });
      const data = (await res.json()) as { orders?: SupportOrder[]; message?: string };
      if (!res.ok) {
        toast.error(data.message || "Nao foi possivel localizar pedidos.");
        return;
      }

      const found = data.orders || [];
      setOrders(found);
      setSelectedOrderId(found.length === 1 ? found[0].id : "");

      if (found.length === 0) {
        toast.info("Nao encontramos pedidos pagos para este CPF.");
      } else if (found.length === 1) {
        toast.success("Pedido localizado. Agora descreva o problema.");
      } else {
        toast.success("Escolha o pedido que voce quer reportar.");
      }
    } catch {
      toast.error("Erro de conexao ao buscar pedidos.");
    } finally {
      setLookupLoading(false);
    }
  };

  const handleImageUpload = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      toast.error("Envie apenas imagem (JPG ou PNG).");
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      toast.error("Imagem muito grande. Maximo 5MB.");
      return;
    }

    const reader = new FileReader();
    reader.onload = (e) => {
      setImageData((e.target?.result as string) || null);
    };
    reader.readAsDataURL(file);
  };

  const handleAddressCepChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const formatted = formatCep(event.target.value);
    setNewAddress((prev) => ({ ...prev, cep: formatted }));

    const rawCep = digitsOnly(formatted);
    if (rawCep.length !== 8) return;

    setCepLoading(true);
    try {
      const res = await fetch(`https://viacep.com.br/ws/${rawCep}/json/`);
      const data = (await res.json()) as {
        erro?: boolean;
        logradouro?: string;
        bairro?: string;
        localidade?: string;
        uf?: string;
      };

      if (!data.erro) {
        setNewAddress((prev) => ({
          ...prev,
          street: data.logradouro || prev.street,
          neighborhood: data.bairro || prev.neighborhood,
          city: data.localidade || prev.city,
          state: data.uf || prev.state,
        }));

        if (!data.logradouro) {
          toast.info("CEP encontrado, mas sem rua cadastrada. Preencha o endereco manualmente.");
        }
      } else {
        toast.error("CEP nao encontrado. Preencha o endereco manualmente.");
      }
    } catch {
      toast.error("Erro ao consultar CEP. Preencha o endereco manualmente.");
    } finally {
      setCepLoading(false);
    }
  };

  const submitTicket = async () => {
    const cpfDigits = digitsOnly(cpf);
    if (!selectedOrderId) {
      toast.error("Selecione o pedido correto.");
      return;
    }
    if (cpfDigits.length !== 11) {
      toast.error("CPF invalido.");
      return;
    }
    if (description.trim().length < 10) {
      toast.error("Descreva o problema com pelo menos 10 caracteres.");
      return;
    }
    if (trackingCode.trim().length < 6) {
      toast.error("Informe o numero de rastreio (minimo 6 caracteres).");
      return;
    }
    if (problemType !== "missing_items" && !insuranceCoversProblem(selectedPlan, problemType)) {
      toast.error(
        selectedPlan === "none"
          ? "Seu pedido não foi comprado com seguro. Não tem opção de reenvio."
          : "Este plano não cobre este tipo de chamado.",
      );
      return;
    }

    let addressChange: AddressChangePayload | null = null;
    if (wantsAddressChange) {
      const cepDigits = digitsOnly(newAddress.cep);
      const state = String(newAddress.state || "").trim().toUpperCase();
      if (
        cepDigits.length !== 8
        || !String(newAddress.street || "").trim()
        || !String(newAddress.number || "").trim()
        || !String(newAddress.neighborhood || "").trim()
        || !String(newAddress.city || "").trim()
        || state.length !== 2
      ) {
        toast.error("Preencha o novo endereco completo (CEP, rua, numero, bairro, cidade e UF).");
        return;
      }

      addressChange = {
        cep: cepDigits,
        street: String(newAddress.street || "").trim(),
        number: String(newAddress.number || "").trim(),
        complement: String(newAddress.complement || "").trim(),
        neighborhood: String(newAddress.neighborhood || "").trim(),
        city: String(newAddress.city || "").trim(),
        state,
      };
    }

    setSubmitting(true);
    try {
      const res = await fetch(`${BASE}/api/support/tickets`, {
        method: "POST",
        headers: await getCheckoutSecurityHeaders(),
        body: JSON.stringify({
          cpf: cpfDigits,
          orderId: selectedOrderId,
          trackingCode: trackingCode.trim(),
          description: description.trim(),
          problemType,
          insuranceChoice: problemType === "missing_items" ? undefined : insuranceChoice,
          imageData,
          addressChange,
        }),
      });
      const data = (await res.json()) as { ok?: boolean; ticketId?: string; message?: string };
      if (!res.ok || !data.ok) {
        toast.error(data.message || "Nao foi possivel abrir o chamado.");
        return;
      }
      setTicketId(data.ticketId || "");
      toast.success("Chamado aberto com sucesso.");
    } catch {
      toast.error("Erro de conexao ao enviar chamado.");
    } finally {
      setSubmitting(false);
    }
  };

  const restart = () => {
    setOrders([]);
    setSelectedOrderId("");
    setTrackingCode("");
    setDescription("");
    setImageData(null);
    setWantsAddressChange(false);
    setNewAddress({
      cep: "",
      street: "",
      number: "",
      complement: "",
      neighborhood: "",
      city: "",
      state: "",
    });
    setTicketId(null);
  };

  return (
    <AppLayout>
      <div className="min-h-screen bg-gradient-to-b from-amber-50 to-white py-8">
        <div className="mx-auto w-full max-w-3xl px-4">
          <div className="rounded-3xl border border-amber-200 bg-white shadow-sm p-6 sm:p-8">
            <div className="mb-6">
              <p className="text-xs font-semibold uppercase tracking-wide text-amber-700">Suporte de Entrega</p>
              <h1 className="mt-2 text-2xl font-bold text-slate-900">Reportar problema no pedido</h1>
              <p className="mt-2 text-sm text-slate-600">
                Informe seu CPF para localizar seu pedido, escolha a compra correta e descreva o problema.
              </p>
            </div>

            {ticketId ? (
              <div className="rounded-2xl border border-green-200 bg-green-50 p-5 space-y-3">
                <div className="flex items-start gap-3">
                  <CheckCircle2 className="w-5 h-5 text-green-600 mt-0.5" />
                  <div>
                    <p className="font-semibold text-green-800">Chamado enviado</p>
                    <p className="text-sm text-green-700">Protocolo: {ticketId}</p>
                  </div>
                </div>
                <p className="text-sm text-green-700">
                  Nosso time vai analisar e retornar pelo canal cadastrado no pedido.
                </p>
                <Button variant="outline" onClick={restart}>Abrir novo chamado</Button>
              </div>
            ) : (
              <div className="space-y-6">
                <div className="rounded-2xl border border-slate-200 p-4 sm:p-5 space-y-3">
                  <p className="text-sm font-semibold text-slate-800">1. Identificacao</p>
                  <div className="flex flex-col sm:flex-row gap-2">
                    <input
                      value={cpf}
                      onChange={(e) => setCpf(formatCpf(e.target.value))}
                      placeholder="CPF do titular do pedido"
                      className="h-11 flex-1 rounded-xl border border-slate-300 px-3 text-sm outline-none focus:border-amber-500"
                    />
                    <Button onClick={handleLookup} disabled={lookupLoading} className="h-11 gap-2">
                      {lookupLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Search className="w-4 h-4" />}
                      Buscar pedidos
                    </Button>
                  </div>
                </div>

                {orders.length > 0 && (
                  <div className="rounded-2xl border border-slate-200 p-4 sm:p-5 space-y-3">
                    <p className="text-sm font-semibold text-slate-800">2. Escolha a compra com problema</p>
                    <div className="space-y-2 max-h-96 overflow-y-auto pr-1">
                      {orders.map((order) => (
                        <button
                          key={order.id}
                          type="button"
                          onClick={() => setSelectedOrderId(order.id)}
                          className={`w-full text-left rounded-xl border px-3 py-3 transition ${
                            selectedOrderId === order.id
                              ? "border-amber-500 bg-amber-50"
                              : "border-slate-200 bg-white hover:border-slate-300"
                          }`}
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div>
                              <p className="text-sm font-semibold text-slate-900">{order.orderNumber ? `Pedido #${order.orderNumber}` : `Pedido de ${formatDateBR(order.createdAt)}`}</p>
                              <p className="text-xs text-slate-500">{formatDateBR(order.createdAt)} - {order.clientName}</p>
                            </div>
                            <span className="text-xs font-semibold rounded-full bg-slate-100 px-2 py-1 text-slate-700">
                              {formatCurrency(order.total)}
                            </span>
                          </div>
                          <div className="mt-2 space-y-2">
                            {order.products.slice(0, 3).map((product, idx) => {
                              const image = String(product.image || "").trim();
                              return (
                                <div key={`${order.id}-${idx}`} className="flex items-center gap-2">
                                  {image ? (
                                    <img
                                      src={image}
                                      alt={product.name}
                                      className="h-12 w-12 rounded-lg object-cover border border-slate-200 shrink-0 bg-white"
                                      loading="lazy"
                                    />
                                  ) : (
                                    <span className="h-12 w-12 rounded-lg border border-slate-200 bg-slate-100 shrink-0 inline-flex items-center justify-center">
                                      <ShoppingBag className="w-4 h-4 text-slate-400" />
                                    </span>
                                  )}
                                  <span className="text-xs text-slate-600 leading-snug">
                                    {product.quantity}x {product.name}
                                  </span>
                                </div>
                              );
                            })}
                            {order.products.length > 3 && (
                              <span className="text-xs text-slate-500">+{order.products.length - 3} itens</span>
                            )}
                          </div>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {selectedOrder && (
                  <div className="rounded-2xl border border-slate-200 p-4 sm:p-5 space-y-3">
                    <p className="text-sm font-semibold text-slate-800">3. Tipo do problema</p>
                    {selectedPlan === "none" && (
                      <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
                        Seu pedido não foi comprado com seguro. Não tem opção de reenvio.
                      </div>
                    )}
                    <div className="space-y-2">
                      {([
                        { id: "missing_items" as const, label: "Veio faltando item", reshipOption: false },
                        { id: "extravio" as const, label: "Sumiu / roubaram (extravio)", reshipOption: true },
                        { id: "apreensao" as const, label: "Apreensão / quebrado", reshipOption: true },
                      ]).map((option) => {
                        const blocked = option.reshipOption && !canReship(selectedPlan, option.id as InsuranceProblem);
                        return (
                          <label
                            key={option.id}
                            className={`flex items-center gap-2 text-sm ${blocked ? "cursor-not-allowed text-slate-400" : "cursor-pointer"}`}
                          >
                            <input
                              type="radio"
                              name="problemType"
                              checked={problemType === option.id}
                              disabled={blocked}
                              onChange={() => {
                                if (blocked) {
                                  toast.error(
                                    selectedPlan === "none"
                                      ? "Seu pedido não foi comprado com seguro. Não tem opção de reenvio."
                                      : "Este plano não cobre este tipo de chamado.",
                                  );
                                  return;
                                }
                                setProblemType(option.id);
                              }}
                            />
                            {option.label}
                          </label>
                        );
                      })}
                    </div>
                    {problemType !== "missing_items" && selectedPlan === "full" && (
                      <div className="rounded-xl border border-slate-200 p-3 space-y-2">
                        <p className="text-xs font-semibold text-slate-700">Se o seguro cobrir, o que você prefere?</p>
                        <label className="flex items-center gap-2 text-sm cursor-pointer">
                          <input type="radio" checked={insuranceChoice === "choose_reship"} onChange={() => setInsuranceChoice("choose_reship")} />
                          1 reenvio (loja paga o frete)
                        </label>
                        <label className="flex items-center gap-2 text-sm cursor-pointer">
                          <input type="radio" checked={insuranceChoice === "choose_refund"} onChange={() => setInsuranceChoice("choose_refund")} />
                          Estorno do subtotal na carteira (seguro não volta)
                        </label>
                      </div>
                    )}
                    {problemType === "extravio" && selectedPlan === "reduced" && (
                      <p className="text-xs text-slate-600">Plano reduzido: só 1 reenvio. Não devolve o produto.</p>
                    )}
                    <p className="text-sm font-semibold text-slate-800">4. Descreva o problema</p>
                    <textarea
                      value={description}
                      onChange={(e) => setDescription(e.target.value)}
                      placeholder="Explique o que aconteceu com sua entrega."
                      rows={5}
                      className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm outline-none focus:border-amber-500"
                    />
                    <p className="text-sm font-semibold text-slate-800 mt-4">5. Numero de rastreio</p>
                    <input
                      value={trackingCode}
                      onChange={(e) => setTrackingCode(e.target.value)}
                      placeholder="Numero de rastreio do pedido"
                      className="h-11 w-full rounded-xl border border-slate-300 px-3 text-sm outline-none focus:border-amber-500"
                    />
                    <p className="text-xs text-slate-500">Informe o codigo de rastreio para agilizar o atendimento.</p>

                    <label className="block">
                      <span className="mb-1.5 inline-flex items-center gap-1.5 text-xs font-semibold text-slate-700">
                        <ImagePlus className="w-3.5 h-3.5" /> Anexar imagem (opcional)
                      </span>
                      <input type="file" accept="image/*" onChange={handleImageUpload} className="block w-full text-sm" />
                    </label>

                    {imageData && (
                      <div className="rounded-xl border border-slate-200 p-2">
                        <img src={imageData} alt="Comprovacao do problema" className="max-h-64 rounded-lg object-contain mx-auto" />
                      </div>
                    )}

                    <div className="rounded-xl border border-slate-200 p-3 space-y-3">
                      <label className="flex items-center gap-2 text-sm font-medium text-slate-800 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={wantsAddressChange}
                          onChange={(e) => setWantsAddressChange(e.target.checked)}
                          className="rounded"
                        />
                        Quero alterar o endereco de entrega deste pedido
                      </label>

                      {wantsAddressChange && (
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          <input
                            value={newAddress.cep}
                            onChange={handleAddressCepChange}
                            placeholder="CEP"
                            className="h-10 rounded-lg border border-slate-300 px-3 text-sm outline-none focus:border-amber-500"
                          />
                          <input
                            value={newAddress.state}
                            onChange={(e) => setNewAddress((prev) => ({ ...prev, state: String(e.target.value || "").toUpperCase().slice(0, 2) }))}
                            placeholder="UF"
                            className="h-10 rounded-lg border border-slate-300 px-3 text-sm outline-none focus:border-amber-500"
                          />
                          <input
                            value={newAddress.street}
                            onChange={(e) => setNewAddress((prev) => ({ ...prev, street: e.target.value }))}
                            placeholder="Rua"
                            className="h-10 rounded-lg border border-slate-300 px-3 text-sm outline-none focus:border-amber-500 sm:col-span-2"
                          />
                          <input
                            value={newAddress.number}
                            onChange={(e) => setNewAddress((prev) => ({ ...prev, number: e.target.value }))}
                            placeholder="Numero"
                            className="h-10 rounded-lg border border-slate-300 px-3 text-sm outline-none focus:border-amber-500"
                          />
                          <input
                            value={newAddress.complement || ""}
                            onChange={(e) => setNewAddress((prev) => ({ ...prev, complement: e.target.value }))}
                            placeholder="Complemento (opcional)"
                            className="h-10 rounded-lg border border-slate-300 px-3 text-sm outline-none focus:border-amber-500"
                          />
                          <input
                            value={newAddress.neighborhood}
                            onChange={(e) => setNewAddress((prev) => ({ ...prev, neighborhood: e.target.value }))}
                            placeholder="Bairro"
                            className="h-10 rounded-lg border border-slate-300 px-3 text-sm outline-none focus:border-amber-500"
                          />
                          <input
                            value={newAddress.city}
                            onChange={(e) => setNewAddress((prev) => ({ ...prev, city: e.target.value }))}
                            placeholder="Cidade"
                            className="h-10 rounded-lg border border-slate-300 px-3 text-sm outline-none focus:border-amber-500"
                          />
                        </div>
                      )}
                      {wantsAddressChange && cepLoading && (
                        <p className="text-xs text-slate-500 inline-flex items-center gap-1.5">
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          Buscando endereco pelo CEP...
                        </p>
                      )}
                    </div>

                    <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800 flex items-start gap-2">
                      <ShieldAlert className="w-4 h-4 mt-0.5" />
                      Cada chamado fica vinculado ao pedido selecionado, evitando confusao para clientes com varias compras.
                    </div>

                    <div className="flex flex-wrap gap-2">
                      <Button variant="outline" onClick={() => setSelectedOrderId("")}>Trocar pedido</Button>
                      <Button onClick={submitTicket} disabled={submitting} className="gap-2">
                        {submitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <AlertCircle className="w-4 h-4" />}
                        Enviar chamado
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </AppLayout>
  );
}
