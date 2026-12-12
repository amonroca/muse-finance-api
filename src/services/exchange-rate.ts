import Decimal from 'decimal.js';
import { FinanceRepository } from '../repositories/finance';

interface PtaxResponse {
  value?: Array<{ cotacaoVenda: number }>;
}

interface ExchangeRateStore {
  getExchangeRate(date: string): Promise<string | null>;
  saveExchangeRate(date: string, rate: string): Promise<void>;
}

export class ExchangeRateService {
  private readonly cache = new Map<string, string>();

  constructor(private readonly store: ExchangeRateStore = new FinanceRepository()) {}

  private async fetchVenda(date: Date): Promise<string | null> {
    const isoDate = date.toISOString().slice(0, 10);
    const cacheKey = isoDate;
    const cached = this.cache.get(cacheKey);
    if (cached) return cached;

    try {
      const persisted = await this.store.getExchangeRate(cacheKey);
      if (persisted && new Decimal(persisted).isFinite() && new Decimal(persisted).gt(0)) {
        this.cache.set(cacheKey, persisted);
        return persisted;
      }
    } catch (error) {
      console.warn('Cache de câmbio indisponível (migração 007 aplicada?)', error instanceof Error ? error.message : 'erro desconhecido');
    }

    const bcbDate = `${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}-${date.getUTCFullYear()}`;
    const url = `https://olinda.bcb.gov.br/olinda/servico/PTAX/versao/v1/odata/CotacaoMoedaDia(moeda=@moeda,dataCotacao=@data)?@moeda='USD'&@data='${bcbDate}'&$format=json`;
    const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error(`Falha ao consultar cotacao USD/BRL (${response.status})`);
    const payload = await response.json() as PtaxResponse;
    const value = payload.value?.[0]?.cotacaoVenda;
    if (!value || !Number.isFinite(value) || value <= 0) return null;
    const rate = new Decimal(value).toString();
    this.cache.set(cacheKey, rate);
    try {
      await this.store.saveExchangeRate(cacheKey, rate);
    } catch (error) {
      console.warn('Falha ao persistir cache de câmbio (migração 007 aplicada?)', error instanceof Error ? error.message : 'erro desconhecido');
    }
    return rate;
  }

  async usdToBrl(amount: string | number, transactionDate: string): Promise<string> {
    const date = new Date(transactionDate);
    if (Number.isNaN(date.getTime())) throw new Error('Data invalida para conversao USD/BRL');

    for (let offset = 0; offset <= 10; offset++) {
      const candidate = new Date(date);
      candidate.setUTCDate(candidate.getUTCDate() - offset);
      if (offset > 0 && candidate.getUTCDay() === 0) continue;
      if (offset > 0 && candidate.getUTCDay() === 6) continue;
      const rate = await this.fetchVenda(candidate);
      if (rate) {
        return new Decimal(amount).abs().mul(rate).toFixed(2);
      }
    }
    throw new Error('Cotacao USD/BRL nao encontrada nos ultimos 10 dias');
  }
}
