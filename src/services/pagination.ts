import { z } from 'zod';
import { saoPauloTime } from '../mappers/transaction';
import { PageQuery } from '../repositories/finance';
import { Transaction } from '../types/domain';

const timestamp = z.string().datetime({ offset: true });
const cursorSchema = z.object({ time: timestamp, id: z.string().min(1).max(256), since: timestamp.nullable() }).strict();
const querySchema = z.object({ desde: timestamp.optional(), limite: z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(z.number().int().max(500)).optional(), cursor: z.string().min(1).max(2048).optional() });
export class BadRequest extends Error {}

export function parsePageQuery(input: unknown): PageQuery {
  try {
    const query = querySchema.parse(input);
    let cursor: z.infer<typeof cursorSchema> | undefined;
    if (query.cursor) {
      if (!/^[A-Za-z0-9_-]+$/.test(query.cursor)) throw new Error('Invalid cursor');
      cursor = cursorSchema.parse(JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8')));
      if (query.desde && cursor.since !== query.desde) throw new Error('Cursor and desde mismatch');
    }
    return { since: cursor ? cursor.since : query.desde ?? null, cursorTime: cursor?.time ?? null, cursorId: cursor?.id ?? null, limit: query.limite ?? 100 };
  } catch { throw new BadRequest('Parâmetros de paginação inválidos'); }
}
export function pageResponse(rows: Transaction[], query: PageQuery): { transacoes: object[]; cursor: string | null } {
  const recent = query.since === null && query.cursorTime === null;
  const hasMore = !recent && rows.length > query.limit;
  const page = rows.slice(0, query.limit);
  const last = page.at(-1);
  const cursor = hasMore && last ? Buffer.from(JSON.stringify({ time: last.data_hora, id: last.id, since: query.since })).toString('base64url') : null;
  return {
    transacoes: page.map((row) => ({
      id: row.id, data_hora: saoPauloTime(row.data_hora), descricao: row.descricao, estabelecimento: row.estabelecimento,
      valor_centavos: row.valor_centavos, origem: row.origem, forma_pagamento: row.forma_pagamento, categoria: row.categoria, tipo: row.tipo,
      // Marcador de correção manual (issue #17, fase 2a): campo
      // aditivo, forma estável — false/null em banco pré-011, onde a
      // coluna nem existe e o campo vem undefined da listagem.
      categoria_manual: row.categoria_manual ?? false,
      categoria_manual_em: row.categoria_manual_em ? saoPauloTime(row.categoria_manual_em) : null,
      ...(row.parcela_atual != null && row.parcela_total != null ? { parcela_atual: row.parcela_atual, parcela_total: row.parcela_total } : {})
    })), cursor
  };
}