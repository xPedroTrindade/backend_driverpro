// =============================================================================
// services/whatsapp.ts — Integração WhatsApp (via n8n), MVP.
// -----------------------------------------------------------------------------
// O passageiro do WhatsApp NÃO tem login no app. Ele vira um "contato":
// um usuário passageiro identificado pelo telefone, com e-mail sintético
// (wa<telefone>@whatsapp.driverpro.local) e senha aleatória descartada,
// ou seja, uma conta que não pode fazer login. Assim as corridas reusam
// passageiroId, notificações e regras que já existem, sem migration.
//
// Saída: quando o motorista orça uma corrida de contato WhatsApp, a API chama
// o webhook do n8n (N8N_QUOTE_WEBHOOK_URL) DEPOIS do commit. Falha no envio
// não desfaz o orçamento (best-effort, com timeout).
// =============================================================================
import { randomBytes } from 'crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { formatDate, formatTime } from '../lib/serialize';
import { isUniqueViolation } from '../lib/errors';
import { hashPassword } from './authService';

const DOMINIO = '@whatsapp.driverpro.local';

export const emailDoContato = (telefone: string) => `wa${telefone}${DOMINIO}`;
export const ehContatoWhatsapp = (email: string) => email.endsWith(DOMINIO);

// Código curto para o passageiro e o motorista se referirem à corrida.
export const codigoDaCorrida = (rideId: string) => rideId.replace(/-/g, '').slice(0, 8).toUpperCase();

// Acha o contato pelo telefone ou cria (usuário passageiro sem login).
export async function contatoPorTelefone(telefone: string, nome: string, driverId: string) {
  const email = emailDoContato(telefone);
  const existente = await prisma.user.findUnique({ where: { email } });
  if (existente) return existente;
  try {
    return await prisma.user.create({
      data: {
        nome,
        email,
        telefone,
        tipo: 'passageiro',
        passwordHash: await hashPassword(randomBytes(24).toString('hex')),
        passenger: { create: { createdByDriverId: driverId } },
      },
    });
  } catch (err) {
    // Duas mensagens simultâneas do mesmo telefone: a outra criou primeiro.
    if (isUniqueViolation(err, 'email')) return prisma.user.findUniqueOrThrow({ where: { email } });
    throw err;
  }
}

type Ride = Prisma.RideGetPayload<{}>;

// Eventos enviados ao n8n para avisar o passageiro do WhatsApp.
export type EventoWhatsapp = 'orcamento_enviado' | 'corrida_cancelada' | 'corrida_alterada';

// Chamado depois do commit do orçamento. Não lança erro.
export const avisarOrcamento = (ride: Ride) => avisarPassageiroWhatsapp('orcamento_enviado', ride);

// Chamado depois do commit (orçamento, cancelamento pelo motorista...). Não lança erro.
// Só dispara para contatos do WhatsApp; passageiro do app recebe a notificação in-app.
// "mudancas": o que o motorista alterou (corrida_alterada), uma linha por item.
export async function avisarPassageiroWhatsapp(evento: EventoWhatsapp, ride: Ride, mudancas?: string): Promise<void> {
  const url = process.env.N8N_QUOTE_WEBHOOK_URL;
  if (!url || !ride.passageiroId) return;
  try {
    const passageiro = await prisma.user.findUnique({
      where: { id: ride.passageiroId },
      select: { email: true, telefone: true, nome: true },
    });
    if (!passageiro || !ehContatoWhatsapp(passageiro.email)) return;

    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Integration-Key': process.env.INTEGRATION_API_KEY ?? '',
      },
      body: JSON.stringify({
        evento,
        rideId: ride.id,
        codigo: codigoDaCorrida(ride.id),
        telefone: passageiro.telefone,
        nome: passageiro.nome,
        origem: ride.origem,
        destino: ride.destino,
        data: formatDate(ride.data),
        hora: formatTime(ride.hora),
        distanciaKm: Number(ride.distanciaKm),
        valor: Number(ride.valor),
        status: ride.status,
        ...(mudancas ? { mudancas } : {}),
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (!resp.ok) console.error(`Webhook n8n (${evento}) respondeu`, resp.status);
  } catch (err) {
    console.error(`Webhook n8n (${evento}) falhou:`, err);
  }
}
