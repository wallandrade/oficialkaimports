/**
 * Leitura dos Pix recebidos no Inter pelo Banco MCP (lib/banco-mcp-sync.ts).
 *
 * Liga sozinho quando a chave do Banco MCP está no ambiente (variável
 * BANCO_MCP_API_KEY). Para desligar, ponha 0 na variável BANCO_MCP_PIX.
 * Intervalo: BANCO_MCP_SYNC_INTERVAL_MS (mínimo e padrão 1 min).
 * Recusa por limite (429) ou plano (402) pausa as leituras um tempo.
 *
 * NUNCA confirma pagamento: só grava "Depósito confirmado 100%" nos pedidos
 * de Pix pela chave da loja cujo valor exato chegou.
 */

import { bancoMcpBackoffMs, bancoMcpConfig } from "./lib/banco-mcp-pix";
import { runBancoMcpSync } from "./lib/banco-mcp-sync";

const START_DELAY_MS = 90 * 1000;

let running = false;
let pausedUntil = 0;

async function runOnce(): Promise<void> {
  const config = bancoMcpConfig();
  if (!config || running) return;
  if (Date.now() < pausedUntil) return;
  running = true;
  try {
    const result = await runBancoMcpSync(config);
    if (!result.ok && result.reason !== "lock_busy") {
      const pause = bancoMcpBackoffMs(result.reason, result.retryAfterSeconds);
      if (pause > 0) pausedUntil = Date.now() + pause;
      console.log(`[Banco MCP][Pix] leitura não concluída: ${result.reason}${pause > 0 ? `; pausa de ${Math.round(pause / 60000)} min` : ""}`);
    }
  } catch (err) {
    console.error("[Banco MCP][Pix] erro na leitura:", err instanceof Error ? err.message : "unknown");
  } finally {
    running = false;
  }
}

export function startBancoMcpPixJob(): void {
  const config = bancoMcpConfig();
  if (!config) {
    console.log("[Banco MCP][Pix] leitura desligada (sem BANCO_MCP_API_KEY).");
    return;
  }
  console.log(`[Banco MCP][Pix] leitura dos Pix do Inter a cada ${Math.round(config.intervalMs / 60000)} min, últimos ${config.lookbackDays} dia(s).`);
  setTimeout(() => void runOnce(), START_DELAY_MS);
  setInterval(() => void runOnce(), config.intervalMs);
}
