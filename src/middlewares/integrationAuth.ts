import { Request, Response, NextFunction } from 'express';
import { createHash, timingSafeEqual } from 'crypto';

// Autenticação de serviço para integrações (n8n). Não é login de usuário:
// o n8n envia a chave dedicada no header X-Integration-Key.
// Sem INTEGRATION_API_KEY configurada, a integração fica desligada (503).
const digest = (s: string) => createHash('sha256').update(s).digest();

export const integrationAuth = (req: Request, res: Response, next: NextFunction): void => {
  const expected = process.env.INTEGRATION_API_KEY;
  if (!expected) {
    res.status(503).json({ error: 'Integração desabilitada.' });
    return;
  }
  const given = req.header('X-Integration-Key') ?? '';
  // Compara os hashes para ter tamanho fixo e tempo constante.
  if (!given || !timingSafeEqual(digest(given), digest(expected))) {
    res.status(401).json({ error: 'Chave de integração inválida.' });
    return;
  }
  next();
};
