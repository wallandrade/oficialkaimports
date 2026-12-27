import { useEffect, useState } from "react";
import { useLocation } from "wouter";
import { AppLayout } from "@/components/layout/AppLayout";
import { Button } from "@/components/ui/button";
import { useCart } from "@/store/use-cart";
import { clearStoredFlashOffer } from "@/lib/flash-offer";
import { MessageCircle, CheckCircle } from "lucide-react";
import { motion } from "framer-motion";
import { toast } from "sonner";
import { formatCurrency, openSellerWhatsAppChat, prefetchActiveSellerWhatsApp } from "@/lib/utils";
import { formatMotoboyHomePeriod, MOTOBOY_HOME_REMINDER } from "@/lib/motoboy-slot-hours";
import { buildTrackingMessage, type OrderInfo } from "@/lib/order-tracking-message";

export default function Success() {
  const [, setLocation] = useLocation();
  const { clearCart } = useCart();
  const [orderInfo, setOrderInfo] = useState<OrderInfo | null>(null);
  const sellerCode = (
    sessionStorage.getItem("sellerCode") || localStorage.getItem("sellerCode") || ""
  ).trim().toLowerCase();
  const homeHref = sellerCode ? `/${encodeURIComponent(sellerCode)}` : "/";

  useEffect(() => {
    clearStoredFlashOffer();
    clearCart();
    const raw = localStorage.getItem("successOrder");
    if (raw) {
      try { setOrderInfo(JSON.parse(raw)); } catch { /* ignore */ }
    }
    localStorage.removeItem("currentPix");
    localStorage.removeItem("successOrder");
  }, [clearCart]);

  // /success has no slug. Prefetch the seller saved from the link before the click.
  useEffect(() => {
    void prefetchActiveSellerWhatsApp();
  }, []);

  const handleTrackingClick = () => {
    const msg = orderInfo
      ? buildTrackingMessage(orderInfo, formatCurrency)
      : `Olá! Gostaria de acompanhar meu pedido.`;
    openSellerWhatsAppChat(msg, (message) => toast.error(message));
  };

  return (
    <AppLayout minimal>
      <div className="flex-1 flex items-center justify-center p-4">
        <div
          className="bg-card max-w-md w-full rounded-3xl shadow-2xl border border-border/50 p-8 md:p-12 text-center relative overflow-hidden animate-in fade-in slide-in-from-bottom-4 duration-700"
        >
          <div className="absolute -top-10 -left-10 w-32 h-32 bg-green-500/10 rounded-full blur-3xl"></div>
          <div className="absolute -bottom-10 -right-10 w-40 h-40 bg-primary/10 rounded-full blur-3xl"></div>

          <motion.div
            initial={{ scale: 0 }}
            animate={{ scale: 1 }}
            transition={{ delay: 0.3, type: "spring", damping: 12 }}
            className="relative w-32 h-32 mx-auto mb-8"
          >
            <div className="absolute inset-0 bg-green-100 rounded-full animate-pulse"></div>
            <div className="w-full h-full flex items-center justify-center relative z-10">
              <CheckCircle className="w-20 h-20 text-green-500" />
            </div>
          </motion.div>

          <h1 className="text-3xl font-display font-bold text-foreground mb-4">
            Pagamento Recebido!
          </h1>
          <p className="text-muted-foreground text-lg mb-2 leading-relaxed">
            Muito obrigado pela sua compra na KA Imports.
          </p>
          <p className="text-muted-foreground mb-8 leading-relaxed">
            Seu pedido já está sendo processado e em breve entraremos em contato.
          </p>
          {orderInfo && String(orderInfo.shippingType || "").toLowerCase().includes("motoboy") && orderInfo.motoboyDeliveryDate && (
            <p className="text-emerald-800 bg-emerald-50 border border-emerald-100 rounded-xl px-4 py-3 mb-6 text-sm">
              Entrega por motoboy: {(() => {
                const match = String(orderInfo.motoboyDeliveryDate).match(/^(\d{4})-(\d{2})-(\d{2})$/);
                const dateLabel = match ? `${match[3]}/${match[2]}/${match[1]}` : orderInfo.motoboyDeliveryDate;
                const period = formatMotoboyHomePeriod(orderInfo.motoboyDeliveryTime, orderInfo.motoboyDeliveryDurationHours);
                return `${dateLabel} ${period || orderInfo.motoboyDeliveryTime || "-"}. ${MOTOBOY_HOME_REMINDER}`;
              })()}
            </p>
          )}

          {orderInfo && Number(orderInfo.amountDueOnDelivery) >= 0.01 && (
            <p className="text-amber-900 bg-amber-50 border border-amber-200 rounded-xl px-4 py-3 mb-6 text-sm">
              Você pagou a entrega no Pix. Quando o motoboy chegar, falta pagar{" "}
              <span className="font-bold">{formatCurrency(Number(orderInfo.amountDueOnDelivery))}</span>.
            </p>
          )}

          <div className="space-y-4">
            <Button
              size="lg"
              className="w-full text-lg shadow-xl shadow-green-500/20 bg-green-500 hover:bg-green-600 border-none text-white"
              onClick={handleTrackingClick}
            >
              <MessageCircle className="w-5 h-5 mr-2" />
              Acompanhar Pedido via WhatsApp
            </Button>

            <Button
              variant="outline"
              size="lg"
              className="w-full text-lg"
              onClick={() => setLocation(homeHref)}
            >
              Voltar à Loja
            </Button>
          </div>
        </div>
      </div>
    </AppLayout>
  );
}
