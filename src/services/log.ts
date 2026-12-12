export function registrarLog(
  nivel: 'erro' | 'aviso',
  mensagem: string,
  contexto: { rota?: string; item?: string; evento?: string } = {}
): void {
  const entrada = { mensagem, ...contexto };
  if (nivel === 'erro') console.error(entrada);
  else console.warn(entrada);
}
